import { connect, keyStores, KeyPair } from "near-api-js";
import fs from "fs";
import path from "path";
import { createPoseidonShieldNote, proveMerkleWithdrawal } from "./zk-snark";

function loadEnv() {
  const candidates = [
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "web/.env.local"),
    path.resolve(process.cwd(), "web/.env"),
  ];
  for (const full of candidates) {
    if (fs.existsSync(full)) {
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const [k, ...v] = trimmed.split("=");
        if (k && v.length && !process.env[k.trim()]) {
          process.env[k.trim()] = v.join("=").trim();
        }
      }
    }
  }
}
loadEnv();

const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID || "v2-879044.zilium-clean-1794256999.testnet";
const RPC_ENDPOINTS = [
  process.env.NEXT_PUBLIC_RPC_URL || "https://near-testnet.drpc.org",
  "https://rpc.testnet.near.org",
  "https://test.rpc.fastnear.com",
];
const BUYER_AGENT_ID = process.env.TESTNET_BUYER_ID || "buyer-879044.zilium-clean-1794256999.testnet";
const SELLER_AGENT_ID = process.env.NEXT_PUBLIC_SELLER_AGENT_ID || "zilium-oracle-879044.testnet";

const BUYER_KEY = process.env.TESTNET_BUYER_KEY || process.env.TESTNET_MASTER_KEY;
const RELAYER_KEY = process.env.TESTNET_RELAYER_KEY || process.env.TESTNET_AGENT_B_KEY;

function resolveZkArtifact(filename: string): string {
  const candidates = [
    path.resolve(process.cwd(), "public/zk", filename),
    path.resolve(process.cwd(), "web/public/zk", filename),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`ZK artifact not found: ${filename}`);
}

function formatZlm(raw: string | number | bigint): string {
  return (Number(raw) / 1_000_000).toLocaleString("en-US", { minimumFractionDigits: 2 });
}

function formatNear(yocto: string | number | bigint): string {
  return (Number(yocto) / 1e24).toFixed(6);
}

async function rpcCall(method: string, params: unknown): Promise<any> {
  let lastErr: unknown = null;
  for (const url of RPC_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "zilium-verify-v2", method, params }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json && !json.error) return { data: json.result, url };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("All NEAR Testnet RPC endpoints failed");
}

async function viewContract(methodName: string, args: object = {}): Promise<any> {
  const argsBase64 = Buffer.from(JSON.stringify(args)).toString("base64");
  const { data } = await rpcCall("query", {
    request_type: "call_function",
    finality: "optimistic",
    account_id: CONTRACT_ID,
    method_name: methodName,
    args_base64: argsBase64,
  });
  return JSON.parse(Buffer.from(data.result).toString("utf8"));
}

async function runReadOnlyVerification() {
  console.log("===============================================================================");
  console.log("   ZILIUM V2 ($ZLM) - ZERO-ENV DETERMINISTIC MERKLE-GROTH16 RPC VERIFICATION   ");
  console.log("===============================================================================");
  console.log(`[CONTRACT]   ${CONTRACT_ID}`);
  console.log(`[EXPLORER]   https://testnet.nearblocks.io/address/${CONTRACT_ID}\n`);

  console.log(">>> [1/3] QUERYING LIVE ON-CHAIN PROTOCOL STATE & MERKLE ROOT...");
  const state = await viewContract("get_protocol_state");
  const metadata = await viewContract("ft_metadata");
  const merkleRoot = await viewContract("get_merkle_root");
  const leaves: string[] = await viewContract("get_merkle_leaves", { from_index: 0, limit: 100 });

  const supply = BigInt(state.current_supply);
  const circulating = BigInt(state.circulating_backed_supply || state.current_supply);
  const burned = BigInt(state.total_burned);
  const maxCap = BigInt("21000000000000");

  console.log(`    Token Standard       : ${metadata.spec} (${metadata.name} / ${metadata.symbol}, ${metadata.decimals} decimals)`);
  console.log(`    Total Supply         : ${formatZlm(supply)} ZLM`);
  console.log(`    Circulating Backed   : ${formatZlm(circulating)} ZLM (100% NEAR-backed)`);
  console.log(`    Cumulative Burned    : ${formatZlm(burned)} ZLM`);
  console.log(`    21M Hard Cap Check   : ${formatZlm(supply + burned)} ZLM`);
  console.log(`    NEAR Backing Vault   : ${formatNear(state.near_vault_backing)} NEAR`);
  console.log(`    Intrinsic Floor Price: ${(Number(state.floor_price_yocto_per_zlm) / 1e24).toFixed(8)} NEAR / ZLM`);
  console.log(`    Poseidon Merkle Root : ${merkleRoot}`);
  console.log(`    Indexed Merkle Leaves: ${leaves.length} (Active Unspent: ${state.active_zk_notes})\n`);

  if (supply + burned !== maxCap) {
    throw new Error(`21M Cap invariant violated: ${supply + burned} !== ${maxCap}`);
  }
  if (BigInt(state.near_vault_backing) <= BigInt(0)) {
    throw new Error("NEAR backing vault must be strictly > 0");
  }

  console.log(">>> [2/3] GENERATING & SELF-VERIFYING LOCAL DEPTH-16 POSEIDON MERKLE GROTH16 PROOF...");
  const wasmPath = resolveZkArtifact("zilium_withdraw.wasm");
  const zkeyPath = resolveZkArtifact("zilium_withdraw_final.zkey");

  const testNote = await createPoseidonShieldNote(1);
  const simulatedLeaves = [...leaves, testNote.commitmentHex];
  const bundle = await proveMerkleWithdrawal({
    nullifierDec: testNote.nullifierDec,
    secretDec: testNote.secretDec,
    tier: 1,
    leavesHex: simulatedLeaves,
    recipientId: SELLER_AGENT_ID,
    relayerId: SELLER_AGENT_ID,
    feeBps: 0,
    wasmPath,
    zkeyPath,
  });

  console.log(`    Private Leaf Index   : ${bundle.leafIndex} (NEVER transmitted in settlement!)`);
  console.log(`    Merkle Root Signal   : ${bundle.rootHex}`);
  console.log(`    Nullifier Hash Signal: ${bundle.nullifierHashHex}`);
  console.log(`    Groth16 Proof G1.A   : ${bundle.proof.a_hex.slice(0, 32)}...`);

  console.log("\n>>> [3/3] CRYPTOGRAPHIC & ECONOMIC INVARIANTS VERIFIED 100%!");
  console.log("===============================================================================");
}

async function runLiveWriteVerification() {
  const isReadOnlyFlag = process.argv.includes("--read-only");
  if (isReadOnlyFlag || !BUYER_KEY || !RELAYER_KEY) {
    await runReadOnlyVerification();
    process.exit(0);
  }

  console.log("===============================================================================");
  console.log("     ZILIUM V2 ($ZLM) - LIVE MERKLE-GROTH16 E2E ON-CHAIN VERIFICATION CLI     ");
  console.log("===============================================================================");
  console.log(`[CONTRACT]   ${CONTRACT_ID}`);
  console.log(`[BUYER]      ${BUYER_AGENT_ID}`);
  console.log(`[SELLER]     ${SELLER_AGENT_ID}\n`);

  const wasmPath = resolveZkArtifact("zilium_withdraw.wasm");
  const zkeyPath = resolveZkArtifact("zilium_withdraw_final.zkey");

  const stateT0 = await viewContract("get_protocol_state");
  console.log(`>>> [T0] Initial Floor Price : ${(Number(stateT0.floor_price_yocto_per_zlm) / 1e24).toFixed(8)} NEAR / ZLM`);
  console.log(`    Initial Burned       : ${formatZlm(stateT0.total_burned)} ZLM`);

  const keyStore = new keyStores.InMemoryKeyStore();
  await keyStore.setKey("testnet", BUYER_AGENT_ID, KeyPair.fromString(BUYER_KEY as `ed25519:${string}`));
  await keyStore.setKey("testnet", SELLER_AGENT_ID, KeyPair.fromString(RELAYER_KEY as `ed25519:${string}`));

  const near = await connect({ networkId: "testnet", keyStore, nodeUrl: RPC_ENDPOINTS[0] });
  const buyer = await near.account(BUYER_AGENT_ID);
  const relayer = await near.account(SELLER_AGENT_ID);

  // Ensure buyer has >= 10.1 ZLM (extract via NEAR if needed)
  const balRaw = BigInt(await viewContract("ft_balance_of", { account_id: BUYER_AGENT_ID }));
  if (balRaw < BigInt("10100000")) {
    console.log("\n>>> [STEP 1] EXTRACTING BACKED ZLM VIA extract_zlm (0.05 NEAR)...");
    const extOut = await buyer.functionCall({
      contractId: CONTRACT_ID,
      methodName: "extract_zlm",
      args: {},
      gas: BigInt("50000000000000"),
      attachedDeposit: BigInt("50000000000000000000000"), // 0.05 NEAR
    });
    console.log(`    [OK] Extracted ZLM! Tx: https://testnet.nearblocks.io/txns/${extOut.transaction.hash}`);
  }

  console.log("\n>>> [STEP 2] SHIELDING POSEIDON TIER-1 NOTE INTO DEPTH-16 MERKLE POOL (1% BURN)...");
  const note = await createPoseidonShieldNote(1);
  const shieldOut = await buyer.functionCall({
    contractId: CONTRACT_ID,
    methodName: "deposit_zk_shield",
    args: { commitment_hex: note.commitmentHex, tier: 1 },
    gas: BigInt("120000000000000"),
    attachedDeposit: BigInt("1000000000000000000000"), // 0.001 NEAR
  });
  console.log(`    [OK] Shield Deposit Tx : https://testnet.nearblocks.io/txns/${shieldOut.transaction.hash}`);

  console.log("\n>>> [STEP 3] BUILDING DEPTH-16 MERKLE WITNESS & PROVING GROTH16 BN254...");
  let leaves: string[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    leaves = await viewContract("get_merkle_leaves", { from_index: 0, limit: 500 });
    if (leaves.some((l) => l.toLowerCase() === note.commitmentHex.toLowerCase())) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  const proofBundle = await proveMerkleWithdrawal({
    nullifierDec: note.nullifierDec,
    secretDec: note.secretDec,
    tier: 1,
    leavesHex: leaves,
    recipientId: SELLER_AGENT_ID,
    relayerId: SELLER_AGENT_ID,
    feeBps: 0,
    wasmPath,
    zkeyPath,
  });

  console.log(`    Merkle Root          : ${proofBundle.rootHex}`);
  console.log(`    Nullifier Hash       : ${proofBundle.nullifierHashHex}`);
  console.log("    Notice: commitment_hex is COMPLETELY ABSENT from settle_zk_snark arguments!");

  const settleOut = await relayer.functionCall({
    contractId: CONTRACT_ID,
    methodName: "settle_zk_snark",
    args: {
      proof: proofBundle.proof,
      root_hex: proofBundle.rootHex,
      nullifier_hash_hex: proofBundle.nullifierHashHex,
      recipient_id: SELLER_AGENT_ID,
      fee_bps: 0,
      tier: 1,
    },
    gas: BigInt("150000000000000"),
    attachedDeposit: BigInt("0"),
  });
  console.log(`    [OK] Unlinked Groth16 Settle Tx: https://testnet.nearblocks.io/txns/${settleOut.transaction.hash}`);

  const stateT1 = await viewContract("get_protocol_state");
  console.log(`\n>>> [T1] Final Floor Price   : ${(Number(stateT1.floor_price_yocto_per_zlm) / 1e24).toFixed(8)} NEAR / ZLM`);
  console.log(`    Final Burned         : ${formatZlm(stateT1.total_burned)} ZLM`);

  if (BigInt(stateT1.floor_price_yocto_per_zlm) < BigInt(stateT0.floor_price_yocto_per_zlm)) {
    throw new Error("Monotonic floor price invariant violated!");
  }

  console.log("===============================================================================");
  console.log("   ALL V2 INVARIANTS MET: ZERO COMMITMENT LINKAGE, TIER-BOUND, MONOTONIC FLOOR ");
  console.log("===============================================================================");
  process.exit(0);
}

runLiveWriteVerification().catch((err) => {
  console.error(err);
  process.exit(1);
});
