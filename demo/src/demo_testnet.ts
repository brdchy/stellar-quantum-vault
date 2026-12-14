import fs from "node:fs";
import path from "node:path";
import {
  Asset,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";
import { QuantumVaultClient, generateMlDsaRootKeypair } from "./vault_client.js";

const RPC_URL = "https://soroban-testnet.stellar.org";
const EXPLORER_TX = "https://stellar.expert/explorer/testnet/tx";
const EXPLORER_CONTRACT = "https://stellar.expert/explorer/testnet/contract";
const STROOPS_PER_XLM = 10_000_000n;

interface DeploymentInfo {
  network: string;
  contractId: string;
  wasmHash?: string;
  deployedAt?: string;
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
  xlmSacId: string,
  from: Keypair,
  toContractId: string,
  amountStroops: bigint
): Promise<string> {
  const account = await server.getAccount(from.publicKey());
  const sac = new Contract(xlmSacId);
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

  for (let i = 0; i < 30; i++) {
    const getResp = await server.getTransaction(sendResp.hash);
    if (getResp.status === "SUCCESS") {
      return sendResp.hash;
    }
    if (getResp.status === "FAILED") {
      throw new Error(`XLM SAC transfer failed: ${sendResp.hash}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timeout waiting for XLM SAC transfer ${sendResp.hash}`);
}

function loadContractId(): string {
  if (process.env.CONTRACT_ID) {
    return process.env.CONTRACT_ID;
  }
  const candidates = [
    path.resolve(process.cwd(), "../deployment.json"),
    path.resolve(process.cwd(), "deployment.json"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, "utf8")) as DeploymentInfo;
      if (data.contractId) return data.contractId;
    }
  }
  throw new Error("CONTRACT_ID not set and deployment.json not found");
}

async function main() {
  console.log("=== Quantum-Safe Agent Session Vault — Stellar Testnet Demo ===\n");

  const contractId = loadContractId();
  const xlmSacId = Asset.native().contractId(Networks.TESTNET);
  const client = new QuantumVaultClient(RPC_URL, contractId, Networks.TESTNET);

  console.log(`Vault Contract : ${contractId}`);
  console.log(`Explorer       : ${EXPLORER_CONTRACT}/${contractId}`);
  console.log(`XLM SAC Token  : ${xlmSacId}\n`);

  // 1. Generate & fund relayer + whitelisted target + attacker target
  const relayer = Keypair.random();
  const allowedTarget = Keypair.random();
  const attackerTarget = Keypair.random();

  console.log("[1/7] Funding Testnet accounts via Friendbot...");
  await Promise.all([
    fundWithFriendbot(relayer.publicKey()),
    fundWithFriendbot(allowedTarget.publicKey()),
  ]);
  console.log(`  Relayer        : ${relayer.publicKey()}`);
  console.log(`  Allowed Target : ${allowedTarget.publicKey()}`);
  console.log(`  Attacker Target: ${attackerTarget.publicKey()}\n`);

  // 2. Generate ML-DSA-65 Root Keypair & Ed25519 Session Keypair
  console.log("[2/7] Generating ML-DSA-65 (Cold Root) & Ed25519 (Hot Agent Session) keys...");
  const rootKp = generateMlDsaRootKeypair();
  const sessionKp = Keypair.random();
  console.log(`  ML-DSA-65 Public Key : ${rootKp.publicKey.length} bytes`);
  console.log(`  Ed25519 Session Key  : ${sessionKp.publicKey()} (32 bytes)\n`);

  // 3. Initialize Vault with ML-DSA-65 Root Key
  console.log("[3/7] Initializing Vault with ML-DSA-65 root key...");
  const initRes = await client.init(relayer, rootKp.publicKey);
  console.log(`  init tx: ${EXPLORER_TX}/${initRes.hash}\n`);

  // 4. Fund Vault with 10 XLM via XLM SAC
  console.log("[4/7] Funding Vault with 10 XLM via native XLM SAC...");
  const fundHash = await transferXlmSac(
    client.server,
    xlmSacId,
    relayer,
    contractId,
    10n * STROOPS_PER_XLM
  );
  console.log(`  fund tx: ${EXPLORER_TX}/${fundHash}\n`);

  // 5. Create Session signed by ML-DSA-65 Root Key
  console.log("[5/7] Creating Ed25519 Agent Session (signed by ML-DSA-65 root key)...");
  const createRes = await client.createSession(
    relayer,
    {
      sessionPk: sessionKp.rawPublicKey(),
      maxPerTx: 2n * STROOPS_PER_XLM, // max 2 XLM per tx
      dailyLimit: 5n * STROOPS_PER_XLM, // max 5 XLM per 24h window
      ttlLedgers: 1000,
      allowedTargets: [allowedTarget.publicKey()],
      maxTxPerWindow: 5,
      nonce: 0n,
    },
    rootKp.secretKey
  );
  console.log(`  create_session tx: ${EXPLORER_TX}/${createRes.hash}\n`);

  // 6. Execute 2 valid micro-payments
  console.log("[6/7] Executing 2 valid agent micro-payments (1 XLM each)...");
  const tx1 = await client.executeSessionTransfer(
    relayer,
    sessionKp,
    xlmSacId,
    allowedTarget.publicKey(),
    1n * STROOPS_PER_XLM,
    0n
  );
  console.log(`  Transfer #1 (1 XLM) -> result=${tx1.returnValue} | ${EXPLORER_TX}/${tx1.hash}`);

  const tx2 = await client.executeSessionTransfer(
    relayer,
    sessionKp,
    xlmSacId,
    allowedTarget.publicKey(),
    1n * STROOPS_PER_XLM,
    1n
  );
  console.log(`  Transfer #2 (1 XLM) -> result=${tx2.returnValue} | ${EXPLORER_TX}/${tx2.hash}\n`);

  // 7. Simulate Prompt Injection -> Circuit Breaker AutoRevoke + Blocked Retry
  console.log("[7/7] Simulating Prompt Injection (3 XLM > 2 XLM max_per_tx)...");
  const injectionTx = await client.executeSessionTransfer(
    relayer,
    sessionKp,
    xlmSacId,
    allowedTarget.publicKey(),
    3n * STROOPS_PER_XLM,
    2n
  );
  console.log(
    `  Prompt Injection Tx -> result=${injectionTx.returnValue} (AutoRevoked!) | ${EXPLORER_TX}/${injectionTx.hash}`
  );

  const sessionState = await client.getSession(relayer.publicKey(), sessionKp.rawPublicKey());
  console.log(`  On-chain session.revoked = ${sessionState?.revoked}`);

  console.log("  Verifying subsequent legitimate transfer (0.5 XLM) is rejected...");
  const retryTx = await client.executeSessionTransfer(
    relayer,
    sessionKp,
    xlmSacId,
    allowedTarget.publicKey(),
    5_000_000n,
    3n
  );
  console.log(
    `  Post-Revoke Retry -> result=${retryTx.returnValue} (Blocked!) | ${EXPLORER_TX}/${retryTx.hash}\n`
  );

  if (tx1.returnValue !== true || tx2.returnValue !== true) {
    throw new Error("Expected valid transfers to return true");
  }
  if (injectionTx.returnValue !== false || retryTx.returnValue !== false) {
    throw new Error("Expected policy violation and post-revoke retry to return false");
  }
  if (!sessionState?.revoked) {
    throw new Error("Expected session to be marked revoked on-chain");
  }

  console.log("=== Demo Completed Successfully ===");
  console.log(`Contract        : ${EXPLORER_CONTRACT}/${contractId}`);
  console.log(`Init            : ${EXPLORER_TX}/${initRes.hash}`);
  console.log(`Fund Vault      : ${EXPLORER_TX}/${fundHash}`);
  console.log(`Create Session  : ${EXPLORER_TX}/${createRes.hash}`);
  console.log(`Valid Tx #1     : ${EXPLORER_TX}/${tx1.hash}`);
  console.log(`Valid Tx #2     : ${EXPLORER_TX}/${tx2.hash}`);
  console.log(`AutoRevoke Tx   : ${EXPLORER_TX}/${injectionTx.hash}`);
  console.log(`Blocked Retry   : ${EXPLORER_TX}/${retryTx.hash}`);
}

main().catch((err) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
