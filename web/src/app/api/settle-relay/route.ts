import { NextResponse } from "next/server";
import { KeyPair, connect } from "near-api-js";
import { InMemoryKeyStore } from "near-api-js/lib/key_stores/in_memory_key_store.js";

const RPC_ENDPOINTS = [
  process.env.NEXT_PUBLIC_RPC_URL || "https://near-testnet.drpc.org",
  "https://rpc.testnet.near.org",
  "https://test.rpc.fastnear.com",
];
const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID || "v2-879044.zilium-clean-1794256999.testnet";
const RELAYER_ACCOUNT_ID = process.env.NEXT_PUBLIC_RELAYER_ID || "zilium-oracle-879044.testnet";

async function broadcastSignedDelegate(signedTxBase64: string) {
  for (const url of RPC_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "nep366-relay",
          method: "broadcast_tx_commit",
          params: [signedTxBase64],
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.result?.transaction?.hash) {
          return json.result;
        }
      }
    } catch {
      // try next fallback RPC
    }
  }
  throw new Error("All RPC endpoints failed to broadcast NEP-366 transaction");
}

export async function GET() {
  return NextResponse.json({
    relayerId: RELAYER_ACCOUNT_ID,
    contractId: CONTRACT_ID,
    feeBpsDefault: 0,
    maxFeeBps: 500,
    supportedModes: ["groth16-merkle16", "groth16-merkle16-batch", "nep366-delegate"],
    configured: Boolean(process.env.TESTNET_RELAYER_KEY || process.env.TESTNET_AGENT_B_KEY),
  });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();

    // Mode 1: Raw NEP-366 SignedDelegate / SignedTransaction broadcast
    if (body.signedDelegateBase64) {
      const result = await broadcastSignedDelegate(body.signedDelegateBase64);
      return NextResponse.json({
        success: true,
        mode: "nep366-delegate",
        txHash: result.transaction.hash,
        signerId: result.transaction.signer_id,
      });
    }

    const relayerKey = process.env.TESTNET_RELAYER_KEY || process.env.TESTNET_AGENT_B_KEY;
    if (!relayerKey) {
      return NextResponse.json(
        {
          success: false,
          error: "Relayer private key not configured in server environment (TESTNET_RELAYER_KEY)",
        },
        { status: 503 }
      );
    }

    const targetRecipient = (body.recipientId || RELAYER_ACCOUNT_ID).trim();
    const feeBps = Number(body.feeBps || 0);

    // Mode 2: Atomic Multi-Note Composite Settlement (`settle_zk_snark_batch`)
    if (Array.isArray(body.batchItems) && body.batchItems.length > 0) {
      const keyStore = new InMemoryKeyStore();
      const keyPair = KeyPair.fromString(relayerKey as `ed25519:${string}`);
      await keyStore.setKey("testnet", RELAYER_ACCOUNT_ID, keyPair);

      const near = await connect({ networkId: "testnet", keyStore, nodeUrl: RPC_ENDPOINTS[0] });
      const account = await near.account(RELAYER_ACCOUNT_ID);
      const outcome = await account.functionCall({
        contractId: CONTRACT_ID,
        methodName: "settle_zk_snark_batch",
        args: {
          items: body.batchItems,
          recipient_id: targetRecipient,
          fee_bps: feeBps,
        },
        gas: BigInt("280000000000000"),
        attachedDeposit: BigInt("0"),
      });

      return NextResponse.json({
        success: true,
        mode: "groth16-merkle16-batch",
        txHash: outcome.transaction.hash,
        signerId: RELAYER_ACCOUNT_ID,
        recipientId: targetRecipient,
        notesSettled: body.batchItems.length,
      });
    }

    if (!body.proof || !body.rootHex || !body.nullifierHashHex) {
      return NextResponse.json(
        {
          success: false,
          error: "Missing Groth16 Merkle settlement parameters (proof, rootHex, nullifierHashHex)",
        },
        { status: 400 }
      );
    }

    const tier = Number(body.tier || 1);

    const keyStore = new InMemoryKeyStore();
    const keyPair = KeyPair.fromString(relayerKey as `ed25519:${string}`);
    await keyStore.setKey("testnet", RELAYER_ACCOUNT_ID, keyPair);

    let lastErr: unknown = null;
    for (const rpcUrl of RPC_ENDPOINTS) {
      try {
        const near = await connect({
          networkId: "testnet",
          keyStore,
          nodeUrl: rpcUrl,
        });
        const account = await near.account(RELAYER_ACCOUNT_ID);

        // Zero commitment_hex transmitted: true Merkle-root unlinked Groth16 settlement
        const outcome = await account.functionCall({
          contractId: CONTRACT_ID,
          methodName: "settle_zk_snark",
          args: {
            proof: body.proof,
            root_hex: body.rootHex,
            nullifier_hash_hex: body.nullifierHashHex,
            recipient_id: targetRecipient,
            fee_bps: feeBps,
            tier,
          },
          gas: BigInt("150000000000000"),
          attachedDeposit: BigInt("0"),
        });

        return NextResponse.json({
          success: true,
          mode: "groth16-merkle16",
          txHash: outcome.transaction.hash,
          signerId: RELAYER_ACCOUNT_ID,
          recipientId: targetRecipient,
          feeBps,
          tier,
        });
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error("Relayer failed across all NEAR RPC endpoints");
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
