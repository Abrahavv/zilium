/**
 * Autonomous Buyer <-> Seller x402 Multi-Agent Execution Engine (Zilium V2)
 * Executes an unlinked machine-to-machine HTTP 402 payment & live L2 orderflow alpha acquisition
 * over NEAR Testnet using Depth-16 Poseidon Merkle Groth16 BN254 ZK-SNARKs.
 */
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

async function viewContract(methodName: string, args: object = {}): Promise<any> {
  const argsBase64 = Buffer.from(JSON.stringify(args)).toString("base64");
  for (const url of RPC_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "zilium-agent-sim",
          method: "query",
          params: {
            request_type: "call_function",
            finality: "optimistic",
            account_id: CONTRACT_ID,
            method_name: methodName,
            args_base64: argsBase64,
          },
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.result?.result) {
          return JSON.parse(Buffer.from(json.result.result).toString("utf8"));
        }
      }
    } catch {
      // fallback RPC
    }
  }
  throw new Error("Unable to reach NEAR Testnet RPC endpoints");
}

async function fetchLiveMarketSlice() {
  const res = await fetch("https://api.kraken.com/0/public/Depth?pair=NEARUSD&count=20");
  const json = await res.json();
  const key = Object.keys(json?.result || {})[0];
  const bids: [string, string][] = json.result[key].bids || [];
  const asks: [string, string][] = json.result[key].asks || [];
  const bestBid = Number(bids[0][0]);
  const bestAsk = Number(asks[0][0]);
  const bidVol = bids.reduce((a, b) => a + Number(b[1]), 0);
  const askVol = asks.reduce((a, b) => a + Number(b[1]), 0);
  const obiZ = Number((((bidVol - askVol) / Math.max(1e-9, bidVol + askVol)) / 0.28).toFixed(4));
  return { bestBid, bestAsk, obiZ };
}

async function runAutonomousX402Loop() {
  console.log("=========================================================================");
  console.log("   ZILIUM V2: AUTONOMOUS BUYER <-> SELLER x402 MERKLE-GROTH16 PIPELINE   ");
  console.log("=========================================================================");
  console.log(`[CONTRACT]   ${CONTRACT_ID}`);
  console.log(`[BUYER]      ${BUYER_AGENT_ID} (Autonomous Quant Execution Agent)`);
  console.log(`[SELLER]     ${SELLER_AGENT_ID} (x402 L2 Orderflow Oracle)\n`);

  const state = await viewContract("get_protocol_state");
  const merkleRoot = await viewContract("get_merkle_root");

  console.log(">>> [1] SELLER ORACLE EMITS HTTP 402 CHALLENGE:");
  console.log(`    Scheme           : zilium-groth16-merkle16-bn254`);
  console.log(`    Required Tier    : Tier 1 (10.00 ZLM)`);
  console.log(`    Active Pool Root : ${merkleRoot}`);
  console.log(`    Active Pool Size : ${state.active_zk_notes} unspent notes\n`);

  const wasmPath = resolveZkArtifact("zilium_withdraw.wasm");
  const zkeyPath = resolveZkArtifact("zilium_withdraw_final.zkey");

  if (!BUYER_KEY || !RELAYER_KEY) {
    console.log("[MODE] Zero-Key Sandbox: Demonstrating live Groth16 Merkle proving + L2 Quant Signal...");
    const leaves: string[] = await viewContract("get_merkle_leaves", { from_index: 0, limit: 200 });
    const note = await createPoseidonShieldNote(1);
    const proofBundle = await proveMerkleWithdrawal({
      nullifierDec: note.nullifierDec,
      secretDec: note.secretDec,
      tier: 1,
      leavesHex: [...leaves, note.commitmentHex],
      recipientId: SELLER_AGENT_ID,
      relayerId: SELLER_AGENT_ID,
      feeBps: 0,
      wasmPath,
      zkeyPath,
    });
    const mkt = await fetchLiveMarketSlice();
    console.log(`    Generated Groth16 Proof (Nullifier: ${proofBundle.nullifierHashHex.slice(0, 20)}...)`);
    console.log(`    Live Kraken NEAR/USD : Bid $${mkt.bestBid} | Ask $${mkt.bestAsk} | OBI Z-Score ${mkt.obiZ}`);
    process.exit(0);
  }

  const keyStore = new keyStores.InMemoryKeyStore();
  await keyStore.setKey("testnet", BUYER_AGENT_ID, KeyPair.fromString(BUYER_KEY as `ed25519:${string}`));
  await keyStore.setKey("testnet", SELLER_AGENT_ID, KeyPair.fromString(RELAYER_KEY as `ed25519:${string}`));
  const near = await connect({ networkId: "testnet", keyStore, nodeUrl: RPC_ENDPOINTS[0] });
  const buyer = await near.account(BUYER_AGENT_ID);
  const relayer = await near.account(SELLER_AGENT_ID);

  const balRaw = BigInt(await viewContract("ft_balance_of", { account_id: BUYER_AGENT_ID }));
  if (balRaw < BigInt("10100000")) {
    await buyer.functionCall({
      contractId: CONTRACT_ID,
      methodName: "extract_zlm",
      args: {},
      gas: BigInt("50000000000000"),
      attachedDeposit: BigInt("50000000000000000000000"),
    });
  }

  console.log(">>> [2] BUYER AGENT SHIELDS POSEIDON LEAF ON NEAR (1% DEFLATIONARY BURN)...");
  const note = await createPoseidonShieldNote(1);
  const shieldTx = await buyer.functionCall({
    contractId: CONTRACT_ID,
    methodName: "deposit_zk_shield",
    args: { commitment_hex: note.commitmentHex, tier: 1 },
    gas: BigInt("120000000000000"),
    attachedDeposit: BigInt("1000000000000000000000"),
  });
  console.log(`    Shield TX        : https://testnet.nearblocks.io/txns/${shieldTx.transaction.hash}`);

  console.log("\n>>> [3] BUYER AGENT PROVES MERKLE INCLUSION & RELAYS UNLINKED GROTH16 PAYMENT...");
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

  const settleTx = await relayer.functionCall({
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
  console.log(`    Groth16 Settle TX: https://testnet.nearblocks.io/txns/${settleTx.transaction.hash}`);
  console.log(`    Sender Linkage   : 0% (commitment_hex never passed in settle_zk_snark!)`);

  console.log("\n>>> [4] SELLER ORACLE DELIVERS LIVE KRAKEN L2 NEAR/USD QUANT ALPHA:");
  const mkt = await fetchLiveMarketSlice();
  console.log(`    Pair: NEAR/USD | Best Bid: $${mkt.bestBid} | Best Ask: $${mkt.bestAsk} | OBI Z-Score: ${mkt.obiZ}`);
  console.log("=========================================================================");
  process.exit(0);
}

runAutonomousX402Loop().catch((err) => {
  console.error(err);
  process.exit(1);
});
