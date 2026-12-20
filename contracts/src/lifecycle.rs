// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Lifecycle & configuration.
//!
//! Initialisation, NFT certificate wiring, metadata URI and holder registry.
//!
//! Part of the `RwaMarketplace` contract: these entry points are exported
//! by `#[contractimpl]` exactly as before the split (issue #1255).

#[allow(unused_imports)]
use soroban_sdk::{contractevent, contractimpl, token, Address, Bytes, BytesN, Env, String, Vec};

#[allow(unused_imports)]
use crate::internal::*;
use crate::*;

#[contractimpl]
impl RwaMarketplace {
    /// Initialize the marketplace configuration.
    ///
    /// `lockup_period` (Issue #767) is optional: when `Some(seconds)` every
    /// purchase records an unlock timestamp of `now + seconds` on the buyer's
    /// balance, and that balance cannot be transferred or redeemed until the
    /// timestamp passes. `None` disables lock-ups. `timelock_delay` is the
    /// admin-operation delay in seconds and must be between 86_400 and 2_592_000.
    pub fn init(
        env: Env,
        admin: Address,
        payment_token: Address,
        price: i128,
        total_shares: u32,
        lockup_period: Option<u64>,
        timelock_delay: u64,
    ) {
        admin.require_auth();

        if env.storage().instance().has(&DataKey::Admin) {
            panic!("Marketplace is already initialized");
        }

        if price <= 0 {
            panic!("Price must be greater than zero");
        }

        if total_shares == 0 {
            panic!("Total shares must be greater than zero");
        }

        // Issue #767: an explicitly supplied lock-up period must be positive;
        // `None` disables lock-ups entirely.
        if let Some(period) = lockup_period {
            if period == 0 {
                panic!("Lockup period must be positive");
            }
        }

        validate_timelock_delay(&env, timelock_delay);

        // Issue #636: Validate payment_token is a deployed token contract
        let token_client = token::TokenClient::new(&env, &payment_token);
        token_client.symbol();

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::PaymentToken, &payment_token);
        env.storage().instance().set(&DataKey::PricePerShare, &price);
        env.storage().instance().set(&DataKey::TotalShares, &total_shares);
        env.storage().instance().set(&DataKey::AvailableShares, &total_shares);
        env.storage().instance().set(&DataKey::Paused, &false);
        // Issue #766: a freshly initialized marketplace is open for business.
        env.storage().instance().set(&DataKey::IsClosed, &false);

        // Issue #767: persist the optional lock-up period.
        env.storage().instance().set(&DataKey::LockupPeriod, &lockup_period.unwrap_or(0u64));
        env.storage().instance().set(&DataKey::TimelockDelay, &timelock_delay);

        // Issue #768: roles default to the admin address so an existing
        // single-key deployment keeps working unchanged. Duty separation is
        // opt-in via `set_pauser` / `set_treasury` / `set_metadata_manager`.
        env.storage().instance().set(&DataKey::PauserRole, &admin);
        env.storage().instance().set(&DataKey::TreasuryRole, &admin);
        env.storage().instance().set(&DataKey::MetadataManagerRole, &admin);

        // Initialize implementation version for upgradeable proxy pattern (Issue #309)
        env.storage().instance().set(&DataKey::ImplementationVersion, &1u32);

        // Initialize empty holders registry
        let holders: Vec<Address> = Vec::new(&env);
        env.storage().instance().set(&DataKey::Holders, &holders);

        // Seed the accepted payment tokens list with the initial token
        let mut accepted: Vec<Address> = Vec::new(&env);
        accepted.push_back(payment_token.clone());
        env.storage().instance().set(&DataKey::AcceptedTokens, &accepted);

        // Store SIP-4 metadata
        let metadata = ContractMetadata {
            name: String::from_str(&env, "RWA Marketplace"),
            version: String::from_str(&env, CONTRACT_VERSION_STRING),
            contract_version: CONTRACT_SEMVER,
            description: String::from_str(&env, "Tokenized Fractional RWA Marketplace"),
        };
        env.storage().instance().set(&DataKey::ContractMetadata, &metadata);

        EventInit { admin, payment_token, price, total_shares }.publish(&env);
    }

    /// Set (or update) the share-certificate NFT contract address. Admin only.
    /// Once set, every `buy_shares` call mints one NFT per share to the buyer.
    pub fn set_nft_contract(env: Env, nft_contract: Address) {
        // Issue #768: gated by the MetadataManager role (defaults to admin).
        _require_role(&env, DataKey::MetadataManagerRole);
        env.storage().instance().set(&DataKey::NftContract, &nft_contract);
        EventNftContractSet { nft_contract }.publish(&env);
    }

    /// Return the configured NFT contract address, or None if not set.
    pub fn get_nft_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::NftContract)
    }

    /// Register a holder if not already present.
    pub(crate) fn register_holder(env: &Env, owner: Address) {
        let mut holders: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Holders)
            .unwrap_or_else(|| Vec::new(env));
        for holder in holders.iter() {
            if holder == owner {
                return;
            }
        }
        holders.push_back(owner);
        env.storage().instance().set(&DataKey::Holders, &holders);
    }

    /// Store a URI pointing to off-chain asset metadata. Admin only.
    pub fn set_metadata_uri(env: Env, uri: Bytes) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::MetadataUri, &uri);
        EventMetadataUriSet { uri }.publish(&env);
    }

    /// Retrieve the on-chain metadata URI. Returns empty bytes if not set.
    pub fn get_metadata_uri(env: Env) -> Bytes {
        env.storage().instance().get(&DataKey::MetadataUri)
            .unwrap_or_else(|| Bytes::new(&env))
    }
}
