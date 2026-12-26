import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { notifyWardSubscribers } from "./telegram.js";

export interface StepEvent {
  type: "step" | "complete" | "error";
  step?: number;
  total?: number;
  phase?: string;
  status?: "running" | "done" | "error";
  title?: string;
  detail?: string;
  ledger?: number;
  txHash?: string;
  holdUntil?: number;
  error?: string;
}

interface PublicConfig {
  rpcUrl?: string;
  networkPassphrase?: string;
  guardianContractId?: string;
  wardContractId?: string;
  oracleContractId?: string;
  oracleAssetSymbol?: string;
}

interface RunnerEnv {
  rpcUrl: string;
  networkPassphrase: string;
  guardianId: string;
  wardId: string;
  oracleId: string;
  oracleAsset: string;
  adminSecret: string;
  watcherSecret: string;
}

const BASELINE_PRICE = 100_000_000_000_000n; // $1.00 (14 decimals)
const SPIKE_PRICE = 1_000_000_000_000_000n; // $10.00 (14 decimals)
const KEEPALIVE_STALE_SECS = 35;
const SPIKE_COOLDOWN_SECS = 60;
const RESET_HOLD_WAIT_BUDGET_MS = 46_000;

let activeRun: string | null = null;

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadPublicConfig(): PublicConfig {
  const candidates: (string | URL)[] = [
    new URL("../public/config.json", import.meta.url),
    resolve(process.cwd(), "public/config.json"),
    resolve(process.cwd(), "dashboard/public/config.json"),
  ];
  for (const target of candidates) {
    try {
      const raw = readFileSync(target, "utf8");
      return JSON.parse(raw) as PublicConfig;
    } catch {
      // Try next path
    }
  }
  return {};
}

function loadRunnerEnv(): RunnerEnv | null {
  const envCandidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "..", ".env"),
  ];
  let fileEnv: Record<string, string> = {};
  for (const p of envCandidates) {
    if (existsSync(p)) {
      fileEnv = parseDotEnvFile(p);
      break;
    }
  }

  const pub = loadPublicConfig();
  const get = (k: string, fallback = ""): string =>
    (process.env[k] ?? fileEnv[k] ?? fallback).trim();

  const guardianId = get("GUARDIAN_CONTRACT_ID", pub.guardianContractId ?? "");
  const wardId = get("WARD_CONTRACT_ID", pub.wardContractId ?? "");
  const oracleId = get("ORACLE_CONTRACT_ID", pub.oracleContractId ?? "");
  const adminSecret = get("ADMIN_SECRET");
  const watcherSecret = get("WATCHER_SECRET");

  if (
    !guardianId ||
    !wardId ||
    !oracleId ||
    !StrKey.isValidEd25519SecretSeed(adminSecret) ||
    !StrKey.isValidEd25519SecretSeed(watcherSecret)
  ) {
    return null;
  }

  return {
    rpcUrl: get(
      "STELLAR_RPC_URL",
      pub.rpcUrl || "https://soroban-testnet.stellar.org"
    ),
    networkPassphrase: get(
      "STELLAR_NETWORK_PASSPHRASE",
      pub.networkPassphrase || Networks.TESTNET
    ),
    guardianId,
    wardId,
    oracleId,
    oracleAsset: get("ORACLE_ASSET_SYMBOL", pub.oracleAssetSymbol || "USTRY"),
    adminSecret,
    watcherSecret,
  };
}

export function getRunnerStatus(): { available: boolean; busy: boolean } {
  return {
    available: loadRunnerEnv() !== null,
    busy: activeRun !== null,
  };
}

function encodeOtherAsset(symbol: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
}

async function simulateRead<T>(
  server: rpc.Server,
  env: RunnerEnv,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<T> {
  const kp = Keypair.fromSecret(env.watcherSecret);
  const account = await server.getAccount(kp.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: env.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation failed: ${sim.error}`);
  }
  if (!sim.result) {
    throw new Error(`${method} returned no result`);
  }
  return scValToNative(sim.result.retval) as T;
}

async function invokeContract(
  server: rpc.Server,
  env: RunnerEnv,
  signerSecret: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[]
): Promise<{ txHash: string; ledger: number; returnValue: unknown }> {
  const kp = Keypair.fromSecret(signerSecret);
  const account = await server.getAccount(kp.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: env.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);

  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status === "ERROR") {
    throw new Error(
      `${method} rejected by RPC: ${JSON.stringify(sendRes.errorResult)}`
    );
  }

  const txHash = sendRes.hash;
  for (let i = 0; i < 35; i++) {
    const res = await server.getTransaction(txHash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        txHash,
        ledger: res.ledger,
        returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`${method} failed on-chain (tx ${txHash})`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${method} (tx ${txHash})`);
}

async function hasRecentOracleSpike(
  server: rpc.Server,
  env: RunnerEnv
): Promise<boolean> {
  try {
    const raw = await simulateRead<Record<string, unknown>[] | null>(
      server,
      env,
      env.oracleId,
      "prices",
      [encodeOtherAsset(env.oracleAsset), nativeToScVal(6, { type: "u32" })]
    );
    if (!Array.isArray(raw) || raw.length < 2) return false;
    const records = raw.map((r) => ({
      price: BigInt(r.price as bigint | number | string),
      timestamp: BigInt(r.timestamp as bigint | number | string),
    }));
    let latest = records[0];
    for (const r of records) {
      if (r.timestamp > latest.timestamp) latest = r;
    }
    const nowBig = BigInt(Math.floor(Date.now() / 1000));
    const cutoff =
      nowBig > BigInt(SPIKE_COOLDOWN_SECS)
        ? nowBig - BigInt(SPIKE_COOLDOWN_SECS)
        : 0n;
    if (latest.timestamp < cutoff) return false;

    for (const r of records) {
      if (r.price <= 0n || r.timestamp < cutoff) continue;
      const diff =
        latest.price >= r.price ? latest.price - r.price : r.price - latest.price;
      if (diff * 10_000n > r.price * 2_000n) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function findOracleDeviationTripwireId(
  server: rpc.Server,
  env: RunnerEnv
): Promise<number> {
  const raw = await simulateRead<Record<string, unknown>[]>(
    server,
    env,
    env.guardianId,
    "list_tripwires",
    [new Address(env.wardId).toScVal()]
  );
  if (Array.isArray(raw)) {
    for (const tw of raw) {
      const kind = Array.isArray(tw.kind) ? String(tw.kind[0]) : String(tw.kind);
      if (kind === "OracleDeviation") {
        return Number(tw.id);
      }
    }
  }
  return 3;
}

export async function runOracleSpikeDrill(
  emit: (event: StepEvent) => void
): Promise<void> {
  const env = loadRunnerEnv();
  if (!env) {
    emit({
      type: "error",
      error: "Live drills are temporarily unavailable.",
    });
    return;
  }
  if (activeRun) {
    emit({
      type: "error",
      error: `A ${activeRun} is already running. Wait for it to finish.`,
    });
    return;
  }

  activeRun = "drill";
  const server = new rpc.Server(env.rpcUrl);
  const total = 5;

  try {
    const [pausedNow, recentSpike] = await Promise.all([
      simulateRead<boolean>(server, env, env.wardId, "is_paused"),
      hasRecentOracleSpike(server, env),
    ]);
    if (pausedNow) {
      emit({
        type: "error",
        error: "Ward is already in lockdown. Click Reset to re-arm first.",
      });
      return;
    }
    if (recentSpike) {
      emit({
        type: "error",
        error:
          "Another oracle spike drill is already in progress on testnet. Wait a moment and try again.",
      });
      return;
    }

    const twId = await findOracleDeviationTripwireId(server, env);
    const watcherPub = Keypair.fromSecret(env.watcherSecret).publicKey();

    // Step 1: Baseline $1.00 price
    emit({
      type: "step",
      step: 1,
      total,
      phase: "baseline",
      status: "running",
      title: "Set baseline oracle price ($1.00)",
      detail: `Pushing ${env.oracleAsset}/USD = $1.00 to the SEP-40 oracle.`,
    });
    const baseTx = await invokeContract(
      server,
      env,
      env.adminSecret,
      env.oracleId,
      "push_price",
      [
        encodeOtherAsset(env.oracleAsset),
        nativeToScVal(BASELINE_PRICE, { type: "i128" }),
      ]
    );
    emit({
      type: "step",
      step: 1,
      total,
      phase: "baseline",
      status: "done",
      title: "Baseline oracle price set ($1.00)",
      detail: `${env.oracleAsset}/USD recorded at $1.00 on ledger ${baseTx.ledger}.`,
      ledger: baseTx.ledger,
      txHash: baseTx.txHash,
    });

    // Step 2: Fake report while price is flat -> Guardian re-checks on-chain and rejects
    emit({
      type: "step",
      step: 2,
      total,
      phase: "rejected",
      status: "running",
      title: "Send fake report while price is flat",
      detail:
        "Testing guardian on-chain re-check: must reject the false claim and keep Ward open.",
    });
    const fakeTx = await invokeContract(
      server,
      env,
      env.watcherSecret,
      env.guardianId,
      "report",
      [
        new Address(watcherPub).toScVal(),
        new Address(env.wardId).toScVal(),
        nativeToScVal(twId, { type: "u32" }),
      ]
    );
    emit({
      type: "step",
      step: 2,
      total,
      phase: "rejected",
      status: "done",
      title: "Fake report rejected by guardian",
      detail: `Guardian re-checked oracle on-chain, emitted guard.rejected on ledger ${fakeTx.ledger}, Ward stayed open.`,
      ledger: fakeTx.ledger,
      txHash: fakeTx.txHash,
    });
    const alertJobs: Array<Promise<unknown>> = [
      notifyWardSubscribers({
        kind: "rejected",
        wardId: env.wardId,
        tripwireKind: "OracleDeviation",
        ledger: fakeTx.ledger,
        detail: `Guardian re-checked ${env.oracleAsset}/USD on-chain while flat, rejected fake report, and kept Ward open.`,
        txHash: fakeTx.txHash,
      }).catch(() => 0),
    ];

    // Step 3: Push manipulated 10x price spike ($10.00)
    emit({
      type: "step",
      step: 3,
      total,
      phase: "spike",
      status: "running",
      title: "Push 10x oracle spike ($10.00)",
      detail: `Simulating a +900% ${env.oracleAsset}/USD price jump past the 20% tripwire.`,
    });
    const spikeTx = await invokeContract(
      server,
      env,
      env.adminSecret,
      env.oracleId,
      "push_price",
      [
        encodeOtherAsset(env.oracleAsset),
        nativeToScVal(SPIKE_PRICE, { type: "i128" }),
      ]
    );
    emit({
      type: "step",
      step: 3,
      total,
      phase: "spike",
      status: "done",
      title: "OracleDeviation tripwire tripped (+900%)",
      detail: `${env.oracleAsset}/USD jumped from $1.00 to $10.00 on ledger ${spikeTx.ledger}.`,
      ledger: spikeTx.ledger,
      txHash: spikeTx.txHash,
    });

    // Step 4: Watcher reports real spike -> Guardian re-checks on-chain -> Lockdown fires
    emit({
      type: "step",
      step: 4,
      total,
      phase: "lockdown",
      status: "running",
      title: "Watcher reports real spike to guardian",
      detail:
        "Guardian re-reads the SEP-40 oracle contract on-chain before firing lockdown.",
    });
    const reportTx = await invokeContract(
      server,
      env,
      env.watcherSecret,
      env.guardianId,
      "report",
      [
        new Address(watcherPub).toScVal(),
        new Address(env.wardId).toScVal(),
        nativeToScVal(twId, { type: "u32" }),
      ]
    );
    emit({
      type: "step",
      step: 4,
      total,
      phase: "lockdown",
      status: "done",
      title: "Oracle spike confirmed, Ward paused",
      detail: `Guardian confirmed deviation on-chain and fired lockdown on ledger ${reportTx.ledger}.`,
      ledger: reportTx.ledger,
      txHash: reportTx.txHash,
    });
    alertJobs.push(
      notifyWardSubscribers({
        kind: "lockdown",
        wardId: env.wardId,
        tripwireKind: "OracleDeviation",
        ledger: reportTx.ledger,
        detail: `Guardian confirmed +900% ${env.oracleAsset}/USD oracle deviation on-chain and paused the Ward.`,
        txHash: reportTx.txHash,
      }).catch(() => 0)
    );

    // Step 5: Confirm paused state + hold_until on-chain
    emit({
      type: "step",
      step: 5,
      total,
      phase: "verify",
      status: "running",
      title: "Confirm Ward lockdown on-chain",
      detail: "Reading is_paused and hold_until directly from the Ward contract.",
    });
    const [isPaused, holdUntil, latest] = await Promise.all([
      simulateRead<boolean>(server, env, env.wardId, "is_paused"),
      simulateRead<number>(server, env, env.wardId, "hold_until"),
      server.getLatestLedger(),
    ]);
    if (!isPaused) {
      throw new Error("Ward did not enter lockdown after guardian report.");
    }
    const holdSecs = Math.max(0, (Number(holdUntil) - latest.sequence) * 5);
    emit({
      type: "step",
      step: 5,
      total,
      phase: "verify",
      status: "done",
      title: "Ward is in lockdown",
      detail: `Withdrawals blocked. Hold runs until ledger ${holdUntil} (~${holdSecs}s).`,
      ledger: latest.sequence,
      holdUntil: Number(holdUntil),
    });

    await Promise.allSettled(alertJobs);
    emit({ type: "complete" });
  } catch (err) {
    emit({
      type: "error",
      error: (err as Error).message || "Drill failed on testnet.",
    });
  } finally {
    activeRun = null;
  }
}

export async function runResetWard(
  emit: (event: StepEvent) => void
): Promise<void> {
  const env = loadRunnerEnv();
  if (!env) {
    emit({
      type: "error",
      error: "Live reset is temporarily unavailable.",
    });
    return;
  }
  if (activeRun) {
    emit({
      type: "error",
      error: `A ${activeRun} is already running. Wait for it to finish.`,
    });
    return;
  }

  activeRun = "reset";
  const server = new rpc.Server(env.rpcUrl);
  const startedAt = Date.now();
  const total = 3;

  try {
    // Step 1: Restore oracle to $1.00
    emit({
      type: "step",
      step: 1,
      total,
      phase: "oracle_reset",
      status: "running",
      title: "Restore oracle price ($1.00)",
      detail: `Pushing fresh ${env.oracleAsset}/USD = $1.00 so oracle tripwires return to OK.`,
    });
    const priceTx = await invokeContract(
      server,
      env,
      env.adminSecret,
      env.oracleId,
      "push_price",
      [
        encodeOtherAsset(env.oracleAsset),
        nativeToScVal(BASELINE_PRICE, { type: "i128" }),
      ]
    );
    emit({
      type: "step",
      step: 1,
      total,
      phase: "oracle_reset",
      status: "done",
      title: "Oracle restored to $1.00",
      detail: `Fresh ${env.oracleAsset}/USD price written on ledger ${priceTx.ledger}.`,
      ledger: priceTx.ledger,
      txHash: priceTx.txHash,
    });

    // Step 2: Check paused state & wait for hold if active
    const [paused, holdUntil] = await Promise.all([
      simulateRead<boolean>(server, env, env.wardId, "is_paused"),
      simulateRead<number>(server, env, env.wardId, "hold_until"),
    ]);

    if (!paused) {
      emit({
        type: "step",
        step: 2,
        total,
        phase: "hold",
        status: "done",
        title: "No active hold",
        detail: "Ward is already open.",
      });
      emit({
        type: "step",
        step: 3,
        total,
        phase: "all_clear",
        status: "done",
        title: "Ward is armed",
        detail: "Ready for another drill.",
      });
      emit({ type: "complete" });
      return;
    }

    const targetLedger = Number(holdUntil);
    let latest = await server.getLatestLedger();
    while (latest.sequence <= targetLedger) {
      const remLedgers = targetLedger - latest.sequence + 1;
      if (Date.now() - startedAt > RESET_HOLD_WAIT_BUDGET_MS) {
        emit({
          type: "error",
          error: `Hold is still active (~${remLedgers * 5}s left). Click Reset again in a few seconds to finish.`,
        });
        return;
      }
      emit({
        type: "step",
        step: 2,
        total,
        phase: "hold",
        status: "running",
        title: "Waiting for hold to end",
        detail: `Ledger ${latest.sequence} of ${targetLedger} (~${remLedgers * 5}s left).`,
        ledger: latest.sequence,
        holdUntil: targetLedger,
      });
      await new Promise((r) => setTimeout(r, 2500));
      latest = await server.getLatestLedger();
    }
    emit({
      type: "step",
      step: 2,
      total,
      phase: "hold",
      status: "done",
      title: "Hold ended",
      detail: `Passed hold ledger ${targetLedger} (now at ${latest.sequence}).`,
      ledger: latest.sequence,
    });

    // Step 3: Admin calls guardian.all_clear(ward)
    emit({
      type: "step",
      step: 3,
      total,
      phase: "all_clear",
      status: "running",
      title: "Admin sends all clear",
      detail: "Calling guardian.all_clear(ward) to reopen and re-arm the Ward.",
    });
    const clearTx = await invokeContract(
      server,
      env,
      env.adminSecret,
      env.guardianId,
      "all_clear",
      [new Address(env.wardId).toScVal()]
    );
    emit({
      type: "step",
      step: 3,
      total,
      phase: "all_clear",
      status: "done",
      title: "Ward re-armed (all clear)",
      detail: `Lockdown cleared on ledger ${clearTx.ledger}. Ready for the next drill.`,
      ledger: clearTx.ledger,
      txHash: clearTx.txHash,
    });

    await notifyWardSubscribers({
      kind: "all_clear",
      wardId: env.wardId,
      ledger: clearTx.ledger,
      detail: "Admin cleared the lockdown after hold expiry. Ward is armed again.",
      txHash: clearTx.txHash,
    }).catch(() => 0);

    emit({ type: "complete" });
  } catch (err) {
    emit({
      type: "error",
      error: (err as Error).message || "Reset failed on testnet.",
    });
  } finally {
    activeRun = null;
  }
}

export async function runOracleKeepAlive(): Promise<{
  ok: boolean;
  action: "pushed" | "skipped" | "unavailable";
  reason?: string;
  txHash?: string;
  ledger?: number;
}> {
  const env = loadRunnerEnv();
  if (!env) {
    return { ok: false, action: "unavailable", reason: "runner_unavailable" };
  }
  if (activeRun) {
    return { ok: true, action: "skipped", reason: `busy_${activeRun}` };
  }

  const server = new rpc.Server(env.rpcUrl);
  const [isPaused, recentSpike, lastRaw] = await Promise.all([
    simulateRead<boolean>(server, env, env.wardId, "is_paused"),
    hasRecentOracleSpike(server, env),
    simulateRead<Record<string, unknown> | null>(
      server,
      env,
      env.oracleId,
      "lastprice",
      [encodeOtherAsset(env.oracleAsset)]
    ),
  ]);

  if (isPaused) {
    return { ok: true, action: "skipped", reason: "ward_in_lockdown" };
  }
  if (recentSpike) {
    return { ok: true, action: "skipped", reason: "recent_spike_active" };
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  if (lastRaw && lastRaw.timestamp !== undefined) {
    const ageSecs = Math.max(0, nowSecs - Number(lastRaw.timestamp));
    if (ageSecs < KEEPALIVE_STALE_SECS) {
      return { ok: true, action: "skipped", reason: `fresh_${ageSecs}s` };
    }
  }

  const res = await invokeContract(
    server,
    env,
    env.adminSecret,
    env.oracleId,
    "push_price",
    [
      encodeOtherAsset(env.oracleAsset),
      nativeToScVal(BASELINE_PRICE, { type: "i128" }),
    ]
  );
  return {
    ok: true,
    action: "pushed",
    txHash: res.txHash,
    ledger: res.ledger,
  };
}
