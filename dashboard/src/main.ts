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

interface WardState {
  address: string;
  registeredAdmin: string;
  currentAdmin: string;
  inLockdown: boolean;
  isPaused: boolean;
  holdUntil: number;
  tvl: bigint;
  outflow: bigint;
  tripwires: Tripwire[];
}

interface CallItem {
  id: string;
  ledger: number;
  kind: string;
  badgeClass: string;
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

function formatAmount(raw: bigint, decimals = 7, symbol = ""): string {
  const denom = 10n ** BigInt(decimals);
  const whole = raw / denom;
  const frac = ((raw < 0n ? -raw : raw) % denom)
    .toString()
    .padStart(decimals, "0")
    .slice(0, 2);
  return `${whole.toString()}.${frac}${symbol ? ` ${symbol}` : ""}`;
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

  let valueDesc = "";
  try {
    const val = scValToNative(ev.value);
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (obj.hold_until !== undefined) {
        valueDesc = `hold until L${String(obj.hold_until)}`;
      } else if (obj.kind !== undefined) {
        valueDesc = normalizeVariant(obj.kind);
      }
    }
  } catch {
    // ignore undecodable value
  }

  const map: Record<string, { label: string; badgeClass: string; detail: string }> = {
    lockdown: {
      label: "Lockdown",
      badgeClass: "badge-danger",
      detail: `Guardian re-check passed and paused Ward${valueDesc ? ` (${valueDesc})` : ""}`,
    },
    rejected: {
      label: "Rejected",
      badgeClass: "badge-warn",
      detail: "Guardian re-check failed: false report rejected",
    },
    dup_ign: {
      label: "Duplicate ignored",
      badgeClass: "badge-info",
      detail: `Ignored while hold active${valueDesc ? ` (${valueDesc})` : ""}`,
    },
    all_clr: {
      label: "All clear",
      badgeClass: "badge-ok",
      detail: "Admin cleared lockdown after hold expired",
    },
    tw_added: {
      label: "Tripwire added",
      badgeClass: "badge-info",
      detail: `Registered tripwire${valueDesc ? ` (${valueDesc})` : ""}`,
    },
    ward_reg: {
      label: "Ward registered",
      badgeClass: "badge-info",
      detail: "Ward enrolled with Guardian",
    },
  };

  const info = map[name] ?? {
    label: name,
    badgeClass: "badge-info",
    detail: "Guardian event",
  };

  return {
    id: ev.id,
    ledger: ev.ledger,
    kind: name,
    badgeClass: info.badgeClass,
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
  latestLedger: number
): Promise<CallItem[]> {
  const ranges = [5000, 1500, 200];
  let events: rpc.Api.EventResponse[] = [];
  for (const span of ranges) {
    try {
      const res = await server.getEvents({
        startLedger: Math.max(1, latestLedger - span),
        filters: [{ type: "contract", contractIds: [guardianId] }],
        limit: 100,
      });
      events = res.events ?? [];
      break;
    } catch {
      // retry with smaller ledger window if RPC retention is shorter
    }
  }
  const items: CallItem[] = [];
  for (const ev of events) {
    const decoded = decodeEvent(ev);
    if (decoded) items.push(decoded);
  }
  return items.sort((a, b) => b.ledger - a.ledger);
}

function renderBanner(wards: WardState[], latestLedger: number): void {
  const banner = el("status-banner");
  const title = el("status-title");
  const desc = el("status-desc");
  const holdBox = el("hold-box");
  const holdCountdown = el("hold-countdown");

  const locked = wards.filter((w) => w.isPaused || w.inLockdown);
  if (locked.length > 0) {
    const first = locked[0];
    const remaining = Math.max(0, first.holdUntil - latestLedger);
    banner.className = "banner banner-lockdown";
    title.textContent = `LOCKDOWN ACTIVE (${locked.length} Ward${locked.length > 1 ? "s" : ""})`;
    desc.textContent =
      remaining > 0
        ? `Ward ${short(first.address)} is paused. All clear is blocked until ledger ${first.holdUntil}.`
        : `Hold expired at ledger ${first.holdUntil}. Ward admin may now call all_clear.`;
    holdBox.hidden = false;
    holdCountdown.textContent =
      remaining > 0 ? `${remaining} ledgers (~${remaining * 5}s)` : "Ready";
  } else {
    banner.className = "banner banner-ok";
    title.textContent = "All Wards operational";
    desc.textContent = `Monitoring ${wards.length} registered Ward${wards.length === 1 ? "" : "s"} on Stellar Testnet.`;
    holdBox.hidden = true;
  }
}

function formatTripwireRule(tw: Tripwire): string {
  if (tw.kind === "VaultDrain") {
    return `>${(tw.threshold_bps / 100).toFixed(0)}% in ${tw.window_ledgers}L`;
  }
  if (tw.kind === "OracleDeviation") {
    const sym = tw.asset_symbol ?? "ASSET";
    return `${sym} >${(tw.threshold_bps / 100).toFixed(0)}% in ${tw.window_ledgers}L`;
  }
  if (tw.kind === "OracleStale") {
    const sym = tw.asset_symbol ?? "ASSET";
    return `${sym} stale >${tw.window_ledgers}L (${tw.window_ledgers * 5}s)`;
  }
  return "Admin mismatch";
}

function renderWards(
  wards: WardState[],
  config: DashboardConfig,
  latestLedger: number
): void {
  const container = el("wards-container");
  const assetCode = config.assetCode ?? "WUSDC";
  if (wards.length === 0) {
    container.innerHTML = `<div class="empty">No Wards registered yet.</div>`;
    return;
  }

  container.innerHTML = wards
    .map((w) => {
      const locked = w.isPaused || w.inLockdown;
      const remaining = Math.max(0, w.holdUntil - latestLedger);
      const badge = locked
        ? `<span class="badge badge-danger">${remaining > 0 ? `Lockdown · ${remaining}L` : "Lockdown · Ready"}</span>`
        : `<span class="badge badge-ok">Active</span>`;

      const adminMismatch = w.currentAdmin !== w.registeredAdmin;
      const twHtml = w.tripwires
        .map(
          (tw) => `
            <div class="tw-item">
              <span>#${tw.id} ${tw.kind}</span>
              <span class="muted">${formatTripwireRule(tw)} · hold ${tw.hold_ledgers}L</span>
            </div>
          `
        )
        .join("");

      return `
        <article class="ward-card ${locked ? "locked" : ""}">
          <div class="ward-top">
            <a class="ward-addr" href="${config.explorerUrl}/contract/${w.address}" target="_blank" rel="noopener noreferrer">
              ${short(w.address)} ↗
            </a>
            ${badge}
          </div>
          <div class="kv-row">
            <div class="kv">
              <span class="kv-label">TVL (${assetCode})</span>
              <span class="kv-val">${formatAmount(w.tvl, 7)}</span>
            </div>
            <div class="kv">
              <span class="kv-label">Outflow 10L</span>
              <span class="kv-val">${formatAmount(w.outflow, 7)}</span>
            </div>
            <div class="kv">
              <span class="kv-label">Admin</span>
              <span class="kv-val" style="color:${adminMismatch ? "var(--danger)" : "inherit"}">
                ${adminMismatch ? "CHANGED" : "OK"}
              </span>
            </div>
          </div>
          <div class="tw-list">${twHtml || '<div class="muted">No tripwires</div>'}</div>
        </article>
      `;
    })
    .join("");
}

function renderCalls(calls: CallItem[], config: DashboardConfig): void {
  const container = el("calls-container");
  el("calls-count").textContent = `${calls.length} event${calls.length === 1 ? "" : "s"}`;
  if (calls.length === 0) {
    container.innerHTML = `<div class="empty">No Guardian events found in the recent ledger window. Run a drill to generate live calls.</div>`;
    return;
  }

  container.innerHTML = calls
    .map(
      (c) => `
      <div class="call-item">
        <div class="call-top">
          <span class="badge ${c.badgeClass}">${c.label}</span>
          <a class="ext-link" href="${config.explorerUrl}/tx/${c.txHash}" target="_blank" rel="noopener noreferrer">
            ${c.txHash.slice(0, 10)}... ↗
          </a>
        </div>
        <div>${c.detail}</div>
        <div class="call-meta">
          <span>Ledger ${c.ledger}</span>
          ${c.tripwireId ? `<span>Tripwire #${c.tripwireId}</span>` : ""}
          ${c.ward ? `<span>Ward ${short(c.ward)}</span>` : ""}
        </div>
      </div>
    `
    )
    .join("");
}

async function refreshOracle(
  server: rpc.Server,
  config: DashboardConfig
): Promise<void> {
  const strip = el("oracle-strip");
  if (!config.oracleContractId) {
    strip.hidden = true;
    return;
  }
  const sym = config.oracleAssetSymbol ?? "USTRY";
  strip.hidden = false;
  el("oracle-title").textContent = `SEP-40 Oracle: ${sym}/USD`;
  const oLink = el<HTMLAnchorElement>("oracle-link");
  oLink.href = `${config.explorerUrl}/contract/${config.oracleContractId}`;
  oLink.textContent = `${short(config.oracleContractId)} ↗`;

  try {
    const [decimals, last] = await Promise.all([
      simRead<number>(server, config, config.oracleContractId, "decimals"),
      simRead<{ price: bigint; timestamp: bigint } | null>(
        server,
        config,
        config.oracleContractId,
        "lastprice",
        [encodeOtherAsset(sym)]
      ),
    ]);
    if (!last) {
      el("oracle-price").textContent = "No price";
      el("oracle-age").textContent = "n/a";
      return;
    }
    const age = Math.max(0, Math.floor(Date.now() / 1000) - Number(last.timestamp));
    el("oracle-price").textContent = `$${formatAmount(BigInt(last.price), Number(decimals ?? 14))}`;
    el("oracle-age").textContent = `${age}s ago`;
  } catch {
    el("oracle-price").textContent = "error";
    el("oracle-age").textContent = "n/a";
  }
}

async function refresh(config: DashboardConfig): Promise<void> {
  const server = new rpc.Server(config.rpcUrl);
  try {
    const latest = await server.getLatestLedger();
    el("ledger-badge").textContent = `Ledger ${latest.sequence}`;
    const gLink = el<HTMLAnchorElement>("guardian-link");
    gLink.href = `${config.explorerUrl}/contract/${config.guardianContractId}`;
    gLink.textContent = `Guardian ${short(config.guardianContractId)} ↗`;

    await refreshOracle(server, config);

    const wardAddresses =
      (await simRead<string[]>(
        server,
        config,
        config.guardianContractId,
        "list_wards"
      )) ?? [];

    const wards: WardState[] = [];
    for (const addr of wardAddresses) {
      const [rec, twRaw, tvl, outflow, isPaused, currentAdmin] = await Promise.all([
        simRead<Record<string, unknown>>(
          server,
          config,
          config.guardianContractId,
          "get_ward",
          [new Address(addr).toScVal()]
        ),
        simRead<Record<string, unknown>[]>(
          server,
          config,
          config.guardianContractId,
          "list_tripwires",
          [new Address(addr).toScVal()]
        ),
        simRead<bigint | number>(server, config, addr, "tvl"),
        simRead<bigint | number>(server, config, addr, "outflow_in_window", [
          nativeToScVal(10, { type: "u32" }),
        ]),
        simRead<boolean>(server, config, addr, "is_paused"),
        simRead<string>(server, config, addr, "admin"),
      ]);

      const tripwires: Tripwire[] = Array.isArray(twRaw)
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

      wards.push({
        address: addr,
        registeredAdmin: String(rec?.registered_admin ?? ""),
        currentAdmin: String(currentAdmin ?? ""),
        inLockdown: Boolean(rec?.in_lockdown),
        isPaused: Boolean(isPaused),
        holdUntil: Number(rec?.hold_until ?? 0),
        tvl: BigInt(tvl ?? 0),
        outflow: BigInt(outflow ?? 0),
        tripwires,
      });
    }

    const calls = await fetchEvents(server, config.guardianContractId, latest.sequence);
    renderBanner(wards, latest.sequence);
    renderWards(wards, config, latest.sequence);
    renderCalls(calls, config);
  } catch (err) {
    const banner = el("status-banner");
    banner.className = "banner banner-error";
    el("status-title").textContent = "RPC error";
    el("status-desc").textContent = (err as Error).message;
  }
}

async function boot(): Promise<void> {
  const res = await fetch("/config.json");
  if (!res.ok) {
    throw new Error("Could not load /config.json. Run scripts/deploy.sh first.");
  }
  const config = (await res.json()) as DashboardConfig;
  if (!config.guardianContractId || !config.wardContractId) {
    el("status-banner").className = "banner banner-error";
    el("status-title").textContent = "Contracts not configured";
    el("status-desc").textContent =
      "Run scripts/deploy.sh to populate dashboard/public/config.json with testnet contract IDs.";
    return;
  }

  el("refresh-btn").addEventListener("click", () => {
    void refresh(config);
  });

  await refresh(config);
  setInterval(() => {
    void refresh(config);
  }, 5000);
}

boot().catch((err) => {
  el("status-banner").className = "banner banner-error";
  el("status-title").textContent = "Startup error";
  el("status-desc").textContent = (err as Error).message;
});
