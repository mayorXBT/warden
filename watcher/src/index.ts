import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { scValToNative } from "@stellar/stellar-sdk";
import {
  activeAlertChannels,
  AlertEventKind,
  dispatchAlerts,
} from "./alerts.js";
import { loadConfig, WatcherConfig } from "./config.js";
import { TripwireInfo, WardenClient, WardInfo } from "./stellar.js";

type CallKind =
  | "check"
  | "trip"
  | "lockdown"
  | "rejected"
  | "ignored_hold"
  | "all_clear"
  | "keepalive"
  | "error";

interface CallEntry {
  ts: string;
  ledger: number;
  kind: CallKind;
  ward?: string;
  tripwireId?: number;
  tripwireKind?: string;
  detail: string;
  txHash?: string;
  explorerUrl?: string;
}

interface WatcherState {
  lastLedger: number;
  lastEventLedger: number;
}

function loadState(file: string): WatcherState {
  if (!existsSync(file)) {
    return { lastLedger: 0, lastEventLedger: 0 };
  }
  try {
    return JSON.parse(readFileSync(file, "utf8")) as WatcherState;
  } catch {
    return { lastLedger: 0, lastEventLedger: 0 };
  }
}

function saveState(file: string, state: WatcherState): void {
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n", "utf8");
}

const sentAlertKeys = new Set<string>();

function maybeSendAlert(config: WatcherConfig, entry: CallEntry): void {
  if (
    entry.kind !== "lockdown" &&
    entry.kind !== "rejected" &&
    entry.kind !== "all_clear"
  ) {
    return;
  }
  const channels = activeAlertChannels(config.alerts);
  if (channels.length === 0) return;

  const dedupeKey = entry.txHash
    ? `${entry.kind}:${entry.txHash}`
    : `${entry.kind}:${entry.ward ?? ""}:${entry.ledger}`;
  if (sentAlertKeys.has(dedupeKey)) return;
  sentAlertKeys.add(dedupeKey);

  void dispatchAlerts(config.alerts, {
    kind: entry.kind as AlertEventKind,
    guardian: config.guardianContractId,
    ward: entry.ward,
    tripwireId: entry.tripwireId,
    tripwireKind: entry.tripwireKind,
    ledger: entry.ledger,
    detail: entry.detail,
    txHash: entry.txHash,
    explorerUrl: config.explorerUrl,
    ts: entry.ts,
  }).then(({ sent }) => {
    if (sent.length > 0) {
      console.log(`[alerts] Sent ${entry.kind} alert to ${sent.join(", ")}`);
    }
  });
}

function logCall(config: WatcherConfig, entry: CallEntry): void {
  const full: CallEntry = entry.txHash
    ? { ...entry, explorerUrl: `${config.explorerUrl}/tx/${entry.txHash}` }
    : entry;
  appendFileSync(config.callsFile, JSON.stringify(full) + "\n", "utf8");

  const tag = full.kind.toUpperCase().padEnd(12);
  const tw = full.tripwireId ? ` tw#${full.tripwireId}` : "";
  const tx = full.txHash ? ` tx=${full.txHash.slice(0, 12)}...` : "";
  console.log(`[${full.ts}] [L${full.ledger}] ${tag}${tw} ${full.detail}${tx}`);
  maybeSendAlert(config, full);
}

async function evaluateTripwire(
  client: WardenClient,
  ward: WardInfo,
  tw: TripwireInfo
): Promise<{ tripped: boolean; detail: string }> {
  if (tw.kind === "VaultDrain") {
    const [tvl, outflow] = await Promise.all([
      client.getWardTvl(ward.address),
      client.getWardOutflow(ward.address, tw.window_ledgers),
    ]);
    const base = tvl + outflow;
    const tripped =
      outflow > 0n && outflow * 10_000n > base * BigInt(tw.threshold_bps);
    const pct = base > 0n ? Number((outflow * 10_000n) / base) / 100 : 0;
    const thresholdPct = tw.threshold_bps / 100;
    return {
      tripped,
      detail: `VaultDrain tvl=${tvl} outflow(${tw.window_ledgers}L)=${outflow} (${pct.toFixed(2)}% vs >${thresholdPct}%)`,
    };
  }

  if (tw.kind === "AdminChange") {
    const currentAdmin = await client.getWardAdmin(ward.address);
    const tripped = currentAdmin !== ward.registered_admin;
    return {
      tripped,
      detail: tripped
        ? `AdminChange current=${currentAdmin.slice(0, 8)}... != registered=${ward.registered_admin.slice(0, 8)}...`
        : `AdminChange ok admin=${currentAdmin.slice(0, 8)}...`,
    };
  }

  if (tw.kind === "OracleDeviation") {
    if (!tw.oracle || !tw.asset_symbol) {
      return { tripped: false, detail: "OracleDeviation missing oracle config" };
    }
    const records = await client.getOraclePrices(tw.oracle, tw.asset_symbol, 20);
    if (records.length < 2) {
      return {
        tripped: false,
        detail: `OracleDeviation ${tw.asset_symbol} records=${records.length} (need >=2)`,
      };
    }
    let latest = records[0];
    for (const r of records) {
      if (r.timestamp > latest.timestamp) latest = r;
    }
    const windowSecs = BigInt(tw.window_ledgers) * 5n;
    const cutoff = latest.timestamp > windowSecs ? latest.timestamp - windowSecs : 0n;
    const threshold = BigInt(tw.threshold_bps);
    let maxBps = 0n;
    let tripped = false;

    for (const r of records) {
      if (r.price <= 0n || r.timestamp < cutoff) continue;
      const diff =
        latest.price >= r.price ? latest.price - r.price : r.price - latest.price;
      const bps = (diff * 10_000n) / r.price;
      if (bps > maxBps) maxBps = bps;
      if (diff * 10_000n > r.price * threshold) {
        tripped = true;
      }
    }

    return {
      tripped,
      detail: `OracleDeviation ${tw.asset_symbol} move=${(Number(maxBps) / 100).toFixed(2)}% vs >${(tw.threshold_bps / 100).toFixed(2)}% in ${tw.window_ledgers}L`,
    };
  }

  if (tw.kind === "OracleStale") {
    if (!tw.oracle || !tw.asset_symbol) {
      return { tripped: false, detail: "OracleStale missing oracle config" };
    }
    const last = await client.getOracleLastPrice(tw.oracle, tw.asset_symbol);
    if (!last) {
      return {
        tripped: true,
        detail: `OracleStale ${tw.asset_symbol} has no price`,
      };
    }
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    const ageSecs = nowSecs > last.timestamp ? nowSecs - last.timestamp : 0n;
    const maxAgeSecs = BigInt(tw.window_ledgers) * 5n;
    const tripped = ageSecs > maxAgeSecs;
    return {
      tripped,
      detail: `OracleStale ${tw.asset_symbol} age=${ageSecs}s vs max=${maxAgeSecs}s`,
    };
  }

  return { tripped: false, detail: `Unknown tripwire kind: ${tw.kind}` };
}

function mapEventTopicToKind(topics: unknown[]): CallKind | null {
  if (topics.length < 2) return null;
  const ns = String(topics[0]);
  const name = String(topics[1]);
  if (ns !== "guard") return null;
  if (name === "lockdown") return "lockdown";
  if (name === "rejected") return "rejected";
  if (name === "dup_ign") return "ignored_hold";
  if (name === "all_clr") return "all_clear";
  return null;
}

async function runTick(
  config: WatcherConfig,
  client: WardenClient,
  state: WatcherState,
  seenEventIds: Set<string>
): Promise<void> {
  const ledger = await client.latestLedger();
  if (!config.once && ledger <= state.lastLedger) {
    return;
  }

  // 1. Poll recent Guardian events so externally triggered reports/all-clears are logged
  const eventStart = state.lastEventLedger > 0 ? state.lastEventLedger : Math.max(1, ledger - 10);
  try {
    const events = await client.getGuardianEvents(eventStart);
    for (const ev of events) {
      if (seenEventIds.has(ev.id)) continue;
      seenEventIds.add(ev.id);
      const topics = (ev.topic ?? []).map((t) => {
        try {
          return scValToNative(t);
        } catch {
          return "";
        }
      });
      const kind = mapEventTopicToKind(topics);
      if (kind) {
        const ward = topics[2] ? String(topics[2]) : undefined;
        const twId = topics[3] !== undefined ? Number(topics[3]) : undefined;
        logCall(config, {
          ts: new Date().toISOString(),
          ledger: ev.ledger,
          kind,
          ward,
          tripwireId: Number.isNaN(twId) ? undefined : twId,
          detail: `On-chain event guard.${String(topics[1])}`,
          txHash: ev.txHash,
        });
      }
      if (ev.ledger > state.lastEventLedger) {
        state.lastEventLedger = ev.ledger;
      }
    }
  } catch (err) {
    // Non-fatal: event window may be trimmed by RPC
    logCall(config, {
      ts: new Date().toISOString(),
      ledger,
      kind: "error",
      detail: `getEvents skipped: ${(err as Error).message}`,
    });
  }

  // 2. Evaluate every registered Ward and tripwire (isolated per Ward and per tripwire)
  const wards = await client.listWards();
  for (const wardId of wards) {
    let ward: Awaited<ReturnType<WardenClient["getWard"]>>;
    let tripwires: Awaited<ReturnType<WardenClient["listTripwires"]>>;
    try {
      ward = await client.getWard(wardId);
      tripwires = await client.listTripwires(wardId);
    } catch (err) {
      logCall(config, {
        ts: new Date().toISOString(),
        ledger,
        kind: "error",
        ward: wardId,
        detail: `Ward read skipped: ${(err as Error).message}`,
      });
      continue;
    }

    const holdActive = ward.in_lockdown && ledger < ward.hold_until;

    for (const tw of tripwires) {
      if (!tw.enabled) continue;
      let tripped = false;
      let detail = "";
      try {
        const evalRes = await evaluateTripwire(client, ward, tw);
        tripped = evalRes.tripped;
        detail = evalRes.detail;
      } catch (err) {
        logCall(config, {
          ts: new Date().toISOString(),
          ledger,
          kind: "error",
          ward: wardId,
          tripwireId: tw.id,
          tripwireKind: tw.kind,
          detail: `Tripwire check skipped: ${(err as Error).message}`,
        });
        continue;
      }

      if (!tripped) {
        logCall(config, {
          ts: new Date().toISOString(),
          ledger,
          kind: "check",
          ward: wardId,
          tripwireId: tw.id,
          tripwireKind: tw.kind,
          detail: holdActive ? `${detail} [HOLD until L${ward.hold_until}]` : detail,
        });
        continue;
      }

      if (holdActive) {
        logCall(config, {
          ts: new Date().toISOString(),
          ledger,
          kind: "ignored_hold",
          ward: wardId,
          tripwireId: tw.id,
          tripwireKind: tw.kind,
          detail: `Trip active but Ward in hold until L${ward.hold_until}; skipping duplicate report`,
        });
        continue;
      }

      logCall(config, {
        ts: new Date().toISOString(),
        ledger,
        kind: "trip",
        ward: wardId,
        tripwireId: tw.id,
        tripwireKind: tw.kind,
        detail: `TRIPPED! Submitting guardian.report(): ${detail}`,
      });

      try {
        const res = await client.invokeReport(wardId, tw.id);
        const outcome = String(res.returnValue);
        const kind: CallKind =
          outcome === "Lockdown"
            ? "lockdown"
            : outcome === "Rejected"
            ? "rejected"
            : outcome === "IgnoredHoldActive"
            ? "ignored_hold"
            : "check";
        logCall(config, {
          ts: new Date().toISOString(),
          ledger: res.ledger,
          kind,
          ward: wardId,
          tripwireId: tw.id,
          tripwireKind: tw.kind,
          detail: `guardian.report() returned ${outcome}`,
          txHash: res.txHash,
        });
      } catch (err) {
        logCall(config, {
          ts: new Date().toISOString(),
          ledger,
          kind: "error",
          ward: wardId,
          tripwireId: tw.id,
          tripwireKind: tw.kind,
          detail: `guardian.report() failed: ${(err as Error).message}`,
        });
      }
    }
  }

  state.lastLedger = ledger;
  if (state.lastEventLedger === 0) {
    state.lastEventLedger = ledger;
  }
  saveState(config.stateFile, state);
}

const DEFAULT_BASELINE_PRICE = 100_000_000_000_000n; // $1.00 at 14 decimals

interface KeepAliveTracker {
  lastPushMs: number;
  loggedPaused: boolean;
}

async function maybeKeepAliveOracle(
  config: WatcherConfig,
  client: WardenClient,
  tracker: KeepAliveTracker
): Promise<void> {
  if (!config.keepAlive) return;
  if (!config.oracleContractId || !config.adminSecret) {
    console.warn(
      "[watcher] --keep-alive skipped: ORACLE_CONTRACT_ID or ADMIN_SECRET is missing."
    );
    return;
  }

  if (existsSync(config.keepAlivePauseFile)) {
    if (!tracker.loggedPaused) {
      tracker.loggedPaused = true;
      console.log(
        `[watcher] Oracle keep-alive paused (${config.keepAlivePauseFile} present).`
      );
    }
    return;
  }
  tracker.loggedPaused = false;

  const now = Date.now();
  if (!config.once && now - tracker.lastPushMs < config.keepAliveMs) {
    return;
  }

  try {
    const last = await client.getOracleLastPrice(
      config.oracleContractId,
      config.oracleAssetSymbol
    );
    const price = last && last.price > 0n ? last.price : DEFAULT_BASELINE_PRICE;
    const res = await client.invokeOraclePushPrice(
      config.oracleContractId,
      config.oracleAssetSymbol,
      price,
      config.adminSecret
    );
    tracker.lastPushMs = Date.now();
    logCall(config, {
      ts: new Date().toISOString(),
      ledger: res.ledger,
      kind: "keepalive",
      detail: `Re-pushed ${config.oracleAssetSymbol}/USD price=${price.toString()}`,
      txHash: res.txHash,
    });
  } catch (err) {
    const ledger = await client.latestLedger().catch(() => 0);
    logCall(config, {
      ts: new Date().toISOString(),
      ledger,
      kind: "error",
      detail: `Oracle keep-alive failed: ${(err as Error).message}`,
    });
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const alertChannels = activeAlertChannels(config.alerts);

  if (config.testAlert) {
    if (alertChannels.length === 0) {
      console.error(
        "[alerts] No alert channels configured. Set DISCORD_WEBHOOK_URL, SLACK_WEBHOOK_URL, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, or ALERT_WEBHOOK_URL in .env."
      );
      process.exit(1);
    }
    const res = await dispatchAlerts(config.alerts, {
      kind: "test",
      guardian: config.guardianContractId || "TEST_GUARDIAN",
      ward: process.env.WARD_CONTRACT_ID || undefined,
      tripwireId: 3,
      tripwireKind: "OracleDeviation",
      ledger: 0,
      detail: "Test alert from Warden watcher. Lockdown, rejected-report, and all-clear notifications will arrive here.",
      explorerUrl: config.explorerUrl,
      ts: new Date().toISOString(),
    });
    console.log(
      `[alerts] Test complete. sent=[${res.sent.join(", ")}] failed=[${res.failed.join(", ")}]`
    );
    if (res.failed.length > 0) process.exit(1);
    return;
  }

  const client = new WardenClient(
    config.rpcUrl,
    config.networkPassphrase,
    config.guardianContractId,
    config.watcherSecret
  );
  const state = loadState(config.stateFile);
  const seenEventIds = new Set<string>();
  const keepAliveTracker: KeepAliveTracker = {
    lastPushMs: 0,
    loggedPaused: false,
  };

  console.log(
    `[watcher] Started (watcher=${client.watcherPublic}, guardian=${config.guardianContractId}, once=${config.once}, keepAlive=${config.keepAlive}, alerts=${alertChannels.length > 0 ? alertChannels.join(",") : "none"})`
  );

  if (config.once) {
    await maybeKeepAliveOracle(config, client, keepAliveTracker);
    await runTick(config, client, state, seenEventIds);
    console.log("[watcher] Single pass complete.");
    return;
  }

  while (true) {
    try {
      await maybeKeepAliveOracle(config, client, keepAliveTracker);
      await runTick(config, client, state, seenEventIds);
    } catch (err) {
      console.error(`[watcher] Tick error: ${(err as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, config.pollMs));
  }
}

main().catch((err) => {
  console.error("[watcher] Fatal:", err);
  process.exit(1);
});
