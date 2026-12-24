import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

interface DashboardConfig {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  explorerUrl: string;
  guardianContractId: string;
  wardContractId: string;
  oracleContractId?: string;
  oracleAssetSymbol?: string;
  tokenContractId?: string;
  tokenSymbol?: string;
  deployLedger?: number;
}

interface Tripwire {
  id: number;
  kind: string;
  threshold_bps: number;
  window_ledgers: number;
  hold_ledgers: number;
  enabled: boolean;
  oracle?: string;
  asset_symbol?: string;
}

interface PriceData {
  price: bigint;
  timestamp: bigint;
}

interface ChainEvent {
  id: string;
  ledger: number;
  ts: string;
  closedAt?: string;
  txHash: string;
  ns: string;
  name: string;
  topics?: unknown[];
  value: unknown;
}

interface CallRow {
  key: string;
  ledger: number;
  tsMs: number;
  rule: string;
  detail: string;
  result: string;
  resultClass: "tag-accent" | "tag-danger" | "tag-warn" | "tag-muted";
  txHash?: string;
}

interface StepEvent {
  type: "step" | "complete" | "error";
  step?: number;
  total?: number;
  phase?: string;
  status?: "running" | "done" | "error";
  title?: string;
  detail?: string;
  ledger?: number;
  txHash?: string;
  holdUntil?: number;
  error?: string;
}

const SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MAX_CALL_ROWS = 40;

let currentConfig: DashboardConfig | null = null;
let snapshotEvents: ChainEvent[] = [];
let watcherChecks: CallRow[] = [];
let lastCheckLedger = 0;
let isActionRunning = false;
let runnerAvailable = true;

function el<T extends HTMLElement = HTMLElement>(id: string): T {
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

function shortAddr(addr: string): string {
  if (!addr || addr.length < 14) return addr || "--";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatPrice(raw: bigint, decimals: number): string {
  const factor = 10n ** BigInt(decimals);
  const whole = raw / factor;
  const frac = ((raw < 0n ? -raw : raw) % factor)
    .toString()
    .padStart(decimals, "0")
    .slice(0, 2);
  return `$${whole.toString()}.${frac}`;
}

function formatAge(secs: number): string {
  if (secs < 2) return "just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

function normalizeKind(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.length > 0) return String(raw[0]);
  if (raw && typeof raw === "object") {
    const keys = Object.keys(raw as Record<string, unknown>);
    if (keys.length > 0) return keys[0];
  }
  return String(raw);
}

function encodeOtherAsset(symbol: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
}

async function simulateRead<T>(
  server: rpc.Server,
  passphrase: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<T | null> {
  try {
    const tx = new TransactionBuilder(new Account(SIM_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase: passphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) return null;
    return scValToNative(sim.result.retval) as T;
  } catch {
    return null;
  }
}

async function loadSnapshotEvents(): Promise<ChainEvent[]> {
  try {
    const res = await fetch("/events-snapshot.json");
    if (!res.ok) return [];
    const data = (await res.json()) as { events?: ChainEvent[] };
    return Array.isArray(data.events) ? data.events : [];
  } catch {
    return [];
  }
}

function parseRpcEvents(rawEvents: rpc.Api.EventResponse[]): ChainEvent[] {
  const out: ChainEvent[] = [];
  for (const ev of rawEvents) {
    const topics = ev.topic.map((t) => scValToNative(t));
    if (topics.length < 2) continue;
    let value: unknown = null;
    try {
      value = scValToNative(ev.value);
    } catch {
      value = null;
    }
    out.push({
      id: ev.id,
      ledger: ev.ledger,
      ts: ev.ledgerClosedAt,
      txHash: ev.txHash,
      ns: String(topics[0]),
      name: String(topics[1]),
      topics,
      value,
    });
  }
  return out;
}

async function fetchLiveEvents(
  server: rpc.Server,
  config: DashboardConfig,
  latestLedger: number
): Promise<{ events: ChainEvent[]; liveOk: boolean }> {
  const contractIds = [
    config.guardianContractId,
    config.wardContractId,
    config.oracleContractId ?? "",
  ].filter(Boolean);

  // Soroban testnet RPC can return 0 events (without throwing) when startLedger is too old.
  // Try progressively narrower windows whenever a request throws OR returns 0 events.
  const candidates = Array.from(
    new Set([
      Math.max(config.deployLedger ?? 1, latestLedger - 14_000),
      Math.max(config.deployLedger ?? 1, latestLedger - 5_000),
      Math.max(1, latestLedger - 2_000),
    ])
  );

  let anySucceeded = false;
  for (const startLedger of candidates) {
    try {
      const collected: ChainEvent[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await server.getEvents({
          ...(cursor ? { cursor } : { startLedger }),
          filters: [{ type: "contract", contractIds }],
          limit: 100,
        });
        anySucceeded = true;
        const parsed = parseRpcEvents(res.events);
        collected.push(...parsed);
        if (res.events.length < 100 || !res.cursor) break;
        cursor = res.cursor;
      }
      if (collected.length > 0) {
        return { events: collected, liveOk: true };
      }
    } catch {
      // Try narrower ledger window
    }
  }
  return { events: [], liveOk: anySucceeded };
}

function mergeEvents(live: ChainEvent[], snap: ChainEvent[]): ChainEvent[] {
  const byKey = new Map<string, ChainEvent>();
  for (const ev of snap) {
    byKey.set(`${ev.txHash}:${ev.ns}:${ev.name}`, ev);
  }
  for (const ev of live) {
    byKey.set(`${ev.txHash}:${ev.ns}:${ev.name}`, ev);
  }
  return Array.from(byKey.values()).sort((a, b) => b.ledger - a.ledger);
}

function tripwireNameById(tripwires: Tripwire[], id: number): string {
  const tw = tripwires.find((t) => t.id === id);
  if (!tw) return id > 0 ? `Tripwire #${id}` : "Guardian";
  if (tw.kind === "OracleDeviation") return "Oracle deviation";
  if (tw.kind === "OracleStale") return "Stale oracle";
  if (tw.kind === "VaultDrain") return "Vault drain";
  if (tw.kind === "AdminChange") return "Admin change";
  return tw.kind;
}

function extractTripwireId(ev: ChainEvent): number {
  if (Array.isArray(ev.topics) && ev.topics.length >= 4) {
    const n = Number(ev.topics[3]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (ev.value && typeof ev.value === "object" && !Array.isArray(ev.value)) {
    const obj = ev.value as Record<string, unknown>;
    const n = Number(obj.tripwire_id ?? obj.id ?? 0);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (Array.isArray(ev.value) && ev.value.length >= 2) {
    const n = Number(ev.value[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function extractOraclePrice(ev: ChainEvent): bigint {
  if (ev.value && typeof ev.value === "object" && !Array.isArray(ev.value)) {
    const obj = ev.value as Record<string, unknown>;
    if (obj.price !== undefined) {
      return BigInt(obj.price as bigint | number | string);
    }
  }
  if (Array.isArray(ev.value) && ev.value.length >= 2) {
    return BigInt((ev.value[1] as bigint | number | string) ?? 0);
  }
  return 0n;
}

function eventToCallRow(ev: ChainEvent, tripwires: Tripwire[]): CallRow | null {
  const tsMs = Date.parse(ev.ts || ev.closedAt || "") || 0;

  if (ev.ns === "guard" && ev.name === "lockdown") {
    const twId = extractTripwireId(ev);
    return {
      key: `ev:${ev.txHash}:lockdown`,
      ledger: ev.ledger,
      tsMs,
      rule: tripwireNameById(tripwires, twId),
      detail: "Guardian re-checked on-chain and paused Ward",
      result: "Lockdown",
      resultClass: "tag-danger",
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "guard" && ev.name === "rejected") {
    const twId = extractTripwireId(ev);
    return {
      key: `ev:${ev.txHash}:rejected`,
      ledger: ev.ledger,
      tsMs,
      rule: tripwireNameById(tripwires, twId),
      detail: "Guardian re-check failed, fake report rejected",
      result: "Rejected",
      resultClass: "tag-warn",
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "guard" && ev.name === "all_clr") {
    return {
      key: `ev:${ev.txHash}:all_clr`,
      ledger: ev.ledger,
      tsMs,
      rule: "Guardian",
      detail: "Admin cleared hold and re-armed Ward",
      result: "All clear",
      resultClass: "tag-accent",
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "guard" && ev.name === "dup_ign") {
    const twId = extractTripwireId(ev);
    return {
      key: `ev:${ev.txHash}:dup_ign`,
      ledger: ev.ledger,
      tsMs,
      rule: tripwireNameById(tripwires, twId),
      detail: "Duplicate report ignored during hold",
      result: "Ignored",
      resultClass: "tag-muted",
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "oracle" && ev.name === "price") {
    const rawPrice = extractOraclePrice(ev);
    return {
      key: `ev:${ev.txHash}:oracle`,
      ledger: ev.ledger,
      tsMs,
      rule: "SEP-40 Oracle",
      detail: `USTRY/USD updated to ${formatPrice(rawPrice, 14)}`,
      result: "Price",
      resultClass: "tag-muted",
      txHash: ev.txHash,
    };
  }

  return null;
}

function computeOracleDeviationBps(
  records: PriceData[],
  windowLedgers: number,
  nowSecs: number
): { bps: number; tripped: boolean; thresholdChecked: boolean } {
  if (records.length < 2) {
    return { bps: 0, tripped: false, thresholdChecked: false };
  }
  let latest = records[0];
  for (const r of records) {
    if (r.timestamp > latest.timestamp) latest = r;
  }
  const windowSecs = BigInt(windowLedgers) * 5n;
  const nowBig = BigInt(nowSecs);
  const cutoff = nowBig > windowSecs ? nowBig - windowSecs : 0n;
  if (latest.timestamp < cutoff) {
    return { bps: 0, tripped: false, thresholdChecked: true };
  }

  let maxBps = 0;
  for (const r of records) {
    if (r.price <= 0n || r.timestamp < cutoff) continue;
    const diff =
      latest.price >= r.price ? latest.price - r.price : r.price - latest.price;
    const bps = Number((diff * 10_000n) / r.price);
    if (bps > maxBps) maxBps = bps;
  }
  return { bps: maxBps, tripped: false, thresholdChecked: true };
}

function wireCopyButton(button: HTMLButtonElement, value: string): void {
  button.textContent = shortAddr(value);
  button.dataset.copyVal = value;
  if (button.dataset.bound === "1") return;
  button.dataset.bound = "1";
  button.addEventListener("click", async () => {
    const raw = button.dataset.copyVal ?? "";
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      const prev = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => {
        button.textContent = prev ?? shortAddr(raw);
      }, 1200);
    } catch {
      // Clipboard unavailable in insecure context
    }
  });
}

function showNotice(message: string, isError = false): void {
  const banner = el("notice-banner");
  banner.hidden = false;
  banner.className = isError ? "notice-banner error" : "notice-banner";
  banner.innerHTML = message;
}

function hideNotice(): void {
  el("notice-banner").hidden = true;
}

function updateActionButtons(isPaused: boolean): void {
  const drillBtn = el<HTMLButtonElement>("run-drill-btn");
  const resetBtn = el<HTMLButtonElement>("reset-btn");

  if (isActionRunning) {
    drillBtn.disabled = true;
    resetBtn.disabled = true;
    return;
  }

  drillBtn.disabled = isPaused;
  drillBtn.textContent = isPaused ? "In lockdown" : "Run drill";
  resetBtn.disabled = false;
  resetBtn.textContent = isPaused ? "Reset & re-arm" : "Reset";
}

async function poll(config: DashboardConfig): Promise<void> {
  const server = new rpc.Server(config.rpcUrl);
  const pass = config.networkPassphrase || Networks.TESTNET;
  const oracleId = config.oracleContractId ?? "";
  const oracleAsset = config.oracleAssetSymbol ?? "USTRY";

  try {
    const [
      latest,
      isPausedRaw,
      holdUntilRaw,
      tripwiresRaw,
      oracleLastRaw,
      oraclePricesRaw,
      oracleDecimalsRaw,
    ] = await Promise.all([
      server.getLatestLedger(),
      simulateRead<boolean>(server, pass, config.wardContractId, "is_paused"),
      simulateRead<number>(server, pass, config.wardContractId, "hold_until"),
      simulateRead<Record<string, unknown>[]>(
        server,
        pass,
        config.guardianContractId,
        "list_tripwires",
        [new Address(config.wardContractId).toScVal()]
      ),
      oracleId
        ? simulateRead<Record<string, unknown>>(
            server,
            pass,
            oracleId,
            "lastprice",
            [encodeOtherAsset(oracleAsset)]
          )
        : Promise.resolve(null),
      oracleId
        ? simulateRead<Record<string, unknown>[]>(
            server,
            pass,
            oracleId,
            "prices",
            [encodeOtherAsset(oracleAsset), nativeToScVal(20, { type: "u32" })]
          )
        : Promise.resolve(null),
      oracleId
        ? simulateRead<number>(server, pass, oracleId, "decimals")
        : Promise.resolve(14),
    ]);

    const latestLedger = latest.sequence;
    const isPaused = Boolean(isPausedRaw);
    const holdUntil = Number(holdUntilRaw ?? 0);
    const oracleDecimals = Number(oracleDecimalsRaw ?? 14);

    const tripwires: Tripwire[] = Array.isArray(tripwiresRaw)
      ? tripwiresRaw.map((t) => ({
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

    const oracleLast: PriceData | null = oracleLastRaw
      ? {
          price: BigInt(oracleLastRaw.price as bigint | number | string),
          timestamp: BigInt(oracleLastRaw.timestamp as bigint | number | string),
        }
      : null;

    const oraclePrices: PriceData[] = Array.isArray(oraclePricesRaw)
      ? oraclePricesRaw.map((r) => ({
          price: BigInt(r.price as bigint | number | string),
          timestamp: BigInt(r.timestamp as bigint | number | string),
        }))
      : [];

    // 1. Ward card
    const statusTag = el("ward-status-tag");
    const statusNote = el("ward-status-note");
    const netDot = el("net-dot");
    el("live-ledger-text").textContent = `Testnet · #${latestLedger}`;

    if (isPaused) {
      const remLedgers = Math.max(0, holdUntil - latestLedger);
      if (remLedgers > 0) {
        statusTag.className = "status-pill lockdown";
        statusTag.innerHTML = `<span class="pill-dot" aria-hidden="true"></span><span>In lockdown</span>`;
        statusNote.textContent = `Withdrawals blocked by guardian. Hold ends at ledger ${holdUntil} (~${remLedgers * 5}s).`;
      } else {
        statusTag.className = "status-pill warn";
        statusTag.innerHTML = `<span class="pill-dot" aria-hidden="true"></span><span>In lockdown</span>`;
        statusNote.textContent = `Hold ended at ledger ${holdUntil}. Click Reset to re-arm the Ward.`;
      }
      netDot.className = "status-dot danger pulse";
    } else {
      statusTag.className = "status-pill armed";
      statusTag.innerHTML = `<span class="pill-dot" aria-hidden="true"></span><span>Armed</span>`;
      statusNote.textContent =
        "Watchers check every ledger. The guardian re-checks on-chain state before any lockdown.";
      netDot.className = "status-dot accent pulse";
    }

    wireCopyButton(
      el<HTMLButtonElement>("ward-addr-copy"),
      config.wardContractId
    );
    const wardExp = el<HTMLAnchorElement>("ward-explorer");
    wardExp.hidden = false;
    wardExp.href = `${config.explorerUrl}/contract/${config.wardContractId}`;

    wireCopyButton(
      el<HTMLButtonElement>("guardian-addr-copy"),
      config.guardianContractId
    );
    const guardExp = el<HTMLAnchorElement>("guardian-explorer");
    guardExp.hidden = false;
    guardExp.href = `${config.explorerUrl}/contract/${config.guardianContractId}`;

    const nowSecs = Math.floor(Date.now() / 1000);
    const oracleAgeSecs = oracleLast
      ? Math.max(0, nowSecs - Number(oracleLast.timestamp))
      : null;
    el("oracle-summary").textContent = oracleLast
      ? `${oracleAsset}/USD ${formatPrice(oracleLast.price, oracleDecimals)} · ${formatAge(oracleAgeSecs ?? 0)}`
      : "No price";
    if (oracleId) {
      const oracleExp = el<HTMLAnchorElement>("oracle-explorer");
      oracleExp.hidden = false;
      oracleExp.href = `${config.explorerUrl}/contract/${oracleId}`;
    }

    updateActionButtons(isPaused);

    // 2. Tripwires (Oracle deviation & Stale oracle)
    const devTw = tripwires.find((t) => t.kind === "OracleDeviation");
    const staleTw = tripwires.find((t) => t.kind === "OracleStale");
    el("checked-ledger").textContent = `Ledger #${latestLedger}`;

    const devThresholdBps = devTw?.threshold_bps ?? 2000;
    const devWindow = devTw?.window_ledgers ?? 10;
    const devEval = computeOracleDeviationBps(oraclePrices, devWindow, nowSecs);
    const devTripped = devEval.bps > devThresholdBps;
    const devFillPct = Math.min(
      100,
      Math.max(devEval.bps > 0 ? 4 : 0, (devEval.bps / Math.max(1, devThresholdBps)) * 100)
    );

    const staleWindow = staleTw?.window_ledgers ?? 12;
    const staleMaxSecs = staleWindow * 5;
    const staleTripped =
      oracleAgeSecs === null ? true : oracleAgeSecs > staleMaxSecs;
    const staleFillPct =
      oracleAgeSecs === null
        ? 100
        : Math.min(100, Math.max(2, (oracleAgeSecs / Math.max(1, staleMaxSecs)) * 100));

    const twCards = [
      {
        name: "Oracle deviation",
        rule: `Trips if ${oracleAsset}/USD moves > ${(devThresholdBps / 100).toFixed(0)}% in ${devWindow} ledgers (~${devWindow * 5}s)`,
        val: `${(devEval.bps / 100).toFixed(2)}% move · ${oracleLast ? formatPrice(oracleLast.price, oracleDecimals) : "--"}`,
        limit: `Limit ${(devThresholdBps / 100).toFixed(0)}%`,
        fillPct: devFillPct,
        tripped: devTripped,
      },
      {
        name: "Stale oracle",
        rule: `Trips if ${oracleAsset}/USD is older than ${staleWindow} ledgers (~${staleMaxSecs}s)`,
        val:
          oracleAgeSecs !== null
            ? `Updated ${formatAge(oracleAgeSecs)}`
            : "No price recorded",
        limit: `Limit ${staleMaxSecs}s`,
        fillPct: staleFillPct,
        tripped: staleTripped,
      },
    ];

    el("tripwire-list").innerHTML = twCards
      .map(
        (tw) => `
          <div class="tw-card ${tw.tripped ? "tripped" : ""}">
            <div class="tw-top">
              <div class="tw-name">${escapeHtml(tw.name)}</div>
              <span class="tag ${tw.tripped ? "tag-danger" : "tag-accent"}">
                ${tw.tripped ? "Tripped" : "OK"}
              </span>
            </div>
            <div class="tw-rule">${escapeHtml(tw.rule)}</div>
            <div class="tw-meter-row mono">
              <span class="tw-meter-val">${escapeHtml(tw.val)}</span>
              <span>${escapeHtml(tw.limit)}</span>
            </div>
            <div class="tw-bar" aria-hidden="true">
              <div class="tw-bar-fill" style="width:${tw.fillPct.toFixed(1)}%"></div>
            </div>
          </div>
        `
      )
      .join("");

    // Record live watcher check rows whenever a new ledger arrives
    if (latestLedger > lastCheckLedger) {
      lastCheckLedger = latestLedger;
      const nowMs = Date.now();
      watcherChecks.unshift(
        {
          key: `chk:${latestLedger}:dev`,
          ledger: latestLedger,
          tsMs: nowMs,
          rule: "Oracle deviation",
          detail: `${oracleAsset}/USD move ${(devEval.bps / 100).toFixed(2)}% vs >${(devThresholdBps / 100).toFixed(0)}%`,
          result: devTripped ? "Tripped" : "OK",
          resultClass: devTripped ? "tag-danger" : "tag-accent",
        },
        {
          key: `chk:${latestLedger}:stale`,
          ledger: latestLedger,
          tsMs: nowMs - 1,
          rule: "Stale oracle",
          detail:
            oracleAgeSecs !== null
              ? `${oracleAsset}/USD age ${oracleAgeSecs}s vs ${staleMaxSecs}s`
              : "No oracle price",
          result: staleTripped ? "Tripped" : "OK",
          resultClass: staleTripped ? "tag-danger" : "tag-accent",
        }
      );
      if (watcherChecks.length > 16) {
        watcherChecks = watcherChecks.slice(0, 16);
      }
    }

    // 3. Calls feed (live RPC events + snapshot fallback + live watcher checks)
    const { events: liveEvents, liveOk } = await fetchLiveEvents(
      server,
      config,
      latestLedger
    );
    const merged = mergeEvents(liveEvents, snapshotEvents);
    const eventRows = merged
      .map((ev) => eventToCallRow(ev, tripwires))
      .filter((r): r is CallRow => r !== null);

    const allRows = [...watcherChecks, ...eventRows]
      .sort((a, b) => {
        if (b.ledger !== a.ledger) return b.ledger - a.ledger;
        return b.tsMs - a.tsMs;
      })
      .slice(0, MAX_CALL_ROWS);

    el("calls-meta").textContent = liveOk
      ? `Ledger #${latestLedger} · Live`
      : `Ledger #${latestLedger} · Snapshot fallback`;

    if (allRows.length === 0) {
      el("calls-list").innerHTML = `<div class="empty-state">No watcher calls recorded yet. Click Run drill to test.</div>`;
    } else {
      el("calls-list").innerHTML = allRows
        .map((row) => {
          const rowAccent =
            row.resultClass === "tag-danger"
              ? "row-danger"
              : row.resultClass === "tag-warn"
                ? "row-warn"
                : row.resultClass === "tag-accent"
                  ? "row-accent"
                  : "";
          const txCell = row.txHash
            ? `<a class="ext-link mono" href="${config.explorerUrl}/tx/${row.txHash}" target="_blank" rel="noopener noreferrer">tx &nearr;</a>`
            : `<span class="call-tx-none mono">--</span>`;
          return `
            <div class="call-row ${rowAccent}">
              <span class="call-ledger mono">#${row.ledger}</span>
              <div class="call-rule">
                <div class="call-rule-name">${escapeHtml(row.rule)}</div>
                <div class="call-rule-detail">${escapeHtml(row.detail)}</div>
              </div>
              <span><span class="tag ${row.resultClass}">${escapeHtml(row.result)}</span></span>
              <span class="call-tx">${txCell}</span>
            </div>
          `;
        })
        .join("");
    }

    if (!isActionRunning) {
      hideNotice();
    }
  } catch (err) {
    showNotice(
      `Could not reach Stellar testnet RPC (${escapeHtml((err as Error).message)}). Retrying every 5 seconds.`,
      false
    );
  }
}

function renderSteps(
  steps: Map<number, StepEvent>,
  explorerUrl: string
): void {
  const ordered = Array.from(steps.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, ev]) => ev);

  el("step-list").innerHTML = ordered
    .map((s) => {
      const cls =
        s.status === "done"
          ? "step-item done"
          : s.status === "error"
            ? "step-item error"
            : "step-item running";
      const mark = s.status === "done" ? "&#10003;" : String(s.step ?? "");
      const ledgerHtml = s.ledger
        ? `<span class="mono" style="color:var(--text-muted)">#${s.ledger}</span>`
        : "";
      const txHtml = s.txHash
        ? `<a class="ext-link mono" href="${explorerUrl}/tx/${s.txHash}" target="_blank" rel="noopener noreferrer">tx &nearr;</a>`
        : "";
      return `
        <li class="${cls}">
          <span class="step-num">${mark}</span>
          <div class="step-body">
            <div class="step-title">${escapeHtml(s.title ?? "")}</div>
            <div class="step-detail">${escapeHtml(s.detail ?? "")}</div>
          </div>
          <div class="step-right">${ledgerHtml}${txHtml}</div>
        </li>
      `;
    })
    .join("");
}

async function runStreamAction(
  endpoint: "/api/drill" | "/api/reset",
  title: string,
  subtitle: string
): Promise<void> {
  if (!currentConfig || isActionRunning) return;

  if (!runnerAvailable) {
    showNotice(
      "Live drills are temporarily unavailable. You can still view live testnet state and calls below.",
      false
    );
    return;
  }

  isActionRunning = true;
  hideNotice();
  updateActionButtons(false);

  const panel = el("stepper-panel");
  const closeBtn = el("stepper-close");
  panel.hidden = false;
  closeBtn.hidden = true;
  el("stepper-title").textContent = title;
  el("stepper-sub").textContent = subtitle;

  const steps = new Map<number, StepEvent>();
  el("step-list").innerHTML = `
    <li class="step-item running">
      <span class="step-num">1</span>
      <div class="step-body">
        <div class="step-title">Connecting to Stellar testnet...</div>
        <div class="step-detail">Preparing contract transaction.</div>
      </div>
      <div class="step-right"></div>
    </li>
  `;

  try {
    await new Promise<void>((resolveRun, rejectRun) => {
      const es = new EventSource(`${endpoint}?t=${Date.now()}`);
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        es.close();
        resolveRun();
      };

      es.onmessage = (msg) => {
        if (!currentConfig) return;
        const ev = JSON.parse(msg.data) as StepEvent;
        if (ev.type === "step" && ev.step !== undefined) {
          steps.set(ev.step, ev);
          renderSteps(steps, currentConfig.explorerUrl);
          if (ev.status === "done") {
            void poll(currentConfig);
          }
        } else if (ev.type === "error") {
          const errText = ev.error ?? "Testnet action failed.";
          showNotice(escapeHtml(errText), true);
          el("stepper-sub").textContent = "Stopped with an error.";
          steps.set(steps.size + 1, {
            type: "step",
            step: steps.size + 1,
            status: "error",
            title: "Action failed",
            detail: errText,
          });
          renderSteps(steps, currentConfig.explorerUrl);
          finish();
        } else if (ev.type === "complete") {
          el("stepper-title").textContent =
            endpoint === "/api/drill"
              ? "Drill complete: Ward is in lockdown"
              : "Reset complete: Ward is armed";
          el("stepper-sub").textContent =
            endpoint === "/api/drill"
              ? "Guardian verified the spike on-chain and paused the Ward. Click Reset to re-arm."
              : "Oracle restored to $1.00 and lockdown cleared on-chain.";
          finish();
        }
      };

      es.onerror = () => {
        if (finished) return;
        finished = true;
        es.close();
        rejectRun(new Error("Lost connection to demo runner."));
      };
    });
  } catch (err) {
    const errText = (err as Error).message || "Could not run testnet action.";
    showNotice(escapeHtml(errText), true);
    el("stepper-sub").textContent = "Stopped with an error.";
    steps.set(Math.max(1, steps.size), {
      type: "step",
      step: Math.max(1, steps.size),
      status: "error",
      title: "Connection failed",
      detail: errText,
    });
    renderSteps(steps, currentConfig.explorerUrl);
  } finally {
    isActionRunning = false;
    closeBtn.hidden = false;
    if (currentConfig) {
      await poll(currentConfig);
    }
  }
}

async function pingKeepAlive(config: DashboardConfig): Promise<void> {
  if (!runnerAvailable || isActionRunning || document.hidden) return;
  try {
    const res = await fetch("/api/keepalive");
    if (!res.ok) return;
    const data = (await res.json()) as { action?: string };
    if (data.action === "pushed" && !isActionRunning) {
      await poll(config);
    }
  } catch {
    // Keep-alive is best-effort
  }
}

async function boot(): Promise<void> {
  const [cfgRes, snap, statusRes] = await Promise.all([
    fetch("/config.json"),
    loadSnapshotEvents(),
    fetch("/api/demo-status").catch(() => null),
  ]);
  snapshotEvents = snap;

  if (statusRes && statusRes.ok) {
    try {
      const st = (await statusRes.json()) as { available?: boolean };
      runnerAvailable = Boolean(st.available);
    } catch {
      runnerAvailable = false;
    }
  } else {
    runnerAvailable = false;
  }

  if (!cfgRes.ok) {
    showNotice("Could not load config.json.", true);
    return;
  }

  const config = (await cfgRes.json()) as DashboardConfig;
  currentConfig = config;

  el("run-drill-btn").addEventListener("click", () => {
    void runStreamAction(
      "/api/drill",
      "Running oracle spike drill",
      "Pushing a 10x SEP-40 price spike on Stellar testnet and waiting for guardian lockdown."
    );
  });

  el("reset-btn").addEventListener("click", () => {
    void runStreamAction(
      "/api/reset",
      "Resetting Ward to armed",
      "Restoring oracle price to $1.00, waiting for hold if active, and calling all_clear."
    );
  });

  el("stepper-close").addEventListener("click", () => {
    el("stepper-panel").hidden = true;
  });

  await poll(config);
  void pingKeepAlive(config);

  setInterval(() => {
    if (currentConfig && !isActionRunning) {
      void poll(currentConfig);
    }
  }, 5000);

  setInterval(() => {
    if (currentConfig) {
      void pingKeepAlive(currentConfig);
    }
  }, 40_000);
}

boot().catch((err) => {
  showNotice(`Failed to initialize demo: ${escapeHtml((err as Error).message)}`, true);
});
