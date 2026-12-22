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
2. **Numeric enum discriminants in CLI & JS**: Because `TripwireKind` (`VaultDrain = 1`, `AdminChange = 2`) and `ReportOutcome` (`Lockdown = 1`, `Rejected = 2`, `IgnoredHoldActive = 3`) declare explicit integer discriminants, `stellar contract invoke` accepts `--kind 1` / `--kind 2`, and `scValToNative` decodes them as numbers. Added explicit discriminant mapping in `watcher/src/stellar.ts` and `dashboard/src/main.ts`.
3. **Cross-contract pause & latency**:
   - `guardian.wasm`: 12,955 bytes optimized
   - `ward.wasm`: 8,744 bytes optimized
   - Both deployed cleanly on the first attempt.
   - Drain withdrawal landed at ledger `6381988`; watcher detected the trip and landed the cross-contract lockdown at ledger `6381990` (**2 ledgers later**, ~6 seconds wall time).
   - Follow-up withdrawal failed immediately with `HostError: Error(Contract, #3)` (`WardError::Paused`).
4. **RPC event polling**: `getEvents` with `contractIds: [GUARDIAN_CONTRACT_ID]` returned `guard.rejected`, `guard.lockdown`, and `guard.dup_ign` events immediately with transaction hashes and decoded topics.

## Deployed Testnet Contracts
- Guardian: `CD2C6YMA5UMGDNKBFDHR5EOX3CACFKAZ65S52Q44KDAVTPTAP7VENGTQ`
- Ward: `CDOV6MY5CRKWSOKAMFAFXBR6VUGCWEYMNWL45HS6IHM4X2KITPUHWSTW`

## Result
**PASS.** All spike objectives verified on live Stellar Testnet.
