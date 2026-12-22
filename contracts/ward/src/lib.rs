#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Vec,
};

/// Maximum retention window (in ledgers) for outflow tracking entries.
const MAX_OUTFLOW_WINDOW: u32 = 1000;
/// Hard cap on stored outflow entries to keep storage bounded.
const MAX_OUTFLOW_ENTRIES: u32 = 64;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum WardError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    NotPaused = 4,
    NotGuardian = 5,
    NotAdmin = 6,
    HoldActive = 7,
    InvalidAmount = 8,
    InsufficientBalance = 9,
    InsufficientTvl = 10,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutflowEntry {
    pub ledger: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    Guardian,
    Paused,
    HoldUntil,
    Tvl,
    Balance(Address),
    Outflows,
    DefaultWindow,
}

#[contractevent(topics = ["ward", "deposit"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositEvent {
    #[topic]
    pub user: Address,
    pub amount: i128,
    pub tvl: i128,
}

#[contractevent(topics = ["ward", "withdraw"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawEvent {
    #[topic]
    pub user: Address,
    pub amount: i128,
    pub tvl: i128,
    pub ledger: u32,
}

#[contractevent(topics = ["ward", "lockdown"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LockdownEvent {
    #[topic]
    pub caller: Address,
    pub hold_until: u32,
    pub ledger: u32,
}

#[contractevent(topics = ["ward", "all_clr"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllClearEvent {
    #[topic]
    pub caller: Address,
    pub ledger: u32,
}

#[contractevent(topics = ["ward", "admin_ch"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChangedEvent {
    #[topic]
    pub old_admin: Address,
    pub new_admin: Address,
}

#[contract]
pub struct WardContract;

#[contractimpl]
impl WardContract {
    /// Initialize the demo Ward with an admin, guardian contract, and default rolling window.
    pub fn init(
        env: Env,
        admin: Address,
        guardian: Address,
        default_window: u32,
    ) -> Result<(), WardError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(WardError::AlreadyInitialized);
        }
        admin.require_auth();

        let window = if default_window == 0 { 10 } else { default_window };
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::HoldUntil, &0u32);
        env.storage().instance().set(&DataKey::Tvl, &0i128);
        env.storage().instance().set(&DataKey::DefaultWindow, &window);
        let empty: Vec<OutflowEntry> = Vec::new(&env);
        env.storage().persistent().set(&DataKey::Outflows, &empty);
        Ok(())
    }

    /// Deposit funds into the Ward vault (simulated internal ledger accounting).
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, WardError> {
        Self::require_init(&env)?;
        if Self::is_paused(env.clone()) {
            return Err(WardError::Paused);
        }
        if amount <= 0 {
            return Err(WardError::InvalidAmount);
        }
        from.require_auth();

        let bal_key = DataKey::Balance(from.clone());
        let old_bal: i128 = env.storage().persistent().get(&bal_key).unwrap_or(0);
        let new_bal = old_bal + amount;
        env.storage().persistent().set(&bal_key, &new_bal);

        let new_tvl = Self::tvl(env.clone()) + amount;
        env.storage().instance().set(&DataKey::Tvl, &new_tvl);

        DepositEvent {
            user: from,
            amount,
            tvl: new_tvl,
        }
        .publish(&env);

        Ok(new_tvl)
    }

    /// Withdraw funds from the Ward vault and record the outflow in the rolling window.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, WardError> {
        Self::require_init(&env)?;
        if Self::is_paused(env.clone()) {
            return Err(WardError::Paused);
        }
        if amount <= 0 {
            return Err(WardError::InvalidAmount);
        }
        to.require_auth();

        let bal_key = DataKey::Balance(to.clone());
        let old_bal: i128 = env.storage().persistent().get(&bal_key).unwrap_or(0);
        if old_bal < amount {
            return Err(WardError::InsufficientBalance);
        }
        let current_tvl = Self::tvl(env.clone());
        if current_tvl < amount {
            return Err(WardError::InsufficientTvl);
        }

        env.storage().persistent().set(&bal_key, &(old_bal - amount));
        let new_tvl = current_tvl - amount;
        env.storage().instance().set(&DataKey::Tvl, &new_tvl);

        let ledger = env.ledger().sequence();
        Self::record_outflow(&env, ledger, amount);

        WithdrawEvent {
            user: to,
            amount,
            tvl: new_tvl,
            ledger,
        }
        .publish(&env);

        Ok(new_tvl)
    }

    /// Lock down (pause) the Ward. Only the configured guardian contract may call this.
    pub fn pause(env: Env, caller: Address, hold_until: u32) -> Result<(), WardError> {
        Self::require_init(&env)?;
        caller.require_auth();

        let guardian: Address = env
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .ok_or(WardError::NotInitialized)?;
        if caller != guardian {
            return Err(WardError::NotGuardian);
        }

        let ledger = env.ledger().sequence();
        env.storage().instance().set(&DataKey::Paused, &true);
        let effective_hold = if hold_until > ledger { hold_until } else { ledger };
        env.storage()
            .instance()
            .set(&DataKey::HoldUntil, &effective_hold);

        LockdownEvent {
            caller,
            hold_until: effective_hold,
            ledger,
        }
        .publish(&env);

        Ok(())
    }

    /// Clear the lockdown (unpause) the Ward. Only the admin may call this, and only after the hold ends.
    pub fn unpause(env: Env, caller: Address) -> Result<(), WardError> {
        Self::require_init(&env)?;
        caller.require_auth();

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WardError::NotInitialized)?;
        if caller != admin {
            return Err(WardError::NotAdmin);
        }
        if !Self::is_paused(env.clone()) {
            return Err(WardError::NotPaused);
        }

        let hold_until: u32 = env
            .storage()
            .instance()
            .get(&DataKey::HoldUntil)
            .unwrap_or(0);
        let ledger = env.ledger().sequence();
        if ledger < hold_until {
            return Err(WardError::HoldActive);
        }

        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::HoldUntil, &0u32);

        AllClearEvent { caller, ledger }.publish(&env);

        Ok(())
    }

    /// Transfer admin role. Used both for governance rotation and the admin-takeover drill.
    pub fn set_admin(env: Env, new_admin: Address) -> Result<(), WardError> {
        Self::require_init(&env)?;
        let old_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WardError::NotInitialized)?;
        old_admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        AdminChangedEvent {
            old_admin,
            new_admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Update the guardian contract address. Admin only.
    pub fn set_guardian(env: Env, new_guardian: Address) -> Result<(), WardError> {
        Self::require_init(&env)?;
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WardError::NotInitialized)?;
        admin.require_auth();

        env.storage().instance().set(&DataKey::Guardian, &new_guardian);
        Ok(())
    }

    /// Current total value locked.
    pub fn tvl(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Tvl).unwrap_or(0)
    }

    /// Balance of a given account in the demo vault.
    pub fn balance_of(env: Env, user: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(user))
            .unwrap_or(0)
    }

    /// Sum of outflows recorded within the given rolling window (in ledgers, inclusive).
    /// Passing 0 uses the Ward's configured default window.
    pub fn outflow_in_window(env: Env, window_ledgers: u32) -> i128 {
        let window = if window_ledgers == 0 {
            env.storage()
                .instance()
                .get(&DataKey::DefaultWindow)
                .unwrap_or(10u32)
        } else {
            window_ledgers
        };
        let current = env.ledger().sequence();
        let entries: Vec<OutflowEntry> = env
            .storage()
            .persistent()
            .get(&DataKey::Outflows)
            .unwrap_or_else(|| Vec::new(&env));

        let mut total: i128 = 0;
        for entry in entries.iter() {
            if current.saturating_sub(entry.ledger) <= window {
                total += entry.amount;
            }
        }
        total
    }

    /// Current admin address.
    pub fn admin(env: Env) -> Result<Address, WardError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WardError::NotInitialized)
    }

    /// Configured guardian address.
    pub fn guardian(env: Env) -> Result<Address, WardError> {
        env.storage()
            .instance()
            .get(&DataKey::Guardian)
            .ok_or(WardError::NotInitialized)
    }

    /// Whether the Ward is currently in lockdown.
    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
    }

    /// Ledger sequence until which the hold remains active (0 if not held).
    pub fn hold_until(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::HoldUntil)
            .unwrap_or(0)
    }

    /// Default rolling outflow window in ledgers.
    pub fn default_window(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::DefaultWindow)
            .unwrap_or(10)
    }

    fn require_init(env: &Env) -> Result<(), WardError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(WardError::NotInitialized);
        }
        Ok(())
    }

    fn record_outflow(env: &Env, ledger: u32, amount: i128) {
        let existing: Vec<OutflowEntry> = env
            .storage()
            .persistent()
            .get(&DataKey::Outflows)
            .unwrap_or_else(|| Vec::new(env));

        let mut pruned: Vec<OutflowEntry> = Vec::new(env);
        let mut merged_current = false;

        for mut entry in existing.iter() {
            if ledger.saturating_sub(entry.ledger) <= MAX_OUTFLOW_WINDOW {
                if entry.ledger == ledger {
                    entry.amount += amount;
                    merged_current = true;
                }
                pruned.push_back(entry);
            }
        }

        if !merged_current {
            pruned.push_back(OutflowEntry { ledger, amount });
        }

        // Trim oldest entries if above hard cap.
        while pruned.len() > MAX_OUTFLOW_ENTRIES {
            pruned.remove(0);
        }

        env.storage().persistent().set(&DataKey::Outflows, &pruned);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, Env};

    fn setup() -> (Env, Address, Address, Address, WardContractClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        let contract_id = env.register(WardContract, ());
        let client = WardContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let guardian = Address::generate(&env);
        let user = Address::generate(&env);
        client.init(&admin, &guardian, &10);
        (env, admin, guardian, user, client)
    }

    #[test]
    fn deposit_withdraw_and_rolling_window() {
        let (env, _admin, _guardian, user, client) = setup();
        client.deposit(&user, &1_000);
        assert_eq!(client.tvl(), 1_000);
        assert_eq!(client.balance_of(&user), 1_000);

        client.withdraw(&user, &150);
        env.ledger().set_sequence_number(105);
        client.withdraw(&user, &100);
        assert_eq!(client.tvl(), 750);
        assert_eq!(client.outflow_in_window(&10), 250);

        // Advance past first withdrawal's window (111 - 100 = 11 > 10)
        env.ledger().set_sequence_number(111);
        assert_eq!(client.outflow_in_window(&10), 100);
    }

    #[test]
    fn pause_only_by_guardian_and_unpause_after_hold() {
        let (env, admin, guardian, user, client) = setup();
        client.deposit(&user, &500);

        // Random user cannot pause
        assert_eq!(client.try_pause(&user, &120), Err(Ok(WardError::NotGuardian)));
        // Admin cannot pause either
        assert_eq!(client.try_pause(&admin, &120), Err(Ok(WardError::NotGuardian)));

        // Guardian pauses with hold until ledger 120
        client.pause(&guardian, &120);
        assert!(client.is_paused());
        assert_eq!(client.hold_until(), 120);

        // Withdraw fails while paused
        assert_eq!(client.try_withdraw(&user, &100), Err(Ok(WardError::Paused)));

        // Non-admin cannot unpause
        assert_eq!(client.try_unpause(&guardian), Err(Ok(WardError::NotAdmin)));

        // Admin cannot unpause during hold
        env.ledger().set_sequence_number(119);
        assert_eq!(client.try_unpause(&admin), Err(Ok(WardError::HoldActive)));

        // Admin can unpause at or after hold_until
        env.ledger().set_sequence_number(120);
        client.unpause(&admin);
        assert!(!client.is_paused());
        assert_eq!(client.hold_until(), 0);

        // Withdraw works again
        client.withdraw(&user, &100);
        assert_eq!(client.tvl(), 400);
    }

    #[test]
    fn admin_change_updates_admin() {
        let (env, _admin, _guardian, _user, client) = setup();
        let new_admin = Address::generate(&env);
        client.set_admin(&new_admin);
        assert_eq!(client.admin(), new_admin);
    }
}
