#!/usr/bin/env bash
# Blue-green deployment: readiness gate, smoke checks, real traffic switch and
# post-switch verification (issues #1251, #1252). See docs/blue-green-deployment.md.
#
# Phases
#   1. Resolve colors (env, live Service selector, or state file).
#   2. Readiness gate on the CANDIDATE: poll /livez then /ready until the
#      database (and Redis, when configured) report ok. Attempts and interval
#      are configurable; defaults allow ~5 minutes for a cold start.
#   3. Smoke checks on the CANDIDATE: a set of HTTP GETs plus a WebSocket
#      connect/subscribe/ping round trip.
#   4. Switch traffic:
#        SWITCH_MODE=kubernetes  patch the Service selector to color=TARGET
#        SWITCH_MODE=state-file  write the state file for an external
#                                reconciler (contract in the docs)
#   5. Verify: Service endpoints all belong to TARGET pods (kubernetes mode),
#      then LIVE_URL must report deploymentColor=TARGET for N consecutive
#      probes. On failure the switch is reverted (AUTO_ROLLBACK=true).
#   6. Record the result in the state file.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# ── Configuration ────────────────────────────────────────────────────────────
STATE_FILE="${STATE_FILE:-$ROOT_DIR/.blue-green-state.json}"
ROLLBACK="${ROLLBACK:-false}"
SWITCH_MODE="${SWITCH_MODE:-kubernetes}"     # kubernetes | state-file
AUTO_ROLLBACK="${AUTO_ROLLBACK:-true}"
DRY_RUN="${DRY_RUN:-false}"                   # true: gate + smoke only, no switch

# Candidate (TARGET_COLOR) endpoints. CANDIDATE_URL is the base URL of the
# inactive color, reachable without going through the live Service, e.g.
# https://green.internal.example.com or http://rwa-backend-green:3001.
# HEALTH_URL is still accepted for backwards compatibility.
HEALTH_URL="${HEALTH_URL:-}"
CANDIDATE_URL="${CANDIDATE_URL:-${HEALTH_URL%/health}}"
HEALTH_PATH="${HEALTH_PATH:-/livez}"
READY_PATH="${READY_PATH:-/ready}"
LIVE_URL="${LIVE_URL:-}"                      # public base URL behind the switch

# Readiness gate (issue #1252): 30 x 10s = 5 minutes by default.
HEALTH_ATTEMPTS="${HEALTH_ATTEMPTS:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-10}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-10}"
REQUIRE_REDIS="${REQUIRE_REDIS:-false}"       # true: redis must be "ok", not "not_configured"

# Smoke checks (issue #1252).
SMOKE_PATHS="${SMOKE_PATHS:-/health /livez /ready /api/v1/rwa /api-docs.json}"
SKIP_WS_SMOKE="${SKIP_WS_SMOKE:-false}"
WS_PATH="${WS_PATH:-/ws}"
WS_SMOKE_TIMEOUT_MS="${WS_SMOKE_TIMEOUT_MS:-10000}"
WS_SMOKE_SCRIPT="${WS_SMOKE_SCRIPT:-$ROOT_DIR/scripts/lib/ws-smoke.mjs}"

# Post-switch verification (issue #1251).
VERIFY_ATTEMPTS="${VERIFY_ATTEMPTS:-30}"
VERIFY_INTERVAL="${VERIFY_INTERVAL:-5}"
VERIFY_CONSECUTIVE="${VERIFY_CONSECUTIVE:-5}"

# Kubernetes switch target. The Service selects pods by app + color label;
# each color runs as its own Deployment (<K8S_DEPLOYMENT_PREFIX>-<color>).
K8S_NAMESPACE="${K8S_NAMESPACE:-rwa-marketplace}"
K8S_SERVICE="${K8S_SERVICE:-rwa-backend-svc}"
K8S_APP_LABEL="${K8S_APP_LABEL:-rwa-backend}"
K8S_COLOR_LABEL="${K8S_COLOR_LABEL:-color}"
K8S_DEPLOYMENT_PREFIX="${K8S_DEPLOYMENT_PREFIX:-rwa-backend}"
K8S_ROLLOUT_TIMEOUT="${K8S_ROLLOUT_TIMEOUT:-300s}"

# Overridable binaries (used by scripts/tests/blue-green-deploy.test.sh).
KUBECTL="${KUBECTL:-kubectl}"
CURL="${CURL:-curl}"
NODE="${NODE:-node}"

# ── Helpers ──────────────────────────────────────────────────────────────────
log() { printf '[blue-green] %s\n' "$*"; }
err() { printf '[blue-green] ERROR: %s\n' "$*" >&2; }
die() {
  err "$*"
  exit 1
}

is_positive_int() { [[ "$1" =~ ^[1-9][0-9]*$ ]]; }

valid_color() { [[ "$1" == "blue" || "$1" == "green" ]]; }

other_color() {
  if [[ "$1" == "blue" ]]; then echo green; else echo blue; fi
}

http_get() {
  "$CURL" --fail --silent --show-error --max-time "$HEALTH_TIMEOUT" "$1"
}

# Read a dotted field from a JSON document on stdin; prints "" when absent.
json_field() {
  "$NODE" -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => {
      try {
        let v = JSON.parse(raw);
        for (const k of process.argv[1].split(".")) v = v == null ? undefined : v[k];
        process.stdout.write(v == null ? "" : String(v));
      } catch {
        process.stdout.write("");
      }
    });
  ' "$1"
}

state_get() {
  local field="$1"
  [[ -f "$STATE_FILE" ]] || return 0
  json_field "$field" <"$STATE_FILE"
}

state_write() {
  # state_write <active> <previous> <status>
  "$NODE" -e '
    const fs = require("fs");
    const [path, active, previous, status, mode] = process.argv.slice(1);
    const doc = { active, previous, status, mode, updatedAt: new Date().toISOString() };
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
    fs.renameSync(tmp, path);
  ' "$STATE_FILE" "$1" "$2" "$3" "$SWITCH_MODE"
}

# ── Kubernetes switch primitives ─────────────────────────────────────────────
k8s_selector_color() {
  "$KUBECTL" get service "$K8S_SERVICE" -n "$K8S_NAMESPACE" \
    -o "jsonpath={.spec.selector.${K8S_COLOR_LABEL}}" 2>/dev/null || true
}

k8s_patch_selector() {
  local color="$1" patch
  patch="$(printf '{"spec":{"selector":{"app":"%s","%s":"%s"}}}' \
    "$K8S_APP_LABEL" "$K8S_COLOR_LABEL" "$color")"
  "$KUBECTL" patch service "$K8S_SERVICE" -n "$K8S_NAMESPACE" --type merge -p "$patch" >/dev/null
}

k8s_wait_rollout() {
  local color="$1"
  "$KUBECTL" rollout status "deployment/${K8S_DEPLOYMENT_PREFIX}-${color}" \
    -n "$K8S_NAMESPACE" --timeout="$K8S_ROLLOUT_TIMEOUT"
}

# Every endpoint address behind the Service must be a ready pod of <color>.
k8s_verify_endpoints() {
  local color="$1" endpoint_ips pod_ips ip
  endpoint_ips="$("$KUBECTL" get endpoints "$K8S_SERVICE" -n "$K8S_NAMESPACE" \
    -o 'jsonpath={.subsets[*].addresses[*].ip}')"
  pod_ips="$("$KUBECTL" get pods -n "$K8S_NAMESPACE" \
    -l "app=${K8S_APP_LABEL},${K8S_COLOR_LABEL}=${color}" \
    -o 'jsonpath={.items[*].status.podIP}')"

  if [[ -z "$endpoint_ips" ]]; then
    err "Service $K8S_SERVICE has no ready endpoints after the switch"
    return 1
  fi
  for ip in $endpoint_ips; do
    if [[ " $pod_ips " != *" $ip "* ]]; then
      err "Endpoint $ip is not a $color pod (expected one of: ${pod_ips:-none})"
      return 1
    fi
  done
  log "Service endpoints all belong to $color pods: $endpoint_ips"
}

# ── Phase 1: resolve colors ──────────────────────────────────────────────────
case "$SWITCH_MODE" in
  kubernetes | state-file) ;;
  *) die "SWITCH_MODE must be 'kubernetes' or 'state-file' (got '$SWITCH_MODE')" ;;
esac

for var in HEALTH_ATTEMPTS HEALTH_INTERVAL HEALTH_TIMEOUT VERIFY_ATTEMPTS VERIFY_INTERVAL VERIFY_CONSECUTIVE; do
  is_positive_int "${!var}" || die "$var must be a positive integer (got '${!var}')"
done
((VERIFY_CONSECUTIVE <= VERIFY_ATTEMPTS)) || die "VERIFY_CONSECUTIVE cannot exceed VERIFY_ATTEMPTS"

LIVE_COLOR=""
if [[ "$SWITCH_MODE" == "kubernetes" ]]; then
  command -v "$KUBECTL" >/dev/null 2>&1 || die "kubectl not found (set KUBECTL or SWITCH_MODE=state-file)"
  LIVE_COLOR="$(k8s_selector_color)"
fi
[[ -n "$LIVE_COLOR" ]] || LIVE_COLOR="$(state_get active)"

ACTIVE_COLOR="${ACTIVE_COLOR:-${LIVE_COLOR:-blue}}"

if [[ "$ROLLBACK" == "true" ]]; then
  # Roll back to whatever was live before the last successful switch.
  TARGET_COLOR="$(state_get previous)"
  [[ -n "$TARGET_COLOR" ]] || TARGET_COLOR="$(other_color "$ACTIVE_COLOR")"
  log "Rollback requested: $ACTIVE_COLOR -> $TARGET_COLOR"
else
  TARGET_COLOR="${TARGET_COLOR:-$(other_color "$ACTIVE_COLOR")}"
fi

valid_color "$ACTIVE_COLOR" || die "ACTIVE_COLOR must be blue or green (got '$ACTIVE_COLOR')"
valid_color "$TARGET_COLOR" || die "TARGET_COLOR must be blue or green (got '$TARGET_COLOR')"

if [[ -n "$LIVE_COLOR" && "$LIVE_COLOR" != "$ACTIVE_COLOR" ]]; then
  log "WARNING: ACTIVE_COLOR=$ACTIVE_COLOR but traffic is currently on $LIVE_COLOR"
fi

if [[ "$ACTIVE_COLOR" == "$TARGET_COLOR" ]]; then
  log "Target color matches active color ($TARGET_COLOR); no switch needed"
  exit 0
fi

[[ -n "$CANDIDATE_URL" ]] || die "CANDIDATE_URL (or HEALTH_URL) must point at the $TARGET_COLOR environment"
CANDIDATE_URL="${CANDIDATE_URL%/}"
if [[ "$DRY_RUN" != "true" ]]; then
  [[ -n "$LIVE_URL" ]] || die "LIVE_URL must be set so the switch can be verified through the live endpoint"
  LIVE_URL="${LIVE_URL%/}"
fi

log "Promoting $TARGET_COLOR (active: $ACTIVE_COLOR, mode: $SWITCH_MODE)"
log "Candidate: $CANDIDATE_URL"

# ── Phase 2: readiness gate ──────────────────────────────────────────────────
if [[ "$SWITCH_MODE" == "kubernetes" ]]; then
  log "Waiting for deployment/${K8S_DEPLOYMENT_PREFIX}-${TARGET_COLOR} to finish rolling out"
  k8s_wait_rollout "$TARGET_COLOR" || die "Rollout of $TARGET_COLOR did not complete"
fi

# check_ready: returns 0 when the candidate is live, ready, and the right color.
check_ready() {
  local body db redis color

  if ! http_get "${CANDIDATE_URL}${HEALTH_PATH}" >/dev/null 2>&1; then
    READY_REASON="liveness ${HEALTH_PATH} not answering"
    return 1
  fi

  if ! body="$(http_get "${CANDIDATE_URL}${READY_PATH}" 2>/dev/null)"; then
    READY_REASON="readiness ${READY_PATH} not ok"
    return 1
  fi

  db="$(json_field dependencies.database.status <<<"$body")"
  redis="$(json_field dependencies.redis.status <<<"$body")"
  color="$(json_field service.deploymentColor <<<"$body")"

  if [[ "$db" != "ok" ]]; then
    READY_REASON="database status '${db:-missing}'"
    return 1
  fi
  if [[ "$redis" == "error" || ("$REQUIRE_REDIS" == "true" && "$redis" != "ok") ]]; then
    READY_REASON="redis status '${redis:-missing}'"
    return 1
  fi
  if [[ -n "$color" && "$color" != "$TARGET_COLOR" ]]; then
    READY_REASON="candidate reports deploymentColor '$color', expected '$TARGET_COLOR'"
    return 1
  fi
  READY_REASON="database=$db redis=${redis:-n/a}"
  return 0
}

READY_REASON=""
ready=false
for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
  if check_ready; then
    log "Readiness gate passed on attempt $attempt/$HEALTH_ATTEMPTS ($READY_REASON)"
    ready=true
    break
  fi
  err "Readiness attempt $attempt/$HEALTH_ATTEMPTS failed: $READY_REASON"
  if ((attempt < HEALTH_ATTEMPTS)); then
    sleep "$HEALTH_INTERVAL"
  fi
done
[[ "$ready" == "true" ]] || die "$TARGET_COLOR did not become ready after $HEALTH_ATTEMPTS attempts (${HEALTH_INTERVAL}s apart)"

# ── Phase 3: smoke checks ────────────────────────────────────────────────────
smoke_failures=0
for path in $SMOKE_PATHS; do
  if http_get "${CANDIDATE_URL}${path}" >/dev/null 2>&1; then
    log "Smoke OK   GET ${path}"
  else
    err "Smoke FAIL GET ${path}"
    smoke_failures=$((smoke_failures + 1))
  fi
done

if [[ "$SKIP_WS_SMOKE" != "true" ]]; then
  ws_url="${WS_URL:-}"
  if [[ -z "$ws_url" ]]; then
    case "$CANDIDATE_URL" in
      https://*) ws_url="wss://${CANDIDATE_URL#https://}${WS_PATH}" ;;
      http://*) ws_url="ws://${CANDIDATE_URL#http://}${WS_PATH}" ;;
      *) ws_url="ws://${CANDIDATE_URL}${WS_PATH}" ;;
    esac
  fi
  if "$NODE" "$WS_SMOKE_SCRIPT" "$ws_url" "$WS_SMOKE_TIMEOUT_MS"; then
    log "Smoke OK   WebSocket ${ws_url}"
  else
    err "Smoke FAIL WebSocket ${ws_url}"
    smoke_failures=$((smoke_failures + 1))
  fi
else
  log "WebSocket smoke check skipped (SKIP_WS_SMOKE=true)"
fi

((smoke_failures == 0)) || die "$smoke_failures smoke check(s) failed on $TARGET_COLOR; traffic not switched"

if [[ "$DRY_RUN" == "true" ]]; then
  log "DRY_RUN=true: $TARGET_COLOR passed the readiness gate and smoke checks; not switching"
  exit 0
fi

# ── Phase 4: switch traffic ──────────────────────────────────────────────────
switch_to() {
  local color="$1" previous="$2"
  if [[ "$SWITCH_MODE" == "kubernetes" ]]; then
    k8s_patch_selector "$color"
    local now_color
    now_color="$(k8s_selector_color)"
    if [[ "$now_color" != "$color" ]]; then
      err "Service selector reads '$now_color' after patch, expected '$color'"
      return 1
    fi
    log "Service $K8S_SERVICE selector now ${K8S_COLOR_LABEL}=$color"
  else
    # External reconciler contract: it watches this file and moves traffic
    # to .active while .status is "switching".
    state_write "$color" "$previous" "switching"
    log "State file updated for the reconciler: active=$color status=switching"
  fi
}

# verify_live <color>: LIVE_URL must report <color> VERIFY_CONSECUTIVE times in a row.
verify_live() {
  local color="$1" streak=0 attempt body seen
  for ((attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++)); do
    seen=""
    if body="$(http_get "${LIVE_URL}${HEALTH_PATH}" 2>/dev/null)"; then
      seen="$(json_field service.deploymentColor <<<"$body")"
    fi
    if [[ "$seen" == "$color" ]]; then
      streak=$((streak + 1))
      if ((streak >= VERIFY_CONSECUTIVE)); then
        log "Live traffic verified on $color ($streak consecutive probes)"
        return 0
      fi
    else
      streak=0
      err "Verify attempt $attempt/$VERIFY_ATTEMPTS: live endpoint reports '${seen:-unreachable}', expected '$color'"
    fi
    if ((attempt < VERIFY_ATTEMPTS)); then
      sleep "$VERIFY_INTERVAL"
    fi
  done
  return 1
}

verify_switch() {
  local color="$1"
  if [[ "$SWITCH_MODE" == "kubernetes" ]]; then
    k8s_verify_endpoints "$color" || return 1
  fi
  verify_live "$color"
}

log "Switching traffic: $ACTIVE_COLOR -> $TARGET_COLOR"
if switch_to "$TARGET_COLOR" "$ACTIVE_COLOR" && verify_switch "$TARGET_COLOR"; then
  state_write "$TARGET_COLOR" "$ACTIVE_COLOR" "active"
  log "Blue-green switch complete. Active color: $TARGET_COLOR (previous: $ACTIVE_COLOR)"
  exit 0
fi

# ── Phase 5b: revert on failed verification ──────────────────────────────────
err "Post-switch verification failed for $TARGET_COLOR"
if [[ "$AUTO_ROLLBACK" == "true" ]]; then
  err "Reverting traffic to $ACTIVE_COLOR"
  if switch_to "$ACTIVE_COLOR" "$TARGET_COLOR" && verify_switch "$ACTIVE_COLOR"; then
    state_write "$ACTIVE_COLOR" "$TARGET_COLOR" "active"
    err "Reverted: traffic is back on $ACTIVE_COLOR"
  else
    state_write "$ACTIVE_COLOR" "$TARGET_COLOR" "revert_unverified"
    err "Revert to $ACTIVE_COLOR could NOT be verified; manual intervention required"
  fi
else
  state_write "$TARGET_COLOR" "$ACTIVE_COLOR" "unverified"
  err "AUTO_ROLLBACK=false: leaving traffic on $TARGET_COLOR unverified"
fi
exit 1
