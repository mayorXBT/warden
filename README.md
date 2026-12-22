# Warden

**Every watcher report is re-checked on-chain by the guardian before a lockdown fires — a buggy or malicious watcher can never freeze a protocol on its own.**

Automated, re-checked circuit-breaker lockdowns for Stellar Soroban protocols.

## Why Warden

Stellar protocols can be drained in seconds, before a team wakes up or finishes multisig signing. On February 22, 2026, the YieldBlox DAO lending pool on Blend V2 lost approximately $10.2M in an oracle manipulation drain after a thin-market trade inflated collateral prices ([Halborn post-mortem](https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026), [BlockSec analysis](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)).

Warden closes that response gap without trusting off-chain bots with a pause button.

## How it works

1. A protocol (**Ward**) registers with the **guardian** contract and configures one or more **tripwires** (for example: vault outflow > 20% of TVL within 10 ledgers, or an unexpected admin change).
2. Off-chain **watchers** check every tripwire on every new ledger via Soroban RPC.
3. When a rule looks tripped, a watcher calls `guardian.report(watcher, ward, tripwire_id)`.
4. **The guardian ignores the watcher's claim and re-derives the condition directly from the Ward's live on-chain state.**
   - If the condition **holds**: the guardian calls `ward.pause()`, starts the **hold** cooldown, and emits a `guard.lockdown` event.
   - If the condition **does not hold**: the guardian rejects the call, emits a `guard.rejected` event, and leaves the Ward open.
5. While the **hold** runs, duplicate reports are ignored (`guard.dup_ign`) and the Ward cannot be unpaused.
6. After the hold expires, only the Ward admin can trigger **all clear** (`guardian.all_clear(ward)`), which requires nested admin authorization to call `ward.unpause(admin)`.

```mermaid
flowchart LR
    W["Watchers\n(off-chain TS, every ledger)"] -->|report(ward, tripwire_id)| G["Guardian Contract\n(Soroban)"]
    G -->|1. re-check live state\ntvl / outflow / admin| V["Ward Contract\n(protected pool)"]
    V -->|state| G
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
| **Ward** | A protected protocol or contract |
| **tripwire** | A rule a Ward registers (e.g. outflow > 20% of TVL in 10 ledgers) |
| **watchers** | Off-chain services that evaluate tripwires every ledger |
| **guardian** | Soroban contract that re-checks a reported trip and fires lockdown |
| **trip** | A tripwire's condition being met |
| **lockdown** | The pause/freeze the guardian fires on the Ward |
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
- **Guardian**: [`CD2C6YMA5UMGDNKBFDHR5EOX3CACFKAZ65S52Q44KDAVTPTAP7VENGTQ`](https://stellar.expert/explorer/testnet/contract/CD2C6YMA5UMGDNKBFDHR5EOX3CACFKAZ65S52Q44KDAVTPTAP7VENGTQ)
- **Demo Ward**: [`CDOV6MY5CRKWSOKAMFAFXBR6VUGCWEYMNWL45HS6IHM4X2KITPUHWSTW`](https://stellar.expert/explorer/testnet/contract/CDOV6MY5CRKWSOKAMFAFXBR6VUGCWEYMNWL45HS6IHM4X2KITPUHWSTW)

### Verified drill transactions

| Event | Ledger | Transaction |
| --- | --- | --- |
| **Rejected fake report** (`guard.rejected`) | 6381981 | [`928e370d…61ce7`](https://stellar.expert/explorer/testnet/tx/928e370d43003003fb0fb30113556318b68bee7a219b6c0ea676987147d61ce7) |
| **Drain withdraw** (300 / 1000 = 30%) | 6381988 | [`8e07b994…2aaea`](https://stellar.expert/explorer/testnet/tx/8e07b9945b966cdf036e8efff91db635cd17637e40d2cde3eee08f4496c2aaea) |
| **Drain lockdown** (`guard.lockdown`, 2 ledgers later) | 6381990 | [`3dab0b7b…9886`](https://stellar.expert/explorer/testnet/tx/3dab0b7bd8e39ea5a23e9d6244cd77ade923cc022ff755d92c1862b54a229886) |
| **Duplicate ignored during hold** (`guard.dup_ign`) | 6381991 | [`489f4310…45a7`](https://stellar.expert/explorer/testnet/tx/489f4310187fa44153e2bd0944666c8b06962772e45f556c93988ac1dbbb45a7) |
| **All clear** (`guard.all_clr`, after hold at 6382000) | 6382002 | [`fbffe70f…d118`](https://stellar.expert/explorer/testnet/tx/fbffe70ff45d3c648a7cc460b11db5aa47233e09af6cd1a8e94b063036c8d118) |
| **Admin-change attack** (`ward.admin_ch`) | 6382006 | [`04efbf57…2ddc`](https://stellar.expert/explorer/testnet/tx/04efbf5717bf1d178b23233070ac485e373eb3c732447f3aec30e08b70d12ddc) |
| **Admin-change lockdown** (`guard.lockdown`, 2 ledgers later) | 6382008 | [`fbc4e10e…257e`](https://stellar.expert/explorer/testnet/tx/fbc4e10e03868a6ebf3993057700e894584b278082c32c7d3efc6dba68ab257e) |

## Repository layout

- `contracts/ward` — Demo vault/lending pool with rolling-window outflow tracking, guardian-only `pause`, and admin-only `unpause` after hold.
- `contracts/guardian` — Tripwire registry, watcher allowlist, on-chain re-check logic, hold enforcement, `all_clear`, and contract events.
- `watcher/` — Node + TypeScript watcher (`npm run watch` and `npm run watch:once`) using `@stellar/stellar-sdk 17.4.0`.
- `drills/` — Runnable testnet scripts: `fake-report.sh`, `drain.sh`, `admin-takeover.sh`, `all-clear.sh`.
- `dashboard/` — Static Vite site reading live testnet state and Guardian events directly from Soroban RPC (deployable directly on Vercel).
- `scripts/` — `setup.sh`, `fund.sh`, `deploy.sh`.
- `SPIKE.md`, `DECISIONS.md` — Spike findings and architectural decisions.

## Tests and drills

```bash
# Contract unit tests (Ward + Guardian)
cargo test

# TypeScript builds
npm --prefix watcher run build
npm --prefix dashboard run build

# Live testnet drills (after ./scripts/fund.sh && ./scripts/deploy.sh)
./drills/fake-report.sh
./drills/drain.sh
./drills/all-clear.sh
./drills/admin-takeover.sh
```

## Dashboard

The static dashboard in `dashboard/` reads `dashboard/public/config.json` (contract IDs only, no secrets) and polls Stellar Testnet RPC every 5 seconds for Ward status, hold countdown, tripwires, and live calls with Stellar Expert links.

Deploy to Vercel by setting the project root directory to `dashboard`.

## What's mocked

This MVP intentionally omits the following and mocks them plainly so judges can verify what is real:

- **Watcher staking, slashing, and multi-watcher consensus** are **not built**. They are mocked with a single-owner allowlist (`add_watcher` / `remove_watcher`) inside `contracts/guardian`.
- **Demo Ward asset accounting** tracks `tvl` and user balances internally rather than wrapping an external SAC token contract.
- **Oracle price tripwire** is on the roadmap and not yet deployed in this MVP.

## Roadmap

1. Oracle staleness and price-deviation tripwire (against Reflector-style on-chain price feeds).
2. Permissionless watcher staking and slashing for spam or invalid reports.
3. Multi-watcher quorum reporting for non-deterministic or cross-pool rules.
4. SAC token-backed reference Ward integrations and SDK helpers for Soroban protocols.
