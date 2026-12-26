import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "../..");

function loadDotEnv(filePath: string): void {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

import { AlertConfig } from "./alerts.js";

export interface WatcherConfig {
  rpcUrl: string;
  networkPassphrase: string;
  explorerUrl: string;
  guardianContractId: string;
  watcherSecret: string;
  oracleContractId?: string;
  oracleAssetSymbol: string;
  adminSecret?: string;
  keepAlive: boolean;
  keepAliveMs: number;
  keepAlivePauseFile: string;
  pollMs: number;
  callsFile: string;
  stateFile: string;
  once: boolean;
  testAlert: boolean;
  alerts: AlertConfig;
}

export function loadConfig(): WatcherConfig {
  loadDotEnv(resolve(REPO_ROOT, ".env"));

  const testAlert = process.argv.includes("--test-alert");
  const guardianContractId = process.env.GUARDIAN_CONTRACT_ID ?? "";
  const watcherSecret = process.env.WATCHER_SECRET ?? "";

  if (!testAlert && !guardianContractId) {
    throw new Error("Missing GUARDIAN_CONTRACT_ID in .env or environment.");
  }
  if (!testAlert && !watcherSecret) {
    throw new Error("Missing WATCHER_SECRET in .env or environment.");
  }

  const once =
    process.argv.includes("--once") ||
    process.env.WATCHER_ONCE === "true";

  const keepAlive =
    process.argv.includes("--keep-alive") ||
    process.env.WATCHER_KEEPALIVE === "true";

  return {
    rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase:
      process.env.STELLAR_NETWORK_PASSPHRASE ??
      "Test SDF Network ; September 2015",
    explorerUrl:
      process.env.STELLAR_EXPLORER_URL ??
      "https://stellar.expert/explorer/testnet",
    guardianContractId,
    watcherSecret,
    oracleContractId: process.env.ORACLE_CONTRACT_ID || undefined,
    oracleAssetSymbol: process.env.ORACLE_ASSET_SYMBOL ?? "USTRY",
    adminSecret: process.env.ADMIN_SECRET || undefined,
    keepAlive,
    keepAliveMs: Number(process.env.WATCHER_KEEPALIVE_MS ?? "30000"),
    keepAlivePauseFile: resolve(
      __dirname,
      "..",
      process.env.WATCHER_KEEPALIVE_PAUSE_FILE ?? ".keepalive.pause"
    ),
    pollMs: Number(process.env.WATCHER_POLL_MS ?? "3000"),
    callsFile: resolve(__dirname, "..", process.env.WATCHER_CALLS_FILE ?? "calls.jsonl"),
    stateFile: resolve(__dirname, "..", process.env.WATCHER_STATE_FILE ?? "state.json"),
    once,
    testAlert,
    alerts: {
      discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || undefined,
      slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || undefined,
      telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || undefined,
      telegramChatId: process.env.TELEGRAM_CHAT_ID || undefined,
      webhookUrl: process.env.ALERT_WEBHOOK_URL || undefined,
      dashboardUrl: process.env.WARDEN_DASHBOARD_URL ?? "https://warden.cefo.dev",
    },
  };
}
