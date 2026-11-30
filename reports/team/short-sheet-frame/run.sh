#!/bin/sh
set -eu
# Run from the repository root via E2E_SLOTS=1 sh scripts/e2e-slot.sh sh "$0".
out=.e2e-out/short-sheet-ci
probe_prefix=e2e/qa-chetko-sheet-probe
mkdir -p "$out"
for mode in old-lagged new-lagged new-frame-jump; do
  test ! -e "$probe_prefix-$mode.spec.ts"
done
cleanup() {
  if [ -n "${server_pid:-}" ]; then kill "$server_pid" 2>/dev/null || true; fi
  for mode in old-lagged new-lagged new-frame-jump; do rm -f "$probe_prefix-$mode.spec.ts"; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 reports/team/short-sheet-frame/prepare-controls.py
git diff --exit-code a0b233b -- src vite.config.ts package-lock.json
git diff --exit-code a0b233b ca1a8b8 --
uptime > "$out/load.txt"
node scripts/copy-assets.mjs
node node_modules/vite/bin/vite.js build --logLevel warn > "$out/build.txt" 2>&1
node node_modules/vite/bin/vite.js preview --port 4672 --strictPort --host 127.0.0.1 > "$out/server.txt" 2>&1 &
server_pid=$!
for check in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:4672/ > /dev/null 2>&1; then break; fi
  sleep 0.25
done
curl -fsS http://127.0.0.1:4672/ > /dev/null
export E2E_URL=http://127.0.0.1:4672/
official_status=0
node node_modules/@playwright/test/cli.js test qa-chetko-screens.spec.ts --grep 'the frame does not jump while it is open' --workers=1 --output "$out/official-results" > "$out/official.txt" 2>&1 || official_status=$?
echo "official exit=$official_status"
probe_status=0
node node_modules/@playwright/test/cli.js test qa-chetko-sheet-probe --grep 'the frame does not jump while it is open' --workers=1 --output "$out/probe-results" > "$out/probes.txt" 2>&1 || probe_status=$?
echo "probes exit=$probe_status"
test "$official_status" -eq 0 && test "$probe_status" -eq 1
