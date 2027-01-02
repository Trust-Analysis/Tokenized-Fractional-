// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Sales: primary issuance, pricing, purchase limits and the order book.
//!
//! Share purchases, payment tokens, price/supply management, purchase limits, the secondary sell-order book and batch purchases.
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
    pub fn buy_shares(env: Env, buyer: Address, shares: u32, payment_token: Address, max_price_per_share: Option<i128>) {
        buyer.require_auth();

        // Re-entrancy guard: prevent recursive calls during external token operations
        _check_non_reentrant(&env);

        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            // Clear reentrancy guard on early return
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #310: Check granular pause for purchases
        if _is_function_paused(&env, FN_BUY_SHARES) {
            _set_non_reentrant(&env, false);
            panic!("Purchases are currently paused");
        }

        // Issue #766: a wound-down marketplace rejects all purchases, even if
        // it is later unpaused.
        if env.storage().instance().get(&DataKey::IsClosed).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is closed");
        }

        // Issue #311: Check circuit breaker
        _require_circuit_breaker_clear(&env);

        // Issue #270: Enhanced whitelist validation (expiry-aware).
        // Issue #700: the gate is opt-in for non-regulated deployments, but
        // defaults to enforced (see `_is_allowlist_enabled`).
        if _is_allowlist_enabled(&env) {
            _validate_whitelist(&env, &buyer);
        }

        // Issue #274: Purchase limit validation
        Self::require_accepted_token(&env, &payment_token);

        // Issue #268: Oracle-aware price (reusable helper)
        let price: i128 = _get_current_price(&env);

        // Issue #635: Slippage protection — reject if price exceeds caller's max
        if let Some(max_price) = max_price_per_share {
            if price > max_price {
                _set_non_reentrant(&env, false);
                panic!("Price exceeds maximum acceptable price per share");
            }
        }

        let total_cost = checked_mul_i128(price, shares as i128);

        // Validate purchase limits (will panic if limits are exceeded)
        let purchase_history = _validate_purchase_limits(&env, &buyer, shares, total_cost);

        let available: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        if shares > available {
            _set_non_reentrant(&env, false);
            panic!("Not enough shares available for purchase");
        }

        if shares == 0 {
            _set_non_reentrant(&env, false);
            panic!("Must purchase at least 1 share");
        }

        // Enforce per-address cap (current holdings + this purchase) before
        // transferring any tokens. A cap of 0 means "no limit".
        // Note: This is the legacy limit check - the new comprehensive limits
        // are checked in _validate_purchase_limits above
        let prev_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(buyer.clone()))
            .unwrap_or(0);
        let prospective_balance = checked_add_u32(prev_balance, shares);
        let max_per_user: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxSharesPerUser)
            .unwrap_or(0);
        if max_per_user > 0 && prospective_balance > max_per_user {
            _set_non_reentrant(&env, false);
            panic!("Purchase exceeds max shares per user");
        }

        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");

        // Checks-Effects-Interactions (closes #633): update contract state
        // *before* the external token transfer below. The reentrancy guard
        // at the top of this function already blocks a recursive re-entry
        // into buy_shares itself, but CEI ordering is the standard mitigation
        // for the broader class of bug this guards against - if the
        // configured payment_token can invoke a callback (or a future token
        // integration does), on-chain state must already reflect the pending
        // purchase before control could pass back, not after.
        let new_available = checked_sub_u32(available, shares);
        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &new_available);

        // Issue #765: settle the buyer's accrued distribution on the old
        // balance before it grows with this purchase.
        _settle_distribution(&env, &buyer);

        let new_balance = prospective_balance;
        env.storage()
            .persistent()
            .set(&DataKey::Balance(buyer.clone()), &new_balance);

        // Interaction: external token transfer happens last, after every
        // state effect above has already been committed.
        let client = token::TokenClient::new(&env, &payment_token);
        client.transfer(&buyer, &admin, &total_cost);

        // Register as new holder only on first purchase or if not registered yet
        Self::register_holder(&env, buyer.clone());

        // Issue #767: apply (or extend) the buyer's lock-up window.
        _apply_lockup(&env, &buyer);

        // Mint share-certificate NFTs per share purchased (if NFT contract is configured).
        // Use optimized batch minting for gas efficiency
        // Note (Issue #942): the NFT batch-mint entry points enforce
        // MAX_BATCH_MINT_SIZE, so a single large `shares` purchase cannot
        // indirectly exceed the per-call mint ceiling.
        if let Some(nft_addr) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::NftContract)
        {
            let nft = NftContractClient::new(&env, &nft_addr);
            // Use batch minting for gas optimization
            nft.batch_mint_to_single(&buyer, shares);
        }

        // Issue #274: Update purchase history after successful purchase
        _update_purchase_history(&env, &buyer, purchase_history);

        // Clear reentrancy guard before publishing event
        _set_non_reentrant(&env, false);

        EventBuyShares { caller: buyer.clone(), buyer, shares, total_cost, price }.publish(&env);
    }

    /// Add a token to the accepted payment tokens list. Admin only.
    pub fn add_payment_token(env: Env, token: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let mut accepted: Vec<Address> = env.storage().instance()
            .get(&DataKey::AcceptedTokens)
            .unwrap_or_else(|| Vec::new(&env));

        for t in accepted.iter() {
            if t == token {
                panic!("Token already accepted");
            }
        }
        accepted.push_back(token.clone());
        env.storage().instance().set(&DataKey::AcceptedTokens, &accepted);

        EventAddPaymentToken { token }.publish(&env);
    }

    /// Remove a token from the accepted payment tokens list. Admin only.
    /// The default `PaymentToken` (set at init) cannot be removed.
    pub fn remove_payment_token(env: Env, token: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let default_token: Address = env.storage().instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");
        if token == default_token {
            panic!("Cannot remove the default payment token");
        }

        let accepted: Vec<Address> = env.storage().instance()
            .get(&DataKey::AcceptedTokens)
            .unwrap_or_else(|| Vec::new(&env));

        let mut updated: Vec<Address> = Vec::new(&env);
        let mut found = false;
        for t in accepted.iter() {
            if t == token {
                found = true;
            } else {
                updated.push_back(t);
            }
        }
        if !found {
            panic!("Token not in accepted list");
        }
        env.storage().instance().set(&DataKey::AcceptedTokens, &updated);

        EventRemovePaymentToken { token }.publish(&env);
    }

    /// Return the list of accepted payment tokens.
    pub fn get_accepted_tokens(env: Env) -> Vec<Address> {
        env.storage().instance()
            .get(&DataKey::AcceptedTokens)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Panic if `token` is not in the accepted payment tokens list.
    pub(crate) fn require_accepted_token(env: &Env, token: &Address) {
        let accepted: Vec<Address> = env.storage().instance()
            .get(&DataKey::AcceptedTokens)
            .unwrap_or_else(|| Vec::new(env));
        for t in accepted.iter() {
            if &t == token {
                return;
            }
        }
        panic!("Payment token not accepted");
    }

    /// Issue #679: migrate the marketplace to a new default payment token.
    ///
    /// Admin only, and only callable while the marketplace is paused so that
    /// no purchase can be in flight while the token changes. The migration
    /// is rejected unless every obligation denominated in the outgoing token
    /// has been fully settled: the contract must custody no balance of the
    /// old token and no holder may still have unclaimed distribution or
    /// dividend funds in it (see `_assert_no_outstanding_unclaimed`).
    ///
    /// The outgoing token is swapped for the new one inside the accepted
    /// payment token list, so the multi-asset list kept by
    /// `add_payment_token` / `remove_payment_token` stays consistent with
    /// the default token used for pricing, escrow and payouts.
    pub fn update_payment_token(env: Env, new_payment_token: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let paused: bool = env.storage().instance().get(&DataKey::Paused).unwrap_or(false);
        if !paused {
            panic!("Marketplace must be paused before updating the payment token");
        }

        if env.storage().instance().get(&DataKey::Delisted).unwrap_or(false) {
            panic!("Cannot update the payment token of a delisted asset");
        }

        let old_payment_token: Address = env.storage().instance().get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");

        if old_payment_token == new_payment_token {
            panic!("New payment token is already the payment token");
        }

        // Issue #636 style validation: the new token must be a deployed token contract.
        let new_token_client = token::TokenClient::new(&env, &new_payment_token);
        new_token_client.symbol();

        // Safety check: nothing unclaimed may be left behind in the old token.
        _assert_no_outstanding_unclaimed(&env, &old_payment_token);

        env.storage().instance().set(&DataKey::PaymentToken, &new_payment_token);

        // Swap the outgoing token for the new one in the accepted list while
        // preserving any additional accepted tokens.
        let accepted: Vec<Address> = env.storage().instance()
            .get(&DataKey::AcceptedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        let mut updated: Vec<Address> = Vec::new(&env);
        let mut replaced = false;
        for t in accepted.iter() {
            if t == old_payment_token {
                if !replaced {
                    updated.push_back(new_payment_token.clone());
                    replaced = true;
                }
            } else {
                updated.push_back(t);
            }
        }
        if !replaced {
            updated.push_back(new_payment_token.clone());
        }
        env.storage().instance().set(&DataKey::AcceptedTokens, &updated);

        EventUpdatePaymentToken {
            admin,
            old_payment_token,
            new_payment_token,
        }.publish(&env);
    }

    /// Issue #679: return the default payment token used for pricing,
    /// escrow and payouts.
    pub fn get_payment_token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token")
    }

    /// Update the per-share price. Only the admin may call this.
    pub fn set_price(env: Env, new_price: i128) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if new_price <= 0 {
            panic!("Price must be positive");
        }

        let old_price: i128 = env.storage().instance().get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");
        env.storage()
            .instance()
            .set(&DataKey::PricePerShare, &new_price);

        EventSetPrice {
            old_price,
            new_price,
        }
        .publish(&env);
    }

    /// Issue additional shares or adjust the total supply cap.
    /// Only the admin may call this. `new_total` must be at least the number
    /// of shares already sold and at least the current available pool.
    pub fn set_total_shares(env: Env, new_total: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let total_shares: u32 = env.storage().instance().get(&DataKey::TotalShares)
            .expect("Contract not initialized: total shares");
        let available_shares: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        let issued_shares = checked_sub_u32(total_shares, available_shares);

        if new_total < available_shares {
            panic!("New total must be at least available shares");
        }

        if new_total < issued_shares {
            panic!("New total cannot be less than issued shares");
        }

        let new_available = checked_sub_u32(new_total, issued_shares);

        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &new_total);
        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &new_available);

        EventSetTotalShares {
            old_total: total_shares,
            new_total,
        }
        .publish(&env);
    }

    /// Issue #702 - correct a price that was mis-keyed in `init`.
    ///
    /// `init` writes `PricePerShare` exactly once, so a typo in the deploy
    /// arguments (a misplaced decimal, the wrong token's scale) used to be
    /// fixable only by redeploying the contract and migrating holders. This is
    /// the admin-only entry point for that correction.
    ///
    /// Safety properties, in order of application:
    /// - **Admin only.** The caller must be the address stored in `init`.
    /// - **Paused only.** The marketplace must already be paused, so no buy can
    ///   settle at the stale price while the correction is in flight. Callers
    ///   must `pause()` first and `unpause()` after.
    /// - **Strictly positive.** A zero or negative price is rejected, matching
    ///   the `init` invariant: at zero, any buyer could take the whole pool for
    ///   free.
    ///
    /// The correction applies to the static fallback price only. If an oracle is
    /// configured (see `set_oracle`), `buy_shares` reads the oracle first and
    /// this value is only consulted when the oracle call fails, so clear the
    /// oracle first if the oracle itself is what must be corrected.
    ///
    /// Emits `EventUpdatePrice` with the old and new price so indexers and
    /// auditors can reconstruct the correction without replaying transactions.
    pub fn update_price(env: Env, new_price: i128) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        // Missing flag is treated as "not paused", so the correction is refused
        // until the admin has explicitly paused the marketplace.
        let paused: bool = env.storage().instance().get(&DataKey::Paused).unwrap_or(false);
        if !paused {
            panic!("Marketplace must be paused before updating the price");
        }

        if new_price <= 0 {
            panic!("Price must be positive");
        }

        let old_price: i128 = env.storage().instance().get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");
        env.storage()
            .instance()
            .set(&DataKey::PricePerShare, &new_price);

        EventUpdatePrice {
            old_price,
            new_price,
        }
        .publish(&env);
    }

    /// Issue #702 - add supply for a follow-on offering of the same underlying asset.
    ///
    /// `init` fixes `TotalShares` once. When the issuer brings a second tranche
    /// of the same underlying asset to market, this raises both `TotalShares` and
    /// the `AvailableShares` pool by `additional`. Existing holders keep their
    /// exact share balances; their percentage of the enlarged supply necessarily
    /// shrinks, as with any new issuance.
    ///
    /// This is deliberately **additive only**: unlike `set_total_shares`, it can
    /// never shrink supply below the number of shares already issued, so the
    /// "new total >= issued shares" invariant holds by construction rather than by
    /// a runtime check. The new shares are only *offered* here - buyers still go
    /// through `buy_shares`, which enforces the whitelist, the purchase limits
    /// and payment, so no holder's balance changes unless they choose to buy.
    ///
    /// Safety properties, in order of application:
    /// - **Admin only.** The caller must be the address stored in `init`.
    /// - **Paused only.** The marketplace must already be paused so the new supply
    ///   cannot be bought mid-correction. Callers must `pause()` first.
    /// - **Non-zero increment.** `additional == 0` is a no-op and is rejected.
    /// - **Not delisted.** `delist_asset` is permanent, so a retired asset's
    ///   supply must not grow again.
    ///
    /// Emits `EventIncreaseTotalShares` with the old total, the increment and the
    /// resulting total.
    pub fn increase_total_shares(env: Env, additional: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        // Missing flag is treated as "not paused", so the correction is refused
        // until the admin has explicitly paused the marketplace.
        let paused: bool = env.storage().instance().get(&DataKey::Paused).unwrap_or(false);
        if !paused {
            panic!("Marketplace must be paused before increasing total shares");
        }

        if additional == 0 {
            panic!("Additional shares must be greater than zero");
        }

        if env.storage().instance().get(&DataKey::Delisted).unwrap_or(false) {
            panic!("Cannot increase total shares: asset is delisted");
        }

        let total_shares: u32 = env.storage().instance().get(&DataKey::TotalShares)
            .expect("Contract not initialized: total shares");
        let available_shares: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        // Overflow-checked: a total above u32::MAX is rejected rather than
        // silently wrapping into a smaller supply.
        let new_total = checked_add_u32(total_shares, additional);
        let new_available = checked_add_u32(available_shares, additional);

        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &new_total);
        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &new_available);

        EventIncreaseTotalShares {
            old_total: total_shares,
            additional,
            new_total,
        }
        .publish(&env);
    }

    /// Set the maximum number of shares any single address may hold.
    /// Only the admin may call this. A value of 0 disables the cap (unlimited).
    /// The new cap is not applied retroactively to existing holders; it only
    /// constrains future `buy_shares` purchases.
    pub fn set_max_shares_per_user(env: Env, amount: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let old_max: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxSharesPerUser)
            .unwrap_or(0);

        env.storage()
            .instance()
            .set(&DataKey::MaxSharesPerUser, &amount);

        EventSetMaxSharesPerUser {
            old_max,
            new_max: amount,
        }
        .publish(&env);
    }

    /// Return the current per-address share cap. 0 means no limit.
    pub fn get_max_shares_per_user(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxSharesPerUser)
            .unwrap_or(0)
    }

    // ── Issue #274: Purchase Limit Configuration ─────────────────────────────

    /// Set comprehensive purchase limits. Admin only.
    /// All limits of 0 mean no limit for that category.
    pub fn set_purchase_limits(
        env: Env,
        max_shares: u32,
        max_value: i128,
        daily_shares: u32,
        daily_value: i128,
        weekly_shares: u32,
        weekly_value: i128,
        monthly_shares: u32,
        monthly_value: i128,
        enabled: bool,
    ) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let config = PurchaseLimitConfig {
            max_shares_per_user: max_shares,
            max_value_per_user: max_value,
            daily_shares_limit: daily_shares,
            daily_value_limit: daily_value,
            weekly_shares_limit: weekly_shares,
            weekly_value_limit: weekly_value,
            monthly_shares_limit: monthly_shares,
            monthly_value_limit: monthly_value,
            enabled,
        };

        env.storage().instance().set(&DataKey::PurchaseLimitConfig, &config);

        EventPurchaseLimitConfigSet {
            enabled,
            max_shares,
            max_value,
        }
        .publish(&env);
    }

    /// Get the current purchase limit configuration.
    pub fn get_purchase_limits(env: Env) -> PurchaseLimitConfig {
        env.storage()
            .instance()
            .get(&DataKey::PurchaseLimitConfig)
            .unwrap_or_else(|| PurchaseLimitConfig {
                max_shares_per_user: 0,
                max_value_per_user: 0,
                daily_shares_limit: 0,
                daily_value_limit: 0,
                weekly_shares_limit: 0,
                weekly_value_limit: 0,
                monthly_shares_limit: 0,
                monthly_value_limit: 0,
                enabled: false,
            })
    }

    /// Enable or disable purchase limit enforcement. Admin only.
    pub fn set_purchase_limits_enabled(env: Env, enabled: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let mut config = Self::get_purchase_limits(env.clone());
        config.enabled = enabled;
        env.storage().instance().set(&DataKey::PurchaseLimitConfig, &config);

        EventPurchaseLimitConfigSet {
            enabled,
            max_shares: config.max_shares_per_user,
            max_value: config.max_value_per_user,
        }
        .publish(&env);
    }

    /// Set tier-specific limits for a whitelist tier. Admin only.
    /// Tier 0 = standard, 1 = premium, 2 = institutional.
    /// Values of 0 mean use global limits.
    pub fn set_tier_limits(
        env: Env,
        tier: u32,
        max_shares: u32,
        max_value: i128,
        daily_shares_multiplier: u32,
        daily_value_multiplier: u32,
    ) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if tier > 2 {
            panic!("Invalid tier. Must be 0, 1, or 2");
        }

        let tier_limits = TierLimits {
            max_shares,
            max_value,
            daily_shares_multiplier,
            daily_value_multiplier,
        };

        env.storage()
            .instance()
            .set(&DataKey::TierLimits(tier), &tier_limits);

        EventTierLimitsSet {
            tier,
            max_shares,
            max_value,
        }
        .publish(&env);
    }

    /// Get tier-specific limits for a given tier.
    pub fn get_tier_limits(env: Env, tier: u32) -> TierLimits {
        env.storage()
            .instance()
            .get(&DataKey::TierLimits(tier))
            .unwrap_or_else(|| TierLimits {
                max_shares: 0,
                max_value: 0,
                daily_shares_multiplier: 10000,
                daily_value_multiplier: 10000,
            })
    }

    /// Set limit exemption status for an address. Admin only.
    /// Exempt addresses bypass all purchase limits.
    pub fn set_limit_exempt(env: Env, address: Address, exempt: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if exempt {
            env.storage()
                .persistent()
                .set(&DataKey::LimitExempt(address.clone()), &true);
        } else {
            env.storage()
                .persistent()
                .remove(&DataKey::LimitExempt(address.clone()));
        }

        EventLimitExemptSet { address, exempt }.publish(&env);
    }

    /// Check if an address is exempt from purchase limits.
    pub fn is_limit_exempt(env: Env, address: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::LimitExempt(address))
            .unwrap_or(false)
    }

    /// Get user's purchase history for limit tracking.
    pub fn get_user_purchase_history(env: Env, address: Address) -> UserPurchaseHistory {
        env.storage()
            .persistent()
            .get(&DataKey::UserPurchaseHistory(address))
            .unwrap_or_else(|| UserPurchaseHistory {
                last_purchase_time: 0,
                daily_shares: 0,
                daily_value: 0,
                day_start: 0,
                weekly_shares: 0,
                weekly_value: 0,
                week_start: 0,
                monthly_shares: 0,
                monthly_value: 0,
                month_start: 0,
            })
    }

    /// Reset user's purchase history for a specific period. Admin only.
    /// Period: 1 = daily, 2 = weekly, 3 = monthly.
    pub fn reset_user_purchase_limits(env: Env, address: Address, period: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if period > 3 {
            panic!("Invalid period. Must be 1 (daily), 2 (weekly), or 3 (monthly)");
        }

        let mut history = Self::get_user_purchase_history(env.clone(), address.clone());

        match period {
            1 => {
                history.daily_shares = 0;
                history.daily_value = 0;
                history.day_start = 0;
            }
            2 => {
                history.weekly_shares = 0;
                history.weekly_value = 0;
                history.week_start = 0;
            }
            3 => {
                history.monthly_shares = 0;
                history.monthly_value = 0;
                history.month_start = 0;
            }
            _ => panic!("Invalid period"),
        }

        env.storage()
            .persistent()
            .set(&DataKey::UserPurchaseHistory(address.clone()), &history);

        EventUserPurchaseReset { address, period }.publish(&env);
    }

    /// Get limit violation count for a user.
    pub fn get_limit_violations(env: Env, address: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::LimitViolations(address))
            .unwrap_or(0)
    }

    /// List `amount` of the caller's liquid shares for sale at `price_per_share`.
    /// Shares are escrowed in the contract until filled or cancelled.
    pub fn place_sell_order(env: Env, seller: Address, amount: u32, price_per_share: i128) -> u64 {
        seller.require_auth();

        // Global pause check
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            panic!("Marketplace is paused");
        }

        // Issue #310: Check granular pause for sell orders
        if _is_function_paused(&env, FN_SELL_ORDER) {
            panic!("Sell orders are currently paused");
        }

        // Issue #311: Check circuit breaker
        _require_circuit_breaker_clear(&env);

        // Issue #767: a locked-up holder cannot escrow shares into the order
        // book (that would be a lock-up bypass via a private sale).
        _require_unlocked(&env, &seller);

        if amount == 0 {
            panic!("Order amount must be positive");
        }
        if price_per_share <= 0 {
            panic!("Order price must be positive");
        }

        let balance: u32 = env.storage().persistent()
            .get(&DataKey::Balance(seller.clone())).unwrap_or(0);
        if amount > balance {
            panic!("Insufficient liquid shares to place order");
        }

        // Escrow: deduct from seller's liquid balance
        // Issue #765: settle accrued distribution on the pre-escrow balance.
        _settle_distribution(&env, &seller);
        env.storage().persistent()
            .set(&DataKey::Balance(seller.clone()), &checked_sub_u32(balance, amount));

        let order_id: u64 = env.storage().instance()
            .get(&DataKey::NextOrderId).unwrap_or(0);
        let next_id = checked_add_i128(order_id as i128, 1) as u64;
        env.storage().instance().set(&DataKey::NextOrderId, &next_id);

        env.storage().persistent().set(
            &DataKey::SellOrder(order_id),
            &SellOrder { seller: seller.clone(), amount, price_per_share },
        );

        EventOrderPlaced { order_id, seller, amount, price_per_share }.publish(&env);
        order_id
    }

    /// Cancel an open sell order and return escrowed shares to the seller.
    pub fn cancel_sell_order(env: Env, order_id: u64) {
        let order: SellOrder = env.storage().persistent()
            .get(&DataKey::SellOrder(order_id))
            .unwrap_or_else(|| panic!("Order not found"));

        order.seller.require_auth();

        // Return escrowed shares
        let balance: u32 = env.storage().persistent()
            .get(&DataKey::Balance(order.seller.clone())).unwrap_or(0);
        // Issue #765: settle accrued distribution on the pre-escrow balance.
        _settle_distribution(&env, &order.seller);
        env.storage().persistent()
            .set(&DataKey::Balance(order.seller.clone()), &checked_add_u32(balance, order.amount));

        env.storage().persistent().remove(&DataKey::SellOrder(order_id));

        EventOrderCancelled { order_id, seller: order.seller }.publish(&env);
    }

    /// Buy `amount` shares from an open sell order, paying the seller directly.
    pub fn buy_from_order(env: Env, buyer: Address, order_id: u64, amount: u32) {
        _check_non_reentrant(&env);
        buyer.require_auth();

        // Global pause check
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #310: Check granular pause for order purchases
        if _is_function_paused(&env, FN_BUY_SHARES) {
            _set_non_reentrant(&env, false);
            panic!("Purchases are currently paused");
        }

        // Issue #766: a wound-down marketplace rejects all purchases.
        if env.storage().instance().get(&DataKey::IsClosed).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is closed");
        }

        if amount == 0 {
            _set_non_reentrant(&env, false);
            panic!("Purchase amount must be positive");
        }

        let mut order: SellOrder = env.storage().persistent()
            .get(&DataKey::SellOrder(order_id))
            .unwrap_or_else(|| { _set_non_reentrant(&env, false); panic!("Order not found"); });

        if amount > order.amount {
            _set_non_reentrant(&env, false);
            panic!("Amount exceeds order size");
        }

        let total_cost = checked_mul_i128(order.price_per_share, amount as i128);

        // Issue #274: Purchase limit validation for order purchases
        let purchase_history = _validate_purchase_limits(&env, &buyer, amount, total_cost);

        let token_id: Address = env.storage().instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");

        token::TokenClient::new(&env, &token_id)
            .transfer(&buyer, &order.seller, &total_cost);

        // Credit buyer's liquid balance
        let buyer_balance: u32 = env.storage().persistent()
            .get(&DataKey::Balance(buyer.clone())).unwrap_or(0);
        // Issue #765: settle accrued distribution on the buyer's old balance.
        _settle_distribution(&env, &buyer);
        env.storage().persistent()
            .set(&DataKey::Balance(buyer.clone()), &checked_add_u32(buyer_balance, amount));
        Self::register_holder(&env, buyer.clone());

        // Issue #767: apply (or extend) the buyer's lock-up window.
        _apply_lockup(&env, &buyer);

        order.amount = checked_sub_u32(order.amount, amount);
        if order.amount == 0 {
            env.storage().persistent().remove(&DataKey::SellOrder(order_id));
        } else {
            env.storage().persistent().set(&DataKey::SellOrder(order_id), &order);
        }

        // Issue #274: Update purchase history after successful purchase
        _update_purchase_history(&env, &buyer, purchase_history);

        _set_non_reentrant(&env, false);
        EventOrderFilled { order_id, buyer, amount, total_cost }.publish(&env);
    }

    /// Get an open sell order by id, returning None if it doesn't exist.
    pub fn get_sell_order(env: Env, order_id: u64) -> Option<SellOrder> {
        env.storage().persistent().get(&DataKey::SellOrder(order_id))
    }

    // ── Issue #262: Batch Share Purchase ─────────────────────────────────

    /// Maximum number of purchase requests allowed in a single batch.
    /// Prevents excessive gas consumption and keeps transactions bounded.
    pub(crate) const MAX_BATCH_SIZE: u32 = 10;

    /// Purchase multiple share allocations in a single transaction.
    ///
    /// This function reduces gas costs by sharing common validation logic
    /// (pause check, whitelist, oracle price fetch) across all items in the
    /// batch. Each item is validated individually and failures are recorded
    /// without aborting the entire batch (partial fulfillment).
    ///
    /// # Arguments
    /// * `buyer` – The address purchasing shares (must authorize).
    /// * `requests` – A vector of `BatchPurchaseRequest` items.
    ///
    /// # Returns
    /// A vector of `BatchPurchaseResult` with per-item outcomes.
    ///
    /// # Panics
    /// * If the marketplace is paused.
    /// * If the buyer is not whitelisted.
    /// * If the batch is empty or exceeds `MAX_BATCH_SIZE`.
    pub fn batch_buy_shares(
        env: Env,
        buyer: Address,
        requests: Vec<BatchPurchaseRequest>,
    ) -> Vec<BatchPurchaseResult> {
        buyer.require_auth();

        // ── Re-entrancy guard ────────────────────────────────────────
        _check_non_reentrant(&env);

        // ── Shared validations (done once for all items) ─────────────
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #766: a wound-down marketplace rejects all purchases.
        if env.storage().instance().get(&DataKey::IsClosed).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is closed");
        }

        if !Self::is_whitelisted(env.clone(), buyer.clone()) {
            _set_non_reentrant(&env, false);
            panic!("Buyer is not whitelisted");
        }

        let batch_len = requests.len();
        if batch_len == 0 {
            _set_non_reentrant(&env, false);
            panic!("Batch must contain at least one purchase request");
        }
        if batch_len > Self::MAX_BATCH_SIZE {
            _set_non_reentrant(&env, false);
            panic!("Batch size exceeds maximum allowed");
        }

        // ── Shared state reads (amortised across batch) ──────────────
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");

        let admin_price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");

        // Fetch oracle price once if configured (gas optimisation).
        let price: i128 = if let Some(oracle_addr) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::OracleAddress)
        {
            let oracle_client = OracleContractClient::new(&env, &oracle_addr);
            match oracle_client.try_get_price() {
                Ok(Ok(p)) if p > 0 => {
                    EventOraclePriceFetched {
                        oracle: oracle_addr,
                        price: p,
                    }
                    .publish(&env);
                    p
                }
                _ => {
                    EventOraclePriceFallback { admin_price }.publish(&env);
                    admin_price
                }
            }
        } else {
            admin_price
        };

        let max_per_user: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxSharesPerUser)
            .unwrap_or(0);

        let mut available: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        let mut buyer_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(buyer.clone()))
            .unwrap_or(0);

        // ── Process each item ────────────────────────────────────────
        let mut results: Vec<BatchPurchaseResult> = Vec::new(&env);
        let mut aggregate_shares: u32 = 0;
        let mut aggregate_cost: i128 = 0;
        let mut successful_count: u32 = 0;

        for i in 0..batch_len {
            let req = requests.get(i).unwrap();
            let idx = i;

            // Per-item validation
            if req.shares == 0 {
                EventBatchPurchaseItemFailed {
                    buyer: buyer.clone(),
                    index: idx,
                    shares_requested: 0,
                }
                .publish(&env);
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            if req.shares > available {
                EventBatchPurchaseItemFailed {
                    buyer: buyer.clone(),
                    index: idx,
                    shares_requested: req.shares,
                }
                .publish(&env);
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            // Check per-user cap
            let prospective = checked_add_u32(buyer_balance, req.shares);
            if max_per_user > 0 && prospective > max_per_user {
                EventBatchPurchaseItemFailed {
                    buyer: buyer.clone(),
                    index: idx,
                    shares_requested: req.shares,
                }
                .publish(&env);
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            // Validate payment token is accepted
            let accepted: Vec<Address> = env
                .storage()
                .instance()
                .get(&DataKey::AcceptedTokens)
                .unwrap_or_else(|| Vec::new(&env));
            let mut token_ok = false;
            for t in accepted.iter() {
                if t == req.payment_token {
                    token_ok = true;
                    break;
                }
            }
            if !token_ok {
                EventBatchPurchaseItemFailed {
                    buyer: buyer.clone(),
                    index: idx,
                    shares_requested: req.shares,
                }
                .publish(&env);
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            // ── Execute the purchase ─────────────────────────────────
            let item_cost = checked_mul_i128(price, req.shares as i128);

            let client = token::TokenClient::new(&env, &req.payment_token);
            client.transfer(&buyer, &admin, &item_cost);

            // Update running state
            available = checked_sub_u32(available, req.shares);
            buyer_balance = prospective;
            aggregate_shares = checked_add_u32(aggregate_shares, req.shares);
            aggregate_cost = checked_add_i128(aggregate_cost, item_cost);
            successful_count += 1;

            // Mint NFT certificates if configured
            if let Some(nft_addr) = env
                .storage()
                .instance()
                .get::<DataKey, Address>(&DataKey::NftContract)
            {
                let nft = NftContractClient::new(&env, &nft_addr);
                for _ in 0..req.shares {
                    nft.mint_certificate(&buyer);
                }
            }

            results.push_back(BatchPurchaseResult {
                index: idx,
                success: true,
                shares_purchased: req.shares,
                total_cost: item_cost,
            });
        }

        // ── Persist aggregated state changes ─────────────────────────
        // Issue #765: settle the buyer's accrued distribution on the balance
        // they held before the batch of purchases.
        _settle_distribution(&env, &buyer);
        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &available);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(buyer.clone()), &buyer_balance);

        if aggregate_shares > 0 {
            Self::register_holder(&env, buyer.clone());
            // Issue #767: apply (or extend) the buyer's lock-up window.
            _apply_lockup(&env, &buyer);
        }

        // ── Clear reentrancy guard and emit summary event ────────────
        _set_non_reentrant(&env, false);

        EventBatchBuyShares {
            buyer,
            total_items: batch_len,
            successful_items: successful_count,
            total_shares: aggregate_shares,
            total_cost: aggregate_cost,
        }
        .publish(&env);

        results
    }

    /// Get a price quote for a batch of purchase requests without executing
    /// any transfers. Useful for UI display and gas estimation.
    ///
    /// Returns a vector of `BatchPurchaseResult` where `success` indicates
    /// whether the item *would* succeed, and `total_cost` is the estimated
    /// payment amount.
    pub fn get_batch_quote(
        env: Env,
        buyer: Address,
        requests: Vec<BatchPurchaseRequest>,
    ) -> Vec<BatchPurchaseResult> {
        let batch_len = requests.len();
        if batch_len == 0 {
            panic!("Batch must contain at least one purchase request");
        }
        if batch_len > Self::MAX_BATCH_SIZE {
            panic!("Batch size exceeds maximum allowed");
        }

        let admin_price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");

        // Use oracle price if configured (read-only, no events)
        let price: i128 = if let Some(oracle_addr) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::OracleAddress)
        {
            let oracle_client = OracleContractClient::new(&env, &oracle_addr);
            match oracle_client.try_get_price() {
                Ok(Ok(p)) if p > 0 => p,
                _ => admin_price,
            }
        } else {
            admin_price
        };

        let is_whitelisted = Self::is_whitelisted(env.clone(), buyer.clone());
        let is_paused = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);

        let max_per_user: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxSharesPerUser)
            .unwrap_or(0);

        let mut available: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        let mut buyer_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(buyer.clone()))
            .unwrap_or(0);

        let mut results: Vec<BatchPurchaseResult> = Vec::new(&env);

        for i in 0..batch_len {
            let req = requests.get(i).unwrap();
            let idx = i;

            // Simulate the same validation as batch_buy_shares
            if is_paused || !is_whitelisted || req.shares == 0 || req.shares > available {
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            let prospective = checked_add_u32(buyer_balance, req.shares);
            if max_per_user > 0 && prospective > max_per_user {
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            // Validate payment token
            let accepted: Vec<Address> = env
                .storage()
                .instance()
                .get(&DataKey::AcceptedTokens)
                .unwrap_or_else(|| Vec::new(&env));
            let mut token_ok = false;
            for t in accepted.iter() {
                if t == req.payment_token {
                    token_ok = true;
                    break;
                }
            }
            if !token_ok {
                results.push_back(BatchPurchaseResult {
                    index: idx,
                    success: false,
                    shares_purchased: 0,
                    total_cost: 0,
                });
                continue;
            }

            let item_cost = checked_mul_i128(price, req.shares as i128);
            available = checked_sub_u32(available, req.shares);
            buyer_balance = prospective;

            results.push_back(BatchPurchaseResult {
                index: idx,
                success: true,
                shares_purchased: req.shares,
                total_cost: item_cost,
            });
        }

        results
    }
}
