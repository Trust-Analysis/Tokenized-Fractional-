// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Shared internal helpers: checked arithmetic, roles, lock-ups, distribution accounting, reentrancy, pause/circuit-breaker and timelock guards.
//!
//! Not part of the public API; `pub(crate)` so every domain module can use them.

#[allow(unused_imports)]
use soroban_sdk::{token, Address, Bytes, BytesN, Env, String, Vec};

use crate::*;

// ── OVERFLOW-SAFE MATH HELPERS ──────────────────────────────────────
/// Safely add two i128 values, panicking on overflow
pub(crate) fn checked_add_i128(a: i128, b: i128) -> i128 {
    a.checked_add(b).unwrap_or_else(|| panic!("Arithmetic overflow: cannot add {} + {}", a, b))
}

/// Safely subtract two i128 values, panicking on underflow
pub(crate) fn checked_sub_i128(a: i128, b: i128) -> i128 {
    a.checked_sub(b).unwrap_or_else(|| panic!("Arithmetic underflow: cannot subtract {} from {}", b, a))
}

/// Safely multiply two i128 values, panicking on overflow
pub(crate) fn checked_mul_i128(a: i128, b: i128) -> i128 {
    a.checked_mul(b).unwrap_or_else(|| panic!("Arithmetic overflow: cannot multiply {} * {}", a, b))
}

/// Safely add two u32 values, panicking on overflow
pub(crate) fn checked_add_u32(a: u32, b: u32) -> u32 {
    a.checked_add(b).unwrap_or_else(|| panic!("Arithmetic overflow: cannot add {} + {}", a, b))
}

/// Safely subtract two u32 values, panicking on underflow
pub(crate) fn checked_sub_u32(a: u32, b: u32) -> u32 {
    a.checked_sub(b).unwrap_or_else(|| panic!("Arithmetic underflow: cannot subtract {} from {}", b, a))
}

// ── Issue #768: role helpers ────────────────────────────────────────────

/// Resolve a role's address, falling back to the admin when the role has not
/// been explicitly assigned (e.g. a contract initialized before #768).
pub(crate) fn _get_role(env: &Env, key: DataKey) -> Address {
    env.storage().instance().get(&key).unwrap_or_else(|| {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin")
    })
}

/// Require authorization from the holder of the role stored under `role_key`
/// and return that address. Duty separation is enforced here: only the
/// address recorded for the role can authorize the call.
pub(crate) fn _require_role(env: &Env, role_key: DataKey) -> Address {
    let role_holder = _get_role(env, role_key);
    role_holder.require_auth();
    role_holder
}

// ── Issue #767: lock-up helpers ──────────────────────────────────────────

/// The globally configured lock-up period in seconds (0 = disabled).
pub(crate) fn _lockup_period(env: &Env) -> u64 {
    env.storage().instance().get(&DataKey::LockupPeriod).unwrap_or(0)
}

/// Record (or extend) the lock-up for `holder` after a purchase. A no-op when
/// no lock-up period is configured. An existing, later unlock timestamp is
/// preserved so a subsequent purchase never shortens an outstanding lock.
pub(crate) fn _apply_lockup(env: &Env, holder: &Address) {
    let period = _lockup_period(env);
    if period == 0 {
        return;
    }
    let candidate = env.ledger().timestamp().saturating_add(period);
    let existing: u64 = env
        .storage()
        .persistent()
        .get(&DataKey::UnlockAt(holder.clone()))
        .unwrap_or(0);
    let unlock_at = if candidate > existing { candidate } else { existing };
    env.storage()
        .persistent()
        .set(&DataKey::UnlockAt(holder.clone()), &unlock_at);
}

/// Panic if `holder`'s balance is still within its lock-up window.
pub(crate) fn _require_unlocked(env: &Env, holder: &Address) {
    let unlock_at: u64 = env
        .storage()
        .persistent()
        .get(&DataKey::UnlockAt(holder.clone()))
        .unwrap_or(0);
    if env.ledger().timestamp() < unlock_at {
        panic!("Shares are locked until ledger timestamp {}", unlock_at);
    }
}

/// Read `holder`'s current unlock timestamp (0 = not locked).
pub(crate) fn _unlock_at(env: &Env, holder: &Address) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::UnlockAt(holder.clone()))
        .unwrap_or(0)
}

// ── Issue #765: pull-based income distribution accumulator ───────────────

/// Fixed-point scale for the distribution accumulator: token units per
/// share, scaled by 1e9 so small distributions still accrue per share.
pub(crate) const DIST_SCALE: i128 = 1_000_000_000;

/// Current global "token units per share" accumulator (scaled by `DIST_SCALE`).
pub(crate) fn _dist_acc(env: &Env) -> i128 {
    env.storage().instance().get(&DataKey::DistributionAcc).unwrap_or(0)
}

/// Total deposited but not yet paid out by `claim_distribution`.
pub(crate) fn _dist_unclaimed(env: &Env) -> i128 {
    env.storage().instance().get(&DataKey::DistributionUnclaimed).unwrap_or(0)
}

/// Shares that are actually held (issued minus unsold/returned inventory).
/// Used as the distribution denominator; it is always >= the sum of holder
/// balances (open sell orders escrow shares outside of balances), so pro-rata
/// entitlements computed against it can never exceed the deposited amount.
pub(crate) fn _issued_shares(env: &Env) -> u32 {
    let total: u32 = env.storage().instance().get(&DataKey::TotalShares).unwrap_or(0);
    let available: u32 = env.storage().instance().get(&DataKey::AvailableShares).unwrap_or(0);
    total.saturating_sub(available)
}

/// Settle `holder`'s accrued distribution into their pending balance.
///
/// Must be called *before* any change to `holder`'s share balance so that
/// entitlements are always computed against the balance the holder actually
/// had while the accumulator moved (claim-after-transfer correctness).
pub(crate) fn _settle_distribution(env: &Env, holder: &Address) {
    let acc = _dist_acc(env);
    let snapshot: i128 = env
        .storage()
        .persistent()
        .get(&DataKey::DistributionSnapshot(holder.clone()))
        .unwrap_or(0);
    if acc <= snapshot {
        return;
    }
    let balance: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::Balance(holder.clone()))
        .unwrap_or(0);
    let delta = checked_sub_i128(acc, snapshot);
    let earned = checked_mul_i128(balance as i128, delta) / DIST_SCALE;
    if earned > 0 {
        let pending: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::DistributionPending(holder.clone()))
            .unwrap_or(0);
        env.storage().persistent().set(
            &DataKey::DistributionPending(holder.clone()),
            &checked_add_i128(pending, earned),
        );
    }
    env.storage()
        .persistent()
        .set(&DataKey::DistributionSnapshot(holder.clone()), &acc);
}

/// Panic while there is any unclaimed money denominated in `token` still owed
/// by the contract (Issue #679 safety check for payment-token migration).
pub(crate) fn _assert_no_outstanding_unclaimed(env: &Env, token: &Address) {
    let client = token::TokenClient::new(env, token);
    let contract_addr = env.current_contract_address();
    if client.balance(&contract_addr) > 0 {
        panic!("Outstanding unclaimed funds held in the current payment token");
    }

    let holders: Vec<Address> = env
        .storage()
        .instance()
        .get(&DataKey::Holders)
        .unwrap_or_else(|| Vec::new(env));
    let policy: Option<DividendPolicy> = env.storage().instance().get(&DataKey::DividendPolicy);
    for holder in holders.iter() {
        let pending: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::DistributionPending(holder.clone()))
            .unwrap_or(0);
        if pending > 0 {
            panic!("Outstanding unclaimed distribution in the current payment token");
        }
        if let Some(policy) = policy.clone() {
            if policy.payout_token == *token {
                let position = _load_dividend_position(env, &holder);
                if position.accrued_amount > 0 {
                    panic!("Outstanding unclaimed dividends in the current payment token");
                }
            }
        }
    }
}

// ── Whitelist / dividend storage helpers ─────────────────────────────────

/// Composite whitelist status for an address (flag, expiry, tier).
pub(crate) fn _get_whitelist_info(env: &Env, addr: &Address) -> WhitelistInfo {
    let flagged = env
        .storage()
        .persistent()
        .get::<DataKey, bool>(&DataKey::Whitelisted(addr.clone()))
        .unwrap_or(false);
    let expiry: u64 = env
        .storage()
        .persistent()
        .get::<DataKey, u64>(&DataKey::WhitelistExpiry(addr.clone()))
        .unwrap_or(0);
    let tier: u32 = env
        .storage()
        .persistent()
        .get::<DataKey, u32>(&DataKey::WhitelistTier(addr.clone()))
        .unwrap_or(0);
    let expired = expiry > 0 && env.ledger().timestamp() >= expiry;
    WhitelistInfo { whitelisted: flagged && !expired, expiry, tier }
}

/// Load a holder's dividend position, defaulting to an empty one.
pub(crate) fn _load_dividend_position(env: &Env, holder: &Address) -> DividendPosition {
    env.storage()
        .persistent()
        .get(&DataKey::DividendPosition(holder.clone()))
        .unwrap_or(DividendPosition {
            accrued_amount: 0,
            claimed_amount: 0,
            reinvestment_enabled: false,
            last_update_ledger: 0,
        })
}

/// Persist a holder's dividend position.
pub(crate) fn _store_dividend_position(env: &Env, holder: &Address, position: &DividendPosition) {
    env.storage().persistent().set(&DataKey::DividendPosition(holder.clone()), position);
}

/// Return the configured dividend policy, or a default cash policy paying out
/// in `token` (the payment token) with no withholding.
pub(crate) fn _resolve_dividend_policy(env: &Env, token: &Address) -> DividendPolicy {
    if let Some(policy) = env.storage().instance().get::<DataKey, DividendPolicy>(&DataKey::DividendPolicy) {
        return policy;
    }
    DividendPolicy {
        dividend_type: DIVIDEND_TYPE_CASH,
        payout_token: token.clone(),
        withholding_bps: 0,
        reinvestment_enabled: false,
    }
}

/// Pro-rata slice of `total_amount` owed to `holder_shares` out of
/// `total_shares`. Integer division truncates, so the sum of all slices never
/// exceeds `total_amount`.
pub(crate) fn _calculate_pro_rata_amount(total_amount: i128, holder_shares: u32, total_shares: u32) -> i128 {
    if total_amount <= 0 || holder_shares == 0 || total_shares == 0 {
        return 0;
    }
    checked_mul_i128(total_amount, holder_shares as i128) / (total_shares as i128)
}

/// Load the full dividend history.
pub(crate) fn _load_dividend_history(env: &Env) -> Vec<DividendHistoryEntry> {
    env.storage()
        .persistent()
        .get(&DataKey::DividendHistory)
        .unwrap_or_else(|| Vec::new(env))
}

/// Persist the full dividend history.
pub(crate) fn _store_dividend_history(env: &Env, history: &Vec<DividendHistoryEntry>) {
    env.storage().persistent().set(&DataKey::DividendHistory, history);
}

/// Return the next dividend history id and advance the counter.
pub(crate) fn _get_next_dividend_history_id(env: &Env) -> u64 {
    let next: u64 = env
        .storage()
        .persistent()
        .get(&DataKey::DividendHistoryCounter)
        .unwrap_or(0);
    env.storage().persistent().set(&DataKey::DividendHistoryCounter, &(next + 1));
    next
}

/// Reject dividend types the contract does not implement.
pub(crate) fn _validate_dividend_type(dividend_type: u32) {
    if dividend_type != DIVIDEND_TYPE_CASH && dividend_type != DIVIDEND_TYPE_TOKEN_BASED {
        panic!("Unsupported dividend type");
    }
}

/// Reentrancy guard - set to true when entering a function, false when exiting
pub(crate) fn reentrancy_guard_enter(env: &Env) {
    if env.storage().instance().get(&DataKey::ReentrancyGuard).unwrap_or(false) {
        panic!("Reentrancy detected");
    }
    env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
}

pub(crate) fn reentrancy_guard_exit(env: &Env) {
    env.storage().instance().set(&DataKey::ReentrancyGuard, &false);
}

/// Alias: check and lock the reentrancy guard.
/// Panics if the guard is already set (re-entrant call detected).
pub(crate) fn _check_non_reentrant(env: &Env) {
    reentrancy_guard_enter(env);
}

/// Alias: set the reentrancy guard flag.
/// Pass `true` to lock, `false` to unlock.
pub(crate) fn _set_non_reentrant(env: &Env, value: bool) {
    env.storage().instance().set(&DataKey::ReentrancyGuard, &value);
}

/// Check if an address is transfer-whitelisted
pub(crate) fn is_transfer_whitelisted(env: &Env, addr: &Address) -> bool {
    env.storage().persistent().get(&DataKey::TransferWhitelist(addr.clone())).unwrap_or(true)
}

/// Calculate transfer fee based on configuration
pub(crate) fn calculate_transfer_fee(env: &Env, amount: u32, price_per_share: i128) -> i128 {
    if let Some(config) = env.storage().instance().get::<DataKey, TransferFeeConfig>(&DataKey::TransferFeeConfig) {
        let transfer_value = checked_mul_i128(amount as i128, price_per_share);
        let fee = (transfer_value * config.fee_bps as i128) / 10000;
        if config.max_fee > 0 && fee > config.max_fee {
            return config.max_fee;
        }
        return fee;
    }
    0
}

/// Check transfer restrictions for an address
pub(crate) fn check_transfer_restrictions(env: &Env, from: &Address, amount: u32) {
    if let Some(restriction) = env.storage().persistent().get::<DataKey, TransferRestriction>(&DataKey::TransferRestrictions(from.clone())) {
        let now = env.ledger().timestamp();
        if now < restriction.restricted_until {
            panic!("Transfer restricted until timestamp {}", restriction.restricted_until);
        }
        if restriction.max_transfer_amount > 0 && amount > restriction.max_transfer_amount {
            panic!("Transfer amount exceeds maximum allowed of {}", restriction.max_transfer_amount);
        }
        if restriction.requires_approval {
            panic!("Transfer requires prior approval");
        }
    }
}

/// Record transfer in history
pub(crate) fn record_transfer_history(env: &Env, from: Address, to: Address, amount: u32, fee_paid: i128, tx_hash: BytesN<32>) {
    let index: u64 = env.storage().instance().get(&DataKey::TransferHistoryIndex).unwrap_or(0);
    let entry = TransferHistoryEntry {
        from,
        to,
        amount,
        timestamp: env.ledger().timestamp(),
        fee_paid,
        tx_hash,
    };
    env.storage().persistent().set(&DataKey::TransferHistory(index), &entry);
    env.storage().instance().set(&DataKey::TransferHistoryIndex, &(index + 1));
}

/// Check vesting restrictions - only liquid (non-vested) shares can be transferred
pub(crate) fn check_vesting_restrictions(env: &Env, owner: &Address, amount: u32) {
    let liquid_balance: u32 = env.storage().persistent().get(&DataKey::Balance(owner.clone())).unwrap_or(0);
    if amount > liquid_balance {
        panic!("Cannot transfer vested shares. Only liquid shares can be transferred.");
    }
}

// ── Issue #310: Function pause constants and helpers ────────────────────

pub(crate) const FN_BUY_SHARES: u32 = 0;
pub(crate) const FN_TRANSFER: u32 = 1;
pub(crate) const FN_TRANSFER_FROM: u32 = 2;
pub(crate) const FN_SELL_ORDER: u32 = 3;
pub(crate) const FN_DIVIDEND: u32 = 4;
pub(crate) const FN_BUYBACK: u32 = 5;

/// Check if a specific function category is paused via bitmask.
pub(crate) fn _is_function_paused(env: &Env, function_id: u32) -> bool {
    let flags: u32 = env.storage().instance().get(&DataKey::FunctionPauseFlags).unwrap_or(0);
    (flags & (1 << function_id)) != 0
}

/// Set or clear the pause flag for a specific function category.
pub(crate) fn _set_function_paused(env: &Env, function_id: u32, paused: bool) {
    let mut flags: u32 = env.storage().instance().get(&DataKey::FunctionPauseFlags).unwrap_or(0);
    if paused {
        flags |= 1 << function_id;
    } else {
        flags &= !(1 << function_id);
    }
    env.storage().instance().set(&DataKey::FunctionPauseFlags, &flags);
}

// ── Issue #311: Circuit breaker helpers ─────────────────────────────────

/// Check if the circuit breaker has been triggered.
pub(crate) fn _is_circuit_breaker_triggered(env: &Env) -> bool {
    env.storage().instance().get(&DataKey::CircuitBreakerTriggered).unwrap_or(false)
}

/// Panics if the circuit breaker has been triggered.
pub(crate) fn _require_circuit_breaker_clear(env: &Env) {
    if _is_circuit_breaker_triggered(env) {
        panic!("Circuit breaker is triggered: trading halted");
    }
}

// ── Issue #700: Opt-in allowlist gate ──────────────────────────────────

/// Whether the buyer allowlist is enforced on `buy_shares`.
///
/// Defaults to `true` when the key is absent. Deployments created before
/// Issue #700 never wrote this key and enforced the allowlist
/// unconditionally, so defaulting to `true` preserves their behavior instead
/// of silently turning a regulated marketplace permissionless. Only an
/// explicit `set_allowlist_enabled(false)` relaxes the gate.
pub(crate) fn _is_allowlist_enabled(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::AllowlistEnabled)
        .unwrap_or(true)
}

// ── Issue #270: Whitelist validation ───────────────────────────────────

/// Validate that an address is whitelisted and not expired.
pub(crate) fn _validate_whitelist(env: &Env, addr: &Address) {
    // Must be in the whitelist
    if !env.storage().persistent().get::<DataKey, bool>(&DataKey::Whitelisted(addr.clone())).unwrap_or(false) {
        panic!("Address is not whitelisted");
    }
    // Check expiry if set
    if let Some(expiry) = env.storage().persistent().get::<DataKey, u64>(&DataKey::WhitelistExpiry(addr.clone())) {
        let now = env.ledger().timestamp();
        if now > expiry {
            panic!("Whitelist has expired for this address");
        }
    }
}

// ── Issue #268: Oracle-aware price helper ──────────────────────────────

/// Get the current price per share. Uses the oracle if configured,
/// otherwise falls back to the static PricePerShare.
pub(crate) fn _get_current_price(env: &Env) -> i128 {
    if let Some(oracle_addr) = env.storage().instance().get::<DataKey, Address>(&DataKey::OracleAddress) {
        let oracle_client: OracleContractClient = OracleContractClient::new(env, &oracle_addr);
        return oracle_client.get_price();
    }
    env.storage().instance().get(&DataKey::PricePerShare).unwrap_or(0)
}

// ── Issue #274: Purchase limit validation ──────────────────────────────

/// Validate purchase limits for a buyer. Returns the updated purchase history.
/// Panics if any limit is exceeded.
pub(crate) fn _validate_purchase_limits(env: &Env, buyer: &Address, shares: u32, total_cost: i128) -> UserPurchaseHistory {
    // Check if exempt
    if env.storage().persistent().get::<DataKey, bool>(&DataKey::LimitExempt(buyer.clone())).unwrap_or(false) {
        let mut history: UserPurchaseHistory = env.storage().persistent().get(&DataKey::UserPurchaseHistory(buyer.clone())).unwrap_or(UserPurchaseHistory {
            last_purchase_time: 0, daily_shares: 0, daily_value: 0, day_start: 0,
            weekly_shares: 0, weekly_value: 0, week_start: 0,
            monthly_shares: 0, monthly_value: 0, month_start: 0,
        });
        let now = env.ledger().timestamp();
        history.last_purchase_time = now;
        return history;
    }

    let config: PurchaseLimitConfig = env.storage().instance().get(&DataKey::PurchaseLimitConfig)
        .unwrap_or(PurchaseLimitConfig {
            max_shares_per_user: 0,
            max_value_per_user: 0,
            daily_shares_limit: 0,
            daily_value_limit: 0,
            weekly_shares_limit: 0,
            weekly_value_limit: 0,
            monthly_shares_limit: 0,
            monthly_value_limit: 0,
            enabled: false,
        });

    if !config.enabled {
        let mut history: UserPurchaseHistory = env.storage().persistent().get(&DataKey::UserPurchaseHistory(buyer.clone())).unwrap_or(UserPurchaseHistory {
            last_purchase_time: 0, daily_shares: 0, daily_value: 0, day_start: 0,
            weekly_shares: 0, weekly_value: 0, week_start: 0,
            monthly_shares: 0, monthly_value: 0, month_start: 0,
        });
        history.last_purchase_time = env.ledger().timestamp();
        return history;
    }

    let mut history: UserPurchaseHistory = env.storage().persistent().get(&DataKey::UserPurchaseHistory(buyer.clone())).unwrap_or(UserPurchaseHistory {
        last_purchase_time: 0, daily_shares: 0, daily_value: 0, day_start: 0,
        weekly_shares: 0, weekly_value: 0, week_start: 0,
        monthly_shares: 0, monthly_value: 0, month_start: 0,
    });
    let now = env.ledger().timestamp();

    // Get tier multiplier
    let tier: u32 = env.storage().persistent().get(&DataKey::WhitelistTier(buyer.clone())).unwrap_or(0);
    let multiplier: u32 = if tier > 0 && tier <= 2 {
        let tier_limits: TierLimits = env.storage().instance().get(&DataKey::TierLimits(tier)).unwrap_or(TierLimits {
            max_shares: 0,
            max_value: 0,
            daily_shares_multiplier: 10000,
            daily_value_multiplier: 10000,
        });
        tier_limits.daily_shares_multiplier
    } else {
        10000
    };

    // Check per-transaction limits
    if config.max_shares_per_user > 0 && shares > config.max_shares_per_user {
        panic!("Purchase exceeds per-transaction share limit");
    }
    if config.max_value_per_user > 0 && total_cost > config.max_value_per_user {
        panic!("Purchase exceeds per-transaction value limit");
    }

    // Check daily limits (with tier multiplier)
    let effective_daily_shares = (config.daily_shares_limit as u64 * multiplier as u64) / 10000;
    if effective_daily_shares > 0 && history.daily_shares as u64 + shares as u64 > effective_daily_shares {
        panic!("Purchase would exceed daily share limit");
    }
    let effective_daily_value = (config.daily_value_limit as u128 * multiplier as u128) / 10000;
    if effective_daily_value > 0 && history.daily_value as u128 + total_cost as u128 > effective_daily_value {
        panic!("Purchase would exceed daily value limit");
    }

    // Check weekly limits
    let effective_weekly_shares = (config.weekly_shares_limit as u64 * multiplier as u64) / 10000;
    if effective_weekly_shares > 0 && history.weekly_shares as u64 + shares as u64 > effective_weekly_shares {
        panic!("Purchase would exceed weekly share limit");
    }

    // Check monthly limits
    let effective_monthly_shares = (config.monthly_shares_limit as u64 * multiplier as u64) / 10000;
    if effective_monthly_shares > 0 && history.monthly_shares as u64 + shares as u64 > effective_monthly_shares {
        panic!("Purchase would exceed monthly share limit");
    }

    // Update history
    history.last_purchase_time = now;
    history.daily_shares += shares;
    history.daily_value += total_cost as i128;
    history.weekly_shares += shares;
    history.weekly_value += total_cost as i128;
    history.monthly_shares += shares;
    history.monthly_value += total_cost as i128;

    history
}

/// Update purchase history after a successful purchase.
pub(crate) fn _update_purchase_history(env: &Env, buyer: &Address, history: UserPurchaseHistory) {
    env.storage().persistent().set(&DataKey::UserPurchaseHistory(buyer.clone()), &history);
}

pub(crate) fn validate_timelock_delay(env: &Env, delay: u64) {
    if delay < MIN_TIMELOCK_DELAY || delay > MAX_TIMELOCK_DELAY {
        soroban_sdk::panic_with_error!(&env, TimelockError::InvalidDelay);
    }
}

pub(crate) fn stored_timelock_delay(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::TimelockDelay)
        .unwrap_or(DEFAULT_TIMELOCK_DELAY)
}
