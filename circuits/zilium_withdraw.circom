pragma circom 2.0.0;

include "circomlib/circuits/poseidon.circom";

template MerkleTreeChecker(levels) {
    signal input leaf;
    signal input root;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    component hashers[levels];
    signal hashes[levels + 1];
    signal leftDiff[levels];
    signal left[levels];
    signal right[levels];

    hashes[0] <== leaf;

    for (var i = 0; i < levels; i++) {
        pathIndices[i] * (1 - pathIndices[i]) === 0;

        // If pathIndices[i] == 0: left = hashes[i], right = pathElements[i]
        // If pathIndices[i] == 1: left = pathElements[i], right = hashes[i]
        leftDiff[i] <== pathIndices[i] * (pathElements[i] - hashes[i]);
        left[i] <== hashes[i] + leftDiff[i];
        right[i] <== pathElements[i] - leftDiff[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== left[i];
        hashers[i].inputs[1] <== right[i];

        hashes[i + 1] <== hashers[i].out;
    }

    root === hashes[levels];
}

template ZiliumWithdraw(levels) {
    // Public signals verified on-chain via NEAR alt_bn128_pairing_check
    signal input root;
    signal input nullifierHash;
    signal input tier;
    signal input recipientHash;
    signal input relayerHash;
    signal input feeBps;

    // Private witness (NEVER revealed on-chain)
    signal input nullifier;
    signal input secret;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    // 1. Private Commitment = Poseidon(3)([nullifier, secret, tier])
    //    Internal wire only: commitment is NEVER exposed publicly at settlement.
    //    Binding `tier` prevents denomination-escalation attacks.
    component commitHasher = Poseidon(3);
    commitHasher.inputs[0] <== nullifier;
    commitHasher.inputs[1] <== secret;
    commitHasher.inputs[2] <== tier;

    // 2. Nullifier Hash = Poseidon(1)([nullifier])
    component nullifierHasher = Poseidon(1);
    nullifierHasher.inputs[0] <== nullifier;
    nullifierHash === nullifierHasher.out;

    // 3. Depth-16 Poseidon Merkle Tree Inclusion Proof (65,536 anonymity set capacity)
    component tree = MerkleTreeChecker(levels);
    tree.leaf <== commitHasher.out;
    tree.root <== root;
    for (var i = 0; i < levels; i++) {
        tree.pathElements[i] <== pathElements[i];
        tree.pathIndices[i] <== pathIndices[i];
    }

    // 4. Bind public execution metadata into R1CS constraints (anti-MEV / anti-tampering)
    signal recipientSquare;
    signal relayerSquare;
    signal feeSquare;
    recipientSquare <== recipientHash * recipientHash;
    relayerSquare <== relayerHash * relayerHash;
    feeSquare <== feeBps * feeBps;
}

component main {public [root, nullifierHash, tier, recipientHash, relayerHash, feeBps]} = ZiliumWithdraw(16);
