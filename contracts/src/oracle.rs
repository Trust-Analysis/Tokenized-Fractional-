// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Oracle pricing.
//!
//! Oracle configuration (issue #169).
//!
//! Part of the `RwaMarketplace` contract: these entry points are exported
//! by `#[contractimpl]` exactly as before the split (issue #1255).

#[allow(unused_imports)]
use soroban_sdk::{contractevent, contractimpl, token, Address, Bytes, BytesN, Env, String, Vec};

#[allow(unused_imports)]
use crate::internal::*;
use crate::*;

// ====================== ORACLE INTEGRATION (#169) =========================

#[contractimpl]
impl RwaMarketplace {
    /// Set the oracle contract address for real-time pricing. Admin only.
    ///
    /// Once set, `buy_shares` will attempt to fetch the price from the oracle
    /// and fall back to the admin-set price if the oracle call fails.
    ///
    /// Pass `None` equivalent (remove the key) via `clear_oracle` to disable.
    pub fn set_oracle(env: Env, oracle: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        env.storage().instance().set(&DataKey::OracleAddress, &oracle);
        EventSetOracle { oracle }.publish(&env);
    }

    /// Remove the oracle address, reverting to admin-set pricing. Admin only.
    pub fn clear_oracle(env: Env) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().remove(&DataKey::OracleAddress);
    }

    /// Return the configured oracle address, or None if not set.
    pub fn get_oracle(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::OracleAddress)
    }
}
