// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Analytics: holdings and supply views.
//!
//! Read-only views of balances, supply, price and the holder list.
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
    /// Returns the current list of registered holders.
    pub fn get_holders(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Holders)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn get_shares(env: Env, owner: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(owner))
            .unwrap_or(0)
    }

    pub fn get_available_shares(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .unwrap_or(0)
    }

    pub fn get_total_shares(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0)
    }

    pub fn get_price(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::PricePerShare)
            .unwrap_or(0)
    }
}
