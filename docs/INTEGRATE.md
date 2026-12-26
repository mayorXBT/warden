# Protect your protocol in 4 steps

This guide shows how to connect an existing Stellar Soroban contract (a **Ward**) to the Warden **guardian** so off-chain **watchers** can trigger on-chain, re-checked **lockdowns**.

Every contract call, parameter, and environment variable below comes directly from `contracts/` and `watcher/`.

## Step 1: Make your contract a Ward

The guardian calls your contract using the `WardInterface` defined in [`contracts/guardian/src/lib.rs`](../contracts/guardian/src/lib.rs):

```rust
pub trait WardInterface {
    fn tvl(env: Env) -> i128;
    fn outflow_in_window(env: Env, window_ledgers: u32) -> i128;
    fn admin(env: Env) -> Address;
    fn is_paused(env: Env) -> bool;
    fn pause(env: Env, caller: Address, hold_until: u32);
    fn unpause(env: Env, caller: Address);
}
```

- Every Ward must implement `pause`, `unpause`, `is_paused`, and `admin`.
- If you register a `VaultDrain` tripwire, also implement `tvl` and `outflow_in_window`.
- Only the configured guardian contract may call `pause`. Only your protocol admin may call `unpause`, and only after `hold_until`.

Minimal snippet taken from [`contracts/ward/src/lib.rs`](../contracts/ward/src/lib.rs):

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
```

Guard sensitive entrypoints (such as `withdraw`, `borrow`, or `deposit`) at the top of each function:

```rust
if Self::is_paused(env.clone()) {
    return Err(WardError::Paused);
}
```

## Step 2: Register with the guardian

Register your Ward with the deployed testnet guardian (`CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B`, or your own guardian deployment):

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- register_ward \
  --ward "${WARD_ID}" \
  --admin "${ADMIN_PUBLIC}"
```

Then add one or more **tripwires** as the registered Ward admin. Thresholds are in basis points (`2000` = `20%`). Windows and holds are in ledgers (`1` ledger is about `5` seconds).

### VaultDrain (`--kind 1`)

Locks down when rolling outflow exceeds `threshold_bps` of `tvl + outflow` inside `window_ledgers`. Example: over 20% outflow within 10 ledgers (~50s), 10-ledger hold:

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

### AdminChange (`--kind 2`)

Locks down if `ward.admin()` no longer matches the registered admin. Example: 10-ledger hold:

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

### OracleDeviation (`--kind 3`)

Locks down if a SEP-40 price feed moves more than `threshold_bps` inside `window_ledgers` (~`5s` per ledger). Example: over 20% move in 10 ledgers (~50s), 10-ledger hold:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 3 \
  --kind 3 \
  --oracle "${ORACLE_ID}" \
  --asset_symbol USTRY \
  --threshold_bps 2000 \
  --window_ledgers 10 \
  --hold_ledgers 10
```

### OracleStale (`--kind 4`)

Locks down if the latest SEP-40 price timestamp is older than `window_ledgers * 5` seconds. Example: older than 12 ledgers (~60s), 10-ledger hold:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 4 \
  --kind 4 \
  --oracle "${ORACLE_ID}" \
  --asset_symbol USTRY \
  --threshold_bps 0 \
  --window_ledgers 12 \
  --hold_ledgers 10
```

## Step 3: Run a watcher

Anyone can run a watcher safely because the guardian re-checks every reported condition on-chain before firing a lockdown.

The watcher discovers all registered Wards automatically by calling `guardian.list_wards()` and `guardian.list_tripwires(ward)` every ledger. You do not need to hardcode your Ward address in the watcher.

Set these environment variables in `.env` (or your host environment):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GUARDIAN_CONTRACT_ID` | Yes | none | Guardian contract address |
| `WATCHER_SECRET` | Yes | none | 56-character Stellar secret key (`S...`) that signs `report()` |
| `STELLAR_RPC_URL` | No | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint |
| `STELLAR_NETWORK_PASSPHRASE` | No | `Test SDF Network ; September 2015` | Network passphrase |
| `WATCHER_POLL_MS` | No | `3000` | Poll interval in milliseconds |
| `WATCHER_CALLS_FILE` | No | `watcher/calls.jsonl` | Local JSONL log of watcher calls |
| `DISCORD_WEBHOOK_URL` | No | none | Discord webhook for lockdown, rejected, and all-clear alerts |
| `SLACK_WEBHOOK_URL` | No | none | Slack incoming webhook for alerts |
| `TELEGRAM_BOT_TOKEN` | No | none | Telegram bot token (pair with `TELEGRAM_CHAT_ID`) |
| `TELEGRAM_CHAT_ID` | No | none | Telegram chat or channel ID for alerts |
| `ALERT_WEBHOOK_URL` | No | none | Generic JSON webhook (PagerDuty, Opsgenie, n8n, custom) |
| `WARDEN_DASHBOARD_URL` | No | `https://warden.cefo.dev` | Base URL used for Ward status links inside alerts |

Start the watcher:

```bash
npm --prefix watcher install
npm --prefix watcher run watch
```

For a single check pass (useful in tests or cron jobs):

```bash
npm --prefix watcher run watch:once
```

To verify your Discord, Slack, Telegram, or webhook alerts without waiting for a real trip:

```bash
npm --prefix watcher run test-alert
```

To track your Ward live in the browser without self-hosting, open the hosted status page with your contract ID (or select it from the Ward dropdown on `/app`):

```text
https://warden.cefo.dev/app/?ward=<YOUR_WARD_CONTRACT_ID>
```

To receive automatic Telegram alerts for your Ward with zero bot setup, click **Alerts** on your Ward's status page or message [@WardenREbot](https://t.me/WardenREbot) on Telegram:

```text
/watch <YOUR_WARD_CONTRACT_ID>
```

A background worker scans guardian events every minute and notifies every subscriber of your Ward when a lockdown fires, a fake report is rejected, or the admin sends all clear. You can also check live on-chain status anytime with `/status`.

**Current MVP limit:** `guardian.report()` currently checks an owner-managed allowlist (`is_watcher_allowed`). Before a new watcher address can submit reports, the guardian owner must allowlist it:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${GUARDIAN_OWNER_SECRET}" \
  --network testnet \
  -- add_watcher \
  --watcher "${WATCHER_PUBLIC}"
```

## Step 4: After a lockdown

When a tripwire fires, the guardian calls `ward.pause(guardian, hold_until)` and sets `hold_until = current_ledger + hold_ledgers`.

While the **hold** is active (`current_ledger < hold_until`):

- User withdrawals and deposits guarded by `is_paused()` fail immediately.
- Duplicate watcher reports for the Ward return `IgnoredHoldActive` and emit `guard.dup_ign`.
- Calling `all_clear` or `unpause` fails with `HoldActive`.

Once `current_ledger >= hold_until`, the Ward admin reopens the contract with **all clear**:

```bash
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- all_clear \
  --ward "${WARD_ID}"
```

`guardian.all_clear` checks `admin.require_auth()` and calls `ward.unpause(admin)` in the same transaction, clearing lockdown and re-arming the Ward.

## FAQ

**Can a watcher freeze my protocol by mistake?**
No. The guardian never trusts a watcher's numbers. When `report()` is called, the guardian reads your Ward contract or SEP-40 oracle directly on-chain and re-evaluates the tripwire. If the condition does not hold, the guardian rejects the report (`guard.rejected`) and leaves your Ward open.

**Who can unpause a Ward?**
Only the registered Ward admin, and only after the hold expires. Watchers cannot unpause, and the guardian owner cannot unpause your Ward.

**What does it cost?**
Standard Stellar Soroban network fees only. Normal ledger polling uses `simulateTransaction` over RPC and costs zero XLM. You only pay transaction fees when registering a Ward, adding tripwires, submitting a `report()`, or running `all_clear()`.

**Does it work with Reflector or any SEP-40 oracle?**
Yes, for any SEP-40 oracle exposing `lastprice`, `prices(asset, records)`, `decimals`, and `resolution`. Note that `add_oracle_tripwire` currently queries `Asset::Other(Symbol)` (such as external USD ticker feeds on Reflector); support for `Asset::Stellar(Address)` feeds is on the roadmap below.

## Roadmap (what is not built yet for production integrations)

- **Permissionless watcher staking and slashing**: Replace the current owner-managed `add_watcher` allowlist so any watcher can stake and report without manual onboarding.
- **`Asset::Stellar(Address)` oracle feeds**: Extend `add_oracle_tripwire` to accept Stellar token contract addresses in addition to `Asset::Other(Symbol)`.
- **Tripwire lifecycle management**: Add `update_tripwire`, `set_tripwire_enabled`, and `update_registered_admin` helpers on the guardian so teams can adjust thresholds or rotate admins without re-registering.
- **Reusable Rust mixin crate**: Publish a small `warden-ward` crate for the `pause`/`unpause` and rolling outflow boilerplate.
- **Mainnet deployment**: Deploy and verify the guardian contract on Stellar Mainnet.
