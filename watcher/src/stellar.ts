import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export type TripwireKindName =
  | "VaultDrain"
  | "AdminChange"
  | "OracleDeviation"
  | "OracleStale";

export interface TripwireInfo {
  id: number;
  kind: TripwireKindName;
  threshold_bps: number;
  window_ledgers: number;
  hold_ledgers: number;
  enabled: boolean;
  oracle?: string;
  asset_symbol?: string;
}

export interface WardInfo {
  address: string;
  registered_admin: string;
  in_lockdown: boolean;
  hold_until: number;
  last_tripwire_id: number;
  tripwire_ids: number[];
}

export interface PriceData {
  price: bigint;
  timestamp: bigint;
}

export interface InvokeResult {
  txHash: string;
  ledger: number;
  returnValue: unknown;
}

function normalizeTripwireKind(val: unknown): TripwireKindName {
  if (val === 1 || val === "1" || val === "VaultDrain") return "VaultDrain";
  if (val === 2 || val === "2" || val === "AdminChange") return "AdminChange";
  if (val === 3 || val === "3" || val === "OracleDeviation") return "OracleDeviation";
  if (val === 4 || val === "4" || val === "OracleStale") return "OracleStale";
  if (Array.isArray(val) && typeof val[0] === "string") {
    return normalizeTripwireKind(val[0]);
  }
  return String(val) as TripwireKindName;
}

function normalizeReportOutcome(val: unknown): string {
  if (val === 1 || val === "1" || val === "Lockdown") return "Lockdown";
  if (val === 2 || val === "2" || val === "Rejected") return "Rejected";
  if (val === 3 || val === "3" || val === "IgnoredHoldActive") {
    return "IgnoredHoldActive";
  }
  if (Array.isArray(val) && typeof val[0] === "string") {
    return normalizeReportOutcome(val[0]);
  }
  if (val && typeof val === "object") {
    const keys = Object.keys(val as Record<string, unknown>);
    if (keys.length === 1) return normalizeReportOutcome(keys[0]);
  }
  return String(val);
}

function encodeOtherAsset(symbol: string): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
}

export class WardenClient {
  readonly server: rpc.Server;
  readonly guardianId: string;
  readonly networkPassphrase: string;
  readonly watcherKeypair: Keypair;

  constructor(
    rpcUrl: string,
    networkPassphrase: string,
    guardianId: string,
    watcherSecret: string
  ) {
    this.server = new rpc.Server(rpcUrl);
    this.networkPassphrase = networkPassphrase;
    this.guardianId = guardianId;
    this.watcherKeypair = Keypair.fromSecret(watcherSecret);
  }

  get watcherPublic(): string {
    return this.watcherKeypair.publicKey();
  }

  async latestLedger(): Promise<number> {
    const res = await this.server.getLatestLedger();
    return res.sequence;
  }

  async simulateRead<T = unknown>(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = []
  ): Promise<T> {
    const account = await this.server.getAccount(this.watcherPublic);
    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(
        `Simulation failed for ${contractId}.${method}: ${sim.error}`
      );
    }
    if (!sim.result?.retval) {
      return undefined as T;
    }
    return scValToNative(sim.result.retval) as T;
  }

  async invokeReport(wardId: string, tripwireId: number): Promise<InvokeResult> {
    const account = await this.server.getAccount(this.watcherPublic);
    const contract = new Contract(this.guardianId);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        contract.call(
          "report",
          new Address(this.watcherPublic).toScVal(),
          new Address(wardId).toScVal(),
          nativeToScVal(tripwireId, { type: "u32" })
        )
      )
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(this.watcherKeypair);

    const sendRes = await this.server.sendTransaction(prepared);
    if (sendRes.status === "ERROR") {
      throw new Error(
        `sendTransaction error: ${JSON.stringify(sendRes.errorResult)}`
      );
    }

    const txHash = sendRes.hash;
    for (let i = 0; i < 30; i++) {
      const txRes = await this.server.getTransaction(txHash);
      if (txRes.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const retval = txRes.returnValue
          ? scValToNative(txRes.returnValue)
          : undefined;
        return {
          txHash,
          ledger: txRes.ledger,
          returnValue: normalizeReportOutcome(retval),
        };
      }
      if (txRes.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction ${txHash} failed on-chain`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Timed out waiting for transaction ${txHash}`);
  }

  async listWards(): Promise<string[]> {
    const raw = await this.simulateRead<string[]>(this.guardianId, "list_wards");
    return Array.isArray(raw) ? raw : [];
  }

  async getWard(wardId: string): Promise<WardInfo> {
    const raw = await this.simulateRead<Record<string, unknown>>(
      this.guardianId,
      "get_ward",
      [new Address(wardId).toScVal()]
    );
    return {
      address: String(raw.address),
      registered_admin: String(raw.registered_admin),
      in_lockdown: Boolean(raw.in_lockdown),
      hold_until: Number(raw.hold_until),
      last_tripwire_id: Number(raw.last_tripwire_id),
      tripwire_ids: Array.isArray(raw.tripwire_ids)
        ? raw.tripwire_ids.map((n) => Number(n))
        : [],
    };
  }

  async listTripwires(wardId: string): Promise<TripwireInfo[]> {
    const raw = await this.simulateRead<Record<string, unknown>[]>(
      this.guardianId,
      "list_tripwires",
      [new Address(wardId).toScVal()]
    );
    if (!Array.isArray(raw)) return [];
    return raw.map((tw) => ({
      id: Number(tw.id),
      kind: normalizeTripwireKind(tw.kind),
      threshold_bps: Number(tw.threshold_bps),
      window_ledgers: Number(tw.window_ledgers),
      hold_ledgers: Number(tw.hold_ledgers),
      enabled: Boolean(tw.enabled),
      oracle: tw.oracle ? String(tw.oracle) : undefined,
      asset_symbol: tw.asset_symbol ? String(tw.asset_symbol) : undefined,
    }));
  }

  async getWardTvl(wardId: string): Promise<bigint> {
    const raw = await this.simulateRead<bigint | number | string>(wardId, "tvl");
    return BigInt(raw ?? 0);
  }

  async getWardOutflow(wardId: string, windowLedgers: number): Promise<bigint> {
    const raw = await this.simulateRead<bigint | number | string>(
      wardId,
      "outflow_in_window",
      [nativeToScVal(windowLedgers, { type: "u32" })]
    );
    return BigInt(raw ?? 0);
  }

  async getWardAdmin(wardId: string): Promise<string> {
    const raw = await this.simulateRead<string>(wardId, "admin");
    return String(raw);
  }

  async getOracleLastPrice(
    oracleId: string,
    assetSymbol: string
  ): Promise<PriceData | null> {
    const raw = await this.simulateRead<Record<string, unknown> | null>(
      oracleId,
      "lastprice",
      [encodeOtherAsset(assetSymbol)]
    );
    if (!raw) return null;
    return {
      price: BigInt(raw.price as bigint | number | string),
      timestamp: BigInt(raw.timestamp as bigint | number | string),
    };
  }

  async getOraclePrices(
    oracleId: string,
    assetSymbol: string,
    records = 20
  ): Promise<PriceData[]> {
    const raw = await this.simulateRead<Record<string, unknown>[] | null>(
      oracleId,
      "prices",
      [encodeOtherAsset(assetSymbol), nativeToScVal(records, { type: "u32" })]
    );
    if (!Array.isArray(raw)) return [];
    return raw.map((r) => ({
      price: BigInt(r.price as bigint | number | string),
      timestamp: BigInt(r.timestamp as bigint | number | string),
    }));
  }

  async invokeOraclePushPrice(
    oracleId: string,
    assetSymbol: string,
    price: bigint,
    adminSecret: string
  ): Promise<InvokeResult> {
    const adminKeypair = Keypair.fromSecret(adminSecret);
    const account = await this.server.getAccount(adminKeypair.publicKey());
    const contract = new Contract(oracleId);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        contract.call(
          "push_price",
          encodeOtherAsset(assetSymbol),
          nativeToScVal(price, { type: "i128" })
        )
      )
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(adminKeypair);

    const sendRes = await this.server.sendTransaction(prepared);
    if (sendRes.status === "ERROR") {
      throw new Error(
        `push_price sendTransaction error: ${JSON.stringify(sendRes.errorResult)}`
      );
    }

    const txHash = sendRes.hash;
    for (let i = 0; i < 30; i++) {
      const txRes = await this.server.getTransaction(txHash);
      if (txRes.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          txHash,
          ledger: txRes.ledger,
          returnValue: price.toString(),
        };
      }
      if (txRes.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`push_price transaction ${txHash} failed on-chain`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Timed out waiting for push_price transaction ${txHash}`);
  }

  async getGuardianEvents(startLedger: number): Promise<rpc.Api.EventResponse[]> {
    const all: rpc.Api.EventResponse[] = [];
    let cursor: string | undefined;
    const filters = [
      {
        type: "contract" as const,
        contractIds: [this.guardianId],
      },
    ];

    for (let page = 0; page < 5; page++) {
      const res = await this.server.getEvents({
        ...(cursor ? { cursor } : { startLedger }),
        filters,
        limit: 50,
      });
      const batch = res.events ?? [];
      all.push(...batch);
      if (batch.length < 50 || !res.cursor) break;
      cursor = res.cursor;
    }

    return all;
  }
}
