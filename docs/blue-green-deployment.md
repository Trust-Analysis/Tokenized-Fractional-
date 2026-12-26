# Blue-Green Deployment

This repository supports blue-green deployments for zero-downtime updates. Two production environments (blue and green) stay online. `scripts/blue-green-deploy.sh` moves live traffic to the new color only after that color passes a readiness gate and a set of smoke checks. It then confirms that live traffic actually reaches the new color, and reverts automatically if it doesn't.

## What is configured

- Two backend services: blue and green
- Two frontend sites: blue and green
- `GET /health`: reports storage/Redis dependency status and service build information; HTTP 503 means dependencies are degraded.
- `GET /livez`: liveness probe using the same response schema. It returns HTTP 200 while the process is serving, even when dependencies are degraded.
- `GET /ready`: uses the same response schema and additionally requires the database to answer a query. It returns 503 until storage, database, and configured Redis are healthy.
- `scripts/blue-green-deploy.sh`: readiness gate, smoke checks, traffic switch, post-switch verification, auto-revert and rollback.
- `scripts/tests/blue-green-deploy.test.sh`: end-to-end tests for the script, run in CI by `.github/workflows/blue-green-deploy.yml`.

## Render setup

1. Create or update the Render services from [render.yaml](../render.yaml).
2. Set the following environment variables in each service as needed:
   - `CORS_ORIGINS`
   - `ADMIN_API_KEY`
   - `VITE_CONTRACT_ID`
   - `DEPLOYMENT_COLOR` (`blue` or `green`; the script uses it to check where traffic goes)
3. Deploy the blue service first, then the green service.
4. Use `/livez` for liveness, `/health` for dependency status, and `/ready` for readiness.

## Deployment flow

```
resolve colors ─► rollout done? ─► readiness gate ─► smoke checks ─► switch ─► verify ─► record state
                  (kubernetes)     /health + /livez + /ready   HTTP + WS       │
                                   DB / Redis                                  └─ failed ─► auto-revert
```

1. **Resolve colors.** The active color comes from `ACTIVE_COLOR`, or the live Service selector (in kubernetes mode), or the state file. That order is the precedence. The target defaults to the other color.
2. **Readiness gate** (issue #1252). In kubernetes mode, the script first waits for `deployment/<prefix>-<target>` to finish rolling out. It then polls the candidate (`CANDIDATE_URL`) up to `HEALTH_ATTEMPTS` times, `HEALTH_INTERVAL` seconds apart. An attempt passes when all of these hold:
   - `/livez` answers, and
   - `/ready` answers 200 with `readiness.status == "ready"`, `dependencies.storage.status == "ok"`, and `dependencies.database.status == "ok"`, and
   - `dependencies.redis.status` is not `"error"` (with `REQUIRE_REDIS=true`, it must be `"ok"`), and
   - `service.deploymentColor` is the target color, when the service reports one.

   The defaults are 30 attempts × 10 s, a 5-minute budget for cold starts. The old fixed limit was 3 × 5 s.
3. **Smoke checks.** The script sends `GET` to each path in `SMOKE_PATHS` on the candidate. It also runs `scripts/lib/ws-smoke.mjs` against `ws(s)://<candidate>/ws`. That probe must receive `connection_established`, confirm a `subscribe`, and get a `pong` for a `ping`. If any check fails, the script exits before touching traffic.
4. **Switch traffic** (issue #1251). See [Switch modes](#switch-modes).
5. **Verify.** In kubernetes mode, every address in the Service's `Endpoints` must be a pod labelled with the target color. In both modes, `LIVE_URL/health` must then report `deploymentColor == TARGET` for `VERIFY_CONSECUTIVE` probes in a row, within `VERIFY_ATTEMPTS` tries. Requiring consecutive probes absorbs connection draining and load-balancer caching.
6. **Auto-revert.** If verification fails and `AUTO_ROLLBACK=true` (the default), the script switches back to the previous color, verifies that too, and exits 1.

## Switch modes

### `SWITCH_MODE=kubernetes` (default)

The script runs `kubectl patch` on the backend Service selector:

```bash
kubectl patch service "$K8S_SERVICE" -n "$K8S_NAMESPACE" --type merge \
  -p '{"spec":{"selector":{"app":"rwa-backend","color":"<target>"}}}'
```

It then reads the selector back and checks the Service's endpoints against the target color's pod IPs.

What the cluster needs:

| Requirement | Default |
| --- | --- |
| One Deployment per color, named `<K8S_DEPLOYMENT_PREFIX>-<color>` | `rwa-backend-blue`, `rwa-backend-green` |
| Pod template labels `app=<K8S_APP_LABEL>` and `<K8S_COLOR_LABEL>=<color>` | `app=rwa-backend`, `color=blue\|green` |
| Each color's pods set `DEPLOYMENT_COLOR=<color>` | |
| A Service whose selector the script owns | `rwa-backend-svc` in `rwa-marketplace` |
| A per-color address the script can reach directly (`CANDIDATE_URL`) | e.g. a `rwa-backend-green` Service, or a port-forward |
| RBAC for the deploy identity: `get`/`patch` services, `get` endpoints and pods, `get`/`watch` deployments | |

Note: the base manifests in `k8s/` still run a single `rwa-backend` Deployment, and the Service selects only `app: rwa-backend`. Before the first kubernetes-mode switch, add the per-color Deployments (for example as a kustomize overlay) so that the patched selector matches pods.

### `SWITCH_MODE=state-file` (external reconciler)

Use this mode when something outside the cluster's Service object moves traffic, such as a Render custom-domain swap, a cloud load balancer, or a GitOps controller. The script doesn't move traffic itself. It writes the request to the state file, waits for the reconciler, and verifies the result through `LIVE_URL`, exactly as in kubernetes mode.

**Contract.** The script writes `STATE_FILE` (default `.blue-green-state.json`) atomically, using a temp file and a rename:

```json
{
  "active": "green",
  "previous": "blue",
  "status": "switching",
  "mode": "state-file",
  "updatedAt": "2026-12-18T12:00:00.000Z"
}
```

| `status` | Meaning | Reconciler action |
| --- | --- | --- |
| `switching` | Switch requested | Route all live traffic to `active` within `VERIFY_ATTEMPTS × VERIFY_INTERVAL` seconds |
| `active` | Verified: `LIVE_URL` serves `active` | None |
| `unverified` | Verification failed, `AUTO_ROLLBACK=false` | Alert. Traffic may be split. |
| `revert_unverified` | Verification failed and the revert could not be verified | Page on-call |

The reconciler must not edit the file. It signals success only through what `LIVE_URL/health` serves. That is what the script checks, so a reconciler that silently does nothing makes the script revert the state and fail, instead of reporting a false success. `t_state_file_mode_with_reconciler` in the e2e test runs a reference reconciler against this contract.

## Script usage

```bash
# Kubernetes: promote green
CANDIDATE_URL=http://rwa-backend-green.rwa-marketplace:3001 \
LIVE_URL=https://api.example.com \
TARGET_COLOR=green \
./scripts/blue-green-deploy.sh

# Gate and smoke-test a candidate without switching
DRY_RUN=true CANDIDATE_URL=https://green.internal.example.com ./scripts/blue-green-deploy.sh

# External reconciler (Render / load balancer)
SWITCH_MODE=state-file CANDIDATE_URL=https://rwa-backend-green.onrender.com \
LIVE_URL=https://api.example.com ./scripts/blue-green-deploy.sh

# Roll back to the color recorded as "previous"
ROLLBACK=true CANDIDATE_URL=http://rwa-backend-blue.rwa-marketplace:3001 \
LIVE_URL=https://api.example.com ./scripts/blue-green-deploy.sh
```

`HEALTH_URL=<candidate>/health` is still accepted in place of `CANDIDATE_URL`. Its `/health` suffix is stripped.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CANDIDATE_URL` | from `HEALTH_URL` | Base URL of the target color, bypassing the live switch |
| `LIVE_URL` | (required unless `DRY_RUN`) | Public base URL behind the switch, used for verification |
| `ACTIVE_COLOR` / `TARGET_COLOR` | live selector or state file / the other color | Override color resolution |
| `SWITCH_MODE` | `kubernetes` | `kubernetes` or `state-file` |
| `HEALTH_ATTEMPTS` / `HEALTH_INTERVAL` / `HEALTH_TIMEOUT` | `30` / `10` s / `10` s | Readiness gate budget, per-request timeout |
| `HEALTH_PATH` / `READY_PATH` | `/livez` / `/ready` | Liveness and readiness probe paths |
| `REQUIRE_REDIS` | `false` | Fail readiness when Redis is `not_configured` |
| `SMOKE_PATHS` | `/health /livez /ready /api/v1/rwa /api-docs.json` | Space-separated GET smoke set |
| `SKIP_WS_SMOKE` / `WS_URL` / `WS_PATH` / `WS_SMOKE_TIMEOUT_MS` | `false` / derived / `/ws` / `10000` | WebSocket smoke check |
| `VERIFY_ATTEMPTS` / `VERIFY_INTERVAL` / `VERIFY_CONSECUTIVE` | `30` / `5` s / `5` | Post-switch verification |
| `AUTO_ROLLBACK` | `true` | Revert when verification fails |
| `DRY_RUN` | `false` | Stop after the smoke checks |
| `K8S_NAMESPACE` / `K8S_SERVICE` / `K8S_APP_LABEL` / `K8S_COLOR_LABEL` / `K8S_DEPLOYMENT_PREFIX` / `K8S_ROLLOUT_TIMEOUT` | `rwa-marketplace` / `rwa-backend-svc` / `rwa-backend` / `color` / `rwa-backend` / `300s` | Kubernetes target |
| `STATE_FILE` | `.blue-green-state.json` | State and reconciler contract file |

## Rollback

`ROLLBACK=true` promotes the color recorded as `previous` in the state file, through the same gate, smoke checks and verification. A failed post-switch verification is already reverted automatically when `AUTO_ROLLBACK=true`.

## Testing

```bash
bash scripts/tests/blue-green-deploy.test.sh
```

The test runs the real script against stub `kubectl`/`curl` binaries and a stub WebSocket probe that share a fake cluster on disk. It covers the happy path, a cold start, a candidate that never becomes ready, a database that is down, Redis that is required, a wrong candidate color, API and WebSocket smoke failures, a rollout failure, auto-revert on failed live verification or mismatched endpoints, `AUTO_ROLLBACK=false`, rollback, `DRY_RUN`, the state-file reconciler contract, and invalid configuration.

## Operational checklist

- Confirm both services are healthy before switching traffic.
- Keep the same environment variables and contract configuration in both environments, except `DEPLOYMENT_COLOR`.
- Preserve the deployment state file `.blue-green-state.json` between runs. Rollback depends on its `previous` field.

## See also

- [Incident Response Playbook](./incident-response.md): how a backend rollback fits into a full-stack, cross-tier incident.
- [WebSocket Events](./WEBSOCKET_EVENTS.md): heartbeat and rate-limit behaviour that the WebSocket smoke check exercises.
