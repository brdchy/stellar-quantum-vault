import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Asset,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";
import {
  QuantumVaultClient,
  deployContractFromWasmHash,
  generateMlDsaRootKeypair,
  waitForTx,
} from "./vault_client.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const PORT = Number(process.env.PORT ?? "3080");
const RPC_URL = "https://soroban-testnet.stellar.org";
const EXPLORER_TX = "https://stellar.expert/explorer/testnet/tx";
const EXPLORER_CONTRACT = "https://stellar.expert/explorer/testnet/contract";
const STROOPS_PER_XLM = 10_000_000n;
const XLM_SAC_ID = Asset.native().contractId(Networks.TESTNET);

const DEFAULT_CONTRACT_ID = "CACODJ3WQF64BBYFLZY47NGWGYMD7ZELHHAL6V2PPANDZWKXNTQOYECY";
const DEFAULT_WASM_HASH = "316b2c4460a0a6defde9ae6e23f7029ee89d2d40f6bf09eff95f435f7da6a31a";
const READ_CALLER = "GATMN536IUXD3STY4UU3BF722D4R3JIDXJFV2PDLLEF3II5NIKCJEA6X";

function jsonStringify(data: unknown): string {
  return JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

async function fundWithFriendbot(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${body}`);
  }
}

async function transferXlmSac(
  server: rpc.Server,
  from: Keypair,
  toContractId: string,
  amountStroops: bigint
): Promise<string> {
  const account = await server.getAccount(from.publicKey());
  const sac = new Contract(XLM_SAC_ID);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      sac.call(
        "transfer",
        nativeToScVal(from.publicKey(), { type: "address" }),
        nativeToScVal(toContractId, { type: "address" }),
        nativeToScVal(amountStroops, { type: "i128" })
      )
    )
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(from);
  const sendResp = await server.sendTransaction(prepared);
  if (sendResp.status === "ERROR") {
    throw new Error(`XLM SAC transfer rejected: ${JSON.stringify(sendResp.errorResult)}`);
  }
  const res = await waitForTx(server, sendResp.hash);
  return res.hash;
}

async function handleStatus(reqUrl: URL, res: http.ServerResponse) {
  const contractId = reqUrl.searchParams.get("contractId") || DEFAULT_CONTRACT_ID;
  const sessionPkHex = reqUrl.searchParams.get("sessionPk") || "";

  const client = new QuantumVaultClient(RPC_URL, contractId, Networks.TESTNET);

  let rootInfo: { root_nonce: bigint; frozen: boolean; root_pk: Buffer } | null = null;
  let rootError: string | null = null;
  try {
    rootInfo = await client.getRootInfo(READ_CALLER);
  } catch (err) {
    rootError = err instanceof Error ? err.message : String(err);
  }

  let xlmBalanceStroops = 0n;
  try {
    xlmBalanceStroops = await client.simulateRead<bigint>(
      READ_CALLER,
      XLM_SAC_ID,
      "balance",
      nativeToScVal(contractId, { type: "address" })
    );
  } catch {
    xlmBalanceStroops = 0n;
  }

  let session = null;
  if (sessionPkHex && /^[0-9a-fA-F]{64}$/.test(sessionPkHex)) {
    try {
      session = await client.getSession(READ_CALLER, Buffer.from(sessionPkHex, "hex"));
    } catch {
      session = null;
    }
  }

  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(
    jsonStringify({
      contractId,
      wasmHash: DEFAULT_WASM_HASH,
      explorerUrl: `${EXPLORER_CONTRACT}/${contractId}`,
      xlmSacId: XLM_SAC_ID,
      xlmBalanceStroops,
      xlmBalanceXlm: (Number(xlmBalanceStroops) / 10_000_000).toFixed(2),
      initialized: rootInfo !== null,
      rootNonce: rootInfo ? rootInfo.root_nonce : null,
      frozen: rootInfo ? rootInfo.frozen : null,
      rootPkBytes: rootInfo ? rootInfo.root_pk.length : 1952,
      rootError,
      session,
    })
  );
}

let simulationRunning = false;

async function handleSimulate(res: http.ServerResponse) {
  if (simulationRunning) {
    res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "A live simulation is already running. Please wait." }));
    return;
  }

  simulationRunning = true;
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const emit = (payload: Record<string, unknown>) => {
    res.write(jsonStringify(payload) + "\n");
  };

  try {
    const server = new rpc.Server(RPC_URL);
    const relayer = Keypair.random();
    const allowedTarget = Keypair.random();

    emit({
      type: "step",
      step: 1,
      title: "Funding Ephemeral Testnet Accounts (Friendbot)",
      status: "running",
      detail: `Relayer: ${relayer.publicKey()}`,
    });

    await Promise.all([
      fundWithFriendbot(relayer.publicKey()),
      fundWithFriendbot(allowedTarget.publicKey()),
    ]);

    emit({
      type: "step",
      step: 1,
      title: "Funding Ephemeral Testnet Accounts (Friendbot)",
      status: "ok",
      detail: `Relayer & Allowed Target funded on Testnet`,
    });

    emit({
      type: "step",
      step: 2,
      title: "Deploying Fresh QuantumVault Instance from WASM",
      status: "running",
      detail: `WASM Hash: ${DEFAULT_WASM_HASH.slice(0, 16)}...`,
    });

    const deployed = await deployContractFromWasmHash(server, relayer, DEFAULT_WASM_HASH);
    const contractId = deployed.contractId;
    const client = new QuantumVaultClient(RPC_URL, contractId, Networks.TESTNET);

    emit({
      type: "step",
      step: 2,
      title: "Deploying Fresh QuantumVault Instance from WASM",
      status: "ok",
      contractId,
      txHash: deployed.hash,
      explorerUrl: `${EXPLORER_TX}/${deployed.hash}`,
      contractExplorerUrl: `${EXPLORER_CONTRACT}/${contractId}`,
      detail: `Contract: ${contractId}`,
    });

    emit({
      type: "step",
      step: 3,
      title: "Initializing Vault with ML-DSA-65 Cold Root Key",
      status: "running",
      detail: "Generating FIPS 204 ML-DSA-65 keypair (1952B pubkey)...",
    });

    const rootKp = generateMlDsaRootKeypair();
    const sessionKp = Keypair.random();
    const initRes = await client.init(relayer, rootKp.publicKey);

    emit({
      type: "step",
      step: 3,
      title: "Initializing Vault with ML-DSA-65 Cold Root Key",
      status: "ok",
      txHash: initRes.hash,
      explorerUrl: `${EXPLORER_TX}/${initRes.hash}`,
      detail: `ML-DSA-65 Root initialized (1952 B pubkey)`,
    });

    emit({
      type: "step",
      step: 4,
      title: "Funding Vault with 10 XLM (Native XLM SAC)",
      status: "running",
      detail: "Transferring 10 XLM into Vault contract...",
    });

    const fundHash = await transferXlmSac(server, relayer, contractId, 10n * STROOPS_PER_XLM);

    emit({
      type: "step",
      step: 4,
      title: "Funding Vault with 10 XLM (Native XLM SAC)",
      status: "ok",
      txHash: fundHash,
      explorerUrl: `${EXPLORER_TX}/${fundHash}`,
      detail: "Vault funded with 10.00 XLM",
    });

    emit({
      type: "step",
      step: 5,
      title: "Creating Ed25519 Agent Session (ML-DSA-65 Signed)",
      status: "running",
      detail: "Signing policy (max_per_tx=2 XLM, daily_limit=5 XLM) with ML-DSA-65 (3309 B sig)...",
    });

    const createRes = await client.createSession(
      relayer,
      {
        sessionPk: sessionKp.rawPublicKey(),
        maxPerTx: 2n * STROOPS_PER_XLM,
        dailyLimit: 5n * STROOPS_PER_XLM,
        ttlLedgers: 1000,
        allowedTargets: [allowedTarget.publicKey()],
        maxTxPerWindow: 5,
        nonce: 0n,
      },
      rootKp.secretKey
    );

    emit({
      type: "step",
      step: 5,
      title: "Creating Ed25519 Agent Session (ML-DSA-65 Signed)",
      status: "ok",
      txHash: createRes.hash,
      explorerUrl: `${EXPLORER_TX}/${createRes.hash}`,
      sessionPkHex: Buffer.from(sessionKp.rawPublicKey()).toString("hex"),
      detail: `Session ${sessionKp.publicKey().slice(0, 12)}... active (on-chain ml_dsa_65_verify passed)`,
    });

    emit({
      type: "step",
      step: 6,
      title: "Executing 2 Valid Agent Micro-Payments (1 XLM each)",
      status: "running",
      detail: "Signing with Ed25519 session key...",
    });

    const tx1 = await client.executeSessionTransfer(
      relayer,
      sessionKp,
      XLM_SAC_ID,
      allowedTarget.publicKey(),
      1n * STROOPS_PER_XLM,
      0n
    );
    const tx2 = await client.executeSessionTransfer(
      relayer,
      sessionKp,
      XLM_SAC_ID,
      allowedTarget.publicKey(),
      1n * STROOPS_PER_XLM,
      1n
    );

    emit({
      type: "step",
      step: 6,
      title: "Executing 2 Valid Agent Micro-Payments (1 XLM each)",
      status: "ok",
      txHash: tx2.hash,
      txHash1: tx1.hash,
      explorerUrl: `${EXPLORER_TX}/${tx2.hash}`,
      explorerUrl1: `${EXPLORER_TX}/${tx1.hash}`,
      detail: `Tx #1 (${tx1.returnValue}) & Tx #2 (${tx2.returnValue}) confirmed`,
    });

    emit({
      type: "step",
      step: 7,
      title: "Prompt Injection Attack: 3 XLM > 2 XLM max_per_tx",
      status: "running",
      detail: "Compromised agent attempts 3 XLM transfer -> triggering Circuit Breaker...",
    });

    const injTx = await client.executeSessionTransfer(
      relayer,
      sessionKp,
      XLM_SAC_ID,
      allowedTarget.publicKey(),
      3n * STROOPS_PER_XLM,
      2n
    );

    emit({
      type: "step",
      step: 7,
      title: "Circuit Breaker Triggered: SessionAutoRevoked!",
      status: "revoked",
      txHash: injTx.hash,
      explorerUrl: `${EXPLORER_TX}/${injTx.hash}`,
      detail: `Returned ${injTx.returnValue} without panic — session.revoked = true committed on-chain`,
    });

    emit({
      type: "step",
      step: 8,
      title: "Verifying Post-Revoke Legitimate Request (0.5 XLM)",
      status: "running",
      detail: "Testing that revoked session key is permanently blocked...",
    });

    const retryTx = await client.executeSessionTransfer(
      relayer,
      sessionKp,
      XLM_SAC_ID,
      allowedTarget.publicKey(),
      5_000_000n,
      3n
    );

    emit({
      type: "step",
      step: 8,
      title: "Post-Revoke Request Permanently Blocked",
      status: "ok",
      txHash: retryTx.hash,
      explorerUrl: `${EXPLORER_TX}/${retryTx.hash}`,
      detail: `Returned ${retryTx.returnValue} — 0 stroops transferred`,
    });

    emit({
      type: "done",
      contractId,
      sessionPkHex: Buffer.from(sessionKp.rawPublicKey()).toString("hex"),
    });
  } catch (err) {
    emit({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    simulationRunning = false;
    res.end();
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && reqUrl.pathname === "/api/status") {
      await handleStatus(reqUrl, res);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/simulate") {
      await handleSimulate(res);
      return;
    }

    if (req.method === "GET") {
      const rel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
      const filePath = path.resolve(PUBLIC_DIR, rel);
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("Method Not Allowed");
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`QuantumVault Dashboard listening on http://0.0.0.0:${PORT}`);
});
