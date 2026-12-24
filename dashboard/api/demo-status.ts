import type { IncomingMessage, ServerResponse } from "node:http";
import { getRunnerStatus } from "../server/demo-runner.js";

export default function handler(
  _req: IncomingMessage,
  res: ServerResponse
): void {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(getRunnerStatus()));
}
