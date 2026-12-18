// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Compliance: whitelist, allowlist and lock-ups.
//!
//! Investor eligibility (KYC whitelist with tiers/expiry, allowlist) and post-purchase lock-ups.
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
    // ── Issue #767: lock-up views ──────────────────────────────────────────

    /// Return the globally configured lock-up period in seconds (0 = disabled).
    pub fn get_lockup_period(env: Env) -> u64 {
        _lockup_period(&env)
    }

    /// Return the ledger timestamp at which `user`'s balance unlocks
    /// (0 when the balance is not locked).
    pub fn get_unlock_at(env: Env, user: Address) -> u64 {
        _unlock_at(&env, &user)
    }

    pub fn add_to_whitelist(env: Env, addr: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Whitelisted(addr.clone()), &true);
        EventWhitelisted { addr }.publish(&env);
    }

    pub fn remove_from_whitelist(env: Env, addr: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().persistent().remove(&DataKey::Whitelisted(addr.clone()));
        EventWhitelistRemoved { addr }.publish(&env);
    }

    /// Allow an address to buy shares. Admin only.
    ///
    /// Compliance-oriented alias for `add_to_whitelist`; both write the same
    /// `Whitelisted` entry, so an address added through either name is
    /// accepted by the gate in `buy_shares`.
    pub fn add_to_allowlist(env: Env, addr: Address) {
        Self::add_to_whitelist(env, addr);
    }

    /// Revoke an address's ability to buy shares. Admin only.
    ///
    /// Compliance-oriented alias for `remove_from_whitelist`; both remove the
    /// same `Whitelisted` entry.
    pub fn remove_from_allowlist(env: Env, addr: Address) {
        Self::remove_from_whitelist(env, addr);
    }

    /// Enable or disable the buyer allowlist on `buy_shares`. Admin only.
    ///
    /// Deployments tokenizing a regulated instrument (real estate, securities,
    /// commodities) should leave this enabled - the default - so that only
    /// addresses the admin has cleared may buy. Deployments of non-regulated
    /// assets may disable it so buyers do not have to be allowlisted first.
    ///
    /// This only relaxes the gate for `buy_shares`. `buy_vested_shares` and
    /// `batch_buy_shares` enforce the allowlist unconditionally.
    pub fn set_allowlist_enabled(env: Env, enabled: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::AllowlistEnabled, &enabled);
        EventAllowlistSet { enabled }.publish(&env);
    }

    /// Whether `buy_shares` currently enforces the buyer allowlist.
    pub fn is_allowlist_enabled(env: Env) -> bool {
        _is_allowlist_enabled(&env)
    }

    pub fn is_whitelisted(env: Env, addr: Address) -> bool {
        // Check both the whitelist flag and expiration (Issue #270)
        if !env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Whitelisted(addr.clone()))
            .unwrap_or(false)
        {
            return false;
        }
        let expiry: u64 = env
            .storage()
            .persistent()
            .get::<DataKey, u64>(&DataKey::WhitelistExpiry(addr.clone()))
            .unwrap_or(0);
        if expiry > 0 && env.ledger().timestamp() >= expiry {
            return false;
        }
        true
    }

    /// Batch-add addresses to the whitelist. Admin only.
    pub fn add_to_whitelist_batch(env: Env, addrs: Vec<Address>) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let count = addrs.len() as u32;
        for addr in addrs.iter() {
            env.storage().persistent().set(&DataKey::Whitelisted(addr.clone()), &true);
        }
        EventWhitelistBatch { count, action: 0 }.publish(&env);
    }

    /// Batch-remove addresses from the whitelist. Admin only.
    pub fn remove_from_whitelist_batch(env: Env, addrs: Vec<Address>) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let count = addrs.len() as u32;
        for addr in addrs.iter() {
            env.storage().persistent().remove(&DataKey::Whitelisted(addr.clone()));
            env.storage().persistent().remove(&DataKey::WhitelistExpiry(addr.clone()));
            env.storage().persistent().remove(&DataKey::WhitelistTier(addr.clone()));
        }
        EventWhitelistBatch { count, action: 1 }.publish(&env);
    }

    /// Set a whitelist expiration timestamp for an address. Admin only.
    /// `expiry` = 0 means never expires.
    pub fn set_whitelist_expiry(env: Env, addr: Address, expiry: u64) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::WhitelistExpiry(addr.clone()), &expiry);
        EventWhitelistExpirySet { addr, expiry }.publish(&env);
    }

    /// Set the whitelist tier for an address. Admin only.
    /// 0 = standard, 1 = premium, 2 = institutional.
    pub fn set_whitelist_tier(env: Env, addr: Address, tier: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        if tier > 2 {
            panic!("Invalid tier: must be 0, 1, or 2");
        }
        env.storage().persistent().set(&DataKey::WhitelistTier(addr.clone()), &tier);
        EventWhitelistTierSet { addr, tier }.publish(&env);
    }

    /// Return composite whitelist info for an address.
    pub fn get_whitelist_info(env: Env, addr: Address) -> WhitelistInfo {
        _get_whitelist_info(&env, &addr)
    }
}
