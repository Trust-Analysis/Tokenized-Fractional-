// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! # RWA Marketplace contract
//!
//! A single Soroban contract (`RwaMarketplace`) whose entry points are split
//! across domain modules (issue #1255). Each module holds one
//! `#[contractimpl] impl RwaMarketplace` block, so the exported interface is
//! the union of all modules and is unchanged by the split.
//!
//! ## Invariants enforced across modules
//!
//! * **Admin auth:** every state-changing admin entry point loads
//!   `DataKey::Admin` (or the role key via `internal::_require_role`) and calls
//!   `require_auth()` before touching storage.
//! * **Timelock:** `governance::execute_operation` only runs an `AdminAction`
//!   whose scheduled time has passed; the delay itself is bounded by
//!   [`MIN_TIMELOCK_DELAY`]..=[`MAX_TIMELOCK_DELAY`] (`internal::validate_timelock_delay`),
//!   and changing it is itself a timelocked `AdminAction::SetTimelockDelay`.
//!   Wasm upgrades go through `upgrade::schedule_upgrade` / `execute_upgrade`.
//! * **Pause / circuit breaker:** value-moving entry points in `sales`,
//!   `transfers`, `dividends` and `buybacks` check the global pause, the
//!   per-function pause flags (`FN_*` ids) and the circuit breaker via the
//!   shared guards in `internal`.
//! * **Checked arithmetic:** share/amount math uses the `checked_*` helpers,
//!   and the release profile sets `overflow-checks = true` (issue #1253), so
//!   any remaining overflow traps instead of wrapping.
//!
//! ## Public API
//!
//! | Module | Entry points |
//! | --- | --- |
//! | [`lifecycle`] | `init`, `set_nft_contract`, `get_nft_contract`, `set_metadata_uri`, `get_metadata_uri` |
//! | [`compliance`] | `get_lockup_period`, `get_unlock_at`, `add_to_whitelist`, `remove_from_whitelist`, `add_to_allowlist`, `remove_from_allowlist`, `set_allowlist_enabled`, `is_allowlist_enabled`, `is_whitelisted`, `add_to_whitelist_batch`, `remove_from_whitelist_batch`, `set_whitelist_expiry`, `set_whitelist_tier`, `get_whitelist_info` |
//! | [`sales`] | `buy_shares`, `add_payment_token`, `remove_payment_token`, `get_accepted_tokens`, `update_payment_token`, `get_payment_token`, `set_price`, `set_total_shares`, `update_price`, `increase_total_shares`, `set_max_shares_per_user`, `get_max_shares_per_user`, `set_purchase_limits`, `get_purchase_limits`, `set_purchase_limits_enabled`, `set_tier_limits`, `get_tier_limits`, `set_limit_exempt`, `is_limit_exempt`, `get_user_purchase_history`, `reset_user_purchase_limits`, `get_limit_violations`, `place_sell_order`, `cancel_sell_order`, `buy_from_order`, `get_sell_order`, `batch_buy_shares`, `get_batch_quote` |
//! | [`transfers`] | `set_transfer_fee`, `get_transfer_fee`, `approve`, `allowance`, `transfer_shares`, `transfer_shares_from`, `set_transfer_fee_config`, `get_transfer_fee_config`, `batch_transfer`, `set_transfer_restrictions`, `get_transfer_restrictions`, `remove_transfer_restrictions`, `request_transfer_approval`, `grant_transfer_approval`, `execute_approved_transfer`, `get_transfer_approval`, `add_to_transfer_whitelist`, `remove_from_transfer_whitelist`, `is_transfer_whitelisted_public`, `get_transfer_history`, `get_transfer_history_count` |
//! | [`dividends`] | `distribute_dividends`, `set_dividend_policy`, `set_dividend_reinvestment`, `claim_dividends`, `get_dividend_position`, `get_dividend_history`, `get_dividend_history_count`, `deposit_distribution`, `claim_distribution`, `get_pending_distribution`, `get_unclaimed_distribution`, `set_dividend_schedule`, `get_dividend_schedule`, `process_scheduled_dividend` |
//! | [`vesting`] | `buy_vested_shares`, `claim_vested_shares`, `get_vesting_schedules`, `get_claimable_vested_shares`, `get_locked_shares`, `get_vesting_summary`, `get_vesting_history` |
//! | [`buybacks`] | `buyback_shares`, `auto_buyback_config`, `process_auto_buyback`, `get_buyback_config`, `request_buyback`, `get_buyback_request` |
//! | [`governance`] | `is_paused`, `pause`, `unpause`, `set_pauser`, `set_treasury`, `set_metadata_manager`, `get_pauser`, `get_treasury`, `get_metadata_manager`, `is_closed`, `wind_down`, `burn_shares`, `is_delisted`, `delist_asset`, `emergency_withdraw`, `pause_function`, `unpause_function`, `is_function_paused`, `get_pause_flags`, `configure_circuit_breaker`, `trigger_circuit_breaker`, `reset_circuit_breaker`, `is_circuit_breaker_triggered`, `get_cb_trigger_count`, `set_recovery_enabled`, `create_state_snapshot`, `recover_from_snapshot`, `get_last_snapshot`, `get_timelock_delay`, `schedule_operation`, `cancel_operation`, `execute_operation` |
//! | [`upgrade`] | `schedule_upgrade`, `execute_upgrade`, `cancel_upgrade`, `set_upgrade_timelock`, `get_implementation_version`, `has_pending_upgrade`, `get_contract_metadata`, `get_admin`, `transfer_admin`, `accept_admin`, `get_pending_admin`, `is_initialized`, `upgrade` |
//! | [`analytics`] | `get_holders`, `get_shares`, `get_available_shares`, `get_total_shares`, `get_price` |
//! | [`oracle`] | `set_oracle`, `clear_oracle`, `get_oracle` |
//! | [`bridge`] | `lock_for_bridge`, `unlock_from_bridge`, `get_bridge_locked` |

#![no_std]
#[allow(unused_imports)]
use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, contractmeta, contracttype, token,
    Address, Bytes, BytesN, Env, String, Vec,
};

mod events;
mod internal;
mod types;

mod lifecycle;
mod compliance;
mod sales;
mod transfers;
mod dividends;
mod vesting;
mod buybacks;
mod governance;
mod upgrade;
mod analytics;
mod oracle;
mod bridge;

pub use events::*;
pub use governance::{AdminAction, TimelockDataKey, TimelockError};
#[allow(unused_imports)]
use internal::*;
pub use types::*;
pub use upgrade::EventContractUpgraded;

// ── SIP-4 / SEP-46 Contract Metadata ─────────────────────────────────
// Off-chain tools (explorers, wallets, indexers) read these entries from
// the Wasm custom section `contractmetav0` without executing the contract.
contractmeta!(key = "name", val = "RWA Marketplace");
contractmeta!(key = "version", val = "0.4.0");
contractmeta!(key = "description", val = "Tokenized Fractional RWA Marketplace");
contractmeta!(key = "sep", val = "41");

const DIVIDEND_TYPE_CASH: u32 = 0;
const DIVIDEND_TYPE_TOKEN_BASED: u32 = 1;
const DIVIDEND_WITHHOLDING_MAX_BPS: u32 = 10_000;
const MIN_TIMELOCK_DELAY: u64 = 86_400;
const MAX_TIMELOCK_DELAY: u64 = 2_592_000;
const DEFAULT_TIMELOCK_DELAY: u64 = 172_800;

/// Minimal interface for calling the deployed ShareCertificate NFT contract.
#[contractclient(name = "NftContractClient")]
pub trait NftContractInterface {
    fn mint_certificate(env: Env, to: Address) -> u32;
}

/// Issue #169 – Minimal oracle interface.
/// The oracle contract must expose a `get_price() -> i128` function
/// that returns the current asset price per share in the payment token's
/// smallest unit. This is intentionally minimal to support any Stellar-based
/// oracle that follows this convention.
#[contractclient(name = "OracleContractClient")]
pub trait OracleContractInterface {
    fn get_price(env: Env) -> i128;
}

#[contract]
pub struct RwaMarketplace;

const CONTRACT_VERSION_STRING: &str = "0.4.0";
const CONTRACT_SEMVER: SemVer = SemVer { major: 0, minor: 4, patch: 0 };

#[cfg(test)]
#[path = "tests/test.rs"]
mod test;
#[cfg(test)]
#[path = "tests/timelock_tests.rs"]
mod timelock_tests;
#[cfg(test)]
#[path = "tests/property_tests.rs"]
mod property_tests;
#[cfg(test)]
#[path = "tests/fuzz_fractional_math.rs"]
mod fuzz_fractional_math;
#[cfg(test)]
#[path = "tests/fuzz_order_book_transitions.rs"]
mod fuzz_order_book_transitions;
#[cfg(test)]
#[path = "tests/fuzz_dividend_distribution.rs"]
mod fuzz_dividend_distribution;
#[cfg(test)]
#[path = "tests/vesting_analytics_tests.rs"]
mod vesting_analytics_tests;
#[cfg(test)]
#[path = "tests/oracle_bridge_tests.rs"]
mod oracle_bridge_tests;
#[cfg(test)]
#[path = "tests/sip4_metadata_tests.rs"]
mod sip4_metadata_tests;
