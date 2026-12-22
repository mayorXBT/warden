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

let lastGood: CachedSnapshot | null = null;
let lastSuccessMs: number | null = null;
let snapshotEvents: RawEvent[] = [];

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

function buildIncidentsAndSetup(
  events: RawEvent[],
  snap: CachedSnapshot,
  assetCode: string,
  oracleSym: string
): { incidents: Incident[]; setupSteps: StepItem[]; lastAllClearTime: string | null } {
  // Dedupe paired ward/guard lockdown and all_clr events from the same transaction.
  const lockdownTx = new Set<string>();
  const allClearTx = new Set<string>();
  const filtered: RawEvent[] = [];

  for (const ev of events) {
    if (ev.ns === "guard" && ev.name === "lockdown") lockdownTx.add(ev.txHash);
    if (ev.ns === "guard" && ev.name === "all_clr") allClearTx.add(ev.txHash);
  }
  for (const ev of events) {
    if (ev.ns === "ward" && ev.name === "lockdown" && lockdownTx.has(ev.txHash)) continue;
    if (ev.ns === "ward" && ev.name === "all_clr" && allClearTx.has(ev.txHash)) continue;
    filtered.push(ev);
  }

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
  let setupComplete = false;
  let lastPriceBefore: bigint | null = null;
  let lastAllClearTime: string | null = null;

  // Track running TVL from deposits/withdrawals to compute accurate drain %.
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
        const name = tripwirePlainName(kindNum || twId);
        setupSteps.push({
          kind: "step",
          timeLabel: formatWatTime(ev.closedAt),
          text: `Added the ${name} tripwire.`,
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

    setupComplete = true;
    void setupComplete;

    // Decide whether to open a new incident card.
    if (!current) {
      current = { events: [], lockdownKind: null, closed: false, hasRejected: false };
    } else if (current.closed) {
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
      lastAllClearTime = formatWatTime(ev.closedAt);
      flushCurrent();
    }
  }
  flushCurrent();

  // Filter out standalone keep-alive oracle heartbeats (flat price updates with no trip/reject/lockdown).
  let trackPrice = lastPriceBefore;
  const meaningfulIncidents = rawIncidents.filter((inc) => {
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
      if (trackPrice !== null && p !== trackPrice) {
        changed = true;
      }
      trackPrice = p;
    }
    return changed;
  });

  // Build plain-English incident cards, tracking price & TVL deltas.
  const incidents: Incident[] = meaningfulIncidents.map((inc) => {
    const steps: StepItem[] = [];
    const dupEvents: RawEvent[] = [];

    const flushDups = () => {
      if (dupEvents.length === 0) return;
      const count = dupEvents.length;
      const label =
        count === 1
          ? "1 more report came in during the hold and was ignored."
          : `${count} more reports came in during the hold and were ignored.`;
      steps.push({
        kind: "dup_group",
        timeLabel: formatWatTime(dupEvents[0].closedAt),
        text: label,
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
        ? "outcome-resolved"
        : outcome === "Locked down"
        ? "outcome-lockdown"
        : "outcome-rejected";

    const firstClosed = inc.events[0]?.closedAt ?? null;
    const dateStr = formatWatDate(firstClosed);
    return {
      title,
      outcome,
      outcomeClass,
      startTime: dateStr ? `${dateStr}, ${formatWatTime(firstClosed)}` : formatWatTime(firstClosed),
      steps,
    };
  });

  // Newest incidents first
  incidents.reverse();
  return { incidents, setupSteps, lastAllClearTime };
}

function renderSnapshot(snap: CachedSnapshot, config: DashboardConfig): void {
  const assetCode = config.assetCode ?? "WUSDC";
  const oracleSym = config.oracleAssetSymbol ?? "USTRY";
  const { incidents, setupSteps, lastAllClearTime } = buildIncidentsAndSetup(
    snap.events,
    snap,
    assetCode,
    oracleSym
  );

  // 1. Status hero
  const headline = el("status-headline");
  const subline = el("status-subline");
  const locked = snap.isPaused || snap.inLockdown;
  const remainingLedgers = Math.max(0, snap.holdUntil - snap.latestLedger);
  const remainingSecs = remainingLedgers * 5;
  const tvlFmt = `${formatAmount(snap.tvl, 7, 2)} ${assetCode}`;

  if (locked && remainingLedgers > 0) {
    headline.className = "status-headline lockdown";
    headline.textContent = "Ward is in lockdown";
    const cause = tripwirePlainName(snap.lastTripwireId);
    subline.textContent = `Paused after a confirmed ${cause} trip. Hold ends in about ${remainingSecs}s.`;
  } else if (locked) {
    headline.className = "status-headline hold";
    headline.textContent = "Hold is over, waiting for all clear";
    subline.textContent = "The hold ended. Only the Ward admin can reopen the Ward.";
  } else {
    headline.className = "status-headline live";
    headline.textContent = "Ward is live";
    subline.textContent = lastAllClearTime
      ? `Watching ${tvlFmt}. Last lockdown was cleared by the admin at ${lastAllClearTime}.`
      : `Watching ${tvlFmt}. No lockdowns in recent history.`;
  }

  // Facts row
  el("fact-tvl").textContent = tvlFmt;
  const nowSecs = Math.floor(Date.now() / 1000);
  if (snap.oracleLast) {
    const ageSecs = Math.max(0, nowSecs - Number(snap.oracleLast.timestamp));
    el("fact-oracle").innerHTML = `<span class="mono">$${formatAmount(snap.oracleLast.price, snap.oracleDecimals, 2)}</span><span class="fact-age">, updated ${escapeHtml(formatAge(ageSecs))}</span>`;
  } else {
    el("fact-oracle").textContent = "No price yet";
  }
  const armedCount = snap.tripwires.filter((t) => t.enabled).length;
  el("fact-tripwires").textContent = `${armedCount} armed`;

  // 2. What happened on testnet (incident cards + collapsed Setup)
  const container = el("incidents-container");
  if (incidents.length === 0 && setupSteps.length === 0) {
    container.innerHTML = `<div class="card empty-card">No calls in the last 7 days of testnet history. Run a drill to see Warden respond.</div>`;
  } else {
    const incidentHtml = incidents
      .map((inc) => {
        const stepsHtml = inc.steps
          .map((s) => {
            if (s.kind === "dup_group" && s.dups) {
              const items = s.dups
                .map(
                  (d) => `
                  <div class="dup-item">
                    <span class="step-time mono">${escapeHtml(d.timeLabel)}</span>
                    <span>${escapeHtml(d.text)}</span>
                    <a class="tx-link" href="${config.explorerUrl}/tx/${d.txHash}" target="_blank" rel="noopener noreferrer">tx</a>
                  </div>`
                )
                .join("");
              return `
                <details class="dup-details">
                  <summary class="dup-summary">
                    <span class="step-time mono">${escapeHtml(s.timeLabel)}</span>
                    <span class="dup-count-text">${escapeHtml(s.text)}</span>
                    <span class="dup-toggle-label"></span>
                  </summary>
                  <div class="dup-items">${items}</div>
                </details>`;
            }
            const badgeHtml = s.badge
              ? `<span class="step-badge">${escapeHtml(s.badge)}</span>`
              : "";
            const txHtml = s.txHash
              ? `<a class="tx-link" href="${config.explorerUrl}/tx/${s.txHash}" target="_blank" rel="noopener noreferrer">tx</a>`
              : "";
            return `
              <div class="step-row">
                <span class="step-time mono">${escapeHtml(s.timeLabel)}</span>
                <span class="step-text">${badgeHtml}${escapeHtml(s.text)}</span>
                ${txHtml}
              </div>`;
          })
          .join("");

        return `
          <article class="incident-card">
            <div class="incident-head">
              <div>
                <h3 class="incident-title">${escapeHtml(inc.title)}</h3>
                <div class="incident-meta">${escapeHtml(inc.startTime)}</div>
              </div>
              <span class="outcome-pill ${inc.outcomeClass}">${escapeHtml(inc.outcome)}</span>
            </div>
            <div class="steps-list">${stepsHtml}</div>
          </article>`;
      })
      .join("");

    const setupHtml =
      setupSteps.length > 0
        ? `
          <details class="collapse-card">
            <summary class="collapse-summary">
              <span>Setup (${setupSteps.length} transactions)</span>
              <span class="collapse-hint">Show</span>
            </summary>
            <div class="collapse-body">
              <div class="steps-list">
                ${setupSteps
                  .map(
                    (s) => `
                    <div class="step-row">
                      <span class="step-time mono">${escapeHtml(s.timeLabel)}</span>
                      <span class="step-text">${escapeHtml(s.text)}</span>
                      ${s.txHash ? `<a class="tx-link" href="${config.explorerUrl}/tx/${s.txHash}" target="_blank" rel="noopener noreferrer">tx</a>` : ""}
                    </div>`
                  )
                  .join("")}
              </div>
            </div>
          </details>`
        : "";

    container.innerHTML = incidentHtml + setupHtml;
  }

  // 3. Tripwires (current readings ONLY, never past trips)
  const twContainer = el("tripwires-container");
  if (snap.tripwires.length === 0) {
    twContainer.innerHTML = `<div class="empty-inline">No tripwires are registered for this Ward.</div>`;
    el("checked-line").hidden = true;
  } else {
    const base = snap.tvl + snap.outflow;
    const outflowPct = base > 0n ? Number((snap.outflow * 10000n) / base) / 100 : 0;

    twContainer.innerHTML = snap.tripwires
      .map((tw) => {
        const threshPct = (tw.threshold_bps / 100).toFixed(0);
        const windowSecs = tw.window_ledgers * 5;
        const sym = tw.asset_symbol ?? oracleSym;

        let name = "Tripwire";
        let rule = "";
        let reading = "";
        let overLimit = false;
        let pillLabel = "OK";
        let pillClass = "outcome-resolved";

        if (tw.kind === "VaultDrain") {
          name = "Drain";
          rule = `Locks the Ward if more than ${threshPct}% of the vault leaves within about ${windowSecs} seconds.`;
          overLimit = snap.outflow > 0n && snap.outflow * 10000n > base * BigInt(tw.threshold_bps);
          reading = `Current: ${outflowPct.toFixed(2)}% outflow in last ${windowSecs}s.`;
          if (overLimit) {
            pillLabel = locked ? "Tripped" : "Over limit";
            pillClass = locked ? "outcome-lockdown" : "outcome-rejected";
          }
        } else if (tw.kind === "AdminChange") {
          name = "Admin change";
          rule = "Locks the Ward if its admin is changed.";
          overLimit = snap.currentAdmin !== snap.registeredAdmin;
          reading = overLimit
            ? "Current: admin differs from the registered admin."
            : "Current: admin matches the registered admin.";
          if (overLimit) {
            pillLabel = locked ? "Tripped" : "Over limit";
            pillClass = locked ? "outcome-lockdown" : "outcome-rejected";
          }
        } else if (tw.kind === "OracleDeviation") {
          name = "Oracle deviation";
          rule = `Locks the Ward if ${sym}/USD moves more than ${threshPct}% within about ${windowSecs} seconds.`;
          // Anchor deviation window strictly to NOW so past drill spikes do not show as current trips.
          const cutoffNow = BigInt(Math.max(0, nowSecs - windowSecs));
          const recentInWindow = snap.oracleHistory.filter(
            (r) => r.price > 0n && r.timestamp >= cutoffNow
          );
          let currentMovePct = 0;
          if (recentInWindow.length >= 2) {
            let minP = recentInWindow[0].price;
            let maxP = recentInWindow[0].price;
            for (const r of recentInWindow) {
              if (r.price < minP) minP = r.price;
              if (r.price > maxP) maxP = r.price;
            }
            currentMovePct = Number(((maxP - minP) * 10000n) / minP) / 100;
          }
          overLimit = currentMovePct > tw.threshold_bps / 100;
          reading = `Current: ${currentMovePct.toFixed(2)}% move in the last ${windowSecs}s.`;
          if (overLimit) {
            pillLabel = locked ? "Tripped" : "Over limit";
            pillClass = locked ? "outcome-lockdown" : "outcome-rejected";
          }
        } else if (tw.kind === "OracleStale") {
          name = "Oracle stale";
          rule = `Locks the Ward if the ${sym}/USD price is older than ${windowSecs} seconds.`;
          if (!snap.oracleLast) {
            overLimit = true;
            reading = "Current: no price recorded.";
          } else {
            const ageSecs = Math.max(0, nowSecs - Number(snap.oracleLast.timestamp));
            overLimit = ageSecs > windowSecs;
            reading = `Current: updated ${formatAge(ageSecs)}.`;
          }
          if (overLimit) {
            pillLabel = locked ? "Tripped" : "Stale";
            pillClass = locked ? "outcome-lockdown" : "outcome-rejected";
          }
        }

        const extraNote =
          overLimit && !locked
            ? " Over limit, no lockdown since the last all clear."
            : "";

        return `
          <div class="tw-row">
            <div>
              <h3 class="tw-name">${escapeHtml(name)}</h3>
              <p class="tw-rule">${escapeHtml(rule)}</p>
              <p class="tw-reading"><strong>${escapeHtml(reading)}</strong>${escapeHtml(extraNote)}</p>
            </div>
            <span class="outcome-pill ${pillClass}">${escapeHtml(pillLabel)}</span>
          </div>`;
      })
      .join("");

    const checkedLine = el("checked-line");
    checkedLine.hidden = false;
    checkedLine.innerHTML = `Checked at ledger <span class="mono">${snap.latestLedger}</span>.`;
  }
}

function renderContracts(config: DashboardConfig): void {
  const rows: { label: string; id?: string }[] = [
    { label: "Ward", id: config.wardContractId },
    { label: "Guardian", id: config.guardianContractId },
    { label: "Oracle (SEP-40)", id: config.oracleContractId },
    { label: `${config.assetCode ?? "WUSDC"} token`, id: config.tokenContractId },
  ].filter((r) => Boolean(r.id));

  el("contracts-body").innerHTML = rows
    .map(
      (r) => `
      <div class="addr-row">
        <span class="addr-label">${escapeHtml(r.label)}</span>
        <div class="addr-actions">
          <button class="addr-copy" type="button" data-copy-addr="${escapeHtml(r.id!)}" title="Copy full address">${escapeHtml(short(r.id!))}</button>
          <a class="tx-link" href="${config.explorerUrl}/contract/${r.id}" target="_blank" rel="noopener noreferrer">Explorer</a>
        </div>
      </div>`
    )
    .join("");

  document.querySelectorAll<HTMLButtonElement>("[data-copy-addr]").forEach((btn) => {
    const val = btn.dataset.copyAddr ?? "";
    const shortVal = short(val);
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(val);
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = shortVal;
        }, 1200);
      } catch {
        btn.textContent = shortVal;
      }
    });
  });
}

function wireDrillCopyButtons(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((btn) => {
    const text = btn.dataset.copy ?? "";
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = "Copy";
        }, 1200);
      } catch {
        btn.textContent = "Copy";
      }
    });
  });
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
      el("status-headline").textContent = "Testnet unreachable";
      el("status-subline").textContent = "Retrying automatically every 5 seconds.";
      el("incidents-container").innerHTML = `<div class="card empty-card">Could not load incident history right now. Retrying automatically.</div>`;
      el("tripwires-container").innerHTML = `<div class="empty-inline">Could not load tripwires right now. Retrying automatically.</div>`;
    }
  }
}

function startUpdatedTicker(): void {
  setInterval(() => {
    if (!lastSuccessMs) return;
    const secs = Math.max(0, Math.floor((Date.now() - lastSuccessMs) / 1000));
    el("updated-line").textContent = secs < 2 ? "Updated just now" : `Updated ${secs}s ago`;
  }, 1000);
}

async function boot(): Promise<void> {
  wireDrillCopyButtons();
  startUpdatedTicker();

  const [res, snap] = await Promise.all([
    fetch("/config.json"),
    loadSnapshotEvents(),
  ]);
  snapshotEvents = snap;

  if (!res.ok) {
    throw new Error("Could not load config.json. Run scripts/deploy.sh first.");
  }
  const config = (await res.json()) as DashboardConfig;
  renderContracts(config);

  if (!config.guardianContractId || !config.wardContractId) {
    el("status-headline").textContent = "Contracts not configured";
    el("status-subline").textContent = "Run scripts/deploy.sh to populate dashboard/public/config.json.";
    return;
  }

  await poll(config);
  setInterval(() => {
    void poll(config);
  }, 5000);
}

boot().catch((err) => {
  el("status-headline").textContent = "Could not start status page";
  el("status-subline").textContent = (err as Error).message;
});
