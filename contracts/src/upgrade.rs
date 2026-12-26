// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Upgrades & admin handover.
//!
//! Timelocked Wasm upgrades, contract metadata (SIP-4) and two-step admin transfer.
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
    // ── Issue #309: Upgradeable Proxy Pattern ──────────────────────────────

    /// Schedule an upgrade to a new implementation Wasm. Requires admin auth.
    /// The upgrade can only execute after the timelock period has elapsed.
    pub fn schedule_upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let timelock: u64 = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::UpgradeTimelock)
            .unwrap_or(100); // default ~100 ledgers

        let current_ledger = env.ledger().sequence() as u64;
        let execute_after = current_ledger + timelock;

        let config = UpgradeConfig {
            new_wasm_hash: new_wasm_hash.clone(),
            scheduled_ledger: execute_after,
            proposer: admin.clone(),
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &config);

        EventUpgradeScheduled {
            new_wasm_hash,
            execute_after,
            proposer: admin,
        }
        .publish(&env);
    }

    /// Execute a previously scheduled upgrade. Can only be called after the
    /// timelock has elapsed. In a real proxy setup this would call
    /// `env.deployer().update_current_contract_wasm()`.
    pub fn execute_upgrade(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let config: UpgradeConfig = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .expect("No pending upgrade");

        let current_ledger = env.ledger().sequence() as u64;
        if current_ledger < config.scheduled_ledger {
            panic!(
                "Upgrade timelock not yet elapsed: can execute after ledger {}",
                config.scheduled_ledger
            );
        }

        let old_version: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::ImplementationVersion)
            .unwrap_or(1);
        let new_version = old_version + 1;

        env.storage()
            .instance()
            .set(&DataKey::ImplementationVersion, &new_version);
        env.storage()
            .instance()
            .remove(&DataKey::PendingUpgrade);

        EventUpgradeExecuted {
            old_version,
            new_version,
        }
        .publish(&env);
    }

    /// Cancel a pending upgrade. Only admin can call.
    pub fn cancel_upgrade(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let config: UpgradeConfig = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .expect("No pending upgrade to cancel");

        let wasm_hash = config.new_wasm_hash.clone();
        env.storage()
            .instance()
            .remove(&DataKey::PendingUpgrade);

        EventUpgradeCancelled { new_wasm_hash: wasm_hash }.publish(&env);
    }

    /// Set the upgrade timelock in ledger sequences. Only admin.
    pub fn set_upgrade_timelock(env: Env, timelock: u64) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if timelock == 0 {
            panic!("Timelock must be greater than zero");
        }
        env.storage()
            .instance()
            .set(&DataKey::UpgradeTimelock, &timelock);
    }

    /// Get the current implementation version.
    pub fn get_implementation_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::ImplementationVersion)
            .unwrap_or(1)
    }

    /// Check if there is a pending upgrade.
    pub fn has_pending_upgrade(env: Env) -> bool {
        env.storage()
            .instance()
            .has(&DataKey::PendingUpgrade)
    }
}

// ====================== CONTRACT UPGRADEABILITY (#6) ======================

#[contractevent(data_format = "vec")]
pub struct EventContractUpgraded {
    pub new_wasm_hash: BytesN<32>,
}

#[contractimpl]
impl RwaMarketplace {

    /// Return the contract metadata (SIP-4/SEP-46).
    /// Panics if the contract is not initialized.
    pub fn get_contract_metadata(env: Env) -> ContractMetadata {
        env.storage()
            .instance()
            .get(&DataKey::ContractMetadata)
            .expect("Contract not initialized")
    }

    /// Return the admin address. Panics if the contract is not initialized.
    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin")
    }

    // ── Issue #638: Two-step admin transfer ──────────────────────────────

    /// Initiate admin transfer by proposing `new_admin`.
    /// Only the current admin can call this. The transfer is not complete
    /// until `new_admin` calls `accept_admin()`.
    pub fn transfer_admin(env: Env, new_admin: Address) {
        let admin: Address = env.storage().instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().instance().set(&DataKey::PendingAdmin, &new_admin);
        EventAdminTransferInitiated { current_admin: admin, pending_admin: new_admin }.publish(&env);
    }

    /// Complete the admin transfer. Only the pending admin can call this.
    /// After acceptance, the old admin loses all admin privileges and the
    /// pending admin becomes the new admin.
    pub fn accept_admin(env: Env) {
        let pending: Address = env.storage().instance()
            .get::<DataKey, Address>(&DataKey::PendingAdmin)
            .expect("No pending admin transfer");
        pending.require_auth();
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);
    }

    /// Return the pending admin address, if any.
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    /// Return whether the contract has been initialized.
    pub fn is_initialized(env: Env) -> bool {
        env.storage().instance().has(&DataKey::Admin)
    }

    /// Upgrade the smart contract to a new version.
    /// Only the admin can call this function.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env.storage().instance()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");

        admin.require_auth();

        env.deployer().update_current_contract_wasm(new_wasm_hash.clone());

        EventContractUpgraded { new_wasm_hash }.publish(&env);
    }
}
