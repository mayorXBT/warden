import type { IncomingMessage, ServerResponse } from "node:http";

const WARDEN_LOGO_DATA_URI =
  "data:image/png;base64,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";

import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const GUARDIAN_ID =
  process.env.GUARDIAN_CONTRACT_ID ||
  "CDGDVDU4LGMBETANA4ASOAST5HNQZCOEEQTXEH6WTVA2MU62USD47AD5";
const RPC_URL =
  process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
const DUMMY_SOURCE =
  "GDW6ZYN36BD5ERSGLXWSOTLP4YQ3S23QP4ETPZEFD3CRNLVNNABAKW2M";

function buildBadgeSvg(label: string, dotColor: string, width: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="32" viewBox="0 0 ${width} 32" role="img" aria-label="${label}">
  <defs>
    <clipPath id="warden-logo-clip">
      <rect x="7" y="6" width="20" height="20" rx="4" />
    </clipPath>
  </defs>
  <rect x="0.5" y="0.5" width="${width - 1}" height="31" rx="7.5" fill="#141716" stroke="#232826" />
  <image href="${WARDEN_LOGO_DATA_URI}" x="7" y="6" width="20" height="20" clip-path="url(#warden-logo-clip)" preserveAspectRatio="xMidYMid slice" />
  <circle cx="38" cy="16" r="3" fill="${dotColor}" />
  <text x="47" y="20" fill="#E8ECE9" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif" font-size="12" font-weight="500">${label}</text>
</svg>`;
}

async function checkWardStatus(
  wardId: string
): Promise<"registered" | "monitor" | "lockdown" | "unregistered"> {
  if (!/^C[A-Z0-9]{55}$/.test(wardId)) return "unregistered";
  try {
    const server = new rpc.Server(RPC_URL);
    const account = new Account(DUMMY_SOURCE, "0");
    const contract = new Contract(GUARDIAN_ID);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        contract.call("get_ward", Address.fromString(wardId).toScVal())
      )
      .setTimeout(10)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
      return "unregistered";
    }
    const info = scValToNative(sim.result.retval) as {
      in_lockdown?: boolean;
      pause_enabled?: boolean;
    };
    if (info?.in_lockdown) return "lockdown";
    if (info?.pause_enabled === false) return "monitor";
    return "registered";
  } catch {
    return "unregistered";
  }
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const url = new URL(req.url ?? "/api/badge", "https://warden.cefo.dev");
  const wardParam = url.searchParams.get("ward")?.trim();

  let svg: string;
  if (!wardParam) {
    svg = buildBadgeSvg("Secured by Warden", "#22C55E", 174);
  } else {
    const status = await checkWardStatus(wardParam);
    if (status === "lockdown") {
      svg = buildBadgeSvg("Warden · Lockdown", "#E5484D", 178);
    } else if (status === "monitor") {
      svg = buildBadgeSvg("Secured by Warden", "#22C55E", 174);
    } else if (status === "registered") {
      svg = buildBadgeSvg("Secured by Warden", "#22C55E", 174);
    } else {
      svg = buildBadgeSvg("Not registered · Warden", "#66706B", 206);
    }
  }

  res.writeHead(200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(svg);
}
