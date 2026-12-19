// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

//! Transfers: share movements, fees, restrictions and approvals.
//!
//! Holder-to-holder transfers, allowances, transfer fees, restrictions, approval workflow and transfer history.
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
    // ── Issue #263: Transfer fee configuration ─────────────────────────

    /// Configure the transfer fee in basis points and the collector address. Admin only.
    /// E.g. `fee_bps` = 30 means 0.30% fee on each `transfer_shares_from`.
    /// Set `fee_bps` = 0 to disable the transfer fee.
    pub fn set_transfer_fee(env: Env, fee_bps: u32, collector: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if fee_bps > 1000 {
            panic!("Transfer fee cannot exceed 10% (1000 bps)");
        }

        env.storage().instance().set(&DataKey::TransferFeeBps, &fee_bps);
        env.storage().instance().set(&DataKey::TransferFeeCollector, &collector);

        EventTransferFeeConfig { fee_bps, collector }.publish(&env);
    }

    /// Return the configured transfer fee in basis points and the collector address.
    pub fn get_transfer_fee(env: Env) -> (u32, Option<Address>) {
        let fee_bps: u32 = env
            .storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::TransferFeeBps)
            .unwrap_or(0);
        let collector: Option<Address> = env
            .storage()
            .instance()
            .get(&DataKey::TransferFeeCollector);
        (fee_bps, collector)
    }

    // ── Share Transfer (secondary market) ──────────────────────────────────

    /// Approve `spender` to transfer up to `amount` of the caller's shares.
    pub fn approve(env: Env, owner: Address, spender: Address, amount: u32) {
        owner.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Allowance(owner.clone(), spender.clone()), &amount);
        EventApproval { owner, spender, amount }.publish(&env);
    }

    /// Return how many shares `spender` is allowed to transfer on behalf of `owner`.
    pub fn allowance(env: Env, owner: Address, spender: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::Allowance(owner, spender))
            .unwrap_or(0)
    }

    /// Transfer `amount` shares from caller to `to`. Requires caller auth.
    /// Includes transfer restrictions, fee calculation, and history tracking.
    pub fn transfer_shares(env: Env, from: Address, to: Address, amount: u32) {
        reentrancy_guard_enter(&env);
        from.require_auth();

        // Re-entrancy guard: protect balance updates
        _check_non_reentrant(&env);

        // Global pause check
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            _set_non_reentrant(&env, false);
            panic!("Marketplace is paused");
        }

        // Issue #310: Check granular pause for transfers
        if _is_function_paused(&env, FN_TRANSFER) {
            _set_non_reentrant(&env, false);
            panic!("Transfers are currently paused");
        }

        // Issue #311: Check circuit breaker
        _require_circuit_breaker_clear(&env);

        if amount == 0 {
            _set_non_reentrant(&env, false);
            panic!("Transfer amount must be positive");
        }

        // Check whitelist compliance
        if !Self::is_whitelisted(env.clone(), from.clone()) || !Self::is_whitelisted(env.clone(), to.clone()) {
            panic!("Both parties must be whitelisted for transfers");
        }

        // Check transfer whitelist
        if !is_transfer_whitelisted(&env, &from) || !is_transfer_whitelisted(&env, &to) {
            panic!("Transfer not allowed for one or both parties");
        }

        // Check vesting restrictions
        check_vesting_restrictions(&env, &from, amount);

        // Issue #767: locked-up balances cannot be transferred.
        _require_unlocked(&env, &from);

        // Check transfer restrictions
        check_transfer_restrictions(&env, &from, amount);

        let from_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(from.clone()))
            .unwrap_or(0);

        if amount > from_balance {
            _set_non_reentrant(&env, false);
            panic!("Insufficient shares to transfer");
        }

        let to_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(to.clone()))
            .unwrap_or(0);

        // Calculate and collect transfer fee
        let price: i128 = env.storage().instance().get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");
        let fee = calculate_transfer_fee(&env, amount, price);

        if fee > 0 {
            if let Some(config) = env.storage().instance().get::<DataKey, TransferFeeConfig>(&DataKey::TransferFeeConfig) {
                let token_id: Address = env.storage().instance().get(&DataKey::PaymentToken)
                    .expect("Contract not initialized: payment token");
                let client = token::TokenClient::new(&env, &token_id);
                client.transfer(&from, &config.fee_recipient, &fee);
            }
        }

        // Issue #765: settle accrued distribution on both sides while the
        // old balances are still in place (claim-after-transfer correctness).
        _settle_distribution(&env, &from);
        _settle_distribution(&env, &to);

        env.storage()
            .persistent()
            .set(&DataKey::Balance(from.clone()), &checked_sub_u32(from_balance, amount));
        env.storage()
            .persistent()
            .set(&DataKey::Balance(to.clone()), &checked_add_u32(to_balance, amount));

        Self::register_holder(&env, to.clone());

        // Record transfer history
        let tx_hash: BytesN<32> = BytesN::from_array(&env, &[0; 32]); // Placeholder for actual tx hash
        record_transfer_history(&env, from.clone(), to.clone(), amount, fee, tx_hash);

        EventTransfer { caller: from.clone(), from, to, amount }.publish(&env);
        reentrancy_guard_exit(&env);
    }

    /// Transfer `amount` shares from `from` to `to` using an allowance. Requires spender auth.
    /// Includes transfer restrictions, fee calculation, and history tracking.
    pub fn transfer_shares_from(env: Env, spender: Address, from: Address, to: Address, amount: u32) {
        reentrancy_guard_enter(&env);
        spender.require_auth();

        // Re-entrancy guard
        _check_non_reentrant(&env);

        // Issue #310: Check granular pause for transfer_from
        if _is_function_paused(&env, FN_TRANSFER_FROM) {
            _set_non_reentrant(&env, false);
            panic!("Transfers via allowance are currently paused");
        }

        // Issue #311: Check circuit breaker
        _require_circuit_breaker_clear(&env);

        if amount == 0 {
            _set_non_reentrant(&env, false);
            panic!("Transfer amount must be positive");
        }

        // Issue #270: Validate recipient is whitelisted
        _validate_whitelist(&env, &to);

        let allowance_key = DataKey::Allowance(from.clone(), spender.clone());
        let current_allowance: u32 = env
            .storage()
            .persistent()
            .get(&allowance_key)
            .unwrap_or(0);

        if amount > current_allowance {
            _set_non_reentrant(&env, false);
            panic!("Transfer amount exceeds allowance");
        }

        // Check whitelist compliance
        if !Self::is_whitelisted(env.clone(), from.clone()) || !Self::is_whitelisted(env.clone(), to.clone()) {
            panic!("Both parties must be whitelisted for transfers");
        }

        // Check transfer whitelist
        if !is_transfer_whitelisted(&env, &from) || !is_transfer_whitelisted(&env, &to) {
            panic!("Transfer not allowed for one or both parties");
        }

        // Check vesting restrictions
        check_vesting_restrictions(&env, &from, amount);

        // Issue #767: locked-up balances cannot be transferred.
        _require_unlocked(&env, &from);

        // Check transfer restrictions
        check_transfer_restrictions(&env, &from, amount);

        let from_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(from.clone()))
            .unwrap_or(0);

        if amount > from_balance {
            _set_non_reentrant(&env, false);
            panic!("Insufficient shares to transfer");
        }

        let to_balance: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(to.clone()))
            .unwrap_or(0);

        // Calculate and collect transfer fee
        let price: i128 = env.storage().instance().get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");
        let fee = calculate_transfer_fee(&env, amount, price);

        if fee > 0 {
            if let Some(config) = env.storage().instance().get::<DataKey, TransferFeeConfig>(&DataKey::TransferFeeConfig) {
                let token_id: Address = env.storage().instance().get(&DataKey::PaymentToken)
                    .expect("Contract not initialized: payment token");
                let client = token::TokenClient::new(&env, &token_id);
                client.transfer(&from, &config.fee_recipient, &fee);
            }
        }

        // Deduct allowance
        env.storage()
            .persistent()
            .set(&allowance_key, &checked_sub_u32(current_allowance, amount));

        // Issue #765: settle accrued distribution on both sides before the
        // balances change.
        _settle_distribution(&env, &from);
        _settle_distribution(&env, &to);

        env.storage()
            .persistent()
            .set(&DataKey::Balance(from.clone()), &checked_sub_u32(from_balance, amount));
        env.storage()
            .persistent()
            .set(&DataKey::Balance(to.clone()), &checked_add_u32(to_balance, amount));

        Self::register_holder(&env, to.clone());

        // Record transfer history
        let tx_hash: BytesN<32> = BytesN::from_array(&env, &[0; 32]); // Placeholder for actual tx hash
        record_transfer_history(&env, from.clone(), to.clone(), amount, fee, tx_hash);

        EventTransfer { caller: spender.clone(), from, to, amount }.publish(&env);
        reentrancy_guard_exit(&env);
    }

    // ── Secure Transfer Functions ───────────────────────────────────────────

    /// Set transfer fee configuration. Admin only.
    pub fn set_transfer_fee_config(env: Env, fee_bps: u32, fee_recipient: Address, max_fee: i128) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        if fee_bps > 10000 {
            panic!("Fee basis points cannot exceed 10000 (100%)");
        }
        if max_fee < 0 {
            panic!("Max fee cannot be negative");
        }

        let config = TransferFeeConfig { fee_bps, fee_recipient: fee_recipient.clone(), max_fee };
        env.storage().instance().set(&DataKey::TransferFeeConfig, &config);
    }

    /// Get current transfer fee configuration.
    pub fn get_transfer_fee_config(env: Env) -> Option<TransferFeeConfig> {
        env.storage().instance().get(&DataKey::TransferFeeConfig)
    }

    /// Batch transfer shares to multiple recipients. Requires from auth.
    pub fn batch_transfer(env: Env, from: Address, recipients: Vec<Address>, amounts: Vec<u32>) {
        reentrancy_guard_enter(&env);
        from.require_auth();

        if recipients.is_empty() {
            panic!("Recipients list cannot be empty");
        }
        if recipients.len() != amounts.len() {
            panic!("Recipients and amounts must have the same length");
        }

        // Check whitelist compliance for sender
        if !Self::is_whitelisted(env.clone(), from.clone()) {
            panic!("Sender must be whitelisted for transfers");
        }

        let from_balance: u32 = env.storage().persistent().get(&DataKey::Balance(from.clone())).unwrap_or(0);
        let mut total_amount: u32 = 0;

        // Calculate total amount and validate each transfer
        for i in 0..recipients.len() {
            let amount = amounts.get(i).unwrap();
            let recipient = recipients.get(i).unwrap();

            if amount == 0 {
                panic!("Transfer amount must be positive");
            }

            // Check whitelist compliance for recipient
            if !Self::is_whitelisted(env.clone(), recipient.clone()) {
                panic!("Recipient must be whitelisted for transfers");
            }

            // Check transfer whitelist
            if !is_transfer_whitelisted(&env, &recipient) {
                panic!("Transfer not allowed for recipient");
            }

            total_amount = checked_add_u32(total_amount, amount);
        }

        if total_amount > from_balance {
            panic!("Insufficient shares for batch transfer");
        }

        // Check vesting restrictions
        check_vesting_restrictions(&env, &from, total_amount);

        // Issue #767: a locked-up sender cannot move shares.
        _require_unlocked(&env, &from);

        // Check transfer restrictions
        check_transfer_restrictions(&env, &from, total_amount);

        let price: i128 = env.storage().instance().get(&DataKey::PricePerShare)
            .expect("Contract not initialized: price");
        let mut total_fee: i128 = 0;

        // Execute transfers
        for i in 0..recipients.len() {
            let amount = amounts.get(i).unwrap();
            let recipient = recipients.get(i).unwrap();

            let to_balance: u32 = env.storage().persistent().get(&DataKey::Balance(recipient.clone())).unwrap_or(0);
            // Issue #765: settle the recipient's accrued distribution on the
            // balance they held before this credit.
            _settle_distribution(&env, &recipient);
            env.storage().persistent().set(&DataKey::Balance(recipient.clone()), &checked_add_u32(to_balance, amount));
            Self::register_holder(&env, recipient.clone());

            // Calculate fee for this transfer
            let fee = calculate_transfer_fee(&env, amount, price);
            total_fee = checked_add_i128(total_fee, fee);

            // Record individual transfer history
            let tx_hash: BytesN<32> = BytesN::from_array(&env, &[0; 32]);
            record_transfer_history(&env, from.clone(), recipient.clone(), amount, fee, tx_hash);

            EventTransfer { caller: from.clone(), from: from.clone(), to: recipient.clone(), amount }.publish(&env);
        }

        // Deduct from sender balance
        // Issue #765: settle the sender's accrued distribution first.
        _settle_distribution(&env, &from);
        env.storage().persistent().set(&DataKey::Balance(from.clone()), &checked_sub_u32(from_balance, total_amount));

        // Collect total fee
        if total_fee > 0 {
            if let Some(config) = env.storage().instance().get::<DataKey, TransferFeeConfig>(&DataKey::TransferFeeConfig) {
                let token_id: Address = env.storage().instance().get(&DataKey::PaymentToken)
                    .expect("Contract not initialized: payment token");
                let client = token::TokenClient::new(&env, &token_id);
                client.transfer(&from, &config.fee_recipient, &total_fee);
            }
        }

        reentrancy_guard_exit(&env);
    }

    /// Set transfer restrictions for an address. Admin only.
    pub fn set_transfer_restrictions(env: Env, address: Address, restricted_until: u64, max_transfer_amount: u32, requires_approval: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let restriction = TransferRestriction { restricted_until, max_transfer_amount, requires_approval };
        env.storage().persistent().set(&DataKey::TransferRestrictions(address.clone()), &restriction);
    }

    /// Get transfer restrictions for an address.
    pub fn get_transfer_restrictions(env: Env, address: Address) -> Option<TransferRestriction> {
        env.storage().persistent().get(&DataKey::TransferRestrictions(address))
    }

    /// Remove transfer restrictions for an address. Admin only.
    pub fn remove_transfer_restrictions(env: Env, address: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        env.storage().persistent().remove(&DataKey::TransferRestrictions(address));
    }

    /// Request approval for a transfer that requires it.
    pub fn request_transfer_approval(env: Env, from: Address, to: Address, amount: u32) -> u64 {
        from.require_auth();

        let approval_id: u64 = env.storage().instance().get(&DataKey::NextTransferApprovalId).unwrap_or(0);
        let next_id = approval_id + 1;
        env.storage().instance().set(&DataKey::NextTransferApprovalId, &next_id);

        let approval = TransferApproval {
            from: from.clone(),
            to: to.clone(),
            amount,
            requested_at: env.ledger().timestamp(),
            approved: false,
        };

        env.storage().persistent().set(&DataKey::PendingTransferApproval(approval_id), &approval);

        approval_id
    }

    /// Grant or deny a transfer approval. Admin only.
    pub fn grant_transfer_approval(env: Env, approval_id: u64, approved: bool) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();

        let mut approval: TransferApproval = env.storage().persistent()
            .get(&DataKey::PendingTransferApproval(approval_id))
            .unwrap_or_else(|| panic!("Approval not found"));

        approval.approved = approved;
        env.storage().persistent().set(&DataKey::PendingTransferApproval(approval_id), &approval);
    }

    /// Execute a transfer that has been approved.
    pub fn execute_approved_transfer(env: Env, approval_id: u64) {
        let approval: TransferApproval = env.storage().persistent()
            .get(&DataKey::PendingTransferApproval(approval_id))
            .unwrap_or_else(|| panic!("Approval not found"));

        if !approval.approved {
            panic!("Transfer has not been approved");
        }

        // Execute the transfer
        Self::transfer_shares(env.clone(), approval.from, approval.to, approval.amount);

        // Remove the approval after execution
        env.storage().persistent().remove(&DataKey::PendingTransferApproval(approval_id));
    }

    /// Get a pending transfer approval by ID.
    pub fn get_transfer_approval(env: Env, approval_id: u64) -> Option<TransferApproval> {
        env.storage().persistent().get(&DataKey::PendingTransferApproval(approval_id))
    }

    /// Add an address to the transfer whitelist. Admin only.
    pub fn add_to_transfer_whitelist(env: Env, addr: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::TransferWhitelist(addr.clone()), &true);
    }

    /// Remove an address from the transfer whitelist. Admin only.
    pub fn remove_from_transfer_whitelist(env: Env, addr: Address) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .expect("Contract not initialized: admin");
        admin.require_auth();
        env.storage().persistent().remove(&DataKey::TransferWhitelist(addr.clone()));
    }

    /// Check if an address is transfer-whitelisted.
    pub fn is_transfer_whitelisted_public(env: Env, addr: Address) -> bool {
        is_transfer_whitelisted(&env, &addr)
    }

    /// Get transfer history entry by index.
    pub fn get_transfer_history(env: Env, index: u64) -> Option<TransferHistoryEntry> {
        env.storage().persistent().get(&DataKey::TransferHistory(index))
    }

    /// Get total number of transfer history entries.
    pub fn get_transfer_history_count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::TransferHistoryIndex).unwrap_or(0)
    }
}
