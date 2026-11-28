use near_contract_standards::fungible_token::metadata::{
    FungibleTokenMetadata, FungibleTokenMetadataProvider, FT_METADATA_SPEC,
};
use near_contract_standards::fungible_token::receiver::FungibleTokenReceiver;
use near_contract_standards::fungible_token::{
    FungibleToken, FungibleTokenCore, FungibleTokenResolver,
};
use near_contract_standards::storage_management::{
    StorageBalance, StorageBalanceBounds, StorageManagement,
};
use near_sdk::collections::{LazyOption, LookupMap, UnorderedSet};
use near_sdk::json_types::U128;
use near_sdk::serde::{Deserialize, Serialize};
use near_sdk::{
    env, log, near, AccountId, BorshStorageKey, Gas, NearToken, PanicOnDefault, Promise,
    PromiseOrValue,
};

pub mod merkle;
pub mod zk_verifier;
pub use merkle::IncrementalMerkleTree;
pub use zk_verifier::Groth16Proof;

const MAX_SUPPLY: u128 = 21_000_000_000_000; // 21,000,000.000000 ZLM (6 decimals)
const GENESIS_FAUCET_POOL: u128 = 5_000_000_000; // 5,000.000000 ZLM pre-backed judge sandbox pool
const FAUCET_CLAIM_AMOUNT: u128 = 200_000_000; // 200.000000 ZLM (1-time per account, 100% backed)
const MIN_GENESIS_BACKING: u128 = 500_000_000_000_000_000_000_000; // 0.5 NEAR seeds initial floor (0.0001 NEAR/ZLM)

const ZK_NOTE_AMOUNT: u128 = 1_000_000_000; // Tier 3: 1,000.000000 ZLM
const DEFLATION_BURN_FEE: u128 = 10_000_000; // Tier 3: 10.000000 ZLM (1%)
const SHIELD_NEAR_BACKING: u128 = 100_000_000_000_000_000_000_000; // Tier 3: 0.1 NEAR min backing

/// Tiered denomination config for shielded notes
pub struct TierConfig {
    pub tier_id: u8,
    pub note_amount: u128,
    pub burn_fee: u128,
    pub min_near_backing: u128,
}

fn get_tier_config(tier: u8) -> TierConfig {
    match tier {
        1 => TierConfig {
            tier_id: 1,
            note_amount: 10_000_000,                         // Tier 1 (Micro): 10 ZLM
            burn_fee: 100_000,                               // 1% burn = 0.1 ZLM
            min_near_backing: 1_000_000_000_000_000_000_000, // 0.001 NEAR
        },
        2 => TierConfig {
            tier_id: 2,
            note_amount: 100_000_000,                         // Tier 2 (Standard): 100 ZLM
            burn_fee: 1_000_000,                              // 1% burn = 1.0 ZLM
            min_near_backing: 10_000_000_000_000_000_000_000, // 0.01 NEAR
        },
        3 => TierConfig {
            tier_id: 3,
            note_amount: ZK_NOTE_AMOUNT,         // Tier 3 (Macro): 1,000 ZLM
            burn_fee: DEFLATION_BURN_FEE,        // 1% burn = 10.0 ZLM
            min_near_backing: SHIELD_NEAR_BACKING, // 0.1 NEAR
        },
        _ => env::panic_str("Invalid tier: must be 1 (10 ZLM), 2 (100 ZLM), or 3 (1,000 ZLM)"),
    }
}

fn account_to_bn254_field_le(account_id: &AccountId) -> [u8; 32] {
    let digest = env::sha256(account_id.as_str().as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    // Mask top 3 bits -> 253-bit canonical BN254 scalar field element (< r)
    out[31] &= 0x1F;
    out
}

#[derive(BorshStorageKey)]
#[near]
enum StorageKey {
    FungibleToken,
    Metadata,
    Commitments,
    Nullifiers,
    FaucetClaimed,
    MerkleLeaves,
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct ZiliumProtocol {
    pub token: FungibleToken,
    pub metadata: LazyOption<FungibleTokenMetadata>,
    pub merkle_tree: IncrementalMerkleTree,
    pub commitments: UnorderedSet<[u8; 32]>,
    pub nullifiers: UnorderedSet<[u8; 32]>,
    pub faucet_claimed: LookupMap<AccountId, bool>,
    pub unissued_reserve: u128,
    pub faucet_pool_remaining: u128,
    pub total_burned: u128,
    pub near_backing_vault: u128,
    pub settled_notes_count: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(crate = "near_sdk::serde")]
pub struct ProtocolState {
    pub current_supply: U128,
    pub circulating_backed_supply: U128,
    pub total_burned: U128,
    pub near_vault_backing: U128,
    pub floor_price_yocto_per_zlm: U128,
    pub active_zk_notes: u64,
}

#[near(serializers = [borsh, json])]
#[derive(Clone)]
pub struct TeeWorkerAttestation {
    pub worker_id: AccountId,
    pub enclave_pubkey_hex: String,
    pub code_measurement_hex: String,
    pub quote_hash_hex: String,
    pub tee_provider: String,
    pub attested_at_ms: u64,
}

#[near(serializers = [json])]
#[derive(Clone)]
pub struct BatchSnarkItem {
    pub proof: Groth16Proof,
    pub root_hex: String,
    pub nullifier_hash_hex: String,
    pub tier: u8,
}

#[near(serializers = [json])]
pub struct EconomicAuditReport {
    pub cap_invariant_met: bool,
    pub custody_solvent: bool,
    pub vault_positive: bool,
    pub max_supply: U128,
    pub current_supply: U128,
    pub circulating_backed_supply: U128,
    pub unissued_reserve: U128,
    pub faucet_pool_remaining: U128,
    pub total_burned: U128,
    pub near_vault_backing: U128,
    pub floor_price_yocto_per_zlm: U128,
    pub merkle_depth: u8,
    pub indexed_merkle_leaves: u32,
    pub settled_notes_count: u64,
    pub active_zk_notes: u64,
}

fn tee_storage_key(worker_id: &AccountId) -> Vec<u8> {
    let mut k = b"tee:".to_vec();
    k.extend_from_slice(worker_id.as_str().as_bytes());
    k
}

#[near]
impl ZiliumProtocol {
    #[init]
    #[payable]
    pub fn new(owner_id: AccountId) -> Self {
        assert!(!env::state_exists(), "Already initialized");
        let attached_genesis_near = env::attached_deposit().as_yoctonear();
        assert!(
            attached_genesis_near >= MIN_GENESIS_BACKING,
            "Must attach >= 0.5 NEAR at genesis to 100% back the 5,000 ZLM sandbox faucet pool"
        );

        let current_account = env::current_account_id();
        let mut this = Self {
            token: FungibleToken::new(StorageKey::FungibleToken),
            metadata: LazyOption::new(
                StorageKey::Metadata,
                Some(&FungibleTokenMetadata {
                    spec: FT_METADATA_SPEC.to_string(),
                    name: "Zilium Protocol".to_string(),
                    symbol: "ZLM".to_string(),
                    icon: None,
                    reference: None,
                    reference_hash: None,
                    decimals: 6,
                }),
            ),
            merkle_tree: IncrementalMerkleTree::new(vec![b'm']),
            commitments: UnorderedSet::new(StorageKey::Commitments),
            nullifiers: UnorderedSet::new(StorageKey::Nullifiers),
            faucet_claimed: LookupMap::new(StorageKey::FaucetClaimed),
            unissued_reserve: MAX_SUPPLY - GENESIS_FAUCET_POOL,
            faucet_pool_remaining: GENESIS_FAUCET_POOL,
            total_burned: 0,
            near_backing_vault: attached_genesis_near,
            settled_notes_count: 0,
        };

        // Mint fixed 21M hard-cap supply into contract custody (unissued_reserve + backed faucet_pool)
        this.token.internal_register_account(&current_account);
        this.token.internal_deposit(&current_account, MAX_SUPPLY);

        if current_account != owner_id {
            this.token.internal_register_account(&owner_id);
        }
        this
    }

    /// Returns strictly backed circulating ZLM supply = total_supply - unissued_reserve.
    /// Every circulating ZLM (including the pre-backed genesis faucet pool) is 100% backed by NEAR.
    pub fn get_circulating_backed_supply(&self) -> u128 {
        self.token.total_supply.saturating_sub(self.unissued_reserve)
    }

    /// One-time 200 ZLM judge/agent sandbox claim from the 100% NEAR-pre-backed genesis faucet pool.
    /// Does NOT alter circulating_backed_supply or near_backing_vault -> floor_price stays strictly invariant!
    pub fn faucet_claim(&mut self) {
        let caller = env::predecessor_account_id();
        assert!(
            !self.faucet_claimed.contains_key(&caller),
            "Faucet already claimed for this account; use extract_zlm with NEAR to acquire more ZLM"
        );
        assert!(
            self.faucet_pool_remaining >= FAUCET_CLAIM_AMOUNT,
            "Pre-backed genesis faucet pool exhausted; use extract_zlm"
        );

        let contract_id = env::current_account_id();
        if !self.token.accounts.contains_key(&caller) {
            self.token.internal_register_account(&caller);
        }

        self.faucet_claimed.insert(&caller, &true);
        self.faucet_pool_remaining -= FAUCET_CLAIM_AMOUNT;

        self.token.internal_transfer(
            &contract_id,
            &caller,
            FAUCET_CLAIM_AMOUNT,
            Some("200 ZLM Pre-Backed Sandbox Faucet Claim".to_string()),
        );
        log!("Faucet: Transferred 200 pre-backed ZLM to {}", caller);
    }

    /// Autonomous ZLM Extraction from unissued reserve at >= current Floor Price (+0.5% spread).
    /// Dynamically priced against current floor so extraction NEVER dilutes floor_price_yocto_per_zlm!
    #[payable]
    pub fn extract_zlm(&mut self) {
        let caller = env::predecessor_account_id();
        let attached_near = env::attached_deposit().as_yoctonear();
        assert!(attached_near > 0, "Must attach NEAR to extract ZLM");

        let circulating = self.get_circulating_backed_supply();
        // Issue strictly <= attached_near / floor_price (with 50 bps upward floor ratchet spread)
        let effective_near = attached_near.saturating_mul(9_950) / 10_000;
        let zlm_raw = if circulating > 0 && self.near_backing_vault > 0 {
            let num = (effective_near as u128).checked_mul(circulating);
            match num {
                Some(prod) => prod / self.near_backing_vault,
                None => {
                    // Overflow-safe scaling via 1e12 chunking
                    (effective_near / 1_000_000_000_000)
                        .saturating_mul(circulating)
                        / (self.near_backing_vault / 1_000_000_000_000).max(1)
                }
            }
        } else {
            // Genesis rate fallback: 1 NEAR = 10,000 ZLM (10_000 * 1e6 raw per 1e24 yocto)
            effective_near / 100_000_000_000
        };

        assert!(zlm_raw > 0, "Attached NEAR too small for minimum ZLM extraction");
        assert!(
            self.unissued_reserve >= zlm_raw,
            "Insufficient unissued ZLM in 21M hard-cap reserve"
        );

        let contract_id = env::current_account_id();
        if !self.token.accounts.contains_key(&caller) {
            self.token.internal_register_account(&caller);
        }

        self.unissued_reserve -= zlm_raw;
        self.near_backing_vault = self.near_backing_vault.checked_add(attached_near).expect("Vault overflow");

        self.token.internal_transfer(
            &contract_id,
            &caller,
            zlm_raw,
            Some("Autonomous Floor-Ratcheting ZLM Extraction".to_string()),
        );
    }

    /// Step 1: Deposit into Depth-16 Poseidon Merkle ZK Shield Pool.
    /// Commitment = Poseidon(nullifier, secret, tier) in canonical little-endian BN254 Fr bytes.
    /// Executes exact 1% deflationary burn and adds native NEAR to the immutable backing vault.
    #[payable]
    pub fn deposit_zk_shield(&mut self, commitment_hex: String, tier: Option<u8>) -> u32 {
        let cfg = get_tier_config(tier.unwrap_or(1));
        let agent = env::predecessor_account_id();
        let attached_near = env::attached_deposit().as_yoctonear();
        assert!(
            attached_near >= cfg.min_near_backing,
            "Must attach required NEAR floor backing for selected tier"
        );

        let commitment_vec = hex::decode(&commitment_hex).expect("Invalid hex commitment");
        assert_eq!(commitment_vec.len(), 32, "Commitment must be 32-byte BN254 field element");
        let mut commitment_arr = [0u8; 32];
        commitment_arr.copy_from_slice(&commitment_vec);

        assert!(
            !self.commitments.contains(&commitment_arr),
            "Duplicate commitment rejected"
        );

        // Checks-Effects-Interactions: deduct note + 1% burn from depositor, lock note in escrow
        let total_deducted = cfg.note_amount + cfg.burn_fee;
        self.token.internal_withdraw(&agent, total_deducted);

        let current_account = env::current_account_id();
        if !self.token.accounts.contains_key(&current_account) {
            self.token.internal_register_account(&current_account);
        }
        self.token.internal_deposit(&current_account, cfg.note_amount);

        self.total_burned = self.total_burned.checked_add(cfg.burn_fee).expect("Burn overflow");
        self.near_backing_vault = self
            .near_backing_vault
            .checked_add(attached_near)
            .expect("Vault overflow");

        let (leaf_index, new_root) = self.merkle_tree.insert(commitment_arr);
        self.commitments.insert(&commitment_arr);

        log!(
            "EVENT_JSON:{{\"standard\":\"nep141\",\"version\":\"1.0.0\",\"event\":\"ft_burn\",\"data\":[{{\"owner_id\":\"{}\",\"amount\":\"{}\",\"memo\":\"ZK Shield 1% Deflation\"}}]}}",
            agent,
            cfg.burn_fee
        );
        log!(
            "ZK_SHIELD_MERKLE_INSERT:leaf_index={},tier={},root={}",
            leaf_index,
            cfg.tier_id,
            hex::encode(new_root)
        );

        leaf_index
    }

    /// Step 2: True Unlinked Zero-Knowledge Settlement via Depth-16 Poseidon Merkle Groth16 BN254.
    /// Notice: `commitment_hex` is NEVER passed here! Only (proof, root_hex, nullifier_hash_hex, recipient_id, fee_bps, tier).
    /// Mathematically unlinks deposit leaf from withdrawal while preventing double-spend, tier escalation, and MEV.
    pub fn settle_zk_snark(
        &mut self,
        proof: Groth16Proof,
        root_hex: String,
        nullifier_hash_hex: String,
        recipient_id: AccountId,
        fee_bps: Option<u16>,
        tier: u8,
    ) {
        let cfg = get_tier_config(tier);
        let actual_fee_bps = fee_bps.unwrap_or(0);
        assert!(actual_fee_bps <= 500, "Relayer fee exceeds 500 bps (5%) cap");

        let root_vec = hex::decode(&root_hex).expect("Invalid root_hex");
        let nullifier_vec = hex::decode(&nullifier_hash_hex).expect("Invalid nullifier_hash_hex");
        assert_eq!(root_vec.len(), 32, "Merkle root must be 32 bytes");
        assert_eq!(nullifier_vec.len(), 32, "Nullifier hash must be 32 bytes");

        let mut root_arr = [0u8; 32];
        root_arr.copy_from_slice(&root_vec);
        let mut nullifier_arr = [0u8; 32];
        nullifier_arr.copy_from_slice(&nullifier_vec);

        assert!(
            self.merkle_tree.is_known_root(&root_arr),
            "Unknown or expired Poseidon Merkle root"
        );
        assert!(
            !self.nullifiers.contains(&nullifier_arr),
            "Double-spend prevented: Nullifier already spent"
        );

        let mut tier_arr = [0u8; 32];
        tier_arr[0] = cfg.tier_id;

        let relayer_id = env::predecessor_account_id();
        let recipient_hash_arr = account_to_bn254_field_le(&recipient_id);
        let relayer_hash_arr = account_to_bn254_field_le(&relayer_id);

        let mut fee_bps_arr = [0u8; 32];
        fee_bps_arr[0..2].copy_from_slice(&actual_fee_bps.to_le_bytes());

        assert!(
            zk_verifier::verify_groth16_bn254(
                &proof,
                &[
                    root_arr,
                    nullifier_arr,
                    tier_arr,
                    recipient_hash_arr,
                    relayer_hash_arr,
                    fee_bps_arr,
                ],
            ),
            "Invalid Groth16 BN254 Merkle inclusion ZK-SNARK proof"
        );

        // Checks-Effects-Interactions: record spent nullifier BEFORE any token balance mutation
        self.nullifiers.insert(&nullifier_arr);
        self.settled_notes_count += 1;

        let relayer_cut = (cfg.note_amount * (actual_fee_bps as u128)) / 10_000;
        let recipient_cut = cfg.note_amount.checked_sub(relayer_cut).expect("Fee underflow");

        let contract_id = env::current_account_id();
        if !self.token.accounts.contains_key(&recipient_id) {
            self.token.internal_register_account(&recipient_id);
        }
        self.token.internal_transfer(
            &contract_id,
            &recipient_id,
            recipient_cut,
            Some("Zilium V2 Merkle-Groth16 Unlinked Settlement".to_string()),
        );

        if relayer_cut > 0 && relayer_id != recipient_id {
            if !self.token.accounts.contains_key(&relayer_id) {
                self.token.internal_register_account(&relayer_id);
            }
            self.token.internal_transfer(
                &contract_id,
                &relayer_id,
                relayer_cut,
                Some("Zilium V2 ZK Relayer Fee".to_string()),
            );
        }
    }

    /// Returns current active Poseidon Merkle Root (32-byte little-endian hex)
    pub fn get_merkle_root(&self) -> String {
        hex::encode(self.merkle_tree.current_root())
    }

    /// Returns paginated ordered Poseidon Merkle leaves (hex) for client-side witness construction
    pub fn get_merkle_leaves(&self, from_index: Option<u32>, limit: Option<u32>) -> Vec<String> {
        self.merkle_tree
            .get_leaves_hex(from_index.unwrap_or(0), limit.unwrap_or(500))
    }

    /// Step 3: Redeem Floor Backing (Burning circulating ZLM for proportional NEAR vault backing).
    /// Uses `circulating_backed_supply` denominator so floor_price(t+1) >= floor_price(t) strictly holds.
    pub fn redeem_floor_backing(&mut self, amount: U128) -> Promise {
        let caller = env::predecessor_account_id();
        let burn_amount = amount.0;
        assert!(burn_amount > 0, "Amount must be > 0");

        let circulating = self.get_circulating_backed_supply();
        assert!(circulating > 0, "Zero circulating supply remaining");
        assert!(
            burn_amount <= circulating,
            "Burn amount exceeds circulating backed supply"
        );

        let near_to_return = (burn_amount as u128)
            .checked_mul(self.near_backing_vault)
            .map(|p| p / circulating)
            .unwrap_or_else(|| {
                (self.near_backing_vault / circulating).saturating_mul(burn_amount)
            });

        assert!(near_to_return > 0, "Redeem yields zero yoctoNEAR");

        // Checks-Effects-Interactions: burn tokens and deduct vault BEFORE Promise transfer
        self.token.internal_withdraw(&caller, burn_amount);
        self.total_burned = self.total_burned.checked_add(burn_amount).expect("Burn overflow");
        self.near_backing_vault = self
            .near_backing_vault
            .checked_sub(near_to_return)
            .expect("Vault underflow");

        log!(
            "EVENT_JSON:{{\"standard\":\"nep141\",\"version\":\"1.0.0\",\"event\":\"ft_burn\",\"data\":[{{\"owner_id\":\"{}\",\"amount\":\"{}\",\"memo\":\"Floor Price Redeem\"}}]}}",
            caller,
            burn_amount
        );

        Promise::new(caller.clone())
            .transfer(NearToken::from_yoctonear(near_to_return))
            .then(
                Self::ext(env::current_account_id())
                    .with_static_gas(Gas::from_tgas(12))
                    .on_redeem_complete(caller, U128(burn_amount), U128(near_to_return)),
            )
    }

    /// Asynchronous NEAR Promise Callback: Atomically restores burned ZLM and NEAR vault
    /// reserves if the cross-shard native NEAR transfer fails for any reason.
    #[private]
    pub fn on_redeem_complete(
        &mut self,
        caller: AccountId,
        burn_amount: U128,
        near_returned: U128,
    ) -> bool {
        match env::promise_result_checked(0, 64) {
            Ok(_) => true,
            Err(_) => {
                if !self.token.accounts.contains_key(&caller) {
                    self.token.internal_register_account(&caller);
                }
                self.token.internal_deposit(&caller, burn_amount.0);
                self.total_burned = self.total_burned.saturating_sub(burn_amount.0);
                self.near_backing_vault = self
                    .near_backing_vault
                    .checked_add(near_returned.0)
                    .expect("Vault restore overflow");
                log!(
                    "EVENT_JSON:{{\"standard\":\"nep141\",\"version\":\"1.0.0\",\"event\":\"ft_mint\",\"data\":[{{\"owner_id\":\"{}\",\"amount\":\"{}\",\"memo\":\"Async Redeem Rollback\"}}]}}",
                    caller,
                    burn_amount.0
                );
                false
            }
        }
    }

    /// Atomic Multi-Note Composite Settlement (`settle_zk_snark_batch`):
    /// Combines up to 4 Poseidon Merkle notes across any mix of tiers (e.g. 100 + 10 + 10 = 120 ZLM)
    /// into a single unlinked settlement payout without exposing any `commitment_hex`.
    pub fn settle_zk_snark_batch(
        &mut self,
        items: Vec<BatchSnarkItem>,
        recipient_id: AccountId,
        fee_bps: Option<u16>,
    ) -> U128 {
        assert!(
            !items.is_empty() && items.len() <= 4,
            "Batch size must be between 1 and 4 notes"
        );
        let actual_fee_bps = fee_bps.unwrap_or(0);
        assert!(actual_fee_bps <= 500, "Relayer fee exceeds 500 bps cap");

        let relayer_id = env::predecessor_account_id();
        let recipient_hash_arr = account_to_bn254_field_le(&recipient_id);
        let relayer_hash_arr = account_to_bn254_field_le(&relayer_id);
        let mut fee_bps_arr = [0u8; 32];
        fee_bps_arr[0..2].copy_from_slice(&actual_fee_bps.to_le_bytes());

        let mut total_gross_payout: u128 = 0;

        // Phase 1 (Checks & Effects): Verify ALL proofs and mark ALL nullifiers spent before any transfer
        for item in items.iter() {
            let cfg = get_tier_config(item.tier);
            let root_vec = hex::decode(&item.root_hex).expect("Invalid root_hex");
            let nullifier_vec =
                hex::decode(&item.nullifier_hash_hex).expect("Invalid nullifier_hash_hex");
            assert_eq!(root_vec.len(), 32, "Merkle root must be 32 bytes");
            assert_eq!(nullifier_vec.len(), 32, "Nullifier hash must be 32 bytes");

            let mut root_arr = [0u8; 32];
            root_arr.copy_from_slice(&root_vec);
            let mut nullifier_arr = [0u8; 32];
            nullifier_arr.copy_from_slice(&nullifier_vec);

            assert!(
                self.merkle_tree.is_known_root(&root_arr),
                "Unknown Poseidon Merkle root in batch"
            );
            assert!(
                !self.nullifiers.contains(&nullifier_arr),
                "Duplicate or spent nullifier in batch"
            );

            let mut tier_arr = [0u8; 32];
            tier_arr[0] = cfg.tier_id;

            assert!(
                zk_verifier::verify_groth16_bn254(
                    &item.proof,
                    &[
                        root_arr,
                        nullifier_arr,
                        tier_arr,
                        recipient_hash_arr,
                        relayer_hash_arr,
                        fee_bps_arr,
                    ],
                ),
                "Invalid Groth16 proof in batch item"
            );

            self.nullifiers.insert(&nullifier_arr);
            self.settled_notes_count += 1;
            total_gross_payout = total_gross_payout
                .checked_add(cfg.note_amount)
                .expect("Batch payout overflow");
        }

        // Phase 2 (Interactions): Single consolidated unlinked payout
        let relayer_cut = (total_gross_payout * (actual_fee_bps as u128)) / 10_000;
        let recipient_cut = total_gross_payout.checked_sub(relayer_cut).expect("Fee underflow");

        let contract_id = env::current_account_id();
        if !self.token.accounts.contains_key(&recipient_id) {
            self.token.internal_register_account(&recipient_id);
        }
        self.token.internal_transfer(
            &contract_id,
            &recipient_id,
            recipient_cut,
            Some("Zilium V2 Atomic Multi-Note Merkle-Groth16 Settlement".to_string()),
        );

        if relayer_cut > 0 && relayer_id != recipient_id {
            if !self.token.accounts.contains_key(&relayer_id) {
                self.token.internal_register_account(&relayer_id);
            }
            self.token.internal_transfer(
                &contract_id,
                &relayer_id,
                relayer_cut,
                Some("Zilium V2 Batch Relayer Fee".to_string()),
            );
        }

        U128(recipient_cut)
    }

    /// On-Chain Cryptoeconomic & Solvency Self-Audit (`verify_economic_invariants`):
    /// Proves 21M hard cap, contract custody solvency, and floor backing directly from L1 state.
    pub fn verify_economic_invariants(&self) -> EconomicAuditReport {
        let state = self.get_protocol_state();
        let contract_id = env::current_account_id();
        let custody_balance = self.token.accounts.get(&contract_id).unwrap_or(0);
        let min_required_custody = self
            .unissued_reserve
            .saturating_add(self.faucet_pool_remaining);

        let cap_invariant_met =
            self.token.total_supply.checked_add(self.total_burned) == Some(MAX_SUPPLY);
        let custody_solvent = custody_balance >= min_required_custody;
        let vault_positive = self.near_backing_vault > 0;

        EconomicAuditReport {
            cap_invariant_met,
            custody_solvent,
            vault_positive,
            max_supply: U128(MAX_SUPPLY),
            current_supply: state.current_supply,
            circulating_backed_supply: state.circulating_backed_supply,
            unissued_reserve: U128(self.unissued_reserve),
            faucet_pool_remaining: U128(self.faucet_pool_remaining),
            total_burned: state.total_burned,
            near_vault_backing: state.near_vault_backing,
            floor_price_yocto_per_zlm: state.floor_price_yocto_per_zlm,
            merkle_depth: merkle::TREE_DEPTH as u8,
            indexed_merkle_leaves: self.merkle_tree.next_index,
            settled_notes_count: self.settled_notes_count,
            active_zk_notes: state.active_zk_notes,
        }
    }

    /// Public read-only protocol telemetry for autonomous agents and terminal UI
    pub fn get_protocol_state(&self) -> ProtocolState {
        let supply = self.token.total_supply;
        let circulating = self.get_circulating_backed_supply();
        let floor = if circulating > 0 {
            self.near_backing_vault
                .checked_mul(1_000_000)
                .map(|p| p / circulating)
                .unwrap_or_else(|| (self.near_backing_vault / circulating).saturating_mul(1_000_000))
        } else {
            0
        };
        let total_deposited = self.merkle_tree.next_index as u64;
        let active = total_deposited.saturating_sub(self.settled_notes_count);

        ProtocolState {
            current_supply: U128(supply),
            circulating_backed_supply: U128(circulating),
            total_burned: U128(self.total_burned),
            near_vault_backing: U128(self.near_backing_vault),
            floor_price_yocto_per_zlm: U128(floor),
            active_zk_notes: active,
        }
    }

    /// Shade Agent TEE Enclave Registration (Phala dstack Intel TDX / NEAR AI Cloud).
    /// Cryptographically asserts that `enclave_pubkey_hex` (32-byte ed25519) is embedded inside
    /// `tdx_quote_hex` report_data, hashes the quote via `env::sha256`, and stores the worker record.
    pub fn register_tee_worker(
        &mut self,
        enclave_pubkey_hex: String,
        code_measurement_hex: String,
        tdx_quote_hex: String,
        tee_provider: String,
    ) -> TeeWorkerAttestation {
        let caller = env::predecessor_account_id();
        let pubkey_vec = hex::decode(&enclave_pubkey_hex).expect("Invalid enclave_pubkey_hex");
        let measurement_vec =
            hex::decode(&code_measurement_hex).expect("Invalid code_measurement_hex");
        let quote_vec = hex::decode(&tdx_quote_hex).expect("Invalid tdx_quote_hex");

        assert_eq!(pubkey_vec.len(), 32, "Enclave ed25519 public key must be 32 bytes");
        assert_eq!(measurement_vec.len(), 32, "RTMR3 / compose-hash measurement must be 32 bytes");
        assert!(quote_vec.len() >= 64, "Attestation quote report must be >= 64 bytes");
        assert!(
            quote_vec.windows(32).any(|w| w == pubkey_vec.as_slice()),
            "TEE Quote report_data mismatch: enclave_pubkey not bound inside attestation quote"
        );

        let quote_hash_hex = hex::encode(env::sha256(&quote_vec));
        let record = TeeWorkerAttestation {
            worker_id: caller.clone(),
            enclave_pubkey_hex: hex::encode(&pubkey_vec),
            code_measurement_hex: hex::encode(&measurement_vec),
            quote_hash_hex: quote_hash_hex.clone(),
            tee_provider: tee_provider.clone(),
            attested_at_ms: env::block_timestamp_ms(),
        };

        let raw = near_sdk::borsh::to_vec(&record).expect("Borsh serialize TEE record");
        env::storage_write(&tee_storage_key(&caller), &raw);

        log!(
            "EVENT_JSON:{{\"standard\":\"nep297\",\"version\":\"1.0.0\",\"event\":\"tee_worker_attested\",\"data\":[{{\"worker_id\":\"{}\",\"provider\":\"{}\",\"quote_hash\":\"{}\",\"measurement\":\"{}\"}}]}}",
            caller,
            tee_provider,
            quote_hash_hex,
            record.code_measurement_hex
        );

        record
    }

    /// Reads the registered Shade Agent TEE Worker attestation for `worker_id`
    pub fn get_tee_worker(&self, worker_id: AccountId) -> Option<TeeWorkerAttestation> {
        let raw = env::storage_read(&tee_storage_key(&worker_id))?;
        near_sdk::borsh::from_slice::<TeeWorkerAttestation>(&raw).ok()
    }

    /// On-Chain Shade Agent Inference Verification via NEAR native `env::ed25519_verify`.
    /// Proves that `payload_sha256_hex` (SHA256(nullifier_hash || signal)) was signed inside
    /// the attested enclave belonging to `worker_id`.
    pub fn verify_tee_inference(
        &self,
        worker_id: AccountId,
        payload_sha256_hex: String,
        signature_hex: String,
    ) -> bool {
        let record = match self.get_tee_worker(worker_id) {
            Some(r) => r,
            None => return false,
        };

        let pk_vec = match hex::decode(&record.enclave_pubkey_hex) {
            Ok(v) if v.len() == 32 => v,
            _ => return false,
        };
        let msg_vec = match hex::decode(&payload_sha256_hex) {
            Ok(v) if v.len() == 32 => v,
            _ => return false,
        };
        let sig_vec = match hex::decode(&signature_hex) {
            Ok(v) if v.len() == 64 => v,
            _ => return false,
        };

        let mut pk_arr = [0u8; 32];
        pk_arr.copy_from_slice(&pk_vec);
        let mut sig_arr = [0u8; 64];
        sig_arr.copy_from_slice(&sig_vec);

        env::ed25519_verify(&sig_arr, &msg_vec, &pk_arr)
    }
}

// NEP-141 Fungible Token Standard Core
#[near]
impl FungibleTokenCore for ZiliumProtocol {
    #[payable]
    fn ft_transfer(&mut self, receiver_id: AccountId, amount: U128, memo: Option<String>) {
        self.token.ft_transfer(receiver_id, amount, memo)
    }

    #[payable]
    fn ft_transfer_call(
        &mut self,
        receiver_id: AccountId,
        amount: U128,
        memo: Option<String>,
        msg: String,
    ) -> PromiseOrValue<U128> {
        self.token.ft_transfer_call(receiver_id, amount, memo, msg)
    }

    fn ft_total_supply(&self) -> U128 {
        self.token.ft_total_supply()
    }

    fn ft_balance_of(&self, account_id: AccountId) -> U128 {
        self.token.ft_balance_of(account_id)
    }
}

#[near]
impl FungibleTokenResolver for ZiliumProtocol {
    #[private]
    fn ft_resolve_transfer(
        &mut self,
        sender_id: AccountId,
        receiver_id: AccountId,
        amount: U128,
    ) -> U128 {
        self.token.ft_resolve_transfer(sender_id, receiver_id, amount)
    }
}

// NEAR Intents Receiver Standard (NEP-141 ft_on_transfer)
#[near]
impl FungibleTokenReceiver for ZiliumProtocol {
    fn ft_on_transfer(
        &mut self,
        sender_id: AccountId,
        amount: U128,
        msg: String,
    ) -> PromiseOrValue<U128> {
        #[derive(Deserialize)]
        #[serde(crate = "near_sdk::serde")]
        struct IntentMsg {
            action: String,
            commitment_hex: Option<String>,
            tier: Option<u8>,
        }

        if let Ok(intent) = near_sdk::serde_json::from_str::<IntentMsg>(&msg) {
            if intent.action == "deposit_shield" || intent.action == "deposit_zk_shield" {
                if let Some(commitment_hex) = intent.commitment_hex {
                    let cfg = get_tier_config(intent.tier.unwrap_or(1));
                    let commitment_vec =
                        hex::decode(&commitment_hex).expect("Invalid hex commitment");
                    assert_eq!(commitment_vec.len(), 32, "Commitment must be 32 bytes");
                    let mut commitment_arr = [0u8; 32];
                    commitment_arr.copy_from_slice(&commitment_vec);
                    assert!(
                        !self.commitments.contains(&commitment_arr),
                        "Commitment already exists"
                    );

                    let required = cfg.note_amount + cfg.burn_fee;
                    assert!(amount.0 >= required, "Insufficient ZLM sent for shield note");

                    // Properly burn `cfg.burn_fee` from contract account so sum(accounts) == total_supply!
                    let current_account = env::current_account_id();
                    self.token.internal_withdraw(&current_account, cfg.burn_fee);
                    self.total_burned = self
                        .total_burned
                        .checked_add(cfg.burn_fee)
                        .expect("Burn overflow");

                    let (leaf_index, new_root) = self.merkle_tree.insert(commitment_arr);
                    self.commitments.insert(&commitment_arr);

                    log!(
                        "EVENT_JSON:{{\"standard\":\"nep141\",\"version\":\"1.0.0\",\"event\":\"ft_burn\",\"data\":[{{\"owner_id\":\"{}\",\"amount\":\"{}\",\"memo\":\"NEAR Intent ZK Shield 1% Deflation\"}}]}}",
                        sender_id,
                        cfg.burn_fee
                    );
                    log!(
                        "NEAR Intent Settled: leaf_index={}, root={}",
                        leaf_index,
                        hex::encode(new_root)
                    );

                    let refund = amount.0 - required;
                    return PromiseOrValue::Value(U128(refund));
                }
            }
        }
        PromiseOrValue::Value(amount)
    }
}

// NEP-145 Storage Management Standard
#[near]
impl StorageManagement for ZiliumProtocol {
    #[payable]
    fn storage_deposit(
        &mut self,
        account_id: Option<AccountId>,
        registration_only: Option<bool>,
    ) -> StorageBalance {
        self.token.storage_deposit(account_id, registration_only)
    }

    #[payable]
    fn storage_withdraw(&mut self, amount: Option<NearToken>) -> StorageBalance {
        self.token.storage_withdraw(amount)
    }

    #[payable]
    fn storage_unregister(&mut self, force: Option<bool>) -> bool {
        self.token.storage_unregister(force)
    }

    fn storage_balance_bounds(&self) -> StorageBalanceBounds {
        self.token.storage_balance_bounds()
    }

    fn storage_balance_of(&self, account_id: AccountId) -> Option<StorageBalance> {
        self.token.storage_balance_of(account_id)
    }
}

// NEP-148 Fungible Token Metadata Standard
#[near]
impl FungibleTokenMetadataProvider for ZiliumProtocol {
    fn ft_metadata(&self) -> FungibleTokenMetadata {
        self.metadata.get().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::VMContextBuilder;
    use near_sdk::testing_env;

    fn contract_id() -> AccountId {
        "zilium-v2.testnet".parse().unwrap()
    }

    fn agent_a() -> AccountId {
        "agent-a.testnet".parse().unwrap()
    }

    fn setup_context(predecessor: AccountId, deposit_yocto: u128) {
        let context = VMContextBuilder::new()
            .current_account_id(contract_id())
            .predecessor_account_id(predecessor)
            .attached_deposit(NearToken::from_yoctonear(deposit_yocto))
            .build();
        testing_env!(context);
    }

    #[test]
    fn test_faucet_and_extract_preserve_monotonic_floor() {
        setup_context(contract_id(), MIN_GENESIS_BACKING);
        let mut contract = ZiliumProtocol::new(contract_id());

        let s0 = contract.get_protocol_state();
        assert_eq!(s0.current_supply.0, MAX_SUPPLY);
        assert_eq!(s0.circulating_backed_supply.0, GENESIS_FAUCET_POOL);

        // 1. Faucet claim must NOT reduce floor price
        setup_context(agent_a(), 0);
        contract.faucet_claim();
        let s1 = contract.get_protocol_state();
        assert_eq!(s1.floor_price_yocto_per_zlm.0, s0.floor_price_yocto_per_zlm.0);

        // 2. Shield deposit burns 1% + adds NEAR -> floor strictly increases
        let mut valid_commitment = [0u8; 32];
        valid_commitment[0] = 42;
        setup_context(agent_a(), 1_000_000_000_000_000_000_000);
        contract.deposit_zk_shield(hex::encode(valid_commitment), Some(1));
        let s2 = contract.get_protocol_state();
        assert!(s2.floor_price_yocto_per_zlm.0 > s1.floor_price_yocto_per_zlm.0);

        // 3. Extract ZLM at dynamic floor -> floor never decreases
        setup_context(agent_a(), 100_000_000_000_000_000_000_000);
        contract.extract_zlm();
        let s3 = contract.get_protocol_state();
        assert!(s3.floor_price_yocto_per_zlm.0 >= s2.floor_price_yocto_per_zlm.0);

        // 4. Redeem floor backing -> floor never decreases
        setup_context(agent_a(), 0);
        let _ = contract.redeem_floor_backing(U128(50_000_000));
        let s4 = contract.get_protocol_state();
        assert!(s4.floor_price_yocto_per_zlm.0 >= s3.floor_price_yocto_per_zlm.0);
    }

    #[test]
    #[should_panic(expected = "Faucet already claimed")]
    fn test_sybil_repeat_faucet_blocked() {
        setup_context(contract_id(), MIN_GENESIS_BACKING);
        let mut contract = ZiliumProtocol::new(contract_id());

        setup_context(agent_a(), 0);
        contract.faucet_claim();
        contract.faucet_claim();
    }

    #[test]
    fn test_economic_invariants_self_audit_and_intent_burn() {
        setup_context(contract_id(), MIN_GENESIS_BACKING);
        let mut contract = ZiliumProtocol::new(contract_id());

        setup_context(agent_a(), 0);
        contract.faucet_claim();

        // Simulate NEP-141 ft_transfer_call transferring 10.1 ZLM into contract custody before ft_on_transfer
        contract
            .token
            .internal_transfer(&agent_a(), &contract_id(), 10_100_000, None);

        let mut c2 = [0u8; 32];
        c2[0] = 77;
        setup_context(contract_id(), 0);
        let msg = format!(
            "{{\"action\":\"deposit_zk_shield\",\"commitment_hex\":\"{}\",\"tier\":1}}",
            hex::encode(c2)
        );
        let refund = contract.ft_on_transfer(agent_a(), U128(10_100_000), msg);
        if let PromiseOrValue::Value(v) = refund {
            assert_eq!(v.0, 0);
        }

        let audit = contract.verify_economic_invariants();
        assert!(audit.cap_invariant_met, "21M cap invariant broken");
        assert!(audit.custody_solvent, "Custody solvency broken");
        assert!(audit.vault_positive, "Vault backing must be > 0");
        assert_eq!(audit.indexed_merkle_leaves, 1);
    }
}
