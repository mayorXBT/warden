import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = resolve(__dirname, "..");
const SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

interface PublicConfig {
  rpcUrl?: string;
  networkPassphrase?: string;
  explorerUrl?: string;
  guardianContractId?: string;
  wardContractId?: string;
}

function loadPublicConfig(): PublicConfig {
  const candidates = [
    resolve(DASHBOARD_DIR, "public/config.json"),
    resolve(process.cwd(), "public/config.json"),
    resolve(process.cwd(), "dashboard/public/config.json"),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      return JSON.parse(readFileSync(p, "utf8")) as PublicConfig;
    } catch {
      // try next
    }
  }
  return {};
}

interface CfKvEnv {
  accountId: string;
  namespaceId: string;
  apiToken: string;
}

function getCfKvEnv(): CfKvEnv | null {
  const accountId = process.env.CF_ACCOUNT_ID?.trim() ?? "";
  const namespaceId = process.env.CF_KV_NAMESPACE_ID?.trim() ?? "";
  const apiToken = process.env.CF_API_TOKEN?.trim() ?? "";
  if (!accountId || !namespaceId || !apiToken) return null;
  return { accountId, namespaceId, apiToken };
}

function getBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
}

function getDashboardUrl(): string {
  return (process.env.WARDEN_DASHBOARD_URL?.trim() || "https://warden.cefo.dev").replace(
    /\/+$/,
    ""
  );
}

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

function shortAddr(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function kvGetList(kv: CfKvEnv, key: string): Promise<string[]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${kv.accountId}/storage/kv/namespaces/${kv.namespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${kv.apiToken}` },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new Error(`Cloudflare KV read failed (HTTP ${res.status})`);
  }
  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

async function kvPutList(kv: CfKvEnv, key: string, values: string[]): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${kv.accountId}/storage/kv/namespaces/${kv.namespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${kv.apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(Array.from(new Set(values))),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare KV write failed (HTTP ${res.status})`);
  }
}

export async function subscribeChatToWard(
  chatId: string,
  wardId: string
): Promise<{ persisted: boolean }> {
  const kv = getCfKvEnv();
  if (!kv) return { persisted: false };

  const [wardChats, chatWards] = await Promise.all([
    kvGetList(kv, `ward:${wardId}`),
    kvGetList(kv, `chat:${chatId}`),
  ]);

  const nextWardChats = Array.from(new Set([...wardChats, chatId]));
  const nextChatWards = Array.from(new Set([...chatWards, wardId]));

  await Promise.all([
    kvPutList(kv, `ward:${wardId}`, nextWardChats),
    kvPutList(kv, `chat:${chatId}`, nextChatWards),
  ]);
  return { persisted: true };
}

export async function unsubscribeChatFromWard(
  chatId: string,
  wardId?: string
): Promise<string[]> {
  const kv = getCfKvEnv();
  if (!kv) return [];

  const chatWards = await kvGetList(kv, `chat:${chatId}`);
  const targets = wardId ? [wardId] : chatWards;
  const removed: string[] = [];

  for (const w of targets) {
    const wardChats = await kvGetList(kv, `ward:${w}`);
    const filtered = wardChats.filter((c) => c !== chatId);
    if (filtered.length !== wardChats.length) {
      await kvPutList(kv, `ward:${w}`, filtered);
      removed.push(w);
    }
  }

  const remaining = wardId ? chatWards.filter((w) => w !== wardId) : [];
  await kvPutList(kv, `chat:${chatId}`, remaining);
  return removed;
}

export async function getChatWards(chatId: string): Promise<string[]> {
  const kv = getCfKvEnv();
  if (!kv) return [];
  return kvGetList(kv, `chat:${chatId}`);
}

export async function getWardSubscribers(wardId: string): Promise<string[]> {
  const set = new Set<string>();
  const fallback = process.env.TELEGRAM_CHAT_ID?.trim();
  if (fallback) set.add(fallback);

  const kv = getCfKvEnv();
  if (kv) {
    try {
      const list = await kvGetList(kv, `ward:${wardId}`);
      for (const id of list) set.add(id);
    } catch {
      // Keep fallback if KV is temporarily unreachable
    }
  }
  return Array.from(set);
}

export async function sendTelegramMessage(
  chatId: string,
  html: string
): Promise<boolean> {
  const token = getBotToken();
  if (!token) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: html,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface WardAlertInput {
  kind: "lockdown" | "rejected" | "all_clear";
  wardId: string;
  tripwireKind?: string;
  ledger: number;
  detail: string;
  txHash?: string;
}

const ALERT_TITLES: Record<WardAlertInput["kind"], string> = {
  lockdown: "Warden Lockdown Fired",
  rejected: "Warden Rejected Fake Report",
  all_clear: "Warden All Clear",
};

async function kvMarkSeen(kv: CfKvEnv, key: string): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${kv.accountId}/storage/kv/namespaces/${kv.namespaceId}/values/${encodeURIComponent(key)}?expiration_ttl=86400`;
  await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${kv.apiToken}`,
      "Content-Type": "text/plain",
    },
    body: "1",
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

export async function notifyWardSubscribers(alert: WardAlertInput): Promise<number> {
  const token = getBotToken();
  if (!token) return 0;

  const kv = getCfKvEnv();
  if (kv && alert.txHash) {
    await kvMarkSeen(kv, `seen:${alert.txHash}:${alert.kind}`);
  }

  const subscribers = await getWardSubscribers(alert.wardId);
  if (subscribers.length === 0) return 0;

  const cfg = loadPublicConfig();
  const explorer = (
    process.env.STELLAR_EXPLORER_URL ||
    cfg.explorerUrl ||
    "https://stellar.expert/explorer/testnet"
  ).replace(/\/+$/, "");
  const statusUrl = `${getDashboardUrl()}/app/?ward=${encodeURIComponent(alert.wardId)}`;
  const txUrl = alert.txHash ? `${explorer}/tx/${alert.txHash}` : undefined;

  const lines = [
    `<b>${escapeHtml(ALERT_TITLES[alert.kind])}</b>`,
    escapeHtml(alert.detail),
    `Ward: <code>${escapeHtml(shortAddr(alert.wardId))}</code>${alert.tripwireKind ? ` | Tripwire: ${escapeHtml(alert.tripwireKind)}` : ""} | Ledger: #${alert.ledger}`,
    txUrl
      ? `<a href="${txUrl}">Stellar Expert tx</a> · <a href="${statusUrl}">Open Warden</a>`
      : `<a href="${statusUrl}">Open Warden</a>`,
  ];
  const html = lines.join("\n");

  const results = await Promise.all(
    subscribers.map((chatId) => sendTelegramMessage(chatId, html))
  );
  return results.filter(Boolean).length;
}

async function readWardLiveStatus(
  wardId: string
): Promise<{ isPaused: boolean; holdUntil: number; latestLedger: number } | null> {
  const cfg = loadPublicConfig();
  const rpcUrl =
    process.env.STELLAR_RPC_URL || cfg.rpcUrl || "https://soroban-testnet.stellar.org";
  const passphrase =
    process.env.STELLAR_NETWORK_PASSPHRASE ||
    cfg.networkPassphrase ||
    Networks.TESTNET;
  const server = new rpc.Server(rpcUrl);

  async function sim<T>(method: string): Promise<T | null> {
    try {
      const account = await server.getAccount(SIM_SOURCE);
      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: passphrase,
      })
        .addOperation(new Contract(wardId).call(method))
        .setTimeout(30)
        .build();
      const res = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(res) || !res.result) return null;
      return scValToNative(res.result.retval) as T;
    } catch {
      return null;
    }
  }

  try {
    const [latest, paused, hold] = await Promise.all([
      server.getLatestLedger(),
      sim<boolean>("is_paused"),
      sim<number>("hold_until"),
    ]);
    return {
      isPaused: Boolean(paused),
      holdUntil: Number(hold ?? 0),
      latestLedger: latest.sequence,
    };
  } catch {
    return null;
  }
}

export interface TelegramUpdate {
  message?: {
    chat?: { id: number | string };
    text?: string;
  };
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const msg = update.message;
  if (!msg?.chat?.id || !msg.text) return;

  const chatId = String(msg.chat.id);
  const parts = msg.text.trim().split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();
  const arg = parts[1]?.trim() ?? "";

  const cfg = loadPublicConfig();
  const demoWardId =
    process.env.WARD_CONTRACT_ID ||
    cfg.wardContractId ||
    "CCUQE4AQAWOJCIEDKO2UM45E74OPCV22RBCK27QD444JTIGH6AO3ALMH";
  const dashBase = getDashboardUrl();

  if (cmd === "/start" || cmd === "/watch") {
    const targetWard = arg || (cmd === "/start" ? demoWardId : "");
    if (!targetWard || !isValidContractId(targetWard)) {
      await sendTelegramMessage(
        chatId,
        [
          "<b>Warden Alerts</b>",
          "Send a valid 56-character Soroban Ward contract ID:",
          `<code>/watch ${escapeHtml(demoWardId)}</code>`,
        ].join("\n")
      );
      return;
    }

    const { persisted } = await subscribeChatToWard(chatId, targetWard);
    const statusUrl = `${dashBase}/app/?ward=${encodeURIComponent(targetWard)}`;
    const label =
      targetWard === demoWardId
        ? `WUSDC Demo Ward (<code>${escapeHtml(shortAddr(targetWard))}</code>)`
        : `Ward <code>${escapeHtml(shortAddr(targetWard))}</code>`;

    if (!persisted) {
      await sendTelegramMessage(
        chatId,
        [
          `<b>Warden Alerts</b>`,
          `Subscription storage (Cloudflare KV) is not configured on this deployment yet.`,
          `<a href="${statusUrl}">Open Warden status page</a>`,
        ].join("\n")
      );
      return;
    }

    await sendTelegramMessage(
      chatId,
      [
        `<b>Subscribed to ${label}</b>`,
        "You will receive alerts here when a lockdown fires, a fake report is rejected, or the admin clears lockdown.",
        "",
        `<a href="${statusUrl}">Open live status page</a>`,
        "Commands: /status · /watch &lt;WARD_ID&gt; · /unwatch",
      ].join("\n")
    );
    return;
  }

  if (cmd === "/unwatch") {
    if (arg && !isValidContractId(arg)) {
      await sendTelegramMessage(
        chatId,
        "Pass a valid Ward contract ID (C...) or run <code>/unwatch</code> with no arguments to unsubscribe from all Wards."
      );
      return;
    }
    const removed = await unsubscribeChatFromWard(chatId, arg || undefined);
    if (removed.length === 0) {
      await sendTelegramMessage(chatId, "No active Ward subscriptions to remove.");
      return;
    }
    await sendTelegramMessage(
      chatId,
      `Unsubscribed from ${removed.map((w) => `<code>${escapeHtml(shortAddr(w))}</code>`).join(", ")}.`
    );
    return;
  }

  if (cmd === "/status") {
    const wards = await getChatWards(chatId);
    const list = wards.length > 0 ? wards : [demoWardId];
    const lines = ["<b>Warden Live Status</b>"];

    for (const w of list) {
      const st = await readWardLiveStatus(w);
      const url = `${dashBase}/app/?ward=${encodeURIComponent(w)}`;
      if (!st) {
        lines.push(`• <code>${escapeHtml(shortAddr(w))}</code>: RPC unavailable (<a href="${url}">view</a>)`);
      } else if (st.isPaused) {
        const rem = Math.max(0, st.holdUntil - st.latestLedger);
        lines.push(
          `• <code>${escapeHtml(shortAddr(w))}</code>: <b>LOCKDOWN</b> (${rem > 0 ? `${rem}L hold left` : "hold ended, awaiting all clear"}) · <a href="${url}">view</a>`
        );
      } else {
        lines.push(
          `• <code>${escapeHtml(shortAddr(w))}</code>: <b>ARMED</b> (ledger #${st.latestLedger}) · <a href="${url}">view</a>`
        );
      }
    }

    await sendTelegramMessage(chatId, lines.join("\n"));
    return;
  }

  await sendTelegramMessage(
    chatId,
    [
      "<b>Warden Bot Commands</b>",
      "• /start: subscribe to the Demo Ward",
      "• /watch &lt;WARD_ID&gt;: subscribe to any Ward contract ID",
      "• /status: check live on-chain status of your Wards",
      "• /unwatch [WARD_ID]: unsubscribe",
    ].join("\n")
  );
}
