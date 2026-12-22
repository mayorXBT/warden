#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Env, Vec,
};

const BPS_DENOMINATOR: i128 = 10_000;

/// Minimal interface a protected Ward contract must expose to the Guardian.
#[contractclient(name = "WardClient")]
pub trait WardInterface {
    fn tvl(env: Env) -> i128;
    fn outflow_in_window(env: Env, window_ledgers: u32) -> i128;
    fn admin(env: Env) -> Address;
    fn is_paused(env: Env) -> bool;
    fn pause(env: Env, caller: Address, hold_until: u32);
    fn unpause(env: Env, caller: Address);
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardianError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    NotOwner = 3,
    WatcherNotAllowed = 4,
    WardNotRegistered = 5,
    WardAlreadyRegistered = 6,
    TripwireNotFound = 7,
    TripwireAlreadyExists = 8,
    InvalidParams = 9,
    NotWardAdmin = 10,
    NotInLockdown = 11,
    HoldActive = 12,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum TripwireKind {
    VaultDrain = 1,
    AdminChange = 2,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ReportOutcome {
    Lockdown = 1,
    Rejected = 2,
    IgnoredHoldActive = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Tripwire {
    pub id: u32,
    pub kind: TripwireKind,
    pub threshold_bps: u32,
    pub window_ledgers: u32,
    pub hold_ledgers: u32,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardRecord {
    pub address: Address,
    pub registered_admin: Address,
    pub in_lockdown: bool,
    pub hold_until: u32,
    pub last_tripwire_id: u32,
    pub tripwire_ids: Vec<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Owner,
    Watchers,
    WardList,
    Ward(Address),
    Tripwire(Address, u32),
}

#[contractevent(topics = ["guard", "ward_reg"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardRegisteredEvent {
    #[topic]
    pub ward: Address,
    pub admin: Address,
}

#[contractevent(topics = ["guard", "tw_added"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TripwireAddedEvent {
    #[topic]
    pub ward: Address,
    #[topic]
    pub tripwire_id: u32,
    pub kind: TripwireKind,
    pub threshold_bps: u32,
    pub window_ledgers: u32,
    pub hold_ledgers: u32,
}

#[contractevent(topics = ["guard", "lockdown"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LockdownFiredEvent {
    #[topic]
    pub ward: Address,
    #[topic]
    pub tripwire_id: u32,
    pub watcher: Address,
    pub hold_until: u32,
    pub ledger: u32,
}

#[contractevent(topics = ["guard", "rejected"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReportRejectedEvent {
    #[topic]
    pub ward: Address,
    #[topic]
    pub tripwire_id: u32,
    pub watcher: Address,
    pub ledger: u32,
}

#[contractevent(topics = ["guard", "dup_ign"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DuplicateIgnoredEvent {
    #[topic]
    pub ward: Address,
    #[topic]
    pub tripwire_id: u32,
    pub watcher: Address,
    pub hold_until: u32,
}

#[contractevent(topics = ["guard", "all_clr"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllClearFiredEvent {
    #[topic]
    pub ward: Address,
    pub admin: Address,
    pub ledger: u32,
}

#[contract]
pub struct GuardianContract;

#[contractimpl]
impl GuardianContract {
    /// Initialize the Guardian with an owner who manages the watcher allowlist.
    /// The allowlist stands in for staking and slashing in this MVP.
    pub fn init(env: Env, owner: Address) -> Result<(), GuardianError> {
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(GuardianError::AlreadyInitialized);
        }
        owner.require_auth();
        env.storage().instance().set(&DataKey::Owner, &owner);
        let empty_watchers: Vec<Address> = Vec::new(&env);
        let empty_wards: Vec<Address> = Vec::new(&env);
        env.storage()
            .instance()
            .set(&DataKey::Watchers, &empty_watchers);
        env.storage()
            .instance()
            .set(&DataKey::WardList, &empty_wards);
        Ok(())
    }

    /// Add a watcher address to the allowlist. Owner only.
    pub fn add_watcher(env: Env, watcher: Address) -> Result<(), GuardianError> {
        Self::require_owner(&env)?;
        let mut watchers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Watchers)
            .unwrap_or_else(|| Vec::new(&env));
        if !watchers.contains(&watcher) {
            watchers.push_back(watcher);
            env.storage().instance().set(&DataKey::Watchers, &watchers);
        }
        Ok(())
    }

    /// Remove a watcher address from the allowlist. Owner only.
    pub fn remove_watcher(env: Env, watcher: Address) -> Result<(), GuardianError> {
        Self::require_owner(&env)?;
        let watchers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Watchers)
            .unwrap_or_else(|| Vec::new(&env));
        let mut updated: Vec<Address> = Vec::new(&env);
        for w in watchers.iter() {
            if w != watcher {
                updated.push_back(w);
            }
        }
        env.storage().instance().set(&DataKey::Watchers, &updated);
        Ok(())
    }

    /// Check whether a watcher address is allowlisted.
    pub fn is_watcher_allowed(env: Env, watcher: Address) -> bool {
        let watchers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Watchers)
            .unwrap_or_else(|| Vec::new(&env));
        watchers.contains(&watcher)
    }

    /// Register a Ward contract with its expected admin address.
    pub fn register_ward(env: Env, ward: Address, admin: Address) -> Result<(), GuardianError> {
        Self::require_init(&env)?;
        admin.require_auth();

        let key = DataKey::Ward(ward.clone());
        if env.storage().persistent().has(&key) {
            return Err(GuardianError::WardAlreadyRegistered);
        }

        let record = WardRecord {
            address: ward.clone(),
            registered_admin: admin.clone(),
            in_lockdown: false,
            hold_until: 0,
            last_tripwire_id: 0,
            tripwire_ids: Vec::new(&env),
        };
        env.storage().persistent().set(&key, &record);

        let mut list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::WardList)
            .unwrap_or_else(|| Vec::new(&env));
        list.push_back(ward.clone());
        env.storage().instance().set(&DataKey::WardList, &list);

        WardRegisteredEvent { ward, admin }.publish(&env);
        Ok(())
    }

    /// Register a tripwire rule for a Ward. Only the registered Ward admin may add tripwires.
    pub fn add_tripwire(
        env: Env,
        ward: Address,
        id: u32,
        kind: TripwireKind,
        threshold_bps: u32,
        window_ledgers: u32,
        hold_ledgers: u32,
    ) -> Result<(), GuardianError> {
        Self::require_init(&env)?;
        let ward_key = DataKey::Ward(ward.clone());
        let mut record: WardRecord = env
            .storage()
            .persistent()
            .get(&ward_key)
            .ok_or(GuardianError::WardNotRegistered)?;
        record.registered_admin.require_auth();

        if id == 0 || hold_ledgers == 0 {
            return Err(GuardianError::InvalidParams);
        }
        if kind == TripwireKind::VaultDrain && (threshold_bps == 0 || threshold_bps > 10_000 || window_ledgers == 0) {
            return Err(GuardianError::InvalidParams);
        }

        let tw_key = DataKey::Tripwire(ward.clone(), id);
        if env.storage().persistent().has(&tw_key) {
            return Err(GuardianError::TripwireAlreadyExists);
        }

        let tw = Tripwire {
            id,
            kind,
            threshold_bps,
            window_ledgers,
            hold_ledgers,
            enabled: true,
        };
        env.storage().persistent().set(&tw_key, &tw);

        record.tripwire_ids.push_back(id);
        env.storage().persistent().set(&ward_key, &record);

        TripwireAddedEvent {
            ward,
            tripwire_id: id,
            kind,
            threshold_bps,
            window_ledgers,
            hold_ledgers,
        }
        .publish(&env);

        Ok(())
    }

    /// Report a tripped tripwire. The Guardian never trusts the watcher's claim:
    /// it re-derives the condition directly from the Ward's on-chain state before
    /// firing a lockdown. False reports are rejected and emit a rejected-report event.
    pub fn report(
        env: Env,
        watcher: Address,
        ward: Address,
        tripwire_id: u32,
    ) -> Result<ReportOutcome, GuardianError> {
        Self::require_init(&env)?;
        watcher.require_auth();

        if !Self::is_watcher_allowed(env.clone(), watcher.clone()) {
            return Err(GuardianError::WatcherNotAllowed);
        }

        let ward_key = DataKey::Ward(ward.clone());
        let mut record: WardRecord = env
            .storage()
            .persistent()
            .get(&ward_key)
            .ok_or(GuardianError::WardNotRegistered)?;

        let tw_key = DataKey::Tripwire(ward.clone(), tripwire_id);
        let tw: Tripwire = env
            .storage()
            .persistent()
            .get(&tw_key)
            .ok_or(GuardianError::TripwireNotFound)?;

        if !tw.enabled {
            return Err(GuardianError::TripwireNotFound);
        }

        let ledger = env.ledger().sequence();

        // While the hold runs, ignore duplicate reports without altering hold_until.
        if record.in_lockdown && ledger < record.hold_until {
            DuplicateIgnoredEvent {
                ward,
                tripwire_id,
                watcher,
                hold_until: record.hold_until,
            }
            .publish(&env);
            return Ok(ReportOutcome::IgnoredHoldActive);
        }

        let ward_client = WardClient::new(&env, &ward);
        let tripped = match tw.kind {
            TripwireKind::VaultDrain => {
                let tvl = ward_client.tvl();
                let outflow = ward_client.outflow_in_window(&tw.window_ledgers);
                if outflow <= 0 {
                    false
                } else {
                    // Compare outflow against pre-outflow TVL (tvl + outflow) so a 100% drain
                    // (tvl == 0) still evaluates cleanly without division by zero.
                    let base = tvl.saturating_add(outflow);
                    outflow.saturating_mul(BPS_DENOMINATOR)
                        > base.saturating_mul(tw.threshold_bps as i128)
                }
            }
            TripwireKind::AdminChange => {
                let current_admin = ward_client.admin();
                current_admin != record.registered_admin
            }
        };

        if !tripped {
            ReportRejectedEvent {
                ward,
                tripwire_id,
                watcher,
                ledger,
            }
            .publish(&env);
            return Ok(ReportOutcome::Rejected);
        }

        let hold_until = ledger.saturating_add(tw.hold_ledgers);
        ward_client.pause(&env.current_contract_address(), &hold_until);

        record.in_lockdown = true;
        record.hold_until = hold_until;
        record.last_tripwire_id = tripwire_id;
        env.storage().persistent().set(&ward_key, &record);

        LockdownFiredEvent {
            ward,
            tripwire_id,
            watcher,
            hold_until,
            ledger,
        }
        .publish(&env);

        Ok(ReportOutcome::Lockdown)
    }

    /// Clear a lockdown on a Ward after the hold expires. Registered Ward admin only.
    pub fn all_clear(env: Env, ward: Address) -> Result<(), GuardianError> {
        Self::require_init(&env)?;
        let ward_key = DataKey::Ward(ward.clone());
        let mut record: WardRecord = env
            .storage()
            .persistent()
            .get(&ward_key)
            .ok_or(GuardianError::WardNotRegistered)?;
        record.registered_admin.require_auth();

        if !record.in_lockdown {
            return Err(GuardianError::NotInLockdown);
        }
        let ledger = env.ledger().sequence();
        if ledger < record.hold_until {
            return Err(GuardianError::HoldActive);
        }

        let ward_client = WardClient::new(&env, &ward);
        ward_client.unpause(&record.registered_admin);

        record.in_lockdown = false;
        record.hold_until = 0;
        env.storage().persistent().set(&ward_key, &record);

        AllClearFiredEvent {
            ward,
            admin: record.registered_admin,
            ledger,
        }
        .publish(&env);

        Ok(())
    }

    /// Read a registered Ward's record.
    pub fn get_ward(env: Env, ward: Address) -> Result<WardRecord, GuardianError> {
        env.storage()
            .persistent()
            .get(&DataKey::Ward(ward))
            .ok_or(GuardianError::WardNotRegistered)
    }

    /// List all registered Ward contract addresses.
    pub fn list_wards(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::WardList)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Read a specific tripwire registered for a Ward.
    pub fn get_tripwire(env: Env, ward: Address, id: u32) -> Result<Tripwire, GuardianError> {
        env.storage()
            .persistent()
            .get(&DataKey::Tripwire(ward, id))
            .ok_or(GuardianError::TripwireNotFound)
    }

    /// List all tripwires registered for a Ward.
    pub fn list_tripwires(env: Env, ward: Address) -> Vec<Tripwire> {
        let mut out: Vec<Tripwire> = Vec::new(&env);
        let ward_key = DataKey::Ward(ward.clone());
        let record: Option<WardRecord> = env.storage().persistent().get(&ward_key);
        if let Some(rec) = record {
            for id in rec.tripwire_ids.iter() {
                if let Some(tw) = env
                    .storage()
                    .persistent()
                    .get::<DataKey, Tripwire>(&DataKey::Tripwire(ward.clone(), id))
                {
                    out.push_back(tw);
                }
            }
        }
        out
    }

    /// List all allowlisted watcher addresses.
    pub fn list_watchers(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Watchers)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Return the Guardian owner address.
    pub fn owner(env: Env) -> Result<Address, GuardianError> {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(GuardianError::NotInitialized)
    }

    fn require_init(env: &Env) -> Result<(), GuardianError> {
        if !env.storage().instance().has(&DataKey::Owner) {
            return Err(GuardianError::NotInitialized);
        }
        Ok(())
    }

    fn require_owner(env: &Env) -> Result<Address, GuardianError> {
        let owner: Address = env
            .storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(GuardianError::NotInitialized)?;
        owner.require_auth();
        Ok(owner)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, Env};
    use ward::{WardContract, WardContractClient};

    fn setup() -> (
        Env,
        Address,
        Address,
        Address,
        Address,
        Address,
        WardContractClient<'static>,
        GuardianContractClient<'static>,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);

        let owner = Address::generate(&env);
        let admin = Address::generate(&env);
        let watcher = Address::generate(&env);
        let attacker = Address::generate(&env);

        let guardian_id = env.register(GuardianContract, ());
        let ward_id = env.register(WardContract, ());

        let guardian = GuardianContractClient::new(&env, &guardian_id);
        let ward = WardContractClient::new(&env, &ward_id);

        guardian.init(&owner);
        guardian.add_watcher(&watcher);

        ward.init(&admin, &guardian_id, &10);
        guardian.register_ward(&ward_id, &admin);

        // Tripwire 1: Vault drain > 20% in 10 ledgers, hold for 15 ledgers
        guardian.add_tripwire(&ward_id, &1, &TripwireKind::VaultDrain, &2000, &10, &15);
        // Tripwire 2: Admin change, hold for 15 ledgers
        guardian.add_tripwire(&ward_id, &2, &TripwireKind::AdminChange, &0, &0, &15);

        ward.deposit(&admin, &600);
        ward.deposit(&attacker, &400);

        (env, owner, admin, watcher, attacker, ward_id, ward, guardian)
    }

    #[test]
    fn rejects_fake_drain_report_and_locks_down_real_drain() {
        let (env, _owner, admin, watcher, attacker, ward_id, ward, guardian) = setup();

        // Fake report when no drain happened
        let res = guardian.report(&watcher, &ward_id, &1);
        assert_eq!(res, ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Small withdrawal (100 / 1000 = 10% <= 20%) is still rejected
        ward.withdraw(&attacker, &100);
        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Next withdrawal brings outflow in window to 300 / 1000 = 30% > 20%
        ward.withdraw(&attacker, &200);
        let res = guardian.report(&watcher, &ward_id, &1);
        assert_eq!(res, ReportOutcome::Lockdown);
        assert!(ward.is_paused());
        assert_eq!(ward.hold_until(), 115);

        // Attacker's next withdrawal fails while paused
        assert!(ward.try_withdraw(&attacker, &50).is_err());

        // Duplicate report during hold is ignored
        assert_eq!(
            guardian.report(&watcher, &ward_id, &1),
            ReportOutcome::IgnoredHoldActive
        );
        assert_eq!(guardian.get_ward(&ward_id).hold_until, 115);

        // All clear fails during hold
        env.ledger().set_sequence_number(114);
        assert_eq!(guardian.try_all_clear(&ward_id), Err(Ok(GuardianError::HoldActive)));

        // All clear succeeds once hold expires
        env.ledger().set_sequence_number(115);
        guardian.all_clear(&ward_id);
        assert!(!ward.is_paused());
        assert!(!guardian.get_ward(&ward_id).in_lockdown);

        // Admin can withdraw after all clear
        ward.withdraw(&admin, &100);
        assert_eq!(ward.tvl(), 600);
    }

    #[test]
    fn unauthorized_watcher_is_blocked() {
        let (env, _owner, _admin, _watcher, attacker, ward_id, _ward, guardian) = setup();
        let rogue = Address::generate(&env);
        let _ = attacker;
        assert_eq!(
            guardian.try_report(&rogue, &ward_id, &1),
            Err(Ok(GuardianError::WatcherNotAllowed))
        );
    }

    #[test]
    fn admin_change_tripwire_rechecks_and_locks_down() {
        let (env, _owner, _admin, watcher, _attacker, ward_id, ward, guardian) = setup();

        // False report before admin change
        assert_eq!(guardian.report(&watcher, &ward_id, &2), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Admin changes unexpectedly
        let new_admin = Address::generate(&env);
        ward.set_admin(&new_admin);

        // Now Guardian re-checks and locks down
        assert_eq!(guardian.report(&watcher, &ward_id, &2), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
        assert!(guardian.get_ward(&ward_id).in_lockdown);
    }

    #[test]
    fn full_drain_to_zero_tvl_still_trips() {
        let (_env, _owner, admin, watcher, attacker, ward_id, ward, guardian) = setup();
        ward.withdraw(&admin, &600);
        ward.withdraw(&attacker, &400);
        assert_eq!(ward.tvl(), 0);
        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
    }
}
