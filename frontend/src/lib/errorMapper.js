/**
 * Error-mapping layer (Issues #720, #1272).
 *
 * Raw RPC/contract error strings and structured error objects produced by the Soroban
 * layer — `#[contracterror]` codes ("HostError: Error(Contract, #8)"), Stellar/Horizon
 * result codes (`tx_bad_seq`, `op_underfunded`), HTTP status codes (`429`, `503`), Rust
 * `panic!()` text ("Marketplace is paused"), and transport failures ("TypeError: Failed
 * to fetch") — are never shown verbatim to end users.
 *
 * Classification prefers structured codes (contract error enums, RPC/operation result
 * codes, and HTTP status codes) before falling back to specificity-ranked substring
 * matching over `ERROR_CATALOG`.
 *
 * Errors we do not recognise fall back to GENERIC_ERROR_MESSAGE, and always keep the raw
 * string available on expand so support can still see what the node actually returned.
 */

import {
  GENERIC_ERROR_MESSAGE,
  GENERIC_ERROR_NEXT_STEP,
  TX_FAILED_CHECK_BALANCE,
  TX_FAILED_NO_SHARES,
  TX_FAILED_PAUSED,
} from '../constants/errors';

export const ERROR_CATEGORIES = {
  PAUSED: 'paused',
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  INSUFFICIENT_SHARES: 'insufficient_shares',
  ACCESS: 'access',
  LIMIT: 'limit',
  VALIDATION: 'validation',
  NETWORK: 'network',
  WALLET: 'wallet',
  CONFIG: 'config',
  UNKNOWN: 'unknown',
};

/** Severity hints so callers can pick a toast variant without re-classifying. */
export const ERROR_SEVERITIES = {
  WARNING: 'warning',
  ERROR: 'error',
};

/**
 * Ordered catalog of known failures. First match wins, so more specific patterns must
 * be listed before the broader ones they contain (e.g. "not enough shares available for
 * purchase" before "not enough shares"). Patterns are compared against the normalised
 * (lowercased, whitespace-collapsed) raw error text.
 */
export const ERROR_CATALOG = [
  // ── Paused / halted trading ──────────────────────────────────────────────────
  {
    code: 'MARKETPLACE_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: TX_FAILED_PAUSED,
    nextStep: 'Nothing is wrong on your end — the operator has halted all trading. Try again once the marketplace is resumed.',
    patterns: ['marketplace is paused', 'marketplace is currently paused'],
  },
  {
    code: 'PURCHASES_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Buying shares is temporarily paused.',
    nextStep: 'Selling and transfers are unaffected. Wait for the operator to reopen purchases, then try again.',
    patterns: ['purchases are currently paused', 'purchase is currently paused', 'buying is paused'],
  },
  {
    code: 'TRANSFERS_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Transferring shares is temporarily paused.',
    nextStep: 'You can still hold your shares. Try again once the operator resumes transfers.',
    patterns: [
      'transfers via allowance are currently paused',
      'transfers are currently paused',
      'transfer is currently paused',
    ],
  },
  {
    code: 'SELL_ORDERS_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Sell orders are temporarily paused.',
    nextStep: 'Buying is unaffected. Try again once the operator reopens selling.',
    patterns: ['sell orders are currently paused', 'selling is paused'],
  },
  {
    code: 'BUYBACKS_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Buybacks are temporarily paused.',
    nextStep: 'Try again once the operator resumes buybacks.',
    patterns: ['buybacks are currently paused'],
  },
  {
    code: 'DIVIDENDS_PAUSED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Dividend distribution is temporarily paused.',
    nextStep: 'Any dividends already accrued are safe. Try again once distribution resumes.',
    patterns: ['dividend distribution is currently paused'],
  },
  {
    code: 'CIRCUIT_BREAKER_TRIGGERED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'Trading has been halted by the safety circuit breaker.',
    nextStep: 'This is a protective stop, usually triggered by unusual activity. Check the status page, then try again later.',
    patterns: ['circuit breaker is triggered', 'circuit breaker triggered', 'trading halted'],
  },
  {
    code: 'REENTRANCY_DETECTED',
    category: ERROR_CATEGORIES.PAUSED,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'This transaction was blocked by the contract’s reentrancy guard.',
    nextStep: 'Wait a few seconds and submit the transaction again — a previous one may still be settling.',
    patterns: ['reentrancy detected', 'reentrant call'],
  },

  // ── Not enough shares ────────────────────────────────────────────────────────
  {
    code: 'INSUFFICIENT_AVAILABLE_SHARES',
    category: ERROR_CATEGORIES.INSUFFICIENT_SHARES,
    severity: ERROR_SEVERITIES.ERROR,
    message: `${TX_FAILED_NO_SHARES} Some of the supply is already reserved or held in escrow.`,
    nextStep: 'Enter a smaller number of shares, or check the available share count on the asset page.',
    patterns: ['not enough shares available for purchase', 'not enough shares available'],
  },
  {
    code: 'INSUFFICIENT_SHARES',
    category: ERROR_CATEGORIES.INSUFFICIENT_SHARES,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'You do not have enough shares for this action.',
    nextStep: 'Reduce the amount to what your portfolio shows, or wait for any pending shares to settle.',
    patterns: [
      'insufficient shares for batch transfer',
      'insufficient liquid shares to place order',
      'insufficient shares to transfer',
      'insufficient shares',
      'not enough shares',
    ],
  },

  // ── Not enough balance ───────────────────────────────────────────────────────
  {
    code: 'INSUFFICIENT_BALANCE',
    category: ERROR_CATEGORIES.INSUFFICIENT_FUNDS,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'Your wallet does not have enough balance to cover this transaction.',
    nextStep: `${TX_FAILED_CHECK_BALANCE} Make sure you hold both the payment token and a small XLM reserve for network fees.`,
    patterns: [
      'insufficient liquid balance to lock for bridge',
      'insufficient locked balance to unlock from bridge',
      'insufficient balance',
      'insufficient funds',
      'insufficient fee',
      'insufficient xlm',
      'insufficient_balance',
      'op_insufficient_balance',
      'op_underfunded',
      'underfunded',
      'not enough balance',
      'payment would be incomplete',
      'would be incomplete',
    ],
  },

  // ── Access control / whitelist ───────────────────────────────────────────────
  {
    code: 'NOT_WHITELISTED',
    category: ERROR_CATEGORIES.ACCESS,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'This wallet is not approved to trade yet.',
    nextStep: 'Ask the operator to add your address to the whitelist, or connect with a wallet that has already traded.',
    patterns: [
      'whitelist has expired for this address',
      'address is not whitelisted',
      'both parties must be whitelisted for transfers',
      'sender must be whitelisted for transfers',
      'recipient must be whitelisted for transfers',
      'not whitelisted',
    ],
  },
  {
    code: 'TRANSFER_NOT_ALLOWED',
    category: ERROR_CATEGORIES.ACCESS,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'A transfer restriction blocked this transaction.',
    nextStep: 'Check the transfer conditions on the asset page — recipient restrictions or vesting rules may apply.',
    patterns: [
      'transfer not allowed for recipient',
      'transfer not allowed for one or both parties',
      'cannot transfer vested shares',
    ],
  },
  {
    code: 'APPROVAL_REQUIRED',
    category: ERROR_CATEGORIES.ACCESS,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'This transfer needs the owner’s approval first.',
    nextStep: 'Ask the share owner to approve the transfer, then submit it again.',
    patterns: [
      'transfer has not been approved',
      'transfer requires prior approval',
      'approval not found',
      'insufficient_approvals',
    ],
  },
  {
    code: 'NOT_AUTHORIZED',
    category: ERROR_CATEGORIES.ACCESS,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'Your wallet is not authorised to perform this action.',
    nextStep: 'Admin-only actions have to be run by the contract administrator. Connect with an admin wallet or contact the operator.',
    patterns: ['not authorized', 'not authorised', 'not_a_curator', 'notacurator'],
  },
  {
    code: 'VESTING_LOCKED',
    category: ERROR_CATEGORIES.ACCESS,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'These shares are still locked by a vesting schedule.',
    nextStep: 'Wait until the lock expires, or transfer only the liquid portion of your holding.',
    patterns: [
      'transfer restricted until timestamp',
      'transfer amount exceeds maximum allowed',
      'no vested shares available to claim',
    ],
  },

  // ── Purchase limits ──────────────────────────────────────────────────────────
  {
    code: 'PURCHASE_LIMIT_EXCEEDED',
    category: ERROR_CATEGORIES.LIMIT,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'This purchase is over your buying limit.',
    nextStep: 'Buy a smaller amount, or wait until the next limit window resets (daily, weekly or monthly).',
    patterns: [
      'purchase exceeds max shares per user',
      'purchase exceeds per-transaction share limit',
      'purchase exceeds per-transaction value limit',
      'purchase would exceed daily share limit',
      'purchase would exceed daily value limit',
      'purchase would exceed weekly share limit',
      'purchase would exceed monthly value limit',
    ],
  },

  // ── Order book ───────────────────────────────────────────────────────────────
  {
    code: 'ORDER_NOT_FOUND',
    category: ERROR_CATEGORIES.VALIDATION,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'That order no longer exists.',
    nextStep: 'Refresh the order book — it may have been filled or cancelled by someone else.',
    patterns: ['order not found', 'amount exceeds order size'],
  },

  // ── Amount / price validation ────────────────────────────────────────────────
  {
    code: 'INVALID_AMOUNT',
    category: ERROR_CATEGORIES.VALIDATION,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'That amount is not valid.',
    nextStep: 'Enter a whole number greater than 0 and try again.',
    patterns: [
      'must purchase at least 1 share',
      'purchase amount must be positive',
      'order amount must be positive',
      'order price must be positive',
      'transfer amount must be positive',
      'bridge lock amount must be greater than zero',
      'bridge unlock amount must be greater than zero',
      'dividend amount must be positive',
      'dividend total amount must be positive',
      'invalid_amount',
    ],
  },
  {
    code: 'INVALID_PRICE',
    category: ERROR_CATEGORIES.CONFIG,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'The share price is not set to a usable value.',
    nextStep: 'This is a marketplace configuration issue. Contact the operator to have the price corrected.',
    patterns: [
      'price must be positive',
      'new total must be at least available shares',
      'new total cannot be less than issued shares',
      'invalid pricing model',
    ],
  },
  {
    code: 'INVALID_PAYMENT_TOKEN',
    category: ERROR_CATEGORIES.CONFIG,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'This payment token is not accepted by the marketplace.',
    nextStep: 'Pick one of the accepted payment tokens on the buy form. If none are listed, the operator needs to enable one first.',
    patterns: [
      'cannot remove the default payment token',
      'token not in accepted list',
      'payment token not accepted',
      'token_not_accepted',
      'token already accepted',
    ],
  },
  {
    code: 'DIVIDEND_NOT_DUE',
    category: ERROR_CATEGORIES.VALIDATION,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'No dividends are ready to claim yet.',
    nextStep: 'Come back after the next distribution interval has elapsed.',
    patterns: [
      'dividend interval has not elapsed yet',
      'ledger timestamp is in the past relative to last distribution',
      'no accrued dividends available to claim',
      'no shares have been issued',
      'no holders registered',
    ],
  },
  {
    code: 'CONTRACT_NOT_INITIALIZED',
    category: ERROR_CATEGORIES.CONFIG,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'The marketplace contract is not fully set up yet.',
    nextStep: 'This is an operator issue. Verify the contract address is correct, or contact the marketplace operator.',
    patterns: [
      'contract not initialized',
      'marketplace is already initialized',
      'already_initialized',
      'not_initialized',
    ],
  },
  {
    code: 'ARITHMETIC_ERROR',
    category: ERROR_CATEGORIES.CONFIG,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'The transaction overflowed the contract’s arithmetic limits.',
    nextStep: 'Try a smaller amount. If it still fails, contact support — the contract state may need attention.',
    patterns: ['arithmetic overflow', 'arithmetic underflow'],
  },

  // ── Wallet / signing ─────────────────────────────────────────────────────────
  {
    code: 'USER_REJECTED',
    category: ERROR_CATEGORIES.WALLET,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'You cancelled the request in your wallet.',
    nextStep: 'No funds moved. Reopen your wallet and approve the transaction when you are ready.',
    patterns: [
      'user declined',
      'user rejected',
      'user canceled',
      'user cancelled',
      'request rejected',
      'denied by user',
    ],
  },
  {
    code: 'WALLET_NOT_CONNECTED',
    category: ERROR_CATEGORIES.WALLET,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'Your wallet is not connected.',
    nextStep: 'Reconnect your wallet and try again.',
    patterns: ['wallet not connected', 'no public key returned', 'account not found', 'wallet is locked'],
  },
  {
    code: 'SIGNING_FAILED',
    category: ERROR_CATEGORIES.WALLET,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'Your wallet could not sign this transaction.',
    nextStep: 'Unlock your wallet, switch to the correct network, and try signing again.',
    patterns: [
      'signing failed',
      'failed to sign',
      'sign error',
      'user must sign',
    ],
  },

  // ── RPC / transport ──────────────────────────────────────────────────────────
  {
    code: 'RPC_UNREACHABLE',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'We could not reach the Stellar network.',
    nextStep: 'Check your internet connection and try again. The RPC endpoint may also be temporarily down.',
    patterns: [
      'failed to fetch',
      'networkerror',
      'network request failed',
      'network error',
      'err_network',
      'econnrefused',
      'err_connection',
      'enotfound',
      'err_internet_disconnected',
      'rpc connection failed',
      'cannot fetch rpc data',
    ],
  },
  {
    code: 'RPC_RATE_LIMITED',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'The network is busy right now.',
    nextStep: 'Wait about a minute before trying again — too many requests are hitting the RPC endpoint.',
    patterns: ['too many requests', 'rate limit', 'rate_limit'],
  },
  {
    code: 'RPC_UNAVAILABLE',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'The network is temporarily unavailable.',
    nextStep: 'Soroban is likely under maintenance. Check status.stellar.org and try again shortly.',
    patterns: ['service unavailable', 'bad gateway', 'gateway timeout'],
  },
  {
    code: 'RPC_TIMEOUT',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.WARNING,
    message: 'The network took too long to respond.',
    nextStep: 'Soroban transactions can take up to 30 seconds. Wait a moment and check your activity before resubmitting.',
    patterns: [
      'transaction submitted but result not available',
      'request timed out',
      'etimedout',
      'timeout of',
      'aborted',
    ],
  },
  {
    code: 'BAD_SEQUENCE',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'Your account sequence is out of date.',
    nextStep: 'Reload the page to refresh your account state, then submit the transaction again.',
    patterns: ['tx_bad_seq', 'tx_too_early', 'bad sequence', 'too early'],
  },
  {
    code: 'TRANSACTION_FAILED',
    category: ERROR_CATEGORIES.NETWORK,
    severity: ERROR_SEVERITIES.ERROR,
    message: 'The network rejected this transaction.',
    nextStep: 'The transaction did not go through and no funds moved. Try again in a moment.',
    patterns: ['tx_failed', 'txinternalerror', 'internal error', 'transaction failed'],
  },
];

/**
 * Numeric `#[contracterror]` codes from contracts/multi_asset/src/lib.rs. Soroban
 * surfaces these as "HostError: Error(Contract, #8)" with no accompanying text.
 */
export const CONTRACT_ERROR_CODES = {
  1: { code: 'NOT_AUTHORIZED', enumName: 'NotAuthorized', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'Your wallet is not authorised to perform this action.', nextStep: 'Admin-only actions have to be run by the contract administrator. Contact the marketplace operator.' },
  2: { code: 'ALREADY_INITIALIZED', enumName: 'AlreadyInitialized', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'This asset has already been created.', nextStep: 'Open the existing asset instead of creating a new one.' },
  3: { code: 'NOT_INITIALIZED', enumName: 'NotInitialized', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'The contract is not fully set up yet.', nextStep: 'This is an operator issue. Verify the contract address is correct, or contact the marketplace operator.' },
  4: { code: 'ASSET_NOT_FOUND', enumName: 'AssetNotFound', category: ERROR_CATEGORIES.VALIDATION, severity: ERROR_SEVERITIES.ERROR, message: 'That asset could not be found.', nextStep: 'It may have been archived. Refresh the page and pick another asset.' },
  5: { code: 'ASSET_ALREADY_ACTIVE', enumName: 'AssetAlreadyActive', category: ERROR_CATEGORIES.VALIDATION, severity: ERROR_SEVERITIES.WARNING, message: 'This asset is already active.', nextStep: 'No action needed — open the asset to buy shares.' },
  6: { code: 'ASSET_ALREADY_INACTIVE', enumName: 'AssetAlreadyInactive', category: ERROR_CATEGORIES.PAUSED, severity: ERROR_SEVERITIES.WARNING, message: 'This asset is already inactive.', nextStep: 'No action needed — the asset is already paused.' },
  7: { code: 'ASSET_ARCHIVED', enumName: 'AssetArchived', category: ERROR_CATEGORIES.PAUSED, severity: ERROR_SEVERITIES.WARNING, message: 'This asset has been archived and can no longer be traded.', nextStep: 'Choose one of the active assets instead.' },
  8: { code: 'INSUFFICIENT_SHARES', enumName: 'InsufficientShares', category: ERROR_CATEGORIES.INSUFFICIENT_SHARES, severity: ERROR_SEVERITIES.ERROR, message: 'You do not have enough shares for this action.', nextStep: 'Reduce the amount to what your portfolio shows, or wait for any pending shares to settle.' },
  9: { code: 'INVALID_AMOUNT', enumName: 'InvalidAmount', category: ERROR_CATEGORIES.VALIDATION, severity: ERROR_SEVERITIES.ERROR, message: 'That amount is not valid.', nextStep: 'Enter a whole number greater than 0 and try again.' },
  10: { code: 'INVALID_PRICING_MODEL', enumName: 'InvalidPricingModel', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'The asset uses a pricing model that does not support this action.', nextStep: 'Contact the operator if you believe this is a mistake.' },
  11: { code: 'TOKEN_NOT_ACCEPTED', enumName: 'TokenNotAccepted', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'This payment token is not accepted by the marketplace.', nextStep: 'Pick one of the accepted payment tokens on the buy form.' },
  12: { code: 'TRANSFER_FAILED', enumName: 'TransferFailed', category: ERROR_CATEGORIES.NETWORK, severity: ERROR_SEVERITIES.ERROR, message: 'The token transfer did not go through.', nextStep: 'No funds moved. Try again in a moment.' },
  13: { code: 'ASSET_COUNT_EXHAUSTED', enumName: 'AssetCountExhausted', category: ERROR_CATEGORIES.LIMIT, severity: ERROR_SEVERITIES.ERROR, message: 'This contract has no room for more assets.', nextStep: 'Contact the operator to have capacity added.' },
  14: { code: 'NAME_TOO_LONG', enumName: 'NameTooLong', category: ERROR_CATEGORIES.VALIDATION, severity: ERROR_SEVERITIES.ERROR, message: 'That asset name is too long.', nextStep: 'Shorten the name and save again.' },
  15: { code: 'TREASURY_NOT_SET', enumName: 'TreasuryNotSet', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'No treasury has been set for this asset yet.', nextStep: 'The operator needs to configure a treasury before trading can start.' },
  16: { code: 'INVALID_CURATOR_SET', enumName: 'InvalidCuratorSet', category: ERROR_CATEGORIES.CONFIG, severity: ERROR_SEVERITIES.ERROR, message: 'The list of curators for this asset is invalid.', nextStep: 'Contact the operator to correct the curator list.' },
  17: { code: 'INSUFFICIENT_APPROVALS', enumName: 'InsufficientApprovals', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'This transfer needs the owner’s approval first.', nextStep: 'Ask the share owner to approve the transfer, then submit it again.' },
  18: { code: 'NOT_A_CURATOR', enumName: 'NotACurator', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'Your wallet is not a curator for this asset.', nextStep: 'Only curators can perform this action. Ask an existing curator to run it.' },
  19: { code: 'REENTRANCY_DETECTED', enumName: 'ReentrantCall', category: ERROR_CATEGORIES.PAUSED, severity: ERROR_SEVERITIES.WARNING, message: 'This transaction was blocked by the contract’s reentrancy guard.', nextStep: 'Wait a few seconds and submit the transaction again — a previous one may still be settling.' },
  20: { code: 'KYC_REQUIRED', enumName: 'KYCRequired', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'Identity verification (KYC) is required for this asset.', nextStep: 'Complete KYC verification with the operator before trading this asset.' },
  21: { code: 'ACCREDITATION_REQUIRED', enumName: 'AccreditationRequired', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'Investor accreditation is required for this asset.', nextStep: 'Submit accreditation proof to the operator before purchasing shares.' },
  22: { code: 'BELOW_MIN_INVESTMENT', enumName: 'BelowMinInvestment', category: ERROR_CATEGORIES.LIMIT, severity: ERROR_SEVERITIES.WARNING, message: 'This purchase is below the minimum investment amount.', nextStep: 'Increase the number of shares to meet the asset’s minimum investment.' },
  23: { code: 'EXCEEDS_MAX_PER_INVESTOR', enumName: 'ExceedsMaxPerInvestor', category: ERROR_CATEGORIES.LIMIT, severity: ERROR_SEVERITIES.WARNING, message: 'This purchase exceeds the maximum holding allowed per investor.', nextStep: 'Enter a smaller number of shares within the per-investor cap.' },
  24: { code: 'RESTRICTED_JURISDICTION', enumName: 'RestrictedJurisdiction', category: ERROR_CATEGORIES.ACCESS, severity: ERROR_SEVERITIES.ERROR, message: 'This asset is not available in your jurisdiction.', nextStep: 'Choose an asset eligible for your region, or contact support for compliance details.' },
  25: { code: 'ASSET_PAUSED', enumName: 'AssetPaused', category: ERROR_CATEGORIES.PAUSED, severity: ERROR_SEVERITIES.WARNING, message: 'Trading for this asset is temporarily paused.', nextStep: 'Wait for the operator to resume this asset, then try again.' },
};

/**
 * Structured Stellar/Soroban RPC, Horizon, wallet, and transport result codes
 * mapped directly to canonical `ERROR_CATALOG` codes.
 */
export const RPC_RESULT_CODE_MAP = {
  // Funding / balance
  tx_insufficient_balance: 'INSUFFICIENT_BALANCE',
  tx_insufficient_fee: 'INSUFFICIENT_BALANCE',
  op_insufficient_balance: 'INSUFFICIENT_BALANCE',
  op_underfunded: 'INSUFFICIENT_BALANCE',
  insufficient_balance: 'INSUFFICIENT_BALANCE',

  // Sequence / timing
  tx_bad_seq: 'BAD_SEQUENCE',
  tx_too_early: 'BAD_SEQUENCE',
  tx_too_late: 'RPC_TIMEOUT',

  // Access / auth / signing
  tx_bad_auth: 'SIGNING_FAILED',
  tx_bad_auth_extra: 'SIGNING_FAILED',
  op_bad_auth: 'SIGNING_FAILED',
  op_not_authorized: 'NOT_AUTHORIZED',
  not_a_curator: 'NOT_AUTHORIZED',
  insufficient_approvals: 'APPROVAL_REQUIRED',
  tx_no_source_account: 'WALLET_NOT_CONNECTED',

  // Validation / config
  invalid_amount: 'INVALID_AMOUNT',
  token_not_accepted: 'INVALID_PAYMENT_TOKEN',
  not_initialized: 'CONTRACT_NOT_INITIALIZED',
  already_initialized: 'CONTRACT_NOT_INITIALIZED',

  // Wallet
  user_rejected: 'USER_REJECTED',
  action_rejected: 'USER_REJECTED',
  wallet_not_connected: 'WALLET_NOT_CONNECTED',

  // Transport / RPC
  econnrefused: 'RPC_UNREACHABLE',
  enotfound: 'RPC_UNREACHABLE',
  err_network: 'RPC_UNREACHABLE',
  err_connection: 'RPC_UNREACHABLE',
  err_internet_disconnected: 'RPC_UNREACHABLE',
  etimedout: 'RPC_TIMEOUT',
  econnaborted: 'RPC_TIMEOUT',
  rate_limit: 'RPC_RATE_LIMITED',
  rate_limited: 'RPC_RATE_LIMITED',
  too_many_requests: 'RPC_RATE_LIMITED',
  service_unavailable: 'RPC_UNAVAILABLE',
  bad_gateway: 'RPC_UNAVAILABLE',
  gateway_timeout: 'RPC_UNAVAILABLE',

  // Generic transaction wrapper failures (lower priority than specific op/domain errors)
  tx_failed: 'TRANSACTION_FAILED',
  tx_internal_error: 'TRANSACTION_FAILED',
  txinternalerror: 'TRANSACTION_FAILED',
};

/** Structured HTTP status codes from RPC/Horizon transport responses. */
export const HTTP_STATUS_CODE_MAP = {
  429: 'RPC_RATE_LIMITED',
  502: 'RPC_UNAVAILABLE',
  503: 'RPC_UNAVAILABLE',
  504: 'RPC_UNAVAILABLE',
};

const CATALOG_BY_CODE = new Map(ERROR_CATALOG.map((entry) => [entry.code, entry]));

const CONTRACT_ERROR_NAME_TO_ID = new Map(
  Object.entries(CONTRACT_ERROR_CODES).map(([id, entry]) => [
    entry.enumName.toLowerCase(),
    Number(id),
  ]),
);

const GENERIC_CATALOG_CODES = new Set(['TRANSACTION_FAILED']);

const HOST_ERROR_CODE_PATTERN =
  /error\s*\(\s*contract\s*,\s*#\s*(\d+)\s*\)|hosterror:\s*#\s*(\d+)/i;
const CONTRACT_ENUM_NAME_PATTERN = /\b(?:contracterror|error)::([A-Za-z][A-Za-z0-9_]*)\b/i;
const HTTP_STATUS_PATTERN =
  /(?:^|(?:\bhttp(?:\/\d(?:\.\d)?)?|\bstatus(?:\s+code)?|\berror)\s*[:=#]?\s*)\b(429|502|503|504)\b/i;
const RPC_RESULT_TOKEN_PATTERN = new RegExp(
  `\\b(${Object.keys(RPC_RESULT_CODE_MAP).join('|')})\\b`,
  'gi',
);

/** Pull a human-readable raw string out of whatever the RPC/SDK layer threw at us. */
export function extractRawMessage(error) {
  if (error == null) return '';
  if (typeof error === 'string') return error.trim();

  const candidates = [
    error.message,
    error.error,
    error.detail,
    error.reason,
    error.cause?.message,
    error.cause,
    error.statusText,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (candidate && typeof candidate === 'object' && typeof candidate.message === 'string' && candidate.message.trim()) {
      return candidate.message.trim();
    }
  }

  return '';
}

const normalize = (raw) => raw.toLowerCase().replace(/\s+/g, ' ').trim();

function parseContractErrorIdentifier(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return parsed > 0 ? parsed : null;
    }
    const stripped = trimmed.replace(/^(?:contracterror|error)::/i, '').toLowerCase();
    if (CONTRACT_ERROR_NAME_TO_ID.has(stripped)) {
      return CONTRACT_ERROR_NAME_TO_ID.get(stripped);
    }
  }
  return null;
}

function resolveRawInput(errorOrRaw, rawOverride) {
  if (typeof rawOverride === 'string') return rawOverride;
  if (typeof errorOrRaw === 'string') return errorOrRaw;
  return extractRawMessage(errorOrRaw);
}

/**
 * Numeric contract error code extracted from a structured error object or Soroban host
 * error string (e.g. `Error(Contract, #8)`, `HostError: #4`, `Error::InsufficientShares`),
 * if any.
 */
export function extractContractErrorCode(errorOrRaw, rawOverride) {
  if (errorOrRaw && typeof errorOrRaw === 'object') {
    const structuredCandidates = [
      errorOrRaw.contractErrorCode,
      errorOrRaw.contractCode,
      errorOrRaw.contractError,
      errorOrRaw.hostError?.code,
      errorOrRaw.hostError?.contractCode,
      errorOrRaw.cause?.contractErrorCode,
      errorOrRaw.cause?.contractCode,
    ];
    for (const candidate of structuredCandidates) {
      const parsed = parseContractErrorIdentifier(candidate);
      if (parsed != null) return parsed;
    }
  }

  const raw = resolveRawInput(errorOrRaw, rawOverride);

  if (!raw) return null;

  const numericMatch = HOST_ERROR_CODE_PATTERN.exec(raw);
  if (numericMatch) {
    const code = Number.parseInt(numericMatch[1] ?? numericMatch[2], 10);
    return Number.isNaN(code) ? null : code;
  }

  const enumMatch = CONTRACT_ENUM_NAME_PATTERN.exec(raw);
  if (enumMatch) {
    const id = CONTRACT_ERROR_NAME_TO_ID.get(enumMatch[1].toLowerCase());
    if (id != null) return id;
  }

  return null;
}

function resolveStructuredToken(value) {
  if (value == null) return null;

  if (typeof value === 'number' && HTTP_STATUS_CODE_MAP[value]) {
    return HTTP_STATUS_CODE_MAP[value];
  }

  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (CATALOG_BY_CODE.has(upper)) return upper;

  const lower = trimmed.toLowerCase();
  if (RPC_RESULT_CODE_MAP[lower]) return RPC_RESULT_CODE_MAP[lower];

  if (/^\d{3}$/.test(trimmed)) {
    const numericStatus = Number.parseInt(trimmed, 10);
    if (HTTP_STATUS_CODE_MAP[numericStatus]) return HTTP_STATUS_CODE_MAP[numericStatus];
  }

  return null;
}

/**
 * Extract a canonical `ERROR_CATALOG` code from structured RPC/Horizon/HTTP fields on an
 * error object or structured result-code tokens embedded in raw text. Specific operation
 * and transport codes take precedence over generic wrapper codes such as `tx_failed`.
 */
export function extractRpcResultCode(error, rawOverride) {
  let genericMatch = null;

  const consider = (candidate) => {
    const resolved = resolveStructuredToken(candidate);
    if (!resolved) return null;
    if (GENERIC_CATALOG_CODES.has(resolved)) {
      if (!genericMatch) genericMatch = resolved;
      return null;
    }
    return resolved;
  };

  if (error && typeof error === 'object') {
    const opArrays = [
      error.result_codes?.operations,
      error.extras?.result_codes?.operations,
      error.response?.data?.extras?.result_codes?.operations,
      error.errorResult?.operations,
    ];
    for (const ops of opArrays) {
      if (Array.isArray(ops)) {
        for (const opCode of ops) {
          const hit = consider(opCode);
          if (hit) return hit;
        }
      }
    }

    const directCandidates = [
      error.resultCode,
      error.result_code,
      error.result_codes?.transaction,
      error.extras?.result_codes?.transaction,
      error.response?.data?.extras?.result_codes?.transaction,
      typeof error.errorResult === 'string' ? error.errorResult : error.errorResult?.code,
      error.code,
      error.status,
      error.statusCode,
      error.response?.status,
      error.cause?.code,
      error.cause?.status,
      error.cause?.statusCode,
    ];
    for (const candidate of directCandidates) {
      const hit = consider(candidate);
      if (hit) return hit;
    }
  }

  const raw = resolveRawInput(error, rawOverride);

  if (raw) {
    RPC_RESULT_TOKEN_PATTERN.lastIndex = 0;
    let tokenMatch = RPC_RESULT_TOKEN_PATTERN.exec(raw);
    while (tokenMatch) {
      const hit = consider(tokenMatch[1]);
      if (hit) return hit;
      tokenMatch = RPC_RESULT_TOKEN_PATTERN.exec(raw);
    }

    const httpMatch = HTTP_STATUS_PATTERN.exec(raw);
    if (httpMatch) {
      const hit = consider(Number.parseInt(httpMatch[1], 10));
      if (hit) return hit;
    }
  }

  return genericMatch;
}

function categoryForCode(code) {
  const entry = CATALOG_BY_CODE.get(code);
  return entry ? entry.category : ERROR_CATEGORIES.UNKNOWN;
}

function buildFallback(raw, context) {
  return {
    code: 'UNKNOWN_ERROR',
    category: ERROR_CATEGORIES.UNKNOWN,
    severity: ERROR_SEVERITIES.ERROR,
    message: GENERIC_ERROR_MESSAGE,
    nextStep: GENERIC_ERROR_NEXT_STEP,
    isKnown: false,
    raw,
    operation: context.operation ?? null,
  };
}

function formatCatalogMatch(entry, raw, context) {
  return {
    code: entry.code,
    category: entry.category,
    severity: entry.severity,
    message: entry.message,
    nextStep: entry.nextStep,
    isKnown: true,
    raw,
    operation: context.operation ?? null,
  };
}

/**
 * Fallback substring matching over `ERROR_CATALOG` (or a custom catalog array).
 * Eliminates any match whose pattern is strictly contained inside another matched
 * pattern and prefers specific domain errors over generic wrappers, so overlapping
 * patterns resolve deterministically regardless of catalog ordering.
 */
export function matchCatalogEntry(normalizedRaw, catalog = ERROR_CATALOG) {
  if (!normalizedRaw) return null;

  const matches = [];
  for (let index = 0; index < catalog.length; index += 1) {
    const entry = catalog[index];
    let bestPattern = null;
    for (const pattern of entry.patterns) {
      if (normalizedRaw.includes(pattern)) {
        if (!bestPattern || pattern.length > bestPattern.length) {
          bestPattern = pattern;
        }
      }
    }
    if (bestPattern) {
      matches.push({
        entry,
        pattern: bestPattern,
        index,
        isGeneric: GENERIC_CATALOG_CODES.has(entry.code),
      });
    }
  }

  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0].entry;

  const specific = matches.filter(
    (candidate) =>
      !matches.some(
        (other) =>
          other !== candidate &&
          other.pattern.length > candidate.pattern.length &&
          other.pattern.includes(candidate.pattern),
      ),
  );

  const pool = specific.length > 0 ? specific : matches;

  pool.sort((a, b) => {
    if (a.isGeneric !== b.isGeneric) return a.isGeneric ? 1 : -1;
    if (b.pattern.length !== a.pattern.length) return b.pattern.length - a.pattern.length;
    return a.index - b.index;
  });

  return pool[0].entry;
}

/**
 * Translate any thrown value into user-facing copy.
 *
 * Resolution order:
 * 1. Structured Soroban `#[contracterror]` code (object fields, `Error(Contract, #N)`,
 *    `HostError: #N`, or `Error::VariantName`).
 * 2. Specific structured RPC / Horizon / HTTP / transport result code.
 * 3. Specificity-ranked fallback substring matching over `ERROR_CATALOG`.
 * 4. Generic structured wrapper code (e.g. `tx_failed` with no more specific cause).
 * 5. `UNKNOWN_ERROR` fallback preserving the raw error string.
 *
 * @param {unknown} error   Error, string, or RPC response object from the Soroban layer.
 * @param {object} [context] Optional `{ operation, action }` metadata.
 * @returns {{
 *   code: string, category: string, severity: string,
 *   message: string, nextStep: string, isKnown: boolean, raw: string, operation: string|null,
 * }}
 */
export function mapError(error, context = {}) {
  const raw = extractRawMessage(error);

  const contractCode = extractContractErrorCode(error, raw);
  if (contractCode != null && CONTRACT_ERROR_CODES[contractCode]) {
    const known = CONTRACT_ERROR_CODES[contractCode];
    return {
      code: known.code,
      category: known.category ?? categoryForCode(known.code),
      severity: known.severity ?? ERROR_SEVERITIES.ERROR,
      message: known.message,
      nextStep: known.nextStep,
      isKnown: true,
      raw,
      operation: context.operation ?? null,
    };
  }

  const structuredCode = extractRpcResultCode(error, raw);
  if (structuredCode && !GENERIC_CATALOG_CODES.has(structuredCode)) {
    const entry = CATALOG_BY_CODE.get(structuredCode);
    if (entry) return formatCatalogMatch(entry, raw, context);
  }

  if (raw) {
    const entry = matchCatalogEntry(normalize(raw));
    if (entry) return formatCatalogMatch(entry, raw, context);
  }

  if (structuredCode) {
    const entry = CATALOG_BY_CODE.get(structuredCode);
    if (entry) return formatCatalogMatch(entry, raw, context);
  }

  return buildFallback(raw, context);
}

/** Convenience wrapper when only the headline copy is needed. */
export function getErrorMessage(error, context = {}) {
  return mapError(error, context).message;
}

/** Headline copy plus the suggested next step, as a single sentence pair. */
export function getErrorMessageWithNextStep(error, context = {}) {
  const { message, nextStep } = mapError(error, context);
  return nextStep ? `${message} ${nextStep}` : message;
}

/**
 * Shape a mapped error into an `addToast` payload. The raw error is only attached for
 * unmapped (generic) failures, where it is the only clue support has to work with.
 */
export function toToastError(error, context = {}) {
  const mapped = mapError(error, context);
  const payload = {
    message: mapped.message,
    type: mapped.severity === ERROR_SEVERITIES.WARNING ? 'warning' : 'error',
  };

  if (mapped.nextStep) payload.nextSteps = mapped.nextStep;
  if (!mapped.isKnown && mapped.raw) payload.details = mapped.raw;

  return payload;
}

export function isKnownError(error) {
  return mapError(error).isKnown;
}
