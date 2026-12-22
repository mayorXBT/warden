# Design Decisions

This document records the key architectural and implementation decisions made while building Warden on Stellar Protocol 30 (Testnet).

## 1. Hand-written pauser role (no OpenZeppelin Stellar contracts)
OpenZeppelin's Stellar contracts target `soroban-sdk` 28, while this project targets Protocol 30 (`soroban-sdk` 30.x and `stellar-cli` 30.0.1). The pauser/lockdown role is written directly in `contracts/ward` and enforced with `caller.require_auth()` plus an address equality check against the configured `guardian` contract.

## 2. Rejected reports return `ReportOutcome::Rejected` instead of panicking
When a watcher calls `guardian.report(watcher, ward, tripwire_id)` and the Guardian's on-chain re-check finds that the condition does **not** hold, the contract emits `ReportRejectedEvent` and returns `ReportOutcome::Rejected` rather than reverting.
- Why: Reverting drops emitted contract events in Soroban. Returning an explicit outcome persists an auditable on-chain record and event visible on Stellar Expert and in the dashboard's live calls feed.
- Unauthorized callers (non-allowlisted watchers) and missing wards/tripwires still revert with typed errors (`GuardianError::WatcherNotAllowed`, etc.).

## 3. Vault drain formula uses pre-outflow TVL
The vault drain tripwire evaluates:
`outflow * 10_000 > (tvl + outflow) * threshold_bps`
- Why: Using `tvl + outflow` (the pool's TVL before the outflows inside the window) gives an intuitive percentage ("outflow > 20% of TVL") and handles a 100% drain (`tvl == 0`) cleanly without division by zero.

## 4. Duplicate reports during hold are ignored without extending hold
If a Ward is already in lockdown and `current_ledger < hold_until`, `guardian.report()` emits `DuplicateIgnoredEvent` and returns `ReportOutcome::IgnoredHoldActive`. It does not reset or extend `hold_until` and does not revert.

## 5. `all_clear` requires nested admin authorization
`guardian.all_clear(ward)` checks that the caller is `registered_admin`, verifies the hold has elapsed (`ledger >= hold_until`), clears Guardian state, and calls `ward.unpause(registered_admin)`. Because `ward.unpause` checks `caller == admin` and `caller.require_auth()`, only the Ward admin can lift the lockdown: the Guardian cannot unilaterally unpause a Ward.

## 6. Real Stellar Asset Contract (SAC) in the demo Ward
The demo Ward holds and moves a real issued Stellar classic asset (`WUSDC`) via its Stellar Asset Contract using `soroban_sdk::token::Client::transfer`. `tvl()` reads the live on-chain token balance of the Ward contract directly instead of an internal counter.

## 7. SEP-40 interface for oracle tripwires
`contracts/oracle` implements the exact SEP-40 consumer trait (`base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`) with `PriceData { price: i128, timestamp: u64 }` and `Asset::{Stellar(Address), Other(Symbol)}`. The Guardian reads `prices` and `lastprice` through this standard trait so it works with real SEP-40 feeds like Reflector without code changes.
- Because SEP-40 records store Unix timestamps (seconds), Guardian maps ledger windows to seconds using `window_ledgers * 5`.
- `OracleDeviation` locates the newest record by timestamp rather than assuming a sort order, and checks absolute move against every record inside the window: `abs(latest - prev) * 10_000 > prev * threshold_bps`.

## 8. Watcher allowlist stands in for staking/slashing
A single-owner allowlist (`add_watcher` / `remove_watcher`) stands in for permissionless staking, slashing, and multi-watcher consensus. This is documented plainly in the README under "What's mocked".

## 9. Contract events use `#[contractevent]` (SDK 30)
All three contracts use Soroban's typed `#[contractevent]` macro with concise topic prefixes (`ward`, `guard`, `oracle`) so the TypeScript watcher and static dashboard can filter and decode events directly from Soroban RPC `getEvents`.

## 10. Multi-page landing and dashboard UI (Vite + vanilla TypeScript)
The web app in `dashboard/` stays framework-free (Vite + TypeScript + `@stellar/stellar-sdk 17.4.0`) to keep bundles fast and Lighthouse-friendly.
- Multi-page inputs: `/` (`index.html`, Warden landing page) and `/app` (`app/index.html`, read-only live dashboard).
- `vercel.json` rewrites `/app` and `/app/(.*)` to `/app/index.html`. A small Vite middleware redirects `/app` to `/app/` locally so dev and preview behave like production.
- Visual system: dark carbon background (`#080a0d`), crisp 1px borders (`#1d2532`), monospace logs and metrics, and a single original accent color (circuit teal `#14d4a8`) distinct from the layout reference's burnt-orange/emerald palette.
- Zero external font downloads, zero private keys, and zero signing in the browser.

## 11. Anchoring `getEvents` to `deployLedger`
Soroban Testnet RPC can return an empty event page (without error) when `startLedger` is too far behind `latestLedger`. `scripts/deploy.sh` now writes `deployLedger` into `dashboard/public/config.json`, and the dashboard queries `getEvents` starting from `deployLedger` with cursor pagination before falling back to recent ledger windows. This ensures the live Calls log reliably surfaces the full drill history.

## 12. Plain-English single-column status page at /app
The first dashboard iteration exposed raw terminal labels (`calls --tail`, `tw#3`, `10L`), UTC timestamps without labels, and 17 flat rows where duplicate hold reports buried the actual story. It also anchored `OracleDeviation` to the latest historical price timestamp, causing past drill spikes to display as `TRIP` while the Ward was live.
- Replaced with a single-column (`760px`) plain-English status page reading live events across `guardian`, `ward`, and `oracle` starting at `deployLedger`.
- Paired `ward`/`guard` lockdown and all-clear events from the same transaction are deduplicated.
- Events are grouped into incident cards (newest first), with setup transactions collapsed into one `Setup` card and duplicate reports during a hold folded into an expandable summary line.
- All timestamps are formatted in WAT (`Africa/Lagos`) with an explicit `WAT` label.
- `OracleDeviation` now anchors its rolling window to the current time so pills reflect only live readings.
- On RPC errors, the page keeps the last good snapshot and shows its timestamp instead of wiping the screen.

## 13. Events snapshot fallback and watcher oracle keep-alive
- **Events snapshot (`scripts/snapshot-events.mjs`)**: Stellar testnet RPC retains roughly 7 days of contract events. To keep the dashboard history populated for judging beyond that window, `scripts/snapshot-events.mjs` captures all `guardian`, `ward`, and `oracle` events from `deployLedger` into `dashboard/public/events-snapshot.json`. The dashboard merges live RPC events with the snapshot, deduplicating by transaction hash.
- **Oracle keep-alive (`watcher --keep-alive`)**: Because the demo SEP-40 oracle is only updated on demand, `OracleStale` (60s limit) would otherwise show stale between drills. Running `npm --prefix watcher run watch:keepalive` re-pushes the current `USTRY/USD` price every 30 seconds so `OracleStale` shows `OK` during normal operation. `drills/oracle-stale.sh` pauses keep-alive using `watcher/.keepalive.pause` (cleaned up via shell trap) so the stale drill still fires cleanly. Flat keep-alive heartbeats are excluded from incident cards in `/app`.

## 14. Kova-inspired 2-column dashboard layout and SVG charts at /app
- Adopted the 2-column layout (`minmax(0, 1fr) 360px` desktop, single column on mobile), pill navigation tabs, WAT greeting header with pill action buttons, card radii, borders, and right-sidebar rhythm from Kova (`kova.ghoste.trade/app`), while keeping Warden's own palette from `dashboard/src/styles/tokens.css` (teal `#14d4a8` for live/all clear, red `#f43f5e` for lockdown, amber `#f59e0b` for hold) and leaving the landing page (`/`) untouched.
- Built `dashboard/src/charts.ts` with zero third-party charting dependencies:
  - Rolling odometer digit tracks for the `Protected in Ward` WUSDC total.
  - Hand-built SVG step-area chart of Ward WUSDC balance derived from real `ward.deposit` and `ward.withdraw` events, overlaid with interactive lockdown (red) and all-clear (teal) markers and `1H` / `1D` / `1W` / `ALL` range filters.
  - Hand-built SVG line chart for SEP-40 `USTRY/USD` oracle prices with a shaded 20% deviation band.
  - Compact 2x2 tripwire sparklines comparing live readings against dashed limit lines.
- Both main charts size their `viewBox` to the measured stage dimensions (with resize re-rendering) so axis labels and markers maintain 1:1 proportions across desktop and mobile viewports.

