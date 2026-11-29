#!/bin/sh
# Run via E2E_SLOTS=1 sh scripts/e2e-slot.sh sh reports/team/style-speed/run.sh
set -eu

out="$PWD/test-results/style-speed"
test ! -e "$out/base.playwright.json"
test ! -e "$out/candidate.playwright.json"

quiet() {
  for attempt in $(seq 1 12); do
    if sysctl -n vm.loadavg | awk '{ exit !($2 < 4) }'; then return; fi
    sleep 5
  done
  echo "Host did not reach load < 4 within 60 seconds: $(uptime)" >&2
  return 1
}

for side in base candidate; do
  (cd "$out/$side" && node node_modules/vite/bin/vite.js build --logLevel warn \
    --outDir "$out/$side-dist" --emptyOutDir) > "$out/$side.build.txt" 2>&1
done

run() (
  side="$1"
  port="$2"
  cd "$out/$side" || return 2
  node node_modules/vite/bin/vite.js preview --outDir "$out/$side-dist" --port "$port" \
    --strictPort --host 127.0.0.1 > "$out/$side.server.txt" 2>&1 &
  server=$!
  trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
  url="http://127.0.0.1:$port/"
  for attempt in $(seq 1 60); do
    kill -0 "$server" 2>/dev/null || return 2
    if curl -fs "$url" >/dev/null; then break; fi
    sleep 1
  done
  curl -fs "$url" | cmp - "$out/$side-dist/index.html" > /dev/null || return 2
  quiet || return 2

  {
    echo "Revision: $(cat .revision)"
    sw_vers
    uname -m
    node --version
    uptime
  } > "$out/$side.host.txt"
  ps -Ao %cpu,comm -r | head -12 >> "$out/$side.host.txt"
  code=0
  SPEED=1 E2E_URL="$url" PLAYWRIGHT_JSON_OUTPUT_FILE="$out/$side.playwright.json" \
    node node_modules/playwright/cli.js test e2e/qa-speed.spec.ts \
    --grep 'every caption and text template' --project=speed-chromium --workers=1 \
    --retries=0 --reporter=line,json --output="$out/$side-results" \
    > "$out/$side.playwright.txt" 2>&1 || code=$?
  uptime >> "$out/$side.host.txt"
  ps -Ao %cpu,comm -r | head -12 >> "$out/$side.host.txt"
  node --input-type=module - "$out/$side" <<'NODE'
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const prefix = process.argv[2];
if (existsSync(`${prefix}.playwright.json`)) {
  const report = JSON.parse(readFileSync(`${prefix}.playwright.json`, 'utf8'));
  function attachments(suite) {
    const direct = suite.specs?.flatMap((s) => s.tests.flatMap((t) => t.results.flatMap((r) => r.attachments))) ?? [];
    return [...direct, ...(suite.suites?.flatMap(attachments) ?? [])];
  }
  const rows = report.suites.flatMap(attachments).find((a) => a.name === 'styles measurements');
  if (rows?.body) writeFileSync(`${prefix}.rows.json`, Buffer.from(rows.body, 'base64'));
}
NODE
  return "$code"
)

base=0
candidate=0
run base 4661 || base=$?
if [ "$base" -eq 2 ]; then exit "$base"; fi
run candidate 4662 || candidate=$?
printf 'Styles A/B exit codes: base %s, candidate %s\n' "$base" "$candidate"
test "$base" -eq 0 && test "$candidate" -eq 0
