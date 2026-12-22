import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  BalancePoint,
  ChartMarker,
  ChartRange,
  OraclePoint,
  renderBalanceChart,
  renderOdometer,
  renderOracleChart,
  renderSparklineSvg,
} from "./charts.js";

interface DashboardConfig {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  explorerUrl: string;
  assetCode?: string;
  oracleAssetSymbol?: string;
  tokenContractId?: string;
  oracleContractId?: string;
  guardianContractId: string;
  wardContractId: string;
  adminPublic: string;
  deployLedger?: number;
}

interface Tripwire {
  id: number;
  kind: "VaultDrain" | "AdminChange" | "OracleDeviation" | "OracleStale" | string;
  threshold_bps: number;
  window_ledgers: number;
  hold_ledgers: number;
  enabled: boolean;
  oracle?: string;
  asset_symbol?: string;
}

interface PriceRecord {
  price: bigint;
  timestamp: bigint;
}

interface RawEvent {
  id: string;
  ledger: number;
  closedAt: string | null;
  txHash: string;
  ns: string;
  name: string;
  topics: unknown[];
  value: Record<string, unknown> | null;
}

interface StepItem {
  kind: "step" | "dup_group";
  timeLabel: string;
  text: string;
  txHash?: string;
  badge?: string;
  dups?: { timeLabel: string; text: string; txHash: string }[];
}

interface Incident {
  title: string;
  outcome: "Resolved" | "Locked down" | "Rejected";
  outcomeClass: string;
  startTime: string;
  stepCount: number;
  steps: StepItem[];
}

interface CachedSnapshot {
  fetchedAtMs: number;
  latestLedger: number;
  tvl: bigint;
  outflow: bigint;
  isPaused: boolean;
  inLockdown: boolean;
  holdUntil: number;
  lastTripwireId: number;
  registeredAdmin: string;
  currentAdmin: string;
  tripwires: Tripwire[];
  oracleDecimals: number;
  oracleLast: PriceRecord | null;
  oracleHistory: PriceRecord[];
  events: RawEvent[];
}

const WAT_TIME_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const WAT_DATE_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  day: "numeric",
  month: "short",
});

const WAT_HOUR_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  hour: "2-digit",
  hour12: false,
});

let lastGood: CachedSnapshot | null = null;
let lastSuccessMs: number | null = null;
let snapshotEvents: RawEvent[] = [];
let activeRange: ChartRange = "ALL";
let currentConfig: DashboardConfig | null = null;

// Rolling sample buffers for tripwire sparklines (live readings over polls).
const sparkHistory: Record<string, number[]> = {
  VaultDrain: [],
  AdminChange: [],
  OracleDeviation: [],
  OracleStale: [],
};

function pushSpark(key: string, val: number): number[] {
  const arr = sparkHistory[key] ?? [];
  arr.push(val);
  if (arr.length > 14) arr.shift();
  sparkHistory[key] = arr;
  return arr;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function short(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function watGreeting(): string {
  const hour = Number(WAT_HOUR_FMT.format(new Date()));
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function formatWatTime(iso: string | null): string {
  if (!iso) return "Unknown time";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown time";
  return `${WAT_TIME_FMT.format(d)} WAT`;
}

function formatWatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return WAT_DATE_FMT.format(d);
}

function formatAmount(raw: bigint, decimals = 7, fracDigits = 2): string {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const denom = 10n ** BigInt(decimals);
  const whole = abs / denom;
  if (fracDigits <= 0) {
    return `${neg ? "-" : ""}${whole.toString()}`;
  }
  const frac = (abs % denom)
    .toString()
    .padStart(decimals, "0")
    .slice(0, fracDigits);
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

function toNumber(raw: bigint, decimals: number): number {
  return Number(formatAmount(raw, decimals, 4));
}

function formatAge(seconds: number): string {
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m ago` : `${hrs}h ago`;
}

function normalizeKind(val: unknown): Tripwire["kind"] {
  if (val === 1 || val === "1" || val === "VaultDrain") return "VaultDrain";
  if (val === 2 || val === "2" || val === "AdminChange") return "AdminChange";
  if (val === 3 || val === "3" || val === "OracleDeviation") return "OracleDeviation";
  if (val === 4 || val === "4" || val === "OracleStale") return "OracleStale";
  if (Array.isArray(val) && val.length > 0) return normalizeKind(val[0]);
  return String(val);
}

function tripwirePlainName(kindOrId: string | number): string {
  if (kindOrId === "VaultDrain" || kindOrId === 1) return "drain";
  if (kindOrId === "AdminChange" || kindOrId === 2) return "admin change";
  if (kindOrId === "OracleDeviation" || kindOrId === 3) return "oracle deviation";
  if (kindOrId === "OracleStale" || kindOrId === 4) return "oracle stale";
  return "tripwire";
}

function encodeOtherAsset(symbol: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
}

async function simRead<T>(
  server: rpc.Server,
  config: DashboardConfig,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<T> {
  const account = new Account(config.adminPublic, "0");
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method}: ${sim.error}`);
  }
  return sim.result?.retval
    ? (scValToNative(sim.result.retval) as T)
    : (undefined as T);
}

function parseRawEvent(ev: rpc.Api.EventResponse): RawEvent | null {
  const topics = (ev.topic ?? []).map((t) => {
    try {
      return scValToNative(t);
    } catch {
      return "";
    }
  });
  if (topics.length < 2) return null;
  const ns = String(topics[0]);
  const name = String(topics[1]);
  if (ns !== "guard" && ns !== "ward" && ns !== "oracle") return null;

  let value: Record<string, unknown> | null = null;
  try {
    const decoded = scValToNative(ev.value);
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      value = decoded as Record<string, unknown>;
    }
  } catch {
    value = null;
  }

  const meta = ev as unknown as { ledgerClosedAt?: string };
  return {
    id: ev.id,
    ledger: ev.ledger,
    closedAt: meta.ledgerClosedAt ?? null,
    txHash: ev.txHash,
    ns,
    name,
    topics,
    value,
  };
}

async function fetchAllEvents(
  server: rpc.Server,
  config: DashboardConfig,
  latestLedger: number
): Promise<RawEvent[]> {
  const contractIds = [
    config.guardianContractId,
    config.wardContractId,
    ...(config.oracleContractId ? [config.oracleContractId] : []),
  ];

  const starts: number[] = [];
  if (config.deployLedger && config.deployLedger > 0 && config.deployLedger <= latestLedger) {
    starts.push(config.deployLedger);
  }
  starts.push(Math.max(1, latestLedger - 2000));
  starts.push(Math.max(1, latestLedger - 500));

  for (const startLedger of starts) {
    try {
      const collected: RawEvent[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 4; page++) {
        const res = await server.getEvents(
          cursor
            ? { cursor, filters: [{ type: "contract", contractIds }], limit: 100 }
            : { startLedger, filters: [{ type: "contract", contractIds }], limit: 100 }
        );
        const batch = res.events ?? [];
        for (const ev of batch) {
          const parsed = parseRawEvent(ev);
          if (parsed) collected.push(parsed);
        }
        if (batch.length < 100 || !res.cursor) break;
        cursor = res.cursor;
      }
      if (collected.length > 0) {
        const seen = new Set<string>();
        return collected
          .filter((e) => {
            if (seen.has(e.id)) return false;
            seen.add(e.id);
            return true;
          })
          .sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));
      }
    } catch {
      // try next startLedger window
    }
  }
  return [];
}

async function loadSnapshotEvents(): Promise<RawEvent[]> {
  try {
    const res = await fetch("/events-snapshot.json");
    if (!res.ok) return [];
    const data = (await res.json()) as { events?: RawEvent[] };
    return Array.isArray(data.events) ? data.events : [];
  } catch {
    return [];
  }
}

function mergeEventsByTxHash(live: RawEvent[], snapshot: RawEvent[]): RawEvent[] {
  const liveTxHashes = new Set(live.map((e) => e.txHash));
  const merged: RawEvent[] = [...live];
  for (const ev of snapshot) {
    if (!liveTxHashes.has(ev.txHash)) {
      merged.push(ev);
    }
  }
  return merged.sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));
}

function dedupeWardGuardPairs(events: RawEvent[]): RawEvent[] {
  const lockdownTx = new Set<string>();
  const allClearTx = new Set<string>();
  for (const ev of events) {
    if (ev.ns === "guard" && ev.name === "lockdown") lockdownTx.add(ev.txHash);
    if (ev.ns === "guard" && ev.name === "all_clr") allClearTx.add(ev.txHash);
  }
  return events.filter((ev) => {
    if (ev.ns === "ward" && ev.name === "lockdown" && lockdownTx.has(ev.txHash)) return false;
    if (ev.ns === "ward" && ev.name === "all_clr" && allClearTx.has(ev.txHash)) return false;
    return true;
  });
}

function buildChartSeries(
  filtered: RawEvent[],
  snap: CachedSnapshot
): {
  balancePoints: BalancePoint[];
  balanceMarkers: ChartMarker[];
  oraclePoints: OraclePoint[];
  lockdownCount: number;
  rejectedCount: number;
  lastAllClearTime: string | null;
} {
  const balancePoints: BalancePoint[] = [];
  const balanceMarkers: ChartMarker[] = [];
  const oraclePoints: OraclePoint[] = [];
  let runningBalance = 0;
  let lockdownCount = 0;
  let rejectedCount = 0;
  let lastAllClearTime: string | null = null;

  for (const ev of filtered) {
    const tsMs = ev.closedAt ? new Date(ev.closedAt).getTime() : Date.now();
    const timeLabel = formatWatTime(ev.closedAt);

    if (ev.ns === "ward" && ev.name === "deposit") {
      const tvl = BigInt((ev.value?.tvl as string | number | bigint) ?? 0);
      runningBalance = toNumber(tvl, 7);
      balancePoints.push({
        tsMs,
        value: runningBalance,
        timeLabel,
        label: `Deposited into Ward (TVL ${runningBalance.toFixed(2)})`,
        txHash: ev.txHash,
      });
    } else if (ev.ns === "ward" && ev.name === "withdraw") {
      const tvl = BigInt((ev.value?.tvl as string | number | bigint) ?? 0);
      runningBalance = toNumber(tvl, 7);
      balancePoints.push({
        tsMs,
        value: runningBalance,
        timeLabel,
        label: `Withdrew from Ward (TVL ${runningBalance.toFixed(2)})`,
        txHash: ev.txHash,
      });
    } else if (ev.ns === "guard" && ev.name === "lockdown") {
      lockdownCount++;
      const twId = Number(ev.topics[3] ?? 0);
      const cause = tripwirePlainName(twId);
      balanceMarkers.push({
        tsMs,
        value: runningBalance,
        kind: "lockdown",
        timeLabel,
        text: `Confirmed ${cause} trip. The guardian locked down the Ward.`,
        txHash: ev.txHash,
      });
    } else if (ev.name === "all_clr") {
      lastAllClearTime = timeLabel;
      balanceMarkers.push({
        tsMs,
        value: runningBalance,
        kind: "all_clear",
        timeLabel,
        text: "The admin gave the all clear. The Ward reopened.",
        txHash: ev.txHash,
      });
    } else if (ev.ns === "guard" && ev.name === "rejected") {
      rejectedCount++;
    } else if (ev.ns === "oracle" && ev.name === "price") {
      const p = BigInt((ev.value?.price as string | number | bigint) ?? 0);
      oraclePoints.push({
        tsMs,
        price: toNumber(p, snap.oracleDecimals),
        timeLabel,
        txHash: ev.txHash,
      });
    }
  }

  // Ensure current live TVL is reflected at the right edge if no deposit/withdraw events were found.
  if (balancePoints.length === 0 && snap.tvl >= 0n) {
    const val = toNumber(snap.tvl, 7);
    const now = Date.now();
    balancePoints.push({
      tsMs: now - 60_000,
      value: val,
      timeLabel: formatWatTime(new Date(now - 60_000).toISOString()),
      label: `Current TVL ${val.toFixed(2)}`,
    });
    balancePoints.push({
      tsMs: now,
      value: val,
      timeLabel: formatWatTime(new Date(now).toISOString()),
      label: `Current TVL ${val.toFixed(2)}`,
    });
  }

  return {
    balancePoints,
    balanceMarkers,
    oraclePoints,
    lockdownCount,
    rejectedCount,
    lastAllClearTime,
  };
}

function buildIncidentsAndSetup(
  filtered: RawEvent[],
  snap: CachedSnapshot,
  assetCode: string,
  oracleSym: string
): { incidents: Incident[]; setupSteps: StepItem[] } {
  const setupSteps: StepItem[] = [];
  const rawIncidents: {
    events: RawEvent[];
    lockdownKind: number | null;
    closed: boolean;
    hasRejected: boolean;
  }[] = [];

  let current: {
    events: RawEvent[];
    lockdownKind: number | null;
    closed: boolean;
    hasRejected: boolean;
  } | null = null;

  let seenFirstDepositOrReg = false;
  let lastPriceBefore: bigint | null = null;
  let runningTvl = 0n;

  const flushCurrent = () => {
    if (current && current.events.length > 0) {
      rawIncidents.push(current);
    }
    current = null;
  };

  for (const ev of filtered) {
    const isSetupEvent =
      (ev.ns === "guard" && (ev.name === "ward_reg" || ev.name === "tw_added")) ||
      (ev.ns === "ward" && ev.name === "deposit");

    if (isSetupEvent) {
      seenFirstDepositOrReg = true;
      if (ev.ns === "ward" && ev.name === "deposit") {
        const amt = BigInt((ev.value?.amount as string | number | bigint) ?? 0);
        runningTvl += amt;
        setupSteps.push({
          kind: "step",
          timeLabel: formatWatTime(ev.closedAt),
          text: `${formatAmount(amt, 7, 0)} ${assetCode} was deposited into the Ward.`,
          txHash: ev.txHash,
        });
      } else if (ev.ns === "guard" && ev.name === "ward_reg") {
        setupSteps.push({
          kind: "step",
          timeLabel: formatWatTime(ev.closedAt),
          text: "The Ward was registered with the guardian.",
          txHash: ev.txHash,
        });
      } else if (ev.ns === "guard" && ev.name === "tw_added") {
        const twId = ev.topics[3] !== undefined ? Number(ev.topics[3]) : 0;
        const kindNum = Number(ev.value?.kind ?? 0);
        setupSteps.push({
          kind: "step",
          timeLabel: formatWatTime(ev.closedAt),
          text: `Added the ${tripwirePlainName(kindNum || twId)} tripwire.`,
          txHash: ev.txHash,
        });
      }
      continue;
    }

    if (ev.ns === "oracle" && ev.name === "price" && !seenFirstDepositOrReg) {
      const p = BigInt((ev.value?.price as string | number | bigint) ?? 0);
      lastPriceBefore = p;
      setupSteps.push({
        kind: "step",
        timeLabel: formatWatTime(ev.closedAt),
        text: `Set the baseline ${oracleSym}/USD price to $${formatAmount(p, snap.oracleDecimals, 2)}.`,
        txHash: ev.txHash,
      });
      continue;
    }

    if (!current || current.closed) {
      flushCurrent();
      current = { events: [], lockdownKind: null, closed: false, hasRejected: false };
    }

    current.events.push(ev);

    if (ev.ns === "guard" && ev.name === "rejected") {
      current.hasRejected = true;
    } else if (ev.ns === "guard" && ev.name === "lockdown") {
      const twId = ev.topics[3] !== undefined ? Number(ev.topics[3]) : 0;
      const twObj = snap.tripwires.find((t) => t.id === twId);
      const kindMap: Record<string, number> = {
        VaultDrain: 1,
        AdminChange: 2,
        OracleDeviation: 3,
        OracleStale: 4,
      };
      current.lockdownKind = twObj ? (kindMap[twObj.kind] ?? twId) : twId;
    } else if (ev.name === "all_clr") {
      current.closed = true;
      flushCurrent();
    }
  }
  flushCurrent();

  // Filter out standalone keep-alive oracle heartbeats (flat price pushes).
  let trackPrice = lastPriceBefore;
  const meaningful = rawIncidents.filter((inc) => {
    const hasNonOracle = inc.events.some(
      (ev) => !(ev.ns === "oracle" && ev.name === "price")
    );
    if (hasNonOracle) {
      for (const ev of inc.events) {
        if (ev.ns === "oracle" && ev.name === "price") {
          trackPrice = BigInt((ev.value?.price as string | number | bigint) ?? 0);
        }
      }
      return true;
    }
    let changed = false;
    for (const ev of inc.events) {
      const p = BigInt((ev.value?.price as string | number | bigint) ?? 0);
      if (trackPrice !== null && p !== trackPrice) changed = true;
      trackPrice = p;
    }
    return changed;
  });

  const incidents: Incident[] = meaningful.map((inc) => {
    const steps: StepItem[] = [];
    const dupEvents: RawEvent[] = [];

    const flushDups = () => {
      if (dupEvents.length === 0) return;
      const count = dupEvents.length;
      steps.push({
        kind: "dup_group",
        timeLabel: formatWatTime(dupEvents[0].closedAt),
        text:
          count === 1
            ? "1 more report came in during the hold and was ignored."
            : `${count} more reports came in during the hold and were ignored.`,
        dups: dupEvents.map((d) => ({
          timeLabel: formatWatTime(d.closedAt),
          text: `Ignored ${tripwirePlainName(Number(d.topics[3] ?? 0))} report during hold.`,
          txHash: d.txHash,
        })),
      });
      dupEvents.length = 0;
    };

    for (const ev of inc.events) {
      if (ev.ns === "guard" && ev.name === "dup_ign") {
        dupEvents.push(ev);
        continue;
      }
      flushDups();

      const timeLabel = formatWatTime(ev.closedAt);
      if (ev.ns === "oracle" && ev.name === "price") {
        const nextPrice = BigInt((ev.value?.price as string | number | bigint) ?? 0);
        if (lastPriceBefore !== null && lastPriceBefore !== nextPrice) {
          steps.push({
            kind: "step",
            timeLabel,
            text: `The ${oracleSym}/USD price was pushed from $${formatAmount(lastPriceBefore, snap.oracleDecimals, 2)} to $${formatAmount(nextPrice, snap.oracleDecimals, 2)}.`,
            txHash: ev.txHash,
          });
        } else {
          steps.push({
            kind: "step",
            timeLabel,
            text: `The ${oracleSym}/USD baseline price was set to $${formatAmount(nextPrice, snap.oracleDecimals, 2)}.`,
            txHash: ev.txHash,
          });
        }
        lastPriceBefore = nextPrice;
      } else if (ev.ns === "guard" && ev.name === "rejected") {
        const twId = Number(ev.topics[3] ?? 0);
        const tw = snap.tripwires.find((t) => t.id === twId);
        const isOracle = tw?.kind === "OracleDeviation" || tw?.kind === "OracleStale" || twId === 3 || twId === 4;
        steps.push({
          kind: "step",
          timeLabel,
          badge: "Fake report rejected",
          text: isOracle
            ? "A watcher sent a fake oracle report while the price was flat. The guardian re-checked the oracle on-chain: not true. Report rejected, Ward stayed open."
            : "A watcher sent a fake report. The guardian re-checked the Ward on-chain: not true. Report rejected, Ward stayed open.",
          txHash: ev.txHash,
        });
      } else if (ev.ns === "ward" && ev.name === "withdraw") {
        const amt = BigInt((ev.value?.amount as string | number | bigint) ?? 0);
        const tvlAfter = BigInt((ev.value?.tvl as string | number | bigint) ?? 0);
        const preTvl = tvlAfter > 0n ? tvlAfter + amt : runningTvl > 0n ? runningTvl : amt;
        const pct = preTvl > 0n ? Number((amt * 100n) / preTvl) : 0;
        runningTvl = tvlAfter;
        steps.push({
          kind: "step",
          timeLabel,
          text: `${formatAmount(amt, 7, 0)} ${assetCode} (${pct}% of the vault) was withdrawn in one go.`,
          txHash: ev.txHash,
        });
      } else if (ev.ns === "ward" && ev.name === "admin_ch") {
        const newAdmin = String(ev.value?.new_admin ?? "");
        const restored = newAdmin && snap.registeredAdmin && newAdmin === snap.registeredAdmin;
        steps.push({
          kind: "step",
          timeLabel,
          text: restored
            ? "The Ward admin was restored to the original account."
            : "The Ward admin was changed to another account.",
          txHash: ev.txHash,
        });
      } else if (ev.ns === "guard" && ev.name === "lockdown") {
        const twId = Number(ev.topics[3] ?? 0);
        const tw = snap.tripwires.find((t) => t.id === twId);
        const kind = tw?.kind ?? (twId === 1 ? "VaultDrain" : twId === 2 ? "AdminChange" : twId === 3 ? "OracleDeviation" : "OracleStale");
        const text =
          kind === "VaultDrain"
            ? "A watcher reported a drain. The guardian re-checked the outflow on-chain: confirmed. The Ward was locked down."
            : kind === "AdminChange"
            ? "A watcher reported an admin change. The guardian re-checked the admin on-chain: confirmed. The Ward was locked down."
            : kind === "OracleDeviation"
            ? "A watcher reported an oracle spike. The guardian re-checked the price on-chain: confirmed. The Ward was locked down."
            : "A watcher reported a stale oracle. The guardian re-checked the feed age on-chain: confirmed. The Ward was locked down.";
        steps.push({ kind: "step", timeLabel, text, txHash: ev.txHash });
      } else if (ev.name === "all_clr") {
        steps.push({
          kind: "step",
          timeLabel,
          text: "The admin gave the all clear. The Ward reopened.",
          txHash: ev.txHash,
        });
      }
    }
    flushDups();

    let title = "Testnet drill";
    if (inc.lockdownKind === 3) title = "Oracle spike drill";
    else if (inc.lockdownKind === 4) title = "Stale oracle drill";
    else if (inc.lockdownKind === 1) title = "Vault drain drill";
    else if (inc.lockdownKind === 2) title = "Admin takeover drill";
    else if (inc.hasRejected) title = "Fake report rejected";

    const outcome: Incident["outcome"] = inc.closed
      ? "Resolved"
      : inc.lockdownKind !== null
      ? "Locked down"
      : "Rejected";
    const outcomeClass =
      outcome === "Resolved"
        ? "live"
        : outcome === "Locked down"
        ? "lockdown"
        : "warn";

    const firstClosed = inc.events[0]?.closedAt ?? null;
    const dateStr = formatWatDate(firstClosed);
    return {
      title,
      outcome,
      outcomeClass,
      startTime: dateStr ? `${dateStr}, ${formatWatTime(firstClosed)}` : formatWatTime(firstClosed),
      stepCount: steps.length,
      steps,
    };
  });

  incidents.reverse();
  return { incidents, setupSteps };
}

function wireCopyHandlers(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((btn) => {
    if (btn.dataset.wired === "1") return;
    btn.dataset.wired = "1";
    const text = btn.dataset.copy ?? "";
    const original = btn.textContent ?? "Copy";
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = original;
        }, 1200);
      } catch {
        btn.textContent = original;
      }
    });
  });
}

function renderSnapshot(snap: CachedSnapshot, config: DashboardConfig): void {
  const assetCode = config.assetCode ?? "WUSDC";
  const oracleSym = config.oracleAssetSymbol ?? "USTRY";
  const filtered = dedupeWardGuardPairs(snap.events);
  const {
    balancePoints,
    balanceMarkers,
    oraclePoints,
    lockdownCount,
    rejectedCount,
    lastAllClearTime,
  } = buildChartSeries(filtered, snap);
  const { incidents, setupSteps } = buildIncidentsAndSetup(
    filtered,
    snap,
    assetCode,
    oracleSym
  );

  el("greeting-title").textContent = watGreeting();

  // 1. Hero card
  const locked = snap.isPaused || snap.inLockdown;
  const remainingLedgers = Math.max(0, snap.holdUntil - snap.latestLedger);
  const remainingSecs = remainingLedgers * 5;

  renderOdometer(el("hero-odometer"), formatAmount(snap.tvl, 7, 2));
  el("hero-unit").textContent = assetCode;

  const statusPill = el("hero-status-pill");
  const sidePill = el("ward-side-pill");
  if (locked && remainingLedgers > 0) {
    statusPill.className = "status-pill lockdown";
    statusPill.textContent = `Lockdown · Hold ${remainingSecs}s`;
    sidePill.className = "status-pill lockdown";
    sidePill.textContent = "Lockdown";
  } else if (locked) {
    statusPill.className = "status-pill hold";
    statusPill.textContent = "Hold over · Awaiting all clear";
    sidePill.className = "status-pill hold";
    sidePill.textContent = "Hold over";
  } else {
    statusPill.className = "status-pill live";
    statusPill.textContent = "Live";
    sidePill.className = "status-pill live";
    sidePill.textContent = "Live";
  }

  el("hero-summary").textContent = lastAllClearTime
    ? `Lockdowns ${lockdownCount} · Fake reports rejected ${rejectedCount} · Last all clear ${lastAllClearTime}`
    : `Lockdowns ${lockdownCount} · Fake reports rejected ${rejectedCount}`;

  renderBalanceChart(
    el("balance-chart-stage"),
    el("balance-tooltip"),
    balancePoints,
    balanceMarkers,
    activeRange,
    config.explorerUrl
  );

  // 2. Tripwires 2x2 grid (current readings only)
  const twGrid = el("tripwires-grid");
  const nowSecs = Math.floor(Date.now() / 1000);
  if (snap.tripwires.length === 0) {
    twGrid.innerHTML = `<div class="subcard-empty">No tripwires registered for this Ward.</div>`;
    el("checked-ledger").textContent = "";
  } else {
    const base = snap.tvl + snap.outflow;
    const outflowPct = base > 0n ? Number((snap.outflow * 10000n) / base) / 100 : 0;

    twGrid.innerHTML = snap.tripwires
      .map((tw) => {
        const threshPct = (tw.threshold_bps / 100).toFixed(0);
        const windowSecs = tw.window_ledgers * 5;
        const sym = tw.asset_symbol ?? oracleSym;

        let name = "Tripwire";
        let rule = "";
        let metric = "";
        let reading = "";
        let overLimit = false;
        let samples: number[] = [0, 0];
        let limitVal = 100;

        if (tw.kind === "VaultDrain") {
          name = "Drain";
          rule = `Locks the Ward if more than ${threshPct}% leaves within about ${windowSecs} seconds.`;
          overLimit = snap.outflow > 0n && snap.outflow * 10000n > base * BigInt(tw.threshold_bps);
          metric = `${outflowPct.toFixed(2)}%`;
          reading = `0% to ${threshPct}% limit`;
          limitVal = Number(threshPct) || 20;
          samples = pushSpark("VaultDrain", outflowPct);
        } else if (tw.kind === "AdminChange") {
          name = "Admin change";
          rule = "Locks the Ward if its admin is changed.";
          overLimit = snap.currentAdmin !== snap.registeredAdmin;
          metric = overLimit ? "Changed" : "Match";
          reading = overLimit ? "Differs from registered" : "Matches registered admin";
          limitVal = 1;
          samples = pushSpark("AdminChange", overLimit ? 1 : 0);
        } else if (tw.kind === "OracleDeviation") {
          name = "Oracle deviation";
          rule = `Locks the Ward if ${sym}/USD moves more than ${threshPct}% within about ${windowSecs} seconds.`;
          const cutoffNow = BigInt(Math.max(0, nowSecs - windowSecs));
          const recent = snap.oracleHistory.filter(
            (r) => r.price > 0n && r.timestamp >= cutoffNow
          );
          let movePct = 0;
          if (recent.length >= 2) {
            let minP = recent[0].price;
            let maxP = recent[0].price;
            for (const r of recent) {
              if (r.price < minP) minP = r.price;
              if (r.price > maxP) maxP = r.price;
            }
            movePct = Number(((maxP - minP) * 10000n) / minP) / 100;
          }
          overLimit = movePct > tw.threshold_bps / 100;
          metric = `${movePct.toFixed(2)}%`;
          reading = `Move in last ${windowSecs}s`;
          limitVal = Number(threshPct) || 20;
          samples = pushSpark("OracleDeviation", movePct);
        } else if (tw.kind === "OracleStale") {
          name = "Oracle stale";
          rule = `Locks the Ward if ${sym}/USD is older than ${windowSecs} seconds.`;
          const ageSecs = snap.oracleLast
            ? Math.max(0, nowSecs - Number(snap.oracleLast.timestamp))
            : windowSecs + 1;
          overLimit = !snap.oracleLast || ageSecs > windowSecs;
          metric = snap.oracleLast ? formatAge(ageSecs) : "None";
          reading = `Limit ${windowSecs}s`;
          limitVal = windowSecs;
          samples = pushSpark("OracleStale", Math.min(ageSecs, windowSecs * 1.4));
        }

        const pillClass = overLimit ? (locked ? "lockdown" : "warn") : "live";
        const pillText = overLimit ? (locked ? "Tripped" : "Over limit") : "OK";
        const sparkColor = overLimit ? (locked ? "#f43f5e" : "#f59e0b") : "#14d4a8";

        return `
          <article class="tw-card">
            <div class="tw-top">
              <div>
                <h3 class="tw-name">${escapeHtml(name)}</h3>
                <p class="tw-rule">${escapeHtml(rule)}</p>
              </div>
              <div class="tw-spark-col">
                ${renderSparklineSvg(samples, limitVal, sparkColor)}
                <span class="tw-metric">${escapeHtml(metric)}</span>
              </div>
            </div>
            <div class="tw-bottom">
              <span class="tw-reading">${escapeHtml(reading)}</span>
              <span class="status-pill ${pillClass}">${escapeHtml(pillText)}</span>
            </div>
          </article>
        `;
      })
      .join("");
    el("checked-ledger").textContent = `Checked at ledger ${snap.latestLedger}`;
  }

  // 3. Oracle card
  const oraclePriceEl = el("oracle-price");
  const oraclePill = el("oracle-pill");
  const oracleUpdated = el("oracle-updated");
  const oracleExp = el<HTMLAnchorElement>("oracle-explorer");
  if (config.oracleContractId) {
    oracleExp.hidden = false;
    oracleExp.href = `${config.explorerUrl}/contract/${config.oracleContractId}`;
  }
  const devTw = snap.tripwires.find((t) => t.kind === "OracleDeviation");
  const staleTw = snap.tripwires.find((t) => t.kind === "OracleStale");
  const devPct = devTw ? devTw.threshold_bps / 100 : 20;
  const staleLimit = staleTw ? staleTw.window_ledgers * 5 : 60;

  if (snap.oracleLast) {
    const ageSecs = Math.max(0, nowSecs - Number(snap.oracleLast.timestamp));
    oraclePriceEl.textContent = `$${formatAmount(snap.oracleLast.price, snap.oracleDecimals, 2)}`;
    const isStale = ageSecs > staleLimit;
    oraclePill.className = isStale ? "status-pill warn" : "status-pill live";
    oraclePill.textContent = isStale ? "Stale" : "Fresh";
    oracleUpdated.textContent = `Updated ${formatAge(ageSecs)} · ${formatWatTime(new Date(Number(snap.oracleLast.timestamp) * 1000).toISOString())}`;
  } else {
    oraclePriceEl.textContent = "No price";
    oraclePill.className = "status-pill muted";
    oraclePill.textContent = "Empty";
    oracleUpdated.textContent = "No oracle price recorded yet.";
  }

  renderOracleChart(
    el("oracle-chart-stage"),
    el("oracle-tooltip"),
    oraclePoints,
    devPct,
    config.explorerUrl
  );

  // 4. Incidents expandable list
  const incList = el("incidents-list");
  el("incidents-count").textContent = `${incidents.length} drill${incidents.length === 1 ? "" : "s"}`;
  if (incidents.length === 0 && setupSteps.length === 0) {
    incList.innerHTML = `<div class="subcard-empty">No calls in testnet history yet. Run a drill to see Warden respond.</div>`;
  } else {
    const incHtml = incidents
      .map((inc, idx) => {
        const stepsHtml = inc.steps
          .map((s) => {
            if (s.kind === "dup_group" && s.dups) {
              const items = s.dups
                .map(
                  (d) => `
                  <div class="step-row">
                    <span class="step-time">${escapeHtml(d.timeLabel)}</span>
                    <span class="step-text">${escapeHtml(d.text)}</span>
                    <a class="tx-link" href="${config.explorerUrl}/tx/${d.txHash}" target="_blank" rel="noopener noreferrer">tx</a>
                  </div>`
                )
                .join("");
              return `
                <details class="dup-wrap">
                  <summary class="dup-head">
                    <span class="step-time">${escapeHtml(s.timeLabel)}</span>
                    <span>${escapeHtml(s.text)}</span>
                    <span class="dup-toggle"></span>
                  </summary>
                  <div class="dup-list">${items}</div>
                </details>`;
            }
            const badge = s.badge
              ? `<span class="fake-badge">${escapeHtml(s.badge)}</span>`
              : "";
            const tx = s.txHash
              ? `<a class="tx-link" href="${config.explorerUrl}/tx/${s.txHash}" target="_blank" rel="noopener noreferrer">tx</a>`
              : "";
            return `
              <div class="step-row">
                <span class="step-time">${escapeHtml(s.timeLabel)}</span>
                <span class="step-text">${badge}${escapeHtml(s.text)}</span>
                ${tx}
              </div>`;
          })
          .join("");

        return `
          <details class="incident-item" ${idx === 0 || inc.title === "Oracle spike drill" ? "open" : ""}>
            <summary class="incident-summary">
              <div class="incident-left">
                <span class="incident-title">${escapeHtml(inc.title)}</span>
                <span class="incident-sub">${escapeHtml(inc.startTime)} · ${inc.stepCount} steps</span>
              </div>
              <div class="incident-right">
                <span class="status-pill ${inc.outcomeClass}">${escapeHtml(inc.outcome)}</span>
                <span class="incident-chevron" aria-hidden="true">&#8250;</span>
              </div>
            </summary>
            <div class="incident-steps">${stepsHtml}</div>
          </details>`;
      })
      .join("");

    const setupHtml =
      setupSteps.length > 0
        ? `
          <details class="incident-item">
            <summary class="incident-summary">
              <div class="incident-left">
                <span class="incident-title">Setup</span>
                <span class="incident-sub">${setupSteps.length} contract setup transactions</span>
              </div>
              <div class="incident-right">
                <span class="status-pill muted">Setup</span>
                <span class="incident-chevron" aria-hidden="true">&#8250;</span>
              </div>
            </summary>
            <div class="incident-steps">
              ${setupSteps
                .map(
                  (s) => `
                  <div class="step-row">
                    <span class="step-time">${escapeHtml(s.timeLabel)}</span>
                    <span class="step-text">${escapeHtml(s.text)}</span>
                    ${s.txHash ? `<a class="tx-link" href="${config.explorerUrl}/tx/${s.txHash}" target="_blank" rel="noopener noreferrer">tx</a>` : ""}
                  </div>`
                )
                .join("")}
            </div>
          </details>`
        : "";

    incList.innerHTML = incHtml + setupHtml;
  }

  // 5. Right sidebar: How Warden works (4-step live checklist)
  const stepsCheck = [
    {
      title: "Tripwires set",
      sub: `${snap.tripwires.length} rules armed on guardian`,
      done: snap.tripwires.length > 0,
    },
    {
      title: "Watchers running",
      sub: `${filtered.length} on-chain events captured`,
      done: filtered.length > 0,
    },
    {
      title: "Guardian re-checks",
      sub: `${rejectedCount} fake report rejected on-chain`,
      done: rejectedCount > 0 || lockdownCount > 0,
    },
    {
      title: "Lockdown and hold",
      sub: `${lockdownCount} lockdowns verified and cleared`,
      done: lockdownCount > 0,
    },
  ];
  const doneCount = stepsCheck.filter((s) => s.done).length;
  el("checklist-count").textContent = `${doneCount} of 4`;
  el("how-checklist").innerHTML = stepsCheck
    .map(
      (s) => `
      <div class="check-row ${s.done ? "done" : ""}">
        <span class="check-circle" aria-hidden="true">
          ${s.done ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ""}
        </span>
        <div>
          <span class="check-title">${escapeHtml(s.title)}</span>
          <span class="check-sub">${escapeHtml(s.sub)}</span>
        </div>
      </div>`
    )
    .join("");

  // 6. Right sidebar: Ward details + copyable contract IDs
  const holdLedgers = snap.tripwires[0]?.hold_ledgers ?? 10;
  const wardRows = [
    { label: "Status", text: locked ? "Paused" : "Live" },
    { label: "Hold length", text: `~${holdLedgers * 5}s (${holdLedgers} ledgers)` },
    { label: "Admin", copy: snap.currentAdmin },
    { label: "Ward", copy: config.wardContractId, contract: true },
    { label: "Guardian", copy: config.guardianContractId, contract: true },
    ...(config.oracleContractId ? [{ label: "Oracle", copy: config.oracleContractId, contract: true }] : []),
    ...(config.tokenContractId ? [{ label: `${assetCode} token`, copy: config.tokenContractId, contract: true }] : []),
  ];
  el("ward-kv-list").innerHTML = wardRows
    .map((r) => {
      if ("copy" in r && r.copy) {
        const exp = r.contract
          ? `<a class="tx-link" href="${config.explorerUrl}/contract/${r.copy}" target="_blank" rel="noopener noreferrer">tx</a>`
          : "";
        return `
          <div class="ward-kv">
            <span class="ward-kv-label">${escapeHtml(r.label)}</span>
            <div class="ward-kv-right">
              <button class="copy-inline" type="button" data-copy="${escapeHtml(r.copy)}" title="Copy full ID">${escapeHtml(short(r.copy))}</button>
              ${exp}
            </div>
          </div>`;
      }
      return `
        <div class="ward-kv">
          <span class="ward-kv-label">${escapeHtml(r.label)}</span>
          <span class="mono" style="font-size:12.5px">${escapeHtml(r.text ?? "")}</span>
        </div>`;
    })
    .join("");

  // 7. Right sidebar: Live calls (6 latest compact rows)
  const latestSix = filtered
    .filter((ev) => !(ev.ns === "guard" && (ev.name === "tw_added" || ev.name === "ward_reg")))
    .slice(-6)
    .reverse();
  const liveList = el("live-calls-list");
  if (latestSix.length === 0) {
    liveList.innerHTML = `<div class="side-empty">No recent calls yet.</div>`;
  } else {
    liveList.innerHTML = latestSix
      .map((ev) => {
        const ageSecs = ev.closedAt
          ? Math.max(0, Math.floor((Date.now() - new Date(ev.closedAt).getTime()) / 1000))
          : 0;
        let title = `${ev.ns}.${ev.name}`;
        let dot = "muted";
        if (ev.ns === "guard" && ev.name === "lockdown") {
          title = `Lockdown (${tripwirePlainName(Number(ev.topics[3] ?? 0))})`;
          dot = "danger";
        } else if (ev.name === "all_clr") {
          title = "All clear";
          dot = "accent";
        } else if (ev.ns === "guard" && ev.name === "rejected") {
          title = "Fake report rejected";
          dot = "warn";
        } else if (ev.ns === "guard" && ev.name === "dup_ign") {
          title = "Duplicate ignored";
          dot = "muted";
        } else if (ev.ns === "ward" && ev.name === "withdraw") {
          title = "Vault withdrawal";
          dot = "warn";
        } else if (ev.ns === "ward" && ev.name === "admin_ch") {
          title = "Admin changed";
          dot = "warn";
        } else if (ev.ns === "oracle" && ev.name === "price") {
          const p = BigInt((ev.value?.price as string | number | bigint) ?? 0);
          title = `Oracle $${formatAmount(p, snap.oracleDecimals, 2)}`;
          dot = "accent";
        }
        return `
          <a class="call-mini" href="${config.explorerUrl}/tx/${ev.txHash}" target="_blank" rel="noopener noreferrer">
            <div class="call-mini-left">
              <span class="call-dot ${dot}"></span>
              <div style="min-width:0">
                <span class="call-mini-title">${escapeHtml(title)}</span>
                <span class="call-mini-sub">${escapeHtml(formatWatTime(ev.closedAt))}</span>
              </div>
            </div>
            <span class="call-mini-time">${escapeHtml(formatAge(ageSecs))}</span>
          </a>`;
      })
      .join("");
  }

  wireCopyHandlers();
}

async function poll(config: DashboardConfig): Promise<void> {
  const server = new rpc.Server(config.rpcUrl);
  const oracleSym = config.oracleAssetSymbol ?? "USTRY";

  try {
    const latest = await server.getLatestLedger();
    const [rec, twRaw, tvlRaw, outflowRaw, pausedRaw, adminRaw, liveEvents] =
      await Promise.all([
        simRead<Record<string, unknown>>(
          server,
          config,
          config.guardianContractId,
          "get_ward",
          [new Address(config.wardContractId).toScVal()]
        ),
        simRead<Record<string, unknown>[]>(
          server,
          config,
          config.guardianContractId,
          "list_tripwires",
          [new Address(config.wardContractId).toScVal()]
        ),
        simRead<bigint | number>(server, config, config.wardContractId, "tvl"),
        simRead<bigint | number>(server, config, config.wardContractId, "outflow_in_window", [
          nativeToScVal(10, { type: "u32" }),
        ]),
        simRead<boolean>(server, config, config.wardContractId, "is_paused"),
        simRead<string>(server, config, config.wardContractId, "admin"),
        fetchAllEvents(server, config, latest.sequence),
      ]);

    const events = mergeEventsByTxHash(liveEvents, snapshotEvents);

    let oracleDecimals = 14;
    let oracleLast: PriceRecord | null = null;
    let oracleHistory: PriceRecord[] = [];
    if (config.oracleContractId) {
      const [decRaw, lastRaw, histRaw] = await Promise.all([
        simRead<number>(server, config, config.oracleContractId, "decimals"),
        simRead<Record<string, unknown> | null>(
          server,
          config,
          config.oracleContractId,
          "lastprice",
          [encodeOtherAsset(oracleSym)]
        ),
        simRead<Record<string, unknown>[] | null>(
          server,
          config,
          config.oracleContractId,
          "prices",
          [encodeOtherAsset(oracleSym), nativeToScVal(20, { type: "u32" })]
        ),
      ]);
      oracleDecimals = Number(decRaw ?? 14);
      if (lastRaw) {
        oracleLast = {
          price: BigInt(lastRaw.price as string | number | bigint),
          timestamp: BigInt(lastRaw.timestamp as string | number | bigint),
        };
      }
      if (Array.isArray(histRaw)) {
        oracleHistory = histRaw.map((r) => ({
          price: BigInt(r.price as string | number | bigint),
          timestamp: BigInt(r.timestamp as string | number | bigint),
        }));
      }
    }

    const tripwires: Tripwire[] = Array.isArray(twRaw)
      ? twRaw.map((t) => ({
          id: Number(t.id),
          kind: normalizeKind(t.kind),
          threshold_bps: Number(t.threshold_bps),
          window_ledgers: Number(t.window_ledgers),
          hold_ledgers: Number(t.hold_ledgers),
          enabled: Boolean(t.enabled),
          oracle: t.oracle ? String(t.oracle) : undefined,
          asset_symbol: t.asset_symbol ? String(t.asset_symbol) : undefined,
        }))
      : [];

    lastGood = {
      fetchedAtMs: Date.now(),
      latestLedger: latest.sequence,
      tvl: BigInt(tvlRaw ?? 0),
      outflow: BigInt(outflowRaw ?? 0),
      isPaused: Boolean(pausedRaw),
      inLockdown: Boolean(rec?.in_lockdown),
      holdUntil: Number(rec?.hold_until ?? 0),
      lastTripwireId: Number(rec?.last_tripwire_id ?? 0),
      registeredAdmin: String(rec?.registered_admin ?? ""),
      currentAdmin: String(adminRaw ?? ""),
      tripwires,
      oracleDecimals,
      oracleLast,
      oracleHistory,
      events,
    };
    lastSuccessMs = Date.now();
    el("rpc-warning").hidden = true;
    renderSnapshot(lastGood, config);
  } catch (err) {
    const warn = el("rpc-warning");
    warn.hidden = false;
    if (lastGood && lastSuccessMs) {
      warn.textContent = `Could not reach Stellar testnet right now. Showing last good data from ${formatWatTime(new Date(lastSuccessMs).toISOString())}.`;
    } else {
      warn.textContent = `Could not reach Stellar testnet: ${(err as Error).message}`;
      el("hero-status-pill").className = "status-pill warn";
      el("hero-status-pill").textContent = "RPC error";
      el("hero-summary").textContent = "Retrying automatically every 5 seconds.";
    }
  }
}

function wireControls(): void {
  // Range pills
  document.querySelectorAll<HTMLButtonElement>(".range-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeRange = (btn.dataset.range as ChartRange) ?? "ALL";
      document
        .querySelectorAll(".range-pill")
        .forEach((b) => b.classList.toggle("active", b === btn));
      if (lastGood && currentConfig) {
        renderSnapshot(lastGood, currentConfig);
      }
    });
  });

  // Top nav active pill
  document.querySelectorAll<HTMLAnchorElement>(".nav-pill").forEach((link) => {
    link.addEventListener("click", () => {
      document
        .querySelectorAll(".nav-pill")
        .forEach((a) => a.classList.toggle("active", a === link));
    });
  });

  // Refresh button
  el("refresh-btn").addEventListener("click", () => {
    if (currentConfig) void poll(currentConfig);
  });

  // Ticker for "Updated Xs ago"
  setInterval(() => {
    if (!lastSuccessMs) return;
    const secs = Math.max(0, Math.floor((Date.now() - lastSuccessMs) / 1000));
    el("updated-line").textContent =
      secs < 2 ? "Updated just now" : `Updated ${secs}s ago`;
  }, 1000);

  // Re-render SVG charts on resize so text and markers keep 1:1 proportions
  let resizeTimer: number | undefined;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (lastGood && currentConfig) {
        renderSnapshot(lastGood, currentConfig);
      }
    }, 150);
  });
}

async function boot(): Promise<void> {
  el("greeting-title").textContent = watGreeting();
  wireControls();
  wireCopyHandlers();

  const [res, snap] = await Promise.all([
    fetch("/config.json"),
    loadSnapshotEvents(),
  ]);
  snapshotEvents = snap;

  if (!res.ok) {
    throw new Error("Could not load config.json. Run scripts/deploy.sh first.");
  }
  const config = (await res.json()) as DashboardConfig;
  currentConfig = config;

  if (!config.guardianContractId || !config.wardContractId) {
    el("hero-status-pill").className = "status-pill warn";
    el("hero-status-pill").textContent = "Not configured";
    el("hero-summary").textContent =
      "Run scripts/deploy.sh to populate dashboard/public/config.json.";
    return;
  }

  await poll(config);
  setInterval(() => {
    void poll(config);
  }, 5000);
}

boot().catch((err) => {
  el("hero-status-pill").className = "status-pill warn";
  el("hero-status-pill").textContent = "Error";
  el("hero-summary").textContent = (err as Error).message;
});
