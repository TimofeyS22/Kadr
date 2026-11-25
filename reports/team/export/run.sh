#!/bin/sh
# From the worktree root: sh scripts/e2e-slot.sh sh reports/team/export/run.sh build SITE OUT [Playwright args].
# Use «reuse» to run the same test against an already built SITE, including the archived baseline.
set -eu
mode=$1
site=$2
out=$3
shift 3
mkdir -p "$out"
case "$mode" in
  build)
    node scripts/copy-assets.mjs
    ./node_modules/.bin/vite build --configLoader runner --outDir "$site" > "$out/build.log" 2>&1
    ;;
  reuse) test -f "$site/index.html" ;;
  *) exit 2 ;;
esac

./node_modules/.bin/vite preview --configLoader runner --outDir "$site" --host 127.0.0.1 --port 4611 --strictPort > "$out/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT INT TERM
online=false
for attempt in $(seq 1 20); do
  kill -0 "$server" 2>/dev/null || break
  if rg -q 'http://127.0.0.1:4611/' "$out/server.log" && curl --fail --silent http://127.0.0.1:4611/ -o /dev/null; then
    online=true
    break
  fi
  sleep 1
done
if [ "$online" != true ]; then cat "$out/server.log"; exit 1; fi

uptime
code=0
E2E_URL=http://127.0.0.1:4611/ ./node_modules/.bin/playwright test --workers=1 --output "$out/pw" "$@" || code=$?
uptime
exit "$code"
