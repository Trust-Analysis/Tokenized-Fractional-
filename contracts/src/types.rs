// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Storage keys and persisted contract types.
//!
//! Re-exported from the crate root, so `rwa_marketplace::DataKey` etc. keep working.

#[allow(unused_imports)]
use soroban_sdk::{contracttype, Address, Bytes, BytesN, String, Vec};
#[allow(unused_imports)]
use crate::*;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Admin,
    /// Pending admin for two-step transfer (Issue #638).
    PendingAdmin,
    PaymentToken,
    PricePerShare,
    TotalShares,
    AvailableShares,
    Paused,
    /// Permanent delisting flag set by admins (Issue #570).
    Delisted,
    Balance(Address),
    VestingSchedules(Address),
    Holders,
    MetadataUri,
    DividendSchedule,
    DividendPolicy,
    DividendPosition(Address),
    DividendHistory,
    DividendHistoryCounter,
    LastDistribution,
    Whitelisted(Address),
    SellOrder(u64),
    NextOrderId,
    MaxSharesPerUser,
    /// Allowance(owner, spender) â†’ approved amount
    Allowance(Address, Address),
    BuybackConfig,
    BuybackBudget,
    LastBuyback,
    AcceptedTokens,
    /// Optional NFT contract address for minting share certificates on buy
    NftContract,
    /// Transfer fee configuration
    TransferFeeConfig,
    /// Transfer history index
    TransferHistoryIndex,
    /// Transfer history entry by index
    TransferHistory(u64),
    /// Transfer restrictions for address
    TransferRestrictions(Address),
    /// Pending transfer approvals
    PendingTransferApproval(u64),
    /// Next transfer approval ID
    NextTransferApprovalId,

    /// Vesting history entry by index
    VestingHistory(u64),
    /// Vesting history index counter
    VestingHistoryIndex,

    /// Reentrancy guard
    ReentrancyGuard,
    /// Compliance whitelist for transfers
    TransferWhitelist(Address),

    // ── Issue #494: additional storage keys used throughout the contract ──
    /// Contract metadata (name, version, description)
    ContractMetadata,
    /// Oracle contract address
    OracleAddress,
    /// Bridge-locked shares per user
    BridgeLocked(Address),
    /// Buyback request counter (auto-increment ID)
    BuybackRequestCounter,
    /// Individual buyback request by ID
    BuybackRequest(u64),
    /// Circuit breaker configuration
    CircuitBreakerConfig,
    /// Whether the circuit breaker has been triggered
    CircuitBreakerTriggered,
    /// Circuit breaker trigger count
    CircuitBreakerTriggerCount,
    /// Per-function pause flags bitmask
    FunctionPauseFlags,
    /// Contract implementation version
    ImplementationVersion,
    /// Last snapshot ledger sequence
    LastSnapshotLedger,
    /// Whether the buyer allowlist gate on `buy_shares` is enforced
    /// (Issue #700). Absent means enabled - see `_is_allowlist_enabled`.
    AllowlistEnabled,
    /// Address is exempt from purchase limits
    LimitExempt(Address),
    /// Limit violation count per address
    LimitViolations(Address),
    /// Pending upgrade configuration
    PendingUpgrade,
    /// Purchase limit configuration
    PurchaseLimitConfig,
    /// Recovery mode enabled flag
    RecoveryEnabled,
    /// Snapshot counter (auto-increment ID)
    SnapshotCount,
    /// Tier-specific limits (0=standard, 1=premium, 2=institutional)
    TierLimits(u32),
    /// Transfer fee in basis points
    TransferFeeBps,
    /// Transfer fee collector address
    TransferFeeCollector,
    /// Upgrade timelock in seconds
    UpgradeTimelock,
    /// User purchase history for limit tracking
    UserPurchaseHistory(Address),
    /// Whitelist expiry timestamp per address
    WhitelistExpiry(Address),
    /// Whitelist tier per address (0=standard, 1=premium, 2=institutional)
    WhitelistTier(u32),

    /// Issue #765: pull-based distribution accumulator, in token units per
    /// share scaled by `DIST_SCALE`.
    DistributionAcc,
    /// Issue #765: total deposited but not yet claimed distribution amount.
    DistributionUnclaimed,
    /// Issue #765: accumulator value recorded at the holder's last settle.
    DistributionSnapshot(Address),
    /// Issue #765: accrued but unclaimed distribution amount for a holder.
    DistributionPending(Address),
    /// Issue #1021: canonical income path. Withholding applied to the
    /// distribution accumulator, in basis points (0 = no withholding).
    DistributionWithholdingBps,
    /// Issue #1021: canonical income path. Token distributed by the
    /// accumulator (defaults to the payment token when unset).
    DistributionToken,
    /// Issue #1021: canonical income path. Number of distributions made.
    DistributionHistoryCounter,
    /// Issue #1021: canonical income path. Distribution history entry by id.
    DistributionHistory(u64),
    /// Issue #1021: canonical income path. Total amount withheld so far.
    DistributionWithheld,

    /// Issue #766: permanent wind-down (end-of-life) flag. Set by
    /// `wind_down()` together with `Paused`; once closed the marketplace
    /// can no longer be re-opened and every purchase path is rejected.
    IsClosed,
    /// Issue #767: global lock-up period in seconds applied to purchases.
    /// Absent or 0 means purchases are not subject to a lock-up.
    LockupPeriod,
    /// Issue #767: ledger timestamp at which `Address`'s balance becomes
    /// transferable/redeemable. Written on purchase while a lock-up is
    /// configured.
    UnlockAt(Address),
    /// Issue #768: address holding the Pauser role (pause/unpause).
    PauserRole,
    /// Issue #768: address holding the Treasury role (emergency withdrawals).
    TreasuryRole,
    /// Issue #768: address holding the MetadataManager role (NFT/metadata
    /// configuration).
    MetadataManagerRole,
    TimelockDelay,
}

#[contracttype]
#[derive(Clone)]
pub struct VestingSchedule {
    pub start: u64,
    pub cliff: u64,
    pub duration: u64,
    pub total_amount: u32,
    pub claimed_amount: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct VestingSummary {
    pub total_vested: u32,
    pub total_claimed: u32,
    pub total_locked: u32,
    pub claimable_now: u32,
    pub active_schedule_count: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct VestingClaimRecord {
    pub owner: Address,
    pub amount: u32,
    pub remaining_locked: u32,
    pub timestamp: u64,
}

/// Issue #769: structured semantic-version triple. Compared component-wise so
/// off-chain clients can enforce a minimum supported contract version without
/// parsing the human-readable `version` string.
#[contracttype]
#[derive(Clone)]
pub struct SemVer {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

/// SIP-4 contract metadata returned at runtime by get_contract_metadata()
#[contracttype]
#[derive(Clone)]
pub struct ContractMetadata {
    pub name: String,
    pub version: String,
    /// Issue #769: structured semantically-versioned contract version.
    pub contract_version: SemVer,
    pub description: String,
}

/// Issue #769: canonical contract version, kept in lock-step between the
/// human-readable `version` string, the structured `contract_version` triple
/// and the compile-time `contractmeta!` entry. Bump all three together.

#[contracttype]
#[derive(Clone)]
pub struct SellOrder {
    pub seller: Address,
    pub amount: u32,
    pub price_per_share: i128,
}

/// Issue #1021: canonical income-distribution record. Replaces the legacy
/// `DividendHistoryEntry`; both the accumulator path and any future income
/// source write through this single type.
#[contracttype]
#[derive(Clone)]
pub struct DistributionRecord {
    pub id: u64,
    pub timestamp: u64,
    pub total_amount: i128,
    pub holder_count: u32,
    pub withholding_bps: u32,
    pub payout_token: Address,
}

#[contracttype]
#[derive(Clone)]
pub struct DividendSchedule {
    pub amount_per_share: i128,
    pub interval: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct DividendPolicy {
    pub dividend_type: u32,
    pub payout_token: Address,
    pub withholding_bps: u32,
    pub reinvestment_enabled: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct DividendPosition {
    pub accrued_amount: i128,
    pub claimed_amount: i128,
    pub reinvestment_enabled: bool,
    pub last_update_ledger: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct DividendHistoryEntry {
    pub id: u64,
    pub timestamp: u64,
    pub total_amount: i128,
    pub holder_count: u32,
    pub withholding_bps: u32,
    pub payout_token: Address,
}

#[contracttype]
#[derive(Clone)]
pub struct AutoBuybackConfig {
    /// Minimum seconds that must elapse between auto-buyback executions.
    pub interval: u64,
    /// Maximum shares that can be bought back in a single auto-buyback call.
    pub max_amount: u32,
    /// Total token budget remaining for auto-buybacks.
    pub budget: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct TransferFeeConfig {
    /// Fee basis points (100 = 1%)
    pub fee_bps: u32,
    /// Fee recipient address
    pub fee_recipient: Address,
    /// Maximum fee in tokens
    pub max_fee: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct TransferHistoryEntry {
    pub from: Address,
    pub to: Address,
    pub amount: u32,
    pub timestamp: u64,
    pub fee_paid: i128,
    pub tx_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone)]
pub struct TransferRestriction {
    pub restricted_until: u64,
    pub max_transfer_amount: u32,
    pub requires_approval: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct TransferApproval {
    pub from: Address,
    pub to: Address,
    pub amount: u32,
    pub requested_at: u64,
    pub approved: bool,
}

/// Composite whitelist status returned by `get_whitelist_info`.
#[contracttype]
#[derive(Clone)]
pub struct WhitelistInfo {
    pub whitelisted: bool,
    pub expiry: u64,
    pub tier: u32,
}

// ── Issue #494: Additional struct definitions for missing DataKey variants ──

#[contracttype]
#[derive(Clone)]
pub struct CircuitBreakerConfig {
    pub enabled: bool,
    pub max_price_change_bps: u32,
    pub max_volume_per_block: u64,
    pub armed: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct UpgradeConfig {
    pub new_wasm_hash: soroban_sdk::BytesN<32>,
    pub scheduled_ledger: u64,
    pub proposer: Address,
}

#[contracttype]
#[derive(Clone)]
pub struct BuybackRequest {
    pub request_id: u64,
    pub seller: Address,
    pub amount: u32,
    pub requested_price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct PurchaseLimitConfig {
    pub max_shares_per_user: u32,
    pub max_value_per_user: i128,
    pub daily_shares_limit: u32,
    pub daily_value_limit: i128,
    pub weekly_shares_limit: u32,
    pub weekly_value_limit: i128,
    pub monthly_shares_limit: u32,
    pub monthly_value_limit: i128,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct TierLimits {
    pub max_shares: u32,
    pub max_value: i128,
    pub daily_shares_multiplier: u32,
    pub daily_value_multiplier: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct UserPurchaseHistory {
    pub last_purchase_time: u64,
    pub daily_shares: u32,
    pub daily_value: i128,
    pub day_start: u64,
    pub weekly_shares: u32,
    pub weekly_value: i128,
    pub week_start: u64,
    pub monthly_shares: u32,
    pub monthly_value: i128,
    pub month_start: u64,
}
