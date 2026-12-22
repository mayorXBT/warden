# Spike Notes (Protocol 30 Testnet)

Date: 2026-12-22

## Goal
Verify that:
1. `stellar-cli 30.0.1` + `soroban-sdk 30.x` + `wasm32v1-none` build and deploy cleanly from a fresh Linux cloud box.
2. A cross-contract `guardian -> ward.pause()` call succeeds on Stellar Testnet.
3. The TypeScript watcher (`@stellar/stellar-sdk 17.4.0`) observes new ledgers, reads contract state, submits `report()`, and reads `getEvents()` via Soroban RPC quickly enough.

## Environment
- OS: Linux x86_64
- Rust: `rustc 1.100.0` with `wasm32v1-none`
- Stellar CLI: `30.0.1` (installed via `scripts/setup.sh`)
- Node.js: `v22.23.5`
- SDKs: `soroban-sdk = "30.0.0"` (resolved to `30.1.0`), `@stellar/stellar-sdk = 17.4.0`
- Network: Stellar Testnet (`https://soroban-testnet.stellar.org`, Protocol 30)

## Findings & Workarounds
1. **`stellar keys generate` flag change in CLI 30.0.1**: `--no-fund` is no longer supported; removed from `scripts/fund.sh`.
2. **Numeric enum discriminants in CLI & JS**: Because `TripwireKind` (`VaultDrain = 1`, `AdminChange = 2`, `OracleDeviation = 3`, `OracleStale = 4`) and `ReportOutcome` (`Lockdown = 1`, `Rejected = 2`, `IgnoredHoldActive = 3`) declare explicit integer discriminants, `stellar contract invoke` accepts `--kind 1`..`4`, and `scValToNative` decodes them as numbers. Added explicit discriminant mapping in `watcher/src/stellar.ts` and `dashboard/src/main.ts`.
3. **Cross-contract pause & latency**:
   - All three contracts (`guardian`, `ward`, `oracle`) and the `WUSDC` SAC token deployed cleanly.
   - Oracle 10x spike drill: watcher detected `OracleDeviation` at ledger `6382213` and landed the cross-contract lockdown at ledger `6382214` (1 ledger later).
   - Drain drill: `300 WUSDC` SAC transfer landed at ledger `6382227`; watcher detected `VaultDrain` and locked down at ledger `6382229` (2 ledgers later).
   - Follow-up withdrawals failed immediately with `HostError: Error(Contract, #3)` (`WardError::Paused`).
4. **RPC event polling**: `getEvents` with `contractIds: [GUARDIAN_CONTRACT_ID]` returned `guard.rejected`, `guard.lockdown`, `guard.dup_ign`, and `guard.all_clr` events immediately with transaction hashes and decoded topics.

## Current Deployed Testnet Contracts
- `WUSDC` SAC Token: `CBT6XSIX5GTM2HHQ44XV64SM3E2SDBKNNSF5G5IFNIGMO4M4GZGE6OCS`
- Guardian: `CAX2PQGS7FHYX3AGLWWZBE66SC5SBZHLMWP3PGDOBSV72UMQSLQ3EQ6B`
- SEP-40 Oracle: `CDN5IFTS2JTGE2WLPXYLB5Y5MKHM4EQGAHQVLFW3QKIO5CHY4UW3IM6L`
- Ward: `CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH`

## Result
**PASS.** All spike objectives verified on live Stellar Testnet.
