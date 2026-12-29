# Independent Security Review — mayorXBT/warden

**Target:** https://github.com/mayorXBT/warden @ `dbf003d` (reviewed 2026-12-29)
**Deployed:** Stellar Testnet only — guardian `CDGDVDU4LGMBETANA4ASOAST5HNQZCOEEQTXEH6WTVA2MU62USD47AD5`
**Method:** manual code review of all contracts and off-chain code, `cargo test --workspace` (12/12 pass), `npm audit`, dev-tool pin scan, git history scan, on-chain tx verification via Horizon. Findings below were independently re-verified against the code before submission.
**Scope note:** testnet MVP, no real funds at risk. Findings are rated for what they would mean on mainnet.

## Verified facts

- `cargo test --workspace`: 12/12 pass (guardian 8, ward 3, oracle 1), matching the SECURITY.md claim.
- The served `warden.cefo.dev/SKILL.md` is byte-identical to `skills/integrate-warden/SKILL.md` in the repo.
- Landing-page drill tx hashes are real on Horizon testnet (e.g. `4dd5c18e…` at ledger 6382210, sourced by the watcher account `GDW6ZYN3…K2M` in `dashboard/public/config.json`).
- No secrets in repo or git history; `.env` is gitignored; `.env.example` holds placeholders only.
- `vite ^6.2.0` in `dashboard/package.json` is below the fixed floor for CVE-2026-140097 (dev-server RCE, CISA KEV). Only relevant if `vite dev` is run and exposed; production is a static Vercel build.
- `npm audit` (dashboard + watcher): axios 1.20.0 via `@stellar/stellar-sdk` 17.4.0 falls in two advisory ranges — GHSA-6746-99mh-37fc (High, fixed in 1.21.0) and GHSA-26pv-57r2-4g6r (Moderate, fixed in 1.22.0). No source file imports axios directly; exploitability is unclear.

## Findings

### F1 — `guardian.all_clear` can permanently desync guardian state (MEDIUM)

- **attacker:** ward admin (accident or malicious rotation)
- **path:** the ward admin can call `ward.unpause` directly, bypassing the guardian, or rotate admin via `set_admin`. The guardian record stays `in_lockdown=true`. Every later `all_clear` then either reverts on `ward.unpause → NotPaused` (ward already open) or `→ NotAdmin` (guardian passes `registered_admin`, ward checks the *current* admin). There is no other entrypoint that clears the record.
- **missingControl:** no reconciliation path; `all_clear` does not tolerate an already-unpaused ward or admin drift; no `force_clear`/`deregister`.
- **impact:** the guardian record can stay `in_lockdown=true` permanently once the ward admin relationship diverges or the stored admin is lost/non-cooperative. The ward itself still functions (a post-hold `report()` can pause it again, and the ward admin can unpause directly), so funds are not necessarily frozen, but guardian-side bookkeeping, `all_clear`, and any consumer of `get_ward().in_lockdown` are stuck.
- **fix:** in `guardian.all_clear`, skip `ward.unpause` when `ward.is_paused() == false`, or make ward `unpause` guardian-gated; handle admin rotation (update `registered_admin` or require re-registration).
- **evidence:** `contracts/guardian/src/lib.rs:495-531`, `contracts/ward/src/lib.rs:228-279`
- **verdict:** confirmed (code-traced) · confidence 8

### F2 — Unauthenticated endpoints trigger admin/watcher-signed transactions (MEDIUM)

- **attacker:** unauthenticated internet user
- **path:** GET/POST `/api/drill`, `/api/reset`, `/api/keepalive` → `demo-runner.ts` loads `ADMIN_SECRET`/`WATCHER_SECRET` from env → signs and submits `push_price`, `report`, `all_clear` as admin.
- **missingControl:** no auth or secret check in any handler.
- **impact:** strangers can spam oracle price writes (defeating OracleDeviation/OracleStale on the demo feed), force lockdowns and all-clears, and burn admin account fees. The oracle admin key is effectively delegated to the open internet.
- **fix:** require a key/header matching an env secret, or a demo password; never ship this pattern to mainnet.
- **evidence:** `dashboard/api/drill.ts`, `dashboard/api/reset.ts`, `dashboard/api/keepalive.ts`, `dashboard/server/demo-runner.ts:113-148`
- **verdict:** confirmed · confidence 9

### F3 — `register_monitor` skips ward-admin verification → alert spoofing (MEDIUM)

- **attacker:** any self-funded testnet account (still requires its own valid signature via `admin.require_auth()`)
- **path:** `register_monitor(victim_contract, attacker_admin)` on an unregistered contract → `add_tripwire(AdminChange)` → `ward.admin() != registered_admin` is always true → an allowlisted watcher's `report()` passes the on-chain re-check → `LockdownFiredEvent` emitted (no pause, `pause_enabled=false`).
- **missingControl:** no `ward.admin()` comparison (unlike `register_ward`), no ward allowlist for monitors.
- **impact:** forged "lockdown" events on arbitrary compatible contracts → fake status pages and Telegram alert spam to subscribers. Requires the target to be unregistered, expose a compatible `admin()`, and have an allowlisted watcher running.
- **fix:** verify ward admin for monitor registration too, or restrict monitor wards to an owner-approved list.
- **evidence:** `contracts/guardian/src/lib.rs:292-323` vs `251-287`, `452-491`, `597-604`
- **verdict:** confirmed · confidence 8

### F4 — Unbounded `WardList` + no deregistration → eventual registration DoS (LOW, worse on mainnet)

- **attacker:** any user (permissionless registration)
- **path:** repeated `register_ward`/`register_monitor` grows the instance-storage `WardList` Vec forever; there is no `remove_ward` and no tripwire disable.
- **missingControl:** registry cap or TTL-based eviction.
- **impact:** instance-storage exhaustion can make all registrations fail. Junk wards persist, though they only emit events if a watcher reports a tripped condition.
- **fix:** cap ward count, add `deregister`/`disable_tripwire`, or move the list to persistent storage.
- **evidence:** `contracts/guardian/src/lib.rs:277-283,313-319`
- **verdict:** confirmed (design) · confidence 7

### F5 — `MAX_OUTFLOW_ENTRIES=64` cap can hide drain volume (LOW)

- **attacker:** ward user/attacker draining the vault
- **path:** withdrawals recorded per distinct ledger are capped at 64 entries; older entries are dropped, so `outflow_in_window` can undercount.
- **missingControl:** bounded entry list without an aggregate fallback.
- **impact:** evasion requires more than 64 distinct ledger buckets inside the tripwire window with retained outflow still below threshold — narrower than "65 withdrawals" but real for patient attackers on long windows.
- **fix:** aggregate outflows per ledger bucket or keep a rolling sum alongside the entry list.
- **evidence:** `contracts/ward/src/lib.rs:319-342,395-424`; `contracts/guardian/src/lib.rs:441-450`
- **verdict:** confirmed · confidence 7

### F6 — Doc/code drift: `set_guardian` pause-block claimed but not implemented (LOW)

- SKILL.md and SECURITY.md claim `ward.set_guardian` reverts while paused; the code accepts a mandatory `Address` with no `is_paused` check. The SKILL.md snippet's `Option<Address>` signature also differs from the deployed `Address` signature.
- **impact:** integrators get a different contract than the docs promise; admin can rotate the guardian mid-lockdown (low impact since unpause is admin-gated anyway). Note the review cannot independently prove deployed bytecode matches source, only that repo docs and repo code disagree.
- **evidence:** `dashboard/public/SKILL.md:88-107`, `dashboard/public/SECURITY.md:30`, `contracts/ward/src/lib.rs:282-293`
- **verdict:** confirmed · confidence 9

### F7 — Watcher `--keep-alive` defeats OracleStale (LOW, design)

- Opt-in, defaults to 30s. It re-pushes the last price, refreshing its timestamp so the feed never goes stale. It does not make OracleDeviation "always flat" — deviation still compares the newest price against up to 20 historical records, though repeated identical pushes can gradually displace older observations.
- **evidence:** `watcher/src/config.ts:70-88`, `watcher/src/index.ts:135-195,358-416`
- **verdict:** confirmed (narrowed) · confidence 8

### F8 — Telegram webhook auth is optional (LOW)

- If `TELEGRAM_WEBHOOK_SECRET` is unset, forged updates are accepted → arbitrary `/watch` subscriptions and bot spam. Persistent subscription writes also require Cloudflare KV to be configured, and messaging a chat requires the target to have interacted with the bot.
- **evidence:** `dashboard/api/telegram-webhook.ts:31-49`, `dashboard/server/telegram.ts:338-368`
- **verdict:** confirmed (conditional) · confidence 8

### F9 — Event polling can drop alerts in same-ledger bursts (INFO)

- The watcher requests 50 events per tick with no pagination cursor; bursts spread across ledgers drain over later ticks, but more than 50 events inside one ledger can be skipped until the cursor passes. The worker has a related edge: it caps at 100 events and advances its cursor to `maxEventLedger + 1`, which can skip same-ledger events beyond the cap.
- **evidence:** `watcher/src/stellar.ts:332-344`, `watcher/src/index.ts:220-260`; `worker/src/index.js:125-195`
- **verdict:** confirmed (narrowed) · confidence 7

### F10 — axios advisories via `@stellar/stellar-sdk` (LOW)

- axios 1.20.0 is installed transitively (one High, one Moderate advisory as detailed above). No direct axios imports in source; the dashboard does import the Stellar SDK in browser entrypoints, so "server-side only" does not fully hold.
- **evidence:** `dashboard/package-lock.json`, `watcher/package-lock.json`
- **verdict:** partially confirmed · confidence 7

## What holds up

- Core invariant is real: `report()` re-derives every tripwire on-chain; fake reports emit `guard.rejected`. Tests prove it.
- `register_ward` verifies `ward.admin() == admin` on-chain (anti-frontrun done right).
- Pause is guardian-only; unpause is admin-only with hold enforcement; duplicate reports are suppressed during hold.
- Failing cross-contract calls fail closed (transaction reverts).
- No committed secrets, no suspicious outbound calls, no obfuscated code, no telemetry or exfiltration.
- SECURITY.md is honest about MVP limits: allowlist watchers, no external audit, mainnet requirements.

## Bottom line

Not a scam; a competent hackathon MVP, safe to try on testnet. Before any real-funds or mainnet use: fix F1–F3 (all are small patches), add the staking/quorum watcher set already listed as roadmap, and get an external audit, which the project's own SECURITY.md already requires.
