import { describe, it, expect } from 'vitest';
import {
  CONTRACT_ERROR_CODES,
  ERROR_CATEGORIES,
  ERROR_CATALOG,
  extractContractErrorCode,
  extractRawMessage,
  extractRpcResultCode,
  getErrorMessage,
  getErrorMessageWithNextStep,
  isKnownError,
  mapError,
  matchCatalogEntry,
  toToastError,
} from '../lib/errorMapper';
import { GENERIC_ERROR_MESSAGE } from '../constants/errors';

describe('Issue #720: raw RPC/contract error messages are translated for end users', () => {
  describe('paused errors', () => {
    it('maps the global "Marketplace is paused" panic to friendly copy with a next step', () => {
      const mapped = mapError(new Error('Marketplace is paused'), { operation: 'buy_shares' });

      expect(mapped.code).toBe('MARKETPLACE_PAUSED');
      expect(mapped.isKnown).toBe(true);
      expect(mapped.category).toBe(ERROR_CATEGORIES.PAUSED);
      expect(mapped.operation).toBe('buy_shares');
      expect(mapped.message).toBe('Marketplace is currently paused. Try again later.');
      expect(mapped.nextStep).toMatch(/operator/i);
    });

    it('maps the granular "Purchases are currently paused" panic to its own copy', () => {
      const mapped = mapError(new Error('Purchases are currently paused'));

      expect(mapped.code).toBe('PURCHASES_PAUSED');
      expect(mapped.message).toBe('Buying shares is temporarily paused.');
      expect(mapped.nextStep).toMatch(/selling and transfers are unaffected/i);
      // The raw string must never leak into the user-facing copy.
      expect(mapped.message).not.toContain('paused".');
    });

    it('matches paused errors case-insensitively and regardless of wrapping', () => {
      const mapped = mapError(new Error('HostError: Error(Contract, #1, Marketplace Is Paused)'));

      expect(mapped.code).toBe('MARKETPLACE_PAUSED');
    });

    it('does not leak the raw panic text into the toast payload for known errors', () => {
      const toast = toToastError(new Error('Marketplace is paused'), { operation: 'buy_shares' });

      expect(toast.type).toBe('warning');
      expect(toast.message).toBe('Marketplace is currently paused. Try again later.');
      expect(toast.nextSteps).toBeTruthy();
      expect(toast.details).toBeUndefined();
    });
  });

  describe('insufficient shares errors', () => {
    it('maps "Not enough shares available for purchase" to the specific buy copy', () => {
      const mapped = mapError(new Error('Not enough shares available for purchase'));

      expect(mapped.code).toBe('INSUFFICIENT_AVAILABLE_SHARES');
      expect(mapped.category).toBe(ERROR_CATEGORIES.INSUFFICIENT_SHARES);
      expect(mapped.message).toContain('Not enough shares available.');
      expect(mapped.nextStep).toMatch(/smaller number of shares/i);
    });

    it('maps other insufficient-share panics to the generic shares copy', () => {
      const mapped = mapError(new Error('Insufficient shares to transfer'));

      expect(mapped.code).toBe('INSUFFICIENT_SHARES');
      expect(mapped.message).toBe('You do not have enough shares for this action.');
      expect(mapped.nextStep).toMatch(/reduce the amount/i);
    });

    it('prefers the more specific purchase pattern over the generic one', () => {
      expect(mapError(new Error('Not enough shares available for purchase')).code).not.toBe(
        'INSUFFICIENT_SHARES',
      );
    });
  });

  describe('insufficient balance errors', () => {
    it('maps a low-level "insufficient balance" failure to actionable copy', () => {
      const mapped = mapError(new Error('insufficient balance'));

      expect(mapped.code).toBe('INSUFFICIENT_BALANCE');
      expect(mapped.category).toBe(ERROR_CATEGORIES.INSUFFICIENT_FUNDS);
      expect(mapped.message).toBe(
        'Your wallet does not have enough balance to cover this transaction.',
      );
      expect(mapped.nextStep).toMatch(/payment token/i);
      expect(mapped.nextStep).toMatch(/network fees/i);
    });

    it('maps the Soroban tx_insufficient_balance result code', () => {
      expect(mapError(new Error('tx_insufficient_balance')).code).toBe('INSUFFICIENT_BALANCE');
    });

    it('maps the Stellar op_underfunded result code', () => {
      expect(mapError(new Error('op_underfunded')).code).toBe('INSUFFICIENT_BALANCE');
    });

    it('maps a bridge liquidity shortfall to the balance copy', () => {
      expect(mapError(new Error('Insufficient liquid balance to lock for bridge')).code).toBe(
        'INSUFFICIENT_BALANCE',
      );
    });
  });

  describe('contract error codes', () => {
    it('decodes a host error into the friendly copy for that contract error code', () => {
      const mapped = mapError(new Error('HostError: Error(Contract, #8)'));

      expect(mapped.code).toBe('INSUFFICIENT_SHARES');
      expect(mapped.isKnown).toBe(true);
      expect(mapped.message).toBe('You do not have enough shares for this action.');
    });

    it('extracts the numeric code from both host error shapes', () => {
      expect(extractContractErrorCode('HostError: Error(Contract, #17)')).toBe(17);
      expect(extractContractErrorCode('HostError: #4')).toBe(4);
      expect(extractContractErrorCode('Marketplace is paused')).toBeNull();
    });

    it('falls through to the generic copy for an unknown contract error code', () => {
      const mapped = mapError(new Error('HostError: Error(Contract, #999)'));

      expect(mapped.isKnown).toBe(false);
      expect(mapped.message).toBe(GENERIC_ERROR_MESSAGE);
    });
  });

  describe('unrecognised errors fall back to generic copy with the raw error retained', () => {
    it('uses the generic message and keeps the raw error available on expand', () => {
      const toast = toToastError(new Error('soroban exploded: segfault at 0xdeadbeef'));

      expect(toast.message).toBe('Something went wrong — see details');
      expect(toast.type).toBe('error');
      expect(toast.nextSteps).toMatch(/contact support/i);
      expect(toast.details).toBe('soroban exploded: segfault at 0xdeadbeef');
    });

    it('marks the fallback as unknown and preserves the raw string on the mapped error', () => {
      const mapped = mapError(new Error('something nobody has seen before'));

      expect(mapped.isKnown).toBe(false);
      expect(mapped.code).toBe('UNKNOWN_ERROR');
      expect(mapped.category).toBe(ERROR_CATEGORIES.UNKNOWN);
      expect(mapped.message).toBe(GENERIC_ERROR_MESSAGE);
      expect(mapped.raw).toBe('something nobody has seen before');
    });

    it('handles null, undefined and non-Error values without throwing', () => {
      for (const value of [null, undefined, 42, {}, []]) {
        const mapped = mapError(value);
        expect(mapped.message).toBe(GENERIC_ERROR_MESSAGE);
        expect(mapped.isKnown).toBe(false);
      }
    });

    it('omits the details disclosure when there is no raw text to show', () => {
      expect(toToastError(null).details).toBeUndefined();
    });
  });

  describe('raw error extraction', () => {
    it('reads plain strings, Error messages and nested RPC response shapes', () => {
      expect(extractRawMessage('Marketplace is paused')).toBe('Marketplace is paused');
      expect(extractRawMessage(new Error('Marketplace is paused'))).toBe('Marketplace is paused');
      expect(extractRawMessage({ error: 'Marketplace is paused' })).toBe('Marketplace is paused');
      expect(extractRawMessage({ cause: { message: 'Marketplace is paused' } })).toBe(
        'Marketplace is paused',
      );
    });

    it('returns an empty string when there is nothing readable', () => {
      expect(extractRawMessage(null)).toBe('');
      expect(extractRawMessage({})).toBe('');
    });
  });

  describe('network and RPC errors', () => {
    it('maps the "TypeError: Failed to fetch" case from docs/troubleshooting.md', () => {
      const mapped = mapError(new TypeError('Failed to fetch'));

      expect(mapped.code).toBe('RPC_UNREACHABLE');
      expect(mapped.message).toBe('We could not reach the Stellar network.');
      expect(mapped.nextStep).toMatch(/internet connection/i);
    });

    it('maps rate limiting and unavailability to retry guidance', () => {
      expect(mapError(new Error('Request failed with status 429')).code).toBe('RPC_RATE_LIMITED');
      expect(mapError(new Error('503 Service Unavailable')).code).toBe('RPC_UNAVAILABLE');
    });

    it('maps a pending-transaction timeout to a "wait" message', () => {
      const mapped = mapError(new Error('Transaction submitted but result not available (timeout)'));

      expect(mapped.code).toBe('RPC_TIMEOUT');
      expect(mapped.message).toBe('The network took too long to respond.');
    });
  });

  describe('convenience helpers', () => {
    it('returns only the headline copy from getErrorMessage', () => {
      expect(getErrorMessage(new Error('Marketplace is paused'))).toBe(
        'Marketplace is currently paused. Try again later.',
      );
    });

    it('joins the headline and the next step in getErrorMessageWithNextStep', () => {
      const headline = getErrorMessage(new Error('Not enough shares available for purchase'));
      const combined = getErrorMessageWithNextStep(
        new Error('Not enough shares available for purchase'),
      );

      expect(combined.startsWith(headline)).toBe(true);
      expect(combined).toMatch(/smaller number of shares/i);
    });

    it('reports whether an error was recognised', () => {
      expect(isKnownError(new Error('Marketplace is paused'))).toBe(true);
      expect(isKnownError(new Error('totally novel failure'))).toBe(false);
    });
  });

  describe('catalog integrity', () => {
    it('declares copy and a next step for every catalog entry', () => {
      for (const entry of ERROR_CATALOG) {
        expect(entry.code, `${entry.code} needs a code`).toBeTruthy();
        expect(entry.message, `${entry.code} needs user-facing copy`).toBeTruthy();
        expect(entry.nextStep, `${entry.code} needs a suggested next step`).toBeTruthy();
        expect(entry.patterns.length, `${entry.code} needs at least one pattern`).toBeGreaterThan(0);
      }
    });

    it('uses unique codes and lowercase patterns', () => {
      const codes = ERROR_CATALOG.map((entry) => entry.code);
      expect(new Set(codes).size).toBe(codes.length);

      for (const entry of ERROR_CATALOG) {
        for (const pattern of entry.patterns) {
          expect(pattern).toBe(pattern.toLowerCase());
        }
      }
    });
  });

  describe('Issue #1272: structured codes take precedence over message wording', () => {
    it('prefers structured contract error fields even when the message text is reworded or generic', () => {
      const mapped = mapError({
        contractErrorCode: 8,
        message: 'Opaque RPC failure: transaction failed',
      });
      expect(mapped.code).toBe('INSUFFICIENT_SHARES');
      expect(mapped.category).toBe(ERROR_CATEGORIES.INSUFFICIENT_SHARES);
      expect(mapped.isKnown).toBe(true);

      const fromEnumField = mapError({ contractError: 'AssetPaused' });
      expect(fromEnumField.code).toBe('ASSET_PAUSED');
      expect(fromEnumField.category).toBe(ERROR_CATEGORIES.PAUSED);

      const fromEnumString = mapError(
        new Error('Simulation panic: Error::ExceedsMaxPerInvestor (wording changed)'),
      );
      expect(fromEnumString.code).toBe('EXCEEDS_MAX_PER_INVESTOR');
      expect(fromEnumString.category).toBe(ERROR_CATEGORIES.LIMIT);
    });

    it('maps all 25 multi_asset #[contracterror] codes with explicit non-unknown categories', () => {
      const ids = Object.keys(CONTRACT_ERROR_CODES).map(Number);
      expect(ids).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

      for (const [id, expected] of Object.entries(CONTRACT_ERROR_CODES)) {
        const mapped = mapError(new Error(`HostError: Error(Contract, #${id})`));
        expect(mapped.code, `contract error #${id}`).toBe(expected.code);
        expect(mapped.isKnown, `contract error #${id}`).toBe(true);
        expect(mapped.category, `contract error #${id}`).not.toBe(ERROR_CATEGORIES.UNKNOWN);
        expect(mapped.message, `contract error #${id}`).toBe(expected.message);
      }
    });

    it('prefers Horizon/Soroban operation result codes over generic tx_failed wrappers', () => {
      const horizonError = {
        message: 'Transaction failed with updated upstream wording',
        extras: {
          result_codes: {
            transaction: 'tx_failed',
            operations: ['op_success', 'op_underfunded'],
          },
        },
      };

      expect(extractRpcResultCode(horizonError)).toBe('INSUFFICIENT_BALANCE');
      expect(mapError(horizonError).code).toBe('INSUFFICIENT_BALANCE');
    });

    it('classifies structured RPC/HTTP/transport error objects even without message text', () => {
      expect(mapError({ code: 'tx_bad_seq' }).code).toBe('BAD_SEQUENCE');
      expect(mapError({ resultCode: 'tx_too_late' }).code).toBe('RPC_TIMEOUT');
      expect(mapError({ status: 429 }).code).toBe('RPC_RATE_LIMITED');
      expect(mapError({ response: { status: 503 } }).code).toBe('RPC_UNAVAILABLE');
      expect(mapError({ code: 'ECONNREFUSED' }).code).toBe('RPC_UNREACHABLE');
      expect(
        mapError({
          extras: { result_codes: { transaction: 'tx_bad_auth' } },
          message: 'Completely reworded node message',
        }).code,
      ).toBe('SIGNING_FAILED');
    });

    it('lets specific domain errors win over generic tx_failed wrappers while preserving bare tx_failed', () => {
      expect(mapError(new Error('tx_failed: Marketplace is paused')).code).toBe(
        'MARKETPLACE_PAUSED',
      );
      expect(mapError(new Error('tx_failed: op_underfunded')).code).toBe('INSUFFICIENT_BALANCE');
      expect(mapError({ extras: { result_codes: { transaction: 'tx_failed' } } }).code).toBe(
        'TRANSACTION_FAILED',
      );
    });

    it('does not misclassify arbitrary ledger numbers or IDs containing 429/502/503/504', () => {
      expect(mapError(new Error('Contract call failed at ledger 4290001')).isKnown).toBe(false);
      expect(mapError(new Error('Unexpected panic on asset 503')).isKnown).toBe(false);
      expect(mapError(new Error('Batch 502 aborted unexpectedly')).code).toBe('RPC_TIMEOUT');
      expect(mapError(new Error('HTTP/1.1 502 Bad Gateway')).code).toBe('RPC_UNAVAILABLE');
      expect(mapError(new Error('HTTP 429')).code).toBe('RPC_RATE_LIMITED');
    });
  });

  describe('Issue #1272: table-driven coverage of every ERROR_CATALOG entry', () => {
    const CATALOG_SAMPLES = [
      ['MARKETPLACE_PAUSED', new Error('HostError: Error(Contract, #1, Marketplace is paused)')],
      ['PURCHASES_PAUSED', new Error('HostError: Purchases are currently paused by admin')],
      ['TRANSFERS_PAUSED', new Error('HostError: Transfers via allowance are currently paused')],
      ['SELL_ORDERS_PAUSED', new Error('Simulation failed: Sell orders are currently paused')],
      ['BUYBACKS_PAUSED', new Error('Contract panic: Buybacks are currently paused')],
      ['DIVIDENDS_PAUSED', new Error('Contract panic: Dividend distribution is currently paused')],
      ['CIRCUIT_BREAKER_TRIGGERED', new Error('HostError: Circuit breaker is triggered')],
      ['REENTRANCY_DETECTED', new Error('HostError: Reentrancy detected in call stack')],
      [
        'INSUFFICIENT_AVAILABLE_SHARES',
        new Error('Simulation error: Not enough shares available for purchase'),
      ],
      ['INSUFFICIENT_SHARES', new Error('Simulation error: Insufficient shares to transfer')],
      ['INSUFFICIENT_BALANCE', new Error('Horizon rejected tx: op_underfunded')],
      ['NOT_WHITELISTED', new Error('HostError: Address is not whitelisted for this asset')],
      ['TRANSFER_NOT_ALLOWED', new Error('HostError: Cannot transfer vested shares before unlock')],
      ['APPROVAL_REQUIRED', new Error('HostError: Transfer requires prior approval from owner')],
      ['NOT_AUTHORIZED', new Error('Simulation error: Caller is not authorized')],
      ['VESTING_LOCKED', new Error('HostError: Transfer restricted until timestamp 1790000000')],
      [
        'PURCHASE_LIMIT_EXCEEDED',
        new Error('HostError: Purchase would exceed daily share limit for wallet'),
      ],
      ['ORDER_NOT_FOUND', new Error('Simulation error: Order not found in active book')],
      ['INVALID_AMOUNT', new Error('HostError: Purchase amount must be positive')],
      ['INVALID_PRICE', new Error('HostError: Price must be positive for fixed-price listing')],
      ['INVALID_PAYMENT_TOKEN', new Error('HostError: Payment token not accepted by contract')],
      ['DIVIDEND_NOT_DUE', new Error('HostError: Dividend interval has not elapsed yet')],
      ['CONTRACT_NOT_INITIALIZED', new Error('HostError: Contract not initialized')],
      ['ARITHMETIC_ERROR', new Error('HostError: Arithmetic overflow computing payout')],
      ['USER_REJECTED', new Error('Freighter: User declined access to sign transaction')],
      ['WALLET_NOT_CONNECTED', new Error('Wallet not connected')],
      ['SIGNING_FAILED', new Error('Freighter transaction signing failed')],
      ['RPC_UNREACHABLE', new TypeError('Failed to fetch')],
      ['RPC_RATE_LIMITED', { status: 429, message: 'Too Many Requests from Soroban RPC' }],
      ['RPC_UNAVAILABLE', { status: 503, message: '503 Service Unavailable' }],
      ['RPC_TIMEOUT', new Error('Transaction submitted but result not available (timeout)')],
      ['BAD_SEQUENCE', { code: 'tx_bad_seq', message: 'Sequence number mismatch' }],
      ['TRANSACTION_FAILED', { extras: { result_codes: { transaction: 'tx_failed' } } }],
    ];

    it('includes a real sample for every single ERROR_CATALOG entry', () => {
      const sampleCodes = new Set(CATALOG_SAMPLES.map(([code]) => code));
      const catalogCodes = ERROR_CATALOG.map((entry) => entry.code);

      expect(sampleCodes.size).toBe(catalogCodes.length);
      for (const code of catalogCodes) {
        expect(sampleCodes.has(code), `missing table-driven sample for ${code}`).toBe(true);
      }
    });

    it.each(CATALOG_SAMPLES)('classifies %s accurately', (expectedCode, sampleError) => {
      const mapped = mapError(sampleError);
      expect(mapped.code).toBe(expectedCode);
      expect(mapped.isKnown).toBe(true);
      expect(mapped.message).toBeTruthy();
      expect(mapped.nextStep).toBeTruthy();
    });
  });

  describe('Issue #1272: overlapping patterns resolve by specificity regardless of catalog order', () => {
    const reversedCatalog = [...ERROR_CATALOG].reverse();

    it('prefers INSUFFICIENT_AVAILABLE_SHARES over INSUFFICIENT_SHARES even when catalog order is reversed', () => {
      const normalized = 'not enough shares available for purchase';

      expect(matchCatalogEntry(normalized, ERROR_CATALOG)?.code).toBe(
        'INSUFFICIENT_AVAILABLE_SHARES',
      );
      expect(matchCatalogEntry(normalized, reversedCatalog)?.code).toBe(
        'INSUFFICIENT_AVAILABLE_SHARES',
      );
    });

    it('prefers INVALID_AMOUNT over INVALID_PRICE for "order price must be positive" regardless of order', () => {
      const normalized = 'order price must be positive';

      expect(matchCatalogEntry(normalized, ERROR_CATALOG)?.code).toBe('INVALID_AMOUNT');
      expect(matchCatalogEntry(normalized, reversedCatalog)?.code).toBe('INVALID_AMOUNT');
    });

    it('prefers specific domain errors over generic TRANSACTION_FAILED wrapper text regardless of order', () => {
      const cases = [
        ['transaction failed: user rejected', 'USER_REJECTED'],
        ['transaction failed: not authorized', 'NOT_AUTHORIZED'],
        ['internal error: wallet not connected', 'WALLET_NOT_CONNECTED'],
        ['transaction failed: marketplace is paused', 'MARKETPLACE_PAUSED'],
      ];

      for (const [text, expectedCode] of cases) {
        expect(matchCatalogEntry(text, ERROR_CATALOG)?.code).toBe(expectedCode);
        expect(matchCatalogEntry(text, reversedCatalog)?.code).toBe(expectedCode);
      }
    });
  });
});
