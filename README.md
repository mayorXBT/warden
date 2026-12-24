# Warden

**Every watcher report is re-checked on-chain by the guardian before a lockdown fires: a buggy or malicious watcher can never freeze a protocol on its own.**

Automated, re-checked circuit-breaker lockdowns for Stellar Soroban protocols.

## Why Warden

Stellar protocols can be drained in seconds, before a team wakes up or finishes multisig signing. On February 22, 2026, the YieldBlox DAO lending pool on Blend V2 lost approximately $10.2M in an oracle manipulation drain after a thin-market trade inflated collateral prices ([Halborn post-mortem](https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026), [BlockSec analysis](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)).

Warden closes that response gap without trusting off-chain bots with a pause button.

## Headline drill: stopping the oracle spike attack

This is the attack that drained YieldBlox, and here is Warden stopping it on testnet.

`drills/oracle-spike.sh` runs against a real Stellar Asset Contract (`WUSDC`) vault and a SEP-40 compliant price feed (`USTRY/USD`, matching Reflector's consumer interface):

1. A fresh baseline price (`$1.00`) is pushed to the SEP-40 oracle.
2. A watcher submits a **fake** `OracleDeviation` report while the price is flat. The guardian reads the oracle on-chain, rejects the claim, emits `guard.rejected`, and leaves the Ward open ([tx `4dd5c18e...ae2c`](https://stellar.expert/explorer/testnet/tx/4dd5c18e7f9b2a933bf084f11f32ed42ef28ebd0f46359c8c09dea6657e0ae2c)).
3. A manipulated **10x price spike** (`$10.00`) is pushed to the oracle ([tx `a847c1ab...3073`](https://stellar.expert/explorer/testnet/tx/a847c1abde47f3cc5ed06330d119605cc8751aef44488070b2335891bc2e3073)).
4. The watcher detects a `900.00%` move within the 10-ledger window at ledger `6382213` and calls `guardian.report()`.
5. The guardian re-reads the SEP-40 oracle on-chain, confirms the deviation, and fires a lockdown at ledger `6382214` (1 ledger after detection) ([tx `b6887907...3cbc`](https://stellar.expert/explorer/testnet/tx/b688790724e13efa73ebbd2585ffafe41414f34e756715719a69028a746d3cbc)).
6. The attacker's next `withdraw(50 WUSDC)` fails with `HostError: Error(Contract, #3)` (`WardError::Paused`).

## How it works

1. A protocol (**Ward**) registers with the **guardian** contract and configures **tripwires**: `VaultDrain`, `AdminChange`, `OracleDeviation`, and `OracleStale`.
2. Off-chain **watchers** check every tripwire on every new ledger via Soroban RPC.
3. When a rule looks tripped, a watcher calls `guardian.report(watcher, ward, tripwire_id)`.
4. **The guardian ignores the watcher's claim and re-derives the condition directly from live on-chain state (the Ward or a SEP-40 oracle).**
   - If the condition **holds**: the guardian calls `ward.pause()`, starts the **hold** cooldown, and emits `guard.lockdown`.
   - If the condition **does not hold**: the guardian rejects the call, emits `guard.rejected`, and leaves the Ward open.
5. While the **hold** runs, duplicate reports are ignored (`guard.dup_ign`) and the Ward cannot be unpaused.
6. After the hold expires, only the Ward admin can trigger **all clear** (`guardian.all_clear(ward)`), which requires nested admin authorization to call `ward.unpause(admin)`.

```mermaid
flowchart LR
    W["Watchers\n(off-chain TS, every ledger)"] -->|report(ward, tripwire_id)| G["Guardian Contract\n(Soroban)"]
    G -->|1a. re-check Ward state\ntvl / outflow / admin| V["Ward Contract\n(WUSDC SAC vault)"]
    G -->|1b. re-check SEP-40 feed\nprices / lastprice| O["SEP-40 Oracle\n(Reflector interface)"]
    V -->|state| G
    O -->|price history| G
    G -->|2a. holds -> pause(hold_until)| V
    G -->|2b. false -> emit guard.rejected| E["On-Chain Events\n(Soroban RPC)"]
    G -->|2a. emit guard.lockdown| E
    E --> D["Dashboard\n(static Vite site)"]
    A["Ward Admin"] -->|after hold: all_clear(ward)| G
```

## Terminology

| Term | Meaning |
| --- | --- |
| **Warden** | The product (contracts, watcher, drills, dashboard) |
| **Ward** | A protected protocol or contract (demo uses a real `WUSDC` SAC vault) |
| **tripwire** | A rule a Ward registers (`VaultDrain`, `AdminChange`, `OracleDeviation`, `OracleStale`) |
| **watchers** | Off-chain services that evaluate tripwires every ledger |
| **guardian** | Soroban contract that re-checks a reported trip and fires lockdown |
| **trip** | A tripwire's condition being met |
| **lockdown** | The pause or freeze the guardian fires on the Ward |
| **hold** | Cooldown in ledgers after lockdown; blocks unpause and ignores duplicates |
| **all clear** | Ward admin unpausing after the hold ends |
| **calls** | Live log of checks, trips, lockdowns, rejections, and all clears |
| **drills** | Attack scripts proving lockdowns and rejected fake reports on testnet |

## Quickstart (under 5 commands)

```bash
git clone https://github.com/mayorXBT/warden.git && cd warden
./scripts/setup.sh
./scripts/fund.sh
./scripts/deploy.sh
npm --prefix watcher run watch
```

Requirements installed or checked by `scripts/setup.sh`: Rust + `wasm32v1-none`, `stellar-cli 30.0.1`, Node.js 20+.

## Testnet deployment (Protocol 30)

- **Network**: Stellar Testnet (`https://soroban-testnet.stellar.org`)
- **Test asset (`WUSDC` SAC)**: [`CBT6XSIX5GTM2HHQ44XV64SM3E2SDBKNNSF5G5IFNIGMO4M4GZGE6OCS`](https://stellar.expert/explorer/testnet/contract/CBT6XSIX5GTM2HHQ44XV64SM3E2SDBKNNSF5G5IFNIGMO4M4GZGE6OCS)
- **Guardian**: [`CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B`](https://stellar.expert/explorer/testnet/contract/CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B)
- **SEP-40 Oracle (`USTRY/USD`)**: [`CDN5IFTS2JTGE2WLPXYLB5Y5MKHM4EQGAHQVLFW3QKIO5CHY4UW3IM6L`](https://stellar.expert/explorer/testnet/contract/CDN5IFTS2JTGE2WLPXYLB5Y5MKHM4EQGAHQVLFW3QKIO5CHY4UW3IM6L)
- **Demo Ward (`WUSDC` vault)**: [`CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH`](https://stellar.expert/explorer/testnet/contract/CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH)

### Verified drill transactions

| Event | Ledger | Transaction |
| --- | --- | --- |
| **Rejected fake oracle report** (`guard.rejected`, tw#3) | 6382210 | [`4dd5c18e...ae2c`](https://stellar.expert/explorer/testnet/tx/4dd5c18e7f9b2a933bf084f11f32ed42ef28ebd0f46359c8c09dea6657e0ae2c) |
| **Oracle 10x price spike** (`oracle.price`, `$1 -> $10`) | 6382210 | [`a847c1ab...3073`](https://stellar.expert/explorer/testnet/tx/a847c1abde47f3cc5ed06330d119605cc8751aef44488070b2335891bc2e3073) |
| **Oracle lockdown** (`guard.lockdown`, tw#3, 1L from detect) | 6382214 | [`b6887907...3cbc`](https://stellar.expert/explorer/testnet/tx/b688790724e13efa73ebbd2585ffafe41414f34e756715719a69028a746d3cbc) |
| **All clear after oracle hold** (`guard.all_clr`) | 6382225 | [`d2bc8549...7a29`](https://stellar.expert/explorer/testnet/tx/d2bc854963dd4071f321adedeba92dd52e90f5947d35be62cd9eb268732b7a29) |
| **Drain withdraw** (`300 WUSDC` SAC transfer, 30%) | 6382227 | [`02452205...d20e`](https://stellar.expert/explorer/testnet/tx/02452205717c16ef2de5e327c86f11ae10c8fed4293550527e30340b9a59d20e) |
| **Drain lockdown** (`guard.lockdown`, tw#1, 2L from detect) | 6382229 | [`3e87dede...4bcb`](https://stellar.expert/explorer/testnet/tx/3e87dede601ab6c915d238b6f8ea8ecca4b0ff5f025ad486c07293da6df94bcb) |
| **Duplicate ignored during hold** (`guard.dup_ign`, tw#3) | 6382230 | [`06246456...91cd`](https://stellar.expert/explorer/testnet/tx/062464569be1ae8cb2f6695945d89c0fa0cccfd5d2f3249a727c3440ca3c91cd) |
| **Duplicate ignored during hold** (`guard.dup_ign`, tw#4) | 6382231 | [`9d02d014...55a2`](https://stellar.expert/explorer/testnet/tx/9d02d01438d630387131b137622ec9a904a671f99e70e69453c01a86711255a2) |
| **Duplicate ignored during hold** (`guard.dup_ign`, tw#1) | 6382232 | [`2188d38f...fd9a`](https://stellar.expert/explorer/testnet/tx/2188d38f4d2966b0654639250d9611bf59bc86ca3ba74bd136d210bb0086fd9a) |
| **All clear after drain hold** (`guard.all_clr`) | 6382241 | [`9e2b3242...2d15`](https://stellar.expert/explorer/testnet/tx/9e2b3242d06e70ecaf601aab7c2eeb75d52175bac9539a7a73368db7f3ae2d15) |
| **Admin-change attack** (`ward.admin_ch`) | 6382242 | [`51de5260...0af0`](https://stellar.expert/explorer/testnet/tx/51de5260fc29f282a902d218803fa29be8aea8a0500710feba60c3be06940af0) |
| **Admin-change lockdown** (`guard.lockdown`, tw#2) | 6382244 | [`4a537e82...94fc`](https://stellar.expert/explorer/testnet/tx/4a537e826edd8ce64b6a080a75bdbbc1df6937e7c4fe8829b97d9595ecf194fc) |
| **Final all clear** (`guard.all_clr`, Ward open) | 6382255 | [`6ebe331d...c1f9`](https://stellar.expert/explorer/testnet/tx/6ebe331dc18042575bf2f1cdcb2ed421dc1f0793ba904563c30b313e1f50c1f9) |

## Repository layout

- `contracts/ward`: Demo vault holding a real `WUSDC` Stellar Asset Contract (SAC) token with `transfer`, live `tvl()` balance check, rolling-window outflow tracking, guardian-only `pause`, and admin-only `unpause` after hold.
- `contracts/guardian`: Tripwire registry (`VaultDrain`, `AdminChange`, `OracleDeviation`, `OracleStale`), watcher allowlist, on-chain re-check logic, hold enforcement, `all_clear`, and contract events.
- `contracts/oracle`: Demo SEP-40 price feed contract (`base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`) matching Reflector's consumer interface.
- `watcher/`: Node + TypeScript watcher (`npm run watch` and `npm run watch:once`) using `@stellar/stellar-sdk 17.4.0`.
- `drills/`: Runnable testnet scripts: `oracle-spike.sh`, `drain.sh`, `admin-takeover.sh`, `fake-report.sh`, `all-clear.sh`.
- `dashboard/`: Static Vite site reading live testnet state, SEP-40 oracle price, and Guardian events directly from Soroban RPC (deployable directly on Vercel).
- `scripts/`: `setup.sh`, `fund.sh`, `deploy.sh`.
- `SPIKE.md`, `DECISIONS.md`: Spike findings and architectural decisions.

## Tests and drills

```bash
# Contract unit tests (Ward + Guardian + Oracle)
cargo test

# TypeScript builds
npm --prefix watcher run build
npm --prefix dashboard run build

# Live testnet drills (after ./scripts/fund.sh && ./scripts/deploy.sh)
./drills/oracle-spike.sh
./drills/all-clear.sh
./drills/drain.sh
./drills/all-clear.sh
./drills/admin-takeover.sh
./drills/all-clear.sh
./drills/oracle-stale.sh
./drills/all-clear.sh
```

### Oracle keep-alive mode

During normal operation, run the watcher with `--keep-alive` so it re-pushes the current `USTRY/USD` price every 30 seconds and keeps the `OracleStale` tripwire healthy (`OK`):

```bash
npm --prefix watcher run watch:keepalive
```

`./drills/oracle-stale.sh` automatically pauses keep-alive while it runs (using `watcher/.keepalive.pause`) so the feed can go stale and trigger a real lockdown, then resumes keep-alive on exit.

## Live demo

`dashboard/` is a two-page Vite + TypeScript site (`/` landing page and `/app` live demo) built on `@stellar/stellar-sdk 17.4.0`. No private keys or signing ever touch the browser.

- **`/` (Landing page)**: Terminal hero showing the oracle-spike lockdown sequence, YieldBlox motivation, 4-step architecture, tripwire specs, testnet proof hashes, and the Rust pause hook.
- **`/app` (Live demo)**: One-screen live testnet verifier for judges:
  - **Ward card**: Protected `WUSDC` demo Ward status (`Armed` or `In lockdown` with hold countdown), plus Ward, guardian, and oracle addresses linked to Stellar Expert testnet.
  - **Tripwires**: Active oracle rules (`Oracle deviation` and `Stale oracle`) with on-chain thresholds and live `OK` / `Tripped` state.
  - **Calls**: Live watcher feed polled every 5 seconds (newest first) showing ledger number, rule, result, and Stellar Expert `tx` links whenever the guardian acts. Falls back to `dashboard/public/events-snapshot.json` when live RPC history is slow or outside retention.
  - **Run drill & Reset**: Click **Run drill** to fire a real 10x `USTRY/USD` oracle spike on testnet (`$1.00 -> $10.00`), watch the tripwire trip, the guardian re-check on-chain, and lockdown pause the Ward step by step. Click **Reset** to restore the oracle to `$1.00`, wait for the hold to end, and call `all_clear` so the Ward re-arms.

Run the live demo locally (reads testnet keys from `.env` strictly on the server side via `/api/drill` and `/api/reset`):

```bash
cd dashboard
npm install
npm run dev
# Open http://localhost:5173/ (landing) and http://localhost:5173/app (live demo)
```

For a production build preview:

```bash
npm run build
npm run preview -- --port 4173
```

Refresh the committed fallback snapshot after running new drills:

```bash
node scripts/snapshot-events.mjs
```

Deploy to Vercel with the project root set to `dashboard`. `vercel.json` routes `/`, `/app`, and `/api/*`. If `ADMIN_SECRET` and `WATCHER_SECRET` are not set in the host environment, `/app` remains fully live in read-only mode and drills can be triggered from the CLI (`./drills/oracle-spike.sh` and `./drills/all-clear.sh`).

## What's mocked

This MVP intentionally keeps the following mocked so judges can verify what is real:

- **Watcher staking, slashing, and multi-watcher consensus** are not built. They are mocked with a single-owner allowlist (`add_watcher` / `remove_watcher`) inside `contracts/guardian`.
- **Oracle price updates** in `contracts/oracle` are pushed by a single admin key (`push_price`) for repeatable testnet drills. The read interface strictly follows SEP-40, so the guardian can point directly at a decentralized feed like Reflector without contract changes.
- **Asset** is a testnet classic asset (`WUSDC`) issued by a demo account and wrapped with its real Stellar Asset Contract.

## Roadmap

1. Wire `OracleDeviation` and `OracleStale` directly to live Reflector feeds on testnet and mainnet.
2. Permissionless watcher staking and slashing for spam or invalid reports.
3. Multi-watcher quorum reporting for non-deterministic or cross-pool rules.
4. SDK helpers and reference integrations for Blend pools and other Soroban protocols.
