/**
 * Warden multi-Ward Telegram alert worker.
 * Runs every minute via Cloudflare Cron Triggers, scans Soroban RPC for
 * guardian events (lockdown, rejected, all_clr) across ALL registered Wards,
 * and pushes Telegram DMs via @WardenREbot to every user subscribed in WARDEN_KV.
 */

const TITLES = {
  lockdown: "Warden Lockdown Fired",
  rejected: "Warden Rejected Fake Report",
  all_clear: "Warden All Clear",
};

function shortAddr(addr) {
  if (!addr || addr.length <= 12) return addr || "unknown";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`RPC ${method} HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(`RPC ${method} error: ${data.error.message || JSON.stringify(data.error)}`);
  }
  return data.result;
}

function parseGuardianEvent(ev) {
  const topics = ev.topicJson;
  if (!Array.isArray(topics) || topics.length < 3) return null;

  const ns = topics[0]?.symbol;
  const name = topics[1]?.symbol;
  if (ns !== "guard") return null;

  let kind = null;
  if (name === "lockdown") kind = "lockdown";
  else if (name === "rejected") kind = "rejected";
  else if (name === "all_clr") kind = "all_clear";
  else return null;

  const wardId = topics[2]?.address;
  if (!wardId) return null;

  const tripwireId =
    topics[3] && topics[3].u32 !== undefined ? Number(topics[3].u32) : undefined;

  return {
    kind,
    wardId,
    tripwireId,
    ledger: Number(ev.ledger),
    txHash: String(ev.txHash || ""),
  };
}

function buildDetail(parsed) {
  if (parsed.kind === "lockdown") {
    return parsed.tripwireId
      ? `Guardian confirmed tripwire #${parsed.tripwireId} on-chain and paused the Ward.`
      : "Guardian confirmed a tripwire on-chain and paused the Ward.";
  }
  if (parsed.kind === "rejected") {
    return parsed.tripwireId
      ? `Guardian re-checked tripwire #${parsed.tripwireId} on-chain, rejected the fake report, and kept the Ward open.`
      : "Guardian re-checked on-chain, rejected a fake report, and kept the Ward open.";
  }
  return "Admin cleared the lockdown after hold expiry. Ward is armed again.";
}

async function sendTelegram(botToken, chatId, html) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  return res.ok;
}

async function scanAndNotify(env) {
  const rpcUrl = env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
  const guardianId = env.GUARDIAN_CONTRACT_ID;
  const explorer = (env.STELLAR_EXPLORER_URL || "https://stellar.expert/explorer/testnet").replace(/\/+$/, "");
  const dashBase = (env.WARDEN_DASHBOARD_URL || "https://warden.cefo.dev").replace(/\/+$/, "");

  const latestRes = await rpcCall(rpcUrl, "getLatestLedger");
  const latestLedger = Number(latestRes.sequence);

  const stored = await env.WARDEN_KV.get("meta:last_ledger");
  let startLedger = stored ? Number(stored) : Math.max(1, latestLedger - 20);

  // Clamp if stored cursor is ahead of chain or too old for RPC retention
  if (!Number.isFinite(startLedger) || startLedger > latestLedger) {
    startLedger = Math.max(1, latestLedger - 15);
  } else if (latestLedger - startLedger > 1500) {
    startLedger = Math.max(1, latestLedger - 1500);
  }

  let events = [];
  try {
    let cursor;
    for (let page = 0; page < 5; page++) {
      const params = {
        filters: [{ type: "contract", contractIds: [guardianId] }],
        xdrFormat: "json",
        pagination: cursor ? { limit: 100, cursor } : { limit: 100 },
      };
      if (!cursor) params.startLedger = startLedger;
      const evRes = await rpcCall(rpcUrl, "getEvents", params);
      const batch = Array.isArray(evRes.events) ? evRes.events : [];
      events.push(...batch);
      if (batch.length < 100 || !evRes.cursor) break;
      cursor = evRes.cursor;
    }
  } catch {
    // Advance cursor safely if startLedger was pruned
    await env.WARDEN_KV.put("meta:last_ledger", String(latestLedger));
    return { scanned: 0, alerted: 0, latestLedger };
  }

  let alerted = 0;
  let processedAny = false;
  let maxEventLedger = 0;

  for (const rawEv of events) {
    const parsed = parseGuardianEvent(rawEv);
    if (!parsed) continue;
    processedAny = true;
    if (parsed.ledger > maxEventLedger) maxEventLedger = parsed.ledger;

    const seenKey = `seen:${parsed.txHash}:${parsed.kind}`;
    const already = await env.WARDEN_KV.get(seenKey);
    if (already) continue;

    // Mark seen before sending to avoid duplicate sends on concurrent runs
    await env.WARDEN_KV.put(seenKey, "1", { expirationTtl: 86400 });

    const subJson = await env.WARDEN_KV.get(`ward:${parsed.wardId}`);
    if (!subJson) continue;

    let chatIds = [];
    try {
      const list = JSON.parse(subJson);
      if (Array.isArray(list)) chatIds = list.map(String);
    } catch {
      continue;
    }
    if (chatIds.length === 0 || !env.TELEGRAM_BOT_TOKEN) continue;

    const statusUrl = `${dashBase}/app/?ward=${encodeURIComponent(parsed.wardId)}`;
    const txUrl = parsed.txHash ? `${explorer}/tx/${parsed.txHash}` : "";
    const detail = buildDetail(parsed);
    const twPart = parsed.tripwireId ? ` | Tripwire: #${parsed.tripwireId}` : "";

    const html = [
      `<b>${escapeHtml(TITLES[parsed.kind])}</b>`,
      escapeHtml(detail),
      `Ward: <code>${escapeHtml(shortAddr(parsed.wardId))}</code>${twPart} | Ledger: #${parsed.ledger}`,
      txUrl
        ? `<a href="${txUrl}">Stellar Expert tx</a> · <a href="${statusUrl}">Open Warden</a>`
        : `<a href="${statusUrl}">Open Warden</a>`,
    ].join("\n");

    const results = await Promise.all(
      chatIds.map((chatId) => sendTelegram(env.TELEGRAM_BOT_TOKEN, chatId, html))
    );
    alerted += results.filter(Boolean).length;
  }

  // Only persist cursor when events arrived or the window aged > 1200 ledgers (~100 min).
  // Idle 1-minute polls perform 0 KV writes, keeping usage well under the 1,000/day free cap.
  if (processedAny) {
    await env.WARDEN_KV.put("meta:last_ledger", String(maxEventLedger + 1));
  } else if (!stored || latestLedger - startLedger >= 1200) {
    await env.WARDEN_KV.put("meta:last_ledger", String(latestLedger));
  }

  return { scanned: events.length, alerted, latestLedger: maxEventLedger || latestLedger };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(scanAndNotify(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" || url.pathname === "/") {
      return new Response(
        JSON.stringify({
          ok: true,
          worker: "warden-alert-cron",
          guardian: env.GUARDIAN_CONTRACT_ID,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not found", { status: 404 });
  },
};
