// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Contract events.
//!
//! Re-exported from the crate root.

#[allow(unused_imports)]
use soroban_sdk::{contractevent, contracttype, Address, Bytes, BytesN, String, Vec};
#[allow(unused_imports)]
use crate::*;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EventTopics {
    Vault,
    Mint,
    Burn,
    Transfer,
    Dividend,
    Buyback,
    Admin,
}

#[contractevent(data_format = "vec")]
pub struct EventBuybackShares {
    pub caller: Address,
    pub seller: Address,
    pub amount: u32,
    pub total_cost: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventAutoBuybackConfig {
    interval: u64,
    max_amount: u32,
    budget: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventAddPaymentToken {
    token: Address,
}

#[contractevent(data_format = "vec")]
pub struct EventRemovePaymentToken {
    token: Address,
}

/// Issue #679: emitted whenever the default payment token is migrated.
#[contractevent(data_format = "vec")]
pub struct EventUpdatePaymentToken {
    pub admin: Address,
    pub old_payment_token: Address,
    pub new_payment_token: Address,
}

/// Issue #765: emitted when income is deposited for pro-rata distribution.
#[contractevent(data_format = "vec")]
pub struct EventDistributionDeposited {
    pub admin: Address,
    pub token: Address,
    pub amount: i128,
    pub issued_shares: u32,
}

/// Issue #765: emitted when a holder claims their accrued distribution.
#[contractevent(data_format = "vec")]
pub struct EventDistributionClaimed {
    pub holder: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventOrderPlaced {
    order_id: u64,
    seller: Address,
    amount: u32,
    price_per_share: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventOrderCancelled {
    order_id: u64,
    seller: Address,
}

#[contractevent(data_format = "vec")]
pub struct EventOrderFilled {
    order_id: u64,
    buyer: Address,
    amount: u32,
    total_cost: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventInit {
    admin: Address,
    payment_token: Address,
    price: i128,
    total_shares: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventOperationScheduled {
    action: AdminAction,
    execute_after: u64,
}

#[contractevent(data_format = "vec")]
pub struct EventOperationCancelled {
    action: AdminAction,
}

#[contractevent(data_format = "vec")]
pub struct EventOperationExecuted {
    action: AdminAction,
}

#[contractevent(data_format = "vec")]
pub struct EventBuyShares {
    pub caller: Address,
    pub buyer: Address,
    pub shares: u32,
    pub total_cost: i128,
    pub price: i128,
}

/// Emitted when an admin enables or disables the buyer allowlist gate on
/// `buy_shares` (Issue #700). Off-chain indexers should treat `enabled =
/// false` as the signal that the deployment is permissionless.
#[contractevent(data_format = "vec")]
pub struct EventAllowlistSet {
    pub enabled: bool,
}

#[contractevent(data_format = "vec")]
pub struct EventPause {
    pub admin: Address,
}

#[contractevent(data_format = "vec")]
pub struct EventUnpause {
    pub admin: Address,
}

/// Emitted when an asset is permanently delisted by the multi-sig admin role
/// (Issue #570). Carries the number of open sell orders that were cancelled
/// so off-chain indexers can reconcile the order book.
#[contractevent(data_format = "vec")]
pub struct EventAssetDelisted {
    pub reason: soroban_sdk::Bytes,
    pub cancelled_orders: u32,
    pub timestamp: u64,
}

#[contractevent(data_format = "vec")]
pub struct EventEmergencyWithdraw {
    pub admin: Address,
    pub to: Address,
    pub amount: i128,
}

/// Emitted when an admin assigns one of the duty-separated roles (Issue #768).
#[contractevent(data_format = "vec")]
pub struct EventRoleAssigned {
    pub role: String,
    pub holder: Address,
}

/// Emitted when the marketplace is permanently wound down (Issue #766).
#[contractevent(data_format = "vec")]
pub struct EventWindDown {
    pub admin: Address,
    pub timestamp: u64,
}

/// Emitted when shares are burned by the admin (Issue #766).
#[contractevent(data_format = "vec")]
pub struct EventSharesBurned {
    pub admin: Address,
    pub from: Address,
    pub amount: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventSetDividendSchedule {
    amount_per_share: i128,
    interval: u64,
}

#[contractevent(data_format = "vec")]
pub struct EventScheduledDividend {
    total_amount: i128,
    holder_count: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventDistributeDividends {
    token: Address,
    total_amount: i128,
    holder_count: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventDividendPolicySet {
    dividend_type: u32,
    payout_token: Address,
    withholding_bps: u32,
    reinvestment_enabled: bool,
}

#[contractevent(data_format = "vec")]
pub struct EventDividendAccrued {
    holder: Address,
    amount: i128,
    payout_token: Address,
}

#[contractevent(data_format = "vec")]
pub struct EventDividendClaimed {
    holder: Address,
    amount: i128,
    reinvestment_enabled: bool,
}

#[contractevent(data_format = "vec")]
pub struct EventDividendHistoryRecorded {
    id: u64,
    total_amount: i128,
    holder_count: u32,
    withholding_bps: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventSetPrice {
    old_price: i128,
    new_price: i128,
}

/// Emitted when an admin initiates a two-step transfer (Issue #638).
#[contractevent(data_format = "vec")]
pub struct EventAdminTransferInitiated {
    pub current_admin: Address,
    pub pending_admin: Address,
}

#[contractevent(data_format = "vec")]
pub struct EventSetTotalShares {
    old_total: u32,
    new_total: u32,
}

/// Issue #702 - emitted when the admin corrects the price that was mis-keyed at
/// deployment. `set_price` emits `EventSetPrice`; this event is reserved for the
/// pause-gated `update_price` correction path so indexers can tell a routine
/// re-pricing apart from a deployment-correction without inspecting transactions.
#[contractevent(data_format = "vec")]
pub struct EventUpdatePrice {
    old_price: i128,
    new_price: i128,
}

/// Issue #702 - emitted when the admin adds supply for a follow-on offering of
/// the same underlying asset via the pause-gated `increase_total_shares`.
/// `additional` is repeated alongside the resulting totals so an indexer never
/// has to derive the delta.
#[contractevent(data_format = "vec")]
pub struct EventIncreaseTotalShares {
    old_total: u32,
    additional: u32,
    new_total: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventSetMaxSharesPerUser {
    old_max: u32,
    new_max: u32,
}

// ── Issue #274: Purchase Limit Events ────────────────────────────────────────

#[contractevent(data_format = "vec")]
pub struct EventPurchaseLimitConfigSet {
    enabled: bool,
    max_shares: u32,
    max_value: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventLimitViolation {
    user: Address,
    limit_type: u32,
    attempted_value: i128,
    limit_value: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventLimitExemptSet {
    address: Address,
    exempt: bool,
}

#[contractevent(data_format = "vec")]
pub struct EventTierLimitsSet {
    tier: u32,
    max_shares: u32,
    max_value: i128,
}

#[contractevent(data_format = "vec")]
pub struct EventUserPurchaseReset {
    address: Address,
    period: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventTransfer {
    pub caller: Address,
    pub from: Address,
    pub to: Address,
    pub amount: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventApproval {
    owner: Address,
    spender: Address,
    amount: u32,
}

// ── Vesting Events ────────────────────────────────────────────────────────

#[contractevent(data_format = "vec")]
pub struct EventVestingScheduleCreated {
    pub owner: Address,
    pub total_amount: u32,
    pub duration: u64,
    pub cliff: u64,
    pub start: u64,
}

#[contractevent(data_format = "vec")]
pub struct EventVestingSharesClaimed {
    pub owner: Address,
    pub amount: u32,
    pub remaining_locked: u32,
}

#[contractevent(data_format = "vec")]
pub struct EventVestingAccelerated {
    pub owner: Address,
    pub additional_vested: u32,
}
