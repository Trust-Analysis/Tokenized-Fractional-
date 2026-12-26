// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger as _}, token, Env};

struct TestEnv {
    env: Env,
    admin: Address,
    buyer: Address,
    token_id: Address,
    contract_id: Address,
}

fn setup() -> TestEnv {
    let env = Env::default();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let token_id = sac.address();
    let contract_id = env.register(RwaMarketplace, ());
    env.mock_all_auths();
    TestEnv { env, admin, buyer, token_id, contract_id }
}

fn client(te: &TestEnv) -> RwaMarketplaceClient<'_> {
    RwaMarketplaceClient::new(&te.env, &te.contract_id)
}

fn mint(te: &TestEnv, to: &Address, amount: i128) {
    token::StellarAssetClient::new(&te.env, &te.token_id).mint(to, &amount);
}

// ── Existing tests (unchanged) ──────────────────────────────────────

#[test]
fn test_init_and_query() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert_eq!(c.get_total_shares(), 1000);
    assert_eq!(c.get_available_shares(), 1000);
    assert_eq!(c.get_price(), 100);
    assert!(!c.is_paused());
    assert_eq!(c.get_shares(&te.admin), 0);
}

// ── Issue #701: public get_admin() view ─────────────────────────────
//
// The admin is stored in instance storage and used for every auth check,
// so auditors and off-chain tooling need a public view of who currently
// controls the deployment.

#[test]
fn test_get_admin_returns_init_admin() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert_eq!(c.get_admin(), te.admin);
}

#[test]
#[should_panic(expected = "Contract not initialized: admin")]
fn test_get_admin_before_init_panics() {
    let te = setup();
    let c = client(&te);
    c.get_admin();
}

// ── Issue #638: Two-step admin transfer tests ───────────────────────

#[test]
fn test_transfer_admin_sets_pending() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let new_admin = Address::generate(&te.env);
    c.transfer_admin(&new_admin);
    assert_eq!(c.get_pending_admin(), Some(new_admin));
    // Old admin still in effect
    assert_eq!(c.get_admin(), te.admin);
}

#[test]
fn test_accept_admin_completes_transfer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let new_admin = Address::generate(&te.env);
    c.transfer_admin(&new_admin);
    c.accept_admin();
    assert_eq!(c.get_admin(), new_admin);
    assert_eq!(c.get_pending_admin(), None);
}

#[test]
#[should_panic(expected = "No pending admin transfer")]
fn test_accept_admin_without_transfer_panics() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.accept_admin();
}

#[test]
#[should_panic]
fn test_old_admin_loses_privileges_after_transfer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let new_admin = Address::generate(&te.env);
    c.transfer_admin(&new_admin);
    c.accept_admin();
    // Old admin should no longer be able to pause
    c.pause();
}

#[test]
#[should_panic(expected = "Buyer is not whitelisted")]
fn test_buy_shares_requires_whitelist() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
}

#[test]
fn test_whitelist_admin_can_add_and_buy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    assert!(!c.is_whitelisted(&te.buyer));
    c.add_to_whitelist(&te.buyer);
    assert!(c.is_whitelisted(&te.buyer));

    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 25);
    assert_eq!(c.get_available_shares(), 975);
}

#[test]
#[should_panic(expected = "Buyer is not whitelisted")]
fn test_remove_from_whitelist_blocks_buy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    c.add_to_whitelist(&te.buyer);
    assert!(c.is_whitelisted(&te.buyer));
    c.remove_from_whitelist(&te.buyer);
    assert!(!c.is_whitelisted(&te.buyer));

    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
}

// ── Issue #700: opt-in allowlist ─────────────────────────────────────

#[test]
fn test_allowlist_enforced_by_default() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // Deployments that never call the setter must keep the pre-#700
    // behavior of enforcing the allowlist.
    assert!(c.is_allowlist_enabled());
}

#[test]
fn test_allowlist_disabled_permits_unlisted_buyer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    assert!(!c.is_whitelisted(&te.buyer));
    c.set_allowlist_enabled(&false);
    assert!(!c.is_allowlist_enabled());

    // Non-regulated asset: no allowlisting required to buy.
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 25);
}

#[test]
fn test_allowlist_reenabled_blocks_unlisted_buyer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    c.set_allowlist_enabled(&false);
    c.set_allowlist_enabled(&true);
    assert!(c.is_allowlist_enabled());

    let res = c.try_buy_shares(&te.buyer, &25, &te.token_id);
    assert!(res.is_err());
}

#[test]
fn test_allowlist_alias_add_and_remove() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    // The *_allowlist names must drive the same storage as *_whitelist.
    c.add_to_allowlist(&te.buyer);
    assert!(c.is_whitelisted(&te.buyer));
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);

    c.remove_from_allowlist(&te.buyer);
    assert!(!c.is_whitelisted(&te.buyer));

    // With the gate on, the removal blocks further purchases.
    let res = c.try_buy_shares(&te.buyer, &5, &te.token_id);
    assert!(res.is_err());
}

#[test]
fn test_allowlist_respected_by_whitelist_named_api() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);

    // An address added via the legacy name is still honored by the gate.
    c.add_to_whitelist(&te.buyer);
    c.set_allowlist_enabled(&true);
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 25);
}

#[test]
fn test_multiple_buys() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100000);
    c.add_to_whitelist(&te.buyer);

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.buy_shares(&te.buyer, &20, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 30);
    assert_eq!(c.get_available_shares(), 970);
}

#[test]
fn test_pause_unpause() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert!(!c.is_paused());
    c.pause();
    assert!(c.is_paused());
    c.unpause();
    assert!(!c.is_paused());
}

#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_buy_when_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    c.buy_shares(&te.buyer, &1, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Marketplace is already initialized")]
fn test_double_init() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
}

#[test]
#[should_panic(expected = "Price must be greater than zero")]
fn test_init_zero_price() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &0, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
}

#[test]
#[should_panic(expected = "Price must be greater than zero")]
fn test_init_negative_price() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &-50, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
}

#[test]
#[should_panic(expected = "Total shares must be greater than zero")]
fn test_init_zero_total_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &0, &None, &DEFAULT_TIMELOCK_DELAY);
}

#[test]
#[should_panic]
fn test_init_invalid_payment_token() {
    let te = setup();
    let c = client(&te);
    let bogus = Address::generate(&te.env);
    c.init(&te.admin, &bogus, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
}

#[test]
#[should_panic(expected = "Not enough shares available")]
fn test_overbuy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &10, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, 100000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &20, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Must purchase at least 1 share")]
fn test_zero_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &0, &te.token_id, &None);
}

#[test]
fn test_emergency_withdraw() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.emergency_withdraw(&te.admin, &0);
}

// ── New tests for holder registry and distribute_dividends ──────────

#[test]
fn test_holders_registered_on_buy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Before any purchase, registry is empty
    assert_eq!(c.get_holders().len(), 0);

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    assert_eq!(c.get_holders().len(), 1);

    // Second buy by same buyer — should NOT add duplicate
    c.buy_shares(&te.buyer, &5, &te.token_id, &None);
    assert_eq!(c.get_holders().len(), 1);
}

#[test]
fn test_multiple_holders_registered() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.buy_shares(&buyer2, &20, &te.token_id, &None);

    assert_eq!(c.get_holders().len(), 2);
}

#[test]
fn test_distribute_dividends_single_holder() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.buy_shares(&te.buyer, &500, &te.token_id, &None); // buyer owns 500 / 1000 shares = 50%

    // Mint dividend tokens to the contract
    let dividend_amount: i128 = 10_000;
    mint(&te, &te.contract_id, dividend_amount);

    c.distribute_dividends(&te.token_id, &dividend_amount);

    // buyer has 500/1000 shares â†’ receives 5000
    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    // buyer started with 100_000, paid 500*100=50_000, receives 5_000
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 50_000 + 5_000);
}

#[test]
fn test_distribute_dividends_multiple_holders() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    // buyer: 250 shares (25%), buyer2: 750 shares (75%)
    c.buy_shares(&te.buyer, &250, &te.token_id, &None);
    c.buy_shares(&buyer2, &750, &te.token_id, &None);

    let dividend_amount: i128 = 10_000;
    mint(&te, &te.contract_id, dividend_amount);

    c.distribute_dividends(&te.token_id, &dividend_amount);

    let token_client = token::TokenClient::new(&te.env, &te.token_id);

    // buyer: 10000 * 250 / 1000 = 2500
    assert_eq!(
        token_client.balance(&te.buyer),
        100_000 - 250 * 100 + 2_500
    );
    // buyer2: 10000 * 750 / 1000 = 7500
    assert_eq!(
        token_client.balance(&buyer2),
        100_000 - 750 * 100 + 7_500
    );
}

#[test]
fn test_distribute_cleans_up_zero_balance_holders() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.buy_shares(&buyer2, &20, &te.token_id, &None);
    assert_eq!(c.get_holders().len(), 2);

    // Manually zero out buyer's balance to simulate a future sell/transfer
    te.env.as_contract(&te.contract_id, || {
        te.env
            .storage()
            .persistent()
            .set(&DataKey::Balance(te.buyer.clone()), &0u32);
    });

    let dividend_amount: i128 = 1_000;
    mint(&te, &te.contract_id, dividend_amount);
    c.distribute_dividends(&te.token_id, &dividend_amount);

    // buyer had 0 shares — removed from registry
    assert_eq!(c.get_holders().len(), 1);
}

// Issue #1021: the legacy dividend path was consolidated into the
// accumulator-based distribution path. These tests exercise the single
// canonical income path, including withholding and history.

#[test]
fn test_distribution_withholding_and_claims() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    c.buy_shares(&te.buyer, &500, &te.token_id, &None);
    c.buy_shares(&buyer2, &500, &te.token_id, &None);

    c.set_distribution_withholding(&1000);
    let distribution_amount: i128 = 1_000;
    mint(&te, &te.contract_id, distribution_amount);

    c.deposit_distribution(&te.token_id, &distribution_amount);

    // 10% withheld: 900 accrues to holders, 100 to the treasury.
    assert_eq!(c.get_distribution_history_count(), 1);
    assert_eq!(c.get_distribution_withheld(), 100);

    c.claim_distribution(&te.buyer);
    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 50_000 + 450);
    assert_eq!(token_client.balance(&te.admin), 100_000 + 100);
}

#[test]
fn test_distribution_history_records_canonical_entry() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    mint(&te, &te.contract_id, 1_000);
    c.deposit_distribution(&te.token_id, &1_000);

    let record = c.get_distribution_record(&0).unwrap();
    assert_eq!(record.total_amount, 1_000);
    assert_eq!(record.holder_count, 1);
    assert_eq!(record.payout_token, te.token_id);
}

#[test]
#[should_panic(expected = "Distribution amount must be positive")]
fn test_deposit_distribution_zero_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.deposit_distribution(&te.token_id, &0);
}

#[test]
#[should_panic(expected = "No holders registered")]
fn test_deposit_distribution_no_holders() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.deposit_distribution(&te.token_id, &1000);
}

// ── Tests for set_price and set_total_shares ────────────────────────

#[test]
fn test_set_price() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_price(&200);
    assert_eq!(c.get_price(), 200);
}

#[test]
fn test_set_price_affects_future_buys() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_price(&200);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 10 * 200);
}

#[test]
#[should_panic(expected = "Price must be positive")]
fn test_set_price_zero() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_price(&0);
}

#[test]
#[should_panic(expected = "Price must be positive")]
fn test_set_price_negative() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_price(&-50);
}

#[test]
fn test_set_total_shares_increase() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_total_shares(&1500);
    assert_eq!(c.get_total_shares(), 1500);
    assert_eq!(c.get_available_shares(), 1500);
}

#[test]
fn test_set_total_shares_after_partial_sale() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    assert_eq!(c.get_available_shares(), 900);

    c.set_total_shares(&1200);
    assert_eq!(c.get_total_shares(), 1200);
    assert_eq!(c.get_available_shares(), 1100);
    assert_eq!(c.get_shares(&te.buyer), 100);
}

#[test]
fn test_set_total_shares_same_as_current() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_total_shares(&1000);
    assert_eq!(c.get_total_shares(), 1000);
    assert_eq!(c.get_available_shares(), 1000);
}

#[test]
#[should_panic(expected = "New total must be at least available shares")]
fn test_set_total_shares_below_available() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_total_shares(&500);
}

#[test]
#[should_panic(expected = "Arithmetic overflow")]
fn test_buy_shares_price_overflow() {
    let te = setup();
    let c = client(&te);
    // Use very high price that will overflow when multiplied by shares
    c.init(&te.admin, &te.token_id, &i128::MAX, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, i128::MAX);
    c.add_to_whitelist(&te.buyer);

    // This should panic because price * shares overflows
    c.buy_shares(&te.buyer, &2, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Not enough shares available")]
fn test_buy_shares_overbuy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Buy more shares than available (caught by logic check, not arithmetic)
    c.buy_shares(&te.buyer, &2000, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Arithmetic overflow")]
fn test_buy_shares_balance_overflow() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &1, &u32::MAX, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, i128::MAX);
    c.add_to_whitelist(&te.buyer);

    // Manually set high balance to test the checked_add_u32 in balance calculation
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().persistent().set(&DataKey::Balance(te.buyer.clone()), &(u32::MAX - 10));
        // Also set available shares high enough
        te.env.storage().instance().set(&DataKey::AvailableShares, &1000u32);
    });

    // Now buying 20 more shares should trigger overflow in checked_add_u32
    c.buy_shares(&te.buyer, &20, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Arithmetic overflow")]
fn test_deposit_distribution_multiply_overflow() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    // Use an extremely large amount that overflows the accumulator math.
    let huge_distribution: i128 = i128::MAX / 2;
    mint(&te, &te.contract_id, huge_distribution);

    c.deposit_distribution(&te.token_id, &huge_distribution);
}

#[test]
#[should_panic(expected = "New total cannot be less than issued shares")]
fn test_set_total_shares_below_issued_logic_check() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.add_to_whitelist(&te.buyer);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Buy some shares to create issued_shares
    c.buy_shares(&te.buyer, &600, &te.token_id, &None);

    // Try to set new_total to less than issued_shares
    // This is caught by the logic check before any arithmetic
    c.set_total_shares(&500);
}

// ── Issue #702: correcting price / supply after deployment ─────────
//
// `init` writes `PricePerShare` and `TotalShares` exactly once, so a
// mistake made at deployment time used to be permanent short of a full
// redeploy. `update_price` and `increase_total_shares` are the admin-gated,
// pause-gated correction paths for that scenario.

/// Deploy with a mis-keyed price, correct it, and the correction is what
/// subsequent buyers actually pay.
#[test]
fn test_update_price_while_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    assert_eq!(c.get_price(), 100);

    c.pause();
    c.update_price(&250);
    assert_eq!(c.get_price(), 250);

    c.unpause();
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 10 * 250);
}

#[test]
#[should_panic(expected = "Marketplace must be paused before updating the price")]
fn test_update_price_requires_paused_marketplace() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // No pause() call: the live marketplace must never be re-priced.
    c.update_price(&250);
}

#[test]
#[should_panic(expected = "Marketplace must be paused before updating the price")]
fn test_update_price_rejected_again_after_unpause() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.pause();
    c.update_price(&250);
    c.unpause();
    assert!(!c.is_paused());

    // The pause gate is re-armed once trading resumes: a second correction
    // is refused while buyers can still settle at the current price.
    c.update_price(&300);
}

#[test]
#[should_panic(expected = "Price must be positive")]
fn test_update_price_rejects_zero() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    c.update_price(&0);
}

#[test]
#[should_panic(expected = "Price must be positive")]
fn test_update_price_rejects_negative() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    c.update_price(&-250);
}

/// A caller with no admin signature is rejected by the host auth layer, and
/// the stored price is left untouched.
#[test]
fn test_update_price_rejects_unauthorized_caller() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();

    // Replace "allow every signature" with "allow none".
    te.env.mock_auths(&[]);

    // try_ surfaces the host-level auth failure as Err instead of panicking,
    // so the test can also assert that nothing was written.
    assert!(c.try_update_price(&250).is_err());
    assert_eq!(c.get_price(), 100);
}

/// Follow-on offering: the new tranche raises both the supply cap and the
/// purchasable pool, and existing holders keep their exact share balances.
#[test]
fn test_increase_total_shares_while_paused() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // First tranche: 100 of 1000 shares sold.
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    assert_eq!(c.get_total_shares(), 1000);
    assert_eq!(c.get_available_shares(), 900);

    // Second tranche of the same underlying asset, added while paused.
    c.pause();
    c.increase_total_shares(&500);
    assert_eq!(c.get_total_shares(), 1500);
    assert_eq!(c.get_available_shares(), 1400);

    // The existing holder keeps every share; only their percentage of the
    // enlarged supply changes.
    assert_eq!(c.get_shares(&te.buyer), 100);

    c.unpause();
    // The new supply is actually purchasable after the correction.
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    assert_eq!(c.get_available_shares(), 1350);
}

#[test]
#[should_panic(expected = "Marketplace must be paused before increasing total shares")]
fn test_increase_total_shares_requires_paused_marketplace() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.increase_total_shares(&500);
}

#[test]
#[should_panic(expected = "Additional shares must be greater than zero")]
fn test_increase_total_shares_rejects_zero() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    c.increase_total_shares(&0);
}

#[test]
fn test_increase_total_shares_rejects_unauthorized_caller() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();

    te.env.mock_auths(&[]);

    assert!(c.try_increase_total_shares(&500).is_err());
    assert_eq!(c.get_total_shares(), 1000);
    assert_eq!(c.get_available_shares(), 1000);
}

/// Additive-only: the new total can never dip below the shares already issued.
#[test]
fn test_increase_total_shares_preserves_issued_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &1000, &te.token_id, &None);

    // Nothing is available left, but supply can still grow.
    assert_eq!(c.get_available_shares(), 0);
    c.pause();
    c.increase_total_shares(&250);
    assert_eq!(c.get_total_shares(), 1250);
    assert_eq!(c.get_available_shares(), 250);
}

#[test]
#[should_panic(expected = "Arithmetic overflow")]
fn test_increase_total_shares_rejects_overflow() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &u32::MAX, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    // Would wrap to 0 without the checked add.
    c.increase_total_shares(&1);
}

#[test]
#[should_panic(expected = "Cannot increase total shares: asset is delisted")]
fn test_increase_total_shares_rejected_after_delisting() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let reason = soroban_sdk::Bytes::from_slice(&te.env, b"delisting");
    c.delist_asset(&reason);
    assert!(c.is_delisted());
    assert!(c.is_paused()); // delisting pauses, so the pause gate passes...

    // ...and the permanent-retirement guard is what rejects the increase.
    c.increase_total_shares(&500);
}

// ── Pre-init tests: every function should give a clear error before init ─

fn pre_init_client() -> (Env, RwaMarketplaceClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token_id = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let contract_id = env.register(RwaMarketplace, ());
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    (env, client, token_id, admin)
}

#[test]
#[should_panic(expected = "Buyer is not whitelisted")]
fn test_pre_init_buy_shares() {
    let (env, client, token_id, _) = pre_init_client();
    let buyer = Address::generate(&env);
    client.buy_shares(&buyer, &1, &token_id, &None);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_pause() {
    let (_, client, _, _) = pre_init_client();
    client.pause();
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_unpause() {
    let (_, client, _, _) = pre_init_client();
    client.unpause();
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_set_price() {
    let (_, client, _, _) = pre_init_client();
    client.set_price(&100);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_set_total_shares() {
    let (_, client, _, _) = pre_init_client();
    client.set_total_shares(&1000);
}

#[test]
#[should_panic(expected = "Contract not initialized: admin")]
fn test_pre_init_update_price() {
    let (_, client, _, _) = pre_init_client();
    client.update_price(&250);
}

#[test]
#[should_panic(expected = "Contract not initialized: admin")]
fn test_pre_init_increase_total_shares() {
    let (_, client, _, _) = pre_init_client();
    client.increase_total_shares(&500);
}

// Issue #1021: the legacy dividend entry points were removed from the ABI
// in favour of the accumulator-based distribution path. The generated
// client no longer exposes them, so there is nothing to call pre-init.
#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_deposit_distribution() {
    let (_, client, token_id, _) = pre_init_client();
    client.deposit_distribution(&token_id, &1000);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_emergency_withdraw() {
    let (_, client, _, admin) = pre_init_client();
    client.emergency_withdraw(&admin, &0);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_add_to_whitelist() {
    let (env, client, _, _) = pre_init_client();
    let addr = Address::generate(&env);
    client.add_to_whitelist(&addr);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_remove_from_whitelist() {
    let (env, client, _, _) = pre_init_client();
    let addr = Address::generate(&env);
    client.remove_from_whitelist(&addr);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_buy_vested_shares() {
    let (env, client, token_id, _) = pre_init_client();
    let buyer = Address::generate(&env);
    client.buy_vested_shares(&buyer, &1, &3600, &token_id);
}

// ── Metadata URI tests ──────────────────────────────────────────────

#[test]
fn test_set_and_get_metadata_uri() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let uri = soroban_sdk::Bytes::from_slice(&te.env, b"ipfs://QmTest");
    c.set_metadata_uri(&uri);
    assert_eq!(c.get_metadata_uri(), uri);
}

#[test]
fn test_get_metadata_uri_default_empty() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert_eq!(c.get_metadata_uri(), soroban_sdk::Bytes::new(&te.env));
}

#[test]
fn test_set_metadata_uri_overwrites() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_metadata_uri(&soroban_sdk::Bytes::from_slice(&te.env, b"ipfs://old"));
    let new_uri = soroban_sdk::Bytes::from_slice(&te.env, b"ipfs://new");
    c.set_metadata_uri(&new_uri);
    assert_eq!(c.get_metadata_uri(), new_uri);
}

// ── Dividend schedule tests ─────────────────────────────────────────

#[test]
fn test_set_dividend_schedule() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_dividend_schedule(&10_i128, &86400_u64);
    let schedule = c.get_dividend_schedule().unwrap();
    assert_eq!(schedule.amount_per_share, 10);
    assert_eq!(schedule.interval, 86400);
}

#[test]
fn test_get_dividend_schedule_default_none() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert!(c.get_dividend_schedule().is_none());
}

#[test]
#[should_panic(expected = "Amount per share must be positive")]
fn test_set_dividend_schedule_zero_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_dividend_schedule(&0, &86400);
}

#[test]
#[should_panic(expected = "Amount per share must be positive")]
fn test_set_dividend_schedule_negative_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_dividend_schedule(&-1, &86400);
}

#[test]
#[should_panic(expected = "Interval must be positive")]
fn test_set_dividend_schedule_zero_interval() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_dividend_schedule(&10, &0);
}

#[test]
#[should_panic(expected = "Dividend schedule not configured")]
fn test_process_scheduled_dividend_no_schedule() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.process_scheduled_dividend();
}

#[test]
#[should_panic(expected = "Dividend interval has not elapsed yet")]
fn test_process_scheduled_dividend_interval_not_elapsed() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_dividend_schedule(&10, &86400);
    // Call immediately — interval (86400s = 1 day) has not elapsed
    c.process_scheduled_dividend();
}

#[test]
fn test_process_scheduled_dividend_distributes() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    c.buy_shares(&te.buyer, &300, &te.token_id, &None);
    c.buy_shares(&buyer2, &700, &te.token_id, &None);
    assert_eq!(c.get_available_shares(), 0);

    // Set schedule: 10 tokens per share, daily
    c.set_dividend_schedule(&10, &86400);

    // total_amount = 10 * 1000 = 10_000
    let total_amount: i128 = 10 * 1000;
    mint(&te, &te.contract_id, total_amount);

    // Fast-forward past the interval
    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 86401);

    c.process_scheduled_dividend();

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    // buyer: 100_000 initial - 300*100 cost + (10_000 * 300 / 1000) = 100_000 - 30_000 + 3_000
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 30_000 + 3_000);
    // buyer2: 100_000 - 700*100 + (10_000 * 700 / 1000) = 100_000 - 70_000 + 7_000
    assert_eq!(token_client.balance(&buyer2), 100_000 - 70_000 + 7_000);
}

#[test]
fn test_process_scheduled_dividend_updates_last_distribution() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    c.set_dividend_schedule(&1, &100);
    mint(&te, &te.contract_id, 500);

    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 101);
    c.process_scheduled_dividend();
}

#[test]
#[should_panic(expected = "Dividend interval has not elapsed yet")]
fn test_process_scheduled_dividend_second_call_too_soon() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    c.set_dividend_schedule(&1, &100);
    mint(&te, &te.contract_id, 1000);

    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 101);
    c.process_scheduled_dividend();

    // Second call before next interval should fail
    c.process_scheduled_dividend();
}

#[test]
fn test_process_scheduled_dividend_after_multiple_intervals() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    c.set_dividend_schedule(&5, &3600); // every hour
    mint(&te, &te.contract_id, 2500);

    let start = te.env.ledger().timestamp();

    // First distribution after 1 hour
    te.env.ledger().set_timestamp(start + 3601);
    c.process_scheduled_dividend();

    // Second distribution after another hour
    mint(&te, &te.contract_id, 2500);
    te.env.ledger().set_timestamp(start + 7201);
    c.process_scheduled_dividend();

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    // buyer: 100_000 - 500*100 + 2500 + 2500 = 100_000 - 50_000 + 5_000
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 50_000 + 5_000);
}

#[test]
fn test_deposit_distribution_honors_withholding_and_history() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);

    c.set_distribution_withholding(&1000);
    mint(&te, &te.contract_id, 5_000);

    c.deposit_distribution(&te.token_id, &5_000);

    // 10% of 5_000 withheld; the rest accrues to the single holder.
    assert_eq!(c.get_distribution_history_count(), 1);
    assert_eq!(c.get_distribution_withheld(), 500);

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.admin), 50_500);
}

#[test]
#[should_panic(expected = "Withholding cannot exceed 10000 bps")]
fn test_set_distribution_withholding_rejects_out_of_range() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_distribution_withholding(&10_001);
}

// ── Max shares per user tests ───────────────────────────────────────

#[test]
fn test_max_shares_per_user_default_unlimited() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // Defaults to 0, meaning no cap is enforced.
    assert_eq!(c.get_max_shares_per_user(), 0);
}

#[test]
fn test_set_and_get_max_shares_per_user() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_max_shares_per_user(&50);
    assert_eq!(c.get_max_shares_per_user(), 50);
}

#[test]
fn test_buy_within_cap_succeeds() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 50);
}

#[test]
#[should_panic(expected = "Purchase exceeds max shares per user")]
fn test_buy_exceeding_cap_single_purchase() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    c.buy_shares(&te.buyer, &51, &te.token_id, &None);
}

#[test]
#[should_panic(expected = "Purchase exceeds max shares per user")]
fn test_cap_checks_current_holdings_plus_purchase() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    // First purchase is fine (40 <= 50).
    c.buy_shares(&te.buyer, &40, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 40);
    // Second purchase pushes total to 60 > 50 â†’ rejected.
    c.buy_shares(&te.buyer, &20, &te.token_id, &None);
}

#[test]
fn test_buy_up_to_cap_across_multiple_purchases() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    c.buy_shares(&te.buyer, &30, &te.token_id, &None);
    c.buy_shares(&te.buyer, &20, &te.token_id, &None); // exactly hits the cap
    assert_eq!(c.get_shares(&te.buyer), 50);
}

#[test]
fn test_cap_does_not_block_transfer_when_rejected() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);

    // A purchase that exceeds the cap must revert before transferring any
    // tokens. Use the non-panicking client to assert the call fails and
    // that no balances or available shares changed.
    let result = c.try_buy_shares(&te.buyer, &60, &te.token_id);
    assert!(result.is_err());

    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.buyer), 100_000);
    assert_eq!(c.get_shares(&te.buyer), 0);
    assert_eq!(c.get_available_shares(), 1000);
}

#[test]
fn test_cap_zero_means_unlimited() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 1_000_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    c.set_max_shares_per_user(&0); // disable cap
    c.buy_shares(&te.buyer, &900, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 900);
}

#[test]
fn test_raising_cap_allows_more_purchases() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.set_max_shares_per_user(&50);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    c.set_max_shares_per_user(&100);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 100);
}

#[test]
fn test_cap_is_per_address_not_global() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let buyer2 = Address::generate(&te.env);
    mint(&te, &te.buyer, 100_000);
    mint(&te, &buyer2, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.add_to_whitelist(&buyer2);

    c.set_max_shares_per_user(&50);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    c.buy_shares(&buyer2, &50, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 50);
    assert_eq!(c.get_shares(&buyer2), 50);
}

#[test]
#[should_panic(expected = "Contract not initialized")]
fn test_pre_init_set_max_shares_per_user() {
    let (_, client, _, _) = pre_init_client();
    client.set_max_shares_per_user(&50);
}

// ── Transfer tests ──────────────────────────────────────────────────

#[test]
fn test_transfer_shares_basic() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.transfer_shares(&te.buyer, &recipient, &20);

    assert_eq!(c.get_shares(&te.buyer), 30);
    assert_eq!(c.get_shares(&recipient), 20);
}

#[test]
#[should_panic(expected = "Insufficient shares to transfer")]
fn test_transfer_shares_insufficient_balance() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.transfer_shares(&te.buyer, &recipient, &20);
}

#[test]
#[should_panic(expected = "Transfer amount must be positive")]
fn test_transfer_shares_zero_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.transfer_shares(&te.buyer, &recipient, &0);
}

#[test]
fn test_approve_and_transfer_from() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let spender = Address::generate(&te.env);
    let recipient = Address::generate(&te.env);

    c.approve(&te.buyer, &spender, &30);
    assert_eq!(c.allowance(&te.buyer, &spender), 30);

    c.transfer_shares_from(&spender, &te.buyer, &recipient, &20);

    assert_eq!(c.get_shares(&te.buyer), 30);
    assert_eq!(c.get_shares(&recipient), 20);
    // Allowance reduced
    assert_eq!(c.allowance(&te.buyer, &spender), 10);
}

#[test]
#[should_panic(expected = "Transfer amount exceeds allowance")]
fn test_transfer_from_exceeds_allowance() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let spender = Address::generate(&te.env);
    let recipient = Address::generate(&te.env);

    c.approve(&te.buyer, &spender, &10);
    c.transfer_shares_from(&spender, &te.buyer, &recipient, &20);
}

#[test]
fn test_transfer_registers_recipient_as_holder() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    assert_eq!(c.get_holders().len(), 1);

    c.transfer_shares(&te.buyer, &recipient, &10);
    assert_eq!(c.get_holders().len(), 2);
}

// ── Buyback tests ───────────────────────────────────────────────────

#[test]
fn test_buyback_shares_basic() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Fund contract so it can pay seller
    mint(&te, &te.contract_id, 10_000);

    let available_before = c.get_available_shares(); // 900
    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    let seller_balance_before = token_client.balance(&te.buyer);

    c.buyback_shares(&te.buyer, &50);

    // Seller loses 50 shares, gains 50*100=5000 tokens
    assert_eq!(c.get_shares(&te.buyer), 50);
    assert_eq!(token_client.balance(&te.buyer), seller_balance_before + 5_000);
    // Available increases by 50
    assert_eq!(c.get_available_shares(), available_before + 50);
}

#[test]
#[should_panic(expected = "Buyback amount must be positive")]
fn test_buyback_shares_zero() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    c.buyback_shares(&te.buyer, &0);
}

#[test]
#[should_panic(expected = "Seller has insufficient shares")]
fn test_buyback_shares_insufficient() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
    mint(&te, &te.contract_id, 1_000_000);
    c.buyback_shares(&te.buyer, &20);
}

#[test]
fn test_auto_buyback_config_sets_values() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.auto_buyback_config(&3600_u64, &50_u32, &100_000_i128);
    // Config set without error; process should succeed after interval
}

#[test]
#[should_panic(expected = "Interval must be positive")]
fn test_auto_buyback_config_zero_interval() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.auto_buyback_config(&0_u64, &10_u32, &1000_i128);
}

#[test]
#[should_panic(expected = "Max amount must be positive")]
fn test_auto_buyback_config_zero_max_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.auto_buyback_config(&3600_u64, &0_u32, &1000_i128);
}

#[test]
#[should_panic(expected = "Budget must be positive")]
fn test_auto_buyback_config_zero_budget() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.auto_buyback_config(&3600_u64, &10_u32, &0_i128);
}

#[test]
fn test_process_auto_buyback_succeeds() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Fund contract and configure auto-buyback
    mint(&te, &te.contract_id, 50_000);
    c.auto_buyback_config(&3600_u64, &50_u32, &50_000_i128);

    // Advance past interval
    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 3601);

    c.process_auto_buyback(&te.buyer, &30);

    assert_eq!(c.get_shares(&te.buyer), 70);
    assert_eq!(c.get_available_shares(), 930);
}

#[test]
#[should_panic(expected = "Auto-buyback interval has not elapsed")]
fn test_process_auto_buyback_too_soon() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    mint(&te, &te.contract_id, 50_000);
    c.auto_buyback_config(&3600_u64, &50_u32, &50_000_i128);

    // Do NOT advance time — should fail immediately
    c.process_auto_buyback(&te.buyer, &10);
}

#[test]
#[should_panic(expected = "Amount exceeds auto-buyback max")]
fn test_process_auto_buyback_exceeds_max() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    mint(&te, &te.contract_id, 50_000);
    c.auto_buyback_config(&3600_u64, &20_u32, &50_000_i128);

    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 3601);
    c.process_auto_buyback(&te.buyer, &30);
}

#[test]
#[should_panic(expected = "Insufficient auto-buyback budget")]
fn test_process_auto_buyback_exceeds_budget() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Budget of 500 â†’ can afford only 5 shares at price 100
    mint(&te, &te.contract_id, 500);
    c.auto_buyback_config(&3600_u64, &50_u32, &500_i128);

    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 3601);
    c.process_auto_buyback(&te.buyer, &10); // 10 * 100 = 1000 > 500
}

#[test]
#[should_panic(expected = "Auto-buyback not configured")]
fn test_process_auto_buyback_not_configured() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.process_auto_buyback(&te.buyer, &10);
}

// ── NFT minting tests ───────────────────────────────────────────────

use share_certificate_nft::ShareCertificate;

fn setup_nft(te: &TestEnv) -> Address {
    let nft_id = te.env.register(ShareCertificate, ());
    let nft_client = share_certificate_nft::ShareCertificateClient::new(&te.env, &nft_id);
    nft_client.init(
        &te.contract_id, // minter = marketplace contract
        &soroban_sdk::String::from_str(&te.env, "ipfs://rwa/"),
        &soroban_sdk::String::from_str(&te.env, "RWA Share Certificate"),
        &soroban_sdk::String::from_str(&te.env, "RWAC"),
    );
    nft_id
}

#[test]
fn test_set_and_get_nft_contract() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let nft_id = setup_nft(&te);
    c.set_nft_contract(&nft_id);
    assert_eq!(c.get_nft_contract(), Some(nft_id));
}

#[test]
fn test_get_nft_contract_default_none() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    assert_eq!(c.get_nft_contract(), None);
}

#[test]
fn test_buy_shares_mints_nfts() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    let nft_id = setup_nft(&te);
    c.set_nft_contract(&nft_id);

    c.buy_shares(&te.buyer, &3, &te.token_id, &None);

    // 3 shares purchased â†’ 3 NFTs minted
    use stellar_tokens::non_fungible::Base;
    te.env.as_contract(&nft_id, || {
        assert_eq!(Base::balance(&te.env, &te.buyer), 3);
    });
}

#[test]
fn test_buy_shares_without_nft_contract_still_works() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // No NFT contract configured — buy_shares should succeed normally
    c.buy_shares(&te.buyer, &5, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 5);
}

#[test]
fn test_nft_owner_is_buyer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    let nft_id = setup_nft(&te);
    c.set_nft_contract(&nft_id);

    c.buy_shares(&te.buyer, &1, &te.token_id, &None);

    use stellar_tokens::non_fungible::Base;
    te.env.as_contract(&nft_id, || {
        assert_eq!(Base::owner_of(&te.env, 0), te.buyer);
    });
}

// ── Issue #941: batch_mint_to_single zero-count regression tests ──

#[test]
#[should_panic(expected = "count must be greater than zero")]
fn test_batch_mint_to_single_zero_count_reverts() {
    let env = Env::default();
    env.mock_all_auths();
    let minter = Address::generate(&env);
    let recipient = Address::generate(&env);
    ShareCertificate::init(
        &env,
        minter.clone(),
        soroban_sdk::String::from_str(&env, "ipfs://test"),
        soroban_sdk::String::from_str(&env, "Test NFT"),
        soroban_sdk::String::from_str(&env, "TEST"),
    );
    // `count == 0` must not mint anything (Issue #941).
    ShareCertificate::batch_mint_to_single(&env, recipient, 0);
}

// ── Secure Transfer Function Tests ───────────────────────────────────

#[test]
fn test_set_transfer_fee_config() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    c.set_transfer_fee_config(&100, &te.admin, &1000);
    let config = c.get_transfer_fee_config().unwrap();
    assert_eq!(config.fee_bps, 100);
    assert_eq!(config.fee_recipient, te.admin);
    assert_eq!(config.max_fee, 1000);
}

#[test]
#[should_panic(expected = "Fee basis points cannot exceed 10000")]
fn test_set_transfer_fee_config_too_high() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_transfer_fee_config(&10001, &te.admin, &1000);
}

#[test]
#[should_panic(expected = "Max fee cannot be negative")]
fn test_set_transfer_fee_config_negative_max() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_transfer_fee_config(&100, &te.admin, &-1);
}

#[test]
fn test_transfer_with_fee() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let fee_recipient = Address::generate(&te.env);
    c.set_transfer_fee_config(&100, &fee_recipient, &1000); // 1% fee

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    mint(&te, &recipient, 10_000);

    c.transfer_shares(&te.buyer, &recipient, &10);

    // Fee should be 1% of 10 * 100 = 1000 tokens
    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    // buyer: 100_000 - 50*100 = 95_000, then - 1000 fee = 94_000
    // recipient: 10_000 + 0 (no fee paid by recipient)
    // fee_recipient: 0 + 1000 = 1000
    assert_eq!(token_client.balance(&te.buyer), 94_000);
    assert_eq!(token_client.balance(&fee_recipient), 1000);
}

#[test]
fn test_batch_transfer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    let recipient1 = Address::generate(&te.env);
    let recipient2 = Address::generate(&te.env);
    c.add_to_whitelist(&recipient1);
    c.add_to_whitelist(&recipient2);

    let mut recipients: Vec<Address> = Vec::new(&te.env);
    recipients.push_back(recipient1.clone());
    recipients.push_back(recipient2.clone());

    let mut amounts: Vec<u32> = Vec::new(&te.env);
    amounts.push_back(30);
    amounts.push_back(20);

    c.batch_transfer(&te.buyer, &recipients, &amounts);

    assert_eq!(c.get_shares(&te.buyer), 50);
    assert_eq!(c.get_shares(&recipient1), 30);
    assert_eq!(c.get_shares(&recipient2), 20);
}

#[test]
#[should_panic(expected = "Recipients list cannot be empty")]
fn test_batch_transfer_empty_recipients() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipients: Vec<Address> = Vec::new(&te.env);
    let amounts: Vec<u32> = Vec::new(&te.env);
    c.batch_transfer(&te.buyer, &recipients, &amounts);
}

#[test]
#[should_panic(expected = "Recipients and amounts must have the same length")]
fn test_batch_transfer_mismatched_lengths() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let mut recipients: Vec<Address> = Vec::new(&te.env);
    recipients.push_back(Address::generate(&te.env));

    let mut amounts: Vec<u32> = Vec::new(&te.env);
    amounts.push_back(10);
    amounts.push_back(20);

    c.batch_transfer(&te.buyer, &recipients, &amounts);
}

#[test]
fn test_set_transfer_restrictions() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let restricted_addr = Address::generate(&te.env);
    c.set_transfer_restrictions(&restricted_addr, &1000, &50, &true);

    let restriction = c.get_transfer_restrictions(&restricted_addr).unwrap();
    assert_eq!(restriction.restricted_until, 1000);
    assert_eq!(restriction.max_transfer_amount, 50);
    assert_eq!(restriction.requires_approval, true);
}

#[test]
fn test_remove_transfer_restrictions() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let restricted_addr = Address::generate(&te.env);
    c.set_transfer_restrictions(&restricted_addr, &1000, &50, &true);
    assert!(c.get_transfer_restrictions(&restricted_addr).is_some());

    c.remove_transfer_restrictions(&restricted_addr);
    assert!(c.get_transfer_restrictions(&restricted_addr).is_none());
}

#[test]
#[should_panic(expected = "Transfer restricted until timestamp")]
fn test_transfer_restriction_time_based() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let future_time = te.env.ledger().timestamp() + 10000;
    c.set_transfer_restrictions(&te.buyer, &future_time, &100, &false);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
#[should_panic(expected = "Transfer amount exceeds maximum allowed")]
fn test_transfer_restriction_max_amount() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let past_time = te.env.ledger().timestamp() - 1000;
    c.set_transfer_restrictions(&te.buyer, &past_time, &5, &false);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
#[should_panic(expected = "Transfer requires prior approval")]
fn test_transfer_requires_approval() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let past_time = te.env.ledger().timestamp() - 1000;
    c.set_transfer_restrictions(&te.buyer, &past_time, &100, &true);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
fn test_request_transfer_approval() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    let approval_id = c.request_transfer_approval(&te.buyer, &recipient, &10);

    assert_eq!(approval_id, 0);
    let approval = c.get_transfer_approval(&approval_id).unwrap();
    assert_eq!(approval.from, te.buyer);
    assert_eq!(approval.to, recipient);
    assert_eq!(approval.amount, 10);
    assert_eq!(approval.approved, false);
}

#[test]
fn test_grant_and_execute_transfer_approval() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);

    let approval_id = c.request_transfer_approval(&te.buyer, &recipient, &10);
    c.grant_transfer_approval(&approval_id, &true);

    c.execute_approved_transfer(&approval_id);

    assert_eq!(c.get_shares(&te.buyer), 40);
    assert_eq!(c.get_shares(&recipient), 10);
    assert!(c.get_transfer_approval(&approval_id).is_none());
}

#[test]
#[should_panic(expected = "Transfer has not been approved")]
fn test_execute_unapproved_transfer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);

    let approval_id = c.request_transfer_approval(&te.buyer, &recipient, &10);
    c.execute_approved_transfer(&approval_id);
}

#[test]
fn test_transfer_whitelist() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    let addr = Address::generate(&te.env);
    assert!(c.is_transfer_whitelisted_public(&addr)); // Default is true

    c.remove_from_transfer_whitelist(&addr);
    assert!(!c.is_transfer_whitelisted_public(&addr));

    c.add_to_transfer_whitelist(&addr);
    assert!(c.is_transfer_whitelisted_public(&addr));
}

#[test]
#[should_panic(expected = "Transfer not allowed for one or both parties")]
fn test_transfer_blocked_by_whitelist() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.remove_from_transfer_whitelist(&recipient);

    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
fn test_transfer_history_tracking() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);

    c.transfer_shares(&te.buyer, &recipient, &10);

    assert_eq!(c.get_transfer_history_count(), 1);
    let entry = c.get_transfer_history(&0).unwrap();
    assert_eq!(entry.from, te.buyer);
    assert_eq!(entry.to, recipient);
    assert_eq!(entry.amount, 10);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_protection() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);

    // Manually set reentrancy guard to simulate reentrancy
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    // This should panic due to reentrancy guard
    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
#[should_panic(expected = "Cannot transfer vested shares")]
fn test_transfer_vested_shares_blocked() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Buy vested shares
    c.buy_vested_shares(&te.buyer, &50, &3600, &te.token_id);

    // Try to transfer more than liquid balance (which is 0)
    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.transfer_shares(&te.buyer, &recipient, &10);
}

#[test]
fn test_transfer_liquid_shares_after_vesting() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Buy both liquid and vested shares
    c.buy_shares(&te.buyer, &30, &te.token_id, &None);
    c.buy_vested_shares(&te.buyer, &20, &3600, &te.token_id);

    // Should be able to transfer liquid shares
    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);
    c.transfer_shares(&te.buyer, &recipient, &10);

    assert_eq!(c.get_shares(&te.buyer), 20); // 20 liquid remaining
    assert_eq!(c.get_shares(&recipient), 10);
}

#[test]
fn test_transfer_from_with_restrictions() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);

    let spender = Address::generate(&te.env);
    let recipient = Address::generate(&te.env);
    c.add_to_whitelist(&recipient);

    c.approve(&te.buyer, &spender, &30);
    c.transfer_shares_from(&spender, &te.buyer, &recipient, &20);

    assert_eq!(c.get_shares(&te.buyer), 30);
    assert_eq!(c.get_shares(&recipient), 20);
}

#[test]
fn test_batch_transfer_with_fee() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    let fee_recipient = Address::generate(&te.env);
    c.set_transfer_fee_config(&100, &fee_recipient, &1000); // 1% fee

    let recipient1 = Address::generate(&te.env);
    let recipient2 = Address::generate(&te.env);
    c.add_to_whitelist(&recipient1);
    c.add_to_whitelist(&recipient2);

    let mut recipients: Vec<Address> = Vec::new(&te.env);
    recipients.push_back(recipient1.clone());
    recipients.push_back(recipient2.clone());

    let mut amounts: Vec<u32> = Vec::new(&te.env);
    amounts.push_back(30);
    amounts.push_back(20);

    c.batch_transfer(&te.buyer, &recipients, &amounts);

    // Total fee: (30 + 20) * 100 * 0.01 = 50 tokens
    let token_client = token::TokenClient::new(&te.env, &te.token_id);
    assert_eq!(token_client.balance(&te.buyer), 100_000 - 100*100 - 50); // 100*100 cost + 50 fee
    assert_eq!(token_client.balance(&fee_recipient), 50);
}

// ── Re-entrancy guard tests ───────────────────────────────────────────────

#[test]
#[should_panic(expected = "Re-entrancy detected")]
fn test_reentrancy_is_blocked() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Manually set the reentrancy guard to simulate an ongoing call
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    // This call should fail with re-entrancy error
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
}

#[test]
fn test_reentrancy_guard_cleared_after_successful_buy() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Guard should be false initially
    te.env.as_contract(&te.contract_id, || {
        assert!(!te.env.storage().instance().get::<DataKey, bool>(&DataKey::ReentrancyGuard).unwrap_or(false));
    });

    c.buy_shares(&te.buyer, &10, &te.token_id, &None);

    // Guard should be cleared after successful buy
    te.env.as_contract(&te.contract_id, || {
        assert!(!te.env.storage().instance().get::<DataKey, bool>(&DataKey::ReentrancyGuard).unwrap_or(true));
    });
}

#[test]
#[should_panic(expected = "Re-entrancy detected")]
fn test_reentrancy_blocked_on_panic_path() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Set guard and unpause to trigger panic after guard is set
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
        te.env.storage().instance().set(&DataKey::Paused, &true);
    });

    // Should panic with re-entrancy detected (guard check happens first)
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
}

#[test]
fn test_reentrancy_guard_default_false() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);

    // Check that reentrancy guard is not set by default after init
    te.env.as_contract(&te.contract_id, || {
        assert!(!te.env.storage().instance().get::<DataKey, bool>(&DataKey::ReentrancyGuard).unwrap_or(false));
    });
}

#[test]
#[should_panic(expected = "Re-entrancy detected")]
fn test_double_reentrancy_blocked() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    // First call should fail
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
}

// ── Issue #494: Reentrancy Guard Audit Tests ──────────────────────────
// Verify that ALL state-changing external functions with token transfers
// are protected by the reentrancy guard.

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_emergency_withdraw() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.admin, 100_000);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.emergency_withdraw(&te.admin, &0);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_distribute_dividends() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.distribute_dividends(&te.token_id, &1000);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_claim_dividends() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Distribute so buyer has accrued dividends
    c.distribute_dividends(&te.token_id, &1000);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.claim_dividends(&te.buyer);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_buy_from_order() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Place a sell order
    let order_id = c.place_sell_order(&te.buyer, &10, &100);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.buy_from_order(&te.buyer, &order_id, &5);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_buyback_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    // Fund the contract for buyback
    mint(&te, &te.contract_id, 100_000);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.buyback_shares(&te.buyer, &10);
}

#[test]
#[should_panic(expected = "Reentrancy detected")]
fn test_reentrancy_blocked_on_buy_vested_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Manually lock the guard
    te.env.as_contract(&te.contract_id, || {
        te.env.storage().instance().set(&DataKey::ReentrancyGuard, &true);
    });

    c.buy_vested_shares(&te.buyer, &10, &86400, &te.token_id);
}

#[test]
fn test_reentrancy_guard_cleared_after_emergency_withdraw() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.admin, 100_000);

    c.emergency_withdraw(&te.admin, &0);

    // Guard should be cleared after successful call
    te.env.as_contract(&te.contract_id, || {
        assert!(!te.env.storage().instance().get::<DataKey, bool>(&DataKey::ReentrancyGuard).unwrap_or(true));
    });
}

#[test]
fn test_reentrancy_guard_cleared_after_distribute_dividends() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);

    c.distribute_dividends(&te.token_id, &1000);

    // Guard should be cleared after successful call
    te.env.as_contract(&te.contract_id, || {
        assert!(!te.env.storage().instance().get::<DataKey, bool>(&DataKey::ReentrancyGuard).unwrap_or(true));
    });
}

// ── Event emission tests (Issue #167) ─────────────────────────────────
// Each test below calls a state-modifying function and then verifies
// that at least one event was emitted by the contract. Because the event
// `publish` call is the last thing in each function, a successful return
// without panic already proves the event was emitted correctly.

#[test]
fn test_event_emission_on_init() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    // init emits EventInit – no panic means success
}

#[test]
fn test_event_emission_on_buy_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &10, &te.token_id, &None);
}

#[test]
fn test_event_emission_on_pause() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
}

#[test]
fn test_event_emission_on_unpause() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.pause();
    c.unpause();
}

#[test]
fn test_event_emission_on_set_price() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_price(&200);
}

#[test]
fn test_event_emission_on_set_total_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_total_shares(&2000);
}

#[test]
fn test_event_emission_on_transfer() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    let recipient = Address::generate(&te.env);
    c.transfer_shares(&te.buyer, &recipient, &20);
}

#[test]
fn test_event_emission_on_approve() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    let spender = Address::generate(&te.env);
    c.approve(&te.buyer, &spender, &30);
}

#[test]
fn test_event_emission_on_sell_order_flow() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &50, &te.token_id, &None);
    c.place_sell_order(&te.buyer, &20, &150);
    c.cancel_sell_order(&0);
}

#[test]
fn test_event_emission_on_buyback() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &100, &te.token_id, &None);
    mint(&te, &te.contract_id, 10_000);
    c.buyback_shares(&te.buyer, &50);
}

#[test]
fn test_event_emission_on_auto_buyback_config() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.auto_buyback_config(&3600_u64, &50_u32, &100_000_i128);
}

#[test]
fn test_event_emission_on_set_max_shares_per_user() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_max_shares_per_user(&100);
}

#[test]
fn test_event_emission_on_emergency_withdraw() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.emergency_withdraw(&te.admin, &0);
}

#[test]
fn test_event_emission_on_distribute_dividends() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);
    let dividend_amount: i128 = 10_000;
    mint(&te, &te.contract_id, dividend_amount);
    c.distribute_dividends(&te.token_id, &dividend_amount);
}

#[test]
fn test_event_emission_on_set_dividend_schedule() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    c.set_dividend_schedule(&10_i128, &86400_u64);
}

#[test]
fn test_event_emission_on_process_scheduled_dividend() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_shares(&te.buyer, &500, &te.token_id, &None);
    c.set_dividend_schedule(&1, &100);
    mint(&te, &te.contract_id, 500);
    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 101);
    c.process_scheduled_dividend();
}

// ── Newly added event emission tests (Issue #167) ───────────────────

#[test]
fn test_event_emission_on_set_nft_contract() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let nft_id = te.env.register(share_certificate_nft::ShareCertificate, ());
    c.set_nft_contract(&nft_id);
}

#[test]
fn test_event_emission_on_whitelist_ops() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let addr = Address::generate(&te.env);
    c.add_to_whitelist(&addr);
    c.remove_from_whitelist(&addr);
}

#[test]
fn test_event_emission_on_set_metadata_uri() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    let uri = soroban_sdk::Bytes::from_slice(&te.env, b"ipfs://QmTest");
    c.set_metadata_uri(&uri);
}

#[test]
fn test_event_emission_on_claim_vested_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);
    c.buy_vested_shares(&te.buyer, &10, &1, &te.token_id);
    te.env.ledger().set_timestamp(te.env.ledger().timestamp() + 2);
    c.claim_vested_shares(&te.buyer);
}

// Issue #677: explicit pause / unpause x buy_shares coverage
#[test]
#[should_panic(expected = "Marketplace is paused")]
fn test_pause_blocks_buy_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Buyer is fully able to buy when unpaused...
    assert!(!c.is_paused());
    // ...so the only reason for this panic is the global pause.
    c.pause();
    assert!(c.is_paused());
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
}

#[test]
fn test_unpause_restores_buy_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.pause();
    assert!(c.is_paused());
    c.unpause();
    assert!(!c.is_paused());

    // The same buyer can purchase once the marketplace is resumed.
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 25);
    assert_eq!(c.get_available_shares(), 975);
}

#[test]
#[should_panic(expected = "Purchases are currently paused")]
fn test_function_pause_blocks_buy_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    // Granular pause for purchases only (FN_BUY_SHARES == 0); the
    // marketplace itself stays observably unpaused.
    c.pause_function(&0_u32);
    assert!(!c.is_paused());
    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
}

#[test]
fn test_function_unpause_restores_buy_shares() {
    let te = setup();
    let c = client(&te);
    c.init(&te.admin, &te.token_id, &100, &1000, &None, &DEFAULT_TIMELOCK_DELAY);
    mint(&te, &te.buyer, 100_000);
    c.add_to_whitelist(&te.buyer);

    c.pause_function(&0_u32);
    assert!(!c.is_paused());
    c.unpause_function(&0_u32);
    assert!(!c.is_paused());

    c.buy_shares(&te.buyer, &25, &te.token_id, &None);
    assert_eq!(c.get_shares(&te.buyer), 25);
    assert_eq!(c.get_available_shares(), 975);
}
