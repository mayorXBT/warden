<div align="center">
  <img src="docs/assets/warden-logo.png" alt="Warden logo" width="160" />

  <h1>Warden</h1>

  <p>Automated, re-checked circuit-breaker lockdowns for Stellar Soroban protocols.</p>

  <p>
    <a href="https://youtu.be/weIYeybfvq8">Demo video</a> ·
    <a href="https://warden.cefo.dev/app/">Live app</a> ·
    <a href="https://t.me/WardenREbot">Telegram bot</a> ·
    <a href="https://warden.cefo.dev/docs/">Docs</a> ·
    <a href="#how-it-works">How it works</a> ·
    <a href="#headline-drill">Drills</a> ·
    <a href="#testnet-deployment">Contracts</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Stellar-Testnet-22C55E?style=flat-square" alt="Stellar Testnet" />
    <img src="https://img.shields.io/badge/Soroban-Smart%20Contracts-141716?style=flat-square&labelColor=232826" alt="Soroban" />
    <img src="https://img.shields.io/badge/Protocol-30-141716?style=flat-square&labelColor=232826" alt="Protocol 30" />
  </p>
</div>

> [!IMPORTANT]
> **Every watcher report is re-checked on-chain by the guardian before a lockdown fires: a buggy or malicious watcher can never freeze a protocol on its own.**

## Demo video

[![Watch the Warden demo](https://img.youtube.com/vi/weIYeybfvq8/hqdefault.jpg)](https://youtu.be/weIYeybfvq8)

## Why Warden

On February 22, 2026, the YieldBlox DAO lending pool on Blend V2 lost ~$10.2M in an oracle manipulation drain before manual multisig response could land ([Halborn](https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026), [BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)). Warden pauses protocols automatically on-chain without trusting off-chain bots with an unchecked pause button.

## Live demo

Try Warden live on Stellar Testnet at **[warden.cefo.dev/app](https://warden.cefo.dev/app/)**.

Click **Run oracle spike drill** to send a fake report (rejected on-chain), push a real 10x `USTRY/USD` oracle spike, and watch the guardian re-check on-chain and fire lockdown. Click **Reset** to clear the hold and re-arm.

Any Ward registered on the guardian can be tracked on the hosted app via the Ward dropdown or `/app/?ward=<WARD_ID>`. Click **Alerts** (or message **[@WardenREbot](https://t.me/WardenREbot)** with `/watch <WARD_ID>`) for automatic Telegram notifications on lockdowns, rejected fake reports, and all clears.

![Warden live testnet demo](docs/assets/demo.png)

## Headline drill

This is the YieldBlox oracle attack stopped on Stellar Testnet (`drills/oracle-spike.sh`):

1. Push baseline `$1.00` to the SEP-40 oracle (`USTRY/USD`).
2. Watcher sends a **fake** report while price is flat -> guardian re-checks on-chain, rejects it (`guard.rejected`), Ward stays open ([`4dd5c18e...ae2c`](https://stellar.expert/explorer/testnet/tx/4dd5c18e7f9b2a933bf084f11f32ed42ef28ebd0f46359c8c09dea6657e0ae2c)).
3. Push a manipulated **10x spike** (`$10.00`) ([`a847c1ab...3073`](https://stellar.expert/explorer/testnet/tx/a847c1abde47f3cc5ed06330d119605cc8751aef44488070b2335891bc2e3073)).
4. Watcher detects the `900.00%` move at ledger `6382213` and calls `guardian.report()`.
5. Guardian re-reads the SEP-40 oracle on-chain and fires lockdown at ledger `6382214` ([`b6887907...3cbc`](https://stellar.expert/explorer/testnet/tx/b688790724e13efa73ebbd2585ffafe41414f34e756715719a69028a746d3cbc)).
6. Attacker's next `withdraw(50 WUSDC)` fails with `WardError::Paused` (`Error(Contract, #3)`).

## How it works

```mermaid
flowchart LR
    W[Watchers] -->|report trip| G[Guardian]
    G -->|re-check state| V[Ward and Oracle]
    V -->|live state| G
    G -->|confirmed pause| V
    G -->|false reject| E[On-Chain Events]
    G -->|lockdown event| E
    E --> D[Live App]
    A[Ward Admin] -->|all clear| G
```

## Protect your protocol

Full 4-step guide with Rust snippets and CLI commands in **[docs/INTEGRATE.md](docs/INTEGRATE.md)** (or at **[warden.cefo.dev/docs](https://warden.cefo.dev/docs/)**):

1. **Make your contract a Ward**: add `pause`, `unpause`, `is_paused`, and `admin` (plus `tvl` and `outflow_in_window` for `VaultDrain`).
2. **Register with the guardian**: call `register_ward` and configure tripwires (`VaultDrain`, `AdminChange`, `OracleDeviation`, `OracleStale`).
3. **Run a watcher & connect alerts**: point `watcher/` at the guardian (discovers Wards automatically; supports Discord, Slack, Telegram, and webhook alerts), or track your Ward directly at `warden.cefo.dev/app/?ward=<WARD_ID>` and subscribe via **[@WardenREbot](https://t.me/WardenREbot)** (`/watch <WARD_ID>`).
4. **Recover after lockdown**: once the hold ends, the Ward admin calls `guardian.all_clear(ward)`.

### Set it up with your AI agent

Copy this prompt into your coding agent (Cursor, Claude Code, Codex, or similar) from inside your protocol's repo:

```text
I want to protect my Stellar Soroban contract with Warden (https://github.com/mayorXBT/warden).
Read https://github.com/mayorXBT/warden/blob/main/docs/INTEGRATE.md fully before changing anything,
and use only the functions, parameters and env vars it documents. Work on Stellar testnet first.

1. Make my contract a Ward. Implement the WardInterface from the guide: pause, unpause,
   is_paused and admin, plus tvl and outflow_in_window if my contract holds funds. Only the
   guardian may call pause, only my admin may call unpause, and only after hold_until. Add the
   is_paused check at the top of every sensitive entrypoint (withdraw, borrow, deposit, swap or
   similar) and tell me which ones you guarded. Add tests for paused, hold active and unpause.
2. Build and deploy the updated contract to testnet with stellar-cli.
3. Register it with the Warden guardian using register_ward
   (testnet guardian: CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B).
4. Add the tripwires that fit my protocol and explain your thresholds:
   VaultDrain (kind 1) if it holds funds, AdminChange (kind 2) always,
   OracleDeviation (kind 3) and OracleStale (kind 4) if it reads a SEP-40 price feed.
5. Set up a watcher from the warden repo's watcher/ folder with GUARDIAN_CONTRACT_ID and
   WATCHER_SECRET, and tell me the watcher's public key so it can be allowlisted with add_watcher.
6. Give me a short summary: contract ID, tripwires and thresholds, the guarded functions, and the
   exact all_clear command my admin runs after a lockdown.

Never print, log or commit secret keys. Keep them in .env and make sure .env is gitignored.
Ask me before deploying to mainnet or spending real funds.
```

## Quickstart (run the demo)

```bash
git clone https://github.com/mayorXBT/warden.git && cd warden
./scripts/setup.sh
./scripts/fund.sh
./scripts/deploy.sh
npm --prefix watcher run watch
```

Tests: `cargo test` · Builds: `npm --prefix watcher run build && npm --prefix dashboard run build`

## Testnet deployment

| Contract | Contract ID |
| --- | --- |
| **Guardian** | [`CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B`](https://stellar.expert/explorer/testnet/contract/CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B) |
| **Demo Ward (`WUSDC` vault)** | [`CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH`](https://stellar.expert/explorer/testnet/contract/CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH) |
| **SEP-40 Oracle (`USTRY/USD`)** | [`CDN5IFTS2JTGE2WLPXYLB5Y5MKHM4EQGAHQVLFW3QKIO5CHY4UW3IM6L`](https://stellar.expert/explorer/testnet/contract/CDN5IFTS2JTGE2WLPXYLB5Y5MKHM4EQGAHQVLFW3QKIO5CHY4UW3IM6L) |
| **Test asset (`WUSDC` SAC)** | [`CBT6XSIX5GTM2HHQ44XV64SM3E2SDBKNNSF5G5IFNIGMO4M4GZGE6OCS`](https://stellar.expert/explorer/testnet/contract/CBT6XSIX5GTM2HHQ44XV64SM3E2SDBKNNSF5G5IFNIGMO4M4GZGE6OCS) |

<details>
<summary>Verified drill transactions (oracle spike, vault drain, admin takeover, rejected fake report, all clears)</summary>

| Event | Ledger | Transaction |
| --- | --- | --- |
| Rejected fake oracle report (`guard.rejected`, tw#3) | 6382210 | [`4dd5c18e...ae2c`](https://stellar.expert/explorer/testnet/tx/4dd5c18e7f9b2a933bf084f11f32ed42ef28ebd0f46359c8c09dea6657e0ae2c) |
| Oracle 10x price spike (`$1 -> $10`) | 6382212 | [`a847c1ab...3073`](https://stellar.expert/explorer/testnet/tx/a847c1abde47f3cc5ed06330d119605cc8751aef44488070b2335891bc2e3073) |
| Oracle lockdown (`guard.lockdown`, tw#3) | 6382214 | [`b6887907...3cbc`](https://stellar.expert/explorer/testnet/tx/b688790724e13efa73ebbd2585ffafe41414f34e756715719a69028a746d3cbc) |
| All clear after oracle hold (`guard.all_clr`) | 6382225 | [`d2bc8549...7a29`](https://stellar.expert/explorer/testnet/tx/d2bc854963dd4071f321adedeba92dd52e90f5947d35be62cd9eb268732b7a29) |
| Drain withdraw (`300 WUSDC`, 30%) | 6382227 | [`02452205...d20e`](https://stellar.expert/explorer/testnet/tx/02452205717c16ef2de5e327c86f11ae10c8fed4293550527e30340b9a59d20e) |
| Drain lockdown (`guard.lockdown`, tw#1) | 6382229 | [`3e87dede...4bcb`](https://stellar.expert/explorer/testnet/tx/3e87dede601ab6c915d238b6f8ea8ecca4b0ff5f025ad486c07293da6df94bcb) |
| Duplicate ignored during hold (`guard.dup_ign`) | 6382232 | [`2188d38f...fd9a`](https://stellar.expert/explorer/testnet/tx/2188d38f4d2966b0654639250d9611bf59bc86ca3ba74bd136d210bb0086fd9a) |
| All clear after drain hold (`guard.all_clr`) | 6382241 | [`9e2b3242...2d15`](https://stellar.expert/explorer/testnet/tx/9e2b3242d06e70ecaf601aab7c2eeb75d52175bac9539a7a73368db7f3ae2d15) |
| Admin-change lockdown (`guard.lockdown`, tw#2) | 6382244 | [`4a537e82...94fc`](https://stellar.expert/explorer/testnet/tx/4a537e826edd8ce64b6a080a75bdbbc1df6937e7c4fe8829b97d9595ecf194fc) |
| Final all clear (`guard.all_clr`) | 6382255 | [`6ebe331d...c1f9`](https://stellar.expert/explorer/testnet/tx/6ebe331dc18042575bf2f1cdcb2ed421dc1f0793ba904563c30b313e1f50c1f9) |

</details>

## Project layout

```text
warden/
├── contracts/   Soroban contracts: ward (WUSDC SAC vault), guardian (re-check + registry), oracle (SEP-40)
├── watcher/     TypeScript watcher polling every ledger, reporting trips, and sending webhook alerts
├── dashboard/   Landing (/), multi-Ward status & drill app (/app), docs (/docs), and Vercel API + Telegram webhook
├── worker/      Cloudflare Worker 1-min cron scanning guardian events and pushing @WardenREbot alerts
├── drills/      Testnet attack and recovery scripts
├── docs/        Integration guide (INTEGRATE.md) and assets
└── scripts/     Setup, funding, deployment, and event snapshot scripts
```

## What's mocked & roadmap

- **Mocked in MVP**: Watcher staking/slashing is mocked with an owner allowlist (`add_watcher`). Demo oracle prices are pushed by an admin key (`push_price`), while the read interface strictly matches SEP-40 (Reflector-compatible).
- **Roadmap**: Live Reflector feeds (including `Asset::Stellar`), permissionless watcher staking/slashing, tripwire update/admin-rotation helpers, and Stellar Mainnet deployment.

---

Built for **Stellar Hacks: Full Orbit**.
