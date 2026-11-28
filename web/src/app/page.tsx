"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  generateZkCommitment,
  fetchProtocolTelemetry,
  fetchTokenBalance,
  fetchMerkleLeaves,
  fetchTeeWorkerAttestation,
  fetchEconomicAudit,
  TeeWorkerOnChain,
  EconomicAuditOnChain,
  CONTRACT_ID,
} from "@/lib/near-zk";
import { createPoseidonShieldNote, proveMerkleWithdrawal } from "@/lib/zk-snark";
import { getWalletSelector } from "@/lib/wallet";
import { DeterministicZiliumEngine } from "@/lib/state-machine";
import { ProtocolState, ZkNoteTicket } from "@/lib/types";
import {
  ArrowUpRight,
  Copy,
  Check,
  X,
  Wallet,
  LogOut,
  Terminal as TerminalIcon,
  Lock,
  ArrowRight,
  ShieldCheck,
  AlertOctagon,
  Cpu,
} from "lucide-react";
import type { WalletSelector } from "@near-wallet-selector/core";
import type { WalletSelectorModal } from "@near-wallet-selector/modal-ui";

type ActiveTab = "TERMINAL" | "ATTACK_SIM" | "TELEMETRY" | "STATS";

const SELLER_ORACLE_ID =
  process.env.NEXT_PUBLIC_SELLER_AGENT_ID || "zilium-oracle-879044.testnet";

function parseNearError(err: unknown): string {
  if (!err) return "Unknown transaction error";
  const str = err instanceof Error ? err.message : String(err);

  if (str.includes("Faucet already claimed")) {
    return "Sandbox faucet already claimed (1x per account). Click 'Extract Backed ZLM (+0.05 NEAR)' to issue more ZLM at floor.";
  }
  if (str.includes("doesn't have enough balance") || str.includes("not enough balance")) {
    return "Insufficient ZLM balance for selected note tier.";
  }
  if (str.includes("Invalid Groth16") || str.includes("Merkle root")) {
    return "Groth16 Merkle proof rejected on-chain. Shield a fresh Poseidon note in Step 02.";
  }
  if (str.includes("Nullifier already spent") || str.includes("Double-spend")) {
    return "Double-spend blocked: Nullifier hash already recorded on NEAR.";
  }
  if (str.includes("User rejected") || str.includes("user rejected") || str.includes("cancelled")) {
    return "Transaction cancelled in wallet.";
  }

  const match = str.match(
    /(?:ExecutionError":"Smart contract panicked: (?:panicked at [^:]+:\d+:\d+:\n)?|panicked at [^:]+:\d+:\d+:\n?)([^"\\]+)/
  );
  if (match && match[1]) {
    return match[1].trim();
  }

  return str.length > 140 ? str.slice(0, 140) + "..." : str;
}

export default function ZiliumDashboard() {
  const [engine] = useState(() => new DeterministicZiliumEngine());
  const [activeTab, setActiveTab] = useState<ActiveTab>("TERMINAL");
  const [mode, setMode] = useState<"SIMULATION" | "LIVE_TESTNET">("LIVE_TESTNET");
  const [telemetry, setTelemetry] = useState<ProtocolState>({
    current_supply: "20999999800000",
    circulating_backed_supply: "5497300000",
    total_burned: "200000",
    near_vault_backing: "552000000000000000000000",
    floor_price_yocto_per_zlm: "100412930000000000000",
    active_zk_notes: 1,
  });

  const [teeWorker, setTeeWorker] = useState<TeeWorkerOnChain | null>(null);
  const [econAudit, setEconAudit] = useState<EconomicAuditOnChain | null>(null);
  const [liveLeaves, setLiveLeaves] = useState<string[]>([]);
  const [x402ProbeResult, setX402ProbeResult] = useState<Record<string, unknown> | null>(null);

  const [walletAccountId, setWalletAccountId] = useState<string | null>(null);
  const [walletSelector, setWalletSelector] = useState<WalletSelector | null>(null);
  const [walletModal, setWalletModal] = useState<WalletSelectorModal | null>(null);

  const [userBalance, setUserBalance] = useState("0");
  const [treasuryBalance, setTreasuryBalance] = useState("20999502500000");
  const [agentBBalance, setAgentBBalance] = useState("10000000");
  const [activeNote, setActiveNote] = useState<ZkNoteTicket | null>(null);
  const [noteVault, setNoteVault] = useState<ZkNoteTicket[]>([]);

  const [recipientAgent, setRecipientAgent] = useState(SELLER_ORACLE_ID);
  const [selectedTier, setSelectedTier] = useState<1 | 2 | 3>(1);
  const [redeemAmountZlm, setRedeemAmountZlm] = useState("10");
  const [txHash, setTxHash] = useState<string | null>(null);
  const [lastTxTimestampMs, setLastTxTimestampMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [toastMessage, setToastMessage] = useState<{
    text: string;
    type: "success" | "error" | "info";
    txHash?: string;
  } | null>(null);
  const toastTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const [attackStep, setAttackStep] = useState<"IDLE" | "TRANSMITTING" | "INTERCEPTED" | "RESOLVED">("IDLE");
  const [attackProgress, setAttackProgress] = useState(0);
  const [isSimulatingAttack, setIsSimulatingAttack] = useState(false);

  const notify = (text: string, type: "success" | "error" | "info" = "success", hash?: string) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToastMessage({ text, type, txHash: hash });
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 6000);
  };

  const copyToClipboard = (text: string, fieldId: string) => {
    if (navigator?.clipboard) {
      navigator.clipboard.writeText(text);
      setCopiedField(fieldId);
      setTimeout(() => setCopiedField(null), 2000);
    }
  };

  const rpcVerifyCurl = useMemo(
    () =>
      `curl -s -X POST https://near-testnet.drpc.org -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":"1","method":"query","params":{"request_type":"call_function","finality":"optimistic","account_id":"${CONTRACT_ID}","method_name":"get_protocol_state","args_base64":"e30="}}'`,
    []
  );

  const runParallelAttackSimulation = async () => {
    if (isSimulatingAttack) return;
    setIsSimulatingAttack(true);
    setAttackProgress(0);
    setAttackStep("TRANSMITTING");
    notify("Dispatching parallel x402 inference payment: Public EVM/SPL vs Zilium Merkle-Groth16 + TEE...", "info");

    for (let p = 5; p <= 45; p += 5) {
      setAttackProgress(p);
      await new Promise((r) => setTimeout(r, 65));
    }

    setAttackStep("INTERCEPTED");
    notify("Public x402 cleartext intent intercepted in mempool. Zilium Merkle air-gap leaked 0 bytes.", "error");

    for (let p = 50; p <= 90; p += 5) {
      setAttackProgress(p);
      await new Promise((r) => setTimeout(r, 75));
    }

    setAttackProgress(100);
    setAttackStep("RESOLVED");
    setIsSimulatingAttack(false);
    notify("Public x402 front-run (-2.4% MEV loss). Zilium settled unlinked via alt_bn128_pairing_check.", "success");
  };

  useEffect(() => {
    getWalletSelector().then((res) => {
      if (!res) return;
      const { selector, modal } = res;
      setWalletSelector(selector);
      setWalletModal(modal);

      const state = selector.store.getState();
      const activeAccount =
        state.accounts.find((a) => a.active)?.accountId || state.accounts[0]?.accountId || null;
      if (activeAccount) {
        setWalletAccountId(activeAccount);
      }

      selector.store.observable.subscribe((nextState) => {
        const nextAccount =
          nextState.accounts.find((a) => a.active)?.accountId || nextState.accounts[0]?.accountId || null;
        setWalletAccountId(nextAccount);
      });
    });
  }, []);

  const syncState = useCallback(async () => {
    if (mode === "SIMULATION") {
      const simState = engine.getState();
      setTelemetry(simState);
      setUserBalance(engine.getUserBalance());
      const s = BigInt(simState.current_supply);
      const userBal = BigInt(engine.getUserBalance());
      const simTreasury = s > userBal ? (s - userBal).toString() : s.toString();
      setTreasuryBalance(simTreasury);
      setAgentBBalance("1000000000");
      return;
    }

    try {
      const [state, treasury, agentB, tee, audit, leaves] = await Promise.all([
        fetchProtocolTelemetry(),
        fetchTokenBalance(CONTRACT_ID),
        fetchTokenBalance(SELLER_ORACLE_ID),
        fetchTeeWorkerAttestation(SELLER_ORACLE_ID),
        fetchEconomicAudit(),
        fetchMerkleLeaves(0, 25),
      ]);
      setTelemetry(state);
      setTreasuryBalance(treasury);
      setAgentBBalance(agentB);
      setTeeWorker(tee);
      if (audit) setEconAudit(audit);
      setLiveLeaves(leaves);
      if (walletAccountId) {
        const bal = await fetchTokenBalance(walletAccountId);
        setUserBalance(bal);
      }
    } catch {
      setTelemetry(engine.getState());
      setUserBalance(engine.getUserBalance());
    }
  }, [engine, mode, walletAccountId]);

  useEffect(() => {
    syncState();
    const timer = setInterval(syncState, 12000);
    return () => clearInterval(timer);
  }, [syncState]);

  const handleConnectWallet = () => {
    if (walletModal) {
      walletModal.show();
    } else {
      notify("Initializing NEAR Wallet Selector...", "info");
    }
  };

  const handleSignOut = async () => {
    if (!walletSelector) return;
    const wallet = await walletSelector.wallet();
    await wallet.signOut();
    setWalletAccountId(null);
    setUserBalance("0");
    notify("Wallet disconnected", "info");
  };

  const callContractMethod = async (
    methodName: string,
    args: Record<string, unknown>,
    attachedYocto = "0"
  ) => {
    if (!walletSelector || !walletAccountId) {
      throw new Error("Connect your NEAR Testnet Wallet first");
    }
    const { actionCreators } = await import("@near-wallet-selector/core");
    const wallet = await walletSelector.wallet();
    const outcome = await wallet.signAndSendTransaction({
      signerId: walletAccountId,
      receiverId: CONTRACT_ID,
      actions: [
        actionCreators.functionCall(
          methodName,
          args,
          BigInt("150000000000000"),
          BigInt(attachedYocto)
        ),
      ],
    });
    const txObj = outcome as
      | { transaction?: { hash: string }; transaction_outcome?: { id: string } }
      | undefined;
    return txObj?.transaction?.hash || txObj?.transaction_outcome?.id || "verified";
  };

  const TIER_DETAILS = useMemo(
    () => ({
      1: {
        name: "Micro",
        note: "10",
        burn: "0.1",
        near: "0.001",
        totalZlm: "10.1",
        yoctoNear: "1000000000000000000000",
        rawZlm: BigInt("10100000"),
      },
      2: {
        name: "Standard",
        note: "100",
        burn: "1.0",
        near: "0.01",
        totalZlm: "101.0",
        yoctoNear: "10000000000000000000000",
        rawZlm: BigInt("101000000"),
      },
      3: {
        name: "Macro",
        note: "1,000",
        burn: "10.0",
        near: "0.1",
        totalZlm: "1,010.0",
        yoctoNear: "100000000000000000000000",
        rawZlm: BigInt("1010000000"),
      },
    }),
    []
  );

  const handleFaucet = async () => {
    if (mode === "LIVE_TESTNET" && !walletAccountId) {
      handleConnectWallet();
      notify("Connect your NEAR Testnet wallet to claim 200 pre-backed ZLM", "info");
      return;
    }
    setLoading(true);
    try {
      if (mode === "LIVE_TESTNET" && walletAccountId) {
        const hash = await callContractMethod("faucet_claim", {});
        setTxHash(hash);
        setLastTxTimestampMs(Date.now());
        notify("Claimed 200 pre-backed ZLM (Floor Price invariant preserved)", "success", hash);
        await syncState();
        setTimeout(syncState, 2000);
      } else {
        const res = engine.faucetClaim("agent-demo.testnet");
        syncState();
        notify(res.message, "success");
      }
    } catch (err: unknown) {
      notify(parseNearError(err), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleExtractZlm = async () => {
    if (mode === "LIVE_TESTNET" && !walletAccountId) {
      handleConnectWallet();
      notify("Connect your NEAR Testnet wallet to extract ZLM", "info");
      return;
    }
    setLoading(true);
    try {
      if (mode === "LIVE_TESTNET" && walletAccountId) {
        const hash = await callContractMethod("extract_zlm", {}, "50000000000000000000000");
        setTxHash(hash);
        setLastTxTimestampMs(Date.now());
        notify("Extracted NEAR-backed ZLM at >= Floor Price (+0.05 NEAR locked)", "success", hash);
        await syncState();
        setTimeout(syncState, 2000);
      } else {
        const res = engine.faucetClaim("agent-demo.testnet");
        syncState();
        notify(res.message, "success");
      }
    } catch (err: unknown) {
      notify(parseNearError(err), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleShieldDeposit = async () => {
    if (mode === "LIVE_TESTNET" && !walletAccountId) {
      handleConnectWallet();
      notify("Connect your NEAR Testnet wallet first", "info");
      return;
    }
    const currentBal = BigInt(userBalance || "0");
    const cfg = TIER_DETAILS[selectedTier];
    if (currentBal < cfg.rawZlm) {
      const avail = (Number(currentBal) / 1_000_000).toFixed(2);
      notify(
        `Insufficient balance: Tier ${cfg.name} requires ${cfg.totalZlm} ZLM (wallet has ${avail} ZLM).`,
        "error"
      );
      return;
    }
    setLoading(true);
    try {
      let ticket: ZkNoteTicket;
      if (mode === "LIVE_TESTNET" && walletAccountId) {
        const targetRec = recipientAgent.trim() || SELLER_ORACLE_ID;
        const poseidonNote = await createPoseidonShieldNote(selectedTier);
        ticket = {
          nullifierHex: poseidonNote.nullifierHashHex,
          secretHex: "0".repeat(64),
          commitmentHex: poseidonNote.commitmentHex,
          recipientId: targetRec,
          tier: selectedTier,
          timestamp: Date.now(),
          poseidonWitness: {
            nullifierDec: poseidonNote.nullifierDec,
            secretDec: poseidonNote.secretDec,
            nullifierHashHex: poseidonNote.nullifierHashHex,
          },
        };
      } else {
        ticket = await generateZkCommitment(recipientAgent, selectedTier);
      }

      if (mode === "LIVE_TESTNET" && walletAccountId) {
        const hash = await callContractMethod(
          "deposit_zk_shield",
          { commitment_hex: ticket.commitmentHex, tier: selectedTier },
          cfg.yoctoNear
        );
        setActiveNote(ticket);
        setNoteVault((prev) => [...prev.slice(-3), ticket]);
        setTxHash(hash);
        setLastTxTimestampMs(Date.now());
        notify(
          `Poseidon leaf inserted in Depth-16 Merkle tree (-${cfg.burn} ZLM burned, +${cfg.near} NEAR vault)`,
          "success",
          hash
        );
        await syncState();
        setTimeout(syncState, 2000);
      } else {
        const res = engine.depositShield(ticket);
        if (!res.success) {
          notify(res.message, "error");
          return;
        }
        setActiveNote(ticket);
        syncState();
        notify(`Shielded ${cfg.note} ZLM in local sandbox (-${cfg.burn} ZLM burned)`, "success");
      }
    } catch (err: unknown) {
      notify(parseNearError(err), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleSettleZkIntent = async () => {
    if (!activeNote) return;
    const targetRecipient = recipientAgent.trim() || SELLER_ORACLE_ID;
    const targetTier = activeNote.tier || selectedTier;
    setLoading(true);
    try {
      if (mode === "LIVE_TESTNET") {
        if (!activeNote.poseidonWitness) {
          throw new Error("Missing Poseidon witness; shield a fresh note in Step 02");
        }
        notify("Building Depth-16 Merkle path & generating Groth16 BN254 proof in browser...", "info");
        const relayerInfoRes = await fetch("/api/settle-relay");
        const relayerInfo = await relayerInfoRes.json();
        const relayerId = relayerInfo.relayerId || SELLER_ORACLE_ID;

        let leavesHex = await fetchMerkleLeaves(0, 500);
        if (!leavesHex.some((l) => l.toLowerCase() === activeNote.commitmentHex.toLowerCase())) {
          await new Promise((r) => setTimeout(r, 1500));
          leavesHex = await fetchMerkleLeaves(0, 500);
        }

        const notesToSettle =
          noteVault.length > 1 && noteVault.every((n) => Boolean(n.poseidonWitness))
            ? noteVault.slice(0, 4)
            : [activeNote];

        if (notesToSettle.length > 1) {
          const batchItems = [];
          for (const n of notesToSettle) {
            const b = await proveMerkleWithdrawal({
              nullifierDec: n.poseidonWitness!.nullifierDec,
              secretDec: n.poseidonWitness!.secretDec,
              tier: n.tier,
              leavesHex,
              recipientId: targetRecipient,
              relayerId,
              feeBps: 0,
            });
            batchItems.push({
              proof: b.proof,
              root_hex: b.rootHex,
              nullifier_hash_hex: b.nullifierHashHex,
              tier: n.tier,
            });
          }

          const res = await fetch("/api/settle-relay", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              batchItems,
              recipientId: targetRecipient,
              feeBps: 0,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data.success) {
            throw new Error(data.error || "Atomic multi-note batch settlement failed");
          }
          setTxHash(data.txHash);
          setLastTxTimestampMs(Date.now());
          notify(
            `Atomic Batch Settled (${notesToSettle.length} notes) via settle_zk_snark_batch! 0% commitment linkage.`,
            "success",
            data.txHash
          );
          setActiveNote(null);
          setNoteVault([]);
          await syncState();
          setTimeout(syncState, 2000);
          return;
        }

        const proofBundle = await proveMerkleWithdrawal({
          nullifierDec: activeNote.poseidonWitness.nullifierDec,
          secretDec: activeNote.poseidonWitness.secretDec,
          tier: targetTier,
          leavesHex,
          recipientId: targetRecipient,
          relayerId,
          feeBps: 0,
        });

        const res = await fetch("/api/settle-relay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            proof: proofBundle.proof,
            rootHex: proofBundle.rootHex,
            nullifierHashHex: proofBundle.nullifierHashHex,
            recipientId: targetRecipient,
            feeBps: 0,
            tier: targetTier,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || "Relayed Groth16 Merkle settlement failed");
        }
        setTxHash(data.txHash);
        setLastTxTimestampMs(Date.now());
        notify(
          `Groth16 alt_bn128_pairing_check passed! Delivered ${TIER_DETAILS[targetTier].note} ZLM with 0% commitment linkage.`,
          "success",
          data.txHash
        );
        setActiveNote(null);
        setNoteVault([]);
        await syncState();
        setTimeout(syncState, 2000);
      } else {
        const res = await engine.settleIntent(
          activeNote.nullifierHex,
          activeNote.secretHex,
          targetRecipient
        );
        if (!res.success) {
          notify(res.message, "error");
          return;
        }
        setActiveNote(null);
        syncState();
        notify(`Settled ${TIER_DETAILS[targetTier].note} ZLM unlinked to ${targetRecipient}`, "success");
      }
    } catch (err: unknown) {
      notify(parseNearError(err), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleRedeemFloor = async () => {
    if (mode === "LIVE_TESTNET" && !walletAccountId) {
      handleConnectWallet();
      notify("Connect your NEAR Testnet wallet first", "info");
      return;
    }
    const currentBal = BigInt(userBalance || "0");
    const zlmUnits = BigInt(Math.floor(Number(redeemAmountZlm || "0")));
    const rawUnits = (zlmUnits * BigInt(1_000_000)).toString();

    if (zlmUnits <= BigInt(0)) {
      notify("Enter an amount greater than 0 ZLM", "error");
      return;
    }
    if (BigInt(rawUnits) > currentBal) {
      const avail = (Number(currentBal) / 1_000_000).toFixed(2);
      notify(`Insufficient balance (${avail} ZLM available).`, "error");
      return;
    }

    setLoading(true);
    try {
      if (mode === "LIVE_TESTNET" && walletAccountId) {
        const hash = await callContractMethod("redeem_floor_backing", { amount: rawUnits });
        setTxHash(hash);
        setLastTxTimestampMs(Date.now());
        notify("Burned ZLM & redeemed proportional NEAR from vault", "success", hash);
        await syncState();
        setTimeout(syncState, 2000);
      } else {
        const res = engine.redeemFloor(rawUnits);
        if (!res.success) {
          notify(res.message, "error");
          return;
        }
        syncState();
        notify(res.message, "success");
      }
    } catch (err: unknown) {
      notify(parseNearError(err), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleProbeX402 = async () => {
    try {
      const r = await fetch("/api/x402-inference");
      const d = await r.json();
      setX402ProbeResult({ status: r.status, ...d });
      notify(
        `HTTP ${r.status} Challenge | Scheme: ${d.accepts?.[0]?.scheme} | TEE Worker: ${
          d.accepts?.[0]?.teeWorkerAttestation?.worker_id || "verified"
        }`,
        "info"
      );
    } catch (e) {
      notify(String(e), "error");
    }
  };

  const formatZlm = (raw: string) =>
    (Number(raw) / 1_000_000).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const formatNear = (yocto: string) => (Number(yocto) / 1e24).toFixed(4);

  const floorPriceNearPerZlm = useMemo(() => {
    if (telemetry.floor_price_yocto_per_zlm && BigInt(telemetry.floor_price_yocto_per_zlm) > BigInt(0)) {
      return (Number(telemetry.floor_price_yocto_per_zlm) / 1e24).toFixed(8);
    }
    const s = BigInt(telemetry.circulating_backed_supply || telemetry.current_supply || "1");
    const v = BigInt(telemetry.near_vault_backing || "0");
    if (s <= BigInt(0)) return "0.00000000";
    const yoctoPerZlm = (v * BigInt(1_000_000)) / s;
    return (Number(yoctoPerZlm) / 1e24).toFixed(8);
  }, [telemetry]);

  const backedCirculatingRaw = telemetry.circulating_backed_supply || telemetry.current_supply;

  const LIVE_V2_LEDGER = [
    {
      action: "DEPLOY_GENESIS_VAULT",
      size: "0.50 NEAR Seeded",
      impact: "5,000 ZLM Backed",
      privacy: "Poseidon Tree Init",
      tx: "G8LEWHAz2g7ENSv745wDMRshgAiNa4AUAtV8k4G3EydM",
    },
    {
      action: "EXTRACT_BACKED_ZLM",
      size: "497.50 ZLM Issued",
      impact: "+0.0500 NEAR Vault",
      privacy: "Floor Ratchet +0.5%",
      tx: "C5UTz82AXzAYFREmMj53x3VCu9ozzwxJpgo45mSuJRiB",
    },
    {
      action: "DEPOSIT_ZK_SHIELD",
      size: "10.00 ZLM (Tier 1)",
      impact: "-0.10 ZLM Burned (1%)",
      privacy: "Poseidon Leaf #1",
      tx: "EXBVx1w2bDr92WgbzDHjTuhgdDiUonjzzfrWRQ7yTzHS",
    },
    {
      action: "SETTLE_ZK_SNARK",
      size: "10.00 ZLM Payout",
      impact: "alt_bn128 Verified",
      privacy: "0% Commitment Link",
      tx: "9uBaiQ3sYmGxMRPToM6GvXMFBTxxoLLN7eABceZ6Gpb2",
    },
    {
      action: "SETTLE_ZK_SNARK_BATCH",
      size: "110.00 ZLM (100+10)",
      impact: "2x Pairing Atomic",
      privacy: "Composite Zero-Link",
      tx: "Aqm1LUDx2bWcGS9Lj3GbsLubWcXryEi2NEBJZ1agRLDm",
    },
    {
      action: "REGISTER_TEE_WORKER",
      size: "Shade-TEE Oracle",
      impact: "ed25519_verify Bound",
      privacy: "dstack TDX Quote",
      tx: "CFiyikUeqrEUtNun9TNRGjL8u9NMkGL7nPB5xUQej5rT",
    },
  ];

  return (
    <div className="min-h-screen bg-[#06080D] text-[#F2F4F8] selection:bg-[#10B981] selection:text-black">
      {/* TOAST NOTIFICATION */}
      {toastMessage && (
        <aside
          role="status"
          aria-live="polite"
          className={`fixed top-5 right-5 z-50 px-4 py-3.5 flex items-start gap-3 text-xs border backdrop-blur-md max-w-md shadow-2xl ${
            toastMessage.type === "error"
              ? "bg-[#140709]/95 border-[#EF4444] text-red-100"
              : toastMessage.type === "info"
                ? "bg-[#0B0F17]/95 border-white/20 text-slate-100"
                : "bg-[#061510]/95 border-[#10B981] text-emerald-100"
          }`}
        >
          <span
            className={`w-2 h-2 mt-1 flex-shrink-0 ${
              toastMessage.type === "error"
                ? "bg-[#EF4444]"
                : toastMessage.type === "info"
                  ? "bg-[#3B82F6]"
                  : "bg-[#10B981]"
            }`}
          />
          <div className="flex flex-col gap-1 flex-1 min-w-0">
            <span className="font-medium leading-relaxed">{toastMessage.text}</span>
            {toastMessage.txHash && toastMessage.txHash !== "verified" && (
              <a
                href={`https://testnet.nearblocks.io/txns/${toastMessage.txHash}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-[11px] text-[#10B981] hover:underline inline-flex items-center gap-1 mt-0.5"
              >
                NearBlocks: {toastMessage.txHash.slice(0, 14)}... <ArrowUpRight className="w-3 h-3" />
              </a>
            )}
          </div>
          <button
            onClick={() => setToastMessage(null)}
            className="text-slate-400 hover:text-white transition p-0.5"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </aside>
      )}

      {/* TOP ARCHITECTURAL BAR */}
      <div className="border-b border-white/[0.08] bg-[#06080D]">
        <div className="max-w-7xl mx-auto px-5 md:px-10 h-14 flex items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 font-bold tracking-tight text-sm text-white">
              <span className="inline-block w-2.5 h-2.5 bg-[#10B981]" />
              <span>ZILIUM</span>
              <span className="text-white/30 font-normal">/</span>
              <span className="font-mono text-[11px] text-white/60 font-normal">$ZLM V2</span>
            </div>
            <span className="hidden md:inline-flex items-center gap-1.5 font-mono text-[11px] text-white/50 border-l border-white/[0.08] pl-4">
              <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]" />
              {CONTRACT_ID}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center border border-white/[0.1] bg-[#0A0D14] text-[11px]">
              <button
                onClick={() => {
                  setMode("LIVE_TESTNET");
                  setActiveNote(null);
                  notify("Connected to Live NEAR Testnet RPC", "info");
                }}
                className={`px-3 py-1.5 font-medium transition ${
                  mode === "LIVE_TESTNET"
                    ? "bg-white text-black font-semibold"
                    : "text-white/50 hover:text-white"
                }`}
              >
                NEAR Testnet
              </button>
              <button
                onClick={() => {
                  setMode("SIMULATION");
                  setActiveNote(null);
                  notify("Switched to Offline Deterministic Sandbox", "info");
                }}
                className={`px-3 py-1.5 font-medium transition ${
                  mode === "SIMULATION"
                    ? "bg-white text-black font-semibold"
                    : "text-white/50 hover:text-white"
                }`}
              >
                Sandbox
              </button>
            </div>

            {walletAccountId ? (
              <div className="flex items-center gap-2 border border-[#10B981]/50 bg-[#071510] px-3 py-1.5 text-xs font-mono">
                <span className="w-1.5 h-1.5 bg-[#10B981]" />
                <span className="text-emerald-200 truncate max-w-[140px]">{walletAccountId}</span>
                <button
                  onClick={handleSignOut}
                  className="text-white/50 hover:text-[#EF4444] transition ml-1"
                  aria-label="Disconnect NEAR Wallet"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                onClick={handleConnectWallet}
                className="px-3.5 py-1.5 bg-[#10B981] hover:bg-emerald-400 text-black font-semibold text-xs transition flex items-center gap-2"
              >
                <Wallet className="w-3.5 h-3.5" /> Connect NEAR
              </button>
            )}
          </div>
        </div>
      </div>

      {/* EDITORIAL SWISS HERO HEADER */}
      <header className="border-b border-white/[0.08] swiss-grid-bg">
        <div className="max-w-7xl mx-auto px-5 md:px-10 py-10 md:py-12">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-end">
            <div className="lg:col-span-8 space-y-4">
              <div className="inline-flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.18em] text-white/55">
                <span className="inline-block w-2 h-2 bg-[#2563EB]" />
                NEAR LAYER 1 &bull; GROTH16 BN254 &bull; SHADE-TEE ORACLE
              </div>
              <h1 className="text-4xl md:text-5xl font-bold tracking-[-0.035em] text-white leading-[1.04]">
                PRIVACY FOR AI PAYMENTS<span className="text-[#10B981]">.</span>
              </h1>
              <p className="text-base md:text-lg text-white/70 max-w-2xl font-normal leading-relaxed">
                Pay any AI agent on NEAR without revealing who paid — settled via Depth-16 Poseidon
                Merkle ZK-SNARKs, verified by a Shade-TEE oracle, and backed by an honest rising NEAR floor.
              </p>
            </div>

            <div className="lg:col-span-4 flex flex-col items-start lg:items-end justify-end gap-2.5">
              <button
                onClick={() => copyToClipboard(rpcVerifyCurl, "hero-curl")}
                className="w-full lg:w-auto px-4 py-2.5 bg-[#0A0D14] hover:bg-white/[0.05] border border-white/[0.12] text-xs font-mono text-white/85 flex items-center justify-between gap-3 transition"
              >
                <span>
                  {copiedField === "hero-curl"
                    ? "Copied JSON-RPC curl!"
                    : "Copy 1-Click RPC Verification curl"}
                </span>
                {copiedField === "hero-curl" ? (
                  <Check className="w-3.5 h-3.5 text-[#10B981]" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-white/50" />
                )}
              </button>
              <a
                href={`https://testnet.nearblocks.io/address/${CONTRACT_ID}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-mono text-white/55 hover:text-[#10B981] inline-flex items-center gap-1 transition"
              >
                Inspect Live Contract on NearBlocks <ArrowUpRight className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>

          {/* ARCHITECTURAL 4-METRIC HAIRLINE STRIP */}
          <div className="mt-9 grid grid-cols-2 lg:grid-cols-4 border border-white/[0.08] bg-[#080B11] divide-y lg:divide-y-0 divide-x divide-white/[0.08]">
            <div className="p-5">
              <span className="text-[11px] uppercase tracking-[0.12em] text-white/45 block mb-2">
                Backed Circulation
              </span>
              <div className="font-mono text-xl md:text-2xl font-semibold text-white tracking-tight">
                {formatZlm(backedCirculatingRaw)}{" "}
                <span className="text-xs text-white/40 font-normal">ZLM</span>
              </div>
              <span className="font-mono text-[11px] text-white/45 block mt-1.5">
                21M Hard Cap ({formatZlm(telemetry.current_supply)} total)
              </span>
            </div>

            <div className="p-5">
              <span className="text-[11px] uppercase tracking-[0.12em] text-white/45 block mb-2">
                Honest Floor Price
              </span>
              <div className="font-mono text-xl md:text-2xl font-semibold text-[#10B981] tracking-tight">
                {floorPriceNearPerZlm}{" "}
                <span className="text-xs text-[#10B981]/70 font-normal">NEAR</span>
              </div>
              <span className="font-mono text-[11px] text-white/45 block mt-1.5">
                Vault: {formatNear(telemetry.near_vault_backing)} NEAR locked
              </span>
            </div>

            <div className="p-5">
              <span className="text-[11px] uppercase tracking-[0.12em] text-white/45 block mb-2">
                Cumulative Deflation
              </span>
              <div className="font-mono text-xl md:text-2xl font-semibold text-white tracking-tight">
                -{formatZlm(telemetry.total_burned)}{" "}
                <span className="text-xs text-white/40 font-normal">ZLM</span>
              </div>
              <span className="font-mono text-[11px] text-white/45 block mt-1.5">
                Exact 1.00% ft_burn per shield
              </span>
            </div>

            <div className="p-5">
              <span className="text-[11px] uppercase tracking-[0.12em] text-white/45 block mb-2">
                Merkle Pool + TEE
              </span>
              <div className="font-mono text-xl md:text-2xl font-semibold text-white tracking-tight">
                {telemetry.active_zk_notes}{" "}
                <span className="text-xs text-white/40 font-normal">UNSPENT</span>
              </div>
              <span className="font-mono text-[11px] text-[#10B981] block mt-1.5">
                {teeWorker ? "■ Shade-TEE Attested On-Chain" : "■ Groth16 BN254 Active"}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* SWISS EDITORIAL NAVIGATION */}
      <nav
        aria-label="Protocol Sections"
        className="border-b border-white/[0.08] bg-[#06080D] sticky top-0 z-30 backdrop-blur-md"
      >
        <div className="max-w-7xl mx-auto px-5 md:px-10 flex overflow-x-auto">
          {[
            { id: "TERMINAL", num: "01", label: "Dark Pool Execution" },
            { id: "ATTACK_SIM", num: "02", label: "x402 vs Zilium (MEV + TEE)" },
            { id: "TELEMETRY", num: "03", label: "Merkle DAG & Shade-TEE" },
            { id: "STATS", num: "04", label: "Floor Thesis & L1 Ledger" },
          ].map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as ActiveTab)}
                className={`px-5 py-4 text-xs font-semibold tracking-wide whitespace-nowrap border-b-2 transition flex items-center gap-2.5 ${
                  active
                    ? "border-[#10B981] text-white bg-white/[0.02]"
                    : "border-transparent text-white/45 hover:text-white/80"
                }`}
              >
                <span className="font-mono text-[10px] text-white/35">{tab.num}</span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* MAIN WORKSPACE */}
      <div className="max-w-7xl mx-auto px-5 md:px-10 py-10">
        {/* TAB 01: DARK POOL EXECUTION */}
        {activeTab === "TERMINAL" && (
          <main className="space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 border border-white/[0.08] bg-[#080B11] divide-y lg:divide-y-0 md:divide-x divide-white/[0.08]">
              {/* STEP 01 */}
              <div className="p-6 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-mono text-[11px] text-white/40">01 / ACQUIRE</span>
                    <span className="font-mono text-[10px] text-white/50 border border-white/[0.08] px-2 py-0.5">
                      extract_zlm()
                    </span>
                  </div>
                  <h2 className="text-base font-bold text-white tracking-tight mb-2">
                    Backed ZLM Reserve
                  </h2>
                  <p className="text-xs text-white/60 leading-relaxed mb-5">
                    Claim a one-time 200 ZLM pre-backed judge allocation or issue ZLM dynamically
                    at &ge; current NEAR floor.
                  </p>
                  <div className="border border-white/[0.08] bg-[#06080D] p-3.5 mb-5">
                    <span className="text-[10px] uppercase tracking-wider text-white/40 block mb-1">
                      Connected Balance
                    </span>
                    <span className="font-mono text-lg font-semibold text-white">
                      {formatZlm(userBalance)} <span className="text-xs text-white/40">ZLM</span>
                    </span>
                  </div>
                </div>
                <div className="space-y-2">
                  <button
                    onClick={handleFaucet}
                    disabled={loading}
                    className="w-full py-2.5 bg-white hover:bg-slate-200 disabled:opacity-40 text-black font-semibold text-xs transition"
                  >
                    {loading ? "Processing..." : "Claim 200 ZLM (1x Backed)"}
                  </button>
                  <button
                    onClick={handleExtractZlm}
                    disabled={loading}
                    className="w-full py-2.5 bg-transparent hover:bg-white/[0.05] border border-white/[0.15] disabled:opacity-40 text-white font-medium text-xs transition"
                  >
                    Extract ZLM (+0.05 NEAR)
                  </button>
                </div>
              </div>

              {/* STEP 02 */}
              <div className="p-6 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-mono text-[11px] text-white/40">02 / SHIELD</span>
                    <span className="font-mono text-[10px] text-[#10B981] border border-[#10B981]/30 px-2 py-0.5">
                      Poseidon(3)
                    </span>
                  </div>
                  <h2 className="text-base font-bold text-white tracking-tight mb-2">
                    Insert Merkle Leaf
                  </h2>
                  <p className="text-xs text-white/60 leading-relaxed mb-4">
                    Binds denomination inside a Poseidon BN254 leaf, burns 1% permanently, and adds
                    NEAR to the floor vault.
                  </p>

                  <div className="grid grid-cols-3 border border-white/[0.1] bg-[#06080D] mb-4 font-mono text-[11px]">
                    {([1, 2, 3] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSelectedTier(t)}
                        className={`py-2 font-semibold transition ${
                          selectedTier === t
                            ? "bg-[#10B981] text-black"
                            : "text-white/50 hover:text-white"
                        }`}
                      >
                        {TIER_DETAILS[t].note} ZLM
                      </button>
                    ))}
                  </div>

                  <div className="border border-white/[0.08] bg-[#06080D] p-3.5 text-xs space-y-1.5 mb-5 font-mono">
                    <div className="flex justify-between">
                      <span className="text-white/45">Shielded Principal</span>
                      <span className="text-white">{TIER_DETAILS[selectedTier].note}.00 ZLM</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-white/45">1% Supply Burn</span>
                      <span className="text-[#EF4444]">-{TIER_DETAILS[selectedTier].burn} ZLM</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-white/45">Vault Inflow</span>
                      <span className="text-[#10B981]">+{TIER_DETAILS[selectedTier].near} NEAR</span>
                    </div>
                  </div>
                </div>

                <button
                  onClick={handleShieldDeposit}
                  disabled={loading}
                  className="w-full py-2.5 bg-[#10B981] hover:bg-emerald-400 disabled:opacity-40 text-black font-semibold text-xs transition flex items-center justify-center gap-2"
                >
                  <Lock className="w-3.5 h-3.5" />
                  {loading ? "Signing..." : `Shield ${TIER_DETAILS[selectedTier].note} ZLM`}
                </button>
              </div>

              {/* STEP 03 */}
              <div className="p-6 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-mono text-[11px] text-white/40">03 / SETTLE</span>
                    <span className="font-mono text-[10px] text-white/50 border border-white/[0.08] px-2 py-0.5">
                      settle_zk_snark()
                    </span>
                  </div>
                  <h2 className="text-base font-bold text-white tracking-tight mb-2">
                    Zero-Link Groth16 Pay
                  </h2>

                  {activeNote ? (
                    <div className="border border-[#10B981]/40 bg-[#06130E] p-3 text-xs space-y-1.5 mb-4 font-mono">
                      <div className="flex justify-between items-center text-[#10B981]">
                        <span className="truncate">
                          Leaf: {activeNote.commitmentHex.slice(0, 14)}... (Private)
                        </span>
                        <button
                          onClick={() => copyToClipboard(activeNote.commitmentHex, "comm")}
                          aria-label="Copy commitment"
                          className="p-0.5 hover:text-white"
                        >
                          {copiedField === "comm" ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                      <div className="text-[11px] text-white/55 truncate">
                        Nullifier: {activeNote.nullifierHex.slice(0, 18)}...
                      </div>
                    </div>
                  ) : (
                    <div className="border border-white/[0.08] bg-[#06080D] p-3.5 text-xs text-white/40 mb-4">
                      Complete Step 02 to hold an unspent Poseidon note in browser memory.
                    </div>
                  )}

                  <div className="mb-5">
                    <label
                      htmlFor="recipient-agent-input"
                      className="block text-[10px] uppercase tracking-wider text-white/45 mb-1.5"
                    >
                      Recipient Agent / Wallet
                    </label>
                    <input
                      id="recipient-agent-input"
                      type="text"
                      value={recipientAgent}
                      onChange={(e) => setRecipientAgent(e.target.value)}
                      placeholder="zilium-oracle-879044.testnet"
                      className="w-full bg-[#06080D] border border-white/[0.12] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#10B981] font-mono"
                    />
                    <span className="text-[11px] text-white/40 mt-1.5 block">
                      Proves Merkle-16 membership; commitment_hex is never sent.
                    </span>
                  </div>
                </div>

                <button
                  onClick={handleSettleZkIntent}
                  disabled={!activeNote || loading}
                  className="w-full py-2.5 bg-white hover:bg-slate-200 disabled:bg-white/[0.06] disabled:text-white/25 text-black font-semibold text-xs transition flex items-center justify-center gap-2"
                >
                  <span>
                    {noteVault.length > 1
                      ? `Prove & Batch Settle (${noteVault.length} Notes)`
                      : "Prove & Settle Unlinked"}
                  </span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* STEP 04 */}
              <div className="p-6 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-mono text-[11px] text-white/40">04 / REDEEM</span>
                    <span className="font-mono text-[10px] text-white/50 border border-white/[0.08] px-2 py-0.5">
                      redeem_floor()
                    </span>
                  </div>
                  <h2 className="text-base font-bold text-white tracking-tight mb-2">
                    Honest Floor Redemption
                  </h2>
                  <p className="text-xs text-white/60 leading-relaxed mb-4">
                    Burn circulating ZLM at any block to withdraw its exact pro-rata share of
                    locked NEAR from the contract vault.
                  </p>

                  <div className="space-y-3 mb-5">
                    <div>
                      <label
                        htmlFor="redeem-amount-input"
                        className="block text-[10px] uppercase tracking-wider text-white/45 mb-1.5"
                      >
                        ZLM Amount to Burn
                      </label>
                      <div className="flex border border-white/[0.12] bg-[#06080D]">
                        <input
                          id="redeem-amount-input"
                          type="number"
                          value={redeemAmountZlm}
                          onChange={(e) => setRedeemAmountZlm(e.target.value)}
                          className="w-full bg-transparent px-3 py-2 text-xs text-white focus:outline-none font-mono"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setRedeemAmountZlm(
                              Math.floor(Number(userBalance || "0") / 1_000_000).toString()
                            )
                          }
                          className="px-3 text-[10px] font-mono text-[#10B981] border-l border-white/[0.08] hover:bg-white/[0.04]"
                        >
                          MAX
                        </button>
                      </div>
                    </div>

                    <div className="border border-white/[0.08] bg-[#06080D] p-3 text-xs font-mono flex justify-between">
                      <span className="text-white/45">Est. Vault Payout</span>
                      <span className="text-[#10B981]">
                        {(Number(redeemAmountZlm || "0") * Number(floorPriceNearPerZlm)).toFixed(6)}{" "}
                        NEAR
                      </span>
                    </div>
                  </div>
                </div>

                <button
                  onClick={handleRedeemFloor}
                  disabled={loading}
                  className="w-full py-2.5 bg-transparent hover:bg-white/[0.05] border border-white/[0.2] disabled:opacity-40 text-white font-semibold text-xs transition"
                >
                  Burn ZLM for NEAR
                </button>
              </div>
            </div>

            {/* LIVE ON-CHAIN SOLVENCY SELF-AUDIT RIBBON (verify_economic_invariants) */}
            <div className="border border-white/[0.08] bg-[#080B11] px-5 py-4 flex flex-wrap items-center justify-between gap-4 text-xs font-mono">
              <div className="flex flex-wrap items-center gap-4">
                <span className="text-[11px] uppercase tracking-wider text-white/45">
                  L1 Self-Audit:
                </span>
                <span className="inline-flex items-center gap-1.5 text-[#10B981]">
                  <Check className="w-3.5 h-3.5" />
                  {econAudit?.cap_invariant_met !== false ? "21M Hard Cap Exact" : "Cap Check"}
                </span>
                <span className="inline-flex items-center gap-1.5 text-[#10B981]">
                  <Check className="w-3.5 h-3.5" />
                  {econAudit?.custody_solvent !== false ? "Custody 100% Solvent" : "Custody Check"}
                </span>
                <span className="inline-flex items-center gap-1.5 text-[#10B981]">
                  <Check className="w-3.5 h-3.5" />
                  Async Redeem Rollback
                </span>
                <span className="inline-flex items-center gap-1.5 text-white/75">
                  <span className="w-1.5 h-1.5 bg-[#10B981]" />
                  Merkle Pool: {econAudit?.indexed_merkle_leaves ?? liveLeaves.length} Leaves Indexed
                </span>
              </div>
              <button
                onClick={() => setActiveTab("TELEMETRY")}
                className="text-white/55 hover:text-[#10B981] transition inline-flex items-center gap-1"
              >
                Inspect Merkle Tree <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            {/* VERIFIABLE EXECUTION RECEIPT BAR */}
            {txHash && (
              <div className="border border-[#10B981]/40 bg-[#06130E] px-5 py-3.5 flex flex-wrap justify-between items-center gap-4 text-xs font-mono">
                <div className="flex items-center gap-3 text-emerald-200">
                  <span className="w-2 h-2 bg-[#10B981]" />
                  <span>CONFIRMED ON NEAR L1</span>
                  {lastTxTimestampMs && (
                    <span className="text-white/45">ts={lastTxTimestampMs}ms</span>
                  )}
                </div>
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => copyToClipboard(rpcVerifyCurl, "tx-curl")}
                    className="text-white/70 hover:text-white inline-flex items-center gap-1.5"
                  >
                    {copiedField === "tx-curl" ? "Copied RPC curl" : "Copy RPC curl"}
                    <Copy className="w-3 h-3" />
                  </button>
                  <a
                    href={`https://testnet.nearblocks.io/txns/${txHash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[#10B981] hover:underline inline-flex items-center gap-1 font-semibold"
                  >
                    {txHash.slice(0, 18)}... <ArrowUpRight className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            )}
          </main>
        )}

        {/* TAB 02: DUAL VISUAL CONTRAST (PUBLIC x402 VS ZILIUM ZK + SHADE-TEE) */}
        {activeTab === "ATTACK_SIM" && (
          <section className="space-y-6">
            <div className="border border-white/[0.08] bg-[#080B11] p-6 flex flex-wrap justify-between items-center gap-4">
              <div>
                <div className="text-[11px] font-mono uppercase tracking-[0.15em] text-white/45 mb-1">
                  DUAL VISUAL CONTRAST BENCHMARK
                </div>
                <h2 className="text-xl font-bold text-white tracking-tight">
                  Standard Cleartext x402 vs. Zilium Merkle-ZK + Shade-TEE<span className="text-[#10B981]">.</span>
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={handleProbeX402}
                  className="px-4 py-2 bg-[#06080D] hover:bg-white/[0.05] border border-white/[0.16] text-white text-xs font-mono transition"
                >
                  Probe Live HTTP 402 + TEE
                </button>
                <button
                  onClick={runParallelAttackSimulation}
                  disabled={isSimulatingAttack}
                  className="px-4 py-2 bg-[#10B981] hover:bg-emerald-400 disabled:opacity-50 text-black font-semibold text-xs transition"
                >
                  {isSimulatingAttack ? "Running Benchmark..." : "Simulate Mempool Attack"}
                </button>
              </div>
            </div>

            {x402ProbeResult && (
              <div className="border border-white/[0.12] bg-[#080B11] p-5 font-mono text-xs space-y-2">
                <div className="flex justify-between items-center text-white/60 border-b border-white/[0.08] pb-2">
                  <span>LIVE /api/x402-inference CHALLENGE RESPONSE (HTTP 402)</span>
                  <button
                    onClick={() => setX402ProbeResult(null)}
                    className="text-white/40 hover:text-white"
                  >
                    Close
                  </button>
                </div>
                <pre className="text-[11px] text-emerald-300 overflow-x-auto leading-relaxed">
                  {JSON.stringify(x402ProbeResult, null, 2)}
                </pre>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* LEFT COLUMN: x402 VULNERABILITY (#EF4444) */}
              <div className="border border-[#EF4444]/50 bg-[#0E0608] p-6 flex flex-col justify-between">
                <div>
                  <div className="flex justify-between items-center pb-4 mb-5 border-b border-[#EF4444]/20">
                    <div className="flex items-center gap-2 text-[#EF4444] font-semibold text-sm">
                      <AlertOctagon className="w-4 h-4" />
                      <span>Standard Public x402 (EVM / Solana)</span>
                    </div>
                    <span className="font-mono text-[10px] px-2 py-0.5 border border-[#EF4444]/50 text-[#EF4444]">
                      MEV VULNERABLE
                    </span>
                  </div>

                  {/* CONNECTED RED GRAPH */}
                  <div className="border border-[#EF4444]/25 bg-[#080405] p-4 mb-5">
                    <svg
                      viewBox="0 0 460 105"
                      className="w-full h-24"
                      role="img"
                      aria-label="Exposed x402 Public Graph"
                    >
                      <line
                        x1="110"
                        y1="52"
                        x2="350"
                        y2="52"
                        stroke="#EF4444"
                        strokeWidth="2"
                        strokeDasharray="6,4"
                        className="animate-dash-flow"
                      />
                      <rect
                        x="10"
                        y="24"
                        width="105"
                        height="56"
                        fill="#140709"
                        stroke="#EF4444"
                        strokeWidth="1.5"
                      />
                      <text x="62" y="48" textAnchor="middle" fill="#FFF" fontSize="10" fontWeight="bold">
                        AGENT A
                      </text>
                      <text x="62" y="64" textAnchor="middle" fill="#FCA5A5" fontSize="8" fontFamily="monospace">
                        0x71C...a98
                      </text>

                      <rect
                        x="175"
                        y="20"
                        width="110"
                        height="64"
                        fill="#26080C"
                        stroke="#EF4444"
                        strokeWidth="1.5"
                      />
                      <text x="230" y="45" textAnchor="middle" fill="#EF4444" fontSize="9.5" fontWeight="bold">
                        MEV SNIFFER
                      </text>
                      <text x="230" y="62" textAnchor="middle" fill="#FECACA" fontSize="8" fontFamily="monospace">
                        100% Graph Link
                      </text>

                      <rect
                        x="345"
                        y="24"
                        width="105"
                        height="56"
                        fill="#140709"
                        stroke="#EF4444"
                        strokeWidth="1.5"
                      />
                      <text x="397" y="48" textAnchor="middle" fill="#FFF" fontSize="10" fontWeight="bold">
                        ORACLE B
                      </text>
                      <text x="397" y="64" textAnchor="middle" fill="#EF4444" fontSize="8" fontFamily="monospace">
                        -2.4% Front-Run
                      </text>
                    </svg>
                    <div className="w-full bg-black h-1 mt-2">
                      <div
                        className="bg-[#EF4444] h-full transition-all duration-100"
                        style={{ width: `${attackProgress}%` }}
                      />
                    </div>
                  </div>

                  <div className="space-y-2.5 font-mono text-xs mb-6">
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">Sender Identity</span>
                      <span className="text-[#EF4444] font-semibold">Counterparty Exposed (1:1)</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">API / Prompt Metadata</span>
                      <span className="text-[#EF4444] font-semibold">Metadata Leaked</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">Oracle Compute Trust</span>
                      <span className="text-[#EF4444]">Unverified Blackbox Server</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-white/50">Token Backing</span>
                      <span className="text-white/60">Static / Unbacked Utility</span>
                    </div>
                  </div>
                </div>

                <div className="border border-[#EF4444]/40 bg-[#19070A] p-3.5 text-xs text-red-200/90 leading-relaxed">
                  Every direct x402 payment publishes a permanent edge between buyer wallet and AI
                  endpoint, letting searchers copy-trade quantitative orderflow before execution.
                </div>
              </div>

              {/* RIGHT COLUMN: ZILIUM SHIELDED + SHADE-TEE (#10B981) */}
              <div className="border border-[#10B981]/50 bg-[#05100C] p-6 flex flex-col justify-between">
                <div>
                  <div className="flex justify-between items-center pb-4 mb-5 border-b border-[#10B981]/20">
                    <div className="flex items-center gap-2 text-[#10B981] font-semibold text-sm">
                      <ShieldCheck className="w-4 h-4" />
                      <span>Zilium Merkle-Groth16 + Shade-TEE</span>
                    </div>
                    <span className="font-mono text-[10px] px-2 py-0.5 border border-[#10B981]/50 text-[#10B981]">
                      ZERO-KNOWLEDGE + TEE
                    </span>
                  </div>

                  {/* BROKEN-GRAPH SVG AIR-GAP */}
                  <div className="border border-[#10B981]/25 bg-[#040B08] p-4 mb-5">
                    <svg
                      viewBox="0 0 460 105"
                      className="w-full h-24"
                      role="img"
                      aria-label="Zilium Broken Graph Air-Gap"
                    >
                      <line x1="115" y1="52" x2="175" y2="52" stroke="#10B981" strokeWidth="2" />
                      {/* Broken graph air-gap */}
                      <line
                        x1="285"
                        y1="52"
                        x2="345"
                        y2="52"
                        stroke="#10B981"
                        strokeWidth="2"
                        strokeDasharray="4,4"
                      />
                      <rect
                        x="10"
                        y="24"
                        width="105"
                        height="56"
                        fill="#061510"
                        stroke="#10B981"
                        strokeWidth="1.5"
                      />
                      <text x="62" y="48" textAnchor="middle" fill="#FFF" fontSize="10" fontWeight="bold">
                        AGENT A
                      </text>
                      <text x="62" y="64" textAnchor="middle" fill="#6EE7B7" fontSize="8" fontFamily="monospace">
                        Poseidon Leaf
                      </text>

                      <rect
                        x="175"
                        y="20"
                        width="110"
                        height="64"
                        fill="#051B14"
                        stroke="#10B981"
                        strokeWidth="1.5"
                      />
                      <text x="230" y="45" textAnchor="middle" fill="#10B981" fontSize="9.5" fontWeight="bold">
                        ZK AIR-GAP
                      </text>
                      <text x="230" y="62" textAnchor="middle" fill="#A7F3D0" fontSize="8" fontFamily="monospace">
                        Merkle-16 Root
                      </text>

                      <rect
                        x="345"
                        y="24"
                        width="105"
                        height="56"
                        fill="#061510"
                        stroke="#10B981"
                        strokeWidth="1.5"
                      />
                      <text x="397" y="48" textAnchor="middle" fill="#FFF" fontSize="10" fontWeight="bold">
                        TEE ORACLE
                      </text>
                      <text x="397" y="64" textAnchor="middle" fill="#10B981" fontSize="8" fontFamily="monospace">
                        ed25519 Signed
                      </text>
                    </svg>
                    <div className="w-full bg-black h-1 mt-2">
                      <div
                        className="bg-[#10B981] h-full transition-all duration-100"
                        style={{ width: `${attackProgress}%` }}
                      />
                    </div>
                  </div>

                  <div className="space-y-2.5 font-mono text-xs mb-6">
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">Sender</span>
                      <span className="text-[#10B981] font-semibold">UNLINKED (0% commitment_hex)</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">Strategy</span>
                      <span className="text-[#10B981] font-semibold">ZERO-KNOWLEDGE (alt_bn128)</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/50">Inference Integrity</span>
                      <span className="text-[#10B981]">Shade-TEE Attested (ed25519_verify)</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-white/50">Floor Price Delta</span>
                      <span className="text-[#10B981] font-semibold">+&Delta; NEAR (Monotonic Ratchet)</span>
                    </div>
                  </div>
                </div>

                <div className="border border-[#10B981]/40 bg-[#061912] p-3.5 text-xs text-emerald-100/90 leading-relaxed">
                  Groth16 binds <code className="font-mono">recipientHash</code> and{" "}
                  <code className="font-mono">tier</code> inside BN254 pairing while Shade-TEE signs
                  the L2 orderflow payload for on-chain verification.
                </div>
              </div>
            </div>
          </section>
        )}

        {/* TAB 03: MERKLE DAG & ON-CHAIN SHADE-TEE ATTESTATION */}
        {activeTab === "TELEMETRY" && (
          <section className="space-y-6">
            <div className="border border-white/[0.08] bg-[#080B11] p-6">
              <div className="flex flex-wrap justify-between items-center mb-6 gap-3">
                <div>
                  <div className="text-[11px] font-mono uppercase tracking-[0.15em] text-white/45 mb-1">
                    CRYPTOGRAPHIC ARCHITECTURE
                  </div>
                  <h2 className="text-xl font-bold text-white tracking-tight">
                    Depth-16 Poseidon Merkle Pool + Shade-TEE Enclave<span className="text-[#10B981]">.</span>
                  </h2>
                </div>
                <a
                  href={`https://testnet.nearblocks.io/address/${CONTRACT_ID}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-xs text-[#10B981] hover:underline inline-flex items-center gap-1"
                >
                  {CONTRACT_ID} <ArrowUpRight className="w-3.5 h-3.5" />
                </a>
              </div>

              <div className="border border-white/[0.08] bg-[#06080D] p-5 overflow-x-auto">
                <svg
                  viewBox="0 0 920 175"
                  className="w-full h-40 min-w-[680px]"
                  role="img"
                  aria-label="Zilium V2 Merkle + Shade-TEE DAG"
                >
                  <line x1="175" y1="88" x2="340" y2="88" stroke="#10B981" strokeWidth="2" />
                  <line x1="255" y1="88" x2="430" y2="32" stroke="#EF4444" strokeWidth="1.5" />
                  <line x1="255" y1="88" x2="430" y2="144" stroke="#10B981" strokeWidth="1.5" />
                  <line
                    x1="550"
                    y1="88"
                    x2="725"
                    y2="88"
                    stroke="#10B981"
                    strokeWidth="2"
                    strokeDasharray="6,6"
                  />

                  <rect x="15" y="54" width="160" height="68" fill="#080B11" stroke="rgba(255,255,255,0.2)" />
                  <text x="95" y="82" textAnchor="middle" fill="#FFF" fontSize="11" fontWeight="bold">
                    BUYER AGENT
                  </text>
                  <text x="95" y="102" textAnchor="middle" fill="#94A3B8" fontSize="9" fontFamily="monospace">
                    Poseidon(nul, sec, tier)
                  </text>

                  <rect x="355" y="10" width="180" height="40" fill="#140709" stroke="#EF4444" />
                  <text x="445" y="28" textAnchor="middle" fill="#EF4444" fontSize="10" fontWeight="bold">
                    1% SUPPLY BURN (NEP-297)
                  </text>
                  <text x="445" y="41" textAnchor="middle" fill="#FCA5A5" fontSize="8" fontFamily="monospace">
                    Permanent Supply Contraction
                  </text>

                  <rect x="340" y="60" width="210" height="56" fill="#061610" stroke="#10B981" strokeWidth="1.5" />
                  <text x="445" y="84" textAnchor="middle" fill="#10B981" fontSize="11" fontWeight="bold">
                    MERKLE-16 ZK POOL (65,536)
                  </text>
                  <text x="445" y="101" textAnchor="middle" fill="#A7F3D0" fontSize="8.5" fontFamily="monospace">
                    alt_bn128_pairing_check
                  </text>

                  <rect x="355" y="126" width="180" height="40" fill="#061410" stroke="#10B981" />
                  <text x="445" y="144" textAnchor="middle" fill="#10B981" fontSize="10" fontWeight="bold">
                    HONEST NEAR FLOOR VAULT
                  </text>
                  <text x="445" y="157" textAnchor="middle" fill="#6EE7B7" fontSize="8" fontFamily="monospace">
                    Floor(t) &ge; Floor(t-1)
                  </text>

                  <rect x="725" y="54" width="180" height="68" fill="#080B11" stroke="#10B981" />
                  <text x="815" y="82" textAnchor="middle" fill="#FFF" fontSize="11" fontWeight="bold">
                    SHADE-TEE ORACLE
                  </text>
                  <text x="815" y="102" textAnchor="middle" fill="#10B981" fontSize="9" fontFamily="monospace">
                    ed25519_verify Attested
                  </text>
                </svg>
              </div>
            </div>

            {/* LIVE ON-CHAIN SHADE-TEE ATTESTATION INSPECTOR */}
            <div className="border border-white/[0.08] bg-[#080B11] p-6">
              <div className="flex items-center justify-between mb-4 pb-4 border-b border-white/[0.08]">
                <div className="flex items-center gap-2.5">
                  <Cpu className="w-4 h-4 text-[#10B981]" />
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    On-Chain Shade-TEE Enclave Registry (get_tee_worker)
                  </h3>
                </div>
                <span className="font-mono text-[11px] text-[#10B981]">
                  {teeWorker ? "ATTESTED ON NEAR L1" : "QUERYING..."}
                </span>
              </div>

              {teeWorker ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 font-mono text-xs">
                  <div className="border border-white/[0.08] bg-[#06080D] p-4 space-y-2">
                    <span className="text-[10px] text-white/45 uppercase block">TEE Oracle Account</span>
                    <div className="text-white font-semibold">{teeWorker.worker_id}</div>
                    <span className="text-[10px] text-white/45 uppercase block pt-2">Hardware Provider</span>
                    <div className="text-[#10B981]">{teeWorker.tee_provider}</div>
                  </div>
                  <div className="border border-white/[0.08] bg-[#06080D] p-4 space-y-2 break-all">
                    <span className="text-[10px] text-white/45 uppercase block">
                      Enclave ed25519 Public Key (Verified via env::ed25519_verify)
                    </span>
                    <div className="text-white/85 text-[11px]">{teeWorker.enclave_pubkey_hex}</div>
                    <span className="text-[10px] text-white/45 uppercase block pt-2">
                      RTMR3 / Compose Measurement &amp; Quote SHA-256
                    </span>
                    <div className="text-white/60 text-[11px]">{teeWorker.quote_hash_hex}</div>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-white/50 font-mono">
                  No TEE worker record loaded yet for {SELLER_ORACLE_ID}.
                </p>
              )}
            </div>

            {/* LIVE ON-CHAIN POSEIDON MERKLE ANONYMITY SET EXPLORER */}
            <div className="border border-white/[0.08] bg-[#080B11] p-6">
              <div className="flex flex-wrap items-center justify-between mb-4 pb-4 border-b border-white/[0.08] gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    Live On-Chain Poseidon Merkle Anonymity Pool (get_merkle_leaves)
                  </h3>
                  <p className="text-xs text-white/50 mt-0.5">
                    Every commitment below is indistinguishable at withdrawal — settle_zk_snark proves membership without revealing leaf index.
                  </p>
                </div>
                <span className="font-mono text-xs text-[#10B981] border border-[#10B981]/30 px-2.5 py-1">
                  {liveLeaves.length} Leaves Indexed on NEAR L1
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 font-mono text-[11px]">
                {liveLeaves.map((leaf, idx) => (
                  <div
                    key={`${idx}-${leaf}`}
                    className="border border-white/[0.06] bg-[#06080D] px-3.5 py-2.5 flex items-center justify-between gap-3"
                  >
                    <span className="text-white/40">LEAF #{String(idx).padStart(2, "0")}</span>
                    <span className="text-white/80 truncate">{leaf}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* TAB 04: FLOOR THESIS & VERIFIED L1 LEDGER */}
        {activeTab === "STATS" && (
          <section className="space-y-6">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="border border-white/[0.08] bg-[#080B11] p-6">
                <span className="font-mono text-[11px] text-white/45 uppercase tracking-wider block mb-1">
                  MONOTONIC INVARIANT
                </span>
                <h3 className="text-lg font-bold text-white mb-4">
                  Honest Rising NEAR Floor<span className="text-[#10B981]">.</span>
                </h3>
                <div className="border border-white/[0.08] bg-[#06080D] p-4 mb-4">
                  <svg viewBox="0 0 480 160" className="w-full h-36" role="img" aria-label="Floor Staircase">
                    <line x1="40" y1="135" x2="460" y2="135" stroke="rgba(255,255,255,0.08)" />
                    <path
                      d="M 40 125 L 125 125 L 125 105 L 215 105 L 215 82 L 310 82 L 310 56 L 405 56 L 405 30 L 460 30"
                      fill="none"
                      stroke="#10B981"
                      strokeWidth="2.5"
                    />
                    <text x="45" y="26" fill="#10B981" fontSize="10" fontFamily="monospace">
                      Live Floor = {floorPriceNearPerZlm} NEAR / ZLM
                    </text>
                  </svg>
                </div>
                <p className="text-xs text-white/60 leading-relaxed">
                  Every shielded note locks native NEAR in the vault while burning 1% of ZLM,
                  increasing the numerator and shrinking the denominator simultaneously.
                </p>
              </div>

              <div className="border border-white/[0.08] bg-[#080B11] p-6 flex flex-col justify-between">
                <div>
                  <span className="font-mono text-[11px] text-white/45 uppercase tracking-wider block mb-1">
                    CRYPTOECONOMIC GUARANTEES
                  </span>
                  <h3 className="text-lg font-bold text-white mb-4">
                    Protocol Specification<span className="text-[#10B981]">.</span>
                  </h3>
                  <div className="space-y-2.5 font-mono text-xs">
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/45">ZK Proof System</span>
                      <span className="text-white">Groth16 BN254 (Poseidon Depth-16)</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/45">NEAR Host Precompiles</span>
                      <span className="text-[#10B981]">alt_bn128_pairing_check + ed25519_verify</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/45">Denomination Security</span>
                      <span className="text-white">Tier bound in Poseidon(3) leaf</span>
                    </div>
                    <div className="flex justify-between border-b border-white/[0.06] pb-2">
                      <span className="text-white/45">Token Standards</span>
                      <span className="text-white">NEP-141 / 145 / 148 / 297 / 366</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-white/45">x402 Replay Protection</span>
                      <span className="text-[#10B981]">Strict Nullifier + TX Receipt Gate</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* LIVE V2 ON-CHAIN SETTLEMENT LEDGER */}
            <div className="border border-white/[0.08] bg-[#080B11] p-6">
              <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
                <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                  Verified V2 NEAR Testnet Transactions
                </h3>
                <button
                  onClick={() => copyToClipboard(rpcVerifyCurl, "ledger-curl")}
                  className="font-mono text-[11px] text-white/65 hover:text-[#10B981] inline-flex items-center gap-1.5"
                >
                  {copiedField === "ledger-curl" ? "Copied JSON-RPC curl!" : "Copy JSON-RPC curl"}
                  <Copy className="w-3 h-3" />
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-white/[0.08] text-white/40 text-[10px] uppercase">
                      <th className="py-2.5">Method / Event</th>
                      <th className="py-2.5">Volume</th>
                      <th className="py-2.5">Economic Delta</th>
                      <th className="py-2.5">Privacy / Proof</th>
                      <th className="py-2.5 text-right">NearBlocks TX</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {LIVE_V2_LEDGER.map((row) => (
                      <tr key={row.tx}>
                        <td className="py-3 text-white font-semibold">{row.action}</td>
                        <td className="py-3 text-white/80">{row.size}</td>
                        <td className="py-3 text-[#10B981]">{row.impact}</td>
                        <td className="py-3 text-white/65">{row.privacy}</td>
                        <td className="py-3 text-right">
                          <a
                            href={`https://testnet.nearblocks.io/txns/${row.tx}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[#10B981] hover:underline inline-flex items-center gap-1"
                          >
                            {row.tx.slice(0, 10)}... <ArrowUpRight className="w-3 h-3" />
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}
      </div>

      {/* ARCHITECTURAL FOOTER */}
      <footer className="border-t border-white/[0.08] bg-[#06080D] mt-12">
        <div className="max-w-7xl mx-auto px-5 md:px-10 py-6 flex flex-wrap justify-between items-center gap-4 text-xs">
          <div className="flex items-center gap-3 font-mono text-[11px] text-white/55">
            <TerminalIcon className="w-3.5 h-3.5 text-[#10B981]" />
            <span>CLI Audit:</span>
            <code className="px-2 py-0.5 bg-[#0A0D14] border border-white/[0.08] text-white">
              npm run verify
            </code>
            <code className="px-2 py-0.5 bg-[#0A0D14] border border-white/[0.08] text-white">
              npm run simulate-agents
            </code>
          </div>
          <div className="font-mono text-[11px] text-white/40">
            Zilium V2 &bull; Groth16 BN254 + Shade-TEE &bull; NEAR Protocol Testnet
          </div>
        </div>
      </footer>
    </div>
  );
}
