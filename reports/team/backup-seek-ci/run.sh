#!/bin/sh
# Run from the repository root through scripts/e2e-slot.sh with E2E_SLOTS=1.
# Supply absolute paths to both production builds and the extracted CI archive.
set -eu
pre_e51=${BACKUP_PRE_E51_DIST:?absolute path to the pre-e51 production build}
current=${BACKUP_CURRENT_DIST:?absolute path to the 02f663d production build}
: "${BACKUP_FIXTURE:?absolute path to the 62,559,120-byte CI archive}"
out=.e2e-out/backup-ci
mkdir -p "$out"
server=
cleanup() { if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
start_preview() {
  node node_modules/vite/bin/vite.js preview --outDir "$1" --host 127.0.0.1 --port 4693 --strictPort > "$out/preview-$2.txt" 2>&1 &
  server=$!
  for attempt in $(seq 1 50); do
    if curl -fsS http://127.0.0.1:4693/ > "$out/served-$2.html" 2>/dev/null; then break; fi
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
start_preview "$pre_e51" pre-e51
node reports/team/backup-seek-ci/observe.mjs pre-e51 > "$out/pre-e51.txt"
stop_preview
start_preview "$current" current
node reports/team/backup-seek-ci/observe.mjs current > "$out/current.txt"
E2E_URL=http://127.0.0.1:4693/ node node_modules/@playwright/test/cli.js test e2e/qa-media-backup.spec.ts \
  --grep 'backup edges:' --workers=1 --retries=0 --output "$out/final" > "$out/final.txt" 2>&1
