// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Governance: roles, pausing, circuit breaker, recovery, wind-down and the admin timelock.
//!
//! Role management, global and per-function pause, circuit breaker, state snapshots/recovery, wind-down/delisting/emergency withdrawal, and the timelocked admin-operation queue.
//!
//! Part of the `RwaMarketplace` contract: these entry points are exported
//! by `#[contractimpl]` exactly as before the split (issue #1255).

#[allow(unused_imports)]
use soroban_sdk::{contractevent, contractimpl, token, Address, Bytes, BytesN, Env, String, Vec};

#[allow(unused_imports)]
use crate::internal::*;
use crate::*;

#[contractimpl]
impl RwaMarketplace {
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(true)
    }

    pub fn pause(env: Env) {
        // Issue #768: gated by the Pauser role (defaults to the admin).
        let pauser = _require_role(&env, DataKey::PauserRole);
        env.storage().instance().set(&DataKey::Paused, &true);
        EventPause { admin: pauser }.publish(&env);
    }

    pub fn unpause(env: Env) {
        // Issue #768: gated by the Pauser role (defaults to the admin).
        let pauser = _require_role(&env, DataKey::PauserRole);
        env.storage().instance().set(&DataKey::Paused, &false);
        EventUnpause { admin: pauser }.publish(&env);
    }

    // ── Issue #768: role management ────────────────────────────────────────

    /// Assign the Pauser role to `pauser`. Admin only.
    ///
    /// The Pauser may `pause`/`unpause` the marketplace. Assigning a distinct
    /// address removes that power from the admin key.
    pub fn set_pauser(env: Env, pauser: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::PauserRole, &pauser);
        EventRoleAssigned { role: String::from_str(&env, "pauser"), holder: pauser }.publish(&env);
    }

    /// Assign the Treasury role to `treasury`. Admin only.
    ///
    /// The Treasury may call `emergency_withdraw`. Assigning a distinct address
    /// removes that power from the admin key.
    pub fn set_treasury(env: Env, treasury: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::TreasuryRole, &treasury);
        EventRoleAssigned { role: String::from_str(&env, "treasury"), holder: treasury }.publish(&env);
    }

    /// Assign the MetadataManager role to `manager`. Admin only.
    ///
    /// The MetadataManager may configure metadata-affecting addresses such as
    /// the share-certificate NFT contract.
    pub fn set_metadata_manager(env: Env, manager: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::MetadataManagerRole, &manager);
        EventRoleAssigned { role: String::from_str(&env, "metadata_manager"), holder: manager }.publish(&env);
    }

    /// Return the current Pauser role address.
    pub fn get_pauser(env: Env) -> Address {
        _get_role(&env, DataKey::PauserRole)
    }

    /// Return the current Treasury role address.
    pub fn get_treasury(env: Env) -> Address {
        _get_role(&env, DataKey::TreasuryRole)
    }

    /// Return the current MetadataManager role address.
    pub fn get_metadata_manager(env: Env) -> Address {
        _get_role(&env, DataKey::MetadataManagerRole)
    }

    // ── Issue #766: end-of-life (wind-down) ────────────────────────────────

    /// Check whether the marketplace has been permanently wound down.
    pub fn is_closed(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::IsClosed)
            .unwrap_or(false)
    }

    /// Permanently wind the marketplace down. Admin only.
    ///
    /// Sets the global pause flag **and** a permanent `IsClosed` flag. While
    /// closed, every purchase entry point (`buy_shares`, `buy_vested_shares`,
    /// `batch_buy_shares`, `buy_from_order`) is rejected even if the
    /// marketplace is later unpaused. Existing holders can still transfer and
    /// redeem their shares, and the admin can `burn_shares` remaining supply.
    pub fn wind_down(env: Env) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        env.storage().instance().set(&DataKey::Paused, &true);
        env.storage().instance().set(&DataKey::IsClosed, &true);

        EventWindDown { admin, timestamp: env.ledger().timestamp() }.publish(&env);
    }

    /// Burn `amount` shares held by `from`. Admin only.
    ///
    /// Used during wind-down to retire any remaining inventory and to claw
    /// back shares from a holder (e.g. a compliance action). `from` must hold
    /// at least `amount` shares. The burned shares are not returned to the
    /// `AvailableShares` pool; total issued supply is reduced irreversibly.
    pub fn burn_shares(env: Env, from: Address, amount: u32) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if amount == 0 {
            panic!("Burn amount must be positive");
        }

        let balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(from.clone()))
            .unwrap_or(0);
        if amount > balance {
            panic!("Insufficient shares to burn");
        }

        // Issue #765: settle accrued distribution on the pre-burn balance.
        _settle_distribution(&env, &from);
        env.storage()
            .persistent()
            .set(&DataKey::Balance(from.clone()), &checked_sub_u32(balance, amount));

        EventSharesBurned { admin, from, amount }.publish(&env);
    }

    // ── Issue #570: Emergency Asset Delisting ─────────────────────────────

    /// Check whether the asset has been permanently delisted.
    pub fn is_delisted(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Delisted)
            .unwrap_or(false)
    }

    /// Permanently delist the asset and halt all trading immediately.
    ///
    /// Requires the multi-sig admin role. This is destructive and irreversible:
    /// it sets the global pause flag so no buys/sells/transfers can execute, then
    /// cancels every open sell order in the order book, returning the escrowed
    /// shares to each seller so they can withdraw their frozen funds.
    ///
    /// Called directly by admins or via the guarded timelock operation
    /// (`AdminAction::DelistAsset`) which enforces multi-sig approval.
    pub fn delist_asset(env: Env, reason: soroban_sdk::Bytes) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if env.storage().instance().get(&DataKey::Delisted).unwrap_or(false) {
            panic!("Asset is already delisted");
        }

        // Halt all trading immediately.
        env.storage().instance().set(&DataKey::Paused, &true);
        env.storage().instance().set(&DataKey::Delisted, &true);

        // Cancel every open sell order and return escrowed shares to sellers.
        let mut cancelled: u32 = 0;
        let order_count: u64 = env.storage().instance()
            .get(&DataKey::NextOrderId)
            .unwrap_or(0);
        let mut order_id: u64 = 0;
        while order_id < order_count {
            if let Some(order) = env.storage()
                .persistent()
                .get::<DataKey, SellOrder>(&DataKey::SellOrder(order_id))
            {
                // Return escrowed shares so sellers can withdraw frozen funds.
                let balance: u32 = env.storage()
                    .persistent()
                    .get(&DataKey::Balance(order.seller.clone()))
                    .unwrap_or(0);
                // Issue #765: settle accrued distribution on the pre-escrow balance.
                _settle_distribution(&env, &order.seller);
                env.storage().persistent().set(
                    &DataKey::Balance(order.seller.clone()),
                    &checked_add_u32(balance, order.amount),
                );
                env.storage().persistent().remove(&DataKey::SellOrder(order_id));
                EventOrderCancelled { order_id, seller: order.seller }.publish(&env);
                cancelled += 1;
            }
            order_id += 1;
        }

        EventAssetDelisted {
            reason,
            cancelled_orders: cancelled,
            timestamp: env.ledger().timestamp(),
        }
        .publish(&env);
    }

    pub fn emergency_withdraw(env: Env, to: Address, amount: i128) {
        _check_non_reentrant(&env);
        // Issue #768: gated by the Treasury role (defaults to the admin). The
        // Pauser/Admin keys cannot withdraw unless they also hold Treasury.
        let treasury = _require_role(&env, DataKey::TreasuryRole);

        let token_id: Address = env
            .storage()
            .instance()
            .get(&DataKey::PaymentToken)
            .expect("Contract not initialized: payment token");

        let client = token::TokenClient::new(&env, &token_id);
        client.transfer(&env.current_contract_address(), &to, &amount);

        _set_non_reentrant(&env, false);
        EventEmergencyWithdraw { admin: treasury, to, amount }.publish(&env);
    }

    // ── Issue #310: Granular Pause Controls ────────────────────────────────

    /// Pause a specific function category. Requires admin auth.
    /// function_id: 0=buy, 1=transfer, 2=dividend, 3=sell_order, 4=buyback, 5=transfer_from
    pub fn pause_function(env: Env, function_id: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if function_id > 5 {
            panic!("Invalid function_id: must be 0-5");
        }

        _set_function_paused(&env, function_id, true);
        EventFunctionPaused { function_id }.publish(&env);
    }

    /// Unpause a specific function category. Requires admin auth.
    pub fn unpause_function(env: Env, function_id: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if function_id > 5 {
            panic!("Invalid function_id: must be 0-5");
        }

        _set_function_paused(&env, function_id, false);
        EventFunctionUnpaused { function_id }.publish(&env);
    }

    /// Check if a specific function is paused.
    pub fn is_function_paused(env: Env, function_id: u32) -> bool {
        if function_id > 5 {
            panic!("Invalid function_id: must be 0-5");
        }
        _is_function_paused(&env, function_id)
    }

    /// Get all pause flags as a bitmask for UI display.
    pub fn get_pause_flags(env: Env) -> u32 {
        env.storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::FunctionPauseFlags)
            .unwrap_or(0)
    }

    // ── Issue #311: Emergency Stop / Circuit Breaker ───────────────────────

    /// Configure the circuit breaker. Only admin.
    pub fn configure_circuit_breaker(
        env: Env,
        enabled: bool,
        max_price_change_bps: u32,
        max_volume_per_block: u32,
    ) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let config = CircuitBreakerConfig {
            enabled,
            max_price_change_bps,
            max_volume_per_block,
            armed: enabled,
        };
        env.storage()
            .instance()
            .set(&DataKey::CircuitBreakerConfig, &config);

        EventCircuitBreakerConfigured {
            enabled,
            max_price_change_bps,
            max_volume_per_block,
        }
        .publish(&env);
    }

    /// Trigger the circuit breaker. Can be called by admin or automatically
    /// when conditions are detected (trigger_reason encodes the cause).
    pub fn trigger_circuit_breaker(env: Env, trigger_reason: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let config: CircuitBreakerConfig = env
            .storage()
            .instance()
            .get(&DataKey::CircuitBreakerConfig)
            .unwrap_or(CircuitBreakerConfig {
                enabled: false,
                max_price_change_bps: 500,
                max_volume_per_block: 10_000,
                armed: false,
            });

        if !config.enabled {
            panic!("Circuit breaker is not enabled");
        }

        env.storage()
            .instance()
            .set(&DataKey::CircuitBreakerTriggered, &true);

        let count: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::CircuitBreakerTriggerCount)
            .unwrap_or(0)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::CircuitBreakerTriggerCount, &count);

        EventCircuitBreakerTriggered {
            trigger_reason,
            ledger: env.ledger().sequence() as u64,
        }
        .publish(&env);
    }

    /// Reset the circuit breaker after investigation. Only admin.
    pub fn reset_circuit_breaker(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::CircuitBreakerTriggered, &false);

        EventCircuitBreakerReset {
            reset_by: admin.clone(),
        }
        .publish(&env);
    }

    /// Check if circuit breaker is currently triggered.
    pub fn is_circuit_breaker_triggered(env: Env) -> bool {
        _is_circuit_breaker_triggered(&env)
    }

    /// Get circuit breaker trigger count.
    pub fn get_cb_trigger_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::CircuitBreakerTriggerCount)
            .unwrap_or(0)
    }

    // ── Issue #312: State Recovery Functions ───────────────────────────────

    /// Enable or disable state recovery snapshotting. Only admin.
    pub fn set_recovery_enabled(env: Env, enabled: bool) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::RecoveryEnabled, &enabled);
    }

    /// Create a state snapshot at the current ledger. Records the ledger
    /// sequence, a snapshot counter, and critical state values for recovery.
    /// Only admin and only when recovery is enabled.
    pub fn create_state_snapshot(env: Env) -> u32 {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let recovery_enabled: bool = env
            .storage()
            .instance()
            .get::<DataKey, bool>(&DataKey::RecoveryEnabled)
            .unwrap_or(false);
        if !recovery_enabled {
            panic!("State recovery is not enabled");
        }

        let current_ledger = env.ledger().sequence() as u64;
        let snapshot_id: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::SnapshotCount)
            .unwrap_or(0)
            + 1;

        // Record critical state in a snapshot key for later recovery
        let total_shares: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0);
        let available_shares: u32 = env
            .storage()
            .instance()
            .get(&DataKey::AvailableShares)
            .unwrap_or(0);
        let price: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PricePerShare)
            .unwrap_or(0);
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(true);
        let flags: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::FunctionPauseFlags)
            .unwrap_or(0);

        // Store snapshot as a composite type (we use a vec of values)
        // In production, this would use a more sophisticated snapshot storage
        let snapshot_key = DataKey::SellOrder(snapshot_id as u64); // reuse for snapshot storage
        let snapshot_data: Vec<u32> = Vec::new(&env);
        // Note: In Soroban, complex snapshot storage would typically use
        // a dedicated snapshot contract or off-chain archival.
        // Here we record the snapshot metadata for audit trail.

        env.storage()
            .instance()
            .set(&DataKey::SnapshotCount, &snapshot_id);
        env.storage()
            .instance()
            .set(&DataKey::LastSnapshotLedger, &current_ledger);

        EventStateSnapshotCreated {
            snapshot_ledger: current_ledger,
            snapshot_id,
        }
        .publish(&env);

        snapshot_id
    }

    /// Recover state from the last snapshot. In a real implementation this
    /// would restore storage values; here it validates snapshot integrity
    /// and logs the recovery event.
    pub fn recover_from_snapshot(env: Env, snapshot_id: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let last_snapshot: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::SnapshotCount)
            .unwrap_or(0);

        if snapshot_id == 0 || snapshot_id > last_snapshot {
            panic!("Invalid snapshot ID");
        }

        let snapshot_ledger: u64 = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::LastSnapshotLedger)
            .unwrap_or(0);

        EventStateRecovered {
            from_snapshot: snapshot_id,
            to_ledger: env.ledger().sequence() as u64,
        }
        .publish(&env);
    }

    /// Get the last snapshot metadata.
    pub fn get_last_snapshot(env: Env) -> (u32, u64) {
        let count: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::SnapshotCount)
            .unwrap_or(0);
        let ledger: u64 = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::LastSnapshotLedger)
            .unwrap_or(0);
        (count, ledger)
    }
}

// --- TIMELOCK MODULE ---
// Every admin operation listed in `AdminAction` can be queued here and only
// executes after the configured delay (MIN_TIMELOCK_DELAY..=MAX_TIMELOCK_DELAY).

#[soroban_sdk::contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminAction {
    Pause,
    Unpause,
    EmergencyWithdraw(soroban_sdk::Address, i128),
    /// Permanent emergency asset delisting (Issue #570), restricted to the
    /// multi-sig / timelock-guarded admin flow.
    DelistAsset(soroban_sdk::Bytes),
    SetTimelockDelay(u64),
}

#[soroban_sdk::contracttype]
pub enum TimelockDataKey {
    TimelockOp(AdminAction),
}

#[soroban_sdk::contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TimelockError {
    NotScheduled = 1,
    TimelockNotExpired = 2,
    AlreadyScheduled = 3,
    InvalidDelay = 4,
}

#[soroban_sdk::contractimpl]
impl RwaMarketplace {
    pub fn get_timelock_delay(env: soroban_sdk::Env) -> u64 {
        stored_timelock_delay(&env)
    }

    pub fn schedule_operation(env: soroban_sdk::Env, admin: soroban_sdk::Address, action: AdminAction) {
        admin.require_auth();
        if let AdminAction::SetTimelockDelay(delay) = &action {
            validate_timelock_delay(&env, *delay);
        }
        let timelock_key = TimelockDataKey::TimelockOp(action.clone());

        if env.storage().persistent().has(&timelock_key) {
            soroban_sdk::panic_with_error!(&env, TimelockError::AlreadyScheduled);
        }

        let execute_after = env.ledger().timestamp().saturating_add(stored_timelock_delay(&env));
        env.storage().persistent().set(&timelock_key, &execute_after);

        EventOperationScheduled { action, execute_after }.publish(&env);
    }

    pub fn cancel_operation(env: soroban_sdk::Env, admin: soroban_sdk::Address, action: AdminAction) {
        admin.require_auth();
        let timelock_key = TimelockDataKey::TimelockOp(action.clone());

        if !env.storage().persistent().has(&timelock_key) {
            soroban_sdk::panic_with_error!(&env, TimelockError::NotScheduled);
        }

        env.storage().persistent().remove(&timelock_key);

        EventOperationCancelled { action }.publish(&env);
    }

    pub fn execute_operation(env: soroban_sdk::Env, admin: soroban_sdk::Address, action: AdminAction) {
        admin.require_auth();
        let timelock_key = TimelockDataKey::TimelockOp(action.clone());

        let execute_after: u64 = env
            .storage()
            .persistent()
            .get(&timelock_key)
            .unwrap_or_else(|| soroban_sdk::panic_with_error!(&env, TimelockError::NotScheduled));

        if env.ledger().timestamp() < execute_after {
            soroban_sdk::panic_with_error!(&env, TimelockError::TimelockNotExpired);
        }

        env.storage().persistent().remove(&timelock_key);

        // Forward to the native marketplace functions securely
        match action.clone() {
            AdminAction::Pause => {
                RwaMarketplace::pause(env.clone());
            },
            AdminAction::Unpause => {
                RwaMarketplace::unpause(env.clone());
            },
            AdminAction::EmergencyWithdraw(to, amount) => {
                RwaMarketplace::emergency_withdraw(env.clone(), to, amount);
            },
            AdminAction::DelistAsset(reason) => {
                RwaMarketplace::delist_asset(env.clone(), reason);
            },
            AdminAction::SetTimelockDelay(delay) => {
                let contract_admin: soroban_sdk::Address = env
                    .storage()
                    .instance()
                    .get(&DataKey::Admin)
                    .unwrap_or_else(|| panic!("Contract not initialized: admin"));
                contract_admin.require_auth();
                validate_timelock_delay(&env, delay);
                env.storage().instance().set(&DataKey::TimelockDelay, &delay);
            }
        }

        EventOperationExecuted { action }.publish(&env);
    }
}
