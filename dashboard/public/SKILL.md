---
name: integrate-warden
description: Integrate Warden on-chain circuit-breaker lockdowns into a Stellar Soroban smart contract, register it on the Warden testnet guardian, and generate a live Secured by Warden badge and status page link.
---

# Integrate Warden into a Stellar Soroban Protocol

Use this skill to protect a Stellar Soroban contract (a **Ward**) with **Warden** on Stellar Testnet in under 5 minutes. Every watcher report is re-checked on-chain by the **guardian** contract before a **lockdown** fires, so a buggy or malicious watcher can never freeze the protocol on its own.

## Deployed Testnet Guardian

- **Network**: Stellar Testnet (`Test SDF Network ; September 2015`)
- **RPC**: `https://soroban-testnet.stellar.org`
- **Guardian contract ID**: `CDGDVDU4LGMBETANA4ASOAST5HNQZCOEEQTXEH6WTVA2MU62USD47AD5`
- **Live app**: `https://warden.cefo.dev/app/`
- **Telegram alerts bot**: `https://t.me/WardenREbot`

## Choose your integration mode

- **Option A: Active Lockdown (recommended for new or upgradeable contracts)**
  Add the 20-line pause hook (Step 1) and call `register_ward`. When a tripwire fires, the guardian re-checks on-chain and pauses your contract automatically.
- **Option B: Monitor-only (for already-deployed, non-upgradeable, or zero-admin contracts)**
  Skip Step 1 completely (zero contract edits, zero redeploys). Jump straight to Step 2 and call `register_monitor` instead of `register_ward`. The guardian still re-checks every reported tripwire on-chain, emits verified alert events, powers your live status page, and sends Telegram alerts without calling `pause()`.

## Step 1: Add the minimal Ward pause hook (Option A only)

Find the protocol's main Soroban contract (`contracts/*/src/lib.rs`) and check whether it already has `admin`, `pause`, `unpause`, and `is_paused`.

The guardian calls these entrypoints on a Ward:

```rust
pub trait WardInterface {
    fn admin(env: Env) -> Address;
    fn is_paused(env: Env) -> bool;
    fn pause(env: Env, caller: Address, hold_until: u32);
    fn unpause(env: Env, caller: Address);
    // Optional: only required if registering a VaultDrain tripwire
    fn tvl(env: Env) -> i128;
    fn outflow_in_window(env: Env, window_ledgers: u32) -> i128;
}
```

Add `Guardian`, `Paused`, and `HoldUntil` keys to the contract's `DataKey` enum (and `NotInitialized`, `NotGuardian`, `NotAdmin`, `HoldActive`, `Paused` to its error enum), store the guardian address (`CDGDVDU4LGMBETANA4ASOAST5HNQZCOEEQTXEH6WTVA2MU62USD47AD5` on testnet) in `init` or a setter, and add these functions:

```rust
pub fn pause(env: Env, caller: Address, hold_until: u32) -> Result<(), WardError> {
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
    let effective_hold = if hold_until > ledger { hold_until } else { ledger };
    env.storage().instance().set(&DataKey::Paused, &true);
    env.storage().instance().set(&DataKey::HoldUntil, &effective_hold);
    Ok(())
}

pub fn unpause(env: Env, caller: Address) -> Result<(), WardError> {
    caller.require_auth();
    let admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(WardError::NotInitialized)?;
    if caller != admin {
        return Err(WardError::NotAdmin);
    }
    let hold_until: u32 = env.storage().instance().get(&DataKey::HoldUntil).unwrap_or(0);
    if env.ledger().sequence() < hold_until {
        return Err(WardError::HoldActive);
    }

    env.storage().instance().set(&DataKey::Paused, &false);
    env.storage().instance().set(&DataKey::HoldUntil, &0u32);
    Ok(())
}

pub fn is_paused(env: Env) -> bool {
    env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
}

pub fn admin(env: Env) -> Result<Address, WardError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(WardError::NotInitialized)
}

/// Allow the Ward admin to rotate the guardian while not paused.
/// Matches `contracts/ward/src/lib.rs` (use `Option<Address>` if you also want detach support;
/// pass `'{"Some":"C..."}'` or `null` when calling `Option<Address>` from the CLI).
pub fn set_guardian(env: Env, new_guardian: Address) -> Result<(), WardError> {
    if Self::is_paused(env.clone()) {
        return Err(WardError::Paused);
    }
    let admin = Self::admin(env.clone())?;
    admin.require_auth();
    env.storage().instance().set(&DataKey::Guardian, &new_guardian);
    Ok(())
}
```

Required storage keys and errors (if not already present):

```rust
// Tested with soroban-sdk = "30.0.0" and stellar CLI 30.x
// DataKey variants: Admin, Guardian, Paused, HoldUntil
// WardError variants: NotInitialized, NotGuardian, NotAdmin, NotPaused, HoldActive, Paused
```

Including `set_guardian` ensures the protocol team can rotate or remove Warden at any time during normal operation without Warden's permission, while blocking removal during an active lockdown. For production protocols, consider adding a short timelock delay on `set_guardian` so a compromised admin key cannot remove Warden before a watcher reports the admin change.

Also note that `VaultDrain` is **reactive**: a single transaction can drain funds before a watcher submits `report()`, and withdrawals spread just under the threshold per window will not trip. Pair Warden with an in-contract per-tx or rolling withdrawal cap for defense in depth.

Then guard sensitive entrypoints (such as `withdraw`, `borrow`, `swap`, or `claim`) at the top of each function:

```rust
if Self::is_paused(env.clone()) {
    return Err(WardError::Paused);
}
```

Example unit test:

```rust
#[test]
fn pause_blocks_calls_and_respects_hold() {
    let env = Env::default();
    env.mock_all_auths();
    let ward_id = env.register(YourContract, ());
    let client = YourContractClient::new(&env, &ward_id);
    // initialize client with admin + guardian, then:
    client.pause(&guardian, &110);
    assert!(client.is_paused());
    assert!(client.try_unpause(&admin).is_err()); // HoldActive
    env.ledger().set_sequence_number(110);
    client.unpause(&admin);
    assert!(!client.is_paused());
}
```

Build, test, and deploy to Stellar testnet (if you don't already have a funded testnet key):

```bash
stellar keys generate warden-admin --network testnet --fund
stellar contract build
cargo test
stellar contract deploy \
  --wasm target/wasm32v1-none/release/<YOUR_CONTRACT>.wasm \
  --source-account warden-admin \
  --network testnet
```

## Step 2: Register the Ward and add tripwires on Stellar Testnet

Check that the testnet watcher account is active (latest transaction timestamp):

```bash
curl -s "https://horizon-testnet.stellar.org/accounts/GDW6ZYN36BD5ERSGLXWSOTLP4YQ3S23QP4ETPZEFD3CRNLVNNABAKW2M/transactions?order=desc&limit=1" | jq -r '._embedded.records[0].created_at'
```

Set the environment variables (never commit secret keys):

```bash
export GUARDIAN_ID="CDGDVDU4LGMBETANA4ASOAST5HNQZCOEEQTXEH6WTVA2MU62USD47AD5"
export WARD_ID="<YOUR_DEPLOYED_WARD_CONTRACT_ID>"
export ADMIN_PUBLIC="<YOUR_ADMIN_G_ADDRESS>"
export ADMIN_SECRET="<YOUR_ADMIN_S_SECRET_OR_STELLAR_KEY_ALIAS>"
```

**Option A (Active Lockdown)**: verifies `ward.admin() == ADMIN_PUBLIC` on-chain:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- register_ward \
  --ward "${WARD_ID}" \
  --admin "${ADMIN_PUBLIC}"
```

**Option B (Monitor-only, zero contract edits)**: works for already-deployed, non-upgradeable, or zero-admin contracts:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- register_monitor \
  --ward "${WARD_ID}" \
  --admin "${ADMIN_PUBLIC}"
```

Add one or more tripwires (thresholds are in basis points, `2000` = `20%`; windows and holds are in ledgers, ~`5s` per ledger):

1. **AdminChange (`--kind 2`)**: fastest, works on any contract with `admin()` and zero extra storage:
```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_tripwire \
  --ward "${WARD_ID}" \
  --id 2 \
  --kind 2 \
  --threshold_bps 0 \
  --window_ledgers 0 \
  --hold_ledgers 10
```

2. **OracleDeviation (`--kind 3`)**: for protocols using Reflector or any SEP-40 price feed:
```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 3 \
  --kind 3 \
  --oracle "<SEP40_ORACLE_CONTRACT_ID>" \
  --asset_symbol "<ASSET_SYMBOL>" \
  --threshold_bps 2000 \
  --window_ledgers 10 \
  --hold_ledgers 10
```

3. **OracleStale (`--kind 4`)**: locks down if the SEP-40 oracle price is older than `window_ledgers * 5` seconds:
```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 4 \
  --kind 4 \
  --oracle "<SEP40_ORACLE_CONTRACT_ID>" \
  --asset_symbol "<ASSET_SYMBOL>" \
  --threshold_bps 0 \
  --window_ledgers 12 \
  --hold_ledgers 10
```

4. **VaultDrain (`--kind 1`)**: for vaults that expose `tvl()` and `outflow_in_window(window_ledgers)`:
```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_tripwire \
  --ward "${WARD_ID}" \
  --id 1 \
  --kind 1 \
  --threshold_bps 2000 \
  --window_ledgers 10 \
  --hold_ledgers 10
```

## Step 3: Verify live status, connect Telegram alerts, and add the badge

Once registered, the Ward is automatically discovered on the Warden live app with no extra hosting required:

- **Live status page**: `https://warden.cefo.dev/app/?ward=<WARD_ID>`
- **Telegram alerts**: Open `https://t.me/WardenREbot` and send `/watch <WARD_ID>` to receive live notifications for rejected fake reports, confirmed lockdowns, and all-clear unpauses.
- **Watcher note (testnet MVP)**: The shared testnet guardian uses a watcher allowlist (`add_watcher`). Warden's allowlisted watcher automatically discovers and monitors every registered Ward; if you want to run your own watcher against `CDGDVD...7AD5`, share your watcher public key (`G...`) to be allowlisted, or deploy your own guardian from `github.com/mayorXBT/warden`.

Add the live **Secured by Warden** badge (reads live on-chain state from the guardian and links straight to the protocol's status page):

**README (Markdown):**
```markdown
[![Secured by Warden](https://warden.cefo.dev/api/badge?ward=<WARD_ID>)](https://warden.cefo.dev/app/?ward=<WARD_ID>)
```

**Landing page (HTML):**
```html
<a href="https://warden.cefo.dev/app/?ward=<WARD_ID>" target="_blank" rel="noopener noreferrer">
  <img src="https://warden.cefo.dev/api/badge?ward=<WARD_ID>" alt="Secured by Warden" height="32" />
</a>
```

## Step 4: Recovering after a lockdown (all clear)

After a lockdown fires, wait for `hold_ledgers` to elapse, then unpause as the Ward admin:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- all_clear \
  --ward "${WARD_ID}"
```

**Pause duration:** `hold_ledgers` is a *minimum* cooldown so a contract cannot be unpaused mid-attack. By default there is no automatic max expiry: after the hold ends, the Ward stays paused until the Ward admin calls `all_clear` so an unfixed bug does not re-open. If a protocol wants a hard ceiling for lost-admin protection, store `PausedAt` in `pause()` and return `false` from `is_paused()` once `env.ledger().sequence() >= paused_at.saturating_add(MAX_PAUSE_LEDGERS)`.

