export interface AlertConfig {
  discordWebhookUrl?: string;
  slackWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  webhookUrl?: string;
  dashboardUrl: string;
}

export type AlertEventKind = "lockdown" | "rejected" | "all_clear" | "test";

export interface AlertPayload {
  kind: AlertEventKind;
  guardian: string;
  ward?: string;
  tripwireId?: number;
  tripwireKind?: string;
  ledger: number;
  detail: string;
  txHash?: string;
  explorerUrl?: string;
  ts: string;
}

const TITLE_BY_KIND: Record<AlertEventKind, string> = {
  lockdown: "Warden Lockdown Fired",
  rejected: "Warden Rejected Fake Report",
  all_clear: "Warden All Clear",
  test: "Warden Alert Test",
};

const DISCORD_COLOR_BY_KIND: Record<AlertEventKind, number> = {
  lockdown: 0xe5484d,
  rejected: 0xf5b82e,
  all_clear: 0x22c55e,
  test: 0x22c55e,
};

function shortAddr(addr?: string): string {
  if (!addr) return "unknown";
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function buildStatusLink(config: AlertConfig, ward?: string): string {
  const base = config.dashboardUrl.replace(/\/+$/, "");
  return ward ? `${base}/app/?ward=${encodeURIComponent(ward)}` : `${base}/app/`;
}

export function activeAlertChannels(config: AlertConfig): string[] {
  const channels: string[] = [];
  if (config.discordWebhookUrl) channels.push("discord");
  if (config.slackWebhookUrl) channels.push("slack");
  if (config.telegramBotToken && config.telegramChatId) channels.push("telegram");
  if (config.webhookUrl) channels.push("webhook");
  return channels;
}

async function postJson(url: string, body: unknown, label: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.error(`[alerts] ${label} HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[alerts] ${label} failed: ${(err as Error).message}`);
    return false;
  }
}

export async function dispatchAlerts(
  config: AlertConfig,
  payload: AlertPayload
): Promise<{ sent: string[]; failed: string[] }> {
  const channels = activeAlertChannels(config);
  if (channels.length === 0) {
    return { sent: [], failed: [] };
  }

  const title = TITLE_BY_KIND[payload.kind];
  const txUrl =
    payload.txHash && payload.explorerUrl
      ? `${payload.explorerUrl}/tx/${payload.txHash}`
      : undefined;
  const statusUrl = buildStatusLink(config, payload.ward);
  const twLabel = payload.tripwireKind
    ? payload.tripwireId
      ? `${payload.tripwireKind} (#${payload.tripwireId})`
      : payload.tripwireKind
    : payload.tripwireId
      ? `Tripwire #${payload.tripwireId}`
      : "None";

  const sent: string[] = [];
  const failed: string[] = [];
  const jobs: Array<Promise<void>> = [];

  if (config.discordWebhookUrl) {
    const url = config.discordWebhookUrl;
    const fields = [
      { name: "Ward", value: `\`${shortAddr(payload.ward)}\``, inline: true },
      { name: "Tripwire", value: twLabel, inline: true },
      { name: "Ledger", value: `#${payload.ledger}`, inline: true },
    ];
    if (txUrl) {
      fields.push({ name: "Transaction", value: `[View on Stellar Expert](${txUrl})`, inline: false });
    }
    fields.push({ name: "Status page", value: `[Open Warden](${statusUrl})`, inline: false });

    jobs.push(
      postJson(
        url,
        {
          embeds: [
            {
              title,
              description: payload.detail,
              color: DISCORD_COLOR_BY_KIND[payload.kind],
              fields,
              timestamp: payload.ts,
            },
          ],
        },
        "discord"
      ).then((ok) => {
        (ok ? sent : failed).push("discord");
      })
    );
  }

  if (config.slackWebhookUrl) {
    const url = config.slackWebhookUrl;
    const lines = [
      `*${title}*`,
      payload.detail,
      `Ward: \`${shortAddr(payload.ward)}\` | Tripwire: ${twLabel} | Ledger: #${payload.ledger}`,
      txUrl
        ? `<${txUrl}|View tx on Stellar Expert> | <${statusUrl}|Open Warden>`
        : `<${statusUrl}|Open Warden>`,
    ];
    jobs.push(
      postJson(url, { text: lines.join("\n") }, "slack").then((ok) => {
        (ok ? sent : failed).push("slack");
      })
    );
  }

  if (config.telegramBotToken && config.telegramChatId) {
    const tgUrl = `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`;
    const lines = [
      `<b>${escapeHtml(title)}</b>`,
      escapeHtml(payload.detail),
      `Ward: <code>${escapeHtml(shortAddr(payload.ward))}</code> | Tripwire: ${escapeHtml(twLabel)} | Ledger: #${payload.ledger}`,
      txUrl
        ? `<a href="${txUrl}">Stellar Expert tx</a> · <a href="${statusUrl}">Status page</a>`
        : `<a href="${statusUrl}">Status page</a>`,
    ];
    jobs.push(
      postJson(
        tgUrl,
        {
          chat_id: config.telegramChatId,
          text: lines.join("\n"),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        },
        "telegram"
      ).then((ok) => {
        (ok ? sent : failed).push("telegram");
      })
    );
  }

  if (config.webhookUrl) {
    const url = config.webhookUrl;
    jobs.push(
      postJson(
        url,
        {
          event: payload.kind,
          title,
          guardian: payload.guardian,
          ward: payload.ward ?? null,
          tripwireId: payload.tripwireId ?? null,
          tripwireKind: payload.tripwireKind ?? null,
          ledger: payload.ledger,
          detail: payload.detail,
          txHash: payload.txHash ?? null,
          txUrl: txUrl ?? null,
          statusUrl,
          timestamp: payload.ts,
        },
        "webhook"
      ).then((ok) => {
        (ok ? sent : failed).push("webhook");
      })
    );
  }

  await Promise.all(jobs);
  return { sent, failed };
}
