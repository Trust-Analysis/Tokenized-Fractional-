# Soroban Confirmation and Runtime Hardening

This document specifies the observable behavior, invariants, and test coverage
for four runtime-hardening issues:

- **#1264** — `useSorobanWrite` must confirm ledger inclusion before reporting success
- **#1263** — Startup ordering and readiness gating for money-handling routes
- **#1262** — XDR worker pool must respect container CPU limits
- **#1260** — `adminConfig` routes must receive the initialized `adminAuth` middleware

---

## #1264 — Soroban write confirmation before success

### Problem

`frontend/src/hooks/useSoroban.js` (`useSorobanWrite`) calls
`server.sendTransaction(...)` and immediately does:

```js
setResult(submitRes);
if (options.onSuccess) options.onSuccess(submitRes);
return submitRes;
```

`sendTransaction` resolves for several non-final statuses rather than throwing.
Only `PENDING` means the transaction was accepted for inclusion; `SUCCESS` is
only known from `getTransaction(hash)` after a ledger closes. Treating
submission as success fires optimistic balance updates, success toasts, and
backend recording for transactions that were rejected at submission or later
failed on-chain.

### Required behavior

After signing and submitting, the hook must run a two-phase lifecycle:

1. **Submission.** Inspect `submitRes.status`.
2. **Confirmation.** Only for `PENDING`, poll `server.getTransaction(hash)`
   until a terminal state or timeout.

#### Submission status handling

| `sendTransaction` status | Meaning | Hook action |
| --- | --- | --- |
| `PENDING` | Accepted by the RPC and queued for ledger inclusion | Begin confirmation polling with `submitRes.hash` |
| `DUPLICATE` | Transaction was already submitted previously | Fail at submission with `SUBMISSION_DUPLICATE` |
| `TRY_AGAIN_LATER` | RPC is congested; no acceptance | Fail at submission with `SUBMISSION_RETRY_LATER` |
| `ERROR` | Rejected at submission (invalid/expired/insufficient resource) | Fail at submission with `SUBMISSION_REJECTED` and surface the result code |
| anything else | Unexpected response | Fail at submission with `SUBMISSION_REJECTED` |

Any status other than `PENDING` is a failure at submission. No polling starts
and neither `onSuccess` nor a success `result` is produced.

#### Confirmation polling

| `getTransaction` status | Meaning | Hook action |
| --- | --- | --- |
| `SUCCESS` | Transaction is included in a closed ledger and executed successfully | Terminal success |
| `FAILED` | Transaction is included in a closed ledger and failed | Terminal failure with `TX_FAILED` and result code |
| `NOT_FOUND` | Not yet observed in a ledger | Keep polling until `timeoutMs` elapses |
| anything else | Unexpected response | Treat as `NOT_FOUND` while time remains |

- Poll interval defaults to `options.pollIntervalMs ?? 2000`.
- Timeout defaults to `options.timeoutMs ?? 60_000`.
- A timeout produces `TX_CONFIRMATION_TIMEOUT` and includes the transaction
  hash in the error details.
- Confirmation polling must stop immediately on success, failure, timeout, or
  component unmount/abort; no further `onSuccess`/`onError` calls after abort.

#### Callbacks and return values

| Outcome | `result` state | Callback |
| --- | --- | --- |
| Confirmed `SUCCESS` | Confirmed transaction response (`hash`, `status: 'SUCCESS'`, `resultXdr`, ledger metadata) | `options.onSuccess(confirmed)` only after `SUCCESS` |
| Submission failure | remains `null` | `options.onError(error, mappedError)` with submission code |
| On-chain `FAILED` | remains `null` | `options.onError(error, mappedError)` with result code |
| Timeout | remains `null` | `options.onError(error, mappedError)` with `TX_CONFIRMATION_TIMEOUT` |

The hook's promise resolves only on confirmed `SUCCESS` and rejects on every
failure path. `onSuccess` is never invoked before confirmation.

#### Error codes

| Code | When |
| --- | --- |
| `SUBMISSION_REJECTED` | `sendTransaction` returned `ERROR` or an unknown status |
| `SUBMISSION_RETRY_LATER` | `sendTransaction` returned `TRY_AGAIN_LATER` |
| `SUBMISSION_DUPLICATE` | `sendTransaction` returned `DUPLICATE` |
| `TX_FAILED` | `getTransaction` reached terminal `FAILED` |
| `TX_CONFIRMATION_TIMEOUT` | No terminal state within `timeoutMs` |

The existing `withRetry` helper continues to retry only transient 429/503
transport errors; it must not retry a resolved non-`PENDING` submission status.

#### Mock-wallet mode

When `import.meta.env.DEV && import.meta.env.VITE_MOCK_WALLET === "true"`, the
local mock path may continue to complete immediately with its synthetic hash;
no RPC confirmation is possible in that mode and the existing
`MOCK_TX_FAILURE` branch still rejects.

#### Tests

Extend `frontend/src/test/useSoroban.test.js` with:

- one test per `sendTransaction` status (`PENDING`, `DUPLICATE`,
  `TRY_AGAIN_LATER`, `ERROR`);
- polling `NOT_FOUND` → `SUCCESS` calls `onSuccess` once with the confirmed
  response;
- polling `NOT_FOUND` → `FAILED` calls `onError` with the result code and never
  calls `onSuccess`;
- timeout leaves no success callback and reports `TX_CONFIRMATION_TIMEOUT`;
- the existing happy-path test asserts `getTransaction` was polled before
  `onSuccess`.

---

## #1263 — Startup ordering and readiness gate

### Problem

`backend/src/app.js` declares `analyticsRoutes = null` and
`purchasesRoutes = null` (along with other services) and creates them inside
`initializeApp()` after awaited initialization (Redis limiter, endpoint limiter,
IP access control, database, transaction service). The mount wrappers for
`/api/v1/purchases`, `/api/purchases`, `/api/v1/analytics`, `/api/analytics`,
and `/api/v1/admin` return `503 SERVICE_UNAVAILABLE` while those locals are
still `null`.

At the same time, `GET /health` answers `200` as soon as Express is serving (and
Redis is reachable), without checking whether initialization finished. Both
`k8s/backend-deployment.yaml` (`livenessProbe` and `readinessProbe`) and
`render.yaml` (`healthCheckPath`) point at `/health`, so a pod can be declared
ready while money-handling routes still return 503.

### Required behavior

#### Initialization state machine

`app.js` tracks a single module-level state:

| State | Meaning |
| --- | --- |
| `initializing` | Module loaded; `initializeApp()` not yet completed |
| `ready` | Database connected, services created, all routes bound |
| `failed` | `initializeApp()` threw; the process should exit non-zero |

Transition to `ready` happens only after every awaited initialization step —
including GraphQL federation setup — has resolved. A rejected
`initializeApp()` transitions to `failed` and never to `ready`.

#### Readiness vs liveness

| Endpoint | Purpose | Response |
| --- | --- | --- |
| `GET /health` | Liveness/process + dependency health | Unchanged: dependency status (`200` or `503` when a configured dependency is unreachable); does not claim route readiness |
| `GET /ready` | Readiness | `503` with `{ status: 'starting', ready: false, code: 'SERVICE_INITIALIZING' }` until `ready`; `503` with `{ status: 'failed', ready: false, code: 'SERVICE_INIT_FAILED' }` after failure; `200` with `{ status: 'ready', ready: true }` once `ready` |

`/ready` is read-only and must not trigger initialization.

#### Request gate during startup

Requests to uninitialized money-handling routes before `ready` respond with:

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 1
Content-Type: application/json

{
  "error": "Service is still initializing",
  "code": "SERVICE_INITIALIZING"
}
```

After `ready`, no route returns `SERVICE_UNAVAILABLE` for an uninitialized
local; a missing service indicates a bug.

#### Server and probe ordering

- `backend/src/server.js` already `await`s `initializeApp()` before calling
  `app.listen(...)`. Keep this ordering and fail fast: if initialization
  rejects, log the error and exit with a non-zero code instead of listening.
- Kubernetes: point `readinessProbe` at `GET /ready`; keep `livenessProbe` on
  `GET /health` (restarting on dependency blips is undesirable).
- Render: set `healthCheckPath` to `/ready` so traffic is not routed before
  initialization completes.
- No second `app.listen()` path may bypass the ready transition (tests that
  need the uninitialized state must import `app` and call `initializeApp()`
  explicitly).

#### Startup order (reference)

| Step | Work | Awaited |
| --- | --- | --- |
| 1 | Security headers, CORS, JSON limit, sanitization, SQL guard wrapper mounted at module load | No |
| 2 | `initializeRedisLimiter()` | Yes |
| 3 | `initializeEndpointLimiter()` | Yes |
| 4 | `initializeIPAccessControl()` | Yes |
| 5 | `initDatabase(NODE_ENV)` | Yes |
| 6 | SQL injection guard routes + `createApiKeyService` + `createAdminAuth` | No |
| 7 | `createTransactionService`, analytics/purchases/admin-config routes | No |
| 8 | `createFederatedGraphQLServer(...)` | Yes |
| 9 | Mark `ready` | — |

#### Tests

Add a startup-ordering test (extend `backend/__tests__/health.test.js` or a new
`startupReadiness.test.js`):

- before `initializeApp()` resolves, `GET /ready` is `503` and
  `GET /api/v1/purchases` is `503` with `code: SERVICE_INITIALIZING` and a
  `Retry-After` header;
- immediately after `initializeApp()` resolves, `GET /ready` is `200` and
  `GET /api/v1/purchases` no longer returns `SERVICE_INITIALIZING`;
- a failing initialization transitions `/ready` to the failed response.

---

## #1262 — Container-aware XDR worker pool sizing

### Problem

`IndexingEngine` (`backend/src/services/indexingEngine.js`) sizes its
`worker_threads` pool with:

```js
const numCores = os.cpus().length;
```

In containers, `os.cpus()` reports the node's physical/logical cores, not the
cgroup CPU limit. With `k8s/backend-deployment.yaml` requesting `100m` and
limiting CPU to `500m` (and two replicas), each replica can spawn dozens of
workers competing for half a CPU, causing CFS throttling, scheduling latency,
and memory pressure from per-worker heaps.

### Required behavior

Pool size is resolved in this precedence order:

1. **`XDR_WORKERS` environment variable** — if set, it must parse as a positive
   integer. An invalid value (non-numeric, zero, negative, fractional) is a
   configuration error: log explicitly and fail startup; do not silently fall
   back to a default.
2. **cgroup-aware CPU limit** — read the container CPU quota:
   - cgroup v2: `/sys/fs/cgroup/cpu.max` (`<quota> <period>`, with `max` meaning
     unlimited);
   - cgroup v1: `/sys/fs/cgroup/cpu/cpu.cfs_quota_us` and
     `/sys/fs/cgroup/cpu/cpu.cfs_period_us` (`-1` quota means unlimited);
   - quota cores = `max(1, floor(quota / period))` for a finite quota.
3. **`os.availableParallelism()`** — when available, use it as the node's
   available parallelism (accounts for affinity); combine with the cgroup limit
   by taking the minimum. If `availableParallelism` is unavailable, fall back to
   `os.cpus().length`.
4. **Floor** — the resolved pool size is always at least `1`.

To keep the default footprint small inside constrained containers, the default
when neither `XDR_WORKERS` nor a cgroup quota is present is
`Math.min(availableParallelism, DEFAULT_MAX_WORKERS)` where
`DEFAULT_MAX_WORKERS = 4`. A finite cgroup quota limits the pool to its quota
cores; operators wanting a different size set `XDR_WORKERS` explicitly (for
example `XDR_WORKERS=2` for a `500m` limit).

### Metrics

Expose the pool state through the existing Prometheus registry in
`backend/src/services/metricsService.js` (using the existing idempotent
`getOrRegister` helper):

| Metric | Type | Meaning |
| --- | --- | --- |
| `xdr_worker_pool_size` | Gauge | Number of workers spawned in the pool |
| `xdr_worker_queue_depth` | Gauge | Tasks currently waiting in `taskQueue` |
| `xdr_worker_active` | Gauge | Tasks currently assigned to a worker |

Update `xdr_worker_queue_depth` whenever a task is enqueued, dispatched, or
settled, and `xdr_worker_active` on start/completion, so a constrained pool
shows queue growth before it turns into ingestion lag.

### Tests

Add unit tests for the sizing resolver and engine:

- `XDR_WORKERS=3` produces a pool of 3;
- `XDR_WORKERS=0`, `-1`, `abc`, `1.5` are rejected;
- cgroup v2 `cpu.max` (`50000 100000` → 1; `200000 100000` → 2; `max 100000`
  → falls through) and v1 quota/period (`-1` → falls through) select the
  expected sizes;
- `availableParallelism` vs host `os.cpus().length` uses the minimum;
- the gauge values reflect enqueue, dispatch, and completion;
- the existing `backend/__tests__/indexingEngineReorg.test.js` tests continue to
  pass.

---

## #1260 — `adminConfig` routes use initialized `adminAuth`

### Problem

`backend/src/routes/adminConfig.js` imports the legacy `adminAuth` wrapper from
`middleware/auth.js` at module load and passes that captured function reference
to every `router.get(...)` / `router.patch(...)` registration inside
`createAdminConfigRoutes()`. `app.js` initializes its own local `adminAuth` and
calls `configureAdminAuth(adminAuth)`, but the placeholder captured by the
router is not replaced by reassigning `app.js`'s local; every request to the
admin config routes fails authentication instead of validating the caller's
API key. In addition, the legacy mutable export in `middleware/auth.js`
(`configureAdminAuth`, `activeAdminAuth`, and the fallback `adminAuth`) is a
hidden global that makes middleware initialization order fragile.

### Required behavior

1. **Pass the middleware explicitly.** Change the route factory signature to
   accept the initialized middleware, matching webhooks and analytics:

   ```js
   export function createAdminConfigRoutes(adminAuth) { ... }
   ```

   The route module must not import `adminAuth` from `middleware/auth.js`.
   Every `/config` route uses the `adminAuth` parameter (including
   `GET /config`, `PATCH /config`, `PUT /config`, `GET /config/validate`,
   `POST /config/reset`, `GET /config/audit`, `POST /config/export`,
   `POST /config/import`).

2. **Mount with the real middleware.** In `app.js`, call
   `createAdminConfigRoutes(adminAuth)` after
   `adminAuth = createAdminAuth(apiKeyService)`.

3. **Delete the legacy mutable export.** Remove `configureAdminAuth`,
   `activeAdminAuth`, and the deprecated `adminAuth` wrapper from
   `middleware/auth.js`. `createAdminAuth(apiKeyService)` is the only way to
   build the middleware, and its return value is passed to route factories.

4. **Behavior after the fix.**

   | Request to `/api/v1/admin/config` (or `/api/admin/config`) | Result |
   | --- | --- |
   | No `x-api-key` header | `401` with `MISSING_API_KEY` |
   | Invalid, revoked, or expired key | `401` with `INVALID_API_KEY` |
   | Valid admin API key | `200` with the current config |

   An authorized key must reach `GET /config` and receive the configuration
   payload (`pricePerShare`, `totalShares`, pause flags, etc.). The middleware
   is the same `createAdminAuth` instance used by the other admin routes, so
   its validation path and error codes are identical.

5. **Route registration timing.** All admin config routes are registered inside
   `createAdminConfigRoutes(adminAuth)` before requests can reach them; they are
   not re-bound after import. The route factory must still be called only after
   `adminAuth` has been created.

### Tests

- In `backend/__tests__/` add a test that creates an API key via
  `apiKeyService`, mounts the app through `initializeApp()`, sends
  `GET /api/v1/admin/config` with `x-api-key`, and asserts `200` plus a config
  shape.
- Also assert unauthenticated requests receive `401 MISSING_API_KEY` (not
  `500`/`503`), proving the real middleware is active.
- Grep-level/static check or unit test that `routes/adminConfig.js` does not
  import `adminAuth` from `middleware/auth.js`.

---

## Acceptance-Criteria Mapping

| Issue | Criterion | Resolution |
| --- | --- | --- |
| #1264 | Non-`PENDING` statuses fail at submission | Submission status table; no polling or success on `DUPLICATE`, `TRY_AGAIN_LATER`, `ERROR` |
| #1264 | Poll `getTransaction` until terminal state with timeout | Polling contract with `pollIntervalMs`/`timeoutMs`, `SUCCESS`/`FAILED`/`NOT_FOUND` handling and `TX_CONFIRMATION_TIMEOUT` |
| #1264 | `onSuccess` only on `SUCCESS`; surface result code on failure | Callback semantics and error codes |
| #1264 | Tests for each status | Test matrix for submission statuses and confirmation outcomes |
| #1263 | Readiness gated on completed initialization | Initialization state machine and `/ready` readiness contract |
| #1263 | Startup-ordering test for immediate purchases request | Test specified for `503 SERVICE_INITIALIZING` before and success after init |
| #1262 | Use `availableParallelism`/cgroup limits or `XDR_WORKERS` with small default | Precedence rules, cgroup v1/v2 parsing, `DEFAULT_MAX_WORKERS = 4`, validation of `XDR_WORKERS` |
| #1262 | Expose pool size and queue depth metrics | `xdr_worker_pool_size`, `xdr_worker_queue_depth`, `xdr_worker_active` gauges |
| #1260 | `createAdminConfigRoutes` takes middleware parameter | Explicit parameter and updated `app.js` call |
| #1260 | Delete legacy mutable export | Removal of `configureAdminAuth`/`activeAdminAuth`/wrapper |
| #1260 | Test authorized key reaches `GET /config` | Test specified for `200`, plus `401` for missing/invalid key |

## Validation

```bash
# Frontend hook tests (#1264)
cd frontend && npm test -- src/test/useSoroban.test.js

# Backend startup, health, indexing and admin-config tests (#1263, #1262, #1260)
cd backend && npm test

# Lint both packages
npm run lint
```
