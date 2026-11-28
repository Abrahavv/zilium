import * as snarkjs from "snarkjs";
import { buildPoseidon } from "circomlibjs";

export const MERKLE_TREE_DEPTH = 16;

export interface Groth16ProofPayload {
  a_hex: string;
  b_hex: string;
  c_hex: string;
}

export interface ShieldedPoseidonNote {
  nullifierDec: string;
  secretDec: string;
  tier: 1 | 2 | 3;
  commitmentHex: string;
  nullifierHashHex: string;
}

export interface MerkleWithdrawalProofBundle {
  proof: Groth16ProofPayload;
  rootHex: string;
  nullifierHashHex: string;
  tier: 1 | 2 | 3;
  recipientId: string;
  relayerId: string;
  feeBps: number;
  leafIndex: number;
  publicSignals: string[];
}

let poseidonPromise: Promise<any> | null = null;
function getPoseidon() {
  if (!poseidonPromise) {
    poseidonPromise = buildPoseidon();
  }
  return poseidonPromise;
}

export function decToLe32Hex(decStr: string): string {
  let n = BigInt(decStr);
  const mask = BigInt(0xff);
  const shift = BigInt(8);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number(n & mask);
    n >>= shift;
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function le32HexToBigInt(hexStr: string): bigint {
  const clean = hexStr.trim().toLowerCase().replace(/^0x/, "");
  if (clean.length !== 64) {
    throw new Error(`Expected 32-byte (64 hex chars) field element, got length ${clean.length}`);
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return leBytesToBigInt(bytes);
}

export function g1ToLe64Hex(pt: string[]): string {
  return decToLe32Hex(pt[0]) + decToLe32Hex(pt[1]);
}

export function g2ToLe128Hex(pt: string[][]): string {
  return (
    decToLe32Hex(pt[0][0]) +
    decToLe32Hex(pt[0][1]) +
    decToLe32Hex(pt[1][0]) +
    decToLe32Hex(pt[1][1])
  );
}

export function leBytesToBigInt(bytes: Uint8Array): bigint {
  let n = BigInt(0);
  const shift = BigInt(8);
  for (let i = bytes.length - 1; i >= 0; i--) {
    n = (n << shift) | BigInt(bytes[i]);
  }
  return n;
}

export async function deriveAccountFieldDec(accountId: string): Promise<string> {
  const enc = new TextEncoder().encode(accountId.trim());
  const buf = await globalThis.crypto.subtle.digest("SHA-256", enc);
  const digest = new Uint8Array(buf);
  // Mask top 3 bits -> 253-bit field element (< BN254 scalar prime r)
  digest[31] &= 0x1f;
  return leBytesToBigInt(digest).toString();
}

/**
 * Step 1 (Deposit Time): Generate CSPRNG nullifier + secret and compute
 * tier-bound Poseidon commitment = Poseidon(nullifier, secret, tier).
 */
export async function createPoseidonShieldNote(tier: 1 | 2 | 3): Promise<ShieldedPoseidonNote> {
  const poseidon = await getPoseidon();
  const F = poseidon.F;

  const randBytes = new Uint8Array(62);
  globalThis.crypto.getRandomValues(randBytes);

  const nullifier = leBytesToBigInt(randBytes.slice(0, 31));
  const secret = leBytesToBigInt(randBytes.slice(31, 62));

  const commitmentField = F.toObject(poseidon([nullifier, secret, BigInt(tier)]));
  const nullifierHashField = F.toObject(poseidon([nullifier]));

  return {
    nullifierDec: nullifier.toString(),
    secretDec: secret.toString(),
    tier,
    commitmentHex: decToLe32Hex(commitmentField.toString()),
    nullifierHashHex: decToLe32Hex(nullifierHashField.toString()),
  };
}

/**
 * Step 2 (Settlement Time): Build Depth-16 Poseidon Merkle inclusion path over active on-chain leaves
 * and prove knowledge of (nullifier, secret, path) without EVER revealing commitmentHex!
 */
export async function proveMerkleWithdrawal(params: {
  nullifierDec: string;
  secretDec: string;
  tier: 1 | 2 | 3;
  leavesHex: string[];
  recipientId: string;
  relayerId: string;
  feeBps?: number;
  wasmPath?: string;
  zkeyPath?: string;
}): Promise<MerkleWithdrawalProofBundle> {
  const {
    nullifierDec,
    secretDec,
    tier,
    leavesHex,
    recipientId,
    relayerId,
    feeBps = 0,
    wasmPath = "/zk/zilium_withdraw.wasm",
    zkeyPath = "/zk/zilium_withdraw_final.zkey",
  } = params;

  const poseidon = await getPoseidon();
  const F = poseidon.F;

  const nullifier = BigInt(nullifierDec);
  const secret = BigInt(secretDec);
  const commitmentField: bigint = F.toObject(poseidon([nullifier, secret, BigInt(tier)]));
  const commitmentHex = decToLe32Hex(commitmentField.toString());
  const nullifierHashField: bigint = F.toObject(poseidon([nullifier]));

  const normalizedLeaves = leavesHex.map((h) => h.trim().toLowerCase());
  const leafIndex = normalizedLeaves.indexOf(commitmentHex.toLowerCase());
  if (leafIndex === -1) {
    throw new Error("Shielded note commitment not yet indexed in on-chain Merkle tree");
  }

  // Precompute zero hashes Z[0..16] where Z[0] = 0
  const zeros: bigint[] = [BigInt(0)];
  for (let level = 0; level < MERKLE_TREE_DEPTH; level++) {
    zeros.push(F.toObject(poseidon([zeros[level], zeros[level]])));
  }

  // Sparse level map: only compute non-zero nodes (O(N * depth), fast even for thousands of leaves)
  let levelMap = new Map<number, bigint>();
  for (let i = 0; i < normalizedLeaves.length; i++) {
    levelMap.set(i, le32HexToBigInt(normalizedLeaves[i]));
  }

  const pathElements: string[] = [];
  const pathIndices: number[] = [];
  let curIndex = leafIndex;

  for (let level = 0; level < MERKLE_TREE_DEPTH; level++) {
    const isRight = curIndex & 1;
    const siblingIndex = isRight ? curIndex - 1 : curIndex + 1;
    const siblingVal = levelMap.get(siblingIndex) ?? zeros[level];

    pathIndices.push(isRight);
    pathElements.push(siblingVal.toString());

    const nextMap = new Map<number, bigint>();
    const parentIndices = new Set<number>();
    levelMap.forEach((_val, idx) => {
      parentIndices.add(idx >> 1);
    });

    parentIndices.forEach((pIdx) => {
      const leftVal = levelMap.get(pIdx * 2) ?? zeros[level];
      const rightVal = levelMap.get(pIdx * 2 + 1) ?? zeros[level];
      nextMap.set(pIdx, F.toObject(poseidon([leftVal, rightVal])));
    });

    levelMap = nextMap;
    curIndex >>= 1;
  }

  const rootField = levelMap.get(0) ?? zeros[MERKLE_TREE_DEPTH];
  const recipientHashDec = await deriveAccountFieldDec(recipientId);
  const relayerHashDec = await deriveAccountFieldDec(relayerId);

  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    {
      root: rootField.toString(),
      nullifierHash: nullifierHashField.toString(),
      tier: String(tier),
      recipientHash: recipientHashDec,
      relayerHash: relayerHashDec,
      feeBps: String(feeBps),
      nullifier: nullifierDec,
      secret: secretDec,
      pathElements,
      pathIndices,
    },
    wasmPath,
    zkeyPath
  );

  return {
    proof: {
      a_hex: g1ToLe64Hex(proof.pi_a),
      b_hex: g2ToLe128Hex(proof.pi_b),
      c_hex: g1ToLe64Hex(proof.pi_c),
    },
    rootHex: decToLe32Hex(rootField.toString()),
    nullifierHashHex: decToLe32Hex(nullifierHashField.toString()),
    tier,
    recipientId: recipientId.trim(),
    relayerId: relayerId.trim(),
    feeBps,
    leafIndex,
    publicSignals,
  };
}
