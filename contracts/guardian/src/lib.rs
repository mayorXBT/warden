#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Env, InvokeError, Symbol, Vec,
};

const BPS_DENOMINATOR: i128 = 10_000;
/// Approximate Stellar ledger close time in seconds for mapping ledger windows to SEP-40 timestamps.
const LEDGER_SECONDS: u64 = 5;
/// Maximum number of recent SEP-40 records fetched during an on-chain deviation re-check.
const MAX_ORACLE_LOOKBACK: u32 = 20;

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

/// SEP-40 PriceData struct (must match SEP-40 spec for Reflector compatibility).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// SEP-40 Asset enum (must match SEP-40 spec for Reflector compatibility).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// Read-only SEP-40 oracle consumer interface.
#[contractclient(name = "OracleClient")]
pub trait Sep40OracleInterface {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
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
    OracleDeviation = 3,
    OracleStale = 4,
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
    pub oracle: Option<Address>,
    pub asset_symbol: Option<Symbol>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardRecord {
    pub address: Address,
    pub registered_admin: Address,
    pub pause_enabled: bool,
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
        env.storage()
            .instance()
            .set(&DataKey::Watchers, &Vec::<Address>::new(&env));
        env.storage()
            .instance()
            .set(&DataKey::WardList, &Vec::<Address>::new(&env));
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
    /// Verifies on-chain that `admin` matches `ward.admin()` to prevent registration front-running.
    pub fn register_ward(env: Env, ward: Address, admin: Address) -> Result<(), GuardianError> {
        Self::require_init(&env)?;
        admin.require_auth();

        let ward_client = WardClient::new(&env, &ward);
        if ward_client.admin() != admin {
            return Err(GuardianError::NotWardAdmin);
        }

        let key = DataKey::Ward(ward.clone());
        if env.storage().persistent().has(&key) {
            return Err(GuardianError::WardAlreadyRegistered);
        }

        let record = WardRecord {
            address: ward.clone(),
            registered_admin: admin.clone(),
            pause_enabled: true,
            in_lockdown: false,
            hold_until: 0,
            last_tripwire_id: 0,
            tripwire_ids: Vec::new(&env),
        };
        env.storage().persistent().set(&key, &record);
        env.storage().persistent().extend_ttl(&key, 17_280, 518_400);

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

    /// Register an already-deployed or non-upgradeable contract in Monitor-only mode.
    /// No pause hook is required on the target contract: the Guardian still re-checks
    /// every reported tripwire on-chain and emits verified alert events without calling pause().
    pub fn register_monitor(env: Env, ward: Address, admin: Address) -> Result<(), GuardianError> {
        Self::require_init(&env)?;
        admin.require_auth();

        // F3: If the target contract exposes `admin()`, require caller to match it
        // to prevent spoofed monitor registrations and forged alert events.
        // Zero-admin contracts remain allowed in Monitor-only mode.
        let maybe_admin = env.try_invoke_contract::<Address, InvokeError>(
            &ward,
            &Symbol::new(&env, "admin"),
            Vec::new(&env),
        );
        if let Ok(Ok(onchain_admin)) = maybe_admin {
            if onchain_admin != admin {
                return Err(GuardianError::NotWardAdmin);
            }
        }

        let key = DataKey::Ward(ward.clone());
        if env.storage().persistent().has(&key) {
            return Err(GuardianError::WardAlreadyRegistered);
        }

        let record = WardRecord {
            address: ward.clone(),
            registered_admin: admin.clone(),
            pause_enabled: false,
            in_lockdown: false,
            hold_until: 0,
            last_tripwire_id: 0,
            tripwire_ids: Vec::new(&env),
        };
        env.storage().persistent().set(&key, &record);
        env.storage().persistent().extend_ttl(&key, 17_280, 518_400);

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

    /// Register a VaultDrain or AdminChange tripwire for a Ward. Registered Ward admin only.
    pub fn add_tripwire(
        env: Env,
        ward: Address,
        id: u32,
        kind: TripwireKind,
        threshold_bps: u32,
        window_ledgers: u32,
        hold_ledgers: u32,
    ) -> Result<(), GuardianError> {
        if kind != TripwireKind::VaultDrain && kind != TripwireKind::AdminChange {
            return Err(GuardianError::InvalidParams);
        }
        if kind == TripwireKind::VaultDrain
            && (threshold_bps == 0 || threshold_bps > 10_000 || window_ledgers == 0)
        {
            return Err(GuardianError::InvalidParams);
        }
        Self::store_tripwire(
            &env,
            ward,
            id,
            kind,
            threshold_bps,
            window_ledgers,
            hold_ledgers,
            None,
            None,
        )
    }

    /// Register a SEP-40 oracle tripwire (OracleDeviation or OracleStale).
    /// Registered Ward admin only.
    #[allow(clippy::too_many_arguments)]
    pub fn add_oracle_tripwire(
        env: Env,
        ward: Address,
        id: u32,
        kind: TripwireKind,
        oracle: Address,
        asset_symbol: Symbol,
        threshold_bps: u32,
        window_ledgers: u32,
        hold_ledgers: u32,
    ) -> Result<(), GuardianError> {
        if kind != TripwireKind::OracleDeviation && kind != TripwireKind::OracleStale {
            return Err(GuardianError::InvalidParams);
        }
        if window_ledgers == 0 {
            return Err(GuardianError::InvalidParams);
        }
        if kind == TripwireKind::OracleDeviation && threshold_bps == 0 {
            return Err(GuardianError::InvalidParams);
        }
        Self::store_tripwire(
            &env,
            ward,
            id,
            kind,
            threshold_bps,
            window_ledgers,
            hold_ledgers,
            Some(oracle),
            Some(asset_symbol),
        )
    }

    /// Report a tripped tripwire. The Guardian never trusts the watcher's claim:
    /// it re-derives the condition directly from on-chain state (Ward or SEP-40 oracle)
    /// before firing a lockdown. False reports are rejected with an on-chain event.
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
                    let base = tvl.saturating_add(outflow);
                    outflow.saturating_mul(BPS_DENOMINATOR)
                        > base.saturating_mul(tw.threshold_bps as i128)
                }
            }
            TripwireKind::AdminChange => {
                let current_admin = ward_client.admin();
                current_admin != record.registered_admin
            }
            TripwireKind::OracleDeviation => Self::check_oracle_deviation(&env, &tw)?,
            TripwireKind::OracleStale => Self::check_oracle_stale(&env, &tw)?,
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
        if record.pause_enabled {
            ward_client.pause(&env.current_contract_address(), &hold_until);
        }

        record.in_lockdown = true;
        record.hold_until = hold_until;
        record.last_tripwire_id = tripwire_id;
        env.storage().persistent().set(&ward_key, &record);
        env.storage().persistent().extend_ttl(&ward_key, 17_280, 518_400);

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

        if record.pause_enabled {
            let ward_client = WardClient::new(&env, &ward);
            // F1: Skip unpause if the Ward admin already unpaused directly so guardian state reconciles.
            if ward_client.is_paused() {
                ward_client.unpause(&record.registered_admin);
            }
        }

        record.in_lockdown = false;
        record.hold_until = 0;
        env.storage().persistent().set(&ward_key, &record);
        env.storage().persistent().extend_ttl(&ward_key, 17_280, 518_400);

        AllClearFiredEvent {
            ward,
            admin: record.registered_admin,
            ledger,
        }
        .publish(&env);

        Ok(())
    }

    /// Sync `registered_admin` to the Ward's current on-chain `admin()`.
    /// Requires the *previous* `registered_admin` signature so an attacker who
    /// hijacks `ward.admin()` cannot call `sync_admin` to defeat the AdminChange tripwire.
    pub fn sync_admin(env: Env, ward: Address) -> Result<Address, GuardianError> {
        Self::require_init(&env)?;
        let ward_key = DataKey::Ward(ward.clone());
        let mut record: WardRecord = env
            .storage()
            .persistent()
            .get(&ward_key)
            .ok_or(GuardianError::WardNotRegistered)?;

        record.registered_admin.require_auth();

        let ward_client = WardClient::new(&env, &ward);
        let onchain_admin = ward_client.admin();

        record.registered_admin = onchain_admin.clone();
        env.storage().persistent().set(&ward_key, &record);
        env.storage().persistent().extend_ttl(&ward_key, 17_280, 518_400);

        Ok(onchain_admin)
    }

    pub fn get_ward(env: Env, ward: Address) -> Result<WardRecord, GuardianError> {
        env.storage()
            .persistent()
            .get(&DataKey::Ward(ward))
            .ok_or(GuardianError::WardNotRegistered)
    }

    pub fn list_wards(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::WardList)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn get_tripwire(env: Env, ward: Address, id: u32) -> Result<Tripwire, GuardianError> {
        env.storage()
            .persistent()
            .get(&DataKey::Tripwire(ward, id))
            .ok_or(GuardianError::TripwireNotFound)
    }

    pub fn list_tripwires(env: Env, ward: Address) -> Vec<Tripwire> {
        let mut out: Vec<Tripwire> = Vec::new(&env);
        let record: Option<WardRecord> = env.storage().persistent().get(&DataKey::Ward(ward.clone()));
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

    pub fn list_watchers(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Watchers)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn owner(env: Env) -> Result<Address, GuardianError> {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(GuardianError::NotInitialized)
    }

    #[allow(clippy::too_many_arguments)]
    fn store_tripwire(
        env: &Env,
        ward: Address,
        id: u32,
        kind: TripwireKind,
        threshold_bps: u32,
        window_ledgers: u32,
        hold_ledgers: u32,
        oracle: Option<Address>,
        asset_symbol: Option<Symbol>,
    ) -> Result<(), GuardianError> {
        Self::require_init(env)?;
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
            oracle,
            asset_symbol,
        };
        env.storage().persistent().set(&tw_key, &tw);
        env.storage().persistent().extend_ttl(&tw_key, 17_280, 518_400);

        record.tripwire_ids.push_back(id);
        env.storage().persistent().set(&ward_key, &record);
        env.storage().persistent().extend_ttl(&ward_key, 17_280, 518_400);

        TripwireAddedEvent {
            ward,
            tripwire_id: id,
            kind,
            threshold_bps,
            window_ledgers,
            hold_ledgers,
        }
        .publish(env);

        Ok(())
    }

    fn check_oracle_deviation(env: &Env, tw: &Tripwire) -> Result<bool, GuardianError> {
        let oracle_addr = tw.oracle.clone().ok_or(GuardianError::InvalidParams)?;
        let sym = tw.asset_symbol.clone().ok_or(GuardianError::InvalidParams)?;
        let client = OracleClient::new(env, &oracle_addr);
        let asset = Asset::Other(sym);

        let maybe_records = client.prices(&asset, &MAX_ORACLE_LOOKBACK);
        let records = match maybe_records {
            Some(r) if r.len() >= 2 => r,
            _ => return Ok(false),
        };

        // Find the newest price record by timestamp so this works regardless of sort order.
        let mut latest = records.get(0).unwrap();
        for rec in records.iter() {
            if rec.timestamp > latest.timestamp {
                latest = rec;
            }
        }
        if latest.price <= 0 {
            return Ok(false);
        }

        let window_secs = (tw.window_ledgers as u64).saturating_mul(LEDGER_SECONDS);
        let cutoff = latest.timestamp.saturating_sub(window_secs);
        let threshold = tw.threshold_bps as i128;

        for rec in records.iter() {
            if rec.price <= 0 || rec.timestamp < cutoff {
                continue;
            }
            let diff = (latest.price - rec.price).abs();
            if diff.saturating_mul(BPS_DENOMINATOR) > rec.price.saturating_mul(threshold) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn check_oracle_stale(env: &Env, tw: &Tripwire) -> Result<bool, GuardianError> {
        let oracle_addr = tw.oracle.clone().ok_or(GuardianError::InvalidParams)?;
        let sym = tw.asset_symbol.clone().ok_or(GuardianError::InvalidParams)?;
        let client = OracleClient::new(env, &oracle_addr);
        let asset = Asset::Other(sym);

        let last = match client.lastprice(&asset) {
            Some(p) => p,
            None => return Ok(true),
        };

        let now = env.ledger().timestamp();
        let max_age_secs = (tw.window_ledgers as u64).saturating_mul(LEDGER_SECONDS);
        Ok(now.saturating_sub(last.timestamp) > max_age_secs)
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
    use oracle::{Asset as OracleAsset, DemoOracleContract, DemoOracleContractClient};
    use soroban_sdk::{symbol_short, testutils::Address as _, testutils::Ledger as _, token, Env};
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
        DemoOracleContractClient<'static>,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        env.ledger().set_timestamp(1_000);

        let owner = Address::generate(&env);
        let admin = Address::generate(&env);
        let watcher = Address::generate(&env);
        let attacker = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token_id = sac.address();
        let sac_admin = token::StellarAssetClient::new(&env, &token_id);
        sac_admin.mint(&admin, &1_000);
        sac_admin.mint(&attacker, &1_000);

        let guardian_id = env.register(GuardianContract, ());
        let ward_id = env.register(WardContract, ());
        let oracle_id = env.register(DemoOracleContract, ());

        let guardian = GuardianContractClient::new(&env, &guardian_id);
        let ward = WardContractClient::new(&env, &ward_id);
        let oracle = DemoOracleContractClient::new(&env, &oracle_id);

        guardian.init(&owner);
        guardian.add_watcher(&watcher);

        ward.init(&admin, &guardian_id, &token_id, &10);
        guardian.register_ward(&ward_id, &admin);

        oracle.init(&admin, &OracleAsset::Other(symbol_short!("USD")), &14, &300);
        oracle.push_price(&OracleAsset::Other(symbol_short!("USTRY")), &1_0000_0000_0000_00);

        // #1: Vault drain > 20% in 10 ledgers, hold 15
        guardian.add_tripwire(&ward_id, &1, &TripwireKind::VaultDrain, &2000, &10, &15);
        // #2: Admin change, hold 15
        guardian.add_tripwire(&ward_id, &2, &TripwireKind::AdminChange, &0, &0, &15);
        // #3: Oracle deviation > 20% (2000 bps) within 10 ledgers (50s), hold 15
        guardian.add_oracle_tripwire(
            &ward_id,
            &3,
            &TripwireKind::OracleDeviation,
            &oracle_id,
            &symbol_short!("USTRY"),
            &2000,
            &10,
            &15,
        );
        // #4: Oracle stale > 12 ledgers (60s), hold 15
        guardian.add_oracle_tripwire(
            &ward_id,
            &4,
            &TripwireKind::OracleStale,
            &oracle_id,
            &symbol_short!("USTRY"),
            &0,
            &12,
            &15,
        );

        ward.deposit(&admin, &600);
        ward.deposit(&attacker, &400);

        (env, owner, admin, watcher, attacker, ward_id, ward, guardian, oracle)
    }

    #[test]
    fn rejects_fake_drain_report_and_locks_down_real_drain() {
        let (env, _owner, admin, watcher, attacker, ward_id, ward, guardian, _oracle) = setup();

        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        ward.withdraw(&attacker, &100);
        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        ward.withdraw(&attacker, &200);
        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
        assert_eq!(ward.hold_until(), 115);
        assert!(ward.try_withdraw(&attacker, &50).is_err());

        assert_eq!(
            guardian.report(&watcher, &ward_id, &1),
            ReportOutcome::IgnoredHoldActive
        );

        env.ledger().set_sequence_number(114);
        assert_eq!(guardian.try_all_clear(&ward_id), Err(Ok(GuardianError::HoldActive)));

        env.ledger().set_sequence_number(115);
        guardian.all_clear(&ward_id);
        assert!(!ward.is_paused());
        ward.withdraw(&admin, &100);
        assert_eq!(ward.tvl(), 600);
    }

    #[test]
    fn unauthorized_watcher_is_blocked() {
        let (env, _owner, _admin, _watcher, _attacker, ward_id, _ward, guardian, _oracle) = setup();
        let rogue = Address::generate(&env);
        assert_eq!(
            guardian.try_report(&rogue, &ward_id, &1),
            Err(Ok(GuardianError::WatcherNotAllowed))
        );
    }

    #[test]
    fn admin_change_tripwire_rechecks_and_locks_down() {
        let (env, _owner, _admin, watcher, _attacker, ward_id, ward, guardian, _oracle) = setup();
        assert_eq!(guardian.report(&watcher, &ward_id, &2), ReportOutcome::Rejected);
        let new_admin = Address::generate(&env);
        ward.set_admin(&new_admin);
        assert_eq!(guardian.report(&watcher, &ward_id, &2), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
    }

    #[test]
    fn oracle_deviation_rejects_fake_report_and_catches_spike() {
        let (env, _owner, _admin, watcher, attacker, ward_id, ward, guardian, oracle) = setup();
        let ustry = OracleAsset::Other(symbol_short!("USTRY"));

        // Fake report with only one stable price point
        assert_eq!(guardian.report(&watcher, &ward_id, &3), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Normal 5% move is still rejected (threshold is 20%)
        env.ledger().set_timestamp(1_010);
        oracle.push_price(&ustry, &1_0500_0000_0000_00);
        assert_eq!(guardian.report(&watcher, &ward_id, &3), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Manipulated 10x price spike within the window locks down the Ward
        env.ledger().set_timestamp(1_020);
        oracle.push_price(&ustry, &10_0000_0000_0000_00);
        assert_eq!(guardian.report(&watcher, &ward_id, &3), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
        assert!(ward.try_withdraw(&attacker, &50).is_err());
    }

    #[test]
    fn oracle_stale_rejects_fresh_feed_and_catches_stale_feed() {
        let (env, _owner, _admin, watcher, attacker, ward_id, ward, guardian, _oracle) = setup();

        // Feed updated at t=1000, now t=1030 (30s <= 60s max age) -> rejected
        env.ledger().set_timestamp(1_030);
        assert_eq!(guardian.report(&watcher, &ward_id, &4), ReportOutcome::Rejected);
        assert!(!ward.is_paused());

        // Now t=1065 (65s > 60s max age) -> lockdown
        env.ledger().set_timestamp(1_065);
        assert_eq!(guardian.report(&watcher, &ward_id, &4), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
        assert!(ward.try_withdraw(&attacker, &50).is_err());
    }

    #[test]
    fn full_drain_to_zero_tvl_still_trips() {
        let (_env, _owner, admin, watcher, attacker, ward_id, ward, guardian, _oracle) = setup();
        ward.withdraw(&admin, &600);
        ward.withdraw(&attacker, &400);
        assert_eq!(ward.tvl(), 0);
        assert_eq!(guardian.report(&watcher, &ward_id, &1), ReportOutcome::Lockdown);
        assert!(ward.is_paused());
    }

    #[test]
    fn register_ward_rejects_non_admin_frontrun() {
        let (env, _owner, admin, _watcher, attacker, _ward_id, _ward, guardian, _oracle) = setup();
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let new_ward_id = env.register(WardContract, ());
        let new_ward = WardContractClient::new(&env, &new_ward_id);
        new_ward.init(&admin, &guardian.address, &sac.address(), &10);

        // Attacker trying to front-run registration with their own address must fail
        assert_eq!(
            guardian.try_register_ward(&new_ward_id, &attacker),
            Err(Ok(GuardianError::NotWardAdmin))
        );
        // Real Ward admin succeeds
        guardian.register_ward(&new_ward_id, &admin);
        assert_eq!(guardian.get_ward(&new_ward_id).registered_admin, admin);
    }

    #[test]
    fn monitor_only_ward_rechecks_and_emits_alert_without_pausing() {
        let (env, _owner, admin, watcher, _attacker, _ward_id, _ward, guardian, oracle) = setup();
        let external_contract = Address::generate(&env);

        // Register an arbitrary already-deployed contract in Monitor-only mode (no pause hook)
        guardian.register_monitor(&external_contract, &admin);
        let rec = guardian.get_ward(&external_contract);
        assert!(!rec.pause_enabled);

        // Add SEP-40 OracleDeviation tripwire (>20% in 10 ledgers, hold 10)
        guardian.add_oracle_tripwire(
            &external_contract,
            &3,
            &TripwireKind::OracleDeviation,
            &oracle.address,
            &symbol_short!("USTRY"),
            &2000,
            &10,
            &10,
        );

        // Fake report while price is flat -> rejected on-chain
        assert_eq!(
            guardian.report(&watcher, &external_contract, &3),
            ReportOutcome::Rejected
        );

        // Real 10x spike -> confirmed on-chain without calling pause() on external_contract
        env.ledger().set_sequence_number(102);
        env.ledger().set_timestamp(1_010);
        oracle.push_price(
            &OracleAsset::Other(symbol_short!("USTRY")),
            &10_0000_0000_0000_00,
        );
        assert_eq!(
            guardian.report(&watcher, &external_contract, &3),
            ReportOutcome::Lockdown
        );
        assert!(guardian.get_ward(&external_contract).in_lockdown);

        // After hold, admin can clear alert state without calling unpause()
        env.ledger().set_sequence_number(112);
        guardian.all_clear(&external_contract);
        assert!(!guardian.get_ward(&external_contract).in_lockdown);
    }

    #[test]
    fn all_clear_reconciles_direct_unpause_and_sync_admin() {
        let (env, _owner, admin, watcher, attacker, ward_id, ward, guardian, oracle) = setup();

        // Trigger a real oracle spike lockdown on the Ward
        env.ledger().set_sequence_number(102);
        env.ledger().set_timestamp(1_010);
        oracle.push_price(
            &OracleAsset::Other(symbol_short!("USTRY")),
            &10_0000_0000_0000_00,
        );
        assert_eq!(
            guardian.report(&watcher, &ward_id, &3),
            ReportOutcome::Lockdown
        );
        assert!(ward.is_paused());
        assert!(guardian.get_ward(&ward_id).in_lockdown);

        // Wait past hold (102 + 15 = 117), then Ward admin unpauses directly and rotates admin
        env.ledger().set_sequence_number(117);
        ward.unpause(&admin);
        assert!(!ward.is_paused());
        ward.set_admin(&attacker);

        // New on-chain admin syncs guardian record and clears lockdown state cleanly
        let synced = guardian.sync_admin(&ward_id);
        assert_eq!(synced, attacker);
        assert_eq!(guardian.get_ward(&ward_id).registered_admin, attacker);
        guardian.all_clear(&ward_id);
        assert!(!guardian.get_ward(&ward_id).in_lockdown);
    }

    #[test]
    fn register_monitor_rejects_spoofed_admin_when_present() {
        let (env, _owner, admin, _watcher, attacker, _ward_id, _ward, guardian, _oracle) = setup();
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let new_ward_id = env.register(WardContract, ());
        let new_ward = WardContractClient::new(&env, &new_ward_id);
        new_ward.init(&admin, &guardian.address, &sac.address(), &10);

        // Attacker cannot register a contract with admin() in Monitor-only mode
        assert_eq!(
            guardian.try_register_monitor(&new_ward_id, &attacker),
            Err(Ok(GuardianError::NotWardAdmin))
        );
        // Real admin succeeds
        guardian.register_monitor(&new_ward_id, &admin);
        assert!(!guardian.get_ward(&new_ward_id).pause_enabled);
    }
}
