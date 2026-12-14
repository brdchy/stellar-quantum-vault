import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export interface MlDsaKeypair {
  publicKey: Uint8Array; // 1952 bytes
  secretKey: Uint8Array; // 4032 bytes
}

export interface SessionConfig {
  sessionPk: Uint8Array; // 32 bytes
  maxPerTx: bigint;
  dailyLimit: bigint;
  ttlLedgers: number;
  allowedTargets: string[];
  maxTxPerWindow: number;
  nonce: bigint;
}

export interface TxResult<T = unknown> {
  hash: string;
  status: "SUCCESS" | "FAILED";
  returnValue?: T;
}

export function generateMlDsaRootKeypair(): MlDsaKeypair {
  return ml_dsa65.keygen();
}

export function encodeU32BE(val: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(val, 0);
  return buf;
}

export function encodeU64BE(val: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(val, 0);
  return buf;
}

export function encodeI128BE(val: bigint): Buffer {
  if (val < 0n) {
    throw new Error("Negative i128 not supported in encoder");
  }
  const buf = Buffer.alloc(16);
  const high = val >> 64n;
  const low = val & ((1n << 64n) - 1n);
  buf.writeBigUInt64BE(high, 0);
  buf.writeBigUInt64BE(low, 8);
  return buf;
}

export function encodeAddressXdr(addr: string): Buffer {
  return Buffer.from(Address.fromString(addr).toScVal().toXDR());
}

export class QuantumVaultClient {
  public readonly server: rpc.Server;
  public readonly contract: Contract;
  public readonly contractId: string;
  public readonly networkPassphrase: string;

  constructor(rpcUrl: string, contractId: string, networkPassphrase: string) {
    this.server = new rpc.Server(rpcUrl);
    this.contractId = contractId;
    this.contract = new Contract(contractId);
    this.networkPassphrase = networkPassphrase;
  }

  private domainPrefix(action: string): Buffer {
    const contractXdr = encodeAddressXdr(this.contractId);
    const networkId = hash(Buffer.from(this.networkPassphrase, "utf8"));
    const actionBytes = Buffer.from(action, "utf8");
    return Buffer.concat([contractXdr, networkId, actionBytes]);
  }

  public buildCreateSessionMessage(cfg: SessionConfig): Uint8Array {
    const parts: Buffer[] = [
      this.domainPrefix("CREATE_SESSION"),
      Buffer.from(cfg.sessionPk),
      encodeI128BE(cfg.maxPerTx),
      encodeI128BE(cfg.dailyLimit),
      encodeU32BE(cfg.ttlLedgers),
      encodeU32BE(cfg.allowedTargets.length),
      ...cfg.allowedTargets.map(encodeAddressXdr),
      encodeU32BE(cfg.maxTxPerWindow),
      encodeU64BE(cfg.nonce),
    ];
    return new Uint8Array(Buffer.concat(parts));
  }

  public buildTransferMessage(
    sessionPk: Uint8Array,
    token: string,
    to: string,
    amount: bigint,
    sessionNonce: bigint
  ): Uint8Array {
    const parts: Buffer[] = [
      this.domainPrefix("TRANSFER"),
      Buffer.from(sessionPk),
      encodeAddressXdr(token),
      encodeAddressXdr(to),
      encodeI128BE(amount),
      encodeU64BE(sessionNonce),
    ];
    return new Uint8Array(Buffer.concat(parts));
  }

  public signMlDsa(msg: Uint8Array, rootSecretKey: Uint8Array): Uint8Array {
    return ml_dsa65.sign(msg, rootSecretKey);
  }

  private async invoke<T = unknown>(
    relayer: Keypair,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<TxResult<T>> {
    const account = await this.server.getAccount(relayer.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: "100000",
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(relayer);

    const sendResp = await this.server.sendTransaction(prepared);
    if (sendResp.status === "ERROR") {
      throw new Error(
        `Transaction ${method} rejected: ${JSON.stringify(sendResp.errorResult)}`
      );
    }

    for (let i = 0; i < 30; i++) {
      const getResp = await this.server.getTransaction(sendResp.hash);
      if (getResp.status === "SUCCESS") {
        const retVal = getResp.returnValue
          ? (scValToNative(getResp.returnValue) as T)
          : undefined;
        return {
          hash: sendResp.hash,
          status: "SUCCESS",
          returnValue: retVal,
        };
      }
      if (getResp.status === "FAILED") {
        throw new Error(
          `Transaction ${sendResp.hash} FAILED on-chain: ${JSON.stringify(getResp)}`
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`Timeout waiting for transaction ${sendResp.hash}`);
  }

  private async simulateRead<T = unknown>(
    caller: string,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<T> {
    const account = await this.server.getAccount(caller);
    const tx = new TransactionBuilder(account, {
      fee: "10000",
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation error (${method}): ${sim.error}`);
    }
    if (!sim.result) {
      throw new Error(`No simulation result for ${method}`);
    }
    return scValToNative(sim.result.retval) as T;
  }

  public async init(relayer: Keypair, rootPk: Uint8Array): Promise<TxResult<void>> {
    return this.invoke<void>(
      relayer,
      "init",
      nativeToScVal(Buffer.from(rootPk), { type: "bytes" })
    );
  }

  public async createSession(
    relayer: Keypair,
    cfg: SessionConfig,
    rootSecretKey: Uint8Array
  ): Promise<TxResult<void>> {
    const msg = this.buildCreateSessionMessage(cfg);
    const sig = this.signMlDsa(msg, rootSecretKey);

    return this.invoke<void>(
      relayer,
      "create_session",
      nativeToScVal(Buffer.from(cfg.sessionPk), { type: "bytes" }),
      nativeToScVal(cfg.maxPerTx, { type: "i128" }),
      nativeToScVal(cfg.dailyLimit, { type: "i128" }),
      nativeToScVal(cfg.ttlLedgers, { type: "u32" }),
      xdr.ScVal.scvVec(
        cfg.allowedTargets.map((addr) => nativeToScVal(addr, { type: "address" }))
      ),
      nativeToScVal(cfg.maxTxPerWindow, { type: "u32" }),
      nativeToScVal(cfg.nonce, { type: "u64" }),
      nativeToScVal(Buffer.from(sig), { type: "bytes" })
    );
  }

  public async executeSessionTransfer(
    relayer: Keypair,
    sessionKp: Keypair,
    token: string,
    to: string,
    amount: bigint,
    sessionNonce: bigint
  ): Promise<TxResult<boolean>> {
    const sessionPk = sessionKp.rawPublicKey();
    const msg = this.buildTransferMessage(sessionPk, token, to, amount, sessionNonce);
    const edSig = sessionKp.sign(Buffer.from(msg));

    return this.invoke<boolean>(
      relayer,
      "execute_session_transfer",
      nativeToScVal(Buffer.from(sessionPk), { type: "bytes" }),
      nativeToScVal(token, { type: "address" }),
      nativeToScVal(to, { type: "address" }),
      nativeToScVal(amount, { type: "i128" }),
      nativeToScVal(sessionNonce, { type: "u64" }),
      nativeToScVal(Buffer.from(edSig), { type: "bytes" })
    );
  }

  public async getSession(caller: string, sessionPk: Uint8Array) {
    return this.simulateRead<{
      pubkey: Buffer;
      max_per_tx: bigint;
      daily_limit: bigint;
      spent_in_window: bigint;
      window_start_ledger: number;
      expiry_ledger: number;
      allowed_targets: string[];
      tx_count_in_window: number;
      max_tx_per_window: number;
      session_nonce: bigint;
      revoked: boolean;
    } | null>(
      caller,
      "get_session",
      nativeToScVal(Buffer.from(sessionPk), { type: "bytes" })
    );
  }

  public async getRootInfo(caller: string) {
    return this.simulateRead<{
      root_pk: Buffer;
      root_nonce: bigint;
      frozen: boolean;
    }>(caller, "get_root_info");
  }
}
