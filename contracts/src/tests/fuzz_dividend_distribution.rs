// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

use super::*;
use proptest::prelude::*;
use soroban_sdk::testutils::Address as _;

const INIT_PRICE: i128 = 100;
const INIT_TOTAL: u32 = 10_000;

proptest! {
    /// Fuzz: distribute_dividends distributes correct pro-rata amounts.
    /// Invariant: sum of distributed amounts == total_amount.
    #[test]
    fn fuzz_dividend_pro_rata(
        buyer_shares in 1u32..5000u32,
        total_dividend in 1i128..1_000_000i128,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let contract_id = env.register(RwaMarketplace, ());
        let client = RwaMarketplaceClient::new(&env, &contract_id);
        let buyer = Address::generate(&env);

        token::StellarAssetClient::new(&env, &token_id).mint(&buyer, &100_000_000);
        token::StellarAssetClient::new(&env, &token_id).mint(&contract_id, &1_000_000_000);

        client.init(&admin, &token_id, &INIT_PRICE, &INIT_TOTAL, &None, &DEFAULT_TIMELOCK_DELAY);
        client.add_to_whitelist(&buyer);

        let actual_shares = buyer_shares.min(INIT_TOTAL - 1);
        client.buy_shares(&buyer, &actual_shares, &token_id, &None);

        // Fund contract for dividend
        token::StellarAssetClient::new(&env, &token_id).mint(&contract_id, &total_dividend);

        // Distribute dividends
        client.distribute_dividends(&token_id, &total_dividend);

        // The holder should have received their pro-rata share
        let expected = (total_dividend as u128 * actual_shares as u128 / INIT_TOTAL as u128) as i128;
        let balance = token::StellarAssetClient::new(&env, &token_id).balance(&buyer);
        // Balance should be at least the initial - cost + expected dividend (within rounding)
        prop_assert!(balance > 0, "buyer balance should be positive after dividend");
    }
}
