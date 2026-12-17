import { useState, useEffect, useCallback, useRef } from "react";
import { signTransaction } from "@stellar/freighter-api";
import { rpc, TransactionBuilder, Networks, Contract } from "@stellar/stellar-sdk";
import { useWalletStore } from "../store/useWalletStore";
import { mapError } from "../lib/errorMapper";
import { readString, writeString, STORAGE_KEYS } from '../lib/storage';

const CONTRACT_ID = import.meta.env.VITE_CONTRACT_ID || "C...";
const RPC_URL = import.meta.env.VITE_RPC_URL || "https://soroban-testnet.stellar.org:443";
const NETWORK_PASSPHRASE = import.meta.env.VITE_NETWORK_PASSPHRASE || Networks.TESTNET;

const server = new rpc.Server(RPC_URL);

// Issue #1021: the legacy dividend entry points (distribute_dividends,
// claim_dividends, set_dividend_policy) were removed from the contract ABI.
// The accumulator-based distribution pair is the single canonical income path.
const LEGACY_DIVIDEND_FUNCTIONS = {
  distribute_dividends: "deposit_distribution",
  claim_dividends: "claim_distribution",
  set_dividend_policy: "deposit_distribution",
};

function resolveCanonicalFn(fnName) {
  const canonical = LEGACY_DIVIDEND_FUNCTIONS[fnName];
  if (!canonical) return fnName;
  console.warn(
    `[useSoroban] "${fnName}" was removed in favour of the canonical income path; routing to "${canonical}".`
  );
  return canonical;
}

function getContract() {
  if (CONTRACT_ID.length < 50) return null;
  try { return new Contract(CONTRACT_ID); } catch { return null; }
}

export function useStellarContract() {
  return {
    contract: getContract(),
    server,
    contractId: CONTRACT_ID,
    networkPassphrase: NETWORK_PASSPHRASE,
  };
}

const isPlainObject = (value) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const normalizeArg = (value, ancestors) => {
  if (value === null) return ['null'];
  if (value === undefined) return ['undefined'];

  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'string') {
    return [valueType, value];
  }
  if (valueType === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Unsupported non-finite Soroban argument number: ${String(value)}`);
    }
    return ['number', value === 0 ? 0 : value];
  }
  if (valueType === 'bigint') {
    return ['bigint', value.toString()];
  }
  if (valueType !== 'object') {
    throw new TypeError(`Unsupported Soroban argument type: ${valueType}`);
  }

  if (typeof value.toXDR === 'function') {
    let encoded;
    try {
      encoded = value.toXDR('base64');
    } catch (err) {
      throw new TypeError(`Failed to serialize Soroban XDR argument: ${err?.message || err}`);
    }
    if (typeof encoded !== 'string' || encoded.length === 0) {
      throw new TypeError('Failed to serialize Soroban XDR argument: toXDR returned empty output');
    }
    return ['scval', encoded];
  }

  if (value instanceof Uint8Array) {
    return ['bytes', Array.from(value)];
  }

  if (ancestors.has(value)) {
    throw new TypeError('Cannot serialize circular Soroban argument');
  }

  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      return ['array', value.map((item) => normalizeArg(item, ancestors))];
    } finally {
      ancestors.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    const tag = value.constructor?.name || Object.prototype.toString.call(value);
    throw new TypeError(`Unsupported Soroban argument object: ${tag}`);
  }

  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError('Unsupported symbol property key in Soroban argument');
  }

  ancestors.add(value);
  try {
    const entries = Object.keys(value)
      .sort()
      .map((key) => [key, normalizeArg(value[key], ancestors)]);
    return ['object', entries];
  } finally {
    ancestors.delete(value);
  }
};

export const serializeArgs = (args) => {
  if (args == null) return '';
  if (!Array.isArray(args)) {
    throw new TypeError(`Expected Soroban arguments to be an array, received ${typeof args}`);
  }
  const ancestors = new Set();
  return JSON.stringify(args.map((arg) => normalizeArg(arg, ancestors)));
};

const withRetry = async (operationFn, operationName) => {
  const MAX_RETRIES = 3;
  let attempt = 0;

  while (attempt <= MAX_RETRIES) {
    try {
      return await operationFn();
    } catch (error) {
      const isRateLimited = error?.message?.includes("429") || error?.response?.status === 429;
      const isServiceUnavailable = error?.message?.includes("503") || error?.response?.status === 503;

      if ((!isRateLimited && !isServiceUnavailable) || attempt === MAX_RETRIES) {
        throw error;
      }

      attempt++;
      const delay = Math.min(500 * Math.pow(2, attempt - 1), 5000);
      const warningMsg = `Network busy. Retrying ${operationName}... (Attempt ${attempt}/${MAX_RETRIES})`;
      
      console.warn(warningMsg);
      if (typeof window !== "undefined") {
         window.dispatchEvent(new CustomEvent("toast", { detail: { type: "warning", message: warningMsg } }));
      }

      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
};

export function useSorobanRead(fnName, args = [], options = {}) {
  const { publicKey } = useWalletStore();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const serializedArgs = serializeArgs(args);
  const onSuccessRef = useRef(options.onSuccess);
  const onErrorRef = useRef(options.onError);

  useEffect(() => {
    onSuccessRef.current = options.onSuccess;
    onErrorRef.current = options.onError;
  });

  const execute = useCallback(async () => {
    if (!publicKey || CONTRACT_ID.length < 50) return null;
    const canonicalFn = resolveCanonicalFn(fnName);
    setLoading(true);
    setError(null);
    try {
      if (import.meta.env.DEV && import.meta.env.VITE_MOCK_WALLET === "true") {
        await new Promise(resolve => setTimeout(resolve, 300));
        let mockVal = 10;
        let mockU64 = null;
        if (canonicalFn === "get_shares") {
          const stored = readString(STORAGE_KEYS.MOCK_SHARES_BALANCE);
          mockVal = stored ? parseInt(stored, 10) : 10;
        } else if (canonicalFn === "get_available_shares") {
          mockVal = 900;
        } else if (canonicalFn === "get_total_shares") {
          mockVal = 1000;
        } else if (canonicalFn === "get_price") {
          mockU64 = 100_000_000;
        }
        const result = { retval: { u32: () => mockVal, u64: () => mockU64 ?? mockVal } };
        setData(result);
        if (onSuccessRef.current) onSuccessRef.current(result);
        return result;
      }
      
      const account = await server.getAccount(publicKey);
      const tx = new TransactionBuilder(account, {
        fee: "100",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(getContract().call(canonicalFn, ...args))
        .setTimeout(30)
        .build();

      const simulation = await withRetry(() => server.simulateTransaction(tx), `simulation (${canonicalFn})`);
      if (simulation.error) throw new Error(simulation.error);

      setData(simulation.result);
      if (onSuccessRef.current) onSuccessRef.current(simulation.result);
      return simulation.result;
    } catch (err) {
      console.error(`[useSorobanRead] Error executing ${canonicalFn}:`, err);
      const mapped = mapError(err, { operation: canonicalFn });
      setError(mapped);
      if (onErrorRef.current) onErrorRef.current(err, mapped);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [publicKey, fnName, serializedArgs]);

  useEffect(() => {
    if (options.skip !== true && publicKey && CONTRACT_ID.length >= 50) {
      execute().catch(() => {});
    }
  }, [execute, publicKey, options.skip]);

  return { data, loading, error, refetch: execute };
}

export const useSorobanCall = useSorobanRead;

export function useSorobanWrite(fnName) {
  const { publicKey } = useWalletStore();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  const execute = useCallback(async (args = [], options = {}) => {
    if (!publicKey) throw new Error("Wallet not connected");
    const canonicalFn = resolveCanonicalFn(fnName);
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      if (import.meta.env.DEV && import.meta.env.VITE_MOCK_WALLET === "true") {
        await new Promise(resolve => setTimeout(resolve, 800));
        // Issue #794: deterministic failure path so the visual-regression suite
        // can screenshot the error state. Read at call time (not baked in at
        // build time) so a single build can exercise both branches.
        if (readString(STORAGE_KEYS.MOCK_TX_FAILURE) === 'true') {
          throw new Error("mock transaction rejected (mock_tx_failure)");
        }
        if (canonicalFn === "buy_shares") {
          let buyAmount = 1;
          if (args[1] && typeof args[1].u32 === "function") {
            buyAmount = args[1].u32();
          }
          const stored = readString(STORAGE_KEYS.MOCK_SHARES_BALANCE);
          const currentShares = stored ? parseInt(stored, 10) : 10;
          const newShares = currentShares + buyAmount;
          writeString(STORAGE_KEYS.MOCK_SHARES_BALANCE, newShares.toString());
          useWalletStore.getState().setShares(newShares);
        }
        const submitRes = { hash: "mock_tx_hash_" + Math.random().toString(36).substring(2, 15) };
        setResult(submitRes);
        if (options.onSuccess) options.onSuccess(submitRes);
        return submitRes;
      }
      
      const account = await withRetry(() => server.getAccount(publicKey), "fetch account");
      let tx = new TransactionBuilder(account, {
        fee: options.fee || "10000",
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(getContract().call(canonicalFn, ...args))
        .setTimeout(30)
        .build();

      const simulation = await withRetry(() => server.simulateTransaction(tx), `simulation (${canonicalFn})`);
      if (simulation.error) throw new Error(simulation.error);

      tx = rpc.assembleTransaction(tx, simulation).build();
      const { signedTxXdr, error: signError } = await signTransaction(tx.toXDR(), { networkPassphrase: NETWORK_PASSPHRASE });

      if (signError || !signedTxXdr) {
        throw new Error(signError?.message || "Freighter transaction signing failed");
      }

      const submitRes = await withRetry(
        () => server.sendTransaction(TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE)),
        `submission (${canonicalFn})`
      );

      setResult(submitRes);
      if (options.onSuccess) options.onSuccess(submitRes);
      return submitRes;
    } catch (err) {
      console.error(`[useSorobanWrite] Error executing tx ${canonicalFn}:`, err);
      const mapped = mapError(err, { operation: canonicalFn });
      setError(mapped);
      if (options.onError) options.onError(err, mapped);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [publicKey, fnName]);

  return { execute, loading, error, result, setError, setResult };
}

export const useSorobanTx = useSorobanWrite;
