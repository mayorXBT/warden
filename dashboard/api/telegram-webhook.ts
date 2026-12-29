import type { IncomingMessage, ServerResponse } from "node:http";
import {
  handleTelegramUpdate,
  type TelegramUpdate,
} from "../server/telegram.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += String(chunk);
      if (data.length > 100_000) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse
): Promise<void> {
  if (req.method !== "POST") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, bot: "WardenREbot" }));
    return;
  }

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const isProd =
    process.env.VERCEL_ENV === "production" ||
    process.env.NODE_ENV === "production";
  if (isProd && !expectedSecret) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Webhook secret not configured" }));
    return;
  }
  if (expectedSecret) {
    const got = String(req.headers["x-telegram-bot-api-secret-token"] ?? "");
    if (got !== expectedSecret) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }
  }

  try {
    let update: TelegramUpdate;
    if (req.body && typeof req.body === "object") {
      update = req.body as TelegramUpdate;
    } else {
      const raw = await readBody(req);
      update = raw ? (JSON.parse(raw) as TelegramUpdate) : {};
    }
    await handleTelegramUpdate(update);
  } catch {
    // Always return 200 to Telegram so bad updates do not retry forever
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}
