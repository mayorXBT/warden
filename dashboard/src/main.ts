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
  kind: string;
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

interface CallItem {
  id: string;
  ledger: number;
  timestamp: string;
  kind: string;
  tagClass: string;
  label: string;
  ward?: string;
  tripwireId?: number;
  txHash: string;
  detail: string;
}

function short(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatAmount(raw: bigint, decimals = 7, fracDigits = 2): string {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const denom = 10n ** BigInt(decimals);
  const whole = abs / denom;
  const frac = (abs % denom)
    .toString()
    .padStart(decimals, "0")
    .slice(0, fracDigits);
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

function formatTime(isoOrUnix?: string | number | null): string {
  if (!isoOrUnix) return "--:--:--";
  const d =
    typeof isoOrUnix === "number"
      ? new Date(isoOrUnix * 1000)
      : new Date(isoOrUnix);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toISOString().slice(11, 19);
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ${seconds % 60}s ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ago`;
}

function normalizeVariant(val: unknown): string {
  if (val === 1 || val === "1" || val === "VaultDrain") return "VaultDrain";
  if (val === 2 || val === "2" || val === "AdminChange") return "AdminChange";
  if (val === 3 || val === "3" || val === "OracleDeviation") return "OracleDeviation";
  if (val === 4 || val === "4" || val === "OracleStale") return "OracleStale";
  if (typeof val === "string") return val;
  if (Array.isArray(val) && typeof val[0] === "string") {
    return normalizeVariant(val[0]);
  }
  if (val && typeof val === "object") {
    const keys = Object.keys(val as Record<string, unknown>);
    if (keys.length === 1) return normalizeVariant(keys[0]);
  }
  return String(val);
}

function encodeOtherAsset(symbol: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function wireCopyButton(btn: HTMLButtonElement, fullValue: string): void {
  const label = short(fullValue);
  btn.textContent = label;
  btn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(fullValue);
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = label;
      }, 1200);
    } catch {
      btn.textContent = label;
    }
  };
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

function decodeEvent(ev: rpc.Api.EventResponse): CallItem | null {
  const topics = (ev.topic ?? []).map((t) => {
    try {
      return scValToNative(t);
    } catch {
      return "";
    }
  });
  if (topics.length < 2 || String(topics[0]) !== "guard") return null;

  const name = String(topics[1]);
  const ward = topics[2] ? String(topics[2]) : undefined;
  const twId =
    topics[3] !== undefined && !Number.isNaN(Number(topics[3]))
      ? Number(topics[3])
      : undefined;

  let valueNote = "";
  try {
    const val = scValToNative(ev.value);
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (obj.hold_until !== undefined) {
        valueNote = `hold until L${String(obj.hold_until)}`;
      } else if (obj.kind !== undefined) {
        valueNote = normalizeVariant(obj.kind);
      }
    }
  } catch {
    // ignore undecodable payload
  }

  const twPrefix = twId ? `tw#${twId} ` : "";
  const map: Record<string, { label: string; tagClass: string; detail: string }> = {
    lockdown: {
      label: "Lockdown",
      tagClass: "tag-danger",
      detail: `${twPrefix}guardian re-check passed, Ward paused${valueNote ? ` (${valueNote})` : ""}`,
    },
    rejected: {
      label: "Rejected",
      tagClass: "tag-warn",
      detail: `${twPrefix}fake report rejected after on-chain re-check`,
    },
    dup_ign: {
      label: "Ignored",
      tagClass: "tag-muted",
      detail: `${twPrefix}duplicate report ignored during hold${valueNote ? ` (${valueNote})` : ""}`,
    },
    all_clr: {
      label: "All clear",
      tagClass: "tag-accent",
      detail: "admin cleared lockdown after hold expired",
    },
    tw_added: {
      label: "Tripwire",
      tagClass: "tag-muted",
      detail: `${twPrefix}registered${valueNote ? ` (${valueNote})` : ""}`,
    },
    ward_reg: {
      label: "Ward reg",
      tagClass: "tag-muted",
      detail: "ward enrolled with guardian",
    },
  };

  const info = map[name] ?? {
    label: name,
    tagClass: "tag-muted",
    detail: `${twPrefix}guardian event`,
  };

  const evRecord = ev as unknown as { ledgerClosedAt?: string };
  return {
    id: ev.id,
    ledger: ev.ledger,
    timestamp: formatTime(evRecord.ledgerClosedAt ?? null),
    kind: name,
    tagClass: info.tagClass,
    label: info.label,
    ward,
    tripwireId: twId,
    txHash: ev.txHash,
    detail: info.detail,
  };
}

async function fetchEvents(
  server: rpc.Server,
  guardianId: string,
  latestLedger: number,
  deployLedger?: number
): Promise<CallItem[]> {
  const candidates: number[] = [];
  if (deployLedger && deployLedger > 0 && deployLedger <= latestLedger) {
    candidates.push(deployLedger);
  }
  candidates.push(Math.max(1, latestLedger - 1500));
  candidates.push(Math.max(1, latestLedger - 500));

  let lastErr: unknown = null;
  for (const startLedger of candidates) {
    try {
      const all: CallItem[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 3; page++) {
        const res = await server.getEvents(
          cursor
            ? {
                cursor,
                filters: [{ type: "contract", contractIds: [guardianId] }],
                limit: 100,
              }
            : {
                startLedger,
                filters: [{ type: "contract", contractIds: [guardianId] }],
                limit: 100,
              }
        );
        const events = res.events ?? [];
        for (const ev of events) {
          const decoded = decodeEvent(ev);
          if (decoded) all.push(decoded);
        }
        if (events.length < 100 || !res.cursor) break;
        cursor = res.cursor;
      }
      if (all.length > 0) {
        const seen = new Set<string>();
        return all
          .filter((item) => {
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
          })
          .sort((a, b) => b.ledger - a.ledger || b.id.localeCompare(a.id));
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) {
    throw lastErr instanceof Error
      ? lastErr
      : new Error("Failed to query Guardian events from RPC");
  }
  return [];
}

function formatRule(tw: Tripwire): string {
  if (tw.kind === "VaultDrain") {
    return `outflow > ${(tw.threshold_bps / 100).toFixed(0)}% in ${tw.window_ledgers}L | hold ${tw.hold_ledgers}L`;
  }
  if (tw.kind === "OracleDeviation") {
    const sym = tw.asset_symbol ?? "ASSET";
    return `${sym} move > ${(tw.threshold_bps / 100).toFixed(0)}% in ${tw.window_ledgers}L | hold ${tw.hold_ledgers}L`;
  }
  if (tw.kind === "OracleStale") {
    const sym = tw.asset_symbol ?? "ASSET";
    return `${sym} age > ${tw.window_ledgers}L (${tw.window_ledgers * 5}s) | hold ${tw.hold_ledgers}L`;
  }
  return `admin != registered | hold ${tw.hold_ledgers}L`;
}

function setupHeaderChips(config: DashboardConfig): void {
  const gChip = el("guardian-chip");
  const wChip = el("ward-chip");
  gChip.hidden = false;
  wChip.hidden = false;

  wireCopyButton(el<HTMLButtonElement>("guardian-copy"), config.guardianContractId);
  const gLink = el<HTMLAnchorElement>("guardian-link");
  gLink.href = `${config.explorerUrl}/contract/${config.guardianContractId}`;

  wireCopyButton(el<HTMLButtonElement>("ward-copy"), config.wardContractId);
  const wLink = el<HTMLAnchorElement>("ward-link");
  wLink.href = `${config.explorerUrl}/contract/${config.wardContractId}`;
}

function renderStateBar(
  isPaused: boolean,
  inLockdown: boolean,
  holdUntil: number,
  latestLedger: number,
  wardId: string
): void {
  const bar = el("state-bar");
  const dot = el("state-dot");
  const title = el("state-title");
  const sub = el("state-sub");
  const holdBox = el("hold-box");
  const holdCountdown = el("hold-countdown");

  const locked = isPaused || inLockdown;
  const remaining = Math.max(0, holdUntil - latestLedger);

  if (locked && remaining > 0) {
    bar.className = "state-bar lockdown";
    dot.className = "status-dot danger pulse";
    title.textContent = "LOCKDOWN · HOLD ACTIVE";
    sub.textContent = `Ward ${short(wardId)} is paused. All clear unlocks at ledger ${holdUntil}.`;
    holdBox.hidden = false;
    holdCountdown.textContent = `${remaining}L (~${remaining * 5}s)`;
  } else if (locked) {
    bar.className = "state-bar hold";
    dot.className = "status-dot warn pulse";
    title.textContent = "LOCKDOWN · HOLD EXPIRED";
    sub.textContent = `Hold ended at ledger ${holdUntil}. Registered Ward admin may call all_clear.`;
    holdBox.hidden = false;
    holdCountdown.textContent = "READY";
  } else {
    bar.className = "state-bar live";
    dot.className = "status-dot accent pulse";
    title.textContent = "LIVE";
    sub.textContent = `Ward ${short(wardId)} is operational. Guardian is ready to re-check reported trips.`;
    holdBox.hidden = true;
  }
}

async function refresh(config: DashboardConfig): Promise<void> {
  const server = new rpc.Server(config.rpcUrl);
  const pollTime = formatTime(new Date().toISOString());
  const assetCode = config.assetCode ?? "WUSDC";
  const oracleSym = config.oracleAssetSymbol ?? "USTRY";

  let latestLedger = 0;
  try {
    const latest = await server.getLatestLedger();
    latestLedger = latest.sequence;
    el("ledger-badge").textContent = `Ledger ${latestLedger}`;
    el("last-poll").textContent = `poll ${pollTime}`;
  } catch (err) {
    el("state-bar").className = "state-bar error";
    el("state-dot").className = "status-dot warn";
    el("state-title").textContent = "RPC ERROR";
    el("state-sub").textContent = (err as Error).message;
    return;
  }

  let tvl = 0n;
  let outflow = 0n;
  let isPaused = false;
  let currentAdmin = "";
  let registeredAdmin = "";
  let inLockdown = false;
  let holdUntil = 0;
  let tripwires: Tripwire[] = [];
  let wardLoadOk = false;

  // 1. Ward & Guardian state
  try {
    const [rec, twRaw, tvlRaw, outflowRaw, pausedRaw, adminRaw] = await Promise.all([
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
    ]);

    registeredAdmin = String(rec?.registered_admin ?? "");
    inLockdown = Boolean(rec?.in_lockdown);
    holdUntil = Number(rec?.hold_until ?? 0);
    tvl = BigInt(tvlRaw ?? 0);
    outflow = BigInt(outflowRaw ?? 0);
    isPaused = Boolean(pausedRaw);
    currentAdmin = String(adminRaw ?? "");
    tripwires = Array.isArray(twRaw)
      ? twRaw.map((t) => ({
          id: Number(t.id),
          kind: normalizeVariant(t.kind),
          threshold_bps: Number(t.threshold_bps),
          window_ledgers: Number(t.window_ledgers),
          hold_ledgers: Number(t.hold_ledgers),
          enabled: Boolean(t.enabled),
          oracle: t.oracle ? String(t.oracle) : undefined,
          asset_symbol: t.asset_symbol ? String(t.asset_symbol) : undefined,
        }))
      : [];
    wardLoadOk = true;

    renderStateBar(isPaused, inLockdown, holdUntil, latestLedger, config.wardContractId);

    const base = tvl + outflow;
    const outflowPct = base > 0n ? Number((outflow * 10000n) / base) / 100 : 0;
    const tTag = el("treasury-tag");
    tTag.className = outflowPct > 20 ? "tag tag-danger" : "tag tag-accent";
    tTag.textContent = outflowPct > 20 ? "HIGH OUTFLOW" : "SAC LIVE";
    const tokenLink = config.tokenContractId
      ? `<a class="tx-link" href="${config.explorerUrl}/contract/${config.tokenContractId}" target="_blank" rel="noopener noreferrer">${short(config.tokenContractId)} &nearr;</a>`
      : `<span>${escapeHtml(assetCode)}</span>`;
    el("treasury-body").innerHTML = `
      <div class="metric-big">${formatAmount(tvl, 7, 2)} <span style="font-size:14px;color:var(--text-secondary)">${escapeHtml(assetCode)}</span></div>
      <div class="metric-sub">
        <span>10L outflow: ${formatAmount(outflow, 7, 2)} (${outflowPct.toFixed(2)}%)</span>
        ${tokenLink}
      </div>
    `;

    const adminOk = currentAdmin === registeredAdmin;
    const aTag = el("admin-tag");
    aTag.className = adminOk ? "tag tag-accent" : "tag tag-danger";
    aTag.textContent = adminOk ? "OK" : "CHANGED";
    el("summary-body").innerHTML = `
      <div class="metric-big" style="font-size:20px">${tripwires.length} <span style="font-size:13px;color:var(--text-secondary)">active tripwires</span></div>
      <div class="metric-sub">
        <span>admin: ${escapeHtml(short(currentAdmin))}</span>
        <span>${isPaused ? `hold L${holdUntil}` : "unlocked"}</span>
      </div>
    `;
  } catch (err) {
    el("treasury-tag").className = "tag tag-warn";
    el("treasury-tag").textContent = "ERROR";
    el("treasury-body").innerHTML = `<div class="state-msg err" style="padding:4px 0">${escapeHtml((err as Error).message)}</div>`;
    el("admin-tag").className = "tag tag-warn";
    el("admin-tag").textContent = "ERROR";
    el("summary-body").innerHTML = `<div class="state-msg err" style="padding:4px 0">${escapeHtml((err as Error).message)}</div>`;
    el("tripwires-body").innerHTML = `<div class="state-msg err" style="padding:4px 0">${escapeHtml((err as Error).message)}</div>`;
  }

  // 2. Oracle SEP-40 panel
  let oraclePriceAgeSecs: number | null = null;
  let oracleMovePct = 0;
  let oracleDecimals = 14;
  if (!config.oracleContractId) {
    el("oracle-tag").className = "tag tag-muted";
    el("oracle-tag").textContent = "EMPTY";
    el("oracle-body").innerHTML = `<div class="state-msg" style="padding:4px 0">No SEP-40 oracle configured in config.json.</div>`;
  } else {
    try {
      const [decimalsRaw, resolutionRaw, lastRaw, histRaw] = await Promise.all([
        simRead<number>(server, config, config.oracleContractId, "decimals"),
        simRead<number>(server, config, config.oracleContractId, "resolution"),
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
      oracleDecimals = Number(decimalsRaw ?? 14);
      const resolution = Number(resolutionRaw ?? 300);
      if (!lastRaw) {
        el("oracle-tag").className = "tag tag-warn";
        el("oracle-tag").textContent = "EMPTY";
        el("oracle-body").innerHTML = `<div class="state-msg" style="padding:4px 0">No ${escapeHtml(oracleSym)} price recorded yet.</div>`;
      } else {
        const last: PriceRecord = {
          price: BigInt(lastRaw.price as bigint | number | string),
          timestamp: BigInt(lastRaw.timestamp as bigint | number | string),
        };
        oraclePriceAgeSecs = Math.max(
          0,
          Math.floor(Date.now() / 1000) - Number(last.timestamp)
        );
        const records: PriceRecord[] = Array.isArray(histRaw)
          ? histRaw.map((r) => ({
              price: BigInt(r.price as bigint | number | string),
              timestamp: BigInt(r.timestamp as bigint | number | string),
            }))
          : [];
        if (records.length >= 2) {
          const cutoff = last.timestamp > 50n ? last.timestamp - 50n : 0n;
          for (const r of records) {
            if (r.price <= 0n || r.timestamp < cutoff) continue;
            const diff = last.price >= r.price ? last.price - r.price : r.price - last.price;
            const pct = Number((diff * 10000n) / r.price) / 100;
            if (pct > oracleMovePct) oracleMovePct = pct;
          }
        }
        const stale = oraclePriceAgeSecs > 60;
        const oTag = el("oracle-tag");
        oTag.className = stale ? "tag tag-warn" : "tag tag-accent";
        oTag.textContent = stale ? "STALE" : "FRESH";
        el("oracle-body").innerHTML = `
          <div class="metric-big">$${formatAmount(last.price, oracleDecimals, 2)} <span style="font-size:13px;color:var(--text-secondary)">${escapeHtml(oracleSym)}/USD</span></div>
          <div class="metric-sub">
            <span>${formatAge(oraclePriceAgeSecs)} (res ${resolution}s)</span>
            <a class="tx-link" href="${config.explorerUrl}/contract/${config.oracleContractId}" target="_blank" rel="noopener noreferrer">${short(config.oracleContractId)} &nearr;</a>
          </div>
        `;
      }
    } catch (err) {
      el("oracle-tag").className = "tag tag-warn";
      el("oracle-tag").textContent = "ERROR";
      el("oracle-body").innerHTML = `<div class="state-msg err" style="padding:4px 0">${escapeHtml((err as Error).message)}</div>`;
    }
  }

  // 3. Tripwires panel (with live computed last-check text)
  if (wardLoadOk) {
    el("tw-count").textContent = `${tripwires.length} rule${tripwires.length === 1 ? "" : "s"}`;
    if (tripwires.length === 0) {
      el("tripwires-body").innerHTML = `<div class="state-msg" style="padding:4px 0">No tripwires registered for this Ward.</div>`;
    } else {
      const base = tvl + outflow;
      const outflowPct = base > 0n ? Number((outflow * 10000n) / base) / 100 : 0;
      el("tripwires-body").innerHTML = `<div class="tw-stack">${tripwires
        .map((tw) => {
          let statusTag = `<span class="tag tag-accent">OK</span>`;
          let checkText = `checked ${pollTime}`;
          if (tw.kind === "VaultDrain") {
            const hot = outflow > 0n && outflow * 10000n > base * BigInt(tw.threshold_bps);
            statusTag = hot ? `<span class="tag tag-danger">TRIP</span>` : `<span class="tag tag-accent">OK</span>`;
            checkText = `${outflowPct.toFixed(2)}% vs >${(tw.threshold_bps / 100).toFixed(0)}% · ${pollTime}`;
          } else if (tw.kind === "AdminChange") {
            const hot = currentAdmin !== registeredAdmin;
            statusTag = hot ? `<span class="tag tag-danger">TRIP</span>` : `<span class="tag tag-accent">OK</span>`;
            checkText = `${hot ? "mismatch" : "matches"} · ${pollTime}`;
          } else if (tw.kind === "OracleDeviation") {
            const hot = oracleMovePct > tw.threshold_bps / 100;
            statusTag = hot ? `<span class="tag tag-danger">TRIP</span>` : `<span class="tag tag-accent">OK</span>`;
            checkText = `${oracleMovePct.toFixed(2)}% move · ${pollTime}`;
          } else if (tw.kind === "OracleStale") {
            const maxSecs = tw.window_ledgers * 5;
            const hot = oraclePriceAgeSecs === null || oraclePriceAgeSecs > maxSecs;
            statusTag = hot ? `<span class="tag tag-warn">STALE</span>` : `<span class="tag tag-accent">FRESH</span>`;
            checkText = `${oraclePriceAgeSecs === null ? "no price" : `${oraclePriceAgeSecs}s / ${maxSecs}s`} · ${pollTime}`;
          }
          return `
            <div class="tw-item-card">
              <div class="tw-item-top">
                <span class="tw-item-name">#${tw.id} ${escapeHtml(tw.kind)}</span>
                ${statusTag}
              </div>
              <div class="tw-item-rule">${escapeHtml(formatRule(tw))}</div>
              <div class="tw-item-check">
                <span>${escapeHtml(checkText)}</span>
                <span>L${latestLedger}</span>
              </div>
            </div>
          `;
        })
        .join("")}</div>`;
    }
  }

  // 4. Calls tail log (live RPC events)
  try {
    const calls = await fetchEvents(
      server,
      config.guardianContractId,
      latestLedger,
      config.deployLedger
    );
    el("calls-count").textContent = `${calls.length} event${calls.length === 1 ? "" : "s"}`;
    if (calls.length === 0) {
      el("calls-body").innerHTML = `<div class="state-msg">No guardian events in the current RPC retention window (~24h). Run a drill to emit live calls.</div>`;
    } else {
      el("calls-body").innerHTML = calls
        .map(
          (c) => `
          <div class="call-row">
            <span class="call-time">${escapeHtml(c.timestamp)}</span>
            <span class="call-ledger">L${c.ledger}</span>
            <span class="call-badge-cell"><span class="tag ${c.tagClass}">${escapeHtml(c.label)}</span></span>
            <span class="call-detail">${escapeHtml(c.detail)}</span>
            <a class="call-tx" href="${config.explorerUrl}/tx/${c.txHash}" target="_blank" rel="noopener noreferrer">${c.txHash.slice(0, 8)}... &nearr;</a>
          </div>
        `
        )
        .join("");
    }
  } catch (err) {
    el("calls-count").textContent = "error";
    el("calls-body").innerHTML = `<div class="state-msg err">Failed to load calls from RPC: ${escapeHtml((err as Error).message)}</div>`;
  }
}

async function boot(): Promise<void> {
  const res = await fetch("/config.json");
  if (!res.ok) {
    throw new Error("Could not load /config.json. Run scripts/deploy.sh first.");
  }
  const config = (await res.json()) as DashboardConfig;
  if (!config.guardianContractId || !config.wardContractId) {
    el("state-bar").className = "state-bar error";
    el("state-title").textContent = "NOT CONFIGURED";
    el("state-sub").textContent =
      "Run scripts/deploy.sh to populate dashboard/public/config.json.";
    return;
  }

  setupHeaderChips(config);
  el("refresh-btn").addEventListener("click", () => {
    void refresh(config);
  });

  await refresh(config);
  setInterval(() => {
    void refresh(config);
  }, 5000);
}

boot().catch((err) => {
  el("state-bar").className = "state-bar error";
  el("state-dot").className = "status-dot warn";
  el("state-title").textContent = "STARTUP ERROR";
  el("state-sub").textContent = (err as Error).message;
});
