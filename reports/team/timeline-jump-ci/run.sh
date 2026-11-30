#!/bin/sh
set -eu
out=.e2e-out/timeline-jump-ci
mkdir -p "$out"
baseline_dist=${TIMELINE_BASE_DIST:?absolute path to the unchanged a0b233b/4144267 production build}
server=
cleanup() { if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
start_preview() {
  node node_modules/vite/bin/vite.js preview --outDir "$1" --host 127.0.0.1 --port 4691 --strictPort > "$out/preview-$2.txt" 2>&1 &
  server=$!
  for i in $(seq 1 50); do
    if curl -fsS http://127.0.0.1:4691/ > "$out/served-$2.html" 2>/dev/null; then break; fi
    sleep .2
  done
  kill -0 "$server"
  cmp "$1/index.html" "$out/served-$2.html"
}
stop_preview() {
  kill "$server"
  wait "$server" 2>/dev/null || true
  server=
}
run_tests() {
  label=$1
  shift
  E2E_URL=http://127.0.0.1:4691/ node node_modules/@playwright/test/cli.js test --workers=1 --retries=0 --output "$out/$label" "$@" > "$out/$label.txt" 2>&1
}
git diff --exit-code a0b233b 4144267 -- src public index.html vite.config.ts package.json package-lock.json
git diff --exit-code 4144267 9c3d308 --
uptime > "$out/load.txt"
start_preview "$baseline_dist" baseline
baseline=0
run_tests red qa-ui-rows.spec.ts --grep 'the first playback update preserves' || baseline=$?
echo "baseline_test_exit=$baseline"
node reports/team/timeline-jump-ci/probe.mjs > "$out/baseline-probe.txt" 2>&1
stop_preview
node node_modules/typescript/bin/tsc --project tsconfig.json --noEmit > "$out/typecheck.txt" 2>&1
node node_modules/vitest/vitest.mjs run src/core/fuzz-timeline.test.ts src/core/ruler.test.ts > "$out/unit.txt" 2>&1
node scripts/copy-assets.mjs
node node_modules/vite/bin/vite.js build --logLevel warn > "$out/build.txt" 2>&1
start_preview "$PWD/dist" candidate
green=0
run_tests green qa-ui-rows.spec.ts --grep 'SW-U-17' || green=$?
echo "candidate_test_exit=$green"
node reports/team/timeline-jump-ci/probe.mjs > "$out/candidate-probe.txt" 2>&1
related=0
run_tests related editor.spec.ts --grep 'scrolling the timeline by hand|timeline: trim, reorder|trimming the start of a main clip|dragging a clip to the edge of the timeline|the timeline works from the keyboard' || related=$?
echo "related_test_exit=$related"
test "$baseline" -eq 1 && test "$green" -eq 0 && test "$related" -eq 0
