// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

// Vesting analytics & history tests.

use super::*;
use soroban_sdk::testutils::Address as _;
use token::StellarAssetClient;

struct TestEnv {
    env: soroban_sdk::Env,
    contract_id: Address,
    admin: Address,
    buyer: Address,
    token_id: Address,
}

fn setup() -> TestEnv {
    let env = soroban_sdk::Env::default();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let token_id = Address::generate(&env);

    let contract_id = env.register(RwaMarketplace, ());
    let c = RwaMarketplaceClient::new(&env, &contract_id);
    c.init(&admin, &token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // Mint tokens and whitelist buyer for test setup
    let token_client = StellarAssetClient::new(&env, &token_id);
    token_client.mint(&buyer, &100_000_i128);
    c.add_to_whitelist(&buyer);

    TestEnv {
        env,
        contract_id,
        admin,
        buyer,
        token_id,
    }
}

#[test]
fn test_get_vesting_summary_with_no_schedules() {
    let te = setup();
    let c = RwaMarketplaceClient::new(&te.env, &te.contract_id);
    let summary = c.get_vesting_summary(&te.buyer);
    assert_eq!(summary.total_vested, 0);
    assert_eq!(summary.total_claimed, 0);
    assert_eq!(summary.total_locked, 0);
    assert_eq!(summary.claimable_now, 0);
    assert_eq!(summary.active_schedule_count, 0);
}

#[test]
fn test_get_vesting_summary_after_buy() {
    let te = setup();
    let c = RwaMarketplaceClient::new(&te.env, &te.contract_id);

    // Buy liquid (non-vested) shares
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let summary = c.get_vesting_summary(&te.buyer);
    // Liquid shares are not tracked as vesting schedules
    assert_eq!(summary.active_schedule_count, 0);
    assert_eq!(summary.total_vested, 0);
}

#[test]
fn test_get_vesting_summary_after_vested_buy() {
    let te = setup();
    let c = RwaMarketplaceClient::new(&te.env, &te.contract_id);

    // Buy vested shares with a duration
    c.buy_vested_shares(&te.buyer, &20, &3600, &te.token_id);

    let summary = c.get_vesting_summary(&te.buyer);
    // At time 0 with cliff=0 and duration=3600, nothing is vested yet
    assert_eq!(summary.active_schedule_count, 1);
    assert_eq!(summary.total_vested, 0);
}

#[test]
fn test_get_vesting_history_empty() {
    let te = setup();
    let c = RwaMarketplaceClient::new(&te.env, &te.contract_id);
    c.buy_vested_shares(&te.buyer, &10, &3600, &te.token_id);

    // No claims made yet so history should be empty
    let history = c.get_vesting_history(&te.buyer, &0, &10);
    assert_eq!(history.len(), 0);
}

#[test]
fn test_claimable_shares_after_vested_buy() {
    let te = setup();
    let c = RwaMarketplaceClient::new(&te.env, &te.contract_id);
    c.buy_vested_shares(&te.buyer, &20, &3600, &te.token_id);

    // Initially no shares are claimable (duration hasn't passed)
    let claimable = c.get_claimable_vested_shares(&te.buyer);
    assert_eq!(claimable, 0);
}
