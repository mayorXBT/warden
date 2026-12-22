#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function loadStellarSdk() {
  for (const pkg of ["watcher/package.json", "dashboard/package.json"]) {
    const pkgPath = resolve(REPO_ROOT, pkg);
    if (existsSync(pkgPath)) {
      try {
        const req = createRequire(pkgPath);
        return req("@stellar/stellar-sdk");
      } catch {
        // try next package
      }
    }
  }
  throw new Error(
    "Could not load @stellar/stellar-sdk. Run ./scripts/setup.sh first."
  );
}

function serializeBigInts(val) {
  if (typeof val === "bigint") return val.toString();
  if (Array.isArray(val)) return val.map(serializeBigInts);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = serializeBigInts(v);
    }
    return out;
  }
  return val;
}

function parseEvent(ev, scValToNative) {
  const topics = (ev.topic ?? []).map((t) => {
    try {
      return serializeBigInts(scValToNative(t));
    } catch {
      return "";
    }
  });
  if (topics.length < 2) return null;
  const ns = String(topics[0]);
  const name = String(topics[1]);
  if (ns !== "guard" && ns !== "ward" && ns !== "oracle") return null;

  let value = null;
  try {
    const decoded = scValToNative(ev.value);
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      value = serializeBigInts(decoded);
    }
  } catch {
    value = null;
  }

  return {
    id: ev.id,
    ledger: ev.ledger,
    closedAt: ev.ledgerClosedAt ?? null,
    txHash: ev.txHash,
    ns,
    name,
    topics,
    value,
  };
}

async function main() {
  const { rpc, scValToNative } = loadStellarSdk();
  const configPath = resolve(REPO_ROOT, "dashboard/public/config.json");
  if (!existsSync(configPath)) {
    throw new Error("Missing dashboard/public/config.json. Run ./scripts/deploy.sh first.");
  }

  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const contractIds = [
    config.guardianContractId,
    config.wardContractId,
    ...(config.oracleContractId ? [config.oracleContractId] : []),
  ].filter(Boolean);

  if (contractIds.length === 0) {
    throw new Error("No contract IDs found in dashboard/public/config.json.");
  }

  const server = new rpc.Server(config.rpcUrl ?? "https://soroban-testnet.stellar.org");
  const latest = await server.getLatestLedger();
  const startLedger =
    config.deployLedger && config.deployLedger > 0
      ? Number(config.deployLedger)
      : Math.max(1, latest.sequence - 2000);

  const collected = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await server.getEvents(
      cursor
        ? { cursor, filters: [{ type: "contract", contractIds }], limit: 100 }
        : { startLedger, filters: [{ type: "contract", contractIds }], limit: 100 }
    );
    const batch = res.events ?? [];
    for (const ev of batch) {
      const parsed = parseEvent(ev, scValToNative);
      if (parsed) collected.push(parsed);
    }
    if (batch.length < 100 || !res.cursor) break;
    cursor = res.cursor;
  }

  const seen = new Set();
  const events = collected
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));

  const snapshot = {
    capturedAt: new Date().toISOString(),
    network: config.network ?? "testnet",
    deployLedger: startLedger,
    latestLedger: latest.sequence,
    contracts: {
      guardian: config.guardianContractId,
      ward: config.wardContractId,
      oracle: config.oracleContractId ?? null,
    },
    events,
  };

  const outPath = resolve(REPO_ROOT, "dashboard/public/events-snapshot.json");
  writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  console.log(
    `[snapshot] Wrote ${events.length} events (from ledger ${startLedger} to ${latest.sequence}) to dashboard/public/events-snapshot.json`
  );
}

main().catch((err) => {
  console.error("[snapshot] Error:", err.message);
  process.exit(1);
});
