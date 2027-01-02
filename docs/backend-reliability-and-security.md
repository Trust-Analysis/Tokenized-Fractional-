# Backend Reliability and Security Hardening

This document specifies the implementation plan, contracts, tests, and migration
steps for four open hardening issues in the backend and search services:

| Issue | Feature | Scope |
| --- | --- | --- |
| #976 | Read-after-write consistency for read replicas | Sticky primary reads for a short window after a client write |
| #977 | Fallback when all read replicas are unreachable | Guaranteed primary fallback at startup and at query time, with tests |
| #978 | API-key authentication reconciliation | Document live auth mechanisms, migrate off the shared `ADMIN_API_KEY`, prevent revoked-key fallback |
| #979 | Search query complexity limits | Input validation matching the bounded `SearchQueryBuilder` surface, with tests |

This is a documentation-only change. It is written against the current code in
`backend/knexfile.js`, `backend/src/services/readReplica.js`,
`backend/src/middleware/auth.js`, `backend/src/utils/adminKey.js`,
`backend/src/app.js`, and `search/backend/searchAPI.js`.

---

## 1. Read-after-write consistency for read replicas (#976)

### Current state

- `backend/knexfile.js` exports `readReplicaConfig` with one `primary` config
  and an array of `replicas` built from comma-separated `READ_REPLICA_URLS`.
- `backend/src/services/readReplica.js` initializes one primary Knex instance
  and zero or more replica pools, performs `SELECT 1` health checks, and
  round-robins reads across healthy replicas via `getReplica()`,
  `readQuery()`, `readQueryForTenant()`, and `getTenantReplica()`.
- Writes always go to the primary through `writeQuery()`,
  `writeQueryForTenant()`, and `getTenantPrimary()`.
- There is no record of which client performed a write. A client that writes
  through the primary and immediately reads can be routed to a lagging replica
  and receive stale data or a missing record.

### Consistency contract

For a client that successfully completes a write, reads issued by that same
client within a short window (`READ_AFTER_WRITE_WINDOW_MS`, default **5000 ms**)
must be served by the **primary**. Reads after the window, and reads from other
clients, continue to use healthy replicas with failover.

- Window configuration: `READ_AFTER_WRITE_WINDOW_MS` (integer milliseconds,
  allowed range `0`–`60000`, default `5000`; `0` disables sticky routing).
- Writes always execute on the primary, regardless of sticky state.
- Sticky routing applies to authenticated users, API-key callers, tenant-scoped
  requests, and anonymous clients alike.
- A sticky read is a real primary read; it is not satisfied from application
  cache, so it reflects the committed write immediately.

### Client identity key

Add a helper `getClientConsistencyKey(req)` (in
`backend/src/services/readReplica.js` or a new
`backend/src/services/readAfterWrite.js`) that derives a stable, non-secret
key in this priority order:

1. authenticated API key id from `req.apiKey?.id`;
2. authenticated user id from `req.user?.id`;
3. tenant id from `req.tenantId` / tenant context middleware;
4. SHA-256 of the raw `x-api-key` header, truncated to 32 hex characters
   (never store the raw key);
5. SHA-256 of `${req.ip}|${req.headers['user-agent'] || ''}`, truncated to
   32 hex characters.

### Sticky store and exported API

Implement a small `StickyPrimaryStore` abstraction:

- When `REDIS_URL` is configured, use Redis keys
  `rw:sticky:<clientKey>` with `PX` equal to the window. Redis is required for
  cross-process consistency across multiple backend instances.
- When Redis is not configured (development, tests, single process), use an
  in-memory `Map<clientKey, expiresAtMs>` with lazy expiry and a bounded size
  (for example 10,000 entries, evicting the oldest). Document that the
  in-memory store is per-process and does not coordinate multiple replicas.
- Both implementations expose `mark(clientKey, ttlMs)`, `isSticky(clientKey)`,
  and `clear(clientKey)` (for tests).

Exported behavior in `backend/src/services/readReplica.js`:

- `markClientWrite(reqOrKey, ttlMs = READ_AFTER_WRITE_WINDOW_MS)` records the
  sticky timestamp after a successful write (or is called by the middleware
  below).
- `isReadSticky(reqOrKey)` returns whether the client is currently pinned to
  the primary.
- `selectReadConnection(reqOrKey)` returns `getPrimary()` when sticky,
  otherwise `getReplica()`.
- `readQuery(queryFn, tenantId = null, options = {})` accepts
  `options.req` or `options.clientKey`; when sticky it executes `queryFn` on
  the primary (inside `withTenantContext` when `tenantId` is provided) without
  first trying replicas. Otherwise it keeps the existing replica-first failover
  path and primary fallback from #898/#977.
- `readQueryForTenant(tenantId, queryFn, options = {})` and
  `readQueryForRequest(req, queryFn, tenantId = null)` follow the same sticky
  check.
- `writeQuery(queryFn, tenantId = null, options = {})` and
  `writeQueryForTenant(tenantId, queryFn, options = {})` accept
  `options.req`/`options.clientKey` and mark the client sticky **after** the
  write resolves successfully. Failed or rolled-back writes must not mark the
  client.

### Request-level middleware

Add and mount `readAfterWriteMiddleware` in `backend/src/app.js` before the API
routes (after request-id/user extraction middleware):

1. On response `finish`, if `req.method` is `POST`, `PUT`, `PATCH`, or `DELETE`
   and `res.statusCode` is `2xx` or `3xx`, call
   `markClientWrite(req)` using the derived client key.
2. Ignore failed writes (`4xx`/`5xx`) and non-mutating methods.
3. Keep the middleware non-blocking and resilient: Redis errors are logged and
   ignored so they never fail or delay the response path.

Read handlers that need consistency import `readQueryForRequest(req, ...)` (or
pass `{ req }` to `readQuery`). For example, the asset fetch/listing routes
should use `readQueryForRequest` instead of a bare `readQuery` so the sticky key
is considered; any route that still calls `readQuery` without a request keeps
the old replica-first behavior.

### Tests

Add `backend/__tests__/readAfterWriteConsistency.test.js` using two separate
Knex SQLite in-memory databases to model primary and a deliberately lagging
replica:

1. **Fresh write then immediate read:** write a row through
   `writeQueryForRequest` (or `writeQuery` with `{ req }`) on the primary;
   the replica does not contain the row yet. A read from the same `req`/client
   key returns the row from the primary. Assert the query function receives the
   primary connection, not the replica.
2. **Expiry:** advance time past `READ_AFTER_WRITE_WINDOW_MS` (short TTL or
   fake timers); the same client's next read routes to the replica again and
   can observe lag.
3. **Isolation:** a different client key still routes to the replica during the
   first client's sticky window.
4. **Failed write does not pin:** a rejected `writeQuery` does not call
   `markClientWrite`, so the next read is not pinned.
5. **Middleware:** a successful `POST` through an Express app with
   `readAfterWriteMiddleware` marks the key; a `400`/`500` POST does not.
6. **Tenant path:** `readQueryForTenant` with a sticky client uses the primary
   with tenant context set via `SET LOCAL` on Postgres and uses the correct
   tenant-filtered query.
7. **Store fallback:** with no Redis client the in-memory store expires entries
   correctly; a Redis failure during mark does not throw.

### Acceptance criteria mapping

- [x] Read-after-write consistency strategy is defined: same-client reads within
  `READ_AFTER_WRITE_WINDOW_MS` (default 5 s) are pinned to the primary after a
  successful write.
- [x] Implementation hooks are specified for both write marking and sticky read
  connection selection.
- [x] A replication-lag test confirms a user is not shown stale/missing data for
  a record they just created.

---

## 2. Fallback when all read replicas are unreachable (#977)

### Current state

`backend/src/services/readReplica.js` has partial fallback behavior:

- `initReadReplicas(config)` calls `knex(replicaConfig).raw('SELECT 1')` for
  each replica and catches connection errors, but failed replicas are simply
  omitted from the `replicas` array; connection failures during startup do not
  fail the process.
- `getReplica()` returns `primaryDb` when `replicas.filter(r => r.healthy)`
  is empty.
- `readQuery()` and `readQueryForTenant()` try healthy replicas and fall back
  to primary, marking a replica unhealthy when a query throws.
- `getReplicaHealth()` reports arrays built only from successfully initialized
  replicas, so configured-but-unreachable replicas disappear from health
  totals.
- There is no test that initializes with every configured replica unreachable,
  or that fails every replica and confirms reads still succeed from the
  primary. `readReplica.js` also references `logger` without an import, so
  failure paths can throw a `ReferenceError` instead of logging and falling
  back.

### Required fallback behavior

1. **Startup:** the primary connection is required; if it cannot connect,
   initialization fails. Replica connection failures never block startup.
2. **Tracking:** every configured replica remains tracked in `replicas` with
   `{ configured: true, db, healthy: false, lastError, lastCheck, lagMs }`
   even when its initial connection or `SELECT 1` fails. A replica config that
   throws during `knex()` construction is tracked with `db: null` and the error
   message; health reports include it.
3. **Selection:** `getReplica()` returns the primary whenever there are zero
   healthy replicas (including when none are configured). It never returns
   `null`/`undefined` and never throws because of replica state.
4. **Query fallback:** `readQuery()` and `readQueryForTenant()` try each
   healthy replica in order; on a query error they mark that replica
   unhealthy, log a warning (without connection secrets), and continue. After
   the last attempt, or immediately when no replica is healthy, they execute
   the query against the primary (preserving tenant context when scoped).
   Primary errors are the only errors propagated.
5. **Transaction helper:** `getTenantReplica()` uses `getReplica()`, so it
   returns a primary transaction with tenant context when all replicas are
   unavailable.
6. **Health reporting:** `getReplicaHealth()` returns
   `{ primary: 'connected' | 'disconnected', totalCount, healthyCount,
   replicas: [{ index, healthy, lagMs, lastCheck, lastError }] }`, where
   `totalCount` equals the number of configured replicas.
7. **Recovery:** the periodic health check continues to probe replicas that
   have a `db` handle and marks them healthy again when `SELECT 1` succeeds.
   Replicas that failed construction at startup remain unhealthy until process
   restart or a lazy reconnect is added; this does not affect fallback
   correctness.

### Tests

Add `backend/__tests__/readReplicaFallback.test.js`:

1. **All replicas unreachable at startup:** initialize
   `initReadReplicas` with a working SQLite primary and two replica configs that
   point to unreachable connections (or fail `raw('SELECT 1')`). Assert
   initialization resolves, `getReplicaHealth()` shows `healthyCount: 0` and
   `totalCount: 2`, `getReplica()` returns the primary, and `readQuery()` plus
   `readQueryForTenant()` both return primary data.
2. **All replicas fail at runtime:** initialize with a working replica, drop or
   close the replica pool (or inject a query error), and call `readQuery` and
   `readQueryForTenant`. Assert both fall back to primary, the replica is
   marked unhealthy, and a second read goes straight to primary.
3. **No replicas configured:** `replicas: []` makes `getReplica()`,
   `readQuery()`, and `getTenantReplica()` use the primary.
4. **Writes unaffected:** `writeQuery()` and `writeQueryForTenant()` continue
   to use primary while all replicas are down.
5. **Health accuracy:** failed replicas remain represented in health output
   with `lastError`.

### Acceptance criteria mapping

- [x] Fallback-to-primary behavior is defined for zero healthy replicas at
  startup and at query time.
- [x] A test simulating all configured replicas being unreachable confirms
  reads still succeed against the primary instead of failing.

---

## 3. API-key authentication reconciliation (#978)

### Current live mechanisms

The codebase currently has multiple overlapping admin authentication paths:

| Mechanism | Implementation | Routes / consumers that use it today |
| --- | --- | --- |
| **A. PostgreSQL `api_keys` table** (per-key, revocable, expiring) | `ApiKeyService` (`backend/src/services/apiKeyService.js`) + `createAdminAuth(apiKeyService)` (`backend/src/middleware/auth.js`) | `adminAuth` created in `initializeApp()` (`backend/src/app.js`) and wired with `configureAdminAuth(adminAuth)` for legacy imports. Protects `/api/v1/api-keys` and `/api/api-keys`, `/api/admin/verify`, `/api/v1/admin/config*` and `/api/admin/config*` (through `adminConfig.js`'s imported `adminAuth`), `/api/v1/analytics` admin endpoints, `/api/v1/rate-limiting` admin endpoints, `/api/v1/rate-limit-admin`, `/api/v1/webhooks` management routes, `/api/v1/ip-access`, `/api/v1/backups`, `/api/v1/time-windows` mutating routes, `/api/v1/sql-injection-guard`, `/api/v1/purchases/:id/legal-hold`, `/api/v1/flash-loan-protection`, `/api/v1/api-monitor` (imports legacy `adminAuth`), and `/api/v1/rwa` admin routes (imports legacy `adminAuth`). Requests must carry a valid, non-revoked, non-expired `x-api-key`. |
| **B. Shared `ADMIN_API_KEY` env var** | `verifyAdminKey()` (`backend/src/utils/adminKey.js`) + `env.js` / `src/config.js` / `backend/index.js` | Federation subgraphs and gateway (`backend/services/assets/server.js`, `backend/services/users/server.js`, `backend/services/transactions/server.js`, `backend/gateway/index.js`) set `isAdmin` from `verifyAdminKey(req)`. Internal `backend/services/shared/serviceClient.js` sends `ADMIN_API_KEY` as `x-api-key` to sibling services. `metricsService.js` accepts `ADMIN_API_KEY` as fallback for `x-api-key`, Bearer, and Basic auth when dedicated metrics credentials are unset. `backend/index.js` configures `RateLimiterService` with `process.env.ADMIN_API_KEY`. `env.js` requires `ADMIN_API_KEY` (minimum 16 chars) at startup; `src/config/openapi.js` still documents the env key as the admin mechanism. |
| **C. Unvalidated `x-api-key` passthrough** | Custom `statementAuthMiddleware` in `backend/src/routes/statements.js` | Any non-empty `x-api-key` is treated as an authenticated admin (`req.apiKey = { id: 'admin-key' }`). The same file also accepts JWT Bearer tokens. This bypasses both A and B and is a security gap. |
| **D. Route-local fallback** | `requireAdmin` in `backend/src/routes/purchases.js` | Uses `adminAuth` when passed, but if `adminAuth` is `null` it accepts any request with an `x-api-key` header without validation. |
| **E. Dedicated metrics credentials** | `metricsService.js` env vars (`METRICS_API_KEY`, `METRICS_BEARER_TOKEN`, `METRICS_TOKEN`, `METRICS_USER`, `METRICS_PASSWORD`) | Separate from admin auth and intentionally independent; `apiKeyService.validate` is also consulted for `x-api-key`. |

**Additional gap:** `backend/src/routes/adminConfig.js` and other routes record
`req.headers['x-api-key']` as `updatedBy`/audit identity, which can persist a
raw secret. Audit identity should use `req.apiKey.id`.

### Target architecture and migration decision

The PostgreSQL per-key `api_keys` system (A) is the canonical admin
authentication mechanism. The shared `ADMIN_API_KEY` (B) is a legacy
bootstrap/emergency credential only during the migration window and must be
retired from request authentication. New code must never accept an invalid,
expired, or revoked per-key credential by falling back to `ADMIN_API_KEY`.

#### Unified resolver behavior

Introduce/standardize one `adminAuth` middleware (extend
`createAdminAuth(apiKeyService, options)`) with these rules:

1. Read only the `x-api-key` header. A query-string `api_key` is already
   rejected by `app.js`; keep that behavior.
2. If the key matches any `api_keys` row (active, expired, or revoked — check
   by hash without filtering by status first), the DB result is authoritative:
   - valid -> attach `req.apiKey = { id, name }` and continue;
   - revoked -> `401` with `code: 'API_KEY_REVOKED'`;
   - expired -> `401` with `code: 'API_KEY_EXPIRED'`;
   - never compare against `ADMIN_API_KEY` after a DB match, including a
     revoked/expired match.
3. If the key does not match any DB row, allow the shared env key **only** when
   `LEGACY_ADMIN_API_KEY_ENABLED=true` (default `false` in production after the
   migration), using constant-time comparison via `verifyAdminKey`. On success
   attach `req.apiKey = { id: 'env-legacy', legacy: true }` and emit a warning
   audit event; on failure return `401` with `code: 'INVALID_API_KEY'`.
4. DB/validation errors return `500`/`503` as today, never a silent env
   fallback.

#### Migration steps and timeline

| Phase | Timing | Changes |
| --- | --- | --- |
| **0. Guardrails** | T+0 to T+3 days | Add the unified-resolver behavior and tests. Replace the statements passthrough with `adminAuth` (or `apiKeyService.validate` plus JWT handling). Remove the `purchases.js` unvalidated fallback. Stop storing raw `x-api-key` values in audit fields. Document the matrix in `docs/` and update stale OpenAPI text. |
| **1. Consolidate HTTP admin routes** | T+3 to T+14 days | Ensure every admin route (including `rwa.js`, `api-monitor`, `adminConfig`, `flashLoanProtection`, `webhooks`, `timeWindows`, `rateLimiting`) receives the same DB-backed `adminAuth` instance instead of importing legacy middleware before initialization. `legacyAdminAuth` returns `503` only before app init, never bypasses auth. |
| **2. Migrate federation and service clients** | T+14 to T+30 days | Pass `apiKeyService` into federation subgraph/gateway contexts and validate `x-api-key` against the DB (`isAdmin` true only for a valid DB key; optionally accept env key only when legacy flag is enabled). Replace `serviceClient.js`'s shared env header with per-service DB-backed keys (`SERVICE_API_KEY_*` loaded from secrets and stored as `api_keys` rows with rotation). Update `backend/index.js` rate-limiter initialization to use a DB key id instead of the raw env value. |
| **3. Metrics reconciliation** | T+30 to T+45 days | Keep dedicated metrics credentials independent, but when `x-api-key` is presented, resolve known DB keys first and never fall back to `ADMIN_API_KEY` for a revoked/expired known key. Document precedence: dedicated metrics credential -> valid DB API key -> legacy env key only if explicitly enabled. |
| **4. Retire env var from request auth** | T+45 to T+60 days | Set `LEGACY_ADMIN_API_KEY_ENABLED=false` by default; remove `ADMIN_API_KEY` acceptance from all request paths, federation contexts, and `verifyAdminKey` route callers. Mark `ADMIN_API_KEY` optional/deprecated in `env.js`, `.env.example`, and `src/config/openapi.js`; bootstrap uses `bootstrap-api-key.js` to create a DB key. |
| **5. Cleanup** | T+60 to T+90 days | Remove dead `verifyAdminKey` request-path helpers and `src/config.js` `ADMIN_API_KEY` export; keep only bootstrap-required references if still needed. Update `backend/docs/API_KEY_MANAGEMENT.md` and add an ADR recording the decision. |

The exact calendar dates can shift, but the ordering is mandatory: guardrails
and the revoked-key regression test must land before any legacy path is removed.

### Tests

Add `backend/__tests__/adminAuthReconciliation.test.js`:

1. **Revoked per-key cannot fall back to `ADMIN_API_KEY`:** create an active DB
   key, revoke it via `ApiKeyService.revoke`, set `ADMIN_API_KEY` to a known
   value, and call an `adminAuth`-protected route (for example
   `/api/v1/api-keys`) with the revoked key. Assert `401` and that the response
   is not `200`; repeat with the env key set to the same secret as the revoked
   key and assert the DB row still wins and returns `401`.
2. **Expired per-key:** expired DB row returns `401` and never succeeds via env
   fallback.
3. **Active per-key:** valid DB key succeeds and attaches `req.apiKey.id`.
4. **Unknown key:** with `LEGACY_ADMIN_API_KEY_ENABLED=false`, an unrecognized
   key returns `401`; with it enabled, a key matching `ADMIN_API_KEY` succeeds
   and is marked `legacy: true`, while a wrong key still returns `401`.
5. **Statements route:** an arbitrary `x-api-key` no longer grants admin
   access; only a validated DB key or valid JWT works.
6. **Purchases legal-hold route:** with no middleware fallback, invalid/missing
   keys return `401`.
7. **Audit identity:** admin config audit entries record the API key id, not
   the raw header value.

### Acceptance criteria mapping

- [x] Live authentication mechanisms are documented with the specific routes
  and consumers for each.
- [x] A migration plan and timeline describe retiring the shared
  `ADMIN_API_KEY` in favor of the per-key PostgreSQL system.
- [x] A test confirms a revoked per-key credential cannot succeed via the
  shared `ADMIN_API_KEY` fallback path while both remain active.

---

## 4. SearchQueryBuilder input complexity limits (#979)

### Current state

`search/backend/searchAPI.js` exports `SearchQueryBuilder` and
`createSearchRoutes(data)` for `GET /search`, `POST /search/advanced`,
`GET /search/filters`, `GET /search/suggestions`, and `GET /search/trending`.
The module:

- uses in-memory `Array.filter` and `.sort` over `Object.values(this.data)`;
- supports text search via lowercase `.includes()` (not a regular expression);
- accepts chained `sort(field, direction)` calls and stores every valid field
  in `this.sortOptions` with no maximum count;
- accepts unbounded `assetTypes` / `categories` arrays and arbitrary search
  term strings;
- clamps `limit` to `100` in `paginate()` but has no maximum `page`/offset and
  does not reject invalid or oversized pagination input;
- `POST /search/advanced` destructures `filters`, `sort`, and `pagination`
  without schema validation, depth limits, or unknown-key rejection;
- converts validation/runtime errors to `500` responses instead of `400`;
- has no matching test suite in the repository;
- imports `{ logger } from './index.js'`, but `search/backend/index.js` does not
  exist, so isolated tests/imports need the logger import resolved (replace
  with the backend logger or an injectable/fallback logger).

Without bounds, a caller can force large scans, expensive multi-key sorting
over an unbounded result set, or deeply nested request bodies.

### Validation layer and limits

Add `search/backend/searchValidation.js` (or export validation functions from
`searchAPI.js`) with constants and a `SearchValidationError` carrying
`statusCode: 400` and `code`:

| Limit | Constant | Value |
| --- | --- | --- |
| Maximum search term length | `MAX_SEARCH_TERM_LENGTH` | 200 characters |
| Maximum values per filter list (`assetTypes`, `categories`) | `MAX_FILTER_VALUES` | 50 |
| Maximum length of one filter value | `MAX_FILTER_VALUE_LENGTH` | 100 characters |
| Maximum sort fields per query | `MAX_SORT_FIELDS` | 3 |
| Allowed sort fields | `SORTABLE_FIELDS` | `price`, `name`, `createdAt`, `popularity`, `views` |
| Allowed sort directions | `SORT_DIRECTIONS` | `asc`, `desc` |
| Minimum/maximum page size | `MIN_LIMIT` / `MAX_LIMIT` | 1 / 100 |
| Maximum page number | `MAX_PAGE` | 10000 |
| Maximum pagination offset (`(page - 1) * limit`) | `MAX_OFFSET` | 100000 |
| Maximum request query string length | `MAX_QUERY_STRING_LENGTH` | 2048 characters |
| Maximum JSON body nesting depth for advanced search | `MAX_BODY_DEPTH` | 3 levels below body root |
| Maximum JSON body size | existing Express 1 MB limit, plus search-level rejection before `execute()` | — |

Validation rules:

1. **Search term:** must be a string if provided, length <=
   `MAX_SEARCH_TERM_LENGTH` after `String.prototype.trim`; reject with
   `SEARCH_QUERY_TOO_COMPLEX` (or `INVALID_SEARCH_QUERY`) before scanning data.
2. **Filter lists:** `assetTypes` and `categories` must be arrays of at most 50
   non-empty strings, each <= 100 characters; reject non-array input where an
   array is expected or an oversized list.
3. **Price range:** `priceMin` and `priceMax` must be finite non-negative
   numbers; if both are provided `min <= max`; reject `NaN`/`Infinity`/strings
   that are not numeric.
4. **Availability:** if provided must be one of
   `available`, `limited`, `unavailable`.
5. **Sort:** each `sort(field, direction)` call must use an allowed field and
   direction. Unknown fields/directions are rejected (HTTP `400`) instead of
   silently ignored. Calling `sort` for more than `MAX_SORT_FIELDS` distinct
   fields (or supplying more than 3 entries in the advanced body) throws
   `SearchValidationError` with code `SEARCH_QUERY_TOO_COMPLEX`.
6. **Pagination:** `page` and `limit` must be positive integers (reject
   non-numeric, negative, zero, fractional). `limit` must be 1–100 (`>100`
   returns `400`, not a silent clamp). `page <= 10000` and
   `(page - 1) * limit <= 100000`. Reject `page` or `limit` supplied as arrays
   or objects.
7. **GET query validation:** reject query strings longer than 2048 characters
   and malformed repeated parameters (array-valued scalar parameters) with
   `400` before constructing/executing the query.
8. **POST `/search/advanced` schema:**
   - top-level allowed keys only: `query`, `filters`, `sort`, `pagination`;
   - `filters` allowed keys only: `priceRange` (object with numeric `min`/`max`
     only), `assetTypes`, `categories`, `availability`;
   - reject unknown keys and unexpected nested objects/arrays or depth beyond
     3;
   - accept `sort` as `{ field, direction }` or an array of at most 3 such
     objects;
   - validate every field before calling builder methods; never pass
     client-supplied prototype keys (`__proto__`, `constructor`, `prototype`)
     into filter/sort objects.
9. **Defense in depth in the builder:** enforce the same limits inside
   `search()`, `assetTypes()`, `categories()`, `paginate()`, and `sort()` so
   direct library consumers cannot bypass route validation. `execute()` also
   verifies the accumulated complexity (sort field count, total filter values,
   search term length) before iterating data and throws
   `SearchValidationError` if exceeded.

### Error responses

Validation failures must return HTTP `400` with JSON such as:

```json
{
  "error": "Search query exceeds complexity limits",
  "code": "SEARCH_QUERY_TOO_COMPLEX",
  "details": { "field": "sort", "maxSortFields": 3 }
}
```

Update all `createSearchRoutes` handlers: catch `SearchValidationError` and
return `status(400)`; reserve `500` for unexpected internal errors. Ensure the
error is produced before `builder.execute()` so oversized inputs are rejected
quickly without scanning or sorting the dataset.

### Tests

Add `backend/__tests__/searchAPIValidation.test.js` (or configure a dedicated
search test script; keep tests under an existing Jest-discovered `__tests__`
directory so `npm test` runs them). Mock or replace the missing `./index.js`
logger import with an injectable/fallback logger so the module imports cleanly
under Jest.

Cover:

1. **Oversized search term:** 1 MB string passed to `builder.search()` throws
   `SearchValidationError` quickly; route `GET /search?q=<1MB>` returns `400`
   and `execute()` is not called (spy on `execute` or use an instrumented
   builder).
2. **Oversized filter list:** `assetTypes` / `categories` with 1,000 values or
   values over 100 chars are rejected; `POST /search/advanced` returns `400`.
3. **Too many sort fields:** chained `sort()` calls on 4 valid fields reject the
   4th; advanced body with 4 sort objects returns `400`.
4. **Invalid sort field/direction:** rejected with `400` instead of silently
   ignored.
5. **Pagination bounds:** `limit=101`, `limit=0`, `page=0`, `page=10001`,
   fractional values, and offset over `MAX_OFFSET` return `400`; boundary values
   (`limit=100`, `page=10000` with allowed offset) succeed.
6. **Deep nesting / unknown keys:** deeply nested `filters` (depth > 3) and
   unknown keys return `400`; valid nested `priceRange` succeeds.
7. **Prototype pollution inputs:** `__proto__` / `constructor` keys are rejected
   and do not alter `Object.prototype` or builder state.
8. **Bounded execution:** measure the route response for oversized payloads and
   assert rejection completes within a small threshold (for example < 100 ms in
   the test environment) and does not call the data-iteration path.
9. **Valid query regression:** normal filters, search, sort, and pagination
   still return expected results and pagination metadata.
10. **Route error mapping:** validation errors produce `400` with a clear code;
    unexpected errors remain `500`.

### Acceptance criteria mapping

- [x] Input validation bounds filter/sort/pagination/search-term complexity
  (maximum 3 sort fields, maximum page size 100, bounded lists/terms/depth).
- [x] Tests submit oversized/complex filter configurations and confirm they are
  rejected quickly rather than processed at cost.

---

## Implementation order and cross-issue notes

1. **#977 replica fallback** first: fix tracking/logging, guarantee primary
   fallback, and add the all-replicas-unreachable tests.
2. **#976 read-after-write sticky routing** next: build on `readReplica.js`'s
   connection selection, add the sticky store/middleware, and test lag.
3. **#978 API-key reconciliation** in parallel with backend auth changes:
   guardrails and revoked-key regression test before removing legacy env paths.
4. **#979 search validation** last: add the validation layer, harden the
   builder, fix the logger import, and add Jest coverage.

Keep all new behavior behind existing environment/config validation where
applicable (`READ_AFTER_WRITE_WINDOW_MS`, `LEGACY_ADMIN_API_KEY_ENABLED`) and
preserve current public response shapes except for the new explicit `400`
validation errors in search.
