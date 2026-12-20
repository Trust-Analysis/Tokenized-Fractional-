#!/usr/bin/env bash
# End-to-end tests for scripts/blue-green-deploy.sh (issues #1251, #1252).
#
# Runs the real script against stub kubectl / curl binaries and a stub
# WebSocket probe. The stubs share a tiny "cluster" on disk:
#   $SANDBOX/selector      color the Service currently selects
#   $SANDBOX/ready-after   readiness attempts before /ready returns ok
#   $SANDBOX/attempts      readiness attempts seen so far
#   $SANDBOX/fail-*        knobs that make individual checks fail
# The live /health endpoint answers with the color the selector points at, so
# the post-switch verification sees exactly what a real Service would route.
#
# Usage: bash scripts/tests/blue-green-deploy.test.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/blue-green-deploy.sh"

PASS=0
FAIL=0

new_sandbox() {
  SANDBOX="$(mktemp -d)"
  mkdir -p "$SANDBOX/bin"
  echo blue >"$SANDBOX/selector"
  echo 1 >"$SANDBOX/ready-after"
  echo 0 >"$SANDBOX/attempts"

  # ── stub kubectl ──
  cat >"$SANDBOX/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="$SANDBOX"
echo "kubectl $*" >>"$S/kubectl.log"
case "$1 $2" in
  "get service")
    cat "$S/selector" | tr -d '\n' ;;
  "patch service")
    payload="${@: -1}"
    color="$(printf '%s' "$payload" | sed -E 's/.*"color":"([a-z]+)".*/\1/')"
    if [[ -f "$S/fail-patch-$color" ]]; then exit 1; fi
    echo "$color" >"$S/selector" ;;
  "rollout status")
    [[ -f "$S/fail-rollout" ]] && exit 1
    echo "deployment successfully rolled out" ;;
  "get endpoints")
    color="$(cat "$S/selector")"
    if [[ -f "$S/fail-endpoints" ]]; then printf '10.9.9.9'; exit 0; fi
    if [[ "$color" == blue ]]; then printf '10.0.0.1'; else printf '10.0.0.2'; fi ;;
  "get pods")
    if [[ "$*" == *"color=blue"* ]]; then printf '10.0.0.1'; else printf '10.0.0.2'; fi ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 64 ;;
esac
STUB

  # ── stub curl: last argument is the URL ──
  cat >"$SANDBOX/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
S="$SANDBOX"
url="${@: -1}"
echo "curl $url" >>"$S/curl.log"
case "$url" in
  http://candidate/health)
    [[ -f "$S/fail-health" ]] && exit 22
    echo '{"status":"ok"}' ;;
  http://candidate/ready)
    n=$(($(cat "$S/attempts") + 1)); echo "$n" >"$S/attempts"
    if ((n < $(cat "$S/ready-after"))); then exit 22; fi
    db=ok; [[ -f "$S/fail-db" ]] && db=error
    redis=ok; [[ -f "$S/redis-unconfigured" ]] && redis=not_configured
    color="$(cat "$S/candidate-color" 2>/dev/null || echo green)"
    printf '{"status":"ready","service":{"deploymentColor":"%s"},"dependencies":{"database":{"status":"%s"},"redis":{"status":"%s"}}}' "$color" "$db" "$redis" ;;
  http://candidate/*)
    path="${url#http://candidate}"
    [[ -f "$S/fail-smoke${path//\//_}" ]] && exit 22
    echo '{}' ;;
  http://live/health)
    color="$(cat "$S/selector")"
    [[ -f "$S/live-stuck" ]] && color="$(cat "$S/live-stuck")"
    printf '{"status":"ok","service":{"deploymentColor":"%s"}}' "$color" ;;
  *) exit 6 ;;
esac
STUB

  # ── stub WebSocket probe ──
  cat >"$SANDBOX/ws-smoke.mjs" <<'STUB'
import fs from 'node:fs';
const S = process.env.SANDBOX;
fs.appendFileSync(`${S}/ws.log`, `${process.argv[2]}\n`);
process.exit(fs.existsSync(`${S}/fail-ws`) ? 1 : 0);
STUB

  chmod +x "$SANDBOX/bin/kubectl" "$SANDBOX/bin/curl"
  export SANDBOX
}

run_deploy() {
  # Fast timings; everything else comes from the caller's environment.
  env \
    KUBECTL="$SANDBOX/bin/kubectl" \
    CURL="$SANDBOX/bin/curl" \
    WS_SMOKE_SCRIPT="$SANDBOX/ws-smoke.mjs" \
    STATE_FILE="$SANDBOX/state.json" \
    CANDIDATE_URL="http://candidate" \
    LIVE_URL="http://live" \
    HEALTH_ATTEMPTS="${HEALTH_ATTEMPTS:-3}" \
    HEALTH_INTERVAL=1 \
    VERIFY_ATTEMPTS="${VERIFY_ATTEMPTS:-3}" \
    VERIFY_INTERVAL=1 \
    VERIFY_CONSECUTIVE="${VERIFY_CONSECUTIVE:-2}" \
    "$@" bash "$SCRIPT" >"$SANDBOX/out.log" 2>&1
}

state() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]))' "$SANDBOX/state.json" "$1"; }

check() {
  local name="$1"
  shift
  if "$@"; then
    PASS=$((PASS + 1))
    printf 'ok   - %s\n' "$name"
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL - %s\n' "$name"
    sed 's/^/       | /' "$SANDBOX/out.log" || true
  fi
}

# ── Tests ────────────────────────────────────────────────────────────────────

t_k8s_happy_path() {
  new_sandbox
  run_deploy || return 1
  [[ "$(cat "$SANDBOX/selector")" == green ]] &&
    [[ "$(state active)" == green && "$(state previous)" == blue && "$(state status)" == active ]] &&
    grep -q 'patch service rwa-backend-svc -n rwa-marketplace --type merge' "$SANDBOX/kubectl.log" &&
    grep -q 'rollout status deployment/rwa-backend-green' "$SANDBOX/kubectl.log" &&
    grep -q 'ws://candidate/ws' "$SANDBOX/ws.log" &&
    grep -q 'curl http://candidate/api/v1/rwa' "$SANDBOX/curl.log"
}

t_cold_start_waits_for_ready() {
  new_sandbox
  echo 3 >"$SANDBOX/ready-after"
  HEALTH_ATTEMPTS=4 run_deploy || return 1
  [[ "$(cat "$SANDBOX/attempts")" -ge 3 ]] && grep -q 'Readiness gate passed on attempt 3/4' "$SANDBOX/out.log"
}

t_never_ready_does_not_switch() {
  new_sandbox
  echo 99 >"$SANDBOX/ready-after"
  ! HEALTH_ATTEMPTS=2 run_deploy &&
    [[ "$(cat "$SANDBOX/selector")" == blue ]] &&
    ! grep -q 'patch service' "$SANDBOX/kubectl.log" &&
    grep -q 'did not become ready after 2 attempts' "$SANDBOX/out.log"
}

t_database_down_blocks_switch() {
  new_sandbox
  touch "$SANDBOX/fail-db"
  ! run_deploy && [[ "$(cat "$SANDBOX/selector")" == blue ]] && grep -q "database status 'error'" "$SANDBOX/out.log"
}

t_require_redis() {
  new_sandbox
  touch "$SANDBOX/redis-unconfigured"
  run_deploy || return 1 # not_configured is fine by default
  rm -rf "${SANDBOX:?}"
  new_sandbox
  touch "$SANDBOX/redis-unconfigured"
  ! run_deploy REQUIRE_REDIS=true && [[ "$(cat "$SANDBOX/selector")" == blue ]]
}

t_wrong_candidate_color() {
  new_sandbox
  echo blue >"$SANDBOX/candidate-color"
  ! run_deploy && grep -q "deploymentColor 'blue', expected 'green'" "$SANDBOX/out.log"
}

t_api_smoke_failure_blocks_switch() {
  new_sandbox
  touch "$SANDBOX/fail-smoke_api_v1_rwa"
  ! run_deploy && [[ "$(cat "$SANDBOX/selector")" == blue ]] && grep -q 'Smoke FAIL GET /api/v1/rwa' "$SANDBOX/out.log"
}

t_ws_smoke_failure_blocks_switch() {
  new_sandbox
  touch "$SANDBOX/fail-ws"
  ! run_deploy && [[ "$(cat "$SANDBOX/selector")" == blue ]] && grep -q 'Smoke FAIL WebSocket' "$SANDBOX/out.log"
}

t_rollout_failure_blocks_switch() {
  new_sandbox
  touch "$SANDBOX/fail-rollout"
  ! run_deploy && [[ "$(cat "$SANDBOX/selector")" == blue ]]
}

t_live_verification_failure_auto_reverts() {
  new_sandbox
  echo blue >"$SANDBOX/live-stuck" # LB keeps serving blue after the patch
  ! run_deploy || return 1
  [[ "$(cat "$SANDBOX/selector")" == blue ]] &&
    [[ "$(state active)" == blue && "$(state status)" == active ]] &&
    grep -q 'Reverted: traffic is back on blue' "$SANDBOX/out.log"
}

t_endpoint_mismatch_auto_reverts() {
  new_sandbox
  touch "$SANDBOX/fail-endpoints"
  ! run_deploy || return 1
  [[ "$(cat "$SANDBOX/selector")" == blue ]] && grep -q 'is not a green pod' "$SANDBOX/out.log"
}

t_no_auto_rollback_leaves_unverified() {
  new_sandbox
  echo blue >"$SANDBOX/live-stuck"
  ! run_deploy AUTO_ROLLBACK=false && [[ "$(state status)" == unverified ]]
}

t_rollback_returns_to_previous() {
  new_sandbox
  run_deploy || return 1
  [[ "$(cat "$SANDBOX/selector")" == green ]] || return 1
  echo blue >"$SANDBOX/candidate-color"
  echo 0 >"$SANDBOX/attempts"
  run_deploy ROLLBACK=true || return 1
  [[ "$(cat "$SANDBOX/selector")" == blue && "$(state active)" == blue && "$(state previous)" == green ]]
}

t_dry_run_never_switches() {
  new_sandbox
  run_deploy DRY_RUN=true LIVE_URL= || return 1
  [[ "$(cat "$SANDBOX/selector")" == blue ]] && ! grep -q 'patch service' "$SANDBOX/kubectl.log" && [[ ! -f "$SANDBOX/state.json" ]]
}

t_state_file_mode_with_reconciler() {
  new_sandbox
  # A background "reconciler" watches the state file and moves traffic, per
  # the contract in docs/blue-green-deployment.md.
  (
    for _ in $(seq 1 40); do
      if [[ -f "$SANDBOX/state.json" ]] && grep -q '"status": "switching"' "$SANDBOX/state.json"; then
        node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).active)' \
          "$SANDBOX/state.json" >"$SANDBOX/selector"
        exit 0
      fi
      sleep 0.25
    done
  ) &
  local reconciler=$!
  VERIFY_ATTEMPTS=6 run_deploy SWITCH_MODE=state-file || {
    wait "$reconciler" || true
    return 1
  }
  wait "$reconciler" || true
  [[ "$(cat "$SANDBOX/selector")" == green ]] &&
    [[ "$(state active)" == green && "$(state status)" == active && "$(state mode)" == state-file ]] &&
    [[ ! -s "$SANDBOX/kubectl.log" ]]
}

t_state_file_mode_without_reconciler_reverts_state() {
  new_sandbox
  ! run_deploy SWITCH_MODE=state-file || return 1
  [[ "$(state active)" == blue ]]
}

t_invalid_config_rejected() {
  new_sandbox
  ! run_deploy HEALTH_ATTEMPTS=0 && grep -q 'HEALTH_ATTEMPTS must be a positive integer' "$SANDBOX/out.log" &&
    ! run_deploy SWITCH_MODE=nginx && ! run_deploy TARGET_COLOR=purple
}

t_same_color_is_noop() {
  new_sandbox
  run_deploy TARGET_COLOR=blue && grep -q 'no switch needed' "$SANDBOX/out.log"
}

for t in \
  t_k8s_happy_path \
  t_cold_start_waits_for_ready \
  t_never_ready_does_not_switch \
  t_database_down_blocks_switch \
  t_require_redis \
  t_wrong_candidate_color \
  t_api_smoke_failure_blocks_switch \
  t_ws_smoke_failure_blocks_switch \
  t_rollout_failure_blocks_switch \
  t_live_verification_failure_auto_reverts \
  t_endpoint_mismatch_auto_reverts \
  t_no_auto_rollback_leaves_unverified \
  t_rollback_returns_to_previous \
  t_dry_run_never_switches \
  t_state_file_mode_with_reconciler \
  t_state_file_mode_without_reconciler_reverts_state \
  t_invalid_config_rejected \
  t_same_color_is_noop; do
  check "${t#t_}" "$t"
  rm -rf "${SANDBOX:?}"
done

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
