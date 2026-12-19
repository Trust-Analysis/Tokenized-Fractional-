// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Buybacks.
//!
//! Issuer buybacks, automatic buyback configuration/processing and holder buyback requests.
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
    // ── Buyback ────────────────────────────────────────────────────────────

    /// Contract buys back `amount` shares from `seller` at the current
    /// `price_per_share`. The contract must hold sufficient payment-token
    /// balance. The seller's share balance is reduced and the shares are
    /// returned to the available pool. Seller auth is required.
    pub fn buyback_shares(env: Env, seller: Address, amount: u32) {
        _check_non_reentrant(&env);
        seller.require_auth();

        // Global pause check
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #310: Check granular pause for buybacks
        if _is_function_paused(&env, FN_BUYBACK) {
            _set_non_reentrant(&env, false);
            panic!("Buybacks are currently paused");
        }

        // Issue #767: locked-up shares cannot be redeemed while locked.
        _require_unlocked(&env, &seller);

        if amount == 0 {
            _set_non_reentrant(&env, false);
            panic!("Buyback amount must be positive");
        }

        let seller_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(seller.clone()))
            .unwrap_or(0);

        if amount > seller_balance {
            _set_non_reentrant(&env, false);
            panic!("Seller has insufficient shares");
        }

        // Issue #268: Use oracle-aware price helper for buyback pricing
        let price: i128 = _get_current_price(&env);

        let total_cost = checked_mul_i128(price, amount as i128);

        let token_id: Address = env
            .storage()
            .instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");

        // Transfer payment from contract to seller
        token::TokenClient::new(&env, &token_id)
            .transfer(&env.current_contract_address(), &seller, &total_cost);

        // Reduce seller balance
        _settle_distribution(&env, &seller);
        env.storage().persistent().set(
            &DataKey::Balance(seller.clone()),
            &checked_sub_u32(seller_balance, amount),
        );

        // Return shares to available pool
        let available: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");
        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &checked_add_u32(available, amount));

        _set_non_reentrant(&env, false);
        EventBuybackShares { caller: seller.clone(), seller, amount, total_cost }.publish(&env);
    }

    /// Admin sets the auto-buyback configuration.
    /// `budget` tokens must already be held (or will be deposited) by the
    /// contract. Calling this again replaces the previous configuration and
    /// resets the `LastBuyback` timestamp.
    pub fn auto_buyback_config(env: Env, interval: u64, max_amount: u32, budget: i128) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if interval == 0 {
            panic!("Interval must be positive");
        }
        if max_amount == 0 {
            panic!("Max amount must be positive");
        }
        if budget <= 0 {
            panic!("Budget must be positive");
        }

        let config = AutoBuybackConfig { interval, max_amount, budget };
        env.storage().instance().set(&DataKey::BuybackConfig, &config);
        env.storage().instance().set(&DataKey::BuybackBudget, &budget);
        // Reset last-buyback so the first call is not gated
        env.storage().instance().set(&DataKey::LastBuyback, &0u64);

        EventAutoBuybackConfig { interval, max_amount, budget }.publish(&env);
    }

    /// Trigger an auto-buyback for `seller`. Callable by anyone.
    /// Validates that:
    ///   - a config exists
    ///   - the interval since the last auto-buyback has elapsed
    ///   - `amount` does not exceed `config.max_amount`
    ///   - the remaining budget covers the cost
    pub fn process_auto_buyback(env: Env, seller: Address, amount: u32) {
        if amount == 0 {
            panic!("Buyback amount must be positive");
        }

        let config: AutoBuybackConfig = env
            .storage()
            .instance()
            .get(&DataKey::BuybackConfig)
            .expect("Auto-buyback not configured");

        let last: u64 = env
            .storage()
            .instance()
            .get(&DataKey::LastBuyback)
            .unwrap_or(0);

        let now = env.ledger().timestamp();
        if now < last.saturating_add(config.interval) {
            panic!("Auto-buyback interval has not elapsed");
        }

        if amount > config.max_amount {
            panic!("Amount exceeds auto-buyback max");
        }

        let price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");

        let total_cost = checked_mul_i128(price, amount as i128);

        let remaining_budget: i128 = env
            .storage()
            .instance()
            .get(&DataKey::BuybackBudget)
            .unwrap_or(0);

        if total_cost > remaining_budget {
            panic!("Insufficient auto-buyback budget");
        }

        // Update budget and timestamp before the external call (CEI pattern)
        env.storage()
            .instance()
            .set(&DataKey::BuybackBudget, &checked_sub_i128(remaining_budget, total_cost));
        env.storage().instance().set(&DataKey::LastBuyback, &now);

        // Delegate to the core buyback, which requires seller auth
        Self::buyback_shares(env, seller, amount);
    }

    /// Return the current auto-buyback configuration.
    pub fn get_buyback_config(env: Env) -> Option<AutoBuybackConfig> {
        env.storage().instance().get(&DataKey::BuybackConfig)
    }

    // ── Issue #268: User-initiated buyback requests ────────────────────

    /// Submit a buyback request for the admin to process. Caller must be a
    /// share holder. This records the request on-chain with a unique ID.
    pub fn request_buyback(env: Env, seller: Address, amount: u32, requested_price: i128) -> u64 {
        seller.require_auth();

        if amount == 0 {
            panic!("Buyback amount must be positive");
        }

        let seller_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(seller.clone()))
            .unwrap_or(0);
        if amount > seller_balance {
            panic!("Insufficient shares for buyback request");
        }

        let counter: u64 = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::BuybackRequestCounter)
            .unwrap_or(0)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::BuybackRequestCounter, &counter);

        let request = BuybackRequest {
            request_id: counter,
            seller: seller.clone(),
            amount,
            requested_price,
            timestamp: env.ledger().timestamp(),
        };
        env.storage()
            .persistent()
            .set(&DataKey::BuybackRequest(counter), &request);

        EventBuybackRequested { request_id: counter, seller, amount }.publish(&env);

        counter
    }

    /// Retrieve a previously submitted buyback request by ID.
    pub fn get_buyback_request(env: Env, request_id: u64) -> Option<BuybackRequest> {
        env.storage()
            .persistent()
            .get(&DataKey::BuybackRequest(request_id))
    }
}
