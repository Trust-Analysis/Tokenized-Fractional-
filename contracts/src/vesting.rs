// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Vesting.
//!
//! Vested purchases, claims, vesting summaries and claim history.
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
    pub(crate) fn load_vesting_schedules(env: &Env, owner: &Address) -> Vec<VestingSchedule> {
        env.storage()
            .persistent()
            .get(&DataKey::VestingSchedules(owner.clone()))
            .unwrap_or_else(|| Vec::new(env))
    }

    pub(crate) fn set_vesting_schedules(env: &Env, owner: &Address, schedules: &Vec<VestingSchedule>) {
        env.storage()
            .persistent()
            .set(&DataKey::VestingSchedules(owner.clone()), schedules);
    }

    pub(crate) fn compute_vested_amount(schedule: &VestingSchedule, timestamp: u64) -> u32 {
        let start = schedule.start;
        let cliff_time = start.saturating_add(schedule.cliff);
        let vesting_end = start.saturating_add(schedule.duration);

        if timestamp < cliff_time {
            return 0;
        }
        if timestamp >= vesting_end || schedule.duration <= schedule.cliff {
            return schedule.total_amount;
        }

        let vested_duration = timestamp.saturating_sub(cliff_time);
        let total_vesting_duration = schedule.duration.saturating_sub(schedule.cliff);
        let vested = (schedule.total_amount as u128)
            .saturating_mul(vested_duration as u128)
            / (total_vesting_duration as u128);
        vested as u32
    }

    pub(crate) fn total_owned_shares(env: &Env, owner: &Address) -> u32 {
        let liquid: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(owner.clone()))
            .unwrap_or(0);
        let schedules = Self::load_vesting_schedules(env, owner);
        let mut locked: u32 = 0;
        for schedule in schedules.iter() {
            locked = locked.saturating_add(schedule.total_amount.saturating_sub(schedule.claimed_amount));
        }
        liquid.saturating_add(locked)
    }

    pub(crate) fn calc_claimable_vested_shares(env: &Env, owner: &Address, timestamp: u64) -> u32 {
        let schedules = Self::load_vesting_schedules(env, owner);
        let mut claimable: u32 = 0;
        for schedule in schedules.iter() {
            let vested = Self::compute_vested_amount(&schedule, timestamp);
            let available = vested.saturating_sub(schedule.claimed_amount);
            claimable = claimable.saturating_add(available);
        }
        claimable
    }

    pub fn buy_vested_shares(env: Env, buyer: Address, shares: u32, duration: u64, payment_token: Address) {
        _check_non_reentrant(&env);
        buyer.require_auth();

        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #766: a wound-down marketplace rejects all purchases.
        if env.storage().instance().get(&DataKey::IsClosed).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is closed");
        }

        if shares == 0 {
            _set_non_reentrant(&env, false);
            panic!("Must purchase at least 1 share");
        }

        if duration == 0 {
            _set_non_reentrant(&env, false);
            panic!("Vesting duration must be positive");
        }

        let available: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .expect("Contract not initialized: available shares");

        if shares > available {
            _set_non_reentrant(&env, false);
            panic!("Not enough shares available for purchase");
        }

        Self::require_accepted_token(&env, &payment_token);

        // Issue #268: Oracle-aware price (reusable helper)
        let price: i128 = _get_current_price(&env);

        let total_cost = price * (shares as i128);

        // Issue #274: Purchase limit validation for vested shares
        let purchase_history = _validate_purchase_limits(&env, &buyer, shares, total_cost);

        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");

        let client = token::TokenClient::new(&env, &payment_token);
        client.transfer(&buyer, &admin, &total_cost);

        env.storage()
            .instance()
            .set(&DataKey::AvailableShares, &(available - shares));

        let now = env.ledger().timestamp();
        let schedule = VestingSchedule {
            start: now,
            cliff: 0,
            duration,
            total_amount: shares,
            claimed_amount: 0,
        };

        let mut schedules = Self::load_vesting_schedules(&env, &buyer);
        schedules.push_back(schedule);
        Self::set_vesting_schedules(&env, &buyer, &schedules);

        Self::register_holder(&env, buyer.clone());

        // Issue #274: Update purchase history after successful purchase
        _update_purchase_history(&env, &buyer, purchase_history);

        _set_non_reentrant(&env, false);
        EventBuyShares { caller: buyer.clone(), buyer, shares, total_cost, price }.publish(&env);
    }

    pub fn claim_vested_shares(env: Env, claimer: Address) {
        claimer.require_auth();

        let now = env.ledger().timestamp();
        let schedules = Self::load_vesting_schedules(&env, &claimer);

        let mut total_claimable: u32 = 0;
        let mut updated_schedules: Vec<VestingSchedule> = Vec::new(&env);

        for schedule in schedules.iter() {
            let vested = Self::compute_vested_amount(&schedule, now);
            let available = vested.saturating_sub(schedule.claimed_amount);
            if available > 0 {
                total_claimable = total_claimable.saturating_add(available);
                let mut schedule = schedule.clone();
                schedule.claimed_amount = schedule.claimed_amount.saturating_add(available);
                if schedule.claimed_amount < schedule.total_amount {
                    updated_schedules.push_back(schedule);
                }
            } else {
                updated_schedules.push_back(schedule.clone());
            }
        }

        if total_claimable == 0 {
            panic!("No vested shares available to claim");
        }

        // Issue #765: settle accrued distribution on the pre-claim balance.
        _settle_distribution(&env, &claimer);

        let prev_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(claimer.clone()))
            .unwrap_or(0);
        let new_balance = prev_balance.saturating_add(total_claimable);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(claimer.clone()), &new_balance);

        Self::set_vesting_schedules(&env, &claimer, &updated_schedules);

        // Record vesting claim history
        let remaining = Self::get_locked_shares(env.clone(), claimer.clone());
        Self::record_vesting_claim(&env, &claimer, total_claimable, remaining);

        EventVestingSharesClaimed {
            owner: claimer.clone(),
            amount: total_claimable,
            remaining_locked: remaining,
        }.publish(&env);
    }

    pub fn get_vesting_schedules(env: Env, owner: Address) -> Vec<VestingSchedule> {
        Self::load_vesting_schedules(&env, &owner)
    }

    pub fn get_claimable_vested_shares(env: Env, owner: Address) -> u32 {
        Self::calc_claimable_vested_shares(&env, &owner, env.ledger().timestamp())
    }

    pub fn get_locked_shares(env: Env, owner: Address) -> u32 {
        let schedules = Self::load_vesting_schedules(&env, &owner);
        let mut locked: u32 = 0;
        for schedule in schedules.iter() {
            locked = locked.saturating_add(schedule.total_amount.saturating_sub(schedule.claimed_amount));
        }
        locked
    }

    // ── Vesting Analytics & History ────────────────────────────────────

    /// Return a comprehensive vesting summary for an address.
    /// Includes total vested, total claimed, total locked, claimable now, and schedule count.
    pub fn get_vesting_summary(env: Env, owner: Address) -> VestingSummary {
        let schedules = Self::load_vesting_schedules(&env, &owner);
        let now = env.ledger().timestamp();
        let mut total_vested: u32 = 0;
        let mut total_claimed: u32 = 0;
        let mut claimable_now: u32 = 0;
        let mut active_schedules: u32 = 0;

        for schedule in schedules.iter() {
            let vested = Self::compute_vested_amount(&schedule, now);
            total_vested = total_vested.saturating_add(vested);
            total_claimed = total_claimed.saturating_add(schedule.claimed_amount);
            let available = vested.saturating_sub(schedule.claimed_amount);
            claimable_now = claimable_now.saturating_add(available);
            if schedule.total_amount > schedule.claimed_amount {
                active_schedules += 1;
            }
        }

        VestingSummary {
            total_vested,
            total_claimed,
            total_locked: total_vested.saturating_sub(total_claimed),
            claimable_now,
            active_schedule_count: active_schedules,
        }
    }

    /// Record a vesting claim in the vesting history.
    pub(crate) fn record_vesting_claim(env: &Env, owner: &Address, claimed: u32, remaining_locked: u32) {
        let index: u64 = env.storage().instance().get(&DataKey::VestingHistoryIndex).unwrap_or(0);
        let entry = VestingClaimRecord {
            owner: owner.clone(),
            amount: claimed,
            remaining_locked,
            timestamp: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&DataKey::VestingHistory(index), &entry);
        env.storage().instance().set(&DataKey::VestingHistoryIndex, &(index + 1));
    }

    /// Return vesting history for a given address (pagination by start index + limit).
    pub fn get_vesting_history(env: Env, owner: Address, start_idx: u64, limit: u32) -> Vec<VestingClaimRecord> {
        let total: u64 = env.storage().instance().get(&DataKey::VestingHistoryIndex).unwrap_or(0);
        let mut result: Vec<VestingClaimRecord> = Vec::new(&env);
        let end = core::cmp::min(total, start_idx.saturating_add(limit as u64));
        let mut i = start_idx;
        while i < end {
            if let Some(entry) = env.storage().persistent().get::<DataKey, VestingClaimRecord>(&DataKey::VestingHistory(i)) {
                if entry.owner == owner {
                    result.push_back(entry);
                }
            }
            i += 1;
        }
        result
    }
}
