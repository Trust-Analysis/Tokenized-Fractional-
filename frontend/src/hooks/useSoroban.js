export class ConfigError extends Error {
  constructor(message, field = "VITE_CONTRACT_ID") {
    super(message);
    this.name = "ConfigError";
    this.code = "INVALID_CONTRACT_ID";
    this.field = field;
  }
}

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
  const normalized = typeof CONTRACT_ID === "string" ? CONTRACT_ID.trim() : "";
  if (!/^C[A-Z2-7]{55}$/.test(normalized)) {
    throw new ConfigError(`Invalid or missing VITE_CONTRACT_ID: "${normalized}"`);
  }
  try {
    return new Contract(normalized);
  } catch (err) {
    throw new ConfigError(`Failed to initialize contract for VITE_CONTRACT_ID: ${err?.message || err}`);
  }
}

export function useStellarContract() {
  return {
    contract: getContract(),
    server,
    contractId: CONTRACT_ID,
    networkPassphrase: NETWORK_PASSPHRASE,
  };
}

export const serializeSorobanArg = (arg, seen = new WeakSet()) => {
  if (arg === undefined) return "undef:";
  if (arg === null) return "null:";
  const t = typeof arg;
  if (t === "boolean") return `bool:${arg}`;
  if (t === "bigint") return `bigint:${arg.toString(10)}`;
  if (t === "string") return `str:${JSON.stringify(arg)}`;
  if (t === "number") {
    if (!Number.isFinite(arg)) {
      throw new TypeError(`Unsupported Soroban argument number: ${String(arg)}`);
    }
    return `num:${Object.is(arg, -0) ? "-0" : String(arg)}`;
  }
  if (t !== "object") {
    throw new TypeError(`Unsupported Soroban argument type: ${t}`);
  }
  if (typeof arg.toXDR === "function") {
    const xdr = arg.toXDR("base64");
    if (typeof xdr !== "string" || xdr.length === 0) {
      throw new TypeError("ScVal toXDR(\"base64\") returned a non-string or empty value");
    }
    return `xdr:${xdr}`;
  }
  if (seen.has(arg)) {
    throw new TypeError("Circular reference in Soroban call argument");
  }
  seen.add(arg);
  try {
    if (Array.isArray(arg)) {
      return `arr:[${arg.map((item) => serializeSorobanArg(item, seen)).join(",")}]`;
    }
    if (arg instanceof Uint8Array || ArrayBuffer.isView(arg)) {
      const view = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
      let bin = "";
      for (let i = 0; i < view.length; i += 1) bin += String.fromCharCode(view[i]);
      return `bytes:${btoa(bin)}`;
    }
    const proto = Object.getPrototypeOf(arg);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`Unsupported Soroban object instance: ${proto.constructor?.name || "unknown"}`);
    }
    const keys = Object.keys(arg).sort();
    const entries = keys.map((k) => `${JSON.stringify(k)}:${serializeSorobanArg(arg[k], seen)}`);
    return `obj:{${entries.join(",")}}`;
  } finally {
    seen.delete(arg);
  }
};

const serializeArgs = (args) => {
  if (!args) return "";
  if (!Array.isArray(args)) {
    throw new TypeError("Soroban call arguments must be an array");
  }
  return args.map((arg) => serializeSorobanArg(arg)).join("|");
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
        .setTimeout(180)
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
  const inFlightRef = useRef(false);

  const execute = useCallback(async (args = [], options = {}) => {
    if (inFlightRef.current) return null;
    inFlightRef.current = true;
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
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [publicKey, fnName]);

  return { execute, loading, error, result, setError, setResult };
}

export const useSorobanTx = useSorobanWrite;
