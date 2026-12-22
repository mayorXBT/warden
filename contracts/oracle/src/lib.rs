#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol, Vec,
};

const MAX_HISTORY_RECORDS: u32 = 64;

/// SEP-40 PriceData struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// SEP-40 Asset identifier enum.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 Oracle Consumer Interface.
pub trait PriceFeedTrait {
    fn base(env: Env) -> Asset;
    fn assets(env: Env) -> Vec<Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidPrice = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    Base,
    Assets,
    Decimals,
    Resolution,
    History(Asset),
}

#[contractevent(topics = ["oracle", "price"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceUpdatedEvent {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct DemoOracleContract;

#[contractimpl]
impl DemoOracleContract {
    /// Initialize the demo SEP-40 oracle feed.
    /// `decimals` and `resolution` (seconds) follow SEP-40 and are fixed at init.
    pub fn init(
        env: Env,
        admin: Address,
        base: Asset,
        decimals: u32,
        resolution: u32,
    ) -> Result<(), OracleError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(OracleError::AlreadyInitialized);
        }
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Base, &base);
        env.storage()
            .instance()
            .set(&DataKey::Assets, &Vec::<Asset>::new(&env));
        env.storage().instance().set(&DataKey::Decimals, &decimals);
        env.storage()
            .instance()
            .set(&DataKey::Resolution, &resolution);
        Ok(())
    }

    /// Push a new price record for an asset (admin only, for testnet demos and drills).
    /// Records are stored oldest-to-newest internally and returned newest-first by `prices`.
    pub fn push_price(env: Env, asset: Asset, price: i128) -> Result<PriceData, OracleError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)?;
        admin.require_auth();
        if price <= 0 {
            return Err(OracleError::InvalidPrice);
        }
        let timestamp = env.ledger().timestamp();
        Self::store_record(&env, asset, price, timestamp)
    }

    /// Push a price record with an explicit timestamp (admin only).
    /// Useful in unit tests and staleness drills to simulate an old oracle update.
    pub fn push_price_at(
        env: Env,
        asset: Asset,
        price: i128,
        timestamp: u64,
    ) -> Result<PriceData, OracleError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)?;
        admin.require_auth();
        if price <= 0 {
            return Err(OracleError::InvalidPrice);
        }
        Self::store_record(&env, asset, price, timestamp)
    }

    /// Return the oracle admin address (non-SEP-40 helper).
    pub fn admin(env: Env) -> Result<Address, OracleError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(OracleError::NotInitialized)
    }

    fn store_record(
        env: &Env,
        asset: Asset,
        price: i128,
        timestamp: u64,
    ) -> Result<PriceData, OracleError> {
        let mut assets: Vec<Asset> = env
            .storage()
            .instance()
            .get(&DataKey::Assets)
            .unwrap_or_else(|| Vec::new(env));
        if !assets.contains(&asset) {
            assets.push_back(asset.clone());
            env.storage().instance().set(&DataKey::Assets, &assets);
        }

        let key = DataKey::History(asset.clone());
        let mut history: Vec<PriceData> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(env));

        let entry = PriceData { price, timestamp };
        history.push_back(entry.clone());
        while history.len() > MAX_HISTORY_RECORDS {
            history.remove(0);
        }
        env.storage().persistent().set(&key, &history);

        PriceUpdatedEvent {
            asset,
            price,
            timestamp,
        }
        .publish(env);

        Ok(entry)
    }
}

#[contractimpl]
impl PriceFeedTrait for DemoOracleContract {
    fn base(env: Env) -> Asset {
        env.storage()
            .instance()
            .get(&DataKey::Base)
            .expect("oracle not initialized")
    }

    fn assets(env: Env) -> Vec<Asset> {
        env.storage()
            .instance()
            .get(&DataKey::Assets)
            .unwrap_or_else(|| Vec::new(&env))
    }

    fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Decimals)
            .unwrap_or(14)
    }

    fn resolution(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Resolution)
            .unwrap_or(300)
    }

    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let history: Vec<PriceData> = env
            .storage()
            .persistent()
            .get(&DataKey::History(asset))?;
        for entry in history.iter().rev() {
            if entry.timestamp == timestamp {
                return Some(entry);
            }
        }
        None
    }

    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        if records == 0 {
            return None;
        }
        let history: Vec<PriceData> = env
            .storage()
            .persistent()
            .get(&DataKey::History(asset))?;
        if history.is_empty() {
            return None;
        }
        let mut out: Vec<PriceData> = Vec::new(&env);
        let len = history.len();
        let count = if records < len { records } else { len };
        // Return newest-first, matching Reflector's SEP-40 convention.
        for i in 0..count {
            let idx = len - 1 - i;
            if let Some(item) = history.get(idx) {
                out.push_back(item);
            }
        }
        Some(out)
    }

    fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let history: Vec<PriceData> = env
            .storage()
            .persistent()
            .get(&DataKey::History(asset))?;
        let len = history.len();
        if len == 0 {
            return None;
        }
        history.get(len - 1)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, symbol_short, Env};

    #[test]
    fn sep40_interface_stores_and_queries_prices() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);

        let admin = Address::generate(&env);
        let id = env.register(DemoOracleContract, ());
        let client = DemoOracleContractClient::new(&env, &id);

        let usd = Asset::Other(symbol_short!("USD"));
        let ustry = Asset::Other(symbol_short!("USTRY"));
        client.init(&admin, &usd, &14, &300);

        assert_eq!(client.base(), usd);
        assert_eq!(client.decimals(), 14);
        assert_eq!(client.resolution(), 300);
        assert_eq!(client.lastprice(&ustry), None);

        client.push_price(&ustry, &1_0000_0000_0000_00);
        env.ledger().set_timestamp(1_010);
        client.push_price(&ustry, &10_0000_0000_0000_00);

        let last = client.lastprice(&ustry).unwrap();
        assert_eq!(last.price, 10_0000_0000_0000_00);
        assert_eq!(last.timestamp, 1_010);

        let recent = client.prices(&ustry, &2).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent.get(0).unwrap().price, 10_0000_0000_0000_00);
        assert_eq!(recent.get(1).unwrap().price, 1_0000_0000_0000_00);

        let at_1000 = client.price(&ustry, &1_000).unwrap();
        assert_eq!(at_1000.price, 1_0000_0000_0000_00);
        assert_eq!(client.assets().len(), 1);
    }
}
