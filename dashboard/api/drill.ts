import type { IncomingMessage, ServerResponse } from "node:http";
import { runOracleSpikeDrill, type StepEvent } from "../server/demo-runner.js";

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }
  const isSse = req.method === "GET";
  res.writeHead(200, {
    "Content-Type": isSse ? "text/event-stream" : "application/x-ndjson",
    "Cache-Control": "no-store, no-transform",
  });
  const emit = (ev: StepEvent) => {
    if (!res.writableEnded) {
      res.write(
        isSse ? `data: ${JSON.stringify(ev)}\n\n` : `${JSON.stringify(ev)}\n`
      );
    }
  };
  await runOracleSpikeDrill(emit);
  if (!res.writableEnded) res.end();
}
