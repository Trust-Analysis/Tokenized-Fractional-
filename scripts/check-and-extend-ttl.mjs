#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const NETWORK = process.env.SOROBAN_NETWORK || 'testnet';
const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
const CONTRACT_ID = process.env.CONTRACT_ID;
const WASM_HASH = process.env.WASM_HASH;
const SOURCE_SECRET = process.env.KEEPER_SECRET_KEY;
const TRACKED_KEYS = (process.env.TRACKED_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

// ~17,280 ledgers/day at ~5s ledger close time
const LEDGERS_PER_DAY = 17_280;
const ALERT_THRESHOLD_DAYS = Number(process.env.TTL_ALERT_DAYS || 14);
const EXTEND_TO_LEDGERS = Number(process.env.TTL_EXTEND_TO_LEDGERS || 30 * LEDGERS_PER_DAY);
const DRY_RUN = process.argv.includes('--dry-run');

if (!CONTRACT_ID) {
  console.error('CONTRACT_ID env var is required.');
  process.exit(1);
}

function runStellar(args) {
  return execFileSync('stellar', args, { encoding: 'utf8' }).trim();
}

function getLatestLedger() {
  const out = runStellar(['rpc', '--rpc-url', RPC_URL, 'getLatestLedger']);
  const parsed = JSON.parse(out);
  return Number(parsed.sequence);
}

function readInstanceTtlDays(latestLedger) {
  // Assumes `stellar contract info` or RPC `getLedgerEntries` wrapper
  const out = runStellar([
    'contract',
    'read',
    '--id',
    CONTRACT_ID,
    '--network',
    NETWORK,
    '--durability',
    'persistent',
    '--output',
    'json',
  ]);
  const entries = JSON.parse(out || '[]');
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const minLiveUntil = Math.min(...entries.map((e) => Number(e.liveUntilLedgerSeq || latestLedger)));
  return Math.max(0, (minLiveUntil - latestLedger) / LEDGERS_PER_DAY);
}

function extendInstanceAndCode() {
  if (DRY_RUN) {
    console.log(`[dry-run] Would extend TTL for contract ${CONTRACT_ID} to ${EXTEND_TO_LEDGERS} ledgers`);
    return;
  }
  if (!SOURCE_SECRET) {
    console.error('KEEPER_SECRET_KEY env var is required to extend TTLs.');
    process.exit(1);
  }
  runStellar([
    'contract',
    'extend',
    '--id',
    CONTRACT_ID,
    '--network',
    NETWORK,
    '--source-account',
    SOURCE_SECRET,
    '--ledgers-to-extend',
    String(EXTEND_TO_LEDGERS),
  ]);
  if (WASM_HASH) {
    runStellar([
      'contract',
      'extend',
      '--wasm-hash',
      WASM_HASH,
      '--network',
      NETWORK,
      '--source-account',
      SOURCE_SECRET,
      '--ledgers-to-extend',
      String(EXTEND_TO_LEDGERS),
    ]);
  }
}

function main() {
  const latestLedger = getLatestLedger();
  const remainingDays = readInstanceTtlDays(latestLedger);
  const metrics = [
    '# HELP soroban_contract_ttl_remaining_days Remaining TTL in days for Soroban contract entries.',
    '# TYPE soroban_contract_ttl_remaining_days gauge',
  ];

  let belowThreshold = false;

  if (remainingDays === null) {
    console.warn(`No persistent entries returned for ${CONTRACT_ID}; attempting preventive extend.`);
    belowThreshold = true;
  } else {
    metrics.push(
      `soroban_contract_ttl_remaining_days{contract="${CONTRACT_ID}",entry="instance",network="${NETWORK}"} ${remainingDays.toFixed(2)}`,
    );
    console.log(`Contract ${CONTRACT_ID} instance TTL remaining: ${remainingDays.toFixed(2)} days`);
    if (remainingDays < ALERT_THRESHOLD_DAYS) {
      belowThreshold = true;
      console.warn(
        `::warning::Contract ${CONTRACT_ID} TTL (${remainingDays.toFixed(2)}d) is below ${ALERT_THRESHOLD_DAYS}d threshold!`,
      );
    }
  }

  for (const key of TRACKED_KEYS) {
    metrics.push(
      `soroban_contract_ttl_remaining_days{contract="${CONTRACT_ID}",entry="key",key="${key}",network="${NETWORK}"} ${(remainingDays ?? 0).toFixed(2)}`,
    );
  }

  writeFileSync('ttl-metrics.prom', `${metrics.join('\n')}\n`, 'utf8');

  if (belowThreshold) {
    extendInstanceAndCode();
  } else {
    console.log('TTL is healthy; no extension needed.');
  }
}

main();
