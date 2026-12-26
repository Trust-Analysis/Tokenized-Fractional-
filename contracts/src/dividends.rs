// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Dividends & distributions.
//!
//! Pro-rata dividends (cash and token based), policies, reinvestment, accumulator-based distributions and scheduled dividends.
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
    /// Distribute `total_amount` of `token` pro-rata among all current holders
    /// based on their share count relative to total issued shares.
    ///
    /// Only the admin may call this. The contract must hold enough `token`
    /// balance to cover `total_amount` before calling.
    pub fn distribute_dividends(env: Env, token: Address, total_amount: i128) {
        _check_non_reentrant(&env);
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if _is_function_paused(&env, FN_DIVIDEND) {
            panic!("Dividend distribution is currently paused");
        }

        if total_amount <= 0 {
            panic!("Dividend amount must be positive");
        }

        let total_shares: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TotalShares)
            .expect("Contract not initialized: total shares");

        if total_shares == 0 {
            panic!("No shares have been issued");
        }

        let holders: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Holders)
            .unwrap_or_else(|| Vec::new(&env));

        if holders.is_empty() {
            panic!("No holders registered");
        }

        let policy = _resolve_dividend_policy(&env, &token);

        let admin_addr: Address = env.storage().instance().get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("Contract not initialized: admin"));
        let payout_token = policy.payout_token.clone();
        let client = token::TokenClient::new(&env, &payout_token);
        let contract_addr = env.current_contract_address();
        let mut active_holders: Vec<Address> = Vec::new(&env);
        let mut history = _load_dividend_history(&env);
        let history_id = _get_next_dividend_history_id(&env);

        for holder in holders.iter() {
            let holder_shares: u32 = env
                .storage()
                .persistent()
                .get(&DataKey::Balance(holder.clone()))
                .unwrap_or(0);

            if holder_shares == 0 {
                continue;
            }

            active_holders.push_back(holder.clone());

            let raw_amount = _calculate_pro_rata_amount(total_amount, holder_shares, total_shares);
            let withholding = (raw_amount as i128 * policy.withholding_bps as i128) / DIVIDEND_WITHHOLDING_MAX_BPS as i128;
            let net_amount = raw_amount.saturating_sub(withholding);
            let mut position = _load_dividend_position(&env, &holder);
            let should_accrue = policy.withholding_bps > 0 || policy.reinvestment_enabled || position.reinvestment_enabled;

            if should_accrue {
                if net_amount > 0 {
                    position.accrued_amount = checked_add_i128(position.accrued_amount, net_amount);
                    position.last_update_ledger = env.ledger().sequence() as u64;
                    _store_dividend_position(&env, &holder, &position);
                    EventDividendAccrued {
                        holder: holder.clone(),
                        amount: net_amount,
                        payout_token: policy.payout_token.clone(),
                    }
                    .publish(&env);
                }

                if raw_amount > 0 && policy.withholding_bps > 0 {
                    let withholding_amount = raw_amount.saturating_sub(net_amount);
                    if withholding_amount > 0 {
                        client.transfer(&contract_addr, &admin_addr, &withholding_amount);
                    }
                }
            } else if raw_amount > 0 {
                client.transfer(&contract_addr, &holder, &raw_amount);
            }
        }

        env.storage().instance().set(&DataKey::Holders, &active_holders);

        history.push_back(DividendHistoryEntry {
            id: history_id,
            timestamp: env.ledger().timestamp(),
            total_amount,
            holder_count: active_holders.len(),
            withholding_bps: policy.withholding_bps,
            payout_token: policy.payout_token.clone(),
        });
        _store_dividend_history(&env, &history);

        EventDistributeDividends {
            token,
            total_amount,
            holder_count: active_holders.len(),
        }
        .publish(&env);

        EventDividendHistoryRecorded {
            id: history_id,
            total_amount,
            holder_count: active_holders.len(),
            withholding_bps: policy.withholding_bps,
        }
        .publish(&env);

        _set_non_reentrant(&env, false);
    }

    pub fn set_dividend_policy(env: Env, dividend_type: u32, payout_token: Address, withholding_bps: u32, reinvestment_enabled: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        _validate_dividend_type(dividend_type);

        if withholding_bps > DIVIDEND_WITHHOLDING_MAX_BPS {
            panic!("Withholding basis points must be between 0 and 10000");
        }

        let policy = DividendPolicy {
            dividend_type,
            payout_token: payout_token.clone(),
            withholding_bps,
            reinvestment_enabled,
        };
        env.storage().instance().set(&DataKey::DividendPolicy, &policy);

        EventDividendPolicySet {
            dividend_type,
            payout_token,
            withholding_bps,
            reinvestment_enabled,
        }
        .publish(&env);
    }

    pub fn set_dividend_reinvestment(env: Env, holder: Address, enabled: bool) {
        holder.require_auth();
        let mut position = _load_dividend_position(&env, &holder);
        position.reinvestment_enabled = enabled;
        _store_dividend_position(&env, &holder, &position);
    }

    pub fn claim_dividends(env: Env, holder: Address) {
        _check_non_reentrant(&env);
        holder.require_auth();

        let position = _load_dividend_position(&env, &holder);
        if position.accrued_amount <= 0 {
            _set_non_reentrant(&env, false);
            panic!("No accrued dividends available to claim");
        }

        let policy = _resolve_dividend_policy(
            &env,
            &env.storage().instance().get(&DataKey::PaymentToken).expect("Contract not initialized: payment token"),
        );

        let token_client = token::TokenClient::new(&env, &policy.payout_token);
        let contract_addr = env.current_contract_address();

        let mut updated_position = position.clone();
        updated_position.claimed_amount = checked_add_i128(updated_position.claimed_amount, position.accrued_amount);
        updated_position.accrued_amount = 0;
        _store_dividend_position(&env, &holder, &updated_position);

        token_client.transfer(&contract_addr, &holder, &position.accrued_amount);

        EventDividendClaimed {
            holder: holder.clone(),
            amount: position.accrued_amount,
            reinvestment_enabled: updated_position.reinvestment_enabled,
        }
        .publish(&env);

        _set_non_reentrant(&env, false);
    }

    pub fn get_dividend_position(env: Env, holder: Address) -> DividendPosition {
        _load_dividend_position(&env, &holder)
    }

    pub fn get_dividend_history(env: Env) -> Vec<DividendHistoryEntry> {
        _load_dividend_history(&env)
    }

    pub fn get_dividend_history_count(env: Env) -> u32 {
        _load_dividend_history(&env).len() as u32
    }

    // ── Issue #765: Pull-based income / dividend distribution ─────────────

    /// Deposit `amount` of the payment token as income generated by the
    /// underlying asset for pro-rata distribution to current shareholders.
    /// Admin only.
    ///
    /// Uses the standard pull-based accumulator pattern: the deposit raises a
    /// single global "token units per share" accumulator instead of iterating
    /// over holders, so a deposit costs O(1) regardless of holder count.
    /// Holders settle their own entitlement lazily (on `claim_distribution`
    /// or whenever their balance changes) and claim it in O(1).
    ///
    /// The contract must custody the deposited tokens: if its payment token
    /// balance does not already cover all outstanding claims plus this
    /// deposit, the shortfall is pulled from the admin (`admin.require_auth()`).
    pub fn deposit_distribution(env: Env, amount: i128) {
        _check_non_reentrant(&env);

        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if amount <= 0 {
            _set_non_reentrant(&env, false);
            panic!("Distribution amount must be positive");
        }

        let issued_shares = _issued_shares(&env);
        if issued_shares == 0 {
            _set_non_reentrant(&env, false);
            panic!("No shares have been issued");
        }

        let token_id: Address = env.storage().instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");
        let client = token::TokenClient::new(&env, &token_id);
        let contract_addr = env.current_contract_address();

        // Make sure the contract custodies the deposit. `required` is the new
        // total of unclaimed funds, so a pre-funded contract (or one that
        // already holds the amount) needs no transfer from the admin.
        let unclaimed = _dist_unclaimed(&env);
        let required = checked_add_i128(unclaimed, amount);
        let held = client.balance(&contract_addr);
        if held < required {
            let shortfall = checked_sub_i128(required, held);
            client.transfer(&admin, &contract_addr, &shortfall);
        }

        let acc = _dist_acc(&env);
        let increment = checked_mul_i128(amount, DIST_SCALE) / (issued_shares as i128);
        env.storage().instance().set(&DataKey::DistributionAcc, &checked_add_i128(acc, increment));
        env.storage().instance().set(&DataKey::DistributionUnclaimed, &required);

        _set_non_reentrant(&env, false);

        EventDistributionDeposited {
            admin,
            token: token_id,
            amount,
            issued_shares,
        }.publish(&env);
    }

    /// Claim every distribution amount accrued to `holder` since their last
    /// settlement (Issue #765). Shareholder-callable: `holder` must authorize.
    pub fn claim_distribution(env: Env, holder: Address) {
        _check_non_reentrant(&env);
        holder.require_auth();

        _settle_distribution(&env, &holder);

        let pending: i128 = env.storage().persistent()
            .get(&DataKey::DistributionPending(holder.clone()))
            .unwrap_or(0);
        if pending <= 0 {
            _set_non_reentrant(&env, false);
            panic!("No distribution available to claim");
        }

        let token_id: Address = env.storage().instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");
        let client = token::TokenClient::new(&env, &token_id);
        let contract_addr = env.current_contract_address();

        env.storage().persistent().set(&DataKey::DistributionPending(holder.clone()), &0i128);
        let unclaimed = checked_sub_i128(_dist_unclaimed(&env), pending);
        env.storage().instance().set(&DataKey::DistributionUnclaimed, &unclaimed);

        client.transfer(&contract_addr, &holder, &pending);

        _set_non_reentrant(&env, false);

        EventDistributionClaimed {
            holder,
            token: token_id,
            amount: pending,
        }.publish(&env);
    }

    /// Return the distribution amount `holder` can claim right now.
    /// Read-only: never gated by `pause` (Issue #698).
    pub fn get_pending_distribution(env: Env, holder: Address) -> i128 {
        let mut pending: i128 = env.storage().persistent()
            .get(&DataKey::DistributionPending(holder.clone()))
            .unwrap_or(0);
        let acc = _dist_acc(&env);
        let snapshot: i128 = env.storage().persistent()
            .get(&DataKey::DistributionSnapshot(holder.clone()))
            .unwrap_or(0);
        if acc > snapshot {
            let balance: u32 = env.storage().persistent()
                .get(&DataKey::Balance(holder))
                .unwrap_or(0);
            let delta = checked_sub_i128(acc, snapshot);
            pending = checked_add_i128(
                pending,
                checked_mul_i128(balance as i128, delta) / DIST_SCALE,
            );
        }
        pending
    }

    /// Issue #765: total deposited but not yet claimed distribution amount.
    pub fn get_unclaimed_distribution(env: Env) -> i128 {
        _dist_unclaimed(&env)
    }

    pub fn set_dividend_schedule(env: Env, amount_per_share: i128, interval: u64) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if amount_per_share <= 0 {
            panic!("Amount per share must be positive");
        }
        if interval == 0 {
            panic!("Interval must be positive");
        }

        let schedule = DividendSchedule { amount_per_share, interval };
        env.storage().instance().set(&DataKey::DividendSchedule, &schedule);

        EventSetDividendSchedule { amount_per_share, interval }.publish(&env);
    }

    pub fn get_dividend_schedule(env: Env) -> Option<DividendSchedule> {
        env.storage().instance().get(&DataKey::DividendSchedule)
    }

    /// Process a scheduled dividend distribution. Callable by anyone.
    /// Checks that the interval has elapsed since last_distribution,
    /// then distributes amount_per_share * total_shares pro-rata to holders.
    pub fn process_scheduled_dividend(env: Env) {
        _check_non_reentrant(&env);

        let last_distribution: u64 = env.storage()
            .instance()
            .get(&DataKey::LastDistribution)
            .unwrap_or(0);

        let now = env.ledger().timestamp();
        if now < last_distribution {
            _set_non_reentrant(&env, false);
            panic!("Ledger timestamp is in the past relative to last distribution");
        }

        let schedule: DividendSchedule = env.storage().instance()
            .get(&DataKey::DividendSchedule)
            .expect("Dividend schedule not configured");

        if now < last_distribution.saturating_add(schedule.interval) {
            _set_non_reentrant(&env, false);
            panic!("Dividend interval has not elapsed yet");
        }

        let total_shares: u32 = env.storage().instance()
            .get(&DataKey::TotalShares)
            .expect("Contract not initialized: total shares");

        if total_shares == 0 {
            _set_non_reentrant(&env, false);
            panic!("No shares have been issued");
        }

        let total_amount = checked_mul_i128(schedule.amount_per_share, total_shares as i128);
        if total_amount <= 0 {
            _set_non_reentrant(&env, false);
            panic!("Dividend total amount must be positive");
        }

        let holders: Vec<Address> = env.storage().instance()
            .get(&DataKey::Holders)
            .unwrap_or_else(|| Vec::new(&env));

        if holders.is_empty() {
            _set_non_reentrant(&env, false);
            panic!("No holders registered");
        }

        let policy = _resolve_dividend_policy(&env, &env.storage().instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token"));
        let token_id = policy.payout_token.clone();

        let client = token::TokenClient::new(&env, &token_id);
        let contract_addr = env.current_contract_address();

        let mut active_holders: Vec<Address> = Vec::new(&env);
        let mut history = _load_dividend_history(&env);
        let history_id = _get_next_dividend_history_id(&env);

        for holder in holders.iter() {
            let holder_shares: u32 = env.storage().persistent()
                .get(&DataKey::Balance(holder.clone()))
                .unwrap_or(0);

            if holder_shares == 0 {
                continue;
            }

            active_holders.push_back(holder.clone());

            let raw_amount = _calculate_pro_rata_amount(total_amount, holder_shares, total_shares);
            let withholding = (raw_amount as i128 * policy.withholding_bps as i128) / DIVIDEND_WITHHOLDING_MAX_BPS as i128;
            let net_amount = raw_amount.saturating_sub(withholding);
            let mut position = _load_dividend_position(&env, &holder);
            let should_accrue = policy.withholding_bps > 0 || policy.reinvestment_enabled || position.reinvestment_enabled;

            if should_accrue {
                if net_amount > 0 {
                    position.accrued_amount = checked_add_i128(position.accrued_amount, net_amount);
                    position.last_update_ledger = env.ledger().sequence() as u64;
                    _store_dividend_position(&env, &holder, &position);
                    EventDividendAccrued {
                        holder: holder.clone(),
                        amount: net_amount,
                        payout_token: policy.payout_token.clone(),
                    }
                    .publish(&env);
                }

                if raw_amount > 0 && policy.withholding_bps > 0 {
                    let withholding_amount = raw_amount.saturating_sub(net_amount);
                    if withholding_amount > 0 {
                        let admin_addr: Address = env.storage().instance().get(&DataKey::Admin).unwrap_or_else(|| panic!("Contract not initialized: admin"));
                        client.transfer(&contract_addr, &admin_addr, &withholding_amount);
                    }
                }
            } else if raw_amount > 0 {
                client.transfer(&contract_addr, &holder, &raw_amount);
            }
        }

        env.storage().instance().set(&DataKey::Holders, &active_holders);
        env.storage().instance().set(&DataKey::LastDistribution, &now);

        history.push_back(DividendHistoryEntry {
            id: history_id,
            timestamp: now,
            total_amount,
            holder_count: active_holders.len(),
            withholding_bps: policy.withholding_bps,
            payout_token: policy.payout_token.clone(),
        });
        _store_dividend_history(&env, &history);

        let holder_count = active_holders.len();

        EventScheduledDividend { total_amount, holder_count }.publish(&env);
        EventDividendHistoryRecorded {
            id: history_id,
            total_amount,
            holder_count,
            withholding_bps: policy.withholding_bps,
        }
        .publish(&env);

        _set_non_reentrant(&env, false);
    }
}
