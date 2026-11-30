#!/bin/sh
set -eu
out=.e2e-out/camera-frame-ci
run=$1
dist=$2
shift 2
uptime > "$out/$run-host.txt"
node node_modules/vite/bin/vite.js preview --outDir "$dist" --host 127.0.0.1 --port 4694 --strictPort > "$out/$run-preview.txt" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT INT TERM
i=0
while ! curl -fsS http://127.0.0.1:4694/ -o "$out/$run-served.html"; do
  kill -0 "$server"
  i=$((i+1))
  [ "$i" -lt 30 ]
  sleep 1
done
cmp "$dist/index.html" "$out/$run-served.html"
status=0
E2E_URL=http://127.0.0.1:4694/ node node_modules/@playwright/test/cli.js test --workers=1 --retries=0 --output="$out/$run" "$@" > "$out/$run-playwright.txt" 2>&1 || status=$?
uptime >> "$out/$run-host.txt"
exit "$status"
