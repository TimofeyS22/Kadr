#!/bin/sh
# Run from the a0b233b worktree through scripts/e2e-slot.sh. Prepare the pinned live archive first.
set -eu
mode=$1
root=$PWD
scratch="$root/test-results/stage-review"
logs="$root/reports/team/stage-review"
url=http://127.0.0.1:4651/Kadr/
out="$scratch/$mode"
site="$out/site"
mkdir -p "$out"

case "$mode" in
  exact)
    (cd "$scratch/live-source" && KADR_BASE=/Kadr/ VITE_STAGE= VITE_BUILD_SHA= VITE_MODEL_BASE= npm run build -- --outDir "$site" --emptyOutDir) > "$out/live-build.log" 2>&1
    KADR_BASE=/Kadr/next/ VITE_STAGE=next VITE_MODEL_BASE=/Kadr/ VITE_BUILD_SHA=a0b233b npm run build -- --outDir "$site/next" --emptyOutDir > "$out/next-build.log" 2>&1
    ;;
  updated-live)
    KADR_BASE=/Kadr/ VITE_STAGE= VITE_BUILD_SHA= VITE_MODEL_BASE= npm run build -- --outDir "$site" --emptyOutDir > "$out/live-build.log" 2>&1
    ln -s "$scratch/exact/site/next" "$site/next"
    ;;
  observe-exact|diagnose-worker)
    site="$scratch/exact/site"
    ;;
  *) exit 2 ;;
esac

KADR_BASE=/Kadr/ ./node_modules/.bin/vite preview --outDir "$site" --host 127.0.0.1 --port 4651 --strictPort > "$out/server.log" 2>&1 &
server=$!
scratch_spec=
trap 'kill "$server" 2>/dev/null || true; if [ -n "$scratch_spec" ]; then rm -f "$scratch_spec"; fi' EXIT INT TERM
for attempt in $(seq 1 20); do
  kill -0 "$server" 2>/dev/null || break
  if rg -q 'http://127.0.0.1:4651/Kadr/' "$out/server.log" && curl --fail --silent "$url" -o "$out/live.html"; then
    break
  fi
  sleep 1
done
test -s "$out/live.html"
curl --fail --silent "${url}next/" -o "$out/next.html"
rg -q '<meta name="robots" content="noindex" />' "$out/next.html"
if rg -q '<meta name="robots"' "$out/live.html"; then exit 1; fi
if [ "$mode" = diagnose-worker ]; then
  node reports/team/stage-review/diagnose-worker.mjs "$site/next" > "$logs/worker-diagnostic.json"
  exit
fi
if [ "$mode" = observe-exact ]; then
  observe=0
  node reports/team/stage-review/observe.mjs "$url" > "$logs/separate-origin-observation.json" || observe=$?
  temp_spec="$root/e2e/qa-stage-backup-observer.spec.ts"
  test ! -e "$temp_spec"
  scratch_spec="$temp_spec"
  python3 reports/team/stage-review/backup-fixture.py "$scratch_spec"
  backup=0
  E2E_URL="${url}next/" ./node_modules/.bin/playwright test "${scratch_spec#"$root/"}" --project=iphone-webkit --project=android-chromium --workers=1 --retries=0 --output "$out/backup" -g 'every project goes from Safari' > "$logs/stage-backup.txt" 2>&1 || backup=$?
  printf '\nBackup exit status: %s\n' "$backup" >> "$logs/stage-backup.txt"
  printf 'Separate-origin observation exit %s, backup exit %s\n' "$observe" "$backup"
  [ "$observe" = 0 ] && [ "$backup" = 0 ]
  exit
fi
{
  printf 'Live URL %s\n' "$url"
  rg '<script type="module"' "$out/live.html"
  printf 'Next URL %snext/\n' "$url"
  rg '<script type="module"|name="robots"' "$out/next.html"
} > "$logs/$mode-http.txt"

stage=0
{ uptime; STAGE=1 E2E_URL="$url" ./node_modules/.bin/playwright test e2e/qa-platform-stage.spec.ts --project=stage-webkit --project=stage-chromium --workers=1 --retries=0 --output "$out/stage"; } > "$logs/$mode-stage.txt" 2>&1 || stage=$?
printf '\nStage exit status: %s\n' "$stage" >> "$logs/$mode-stage.txt"

observe=0
node reports/team/stage-review/observe.mjs "$url" > "$logs/$mode-observation.json" 2> "$out/observation-error.log" || observe=$?
printf 'Stage exit %s, browser observation exit %s\n' "$stage" "$observe"

[ "$stage" = 0 ] && [ "$observe" = 0 ]
