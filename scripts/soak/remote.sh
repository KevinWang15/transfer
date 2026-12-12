#!/usr/bin/env bash
# Runs a soak scenario with podman on a large test machine. Expects the
# images transfer-e2e (production build) and transfer-dev (Node + deps) and
# this repository at $SOAK_ROOT/repo.
#
#   scripts/soak/remote.sh api-local     # command-line API, local storage
#   scripts/soak/remote.sh api-s3        # command-line API, S3 storage, 5 GiB disk
#   scripts/soak/remote.sh browser-local # browser upload/download, local storage
#   scripts/soak/remote.sh browser-s3    # browser upload/download, S3 storage
#   scripts/soak/remote.sh clean         # remove containers and data
set -euo pipefail
export CONTAINERS_NODOCKER=1

SOAK_ROOT="${SOAK_ROOT:-$HOME/transfer-soak}"
FILE="${SOAK_FILE:-big.bin}"
SHA256="$(cut -d' ' -f1 "$SOAK_ROOT/files/$FILE.sha256")"
APP_IMAGE=localhost/transfer-e2e:latest
DEV_IMAGE=localhost/transfer-dev:latest
scenario="${1:?scenario}"
run_id="$scenario-$(date +%H%M%S)"
artifacts="$SOAK_ROOT/artifacts/$run_id"

clean() {
  for name in soak-chrome soak-app soak-s3; do
    podman rm -f --ignore "$name" >/dev/null 2>&1 || true
  done
  # Containers write as mapped user IDs, so delete inside the user namespace.
  podman unshare rm -rf "$SOAK_ROOT/data" "$SOAK_ROOT/s3data" "$SOAK_ROOT/downloads"
}

start_s3() {
  mkdir -p "$SOAK_ROOT/s3data"
  podman run -d --name soak-s3 --network transfer-soak \
    -v "$SOAK_ROOT/s3data:/data" docker.io/chrislusf/seaweedfs:latest \
    server -s3 -dir=/data -volume.max=200 >/dev/null
  podman run --rm --network transfer-soak -v "$SOAK_ROOT/repo/scripts:/app/scripts:ro" \
    -e S3_BUCKET=soak -e S3_ENDPOINT=http://soak-s3:8333 -e S3_FORCE_PATH_STYLE=true \
    -e AWS_ACCESS_KEY_ID=soak -e AWS_SECRET_ACCESS_KEY=soak-secret \
    "$DEV_IMAGE" sh -c 'for i in $(seq 1 60); do node scripts/create-bucket.mjs && exit 0; sleep 2; done; exit 1'
}

start_app() {
  mkdir -p "$SOAK_ROOT/data" "$SOAK_ROOT/downloads"
  podman run -d --name soak-app --network transfer-soak \
    -v "$SOAK_ROOT/data:/data" -e DATA_DIR=/data "$@" "$APP_IMAGE" >/dev/null
  for i in $(seq 1 60); do
    podman exec soak-app wget -q -O /dev/null http://127.0.0.1:6611/secure-file-transfer/api/config && return 0
    sleep 1
  done
  echo "app did not start"; podman logs soak-app; exit 1
}

s3_env=(
  -e STORAGE_BACKEND=s3 -e S3_BUCKET=soak -e S3_PREFIX=soak/transfer
  -e S3_ENDPOINT=http://soak-s3:8333 -e S3_FORCE_PATH_STYLE=true
  -e AWS_ACCESS_KEY_ID=soak -e AWS_SECRET_ACCESS_KEY=soak-secret
  -e S3_SYNC_INTERVAL_SECONDS=60
)

# Samples the server's memory and local disk usage (exact bytes, by part)
# every 2 seconds.
monitor() {
  local data="$SOAK_ROOT/data"
  while podman container exists soak-app; do
    printf '%s mem=%s total=%s chunks=%s db=%s wal=%s tmp=%s\n' "$(date +%T)" \
      "$(podman stats --no-stream --format '{{.MemUsage}}' soak-app 2>/dev/null | cut -d/ -f1 | tr -d ' ')" \
      "$(podman unshare du -sb "$data" 2>/dev/null | cut -f1)" \
      "$(podman unshare du -sb "$data/chunks" 2>/dev/null | cut -f1)" \
      "$(podman unshare stat -c %s "$data/transfer.sqlite3" 2>/dev/null)" \
      "$(podman unshare stat -c %s "$data/transfer.sqlite3-wal" 2>/dev/null)" \
      "$(podman unshare du -sb "$data/tmp" 2>/dev/null | cut -f1)" >> "$artifacts/monitor.log"
    sleep 2
  done
}

runner() {
  podman run --rm --network container:soak-app \
    -v "$SOAK_ROOT/repo/scripts:/app/scripts:ro" -v "$SOAK_ROOT/repo/src:/app/src:ro" \
    -v "$SOAK_ROOT/files:/files:ro" -v "$SOAK_ROOT/downloads:/downloads" \
    -v "$artifacts:/artifacts" \
    -e TRANSFER_BASE_URL=http://localhost:6611/secure-file-transfer -e SOAK_FILE="/files/$FILE" \
    -e SOAK_SHA256="$SHA256" -e SOAK_RESULTS=/artifacts/results.json \
    -e E2E_ARTIFACTS=/artifacts -e E2E_DOWNLOADS=/downloads \
    -e CDP_HOST=127.0.0.1 -e CDP_PORT=9222 "$@" "$DEV_IMAGE" \
    node "${SOAK_SCRIPT:?}"
}

start_chrome() {
  podman run -d --name soak-chrome --network container:soak-app --shm-size=2g \
    -v "$SOAK_ROOT/files:/files:ro" -v "$SOAK_ROOT/downloads:/downloads" \
    docker.io/chromedp/headless-shell:latest >/dev/null
}

podman network create transfer-soak >/dev/null 2>&1 || true
clean
[ "$scenario" = clean ] && exit 0
mkdir -p "$artifacts"
case "$scenario" in
  api-local) start_app; SOAK_SCRIPT=scripts/soak/api.mjs ;;
  api-s3) start_s3; start_app "${s3_env[@]}"; SOAK_SCRIPT=scripts/soak/api.mjs ;;
  browser-local) start_app; start_chrome; SOAK_SCRIPT=scripts/soak/browser.mjs ;;
  browser-s3) start_s3; start_app "${s3_env[@]}"; start_chrome; SOAK_SCRIPT=scripts/soak/browser.mjs ;;
  *) echo "unknown scenario $scenario"; exit 1 ;;
esac
monitor &
monitor_pid=$!
status=0
runner ${SOAK_RUNNER_ENV:-} 2>&1 | tee "$artifacts/runner.log" || status=$?
kill "$monitor_pid" 2>/dev/null || true
podman logs soak-app > "$artifacts/server.log" 2>&1 || true
echo "peak memory: $(cut -d' ' -f2 "$artifacts/monitor.log" | sort -t= -k2 -h | tail -1)"
echo "peak disk:   $(sort -t= -k3 -n "$artifacts/monitor.log" | awk -F'total=' '{split($2, a, " "); if (a[1] > max) {max = a[1]; line = $0}} END {print line}')"
echo "artifacts:   $artifacts"
exit "$status"
