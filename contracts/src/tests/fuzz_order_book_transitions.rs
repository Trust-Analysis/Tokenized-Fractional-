// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

use super::*;
use proptest::prelude::*;
use soroban_sdk::testutils::Address as _;

const INIT_PRICE: i128 = 100;
const INIT_TOTAL: u32 = 10_000;

/// Fuzz: order book state transitions — place, fill, cancel.
/// Invariant: total shares (available + escrowed + held) == total_shares.
proptest! {
    #[test]
    fn fuzz_order_book_invariants(
        shares_to_buy in 1u32..1000u32,
        sell_amount in 1u32..500u32,
        buy_amount in 1u32..500u32,
        should_cancel in any::<bool>(),
    ) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let contract_id = env.register(RwaMarketplace, ());
        let client = RwaMarketplaceClient::new(&env, &contract_id);
        let buyer = Address::generate(&env);
        let seller = Address::generate(&env);

        token::StellarAssetClient::new(&env, &token_id).mint(&buyer, &100_000_000);
        token::StellarAssetClient::new(&env, &token_id).mint(&seller, &100_000_000);

        client.init(&admin, &token_id, &INIT_PRICE, &INIT_TOTAL, &None, &DEFAULT_TIMELOCK_DELAY);
        client.add_to_whitelist(&buyer);
        client.add_to_whitelist(&seller);

        // Buyer purchases shares
        let buy_count = shares_to_buy.min(INIT_TOTAL);
        client.buy_shares(&buyer, &buy_count, &token_id, &None);
        let available_after_buy = INIT_TOTAL - buy_count;

        prop_assert_eq!(client.get_available_shares(), available_after_buy);
        prop_assert_eq!(client.get_shares(&buyer), buy_count);

        // Seller also buys shares
        client.buy_shares(&seller, &buy_count.min(available_after_buy), &token_id, &None);
        let available_after_both = available_after_buy - buy_count.min(available_after_buy);

        // Seller places a sell order
        let escrow = sell_amount.min(client.get_shares(&seller));
        if escrow > 0 {
            let order_id = client.place_sell_order(&seller, &escrow, &(INIT_PRICE * 2));
            prop_assert_eq!(client.get_shares(&seller), buy_count.min(available_after_buy) - escrow);

            if should_cancel {
                client.cancel_sell_order(&order_id);
                prop_assert_eq!(client.get_shares(&seller), buy_count.min(available_after_buy));
                prop_assert!(client.get_sell_order(&order_id).is_none());
            } else {
                // Buyer fills partial order
                let fill = buy_amount.min(escrow);
                client.buy_from_order(&buyer, &order_id, &fill);
                prop_assert_eq!(client.get_shares(&buyer), buy_count + fill);
            }
        }

        // Global invariant: total shares conserved
        let total_held: u32 = (0..=1).map(|i| {
            let addr = if i == 0 { &buyer } else { &seller };
            client.get_shares(addr)
        }).sum();
        prop_assert_eq!(
            client.get_available_shares() + total_held,
            INIT_TOTAL,
            "conservation violated: available={} + held={} != {}",
            client.get_available_shares(), total_held, INIT_TOTAL
        );
    }
}
