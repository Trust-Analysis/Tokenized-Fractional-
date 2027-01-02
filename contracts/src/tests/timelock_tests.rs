// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal,
};

fn new_contract() -> (Env, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let payment_token = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let contract_id = env.register(RwaMarketplace, ());
    (env, admin, payment_token, contract_id)
}

fn setup(delay: u64) -> (Env, Address, Address) {
    let (env, admin, payment_token, contract_id) = new_contract();
    RwaMarketplaceClient::new(&env, &contract_id).init(
        &admin,
        &payment_token,
        &100_i128,
        &1000_u32,
        &None,
        &delay,
    );
    (env, admin, contract_id)
}

#[test]
fn test_timelock_delay() {
    let (env, admin, contract_id) = setup(MIN_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    assert_eq!(client.get_timelock_delay(), MIN_TIMELOCK_DELAY);

    let action = AdminAction::Pause;
    client.schedule_operation(&admin, &action);
    let start = env.ledger().timestamp();
    env.ledger().set_timestamp(start + MIN_TIMELOCK_DELAY - 1);
    assert!(client.try_execute_operation(&admin, &action).is_err());
    env.ledger().set_timestamp(start + MIN_TIMELOCK_DELAY);
    client.execute_operation(&admin, &action);
    assert!(client.is_paused());
}

#[test]
fn test_timelock_max_delay() {
    let (env, admin, contract_id) = setup(MAX_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    assert_eq!(client.get_timelock_delay(), MAX_TIMELOCK_DELAY);

    let action = AdminAction::Pause;
    client.schedule_operation(&admin, &action);
    env.ledger().set_timestamp(env.ledger().timestamp() + DEFAULT_TIMELOCK_DELAY);
    assert!(client.try_execute_operation(&admin, &action).is_err());
    env.ledger().set_timestamp(MAX_TIMELOCK_DELAY);
    client.execute_operation(&admin, &action);
    assert!(client.is_paused());
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_init_rejects_delay_below_min() {
    let (env, admin, payment_token, contract_id) = new_contract();
    RwaMarketplaceClient::new(&env, &contract_id).init(
        &admin,
        &payment_token,
        &100_i128,
        &1000_u32,
        &None,
        &(MIN_TIMELOCK_DELAY - 1),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_init_rejects_delay_above_max() {
    let (env, admin, payment_token, contract_id) = new_contract();
    RwaMarketplaceClient::new(&env, &contract_id).init(
        &admin,
        &payment_token,
        &100_i128,
        &1000_u32,
        &None,
        &(MAX_TIMELOCK_DELAY + 1),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_schedule_rejects_delay_below_min() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    RwaMarketplaceClient::new(&env, &contract_id).schedule_operation(
        &admin,
        &AdminAction::SetTimelockDelay(MIN_TIMELOCK_DELAY - 1),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_schedule_rejects_delay_above_max() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    RwaMarketplaceClient::new(&env, &contract_id).schedule_operation(
        &admin,
        &AdminAction::SetTimelockDelay(MAX_TIMELOCK_DELAY + 1),
    );
}

#[test]
fn test_timelocked_delay_change() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    let set_delay = AdminAction::SetTimelockDelay(MIN_TIMELOCK_DELAY);
    client.schedule_operation(&admin, &set_delay);
    env.ledger().set_timestamp(env.ledger().timestamp() + DEFAULT_TIMELOCK_DELAY);
    client.execute_operation(&admin, &set_delay);
    assert_eq!(client.get_timelock_delay(), MIN_TIMELOCK_DELAY);

    let pause = AdminAction::Pause;
    client.schedule_operation(&admin, &pause);
    let start = env.ledger().timestamp();
    env.ledger().set_timestamp(start + MIN_TIMELOCK_DELAY - 1);
    assert!(client.try_execute_operation(&admin, &pause).is_err());
    env.ledger().set_timestamp(start + MIN_TIMELOCK_DELAY);
    client.execute_operation(&admin, &pause);
    assert!(client.is_paused());
}

#[test]
fn test_execute_set_timelock_delay_requires_contract_admin() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    let attacker = Address::generate(&env);
    let action = AdminAction::SetTimelockDelay(MIN_TIMELOCK_DELAY);
    client.schedule_operation(&admin, &action);
    env.ledger().set_timestamp(env.ledger().timestamp() + DEFAULT_TIMELOCK_DELAY);
    env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "execute_operation",
            args: (attacker.clone(), action.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_execute_operation(&attacker, &action).is_err());
    assert_eq!(client.get_timelock_delay(), DEFAULT_TIMELOCK_DELAY);
}

#[test]
fn test_legacy_timelock_delay_fallback() {
    let env = Env::default();
    let contract_id = env.register(RwaMarketplace, ());
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    assert_eq!(client.get_timelock_delay(), DEFAULT_TIMELOCK_DELAY);
}

#[test]
fn test_timelock_schedule_event() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    client.schedule_operation(&admin, &AdminAction::Pause);
    assert!(client.try_execute_operation(&admin, &AdminAction::Pause).is_err());
}

#[test]
fn test_timelock_cancel_event() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    let action = AdminAction::Pause;
    client.schedule_operation(&admin, &action);
    client.cancel_operation(&admin, &action);
    assert!(client.try_execute_operation(&admin, &action).is_err());
}

#[test]
fn test_timelock_execute_event() {
    let (env, admin, contract_id) = setup(DEFAULT_TIMELOCK_DELAY);
    let client = RwaMarketplaceClient::new(&env, &contract_id);
    let action = AdminAction::Unpause;
    client.schedule_operation(&admin, &action);
    env.ledger().set_timestamp(env.ledger().timestamp() + DEFAULT_TIMELOCK_DELAY);
    client.execute_operation(&admin, &action);
    assert!(!client.is_paused());
}
