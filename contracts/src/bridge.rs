// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Cross-chain bridge.
//!
//! Lock/unlock shares for bridging (issue #170).
//!
//! Part of the `RwaMarketplace` contract: these entry points are exported
//! by `#[contractimpl]` exactly as before the split (issue #1255).

#[allow(unused_imports)]
use soroban_sdk::{contractevent, contractimpl, token, Address, Bytes, BytesN, Env, String, Vec};

#[allow(unused_imports)]
use crate::internal::*;
use crate::*;

// ====================== CROSS-CHAIN BRIDGE (#170) =========================

#[contractimpl]
impl RwaMarketplace {
    /// Lock `amount` shares for bridging to another chain.
    ///
    /// The caller's liquid balance is debited and the locked amount is
    /// recorded in `BridgeLocked(caller)`. Emits `EventLockForBridge`.
    ///
    /// Panics if:
    /// - `amount` is 0
    /// - caller does not have enough liquid balance
    pub fn lock_for_bridge(env: Env, user: Address, amount: u32) {
        user.require_auth();

        if amount == 0 {
            panic!("Bridge lock amount must be greater than zero");
        }

        let balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(user.clone()))
            .unwrap_or(0);

        if amount > balance {
            panic!("Insufficient liquid balance to lock for bridge");
        }

        // Debit liquid balance
        // Issue #765: settle accrued distribution on the pre-lock balance.
        _settle_distribution(&env, &user);
        let new_balance = checked_sub_u32(balance, amount);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(user.clone()), &new_balance);

        // Increase locked amount
        let prev_locked: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::BridgeLocked(user.clone()))
            .unwrap_or(0);
        let total_locked = checked_add_u32(prev_locked, amount);
        env.storage()
            .persistent()
            .set(&DataKey::BridgeLocked(user.clone()), &total_locked);

        EventLockForBridge { user, amount, total_locked }.publish(&env);
    }

    /// Unlock `amount` shares from a bridge operation using a 32-byte proof.
    ///
    /// The proof is a bytes32 value (e.g., a merkle proof hash or bridge tx ID)
    /// supplied by the relayer. The locked amount is reduced and the caller's
    /// liquid balance is credited. Emits `EventUnlockFromBridge`.
    ///
    /// Panics if:
    /// - `amount` is 0
    /// - the proof is all-zeros (invalid proof sentinel)
    /// - caller does not have enough locked balance to unlock
    pub fn unlock_from_bridge(env: Env, user: Address, amount: u32, proof: BytesN<32>) {
        user.require_auth();

        if amount == 0 {
            panic!("Bridge unlock amount must be greater than zero");
        }

        // Reject zero proof (invalid sentinel)
        let zero: BytesN<32> = BytesN::from_array(&env, &[0u8; 32]);
        if proof == zero {
            panic!("Invalid bridge proof: proof cannot be all-zeros");
        }

        let locked: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::BridgeLocked(user.clone()))
            .unwrap_or(0);

        if amount > locked {
            panic!("Insufficient locked balance to unlock from bridge");
        }

        // Reduce locked amount
        let new_locked = checked_sub_u32(locked, amount);
        env.storage()
            .persistent()
            .set(&DataKey::BridgeLocked(user.clone()), &new_locked);

        // Credit liquid balance
        // Issue #765: settle accrued distribution on the pre-unlock balance.
        _settle_distribution(&env, &user);
        let balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(user.clone()))
            .unwrap_or(0);
        let new_balance = checked_add_u32(balance, amount);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(user.clone()), &new_balance);

        EventUnlockFromBridge { user, amount, proof }.publish(&env);
    }

    /// Return the amount of shares currently locked for bridging by `user`.
    pub fn get_bridge_locked(env: Env, user: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::BridgeLocked(user))
            .unwrap_or(0)
    }
}
