// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

// SIP-4 metadata tests (issue #168).

use super::*;
use soroban_sdk::testutils::Address as _;

type Client<'a> = RwaMarketplaceClient<'a>;

const INIT_PRICE: i128 = 100;
const INIT_TOTAL: u32 = 1_000;

struct TestEnv {
    env: Env,
    contract_id: Address,
    admin: Address,
    token_id: Address,
    buyer: Address,
}

fn setup() -> TestEnv {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let contract_id = env.register(RwaMarketplace, ());
    let buyer = Address::generate(&env);
    token::StellarAssetClient::new(&env, &token_id).mint(&buyer, &100_000_000);
    TestEnv { env, contract_id, admin, token_id, buyer }
}

fn client(te: &TestEnv) -> Client {
    RwaMarketplaceClient::new(&te.env, &te.contract_id)
}

fn init(te: &TestEnv) {
    let c = client(te);
    c.init(&te.admin, &te.token_id, &INIT_PRICE, &INIT_TOTAL, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
}

fn mint(te: &TestEnv, to: &Address, amount: i128) {
    token::StellarAssetClient::new(&te.env, &te.token_id).mint(to, &amount);
}

#[test]
fn test_get_contract_metadata_returns_expected_values() {
    let te = setup();
    init(&te);
    let c = client(&te);
    let meta = c.get_contract_metadata();

    assert_eq!(meta.name, String::from_str(&te.env, "RWA Marketplace"));
    assert_eq!(meta.version, String::from_str(&te.env, "0.4.0"));
    assert_eq!(meta.description, String::from_str(&te.env, "Tokenized Fractional RWA Marketplace"));
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_get_contract_metadata_before_init_panics() {
    let te = setup();
    let c = client(&te);
    c.get_contract_metadata();
}

// ── Issue #262: Batch purchase tests ─────────────────────────────────

#[test]
fn test_batch_buy_shares_basic() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 10,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 20,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 5,
        payment_token: te.token_id.clone(),
    });

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 3);

    // All should succeed
    assert!(results.get(0).unwrap().success);
    assert_eq!(results.get(0).unwrap().shares_purchased, 10);
    assert_eq!(results.get(0).unwrap().total_cost, 1000); // 10 * 100

    assert!(results.get(1).unwrap().success);
    assert_eq!(results.get(1).unwrap().shares_purchased, 20);
    assert_eq!(results.get(1).unwrap().total_cost, 2000); // 20 * 100

    assert!(results.get(2).unwrap().success);
    assert_eq!(results.get(2).unwrap().shares_purchased, 5);
    assert_eq!(results.get(2).unwrap().total_cost, 500); // 5 * 100

    // Verify aggregate state
    assert_eq!(c.get_shares(&te.buyer), 35); // 10 + 20 + 5
    assert_eq!(c.get_available_shares(), 965); // 1000 - 35
}

#[test]
fn test_batch_buy_shares_partial_fulfillment() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    // Second request asks for 0 shares (invalid), should fail
    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 10,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 0, // Invalid
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 15,
        payment_token: te.token_id.clone(),
    });

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 3);

    assert!(results.get(0).unwrap().success);
    assert!(!results.get(1).unwrap().success); // Failed: 0 shares
    assert!(results.get(2).unwrap().success);

    // Only 10 + 15 = 25 shares purchased
    assert_eq!(c.get_shares(&te.buyer), 25);
    assert_eq!(c.get_available_shares(), 975);
}

#[test]
fn test_batch_buy_shares_exceeds_available() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &50, &None, &DEFAULT_TIMELOCK_DELAY); // Only 50 shares
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 30,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 30, // Would exceed remaining 20
        payment_token: te.token_id.clone(),
    });

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 2);

    assert!(results.get(0).unwrap().success);
    assert!(!results.get(1).unwrap().success); // Failed: not enough available

    assert_eq!(c.get_shares(&te.buyer), 30);
    assert_eq!(c.get_available_shares(), 20); // 50 - 30
}

#[test]
#[should_panic(expected = "Batch must contain at least one purchase request")]
fn test_batch_buy_shares_empty_batch() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);

    let requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    c.batch_buy_shares(&te.buyer, &requests);
}

#[test]
#[should_panic(expected = "Batch size exceeds maximum allowed")]
fn test_batch_buy_shares_exceeds_max_batch_size() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    // Create 11 requests (exceeds MAX_BATCH_SIZE = 10)
    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    for _ in 0..11u32 {
        requests.push_back(BatchPurchaseRequest {
            shares: 1,
            payment_token: te.token_id.clone(),
        });
    }
    c.batch_buy_shares(&te.buyer, &requests);
}

#[test]
#[should_panic(expected = "Buyer is not whitelisted")]
fn test_batch_buy_shares_requires_whitelist() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    // Not whitelisted

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 10,
        payment_token: te.token_id.clone(),
    });
    c.batch_buy_shares(&te.buyer, &requests);
}

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_batch_buy_shares_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);
    c.pause();

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 10,
        payment_token: te.token_id.clone(),
    });
    c.batch_buy_shares(&te.buyer, &requests);
}

#[test]
fn test_batch_buy_shares_all_fail() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    // All requests have 0 shares
    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 0,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 0,
        payment_token: te.token_id.clone(),
    });

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 2);
    assert!(!results.get(0).unwrap().success);
    assert!(!results.get(1).unwrap().success);

    // No state changes
    assert_eq!(c.get_shares(&te.buyer), 0);
    assert_eq!(c.get_available_shares(), 1000);
}

#[test]
fn test_get_batch_quote_accuracy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 10,
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 0, // Should fail in quote too
        payment_token: te.token_id.clone(),
    });
    requests.push_back(BatchPurchaseRequest {
        shares: 25,
        payment_token: te.token_id.clone(),
    });

    let quotes = c.get_batch_quote(&te.buyer, &requests);
    assert_eq!(quotes.len(), 3);

    assert!(quotes.get(0).unwrap().success);
    assert_eq!(quotes.get(0).unwrap().total_cost, 1000);

    assert!(!quotes.get(1).unwrap().success);

    assert!(quotes.get(2).unwrap().success);
    assert_eq!(quotes.get(2).unwrap().total_cost, 2500);

    // Quote should NOT change state
    assert_eq!(c.get_available_shares(), 1000);
    assert_eq!(c.get_shares(&te.buyer), 0);
}

#[test]
fn test_batch_buy_shares_single_item() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    requests.push_back(BatchPurchaseRequest {
        shares: 50,
        payment_token: te.token_id.clone(),
    });

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 1);
    assert!(results.get(0).unwrap().success);
    assert_eq!(results.get(0).unwrap().shares_purchased, 50);
    assert_eq!(results.get(0).unwrap().total_cost, 5000);
    assert_eq!(c.get_shares(&te.buyer), 50);
    assert_eq!(c.get_available_shares(), 950);
}

#[test]
fn test_batch_buy_shares_max_batch_size() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    // Exactly 10 requests (the limit)
    let mut requests: Vec<BatchPurchaseRequest> = Vec::new(&te.env);
    for _ in 0..10u32 {
        requests.push_back(BatchPurchaseRequest {
            shares: 1,
            payment_token: te.token_id.clone(),
        });
    }

    let results = c.batch_buy_shares(&te.buyer, &requests);
    assert_eq!(results.len(), 10);
    for i in 0..10u32 {
        assert!(results.get(i).unwrap().success);
    }
    assert_eq!(c.get_shares(&te.buyer), 10);        assert_eq!(c.get_available_shares(), 990);
}

// ── Issue #270: Whitelist enhancement tests ───────────────────────────

#[test]
fn test_add_to_whitelist_batch() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let a1 = Address::generate(&te.env);
    let a2 = Address::generate(&te.env);
    let mut addrs: Vec<Address> = Vec::new(&te.env);
    addrs.push_back(a1.clone());
    addrs.push_back(a2.clone());
    c.add_to_whitelist_batch(&addrs);
    assert!(c.is_whitelisted(&a1));
    assert!(c.is_whitelisted(&a2));
}

#[test]
fn test_set_whitelist_expiry() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let addr = Address::generate(&te.env);
    c.add_to_whitelist(&addr);
    let far_future = te.env.ledger().timestamp() + 86_400;
    c.set_whitelist_expiry(&addr, &far_future);
    assert!(c.is_whitelisted(&addr));
    c.set_whitelist_expiry(&addr, &1_u64);
    assert!(!c.is_whitelisted(&addr));
}

#[test]
#[should_panic(expected = "Invalid tier")]
fn test_set_whitelist_tier_invalid() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let addr = Address::generate(&te.env);
    c.set_whitelist_tier(&addr, &5_u32);
}

// ── Issue #263: Transfer fee tests ─────────────────────────────────────

#[test]
fn test_set_and_get_transfer_fee() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let collector = Address::generate(&te.env);
    c.set_transfer_fee(&30_u32, &collector);
    let (fee_bps, fee_collector) = c.get_transfer_fee();
    assert_eq!(fee_bps, 30);
    assert_eq!(fee_collector, Some(collector));
}

#[test]
#[should_panic(expected = "Transfer fee cannot exceed")]
fn test_set_transfer_fee_too_high() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let collector = Address::generate(&te.env);
    c.set_transfer_fee(&2000_u32, &collector);
}

// ── Issue #268: Buyback enhancement tests ─────────────────────────────

#[test]
fn test_request_buyback() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    let request_id = c.request_buyback(&te.buyer, &50, &95_i128);
    let request = c.get_buyback_request(&request_id);
    assert!(request.is_some());
}

#[test]
#[should_panic(expected = "Buybacks are currently paused")]
fn test_buyback_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    mint(&te, &te.contract_id, 50_000);
    c.pause_function(&4_u32);
    c.buyback_shares(&te.buyer, &10);
}

// ── Issue #465: Global pause checks for all state-changing operations ──

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_transfer_shares_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.pause();
    c.transfer_shares(&te.buyer, &te.admin, &5);
}

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_place_sell_order_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.pause();
    c.place_sell_order(&te.buyer, &5, &100_i128);
}

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_buy_from_order_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    let order_id = c.place_sell_order(&te.buyer, &5, &100_i128);
    c.pause();
    c.buy_from_order(&te.admin, &order_id, &5);
}

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_buyback_shares_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    mint(&te, &te.contract_id, 50_000);
    c.pause();
    c.buyback_shares(&te.buyer, &10);
}

// ── Issue #570: Emergency Asset Delisting ─────────────────────────────

#[test]
fn test_delist_asset_halts_trading_and_cancels_orders() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    // Open two sell orders escrowing 20 + 5 = 25 shares.
    c.place_sell_order(&te.buyer, &20, &150);
    c.place_sell_order(&te.buyer, &5, &100);

    // Sanity: orders exist and escrow held back 25 shares.
    assert!(c.get_sell_order(&0).is_some());
    assert!(c.get_sell_order(&1).is_some());
    assert_eq!(c.get_shares(&te.buyer), 25);

    let reason = soroban_sdk::Bytes::from_slice(&te.env, b"legal-dispute");
    c.delist_asset(&reason);

    // Trading halted and marked permanently delisted.
    assert_eq!(c.is_delisted(), true);
    assert_eq!(c.is_paused(), true);

    // All open orders cancelled and escrowed shares returned to the seller.
    assert!(c.get_sell_order(&0).is_none());
    assert!(c.get_sell_order(&1).is_none());
    assert_eq!(c.get_shares(&te.buyer), 50);
}

#[test]
#[should_panic(expected = "Asset is already delisted")]
fn test_delist_asset_is_irreversible() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let reason = soroban_sdk::Bytes::from_slice(&te.env, b"legal-dispute");
    c.delist_asset(&reason);
    c.delist_asset(&reason);
}

// ── Issue #635: Slippage protection tests ─────────────────────────

#[test]
fn test_buy_shares_with_slippage_protection_passes_when_price_ok() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // max_price_per_share = 100 matches the set price, so it should pass
    c.buy_shares(&te.buyer, &10, &te.token_id, &Some(100));
    assert_eq!(c.get_shares(&te.buyer), 10);
}

#[test]
fn test_buy_shares_with_slippage_protection_passes_when_price_below_max() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // max_price_per_share = 200 is above the set price of 100, so it should pass
    c.buy_shares(&te.buyer, &10, &te.token_id, &Some(200));
    assert_eq!(c.get_shares(&te.buyer), 10);
}

#[test]
#[should_panic(expected = "Price exceeds maximum acceptable price per share")]
fn test_buy_shares_slippage_protection_reverts_when_price_exceeds_max() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // max_price_per_share = 50 is below the set price of 100, so it should revert
    c.buy_shares(&te.buyer, &10, &te.token_id, &Some(50));
}

#[test]
fn test_buy_shares_no_slippage_check_when_none() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // None means no slippage check — should pass regardless of price
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 10);
}
