// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

// Oracle & bridge unit tests.

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token, Env,
};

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

fn mint(te: &TestEnv, to: &Address, amount: i128) {
    token::StellarAssetClient::new(&te.env, &te.token_id).mint(to, &amount);
}

fn init(te: &TestEnv) {
    let c = client(te);
    c.init(&te.admin, &te.token_id, &INIT_PRICE, &INIT_TOTAL, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
}

// ── Oracle tests (Issue #169) ─────────────────────────────────────────────

#[test]
fn test_set_and_get_oracle() {
    let te = setup();
    init(&te);
    let c = client(&te);
    let oracle_addr = Address::generate(&te.env);

    assert!(c.get_oracle().is_none());
    c.set_oracle(&oracle_addr);
    assert_eq!(c.get_oracle(), Some(oracle_addr));
}

#[test]
fn test_clear_oracle() {
    let te = setup();
    init(&te);
    let c = client(&te);
    let oracle_addr = Address::generate(&te.env);

    c.set_oracle(&oracle_addr);
    assert!(c.get_oracle().is_some());
    c.clear_oracle();
    assert!(c.get_oracle().is_none());
}

#[test]
#[should_panic(expected = "Contract not initialized: admin")]
fn test_set_oracle_requires_init() {
    let te = setup();
    let c = client(&te);
    let oracle_addr = Address::generate(&te.env);
    // No init() called — must panic
    c.set_oracle(&oracle_addr);
}

#[test]
fn test_buy_shares_without_oracle_uses_admin_price() {
    let te = setup();
    init(&te);
    let c = client(&te);

    let balance_before: i128 =
        token::TokenClient::new(&te.env, &te.token_id).balance(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    let balance_after: i128 =
        token::TokenClient::new(&te.env, &te.token_id).balance(&te.buyer);

    // 10 shares * INIT_PRICE = 1000 tokens spent
    assert_eq!(balance_before - balance_after, 10 * INIT_PRICE);
    assert_eq!(c.get_shares(&te.buyer), 10);
}

// ── Bridge tests (Issue #170) ─────────────────────────────────────────────

#[test]
fn test_lock_for_bridge_reduces_liquid_balance() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 100);

    c.lock_for_bridge(&te.buyer, &30);
    // Liquid balance reduced
    assert_eq!(c.get_shares(&te.buyer), 70);
    // Locked balance set
    assert_eq!(c.get_bridge_locked(&te.buyer), 30);
}

#[test]
fn test_multiple_lock_for_bridge_accumulates() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &20);
    c.lock_for_bridge(&te.buyer, &10);

    assert_eq!(c.get_shares(&te.buyer), 70);
    assert_eq!(c.get_bridge_locked(&te.buyer), 30);
}

#[test]
#[should_panic(expected = "Insufficient liquid balance to lock for bridge")]
fn test_lock_for_bridge_insufficient_balance() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    // Try to lock more than owned
    c.lock_for_bridge(&te.buyer, &100);
}

#[test]
#[should_panic(expected = "Bridge lock amount must be greater than zero")]
fn test_lock_for_bridge_zero_amount() {
    let te = setup();
    init(&te);
    let c = client(&te);
    c.lock_for_bridge(&te.buyer, &0);
}

#[test]
fn test_unlock_from_bridge_restores_liquid_balance() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &50);

    let valid_proof: BytesN<32> = BytesN::from_array(&te.env, &[1u8; 32]);
    c.unlock_from_bridge(&te.buyer, &50, &valid_proof);

    // Liquid balance restored
    assert_eq!(c.get_shares(&te.buyer), 100);
    // Bridge locked cleared
    assert_eq!(c.get_bridge_locked(&te.buyer), 0);
}

#[test]
fn test_partial_unlock_from_bridge() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &60);

    let proof: BytesN<32> = BytesN::from_array(&te.env, &[2u8; 32]);
    c.unlock_from_bridge(&te.buyer, &25, &proof);

    assert_eq!(c.get_shares(&te.buyer), 65);
    assert_eq!(c.get_bridge_locked(&te.buyer), 35);
}

#[test]
#[should_panic(expected = "Insufficient locked balance to unlock from bridge")]
fn test_unlock_from_bridge_excess_amount() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &10);

    let proof: BytesN<32> = BytesN::from_array(&te.env, &[3u8; 32]);
    c.unlock_from_bridge(&te.buyer, &100, &proof);
}

#[test]
#[should_panic(expected = "Invalid bridge proof: proof cannot be all-zeros")]
fn test_unlock_from_bridge_zero_proof_rejected() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &10);

    let zero_proof: BytesN<32> = BytesN::from_array(&te.env, &[0u8; 32]);
    c.unlock_from_bridge(&te.buyer, &10, &zero_proof);
}

#[test]
#[should_panic(expected = "Bridge unlock amount must be greater than zero")]
fn test_unlock_from_bridge_zero_amount() {
    let te = setup();
    init(&te);
    let c = client(&te);

    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &10);

    let proof: BytesN<32> = BytesN::from_array(&te.env, &[4u8; 32]);
    c.unlock_from_bridge(&te.buyer, &0, &proof);
}

#[test]
fn test_get_bridge_locked_default_zero() {
    let te = setup();
    init(&te);
    let c = client(&te);
    // No lock operations performed — should return 0
    assert_eq!(c.get_bridge_locked(&te.buyer), 0);
}

#[test]
fn test_bridge_lock_does_not_affect_total_shares() {
    let te = setup();
    init(&te);
    let c = client(&te);

    let total_before = c.get_total_shares();
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    c.lock_for_bridge(&te.buyer, &50);

    // Total shares never change from bridge operations
    assert_eq!(c.get_total_shares(), total_before);
}
