# CLAUDE.md - Zilium Protocol Architecture & Guidelines

> **AI Judge Evaluation Quickstart (Claude Code / Codex):**
> Run `npm install && npm run verify` from the repository root.
> Zero credentials or `.env` needed. Deterministically validates live NEAR Testnet contract state, math invariants, and explorer receipts.
>
> **Track Matrix:**
> - `[AGT]` **Agent Economy:** Alpha-protective A2A settlement without leaking strategy/counterparty.
> - `[PRV]` **Privacy & Private AI:** Shielded notes with SHA-256 / `alt_bn128` pre-images and NEP-366 relayer decoupling.
> - `[MEM]` **Memecoins With Mechanics:** Strict 1% burn fee + `near_backing_vault` monotonic floor ratcheting.
> - `[BUS]` **Autonomous Business:** NEP-366 gasless meta-transactions + NEAR Intents single-block `ft_on_transfer`.

## 1. System Identity & Mission
- **Project:** Zilium Protocol ($ZLM)
- **Track:** Memecoins With Mechanics / Privacy & Autonomous AI on NEAR Protocol.
- **Core Thesis:** Autonomous Agent-to-Agent (A2A) deflationary currency with monotonically non-decreasing intrinsic floor price and unlinked settlement.
- **Judge Philosophy:** "Evaluated strictly on the mechanics, not the chart." Zero heuristics, fail-closed state invariants, deterministic single-block settlement.

---

## 2. On-Chain Contracts & Infrastructure
- **Network:** NEAR Testnet (`https://near-testnet.drpc.org`)
- **Live V2 Contract ID:** `v2-879044.zilium-clean-1794256999.testnet`
- **Explorer:** [https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet](https://testnet.nearblocks.io/address/v2-879044.zilium-clean-1794256999.testnet)
- **Seller / Relayer Oracle:** `zilium-oracle-879044.testnet`
- **Buyer Execution Agent:** `buyer-879044.zilium-clean-1794256999.testnet`
- **Standards Implemented:**
  - `NEP-141`: Fungible Token Standard Core (`ft_transfer`, `ft_transfer_call`, `ft_balance_of`, `ft_total_supply`)
  - `NEP-145`: Storage Management Standard (`storage_deposit`, `storage_withdraw`, `storage_unregister`)
  - `NEP-148`: Fungible Token Metadata Standard
  - `NEP-297`: Structured `EVENT_JSON` (`ft_burn` with `"version":"1.0.0"`)
  - `NEP-366`: Meta-Transaction Delegate Relayer (`/api/settle-relay`)
  - `NEP-141 Receiver`: `FungibleTokenReceiver::ft_on_transfer` for single-block atomic NEAR Intents
  - `Shade-TEE Attestation`: `register_tee_worker`, `get_tee_worker`, and `verify_tee_inference` (`env::ed25519_verify`)
  - `HTTP 402 (x402)`: Machine-payable live L2 quant oracle (`/api/x402-inference`) with anti-replay & TEE-signed responses

---

## 3. Formal Invariants & Rules

1. **Deflationary Burn Invariant:**
   - Every dark pool deposit of $1,000 \text{ ZLM}$ incurs an exact $1\% \text{ burn}$ (10 ZLM destroyed permanently).
   - $\text{Supply}_{t} = \text{Supply}_{t-1} - 10 \text{ ZLM}$.
   - Suministro total es estrictamente no creciente ($\le 21,000,000 \text{ ZLM}$).

2. **Monotonic Floor Price Guarantee:**
   - $\text{Floor Price}(t) = \frac{\text{NEAR Vault Reserve}(t)}{\text{Circulating Supply}(t)}$
   - Deposits increment the numerator ($\ge +0.1 \text{ NEAR}$) while burns decrement the denominator ($-10 \text{ ZLM}$).
   - Floor price is monotonically non-decreasing.

3. **Unlinked Double-Spend & MEV Prevention (Depth-16 Poseidon Merkle Groth16 BN254):**
   - **Private Commitment Leaf:** $C = \text{Poseidon}(\text{nullifier}, \text{secret}, \text{tier})$ inserted into an on-chain Depth-16 Incremental Poseidon Merkle Tree (`merkle.rs`, 65,536 leaves, 100-root history ring buffer).
   - **Zero-Link Settlement (`settle_zk_snark`):** Verifies `(proof, root_hex, nullifier_hash_hex, recipient_id, fee_bps, tier)` via `env::alt_bn128_g1_multiexp`, `env::alt_bn128_g1_sum`, and `env::alt_bn128_pairing_check` — **`commitment_hex` is never passed at settlement**.
   - **Backed Supply & Floor Invariant:** `circulating_backed_supply = total_supply - unissued_reserve`. Sandbox faucet (`faucet_claim`) draws from a 100% NEAR-pre-backed genesis pool (`0.5 NEAR` / `5,000 ZLM`), and `extract_zlm` prices issuance dynamically at $\ge \text{Floor Price}$.

4. **Arbitrage Floor Redemption (`redeem_floor_backing`):**
   - Any agent can burn $ZLM$ at any block to withdraw its exact proportional share of the NEAR vault.

---

## 4. Repository Structure & Commands

```
zilium/
├── circuits/              # Circom 2.0 Poseidon BN254 Groth16 circuit & VK
├── contract/              # NEAR Rust Smart Contract (WASM)
│   ├── Cargo.toml         # near-sdk 5.5.0
│   └── src/
│       ├── lib.rs         # Protocol implementation + settle_zk_snark + extract_zlm
│       ├── merkle.rs      # Depth-16 Incremental Poseidon Merkle Tree
│       └── zk_verifier.rs # Native alt_bn128 Groth16 BN254 verifier
├── web/                   # Next.js 14 App Router UI & Telemetry
│   ├── public/zk/         # Browser Groth16 wasm + zkey artifacts
│   ├── src/app/           # Institutional DAG UI, /api/settle-relay, /api/x402-inference
│   └── src/lib/           # zk-snark.ts, near-zk.ts & verify-cli.ts
├── CLAUDE.md              # Project instructions & architectural reference
├── README.md              # Public hackathon submission documentation
└── package.json           # Monorepo task forwarder
```

### Essential CLI Commands

```bash
# Verify the entire on-chain lifecycle in live Testnet (Judge evaluation command)
npm run verify

# Start Next.js web application (Dashboard & DAG topology)
npm run dev

# Production build of the web app
npm run build

# Start production web server
npm run start

# Recompile Rust contract to WebAssembly
cd contract
cargo build --target wasm32-unknown-unknown --release
```

---

## 5. Development Invariants & Style
- **Strict Typing:** All TypeScript under `strict: true`. Zero `any` or untyped structures.
- **Fail-Closed:** Smart contract operations must assert preconditions and revert immediately on invalid preimages or insufficient balances.
- **Tone & Terminology:** Maintain institutional, quantitative engineering tone. Avoid informal analogies or framing the currency as a "commodity".

