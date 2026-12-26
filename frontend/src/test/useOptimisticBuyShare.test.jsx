import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useOptimisticBuyShare } from '../hooks/useOptimisticBuyShare.js';
import { getQueryData, setQueryData } from '../services/queryCache.js';

describe('Issue #420: Optimistic UI state reconcilers for on-chain mutations', () => {
  const vaultId = 'vault-101';
  const userAddress = 'GABC123';
  const cacheKey = `vault:${vaultId}:balance:${userAddress}`;

  beforeEach(() => {
    setQueryData(cacheKey, {
      shares: 10,
      availableShares: 90,
    });
  });

  it('updates UI state instantly upon clicking "Buy Share" using onMutate snapshot', () => {
    const { result } = renderHook(() => useOptimisticBuyShare({ vaultId, userAddress }));

    act(() => {
      result.current.onMutate({ amount: 5 });
    });

    const updatedCache = getQueryData(cacheKey);
    expect(updatedCache.shares).toBe(15);
    expect(updatedCache.availableShares).toBe(85);
    expect(updatedCache.isOptimistic).toBe(true);
  });

  it('reverts seamlessly to original balance if transaction is rejected (onError)', async () => {
    const failingTx = vi.fn().mockRejectedValue(new Error('Soroban transaction failed'));

    const { result } = renderHook(() =>
      useOptimisticBuyShare({ vaultId, userAddress, onExecuteTx: failingTx })
    );

    await act(async () => {
      try {
        await result.current.buySharesOptimistically({ amount: 5 });
      } catch (err) {
        expect(err.message).toBe('Soroban transaction failed');
      }
    });

    const rolledBackCache = getQueryData(cacheKey);
    expect(rolledBackCache.shares).toBe(10);
    expect(rolledBackCache.availableShares).toBe(90);
  });

  it('triggers background invalidation on transaction success', async () => {
    const successTx = vi.fn().mockResolvedValue({ success: true, txHash: '0xabc' });

    const { result } = renderHook(() =>
      useOptimisticBuyShare({ vaultId, userAddress, onExecuteTx: successTx })
    );

    await act(async () => {
      const res = await result.current.buySharesOptimistically({ amount: 5 });
      expect(res.txHash).toBe('0xabc');
    });

    // Invalidation clears cache to re-fetch canonical state
    const currentCache = getQueryData(cacheKey);
    expect(currentCache).toBeNull();
  });

  it('rejects without an executor and never fabricates a transaction hash (#1201)', async () => {
    const { result } = renderHook(() => useOptimisticBuyShare({ vaultId, userAddress }));

    let caught;
    await act(async () => {
      try {
        await result.current.buySharesOptimistically({ amount: 5 });
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toMatch(/onExecuteTx/);
    expect(result.current.error).toBe(caught);
    expect(result.current.isMutating).toBe(false);
    // Cache is untouched: no optimistic shares were applied
    const cache = getQueryData(cacheKey);
    expect(cache.shares).toBe(10);
    expect(cache.availableShares).toBe(90);
    expect(cache.isOptimistic).toBeUndefined();
  });

  it('rejects when onExecuteTx is not callable (#1201)', async () => {
    const { result } = renderHook(() =>
      useOptimisticBuyShare({ vaultId, userAddress, onExecuteTx: 'not-a-function' }),
    );

    await act(async () => {
      await expect(result.current.buySharesOptimistically({ amount: 2 })).rejects.toThrow(
        /onExecuteTx/,
      );
    });

    expect(result.current.optimisticState).toBeNull();
    expect(getQueryData(cacheKey).shares).toBe(10);
  });

  it('returns only the hash produced by the executor (#1201)', async () => {
    const stellarHash = 'a'.repeat(64);
    const successTx = vi.fn().mockResolvedValue({ success: true, txHash: stellarHash });

    const { result } = renderHook(() =>
      useOptimisticBuyShare({ vaultId, userAddress, onExecuteTx: successTx }),
    );

    let res;
    await act(async () => {
      res = await result.current.buySharesOptimistically({ amount: 1 });
    });

    expect(successTx).toHaveBeenCalledWith({ amount: 1 });
    expect(res.txHash).toBe(stellarHash);
    expect(res.txHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
