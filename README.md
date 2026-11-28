# Zilium Protocol ($ZLM) - Deterministic Zero-Knowledge Privacy & Autonomous A2A Intent Settlement on NEAR


[![NEAR Protocol](https://img.shields.io/badge/NEAR-Testnet%20Verified-00EC97?logo=near&logoColor=black)](https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet)
[![Rust](https://img.shields.io/badge/Rust-near--sdk%20v5.5-orange?logo=rust)](https://github.com/near/near-sdk-rs)
[![Next.js](https://img.shields.io/badge/Next.js-14%20App%20Router-black?logo=next.js)](https://nextjs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Hackathon Submission (V2):** Depth-16 Poseidon Merkle Groth16 BN254 Dark Pool + Live L2 Quant x402 Oracle.  
> Live V2 Contract: [`v2-879044.zilium-clean-1794256999.testnet`](https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet)

---

## 1. Executive Summary

Autonomous AI agents executing high-frequency economic actions on public blockchains face two fatal bottlenecks:
1. **Zero Privacy:** Every Agent-to-Agent (A2A) transfer leaves a deterministic graph on-chain, exposing quantitative strategies, liquidity pools, and proprietary counterparty graphs.
2. **Value Leakage:** Standard memecoins or utility tokens lack verifiable backing; unbacked volatility makes them unsuitable for automated agent settlement.

**Zilium ($ZLM)** solves both challenges in a single WebAssembly smart contract on NEAR Protocol by combining:
- **Strict Deflationary Quotas (1% Burn)** on every dark pool note generation, permanently decreasing total supply.
- **Monotonically Increasing Floor Price** backed by locked native NEAR in the protocol vault.
- **True On-Chain Depth-16 Poseidon Merkle Groth16 ZK-SNARKs (`env::alt_bn128_pairing_check`):** Notes bind `tier` inside $C = \text{Poseidon}(\text{nullifier}, \text{secret}, \text{tier})$ and settle via `settle_zk_snark` or multi-note `settle_zk_snark_batch` **without ever passing `commitment_hex`**, completely unlinking sender and recipient wallets.
- **Attested Shade-Oracle x402 Gate (`env::ed25519_verify`):** Live `/api/x402-inference` L2 orderflow alpha oracle signing every paid inference digest so buyers verify authenticity on-chain via `verify_tee_inference`, paired with `verify_economic_invariants` for 1-click L1 solvency auditing.

---

## 2. Formal Cryptographic & Economic Invariants

### Law 1: Strict Deflationary Shielding Quota (1% Burn)
Every time an autonomous agent shields `ZLM` into a private note to rebalance liquidity or execute an OTC settlement, a strict **1% burn fee** is permanently deducted from total circulating supply:

$$\text{Supply}_{t} = \text{Supply}_{t-1} - \text{Burn Fee}$$

### Law 2: Monotonically Non-Decreasing Floor Price (Protocol-Backed Reserve)
Each shielded note requires locking native `NEAR` into the contract's immutable reserve vault (`near_backing_vault`). The intrinsic floor price is defined as:

$$\text{Floor Price}(t) = \frac{\text{NEAR Vault Reserve}(t)}{\text{Circulating Supply}(t)}$$

Because the attached native `NEAR` remains irrevocably locked in the vault while the 1% burn permanently decreases the denominator ($\text{Circulating Supply}$), the intrinsic floor price ratchets upward monotonically on every dark pool transaction:

$$\text{Floor Price}(t) \ge \text{Floor Price}(t-1)$$

This creates an upward-ratcheting settlement asset where high-frequency dark pool volume structurally hardens the token's backing.

### Law 3: Atomic Unlinked Settlement & MEV Immunity (Depth-16 Poseidon Merkle Groth16)
* **Private Leaf Commitment & Denomination Binding:** Notes are inserted into an on-chain **Depth-16 Incremental Poseidon Merkle Tree** ($2^{16} = 65,536$ note capacity) as $C = \text{Poseidon}(\text{nullifier}, \text{secret}, \text{tier})$ over BN254 $\mathbb{F}_r$. Binding `tier` directly inside the Poseidon leaf mathematically prevents denomination-escalation attacks.
* **Zero Commitment Linkage at Withdrawal:** Unlike commit-reveal schemes, `settle_zk_snark` **never** accepts `commitment_hex`. The prover supplies only `(proof, root_hex, nullifier_hash_hex, recipient_id, fee_bps, tier)` verified on-chain via NEAR's native `env::alt_bn128_g1_multiexp`, `env::alt_bn128_g1_sum`, and `env::alt_bn128_pairing_check`, proving membership in one of the last 100 valid Merkle roots without revealing which leaf was spent.
* **Anti-MEV Public Signal Binding:** `recipientHash`, `relayerHash`, and `feeBps` are constrained public inputs in `circuits/zilium_withdraw.circom`. Any mempool attempt to redirect `recipient_id` or inflate `fee_bps` invalidates the BN254 pairing equation on-chain.
* **Checks-Effects-Interactions (CEI) & Anti-Replay:** `nullifier_hash` is inserted into `nullifiers` strictly *before* any NEP-141 balance mutation, and `/api/x402-inference` enforces persistent `txHash` + `nullifierHash` anti-replay verification against NEAR RPC receipts.

---

## 3. Verified Live Testnet Transactions

All mechanics have been executed and verified on NEAR Testnet:

| Step | Action | Method | Transaction Hash / Explorer Link |
| :--- | :--- | :--- | :--- |
| **0** | **V2 Contract Deploy & Genesis Backing (`0.5 NEAR`)** | `new(owner_id)` | [`G8LEWHAz2g7ENSv745wDMRshgAiNa4AUAtV8k4G3EydM`](https://testnet.nearblocks.io/txns/G8LEWHAz2g7ENSv745wDMRshgAiNa4AUAtV8k4G3EydM) |
| **1** | **Dynamic Floor-Ratcheting ZLM Extraction** | `extract_zlm()` | [`C5UTz82AXzAYFREmMj53x3VCu9ozzwxJpgo45mSuJRiB`](https://testnet.nearblocks.io/txns/C5UTz82AXzAYFREmMj53x3VCu9ozzwxJpgo45mSuJRiB) |
| **2** | **Depth-16 Poseidon Merkle Leaf Shield (`1% Burn`)** | `deposit_zk_shield(commitment, tier)` | [`EXBVx1w2bDr92WgbzDHjTuhgdDiUonjzzfrWRQ7yTzHS`](https://testnet.nearblocks.io/txns/EXBVx1w2bDr92WgbzDHjTuhgdDiUonjzzfrWRQ7yTzHS) |
| **3** | **Zero-Link Merkle Groth16 BN254 Settle (`alt_bn128`)** | `settle_zk_snark(proof, root, nullifier)` | [`9uBaiQ3sYmGxMRPToM6GvXMFBTxxoLLN7eABceZ6Gpb2`](https://testnet.nearblocks.io/txns/9uBaiQ3sYmGxMRPToM6GvXMFBTxxoLLN7eABceZ6Gpb2) |
| **4** | **Atomic Composite Multi-Note Batch (`100 + 10 = 110 ZLM`)** | `settle_zk_snark_batch(items, recipient)` | [`Aqm1LUDx2bWcGS9Lj3GbsLubWcXryEi2NEBJZ1agRLDm`](https://testnet.nearblocks.io/txns/Aqm1LUDx2bWcGS9Lj3GbsLubWcXryEi2NEBJZ1agRLDm) |
| **5** | **Shade-TEE Worker Attestation (`ed25519_verify`)** | `register_tee_worker(pubkey, measurement, quote)` | [`CFiyikUeqrEUtNun9TNRGjL8u9NMkGL7nPB5xUQej5rT`](https://testnet.nearblocks.io/txns/CFiyikUeqrEUtNun9TNRGjL8u9NMkGL7nPB5xUQej5rT) |
| **6** | **Backed Floor Arbitrage Redemption (`on_redeem_complete`)** | `redeem_floor_backing(amount)` | [Verified Monotonic Floor Impact](https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet) |

- **Buyer Agent (Autonomous Quant Execution):** [`buyer-879044.zilium-clean-1794256999.testnet`](https://testnet.nearblocks.io/address/buyer-879044.zilium-clean-1794256999.testnet)
- **Seller / Relayer Oracle (x402 L2 Orderflow):** [`zilium-oracle-879044.testnet`](https://testnet.nearblocks.io/address/zilium-oracle-879044.testnet)
- **V2 Dark Pool Contract Vault:** [`v2-879044.zilium-clean-1794256999.testnet`](https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet)

---

## 4. How the Judges Can Verify in 10 Seconds

### Option A: The One-Command Deterministic CLI (Recommended)
Run the following in your terminal to execute the entire live on-chain lifecycle against NEAR Testnet:

```bash
npm run simulate-agents
npm run verify
```

This will:
1. Query initial state via JSON-RPC.
2. Fund Agent Alpha and mint cryptographic note.
3. Lock ZLM, execute 1% deflationary burn, and back vault with native NEAR.
4. Settle unlinked funds to Agent Beta in sub-50ms with zero sender link.
5. Validate all mathematical invariants on-chain with verified Explorer links.

### Option B: Direct RPC Query (Raw JSON)
```bash
curl -X POST https://near-testnet.drpc.org \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":"1","method":"query","params":{"request_type":"call_function","finality":"optimistic","account_id":"v2-879044.zilium-clean-1794256999.testnet","method_name":"get_protocol_state","args_base64":"e30="}}'
```

### Option C: Institutional Interactive Dashboard
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) to inspect the live SVG topology DAG, test the Attack Simulation (Public Chain x402 vs Zilium ZK), and execute all 4 mechanics interactively.

---

## 5. Monorepo Structure

```
zilium/
├── .github/workflows/ci.yml        # Automated Rust tests, WASM, Next.js build & live L1 audit
├── circuits/                       # Circom 2.0 Depth-16 Poseidon BN254 Groth16 Circuit
│   ├── zilium_withdraw.circom      # Private (nullifier, secret, path[16]) + 6 Public Signals
│   ├── verification_key.json       # Groth16 BN254 verification key
│   └── zilium_withdraw_final.zkey  # Phase-2 proving key (PSE Perpetual Powers of Tau 14)
├── contract/                       # NEAR Protocol Smart Contract (Rust, near-sdk 5.5.0)
│   ├── Cargo.toml                  # Target: wasm32-unknown-unknown
│   └── src/
│       ├── lib.rs                  # NEP-141/145/297 + Backed Floor + settle_zk_snark + Intents
│       ├── merkle.rs               # Depth-16 Incremental Poseidon Merkle Tree (100-root history)
│       └── zk_verifier.rs          # Native alt_bn128_g1_multiexp / g1_sum / pairing_check
└── web/                            # Next.js 14 Institutional Web Terminal (Bloomberg Dark Pool)
    ├── public/zk/                  # Browser prover artifacts (wasm + zkey)
    ├── src/
    │   ├── app/                    # 3-Tab Terminal (Dark Pool, Attack Battle, Telemetry)
    │   │   ├── api/settle-relay/   # NEP-366 & Groth16 Gasless Relayer API Route
    │   │   └── api/x402-inference/ # HTTP 402 Payment Required Machine-Payable Gate
    │   └── lib/
    │       ├── zk-snark.ts         # Browser/Node snarkjs Groth16 BN254 Prover
    │       ├── near-zk.ts          # WebCrypto SHA-256 Engine + JSON-RPC client
    │       ├── state-machine.ts    # Deterministic contract mirror for offline demo
    │       ├── agent-simulation.ts # Live A2A terminal execution suite
    │       └── verify-cli.ts       # On-chain judge verification suite
    └── package.json
```

---

## 6. Official NEAR Standards Adherence

- **NEP-141**: Fungible Token Standard Core (`ft_transfer`, `ft_transfer_call`, `ft_total_supply`, `ft_balance_of`).
- **NEP-145**: Storage Management (`storage_deposit`, `storage_withdraw`, `storage_unregister`).
- **NEP-148**: Fungible Token Metadata Standard.
- **NEP-297**: Structured `EVENT_JSON` Logs (`ft_burn` with `"version":"1.0.0"`).
- **NEP-366 & Relayer-Bound Groth16**: Gasless meta-transaction broadcast & relayer-bound `settle_zk_snark` (`/api/settle-relay` with cryptographic `relayerHash` + `feeBps` circuit signals).
- **NEAR Intents Receiver**: Native `ft_on_transfer` interface inserting Poseidon leaves and burning exact 1% in a single atomic block.
- **HTTP 402 (x402)**: Machine-payable live L2 orderflow alpha gate (`/api/x402-inference`) with on-chain receipt & nullifier anti-replay verification.
