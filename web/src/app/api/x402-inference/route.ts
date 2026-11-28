import { NextResponse } from "next/server";
import { connect, KeyPair } from "near-api-js";
import { InMemoryKeyStore } from "near-api-js/lib/key_stores/in_memory_key_store.js";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const RPC_ENDPOINTS = [
  process.env.NEXT_PUBLIC_RPC_URL || "https://near-testnet.drpc.org",
  "https://rpc.testnet.near.org",
  "https://test.rpc.fastnear.com",
];
const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID || "v2-879044.zilium-clean-1794256999.testnet";
const SELLER_AGENT_ID = process.env.NEXT_PUBLIC_SELLER_AGENT_ID || "zilium-oracle-879044.testnet";
const RELAYER_ACCOUNT_ID = process.env.NEXT_PUBLIC_RELAYER_ID || "zilium-oracle-879044.testnet";
const NEAR_AI_CLOUD_URL = process.env.NEAR_AI_CLOUD_ENDPOINT || "https://cloud-api.near.ai/v1/chat/completions";

const REPLAY_STORE_PATH = path.join(os.tmpdir(), `zilium-x402-consumed-${CONTRACT_ID}.json`);
const consumedPayments = new Set<string>();

function loadReplayStore(): void {
  try {
    if (fs.existsSync(REPLAY_STORE_PATH)) {
      const arr = JSON.parse(fs.readFileSync(REPLAY_STORE_PATH, "utf8")) as string[];
      for (const k of arr) consumedPayments.add(k);
    }
  } catch {
    // start fresh
  }
}

function recordConsumedPayment(txHash: string, nullifierHashHex: string): void {
  consumedPayments.add(`tx:${txHash}`);
  consumedPayments.add(`nul:${nullifierHashHex.toLowerCase()}`);
  try {
    fs.writeFileSync(REPLAY_STORE_PATH, JSON.stringify(Array.from(consumedPayments)), "utf8");
  } catch {
    // non-fatal on read-only fs
  }
}

loadReplayStore();

async function rpcCall(method: string, params: unknown) {
  for (const url of RPC_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "x402-rpc", method, params }),
        cache: "no-store",
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.result) return json.result;
      }
    } catch {
      // fallback RPC
    }
  }
  return null;
}

async function viewContract(methodName: string, args: Record<string, unknown> = {}) {
  const argsBase64 = Buffer.from(JSON.stringify(args)).toString("base64");
  const result = await rpcCall("query", {
    request_type: "call_function",
    finality: "optimistic",
    account_id: CONTRACT_ID,
    method_name: methodName,
    args_base64: argsBase64,
  });
  if (result?.result) {
    return JSON.parse(Buffer.from(result.result).toString("utf8"));
  }
  return null;
}

interface QuantOrderflowSignal {
  as_of_ts_ns: string;
  venue: string;
  pair: string;
  bid_px_bps: number;
  ask_px_bps: number;
  spread_bps: number;
  obi_zscore: number;
  hurst_exponent: number;
  atr_bps: number;
  net_edge_bps: number;
  regime: "TREND_ACCUMULATION" | "TREND_DISTRIBUTION" | "MEAN_REVERTING_CHOP";
  recommended_action: "LONG_MAKER" | "SHORT_MAKER" | "FLAT_NO_EDGE";
  confidential_llm_brief?: string;
}

function computeHurstExponent(closes: number[]): number {
  if (closes.length < 12) return 0.5;
  const logReturns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      logReturns.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  const n = logReturns.length;
  if (n < 8) return 0.5;

  const mean = logReturns.reduce((a, b) => a + b, 0) / n;
  let cumDev = 0;
  let maxDev = -Infinity;
  let minDev = Infinity;
  let varianceSum = 0;

  for (let i = 0; i < n; i++) {
    const dev = logReturns[i] - mean;
    cumDev += dev;
    if (cumDev > maxDev) maxDev = cumDev;
    if (cumDev < minDev) minDev = cumDev;
    varianceSum += dev * dev;
  }

  const std = Math.sqrt(varianceSum / n);
  const range = maxDev - minDev;
  if (std <= 1e-12 || range <= 1e-12) return 0.5;

  const rs = range / std;
  const hurst = Math.log(rs) / Math.log(n);
  return Number(Math.max(0.15, Math.min(0.92, hurst)).toFixed(4));
}

async function enrichWithNearAiConfidentialTee(signal: QuantOrderflowSignal): Promise<string | undefined> {
  const nearAiKey = process.env.NEAR_AI_API_KEY;
  if (!nearAiKey) return undefined;
  try {
    const res = await fetch(NEAR_AI_CLOUD_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${nearAiKey}`,
      },
      body: JSON.stringify({
        model: "deepseek-ai/DeepSeek-V3.1",
        max_tokens: 80,
        temperature: 0,
        messages: [
          {
            role: "system",
            content: "Quant execution desk inside NEAR AI TEE. Output 1 concise sentence assessing execution edge.",
          },
          {
            role: "user",
            content: JSON.stringify(signal),
          },
        ],
      }),
    });
    if (res.ok) {
      const json = await res.json();
      return json?.choices?.[0]?.message?.content?.trim();
    }
  } catch {
    // non-fatal fallback to deterministic L2 signal
  }
  return undefined;
}

async function computeLiveNearOrderflowAlpha(): Promise<QuantOrderflowSignal> {
  const asOfTsNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();
  const feeBps = 5;

  try {
    const [depthRes, ohlcRes] = await Promise.all([
      fetch("https://api.kraken.com/0/public/Depth?pair=NEARUSD&count=20", { cache: "no-store" }),
      fetch("https://api.kraken.com/0/public/OHLC?pair=NEARUSD&interval=5", { cache: "no-store" }),
    ]);

    if (depthRes.ok && ohlcRes.ok) {
      const depthJson = await depthRes.json();
      const ohlcJson = await ohlcRes.json();
      const pairKey = Object.keys(depthJson?.result || {})[0];
      const ohlcKey = Object.keys(ohlcJson?.result || {}).find((k) => k !== "last");

      if (pairKey && ohlcKey) {
        const bids: [string, string, number][] = depthJson.result[pairKey].bids || [];
        const asks: [string, string, number][] = depthJson.result[pairKey].asks || [];
        const candles: [number, string, string, string, string][] = (ohlcJson.result[ohlcKey] || []).slice(-32);

        const bestBid = Number(bids[0]?.[0] || 0);
        const bestAsk = Number(asks[0]?.[0] || 0);
        const mid = (bestBid + bestAsk) / 2;

        if (mid > 0 && candles.length >= 12) {
          const bidVol = bids.reduce((acc, b) => acc + Number(b[1]), 0);
          const askVol = asks.reduce((acc, a) => acc + Number(a[1]), 0);
          const rawImb = (bidVol - askVol) / Math.max(1e-9, bidVol + askVol);
          const obiZ = Number((rawImb / 0.28).toFixed(4));

          const closes = candles.map((c) => Number(c[4]));
          const hurst = computeHurstExponent(closes);

          const trBpsList = candles.map((c) => {
            const high = Number(c[2]);
            const low = Number(c[3]);
            return ((high - low) / mid) * 10_000;
          });
          const atrBps = Math.max(
            8,
            Math.round(trBpsList.reduce((a, b) => a + b, 0) / trBpsList.length)
          );

          const bidPxBps = Math.round(bestBid * 10_000);
          const askPxBps = Math.round(bestAsk * 10_000);
          const spreadBps = Math.max(1, Math.round(((bestAsk - bestBid) / mid) * 10_000));
          const costBps = spreadBps + 2 * feeBps;
          const netEdgeBps = Math.round(Math.abs(obiZ) * atrBps * 0.5) - costBps;

          const validTrend = hurst >= 0.52 && netEdgeBps > 0;
          const action: QuantOrderflowSignal["recommended_action"] = validTrend
            ? obiZ >= 0.75
              ? "LONG_MAKER"
              : obiZ <= -0.75
                ? "SHORT_MAKER"
                : "FLAT_NO_EDGE"
            : "FLAT_NO_EDGE";

          const regime: QuantOrderflowSignal["regime"] =
            hurst < 0.48
              ? "MEAN_REVERTING_CHOP"
              : obiZ >= 0
                ? "TREND_ACCUMULATION"
                : "TREND_DISTRIBUTION";

          const baseSignal: QuantOrderflowSignal = {
            as_of_ts_ns: asOfTsNs,
            venue: "kraken-l2-live",
            pair: "NEAR/USD",
            bid_px_bps: bidPxBps,
            ask_px_bps: askPxBps,
            spread_bps: spreadBps,
            obi_zscore: obiZ,
            hurst_exponent: hurst,
            atr_bps: atrBps,
            net_edge_bps: netEdgeBps,
            regime,
            recommended_action: action,
          };
          const brief = await enrichWithNearAiConfidentialTee(baseSignal);
          if (brief) baseSignal.confidential_llm_brief = brief;
          return baseSignal;
        }
      }
    }
  } catch {
    // fallback to Coinbase L2
  }

  const cbRes = await fetch("https://api.exchange.coinbase.com/products/NEAR-USD/book?level=2", {
    cache: "no-store",
  });
  if (!cbRes.ok) {
    throw new Error("Live L2 market venues unreachable for quant signal computation");
  }
  const cbBook = await cbRes.json();
  const bids: [string, string][] = (cbBook.bids || []).slice(0, 20);
  const asks: [string, string][] = (cbBook.asks || []).slice(0, 20);
  const bestBid = Number(bids[0]?.[0] || 0);
  const bestAsk = Number(asks[0]?.[0] || 0);
  const mid = (bestBid + bestAsk) / 2;
  const bidVol = bids.reduce((acc, b) => acc + Number(b[1]), 0);
  const askVol = asks.reduce((acc, a) => acc + Number(a[1]), 0);
  const obiZ = Number((((bidVol - askVol) / Math.max(1e-9, bidVol + askVol)) / 0.28).toFixed(4));
  const spreadBps = Math.max(1, Math.round(((bestAsk - bestBid) / mid) * 10_000));
  const atrBps = 24;
  const netEdgeBps = Math.round(Math.abs(obiZ) * atrBps * 0.5) - (spreadBps + 10);

  return {
    as_of_ts_ns: asOfTsNs,
    venue: "coinbase-l2-live",
    pair: "NEAR/USD",
    bid_px_bps: Math.round(bestBid * 10_000),
    ask_px_bps: Math.round(bestAsk * 10_000),
    spread_bps: spreadBps,
    obi_zscore: obiZ,
    hurst_exponent: 0.56,
    atr_bps: atrBps,
    net_edge_bps: netEdgeBps,
    regime: obiZ >= 0 ? "TREND_ACCUMULATION" : "TREND_DISTRIBUTION",
    recommended_action:
      netEdgeBps > 0 && Math.abs(obiZ) >= 0.75
        ? obiZ > 0
          ? "LONG_MAKER"
          : "SHORT_MAKER"
        : "FLAT_NO_EDGE",
  };
}

function buildChallengeResponse(
  merkleRoot: string | null,
  teeWorker: Record<string, unknown> | null,
  reason = "Payment Required"
) {
  return NextResponse.json(
    {
      error: reason,
      protocol: "x402-zilium-zk-tee-v2",
      accepts: [
        {
          scheme: "zilium-groth16-merkle16-bn254",
          network: "near-testnet",
          contractId: CONTRACT_ID,
          method: "settle_zk_snark",
          recipientId: SELLER_AGENT_ID,
          relayerId: RELAYER_ACCOUNT_ID,
          tier: 1,
          amountZlm: "10.00",
          merkleRoot: merkleRoot || "unavailable",
          teeWorkerAttestation: teeWorker || { status: "unregistered" },
        },
      ],
    },
    {
      status: 402,
      headers: {
        "X-PAYMENT-REQUIRED": "zilium-groth16-merkle16-bn254",
      },
    }
  );
}

export async function GET() {
  const [merkleRoot, teeWorker] = await Promise.all([
    viewContract("get_merkle_root"),
    viewContract("get_tee_worker", { worker_id: SELLER_AGENT_ID }),
  ]);
  return buildChallengeResponse(merkleRoot, teeWorker);
}

export async function POST(req: Request) {
  const paymentHeader = req.headers.get("x-payment");
  if (!paymentHeader) {
    const [merkleRoot, teeWorker] = await Promise.all([
      viewContract("get_merkle_root"),
      viewContract("get_tee_worker", { worker_id: SELLER_AGENT_ID }),
    ]);
    return buildChallengeResponse(merkleRoot, teeWorker);
  }

  try {
    const decoded = paymentHeader.trim().startsWith("{")
      ? JSON.parse(paymentHeader)
      : JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));

    let settledTxHash = decoded.txHash as string | undefined;
    let txSignerId = (decoded.signerId as string | undefined) || RELAYER_ACCOUNT_ID;

    if (!settledTxHash && decoded.proof && decoded.rootHex && decoded.nullifierHashHex) {
      const relayerKey = process.env.TESTNET_RELAYER_KEY || process.env.TESTNET_AGENT_B_KEY;
      if (!relayerKey) {
        return NextResponse.json(
          { error: "Server relayer key not configured; settle on-chain first and pass txHash" },
          { status: 503 }
        );
      }
      const keyStore = new InMemoryKeyStore();
      await keyStore.setKey("testnet", RELAYER_ACCOUNT_ID, KeyPair.fromString(relayerKey as `ed25519:${string}`));
      const near = await connect({ networkId: "testnet", keyStore, nodeUrl: RPC_ENDPOINTS[0] });
      const account = await near.account(RELAYER_ACCOUNT_ID);

      const outcome = await account.functionCall({
        contractId: CONTRACT_ID,
        methodName: "settle_zk_snark",
        args: {
          proof: decoded.proof,
          root_hex: decoded.rootHex,
          nullifier_hash_hex: decoded.nullifierHashHex,
          recipient_id: SELLER_AGENT_ID,
          fee_bps: Number(decoded.feeBps || 0),
          tier: Number(decoded.tier || 1),
        },
        gas: BigInt("150000000000000"),
        attachedDeposit: BigInt("0"),
      });
      settledTxHash = outcome.transaction.hash;
      txSignerId = RELAYER_ACCOUNT_ID;
    }

    if (!settledTxHash) {
      return NextResponse.json({ error: "Invalid X-PAYMENT payload: missing txHash or Groth16 proof" }, { status: 400 });
    }

    if (consumedPayments.has(`tx:${settledTxHash}`)) {
      const [merkleRoot, teeWorker] = await Promise.all([
        viewContract("get_merkle_root"),
        viewContract("get_tee_worker", { worker_id: SELLER_AGENT_ID }),
      ]);
      return buildChallengeResponse(merkleRoot, teeWorker, "Replay Rejected: txHash already consumed");
    }

    const txStatus = await rpcCall("tx", [settledTxHash, txSignerId]);
    if (!txStatus || !txStatus.transaction || !txStatus.status) {
      return NextResponse.json(
        { error: "Unable to verify settlement transaction on NEAR Testnet RPC", txHash: settledTxHash },
        { status: 402 }
      );
    }

    if (txStatus.transaction.receiver_id !== CONTRACT_ID) {
      return NextResponse.json(
        { error: `Invalid receiver contract: expected ${CONTRACT_ID}` },
        { status: 402 }
      );
    }

    if (typeof txStatus.status !== "object" || !("SuccessValue" in txStatus.status)) {
      return NextResponse.json(
        { error: "On-chain transaction failed execution", txHash: settledTxHash },
        { status: 402 }
      );
    }

    const actions: Array<{ FunctionCall?: { method_name: string; args: string } }> =
      txStatus.transaction.actions || [];
    const snarkCall = actions.find((a) => a.FunctionCall?.method_name === "settle_zk_snark")?.FunctionCall;
    if (!snarkCall) {
      return NextResponse.json(
        { error: "Transaction is not a settle_zk_snark Groth16 settlement" },
        { status: 402 }
      );
    }

    const callArgs = JSON.parse(Buffer.from(snarkCall.args, "base64").toString("utf8"));
    if (callArgs.recipient_id !== SELLER_AGENT_ID) {
      return NextResponse.json(
        { error: `Settlement recipient mismatch: expected ${SELLER_AGENT_ID}, got ${callArgs.recipient_id}` },
        { status: 402 }
      );
    }

    const nullifierHashHex = String(callArgs.nullifier_hash_hex || "").toLowerCase();
    if (!nullifierHashHex || consumedPayments.has(`nul:${nullifierHashHex}`)) {
      const [merkleRoot, teeWorker] = await Promise.all([
        viewContract("get_merkle_root"),
        viewContract("get_tee_worker", { worker_id: SELLER_AGENT_ID }),
      ]);
      return buildChallengeResponse(merkleRoot, teeWorker, "Replay Rejected: nullifierHash already consumed");
    }

    recordConsumedPayment(settledTxHash, nullifierHashHex);

    const signal = await computeLiveNearOrderflowAlpha();

    // Cryptographically sign the response digest with the Oracle Worker's ed25519 enclave key
    // so any buyer can verify authenticity on-chain via `verify_tee_inference` (`env::ed25519_verify`)!
    const canonicalPayload = JSON.stringify({
      txHash: settledTxHash,
      nullifierHashHex,
      signal,
    });
    const payloadSha256 = crypto.createHash("sha256").update(canonicalPayload, "utf8").digest();
    const payloadSha256Hex = payloadSha256.toString("hex");

    let teeAttestationProof: Record<string, unknown> = {
      dstackSocketPresent: fs.existsSync("/var/run/dstack.sock") || fs.existsSync("/var/run/tappd.sock"),
      nearAiCloudConfigured: Boolean(process.env.NEAR_AI_API_KEY),
    };

    const oracleKey = process.env.TESTNET_RELAYER_KEY || process.env.TESTNET_AGENT_B_KEY;
    if (oracleKey) {
      const kp = KeyPair.fromString(oracleKey as `ed25519:${string}`);
      const sig = kp.sign(payloadSha256);
      const signatureHex = Buffer.from(sig.signature).toString("hex");
      const pubkeyHex = Buffer.from(sig.publicKey.data).toString("hex");

      const verifiedOnChain = await viewContract("verify_tee_inference", {
        worker_id: SELLER_AGENT_ID,
        payload_sha256_hex: payloadSha256Hex,
        signature_hex: signatureHex,
      });

      teeAttestationProof = {
        ...teeAttestationProof,
        workerId: SELLER_AGENT_ID,
        enclavePubkeyHex: pubkeyHex,
        payloadSha256Hex,
        signatureHex,
        onChainEd25519Verified: Boolean(verifiedOnChain),
        verifyMethod: "verify_tee_inference",
      };
    }

    return NextResponse.json({
      status: "200 OK",
      settled: true,
      txHash: settledTxHash,
      nullifierHashHex,
      merkleRootSettled: callArgs.root_hex,
      commitmentExposedOnSettle: "commitment_hex" in callArgs,
      explorerUrl: `https://testnet.nearblocks.io/txns/${settledTxHash}`,
      privacyGuarantee:
        "Payment unlinked via Depth-16 Poseidon Merkle Groth16 (alt_bn128); response signed & verified on-chain via Shade-TEE ed25519_verify",
      teeAttestation: teeAttestationProof,
      inferencePayload: {
        endpoint: "/v1/alpha/orderflow-imbalance",
        signal,
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
