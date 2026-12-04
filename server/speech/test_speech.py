import asyncio
from collections import deque
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
import wave

import numpy as np

import app
from infer import speech_probabilities, ctc_words, features, parse_vocab, transcribe, vad_segments, windows, MAX_WINDOW
from wav import MAX_BYTES, SAMPLE_RATE, validate_wav


def wav_bytes(frames=1600, rate=16000):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setparams((1, 2, rate, frames, "NONE", "not compressed"))
        wav.writeframes(bytes(frames * 2))
    return buffer.getvalue()


class AudioTests(unittest.TestCase):
    def test_exact_wav_constraints(self):
        audio = wav_bytes()
        self.assertEqual(validate_wav(io.BytesIO(audio)), 1600)
        for invalid in [audio[:-2], audio + b"\0\0", wav_bytes(rate=48000), wav_bytes(frames=0)]:
            with self.assertRaises(ValueError):
                validate_wav(io.BytesIO(invalid))

    def test_features_match_browser_reference(self):
        i = np.arange(1600)
        audio = (0.5 * np.sin(2 * np.pi * 440 * i / 16000)
                 + 0.1 * np.sin(2 * np.pi * 3000 * i / 16000)).astype(np.float32)
        data = features(audio)
        self.assertEqual(data.shape, (64, 9))
        # Same reference values and tolerance as src/core/gigaam.test.ts.
        expected = [-9.18102, -6.11349, 5.45951, -10.52658, -9.40218, -8.81761]
        np.testing.assert_allclose(data[[0, 5, 10, 25, 40, 63], [0, 0, 3, 5, 8, 4]],
                                   expected, rtol=0, atol=0.0005)
        self.assertEqual(features(audio[:100]).shape, (64, 0))

    def test_ctc_repeats_blank_punctuation_and_times(self):
        vocab = parse_vocab("<unk> 0\n▁ 1\n, 2\n▁при 3\nвет 4\n▁мир 5\n<blk> 6\n")
        ids = [6, 3, 3, 6, 4, 6, 1, 2, 6, 5, 5, 6, 5]
        words = ctc_words(np.eye(7)[ids], vocab)
        self.assertEqual([word["text"] for word in words], ["привет,", "мир", "мир"])
        np.testing.assert_allclose([(w["t0"], w["t1"]) for w in words], [
            (0.04, 0.32), (0.36, 0.44), (0.48, 0.52),
        ], rtol=0, atol=1e-8)

    def test_vad_reads_tail_and_does_not_invent_time(self):
        class Vad:
            def run(self, _, inputs):
                self.last = inputs["input"][0].copy()
                return np.array([0.8]), inputs["state"]
        vad = Vad()
        audio = np.ones(9 * 512 + 197, dtype=np.float32)
        probs = speech_probabilities(audio, vad)
        self.assertEqual(len(probs), 10)
        np.testing.assert_array_equal(vad.last[:64 + 197], 1)
        np.testing.assert_array_equal(vad.last[64 + 197:], 0)
        self.assertEqual(vad_segments(probs, len(audio)), [(0, len(audio))])
        self.assertEqual(vad_segments(probs[:8], 3999), [])  # below 250 ms

    def test_last_window_keeps_context_for_a_trailing_word(self):
        for extra in [1, 320, 512, 4000]:
            audio = np.ones(MAX_WINDOW + extra, dtype=np.float32)
            chunks = list(windows(audio, [(0, len(audio))]))
            self.assertEqual(chunks[0][0], 0)
            self.assertEqual(chunks[-1][1], len(audio))
            self.assertEqual(chunks[0][1], chunks[1][0])
            self.assertTrue(all(16000 <= b - a <= MAX_WINDOW for a, b in chunks))

    def test_vad_hysteresis_padding_and_quiet_cuts(self):
        probs = np.zeros(200, dtype=np.float32)
        probs[40:55] = 0.25
        probs[55:60] = 0.2
        probs[80:100] = 0.74
        self.assertEqual(vad_segments(probs), [(40 * 512 - 12800, 100 * 512 + 12800)])
        audio = np.ones(640000, dtype=np.float32)
        cut = 19 * 16000
        audio[cut - 320:cut + 320] = 0
        chunks = list(windows(audio, [(0, len(audio))]))
        self.assertEqual(chunks, [(0, cut), (cut, cut + MAX_WINDOW), (cut + MAX_WINDOW, len(audio))])


    def test_ctc_recovers_only_a_confident_phrase_in_an_interior_vad_gap(self):
        vocab = parse_vocab("▁да 0\n▁это 1\n▁речь 2\n▁снова 3\n<blk> 4\n")
        frames = 20 * SAMPLE_RATE
        audio = wav_bytes(frames)[:44] + np.ones(frames, dtype="<i2").tobytes()
        segments = [(0, 3 * SAMPLE_RATE), (5 * SAMPLE_RATE, frames)]

        class Session:
            def __init__(self, gap_tokens, score):
                self.gap_tokens = gap_tokens
                self.score = score

            def run(self, _, inputs):
                length = inputs["feature_lengths"][0]
                original = length > 500
                probs = np.full((1, 200 if original else 75, 5), -10., dtype=np.float32)
                probs[0, :, 4] = 0
                tokens = [(0, 3), (140, 3)] if original else self.gap_tokens
                for frame, token in tokens:
                    probs[0, frame, 4] = -10
                    probs[0, frame, token] = self.score
                return [probs]

        phrase = [(17, 0), (24, 1), (35, 2)]
        context = [(2, 3), (68, 3)]
        for tokens, score, expected in (
            (context + phrase, 0., ["снова", "да", "это", "речь", "снова"]),
            (context + phrase, -0.5, ["снова", "снова"]),
            (context + phrase[:2], 0., ["снова", "снова"]),
        ):
            with self.subTest(tokens=tokens, score=score):
                session = Session(tokens, score)
                with patch("infer.speech_probabilities"), patch("infer.vad_segments", return_value=segments):
                    result = transcribe(io.BytesIO(audio), session, vocab, None)
                self.assertEqual([word["text"] for word in result["words"]], expected)
                self.assertEqual(result["speech"][0], [0, 3])
                self.assertEqual(result["speech"][-1], [5, 20])
                if len(expected) == 5:
                    self.assertEqual(len(result["speech"]), 3)
                    self.assertEqual(result["speech"][1], [result["words"][1]["t0"], result["words"][3]["t1"]])
                    self.assertEqual(result["words"][0]["t0"], 0)
                    self.assertAlmostEqual(result["words"][-1]["t0"], 5.6)
                else:
                    self.assertEqual(len(result["speech"]), 2)


class ServiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = self.enterContext(tempfile.TemporaryDirectory())
        self.service = app.SpeechService(directory=self.temp)
        self.enterContext(patch.object(self.service, "available", return_value=True))

    async def request(self, method, path, *, ip=b"192.0.2.1", origin=None, auth=None,
                      events=None, peer="127.0.0.1", extra=()):
        headers = [(b"x-real-ip", ip), (b"content-type", b"audio/wav"), *extra]
        if origin is not None:
            headers.append((b"origin", origin))
        elif method != "GET":
            headers.append((b"origin", self.service.origin))
        if auth is not None:
            headers.append((b"authorization", b"Bearer " + auth.encode()))
        messages = deque(events if events is not None else [
            {"type": "http.request", "body": wav_bytes(), "more_body": False},
        ])
        sent = []

        async def receive():
            if not messages:
                await asyncio.Future()
            return messages.popleft()

        async def send(message):
            sent.append(message)

        await self.service({
            "type": "http", "path": path, "method": method,
            "headers": headers, "client": (peer, 1),
        }, receive, send)
        if not sent:
            return None, None
        self.assertIn((b"cache-control", b"no-store"), sent[0]["headers"])
        return sent[0]["status"], json.loads(sent[1]["body"]) if sent[1]["body"] else None

    async def test_capabilities_origin_and_address(self):
        status, result = await self.request("GET", app.PREFIX + "/capabilities")
        self.assertEqual((status, result["maxBytes"], result["retentionSeconds"]), (200, MAX_BYTES, 900))
        self.assertEqual((await self.request("POST", app.JOBS, origin=b"https://unrelated.test"))[0], 403)
        self.assertEqual((await self.request("POST", app.JOBS, peer="192.0.2.80"))[0], 403)
        self.assertFalse(self.service.jobs)

    async def test_queue_auth_and_queued_delete(self):
        status, job = await self.request("POST", app.JOBS)
        self.assertEqual(status, 202)
        path = app.JOBS + "/" + job["id"]
        self.assertEqual((await self.request("GET", path))[0], 404)
        self.assertEqual((await self.request("GET", path, auth="A" * 43))[0], 404)
        self.assertEqual(await asyncio.wait_for(self.request(
            "GET", path, auth=job["token"], extra=[(b"prefer", b"wait=4")],
        ), .5), (200, {"status": "queued", "position": 1}))
        self.assertEqual((await self.request("POST", app.JOBS))[0], 429)
        for i in range(2, 5):
            self.assertEqual((await self.request("POST", app.JOBS, ip=f"192.0.2.{i}".encode()))[0], 202)
        self.assertEqual((await self.request("POST", app.JOBS, ip=b"192.0.2.5"))[0], 503)
        upload = self.service.jobs[job["id"]].upload
        self.assertEqual(await self.request("DELETE", path, auth=job["token"]), (204, None))
        self.assertTrue(upload.closed)
        self.assertEqual((await self.request("GET", path, auth=job["token"]))[0], 404)
        self.assertEqual((await self.request("POST", app.JOBS))[0], 202)
        self.assertFalse(list(Path(self.temp).iterdir()))
        for queued in self.service.pending:
            self.service.finish(queued)

    async def test_queue_deadline_and_abandoned_job_release_input(self):
        _, auth = await self.request("POST", app.JOBS)
        job = self.service.jobs[auth["id"]]
        path = app.JOBS + "/" + job.id
        job.lease = time.monotonic() + 1
        await self.request("GET", path, auth=auth["token"])
        self.assertGreater(job.lease, time.monotonic() + 1)
        upload = job.upload
        job.queue_deadline = time.monotonic() - 1
        self.assertEqual(await self.request("GET", path, auth=auth["token"]), (200, {
            "status": "error", "error": "queue_timed_out",
        }))
        self.assertTrue(upload.closed)
        self.assertFalse(self.service.pending)

    async def test_expired_running_lease_reaps_child(self):
        self.worker("import time\ntime.sleep(500)\n")
        await self.consume()
        _, body = await self.request("POST", app.JOBS)
        job = self.service.jobs[body["id"]]
        upload = job.upload
        async with asyncio.timeout(3):
            while job.status != "running":
                await asyncio.sleep(0.01)
        self.service.expire(job.lease + 1)
        await asyncio.wait_for(job.released.wait(), timeout=3)
        self.assertEqual(job.status, "cancelled")
        self.assertTrue(upload.closed)

    async def test_invalid_uploads_release_storage_and_consume_rate_limit(self):
        stream = [{"type": "http.request", "body": b"invalid"}]
        for _ in range(app.RATE_LIMIT):
            status, body = await self.request("POST", app.JOBS, events=stream)
            self.assertEqual((status, body["error"]), (400, "invalid_wav"))
        self.assertEqual((await self.request("POST", app.JOBS))[0], 429)
        self.assertFalse(self.service.jobs)
        self.assertFalse(list(Path(self.temp).iterdir()))
        self.service.expire(time.monotonic() + app.RATE_PERIOD + 1)
        self.assertFalse(self.service.rates)

    async def test_upload_hard_byte_bound_and_disconnect(self):
        large = [(b"content-length", str(MAX_BYTES + 2).encode())]
        self.assertEqual((await self.request("POST", app.JOBS, extra=large))[0], 413)
        overflow = {"type": "http.request", "body": bytes(MAX_BYTES + 1)}
        self.assertEqual((await self.request("POST", app.JOBS, events=[overflow]))[0], 413)
        self.assertEqual(await self.request("POST", app.JOBS, events=[{"type": "http.disconnect"}]), (None, None))
        self.assertFalse(self.service.jobs)
        self.assertFalse(list(Path(self.temp).iterdir()))

    async def consume(self):
        task = asyncio.create_task(self.service.consume())

        async def stop():
            self.service.closing = True
            if self.service.running is not None:
                self.service.running.cancel.set()
            self.service.wake.set()
            await asyncio.wait_for(task, timeout=3)

        self.addAsyncCleanup(stop)

    def worker(self, code):
        script = Path(self.temp) / "worker.py"
        script.write_text(code, encoding="utf-8")
        self.enterContext(patch.object(app, "SCRIPT", script))

    async def running_job(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def infer(job):
            started.set()
            await finish.wait()
            if job.cancel.is_set():
                job.status = "cancelled"
            else:
                job.result = b'{"language":"russian","words":[],"speech":[]}'
                job.status = "done"

        self.enterContext(patch.object(self.service, "infer", side_effect=infer))
        await self.consume()
        self.addAsyncCleanup(self.finish_test_job, finish)
        _, body = await self.request("POST", app.JOBS)
        await asyncio.wait_for(started.wait(), .5)
        return self.service.jobs[body["id"]], body["token"], finish

    async def finish_test_job(self, finish):
        finish.set()

    async def start_waiter(self, job, token):
        task = asyncio.create_task(self.request("GET", app.JOBS + "/" + job.id, auth=token,
                                                extra=[(b"prefer", b"wait=4")]))
        async with asyncio.timeout(.5):
            while job.waiter is None and not task.done():
                await asyncio.sleep(0)
        self.assertIsNotNone(job.waiter)
        return task

    async def test_preferred_poll_wakes_on_completion_and_limits_waiters(self):
        job, token, finish = await self.running_job()
        path = app.JOBS + "/" + job.id
        job.lease = time.monotonic() + 1
        first = await self.start_waiter(job, token)
        self.assertGreater(job.lease, time.monotonic() + 1)
        self.assertEqual(await asyncio.wait_for(self.request("GET", path, auth=token, extra=[
            (b"prefer", b"wait=4"),
        ]), .5), (200, {"status": "running"}))
        self.assertEqual(await asyncio.wait_for(self.request("GET", path, auth=token), .5), (200, {"status": "running"}))
        self.assertEqual((await self.request("GET", path, auth="A" * 43, extra=[(b"prefer", b"wait=4")]))[0], 404)
        self.assertFalse(first.done())

        finish.set()
        status, response = await asyncio.wait_for(first, .5)
        self.assertEqual(status, 200)
        self.assertEqual(response, {"status": "done", "result": {"language": "russian", "words": [], "speech": []}})
        self.assertIsNone(job.waiter)

    async def test_preferred_poll_is_bounded_and_disconnect_releases_waiter(self):
        job, token, _ = await self.running_job()
        path = app.JOBS + "/" + job.id
        prefer = [(b"prefer", b"wait=4")]
        self.assertEqual(await asyncio.wait_for(self.request(
            "GET", path, auth=token, extra=prefer, events=[{"type": "http.disconnect"}],
        ), .5), (None, None))
        self.assertIsNone(job.waiter)
        with patch.object(app, "POLL_WAIT", .02):
            self.assertEqual(await asyncio.wait_for(self.request(
                "GET", path, auth=token, extra=prefer,
            ), .5), (200, {"status": "running"}))
        self.assertIsNone(job.waiter)

    async def test_waiter_wakes_when_job_is_removed_before_worker_cleanup(self):
        job, token, finish = await self.running_job()
        first = await self.start_waiter(job, token)
        deleting = asyncio.create_task(self.request("DELETE", app.JOBS + "/" + job.id, auth=token))
        self.assertEqual((await asyncio.wait_for(first, .5))[0], 404)
        self.assertFalse(deleting.done())
        self.assertTrue(job.cancel.is_set())
        finish.set()
        self.assertEqual(await asyncio.wait_for(deleting, .5), (204, None))

    async def test_waiter_rechecks_expiry_and_wakes_on_abandoned_lease(self):
        job, token, _ = await self.running_job()
        first = await self.start_waiter(job, token)
        job.lease = time.monotonic() - 1
        self.service.expire(time.monotonic())
        self.assertEqual(await asyncio.wait_for(first, .5), (200, {"status": "cancelled"}))

        job.cancel.clear()
        job.lease = time.monotonic() + 1
        second = await self.start_waiter(job, token)
        job.expires = time.monotonic() - 1
        self.service.expire(time.monotonic())
        self.assertEqual((await asyncio.wait_for(second, .5))[0], 404)

    async def test_result_expires_and_file_closes(self):
        self.worker("import sys\nassert sys.stdin.buffer.read(4) == b'RIFF'\n"
                    "print('{\"language\":\"russian\",\"words\":[],\"speech\":[]}')\n")
        await self.consume()
        _, body = await self.request("POST", app.JOBS)
        job = self.service.jobs[body["id"]]
        upload = job.upload
        await asyncio.wait_for(job.released.wait(), timeout=3)
        self.assertTrue(upload.closed)
        path = app.JOBS + "/" + job.id
        self.assertEqual((await self.request("GET", path, auth=body["token"]))[1]["status"], "done")
        job.expires = time.monotonic() - 1
        self.assertEqual((await self.request("GET", path, auth=body["token"]))[0], 404)

    async def test_running_delete_reaps_child(self):
        witness = Path(self.temp) / "pid"
        self.worker(f"import os, time\nopen({str(witness)!r}, 'w').write(str(os.getpid()))\ntime.sleep(500)\n")
        await self.consume()
        _, body = await self.request("POST", app.JOBS)
        job = self.service.jobs[body["id"]]
        upload = job.upload
        async with asyncio.timeout(3):
            while not witness.exists() or not witness.stat().st_size:
                await asyncio.sleep(0.01)
        pid = int(witness.read_text())
        self.assertEqual(await self.request("DELETE", app.JOBS + "/" + job.id, auth=body["token"]), (204, None))
        self.assertEqual(job.status, "cancelled")
        self.assertTrue(upload.closed)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    async def test_inference_timeout_releases_input(self):
        self.worker("import time\ntime.sleep(500)\n")
        self.enterContext(patch.object(app, "INFERENCE_TIMEOUT", 0.1))
        await self.consume()
        _, body = await self.request("POST", app.JOBS)
        job = self.service.jobs[body["id"]]
        upload = job.upload
        await asyncio.wait_for(job.released.wait(), timeout=3)
        self.assertEqual((job.status, job.error), ("error", "recognition_timed_out"))
        self.assertTrue(upload.closed)


if __name__ == "__main__":
    unittest.main()
