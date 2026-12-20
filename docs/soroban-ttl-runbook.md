# Soroban Ledger-Entry TTL Runbook

## Overview
Soroban contract instances, WASM bytecode, and persistent storage entries expire if their Time-To-Live (TTL) is not periodically extended. If an entry expires, it is **archived** (not deleted) and must be restored before contract calls can access it again.

## Monitoring & Keeper
- **Script:** `scripts/check-and-extend-ttl.mjs`
- **Schedule:** `.github/workflows/soroban-ttl-keeper.yml` runs daily at `03:00 UTC`.
- **Alert Threshold:** Triggers when `soroban_contract_ttl_remaining_days < 14`.
- **Metrics Output:** Exported in Prometheus format as `ttl-metrics.prom` (uploaded as the `soroban-ttl-metrics` workflow artifact).

## Manual TTL Extension
```bash
stellar contract extend \
  --id "\$CONTRACT_ID" \
  --network "\$SOROBAN_NETWORK" \
  --source-account "\$KEEPER_SECRET_KEY" \
  --ledgers-to-extend 518400
