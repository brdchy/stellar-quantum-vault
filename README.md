# Quantum-Safe Agent Session Vault

Hybrid post-quantum smart contract vault on **Stellar Soroban Protocol 30 ("Bell")**, built for **Stellar Hacks: Full Orbit** (DoraHacks).

It separates **cold root ownership** (post-quantum **ML-DSA-65** via native `env.crypto().ml_dsa_65_verify`) from **hot AI agent execution** (lightweight **Ed25519** session keys with strict on-chain spending policies and an autonomous **Circuit Breaker** that revokes compromised sessions on-chain).

---

## Architecture

```mermaid
flowchart TD
    Root["Cold Owner (ML-DSA-65 Keypair)<br/>1952B PubKey / 3309B Sig"] -->|"create_session / revoke_session /<br/>emergency_freeze / rotate_root_key"| VerifyPQ["Soroban Host:<br/>ml_dsa_65_verify (FIPS 204)"]
    VerifyPQ -->|"Domain-Separated Msg + Nonce"| Vault["QuantumVault Contract<br/>(Soroban v30)"]

    Agent["Hot AI Agent (Ed25519 Session Key)<br/>32B PubKey / 64B Sig"] -->|"execute_session_transfer"| VerifyEd["Soroban Host:<br/>ed25519_verify"]
    VerifyEd --> Policy{"Policy Check<br/>max_per_tx, daily_limit,<br/>max_tx_per_window, ttl,<br/>allowed_targets"}

    Policy -->|"Pass"| Transfer["XLM / Token SAC Transfer<br/>+ Update Window Counters"]
    Policy -->|"Violation (e.g. Prompt Injection)"| Breaker["Circuit Breaker: AutoRevoke<br/>session.revoked = true<br/>Emit AutoRev Event<br/>Return false (no panic)"]
```

### Why Hybrid Cryptography? (ML-DSA-65 vs Ed25519)

| Property | Cold Root (`ML-DSA-65`) | Hot Agent Session (`Ed25519`) |
| --- | --- | --- |
| **Quantum Resistance** | Post-quantum (NIST FIPS 204, Category 3) | Classical (128-bit) |
| **Public Key Size** | `1,952` bytes | `32` bytes |
| **Signature Size** | `3,309` bytes | `64` bytes |
| **Soroban Host Function** | `env.crypto().ml_dsa_65_verify` | `env.crypto().ed25519_verify` |
| **Role** | Root governance: create/revoke sessions, emergency freeze, key rotation | High-frequency agent micro-payments under strict policy |
| **Blast Radius if Compromised** | Full vault control (kept offline / cold) | Bounded by `max_per_tx`, `daily_limit`, `allowed_targets`, `ttl_ledgers`, and auto-revoked on first violation |

---

## On-Chain Circuit Breaker (`AutoRevoke`)

When an AI agent is compromised (e.g. via **prompt injection**) and signs a transfer that violates its `SessionPolicy` (`amount > max_per_tx`, `spent + amount > daily_limit`, `tx_count + 1 > max_tx_per_window`, expired ledger, or `to` not in `allowed_targets`):

1. `execute_session_transfer` **does not `panic!`** (a panic would roll back state changes).
2. Instead, it sets `session.revoked = true` in persistent storage, emits an `AutoRev` event with the violation reason, and returns `false` without calling `token::Client::transfer`.
3. The revocation is permanently committed to the Stellar ledger, and all subsequent requests from that session key are rejected.

---

## Live Testnet Deployment

- **Network:** Stellar Testnet (`Test SDF Network ; September 2015`)
- **Contract ID:** `CACODJ3WQF64BBYFLZY47NGWGYMD7ZELHHAL6V2PPANDZWKXNTQOYECY`
- **Explorer:** [CAOAW... / CACODJ3WQF64BBYFLZY47NGWGYMD7ZELHHAL6V2PPANDZWKXNTQOYECY](https://stellar.expert/explorer/testnet/contract/CACODJ3WQF64BBYFLZY47NGWGYMD7ZELHHAL6V2PPANDZWKXNTQOYECY)
- **WASM Hash:** `316b2c4460a0a6defde9ae6e23f7029ee89d2d40f6bf09eff95f435f7da6a31a`

### Verified Testnet Demo Transactions (`npm run demo:testnet`)

| Step | Action | Result | Explorer Link |
| --- | --- | --- | --- |
| 1 | `init` (ML-DSA-65 root key) | Success | [7b861f68...](https://stellar.expert/explorer/testnet/tx/7b861f68df453843b910e0a2b93441fb3ab79686140156e8017799e7e067db86) |
| 2 | Fund Vault (`10 XLM` via SAC) | Success | [d049283d...](https://stellar.expert/explorer/testnet/tx/d049283d89e0927934b14d9bb106a561690e261f45911a8dcbca3274992fdbfb) |
| 3 | `create_session` (ML-DSA-65 sig) | Success | [a616cedc...](https://stellar.expert/explorer/testnet/tx/a616cedc9a9a4b365a118d329602ca32ed01eb675c9475de56de61eaf0a5a8b1) |
| 4 | Valid micro-payment #1 (`1 XLM`) | `true` | [9b715d38...](https://stellar.expert/explorer/testnet/tx/9b715d389bc4c74766392cc4b96252ae7b762d858d7a9af1f131f7a0cf537c81) |
| 5 | Valid micro-payment #2 (`1 XLM`) | `true` | [f6dc1a30...](https://stellar.expert/explorer/testnet/tx/f6dc1a301de3b214f06bf5d31ae4b1a5c811ab4daf81cb3dc1341e5d74a9a92a) |
| 6 | Prompt Injection (`3 XLM > 2 XLM`) | `false` (`AutoRevoked`) | [203a085d...](https://stellar.expert/explorer/testnet/tx/203a085d9cd4a91af0b09a0b9812a9f52ed316f32b359a731d6287e279c438b8) |
| 7 | Post-revoke legitimate retry (`0.5 XLM`) | `false` (Blocked) | [93062ac5...](https://stellar.expert/explorer/testnet/tx/93062ac51948c76b860069ef5552ce3574c80df33b9aa4ab7f08a0052aba3936) |

---

## Project Structure

- [contracts/quantum_vault/src/lib.rs](file:///root/projects/stellar-quantum-vault/contracts/quantum_vault/src/lib.rs) — Soroban v30 smart contract (`QuantumVault`)
- [contracts/quantum_vault/src/test.rs](file:///root/projects/stellar-quantum-vault/contracts/quantum_vault/src/test.rs) — Rust unit tests with real `ml-dsa` (ML-DSA-65) and `ed25519-dalek` signatures
- [demo/src/vault_client.ts](file:///root/projects/stellar-quantum-vault/demo/src/vault_client.ts) — TypeScript SDK (`QuantumVaultClient`, canonical domain-separated encoders, `@noble/post-quantum`)
- [demo/src/demo_testnet.ts](file:///root/projects/stellar-quantum-vault/demo/src/demo_testnet.ts) — End-to-end Testnet demo script
- [deployment.json](file:///root/projects/stellar-quantum-vault/deployment.json) — Testnet deployment metadata

---

## Quick Start

### 1. Run Rust Unit Tests
```bash
CARGO_BUILD_JOBS=1 cargo test
```

### 2. Build Contract WASM
```bash
CARGO_BUILD_JOBS=1 stellar contract build
```

### 3. Deploy a Fresh Vault Instance to Testnet
```bash
stellar keys generate deployer --network testnet
stellar keys fund deployer --network testnet
stellar contract deploy \
  --wasm target/wasm32v1-none/release/quantum_vault.wasm \
  --source-account deployer \
  --network testnet
```

### 4. Run the End-to-End Testnet Demo
```bash
cd demo
npm install
CONTRACT_ID=<YOUR_FRESH_CONTRACT_ID> npm run demo:testnet
```
