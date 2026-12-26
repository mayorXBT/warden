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
import {
  animateSheetEntrance,
  attachMagneticButtons,
  collapseAndHide,
  gsap,
  initStickyNavMotion,
  prefersReducedMotion,
  triggerStatusBurst,
} from "./motion";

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
  telegramBotUsername?: string;
}

interface Tripwire {
  id: number;
  kind: TripwireKind;
  threshold_bps: number;
  window_ledgers: number;
  hold_ledgers: number;
  enabled: boolean;
  oracle?: string;
  asset_symbol?: string;
}

type TripwireKind =
  | "VaultDrain"
  | "AdminChange"
  | "OracleDeviation"
  | "OracleStale";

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

interface IncidentRow {
  key: string;
  ledger: number;
  tsMs: number;
  tag: "LOCKDOWN" | "REJECTED" | "ALL CLEAR" | "CHECK";
  tagClass: "tag-danger" | "tag-warn" | "tag-accent" | "tag-muted";
  title: string;
  subtitle: string;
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

type SquareState = "ok" | "rejected" | "lockdown" | "nodata";

interface SquareData {
  startLedger: number;
  endLedger: number;
  state: SquareState;
  title: string;
  detail: string;
  txHash?: string;
  flash?: boolean;
}

const SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MAX_INCIDENT_ROWS = 30;
const NUM_SQUARES = 30;
// Each square represents one 10-ledger check window (~50 seconds), matching the tripwire rolling window.
const WINDOW_LEDGERS = 10;

const TRIPWIRE_ORDER: TripwireKind[] = [
  "VaultDrain",
  "AdminChange",
  "OracleDeviation",
  "OracleStale",
];

let currentConfig: DashboardConfig | null = null;
let snapshotEvents: ChainEvent[] = [];
let liveDrillEvents: ChainEvent[] = [];
let observedCheckWindows = new Set<number>();
let watcherCheckRows: IncidentRow[] = [];
let renderedIncidentKeys = new Set<string>();
let lastCheckLedger = 0;
let isActionRunning = false;
let activeActionKind: "drill" | "reset" | null = null;
let activeStepSummary = "";
let runnerAvailable = true;
let lastLatestLedger = 0;
let lastFlashKind: TripwireKind | null = null;
let activeWardId = "";
let registeredWards: string[] = [];

function isValidContractId(id: string): boolean {
  const clean = id.trim();
  if (!/^C[A-Z2-7]{55}$/.test(clean)) return false;
  try {
    new Address(clean);
    return true;
  } catch {
    return false;
  }
}

function closeWardPopover(): void {
  const popover = document.getElementById("ward-popover");
  const btn = document.getElementById("ward-menu-btn");
  if (popover) popover.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function renderWardSelector(config: DashboardConfig): void {
  const labelEl = el("ward-crumb-label");
  const listEl = el("ward-popover-list");
  const ids = Array.from(
    new Set([config.wardContractId, ...registeredWards, activeWardId].filter(Boolean))
  );
  const currentVal = activeWardId || config.wardContractId;

  labelEl.textContent =
    currentVal === config.wardContractId
      ? "WUSDC Demo Ward"
      : `Ward ${shortAddr(currentVal)}`;

  const tgLink = document.getElementById("tg-alerts-link") as HTMLAnchorElement | null;
  if (tgLink) {
    const bot = config.telegramBotUsername || "WardenREbot";
    tgLink.href = `https://t.me/${encodeURIComponent(bot)}?start=${encodeURIComponent(currentVal)}`;
  }

  const sig = `${ids.join(",")}|${currentVal}`;
  if (listEl.dataset.sig === sig) return;
  listEl.dataset.sig = sig;

  listEl.innerHTML = ids
    .map((id) => {
      const name = id === config.wardContractId ? "WUSDC Demo Ward" : "Registered Ward";
      const activeCls = id === currentVal ? " active" : "";
      return `
        <button type="button" class="ward-popover-item${activeCls}" data-ward-id="${escapeHtml(id)}">
          <span class="ward-popover-item-name">${escapeHtml(name)}</span>
          <span class="ward-popover-item-addr mono">${escapeHtml(shortAddr(id))}</span>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll<HTMLButtonElement>(".ward-popover-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.wardId;
      closeWardPopover();
      if (id) switchWard(id, config);
    });
  });
}

function switchWard(wardId: string, config: DashboardConfig): void {
  const clean = wardId.trim();
  if (!isValidContractId(clean)) {
    showNotice("Invalid Soroban contract ID. Expected a 56-character C... address.", true);
    return;
  }
  if (clean === activeWardId) return;

  activeWardId = clean;
  windowPageOffset = 0;
  observedCheckWindows = new Set<number>();
  watcherCheckRows = [];
  renderedIncidentKeys = new Set<string>();
  lastCheckLedger = 0;
  lastFlashKind = null;
  hideSquareTooltip();
  hideNotice();

  const url = new URL(window.location.href);
  if (clean === config.wardContractId) {
    url.searchParams.delete("ward");
  } else {
    url.searchParams.set("ward", clean);
  }
  window.history.replaceState({}, "", url.toString());

  renderWardSelector(config);
  updateActionButtons(false);
  renderSkeletonSquares();
  el("calls-list").innerHTML =
    '<div class="empty-state">Loading on-chain calls for this Ward...</div>';
  void poll(config);
}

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

function shortHash(hash: string): string {
  if (!hash || hash.length < 14) return hash || "--";
  return `${hash.slice(0, 8)}...${hash.slice(-4)}`;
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

function normalizeKind(raw: unknown): TripwireKind {
  let s = String(raw);
  if (Array.isArray(raw) && raw.length > 0) s = String(raw[0]);
  else if (raw && typeof raw === "object") {
    const keys = Object.keys(raw as Record<string, unknown>);
    if (keys.length > 0) s = keys[0];
  }
  if (
    s === "VaultDrain" ||
    s === "AdminChange" ||
    s === "OracleDeviation" ||
    s === "OracleStale"
  ) {
    return s;
  }
  return "OracleDeviation";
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
  wardId: string,
  oracleId: string,
  latestLedger: number
): Promise<{ events: ChainEvent[]; liveOk: boolean }> {
  const contractIds = Array.from(
    new Set([config.guardianContractId, wardId, oracleId].filter(Boolean))
  );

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
        const parsed = parseRpcEvents(res.events).filter(
          (ev) => ev.ns !== "guard" || String(ev.topics?.[2] ?? "") === wardId
        );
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

function mergeEvents(
  live: ChainEvent[],
  snap: ChainEvent[],
  drill: ChainEvent[]
): ChainEvent[] {
  const byKey = new Map<string, ChainEvent>();
  for (const ev of snap) {
    byKey.set(`${ev.txHash}:${ev.ns}:${ev.name}`, ev);
  }
  for (const ev of live) {
    byKey.set(`${ev.txHash}:${ev.ns}:${ev.name}`, ev);
  }
  for (const ev of drill) {
    byKey.set(`${ev.txHash}:${ev.ns}:${ev.name}`, ev);
  }
  return Array.from(byKey.values()).sort((a, b) => b.ledger - a.ledger);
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

function tripwireKindById(tripwires: Tripwire[], id: number): TripwireKind | null {
  const tw = tripwires.find((t) => t.id === id);
  if (tw) return tw.kind;
  if (id === 1) return "VaultDrain";
  if (id === 2) return "AdminChange";
  if (id === 3) return "OracleDeviation";
  if (id === 4) return "OracleStale";
  return null;
}

function lockdownTitleForKind(kind: TripwireKind | null): string {
  if (kind === "OracleDeviation") return "Oracle spike confirmed, Ward paused";
  if (kind === "OracleStale") return "Stale oracle confirmed, Ward paused";
  if (kind === "VaultDrain") return "Vault drain confirmed, Ward paused";
  if (kind === "AdminChange") return "Admin change confirmed, Ward paused";
  return "Trip confirmed on-chain, Ward paused";
}

function eventToIncidentRow(
  ev: ChainEvent,
  tripwires: Tripwire[]
): IncidentRow | null {
  const tsMs = Date.parse(ev.ts || ev.closedAt || "") || 0;

  if (ev.ns === "guard" && ev.name === "lockdown") {
    const kind = tripwireKindById(tripwires, extractTripwireId(ev));
    return {
      key: `ev:${ev.txHash}:lockdown`,
      ledger: ev.ledger,
      tsMs,
      tag: "LOCKDOWN",
      tagClass: "tag-danger",
      title: lockdownTitleForKind(kind),
      subtitle: `${kind ?? "Guardian"} · ledger ${ev.ledger}`,
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "guard" && ev.name === "rejected") {
    const kind = tripwireKindById(tripwires, extractTripwireId(ev));
    return {
      key: `ev:${ev.txHash}:rejected`,
      ledger: ev.ledger,
      tsMs,
      tag: "REJECTED",
      tagClass: "tag-warn",
      title: "Fake report rejected by guardian",
      subtitle: `${kind ?? "Guardian"} · ledger ${ev.ledger}`,
      txHash: ev.txHash,
    };
  }

  if (ev.ns === "guard" && ev.name === "all_clr") {
    return {
      key: `ev:${ev.txHash}:all_clr`,
      ledger: ev.ledger,
      tsMs,
      tag: "ALL CLEAR",
      tagClass: "tag-accent",
      title: "Admin unpaused after hold",
      subtitle: `ledger ${ev.ledger}`,
      txHash: ev.txHash,
    };
  }

  return null;
}

function computeOracleDeviationBps(
  records: PriceData[],
  windowLedgers: number,
  nowSecs: number
): { bps: number } {
  if (records.length < 2) return { bps: 0 };
  let latest = records[0];
  for (const r of records) {
    if (r.timestamp > latest.timestamp) latest = r;
  }
  const windowSecs = BigInt(windowLedgers) * 5n;
  const nowBig = BigInt(nowSecs);
  const cutoff = nowBig > windowSecs ? nowBig - windowSecs : 0n;
  if (latest.timestamp < cutoff) return { bps: 0 };

  let maxBps = 0;
  for (const r of records) {
    if (r.price <= 0n || r.timestamp < cutoff) continue;
    const diff =
      latest.price >= r.price ? latest.price - r.price : r.price - latest.price;
    const bps = Number((diff * 10_000n) / r.price);
    if (bps > maxBps) maxBps = bps;
  }
  return { bps: maxBps };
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
      // Clipboard unavailable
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
  const isDemo =
    !currentConfig || !activeWardId || activeWardId === currentConfig.wardContractId;

  drillBtn.hidden = !isDemo;
  resetBtn.hidden = !isDemo;
  if (!isDemo) return;

  if (isActionRunning) {
    drillBtn.disabled = true;
    resetBtn.disabled = true;
    return;
  }

  drillBtn.disabled = isPaused;
  drillBtn.textContent = isPaused ? "In lockdown" : "Run oracle spike drill";
  resetBtn.disabled = false;
  resetBtn.textContent = isPaused ? "Reset & re-arm" : "Reset";
}

function renderSkeletonSquares(): void {
  document.querySelectorAll<HTMLElement>(".tw-row .sq-grid").forEach((grid) => {
    if (grid.children.length === NUM_SQUARES) return;
    grid.innerHTML = Array.from(
      { length: NUM_SQUARES },
      () => `<span class="sq skeleton" aria-hidden="true"></span>`
    ).join("");
  });
}

function windowIndexForLedger(ledger: number): number {
  return Math.floor(ledger / WINDOW_LEDGERS);
}

let windowPageOffset = 0;

function formatDateHeading(tsMs: number): string {
  const d = tsMs > 0 ? new Date(tsMs) : new Date();
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(d);
}

function buildTripwireSquares(
  kind: TripwireKind,
  latestLedger: number,
  mergedEvents: ChainEvent[],
  tripwires: Tripwire[],
  currentlyTripped: boolean
): { squares: SquareData[]; okPct: number | null; rangeStart: number; rangeEnd: number } {
  const liveNewestWin = windowIndexForLedger(latestLedger);
  const newestWin = Math.max(NUM_SQUARES - 1, liveNewestWin - windowPageOffset * NUM_SQUARES);
  const oldestWin = newestWin - (NUM_SQUARES - 1);

  // Collect windows where any real on-chain contract event occurred
  const activeChainWindows = new Set<number>(observedCheckWindows);
  activeChainWindows.add(liveNewestWin);
  for (const ev of mergedEvents) {
    const w = windowIndexForLedger(ev.ledger);
    if (w >= oldestWin && w <= newestWin) {
      activeChainWindows.add(w);
    }
  }

  const squares: SquareData[] = [];
  let checkedCount = 0;
  let okCount = 0;

  for (let i = 0; i < NUM_SQUARES; i++) {
    const winIdx = oldestWin + i;
    const startLedger = winIdx * WINDOW_LEDGERS;
    const endLedger = startLedger + WINDOW_LEDGERS - 1;
    const isLiveNewest = winIdx === liveNewestWin;

    const winEvents = mergedEvents.filter(
      (ev) => ev.ledger >= startLedger && ev.ledger <= endLedger
    );

    const lockdownEv = winEvents.find(
      (ev) =>
        ev.ns === "guard" &&
        ev.name === "lockdown" &&
        tripwireKindById(tripwires, extractTripwireId(ev)) === kind
    );
    const rejectedEv = winEvents.find(
      (ev) =>
        ev.ns === "guard" &&
        ev.name === "rejected" &&
        tripwireKindById(tripwires, extractTripwireId(ev)) === kind
    );

    if (lockdownEv) {
      checkedCount++;
      squares.push({
        startLedger,
        endLedger,
        state: "lockdown",
        title: "Lockdown fired",
        detail: `${kind} confirmed on-chain at ledger ${lockdownEv.ledger}.`,
        txHash: lockdownEv.txHash,
        flash: isLiveNewest && lastFlashKind === kind,
      });
    } else if (rejectedEv) {
      checkedCount++;
      squares.push({
        startLedger,
        endLedger,
        state: "rejected",
        title: "Fake report rejected",
        detail: `Guardian re-checked ${kind} on-chain at ledger ${rejectedEv.ledger} and rejected.`,
        txHash: rejectedEv.txHash,
        flash: isLiveNewest && lastFlashKind === kind,
      });
    } else if (isLiveNewest && currentlyTripped) {
      checkedCount++;
      squares.push({
        startLedger,
        endLedger,
        state: "rejected",
        title: `${kind} tripped`,
        detail: `Live check at ledger ${latestLedger} exceeded threshold.`,
      });
    } else if (activeChainWindows.has(winIdx)) {
      checkedCount++;
      okCount++;
      squares.push({
        startLedger,
        endLedger,
        state: "ok",
        title: "All OK",
        detail: `${kind} checked with no lockdown fired.`,
      });
    } else {
      squares.push({
        startLedger,
        endLedger,
        state: "nodata",
        title: "No data",
        detail: "No watcher check or contract event recorded in this window.",
      });
    }
  }

  const okPct = checkedCount > 0 ? (okCount / checkedCount) * 100 : null;
  return {
    squares,
    okPct,
    rangeStart: oldestWin * WINDOW_LEDGERS,
    rangeEnd: newestWin * WINDOW_LEDGERS + WINDOW_LEDGERS - 1,
  };
}

function showSquareTooltip(
  btn: HTMLElement,
  sq: SquareData,
  explorerUrl: string
): void {
  const tip = el("sq-tooltip");
  const txHtml = sq.txHash
    ? `<div class="sq-tip-tx"><a class="ext-link mono" href="${explorerUrl}/tx/${sq.txHash}" target="_blank" rel="noopener noreferrer">tx ${shortHash(sq.txHash)} &nearr;</a></div>`
    : "";
  tip.innerHTML = `
    <div class="sq-tip-head">
      <strong>${escapeHtml(sq.title)}</strong>
      <span class="sq-tip-range mono">#${sq.startLedger}..${sq.endLedger}</span>
    </div>
    <div class="sq-tip-detail">${escapeHtml(sq.detail)}</div>
    ${txHtml}
  `;
  tip.hidden = false;

  const rect = btn.getBoundingClientRect();
  const tw = tip.offsetWidth || 240;
  const th = tip.offsetHeight || 72;
  const left = Math.max(
    12,
    Math.min(window.innerWidth - tw - 12, rect.left + rect.width / 2 - tw / 2)
  );
  const top =
    rect.top - th - 10 > 12 ? rect.top - th - 10 : rect.bottom + 10;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function hideSquareTooltip(): void {
  el("sq-tooltip").hidden = true;
}

function renderStatusBanner(
  isPaused: boolean,
  holdUntil: number,
  latestLedger: number,
  okTripwiresCount: number,
  latestLockdown: { kind: TripwireKind | null; ledger: number; txHash: string } | null,
  explorerUrl: string
): void {
  const banner = el("status-banner");
  const alertDot = el("alert-dot");
  const title = el("banner-title");
  const sub = el("banner-sub");
  const ledgerEl = el("banner-ledger");
  const inlineDot = el("inline-status-dot");
  const inlineText = el("inline-status-text");

  el("latest-ledger-meta").textContent = `ledger ${latestLedger}`;
  ledgerEl.textContent = `ledger ${latestLedger}`;

  if (isActionRunning && activeActionKind === "drill") {
    banner.hidden = false;
    banner.className = "alert-strip drilling";
    alertDot.className = "status-dot warn pulse";
    title.textContent = "Drill running";
    sub.textContent =
      activeStepSummary || "Executing live oracle spike drill on Stellar Testnet";
    inlineDot.className = "status-dot warn pulse";
    inlineText.textContent = "Drill running";
    return;
  }

  if (isPaused) {
    banner.hidden = false;
    banner.className = "alert-strip lockdown";
    alertDot.className = "status-dot danger pulse";
    title.textContent = "Lockdown fired";
    const remLedgers = Math.max(0, holdUntil - latestLedger);
    const holdText =
      remLedgers > 0
        ? `Hold ~${remLedgers * 5}s (until ledger ${holdUntil})`
        : "Hold ended, ready for Reset";
    const kindLabel = latestLockdown?.kind ?? "OracleDeviation";
    const lockLedger = latestLockdown?.ledger ?? latestLedger;
    const txPart = latestLockdown?.txHash
      ? ` · <a href="${explorerUrl}/tx/${latestLockdown.txHash}" target="_blank" rel="noopener noreferrer">${shortHash(latestLockdown.txHash)} &nearr;</a>`
      : "";
    sub.innerHTML = `${escapeHtml(kindLabel)} · ledger ${lockLedger} · ${escapeHtml(holdText)}${txPart}`;
    inlineDot.className = "status-dot danger pulse";
    inlineText.textContent = "In lockdown";
    return;
  }

  // Armed: hide the top alert strip and show quiet inline status
  banner.hidden = true;
  inlineDot.className =
    okTripwiresCount === 4 ? "status-dot accent" : "status-dot warn";
  inlineText.textContent =
    okTripwiresCount === 4
      ? "All 4 tripwires OK"
      : `${okTripwiresCount} of 4 tripwires OK`;
}

function renderTripwiresSection(
  latestLedger: number,
  mergedEvents: ChainEvent[],
  tripwires: Tripwire[],
  trippedMap: Record<TripwireKind, boolean>,
  explorerUrl: string
): void {
  let rangeStart = 0;
  let rangeEnd = 0;

  for (const kind of TRIPWIRE_ORDER) {
    const row = document.querySelector<HTMLElement>(`.tw-row[data-tw="${kind}"]`);
    if (!row) continue;

    const result = buildTripwireSquares(
      kind,
      latestLedger,
      mergedEvents,
      tripwires,
      trippedMap[kind]
    );
    const { squares, okPct } = result;
    rangeStart = result.rangeStart;
    rangeEnd = result.rangeEnd;

    const pctEl = row.querySelector<HTMLElement>(".tw-pct");
    if (pctEl) {
      if (okPct === null) {
        pctEl.textContent = "--";
        pctEl.className = "tw-pct mono muted";
      } else {
        pctEl.textContent =
          okPct === 100 ? "100%" : `${okPct.toFixed(1)}%`;
        pctEl.className =
          okPct === 100
            ? "tw-pct mono"
            : okPct >= 90
              ? "tw-pct mono warn"
              : "tw-pct mono danger";
      }
    }

    const grid = row.querySelector<HTMLElement>(".sq-grid");
    if (!grid) continue;
    grid.innerHTML = squares
      .map(
        (sq, idx) => `
          <button
            type="button"
            class="sq ${sq.state}${sq.flash ? " live-flash" : ""}"
            data-sq-idx="${idx}"
            aria-label="${escapeHtml(kind)} ledgers ${sq.startLedger} to ${sq.endLedger}: ${escapeHtml(sq.title)}"
          ></button>
        `
      )
      .join("");

    grid.querySelectorAll<HTMLButtonElement>(".sq").forEach((btn) => {
      const idx = Number(btn.dataset.sqIdx ?? -1);
      const sq = squares[idx];
      if (!sq) return;
      btn.addEventListener("mouseenter", () =>
        showSquareTooltip(btn, sq, explorerUrl)
      );
      btn.addEventListener("focus", () =>
        showSquareTooltip(btn, sq, explorerUrl)
      );
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        showSquareTooltip(btn, sq, explorerUrl);
      });
    });
  }

  el("window-range-label").textContent = `#${rangeStart} .. #${rangeEnd}`;
  const startN = windowPageOffset * NUM_SQUARES + 1;
  const endN = (windowPageOffset + 1) * NUM_SQUARES;
  el("pager-label").textContent =
    windowPageOffset === 0 ? "Last 30 windows" : `Windows ${startN}..${endN} ago`;
  el<HTMLButtonElement>("page-next").disabled = windowPageOffset === 0;
}

function renderIncidentsList(
  rows: IncidentRow[],
  explorerUrl: string
): void {
  const container = el("calls-list");
  if (rows.length === 0) {
    container.innerHTML = `<div class="card"><div class="empty-state">No calls recorded yet. Click Run oracle spike drill to test.</div></div>`;
    return;
  }

  const nextKeys = new Set<string>();
  const isFirstRender = renderedIncidentKeys.size === 0;

  // Group calls by date heading
  const groups = new Map<string, IncidentRow[]>();
  for (const row of rows) {
    const label = formatDateHeading(row.tsMs);
    const list = groups.get(label) ?? [];
    list.push(row);
    groups.set(label, list);
  }

  container.innerHTML = Array.from(groups.entries())
    .map(([dateLabel, items]) => {
      const rowsHtml = items
        .map((row) => {
          nextKeys.add(row.key);
          const isNew = !isFirstRender && !renderedIncidentKeys.has(row.key);
          const txHtml = row.txHash
            ? `<a class="ext-link mono" href="${explorerUrl}/tx/${row.txHash}" target="_blank" rel="noopener noreferrer">${shortHash(row.txHash)} &nearr;</a>`
            : `<span class="inc-tx-none mono">--</span>`;
          return `
            <div class="incident-row${isNew ? " is-new" : ""}">
              <div class="inc-tag-wrap">
                <span class="tag ${row.tagClass}">${escapeHtml(row.tag)}</span>
              </div>
              <div class="inc-body">
                <div class="inc-title">${escapeHtml(row.title)}</div>
                <div class="inc-sub mono">${escapeHtml(row.subtitle)}</div>
              </div>
              <div class="inc-tx">${txHtml}</div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="date-group">
          <h3 class="date-group-title">${escapeHtml(dateLabel)}</h3>
          <div class="card">${rowsHtml}</div>
        </div>
      `;
    })
    .join("");

  renderedIncidentKeys = nextKeys;
}

async function poll(config: DashboardConfig): Promise<void> {
  const server = new rpc.Server(config.rpcUrl);
  const pass = config.networkPassphrase || Networks.TESTNET;
  const wardId = activeWardId || config.wardContractId;
  const isDemoWard = wardId === config.wardContractId;

  try {
    const [
      latest,
      wardsListRaw,
      isPausedRaw,
      holdUntilRaw,
      tvlRaw,
      outflowRaw,
      wardAdminRaw,
      wardRecRaw,
      tripwiresRaw,
    ] = await Promise.all([
      server.getLatestLedger(),
      simulateRead<string[]>(
        server,
        pass,
        config.guardianContractId,
        "list_wards"
      ).catch(() => null),
      simulateRead<boolean>(server, pass, wardId, "is_paused").catch(() => null),
      simulateRead<number>(server, pass, wardId, "hold_until").catch(() => null),
      simulateRead<bigint | number | string>(server, pass, wardId, "tvl").catch(
        () => null
      ),
      simulateRead<bigint | number | string>(
        server,
        pass,
        wardId,
        "outflow_in_window",
        [nativeToScVal(10, { type: "u32" })]
      ).catch(() => null),
      simulateRead<string>(server, pass, wardId, "admin").catch(() => null),
      simulateRead<Record<string, unknown>>(
        server,
        pass,
        config.guardianContractId,
        "get_ward",
        [new Address(wardId).toScVal()]
      ).catch(() => null),
      simulateRead<Record<string, unknown>[]>(
        server,
        pass,
        config.guardianContractId,
        "list_tripwires",
        [new Address(wardId).toScVal()]
      ).catch(() => null),
    ]);

    if (Array.isArray(wardsListRaw)) {
      registeredWards = wardsListRaw.map((w) => String(w));
      renderWardSelector(config);
    }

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

    const oracleTw = tripwires.find(
      (t) => (t.kind === "OracleDeviation" || t.kind === "OracleStale") && t.oracle
    );
    const oracleId = oracleTw?.oracle ?? (isDemoWard ? config.oracleContractId ?? "" : "");
    const oracleAsset =
      oracleTw?.asset_symbol ?? (isDemoWard ? config.oracleAssetSymbol ?? "USTRY" : "");

    const [oracleLastRaw, oraclePricesRaw, oracleDecimalsRaw] = oracleId && oracleAsset
      ? await Promise.all([
          simulateRead<Record<string, unknown>>(
            server,
            pass,
            oracleId,
            "lastprice",
            [encodeOtherAsset(oracleAsset)]
          ).catch(() => null),
          simulateRead<Record<string, unknown>[]>(
            server,
            pass,
            oracleId,
            "prices",
            [encodeOtherAsset(oracleAsset), nativeToScVal(20, { type: "u32" })]
          ).catch(() => null),
          simulateRead<number>(server, pass, oracleId, "decimals").catch(() => 14),
        ])
      : [null, null, 14];

    const latestLedger = latest.sequence;
    lastLatestLedger = latestLedger;
    observedCheckWindows.add(windowIndexForLedger(latestLedger));

    const isPaused = Boolean(isPausedRaw);
    const holdUntil = Number(holdUntilRaw ?? 0);
    const oracleDecimals = Number(oracleDecimalsRaw ?? 14);
    const tvl = BigInt(tvlRaw ?? 0);
    const outflow = BigInt(outflowRaw ?? 0);
    const currentAdmin = String(wardAdminRaw ?? "");
    const registeredAdmin = String(wardRecRaw?.registered_admin ?? currentAdmin);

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

    // Footer contract links
    el("footer-meta").innerHTML = `Stellar Testnet · Guardian <a class="footer-contract" href="${config.explorerUrl}/contract/${config.guardianContractId}" target="_blank" rel="noopener noreferrer">${shortAddr(config.guardianContractId)}</a> · Ward <a class="footer-contract" href="${config.explorerUrl}/contract/${wardId}" target="_blank" rel="noopener noreferrer">${shortAddr(wardId)}</a>`;

    const nowSecs = Math.floor(Date.now() / 1000);
    const oracleAgeSecs = oracleLast
      ? Math.max(0, nowSecs - Number(oracleLast.timestamp))
      : null;

    updateActionButtons(isPaused);

    // Evaluate all 4 tripwires live
    const drainTw = tripwires.find((t) => t.kind === "VaultDrain");
    const devTw = tripwires.find((t) => t.kind === "OracleDeviation");
    const staleTw = tripwires.find((t) => t.kind === "OracleStale");

    const drainThreshold = BigInt(drainTw?.threshold_bps ?? 2000);
    const drainBase = tvl + outflow;
    const drainTripped =
      Boolean(drainTw) &&
      outflow > 0n &&
      outflow * 10_000n > drainBase * drainThreshold;

    const adminTripped =
      Boolean(currentAdmin) &&
      Boolean(registeredAdmin) &&
      currentAdmin !== registeredAdmin;

    const devThresholdBps = devTw?.threshold_bps ?? 2000;
    const devWindow = devTw?.window_ledgers ?? 10;
    const devEval = computeOracleDeviationBps(oraclePrices, devWindow, nowSecs);
    const devTripped = Boolean(devTw) && devEval.bps > devThresholdBps;

    const staleWindow = staleTw?.window_ledgers ?? 12;
    const staleMaxSecs = staleWindow * 5;
    const staleTripped =
      Boolean(staleTw) &&
      (oracleAgeSecs === null ? true : oracleAgeSecs > staleMaxSecs);

    const trippedMap: Record<TripwireKind, boolean> = {
      VaultDrain: drainTripped,
      AdminChange: adminTripped,
      OracleDeviation: devTripped,
      OracleStale: staleTripped,
    };

    const okTripwiresCount = TRIPWIRE_ORDER.filter((k) => !trippedMap[k]).length;

    // Fetch live RPC events + merge with snapshot (demo Ward only) + live drill events
    const { events: liveEvents, liveOk } = await fetchLiveEvents(
      server,
      config,
      wardId,
      oracleId,
      latestLedger
    );
    const mergedEvents = mergeEvents(
      liveEvents,
      isDemoWard ? snapshotEvents : [],
      isDemoWard ? liveDrillEvents : []
    );

    if (!wardRecRaw && !isActionRunning) {
      showNotice(
        `Ward ${escapeHtml(shortAddr(wardId))} is not registered on this guardian yet. <a class="ext-link" href="/docs/">See integration guide &rarr;</a>`,
        false
      );
    } else if (!isActionRunning) {
      hideNotice();
    }

    // Find latest lockdown event for red status banner
    const latestLockEv = mergedEvents.find(
      (ev) => ev.ns === "guard" && ev.name === "lockdown"
    );
    const latestLockdown = latestLockEv
      ? {
          kind: tripwireKindById(tripwires, extractTripwireId(latestLockEv)),
          ledger: latestLockEv.ledger,
          txHash: latestLockEv.txHash,
        }
      : null;

    // 1. Render Status Banner
    renderStatusBanner(
      isPaused,
      holdUntil,
      latestLedger,
      okTripwiresCount,
      latestLockdown,
      config.explorerUrl
    );

    // 2. Render 4 Tripwire 30-square rows
    renderTripwiresSection(
      latestLedger,
      mergedEvents,
      tripwires,
      trippedMap,
      config.explorerUrl
    );

    // Record live CHECK call on new ledger
    if (latestLedger > lastCheckLedger) {
      lastCheckLedger = latestLedger;
      watcherCheckRows.unshift({
        key: `chk:${latestLedger}`,
        ledger: latestLedger,
        tsMs: Date.now(),
        tag: "CHECK",
        tagClass: okTripwiresCount === 4 ? "tag-muted" : "tag-warn",
        title:
          okTripwiresCount === 4
            ? "All 4 tripwires checked OK"
            : `${okTripwiresCount} of 4 tripwires OK on live check`,
        subtitle: `Watchers · ledger ${latestLedger}`,
      });
      if (watcherCheckRows.length > 6) {
        watcherCheckRows = watcherCheckRows.slice(0, 6);
      }
    }

    // 3. Render Incident-style Calls list
    const incidentRows = mergedEvents
      .map((ev) => eventToIncidentRow(ev, tripwires))
      .filter((r): r is IncidentRow => r !== null);

    const allCalls = [...incidentRows, ...watcherCheckRows]
      .sort((a, b) => {
        if (b.ledger !== a.ledger) return b.ledger - a.ledger;
        return b.tsMs - a.tsMs;
      })
      .slice(0, MAX_INCIDENT_ROWS);

    el("calls-meta").textContent = liveOk
      ? `Live · ${allCalls.length} recent`
      : `Snapshot fallback · ${allCalls.length} recent`;

    renderIncidentsList(allCalls, config.explorerUrl);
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
        ? `<span class="mono" style="color:var(--muted)">#${s.ledger}</span>`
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
  activeActionKind = endpoint === "/api/drill" ? "drill" : "reset";
  activeStepSummary = subtitle;
  hideNotice();
  updateActionButtons(false);

  if (activeActionKind === "drill") {
    renderStatusBanner(
      false,
      0,
      lastLatestLedger || 0,
      4,
      null,
      currentConfig.explorerUrl
    );
  }

  const panel = el("stepper-panel");
  const closeBtn = el("stepper-close");
  panel.hidden = false;
  closeBtn.hidden = true;
  animateSheetEntrance(panel);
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
          activeStepSummary = `Step ${ev.step} of ${ev.total ?? 5}: ${ev.title ?? ""}`;
          renderSteps(steps, currentConfig.explorerUrl);

          if (activeActionKind === "drill") {
            el("banner-sub").textContent = activeStepSummary;
            if (ev.ledger) {
              el("banner-ledger").textContent = `ledger ${ev.ledger}`;
            }
          }

          // Immediately inject confirmed guardian events so the square + calls animate live
          if (ev.status === "done" && ev.txHash && ev.ledger) {
            if (ev.phase === "rejected") {
              liveDrillEvents.unshift({
                id: `drill:${ev.txHash}:rejected`,
                ledger: ev.ledger,
                ts: new Date().toISOString(),
                txHash: ev.txHash,
                ns: "guard",
                name: "rejected",
                topics: ["guard", "rejected", currentConfig.wardContractId, 3],
                value: { tripwire_id: 3 },
              });
              lastFlashKind = "OracleDeviation";
            } else if (ev.phase === "lockdown") {
              liveDrillEvents.unshift({
                id: `drill:${ev.txHash}:lockdown`,
                ledger: ev.ledger,
                ts: new Date().toISOString(),
                txHash: ev.txHash,
                ns: "guard",
                name: "lockdown",
                topics: ["guard", "lockdown", currentConfig.wardContractId, 3],
                value: { tripwire_id: 3 },
              });
              lastFlashKind = "OracleDeviation";
            } else if (ev.phase === "all_clear") {
              liveDrillEvents.unshift({
                id: `drill:${ev.txHash}:all_clr`,
                ledger: ev.ledger,
                ts: new Date().toISOString(),
                txHash: ev.txHash,
                ns: "guard",
                name: "all_clr",
                topics: ["guard", "all_clr", currentConfig.wardContractId],
                value: {},
              });
              lastFlashKind = null;
            }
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
              ? "Drill complete: Lockdown fired"
              : "Reset complete: Demo Ward is armed";
          el("stepper-sub").textContent =
            endpoint === "/api/drill"
              ? "Guardian rejected the fake report, confirmed the 10x spike on-chain, and paused the Ward."
              : "Oracle restored to $1.00 and lockdown cleared on-chain.";
          triggerStatusBurst(
            el("stepper-title"),
            endpoint === "/api/drill"
              ? ["#E5484D", "#F5B82E", "#E8ECE9"]
              : ["#22C55E", "#4ADE80", "#E8ECE9"]
          );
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
    activeActionKind = null;
    activeStepSummary = "";
    closeBtn.hidden = false;
    if (currentConfig) {
      await poll(currentConfig);
    }
    setTimeout(() => {
      lastFlashKind = null;
    }, 4000);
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
  renderSkeletonSquares();

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest(".sq") && !target?.closest("#sq-tooltip")) {
      hideSquareTooltip();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideSquareTooltip();
  });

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

  const urlWard = new URLSearchParams(window.location.search).get("ward")?.trim();
  activeWardId =
    urlWard && isValidContractId(urlWard) ? urlWard : config.wardContractId;
  renderWardSelector(config);
  updateActionButtons(false);

  const menuBtn = el("ward-menu-btn");
  const popover = el("ward-popover");
  const customBar = el<HTMLFormElement>("ward-custom-bar");
  const customInput = el<HTMLInputElement>("ward-custom-input");

  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const nextOpen = popover.hidden;
    popover.hidden = !nextOpen;
    menuBtn.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) {
      customInput.value = activeWardId !== config.wardContractId ? activeWardId : "";
      animateSheetEntrance(popover);
    }
  });

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest("#ward-popover") && !target?.closest("#ward-menu-btn")) {
      closeWardPopover();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeWardPopover();
  });

  customBar.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = customInput.value.trim();
    if (!isValidContractId(val)) {
      closeWardPopover();
      showNotice(
        "Invalid Soroban contract ID. Expected a 56-character C... address.",
        true
      );
      return;
    }
    closeWardPopover();
    switchWard(val, config);
  });

  el("run-drill-btn").addEventListener("click", () => {
    void runStreamAction(
      "/api/drill",
      "Running oracle spike drill",
      "Testing fake report rejection, then pushing a 10x SEP-40 price spike for guardian lockdown."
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
    collapseAndHide(el("stepper-panel"));
  });

  // Subtle motion layer on /app: EVERY button is magnetic
  initStickyNavMotion(".site-header");
  attachMagneticButtons(".btn, .icon-btn, .ward-crumb-btn, .btn-link", 0.85);
  attachMagneticButtons(".pager-btn", 0.6);
  if (!prefersReducedMotion()) {
    gsap.fromTo(
      ".tripwires-card .tw-row",
      { y: 12, autoAlpha: 0 },
      {
        y: 0,
        autoAlpha: 1,
        duration: 0.45,
        stagger: 0.06,
        ease: "power3.out",
        clearProps: "transform",
      }
    );
  }

  el("page-prev").addEventListener("click", () => {
    windowPageOffset += 1;
    hideSquareTooltip();
    void poll(config);
  });

  el("page-next").addEventListener("click", () => {
    if (windowPageOffset === 0) return;
    windowPageOffset = Math.max(0, windowPageOffset - 1);
    hideSquareTooltip();
    void poll(config);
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
  showNotice(
    `Failed to initialize page: ${escapeHtml((err as Error).message)}`,
    true
  );
});
