#!/bin/sh
# From the repository root with a matching production build in dist (or set PRIVACY_DIST):
# E2E_SLOTS=1 sh scripts/e2e-slot.sh sh reports/team/privacy-canary-ci/run.sh
set -eu
out=.e2e-out/privacy-ci
tools=reports/team/privacy-canary-ci
prefix=e2e/qa-privacy-probe
mkdir -p "$out"
test -d "${PRIVACY_DIST:-dist}"
for mode in old late malformed leak; do test ! -e "$prefix-$mode.spec.ts"; done
cleanup() {
  if [ -n "${server:-}" ]; then kill "$server" 2>/dev/null || true; fi
  for mode in old late malformed leak; do rm -f "$prefix-$mode.spec.ts"; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 "$tools/prepare-controls.py"
for mode in normal held old late malformed leak; do
  hold=0
  expected=1
  case "$mode" in
    normal) expected=0; set -- qa-privacy-canary.spec.ts ;;
    held) expected=0; hold=1; set -- qa-privacy-canary.spec.ts --project=android-chromium ;;
    old|late) hold=1; set -- "qa-privacy-probe-$mode.spec.ts" --project=android-chromium ;;
    malformed) hold=1; set -- "qa-privacy-probe-$mode.spec.ts" ;;
    leak) set -- "qa-privacy-probe-$mode.spec.ts" ;;
  esac
  PRIVACY_HOLD_SW="$hold" node "$tools/preview.mjs" > "$out/wire-$mode.txt" 2>&1 &
  server=$!
  for i in $(seq 1 40); do
    if curl -fsS http://127.0.0.1:4682/ >/dev/null 2>&1; then break; fi
    sleep .2
  done
  curl -fsS http://127.0.0.1:4682/ >/dev/null
  status=0
  E2E_URL=http://127.0.0.1:4682/ node node_modules/@playwright/test/cli.js test --workers=1 --retries=0 \
    --output "$out/$mode" "$@" > "$out/$mode.txt" 2>&1 || status=$?
  kill "$server"
  wait "$server" 2>/dev/null || true
  server=
  printf '%s exit=%s expected=%s\n' "$mode" "$status" "$expected"
  test "$status" -eq "$expected"
done
