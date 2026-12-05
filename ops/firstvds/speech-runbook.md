# Optional Russian server captions

Owner requested server processing on 2026-12-03. This explicitly authorizes this feature despite the general feature freeze. Editing/export stay local. The Captions sheet discovers the same-origin API, defaults to device processing, and requires a fresh audio-upload click. Only selected sections' mixed speech are uploaded as mono PCM16/16kHz WAV; other timeline sections are silence. Maximum project duration: 600 seconds. No shared frontend secret or account required.

## Operation

- Runtime: `/opt/chetko-speech/venv`, Python 3.12, pinned wheels in `server/speech/requirements.lock.txt`.
- Code: `/opt/chetko-speech/{app,infer,prewarm,wav}.py`. The unprivileged `chetko-speech.service` listens on `127.0.0.1:8765`.
- Environment: `/etc/chetko-speech.env`, based on `speech.env.example`. No credentials in this file.
- Set `SPEECH_PREWARM=1` to load models in one idle process. It receives one anonymous WAV descriptor through a private Unix socket, then exits. Measure idle memory before enabling on a host. Setting it to `0` and restarting restores cold inference. A failed prewarm or warmed inference switches that service instance to cold inference for future jobs.
- Model: original GigaAM v3 int8 parts assembled into `models/gigaam-v3.int8.onnx`, SHA256 `2e3fcb7a7b66030336fd10c2fcfb033bd1dc7e1bf238fe5cfd83b1d0cfc9d28e`. Existing vocabulary and Silero model reused. Native NumPy/ORT preprocessing follows the browser implementation.
- nginx: `speech-http.conf` in `/etc/nginx/conf.d/chetko-speech-http.conf`; `speech-location.conf` in `/etc/nginx/vhosts-resources/chetko-montazh.ru/chetko-speech.conf`. API responses are never cached; proxy buffering and access logging are disabled. The API trusts only nginx's loopback peer and overwritten client IP header.
- Check: `systemctl status chetko-speech`, `journalctl -u chetko-speech`, public `/api/speech/capabilities`. Logs contain operational errors, not audio/transcripts/tokens.

## Bounds and cleanup

One inference subprocess; at most four uploading/queued/running tasks. One outstanding task per IP (IPv6 /64 grouped), ten admissions per hour/IP. nginx also bounds connection and request rates. This controls resource use but is not account-based abuse protection; larger public scale requires authentication/quotas and capacity work.

Input <=19,200,044 bytes, upload <=120s, queue <=120s, inference <=540s. A client must renew its job lease by authenticated polling (initial grace 120s, then 90s). Abandoned tasks are cancelled, including killing/reaping the child. Anonymous input files close on success/error/cancel; restart drops ephemeral state. Results require a random bearer capability, expire after 900s, and are deleted immediately by the client after receipt; total result storage <=32MiB. Independent cleanup runs every 5s. No user media is included in backups.

Systemd limits: 150% CPU, 1800MiB RAM, zero swap, no outbound network, read-only system, private temporary directory. There is no GPU. Jobs can queue or be rejected; do not claim a mass-launch capacity guarantee from one fixture.

## Deploy / rollback

Install pinned requirements in the venv, copy code/unit/environment, run Python unittest suite, `systemctl daemon-reload`, restart service, then `nginx -t` and reload. Test actual API before changing frontend. Keep the website docroot a real directory (ispmanager ACME rejects a symlink); stage static files and atomically exchange directories, retaining old hashed assets for open tabs. Current deployment details are in `deployment.json`.

To disable processing: stop the service; capability detection hides the choice in newly opened sheets and in-flight requests fail visibly. Restore the prior static directory if reverting the UI. Do not silently upload or switch a local run to server processing.

## Evidence and limits

Native VPS benchmark on 60s of repository `eval_ru_talk.mp4` audio (public CC BY 4.0 fixture; see fixtures/README-eval_ru_talk.md): 7.392s including 1.857s model load, peak RSS 495708KiB, 129 words. Public HTTPS API under the service limits: 12.430s including upload/polling, 129 words, eight concurrent website probes with maximum 0.223s. Unauthorized result read returned 404; DELETE returned 204 and subsequent read 404.

13 backend tests passed on the actual Ubuntu server. Frontend typecheck, 926 tests (3 existing skips), lint and production build passed. Mocked server UI tests passed in WebKit and Chromium mobile emulation: fresh consent, cancellation, retry, no local ASR model download. Live public-origin browser checks passed on WebKit and Chromium: 85s natural Russian speech produced 65 editable caption rows in 18.338s and 18.064s respectively, including browser preparation/upload/polling. Each sent exactly one audio upload, no local ASR model request, no page error; result DELETE was confirmed. Evidence: speech-live-20261203.txt. Prior full export smoke remains recorded in https-smoke-20261203.txt; export implementation is unchanged. No physical-phone speedup or transcript accuracy/WER claim is made from these checks.

Global bug registry unchanged: 368 records, 168 unresolved, 32 open/reproduced. This feature does not close existing issues or establish Z1–Z7/physical-device launch readiness.

## Desktop/server wave, 2026-12-03 (v1.9.18)

Optional Russian recognition now also feeds automatic reels and script-aligned captions. Default processing remains on device; each upload is explicit. Reels plan edits privately and publish undoable steps after the last cancellable operation. Backend/model/quotas are unchanged. Public CC BY 85s speech fixture on the integrated candidate completed in 16.085s WebKit and 19.168s Chromium, including confirmed DELETE 204; one WAV upload and zero local ASR model downloads each. Subsequent public-site desktop/export checks passed in both engines. Details and limits: `reports/team/desktop-server-integration.md`.

## Isolated VPS acceptance · 2026-12-05

Candidate 712a7a2 ran outside the live service under a 150% CPU limit with the deployed pinned models. Two cold runs on 10.68 s of synthetic Russian speech took 3.496 and 3.249 s. Two ready-worker runs took 1.435 and 1.324 s after 1.862 and 1.960 s of preload. All four JSON results were byte-identical. Idle RSS was 371088 KiB. Peak child RSS was 434144 KiB. The gain applies to a ready worker, excluding upload and queue time. With a continuous backlog, preloading does not increase throughput.

All 28 isolated tests passed. A child-exit warning occurred during failure simulation. The live service was unchanged. At the next authorized rollout set SPEECH_PREWARM=1 on this VPS if memory headroom is still adequate. Authenticated running jobs with Prefer: wait=4 can receive completion without an extra polling delay. Older clients keep their original response shape.

## Speech-only rollout · 2026-12-05

With owner approval, restarted only chetko-speech, with SPEECH_PREWARM=1. The service uses app.py and prewarm.py from b90ca72. The deployed infer.py is 7b498df with only the 712a7a2 startup changes, preserving the live recognizer. The site's HTML checksum did not change. The public client still polls every 1.5 s. No client, model, nginx or reliability rollout.

The root-only directory /root/chetko-speech-20261205-szLBbq contains old and new files with SHA-256 manifests. For rollback verify the old manifest and confirm the service is idle, restore old app.py, infer.py and chetko-speech.env to their original locations, move prewarm.py out of the service directory, restart only chetko-speech and verify availability.

On a synthetic 10.68-second Russian WAV, two HTTPS polls at 450 ms intervals observed completion in 4.269/4.078 s before and 1.954/3.420 s after. POST took 0.249/0.622 s before and 0.472/2.110 s after. A separate check at the live client's polling interval completed in 1.947 s. All result hashes matched, including word timing. DELETE returned 204 for each job. A new idle worker was present and automatic restarts were zero.
