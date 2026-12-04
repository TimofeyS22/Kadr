import asyncio
import io
import json
from pathlib import Path
import socket
import tempfile
import textwrap
import unittest
from unittest.mock import patch
import wave

import app
from prewarm import READY, REQUEST, receive_upload


@unittest.skipUnless(hasattr(socket, "send_fds") and hasattr(socket, "recv_fds"), "requires Unix fd passing")
class PrewarmTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, mode="normal"):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.trace = self.directory / "trace.jsonl"
        worker = self.directory / "worker.py"
        worker.write_text(textwrap.dedent(f"""
            import json, os, socket, sys, time
            sys.path.insert(0, {str(Path(__file__).parent.resolve())!r})
            from prewarm import READY, receive_upload

            pid = os.getpid()
            warm = sys.argv[1:2] == ['--prewarm']
            def report(step):
                with open({str(self.trace)!r}, 'a') as trace:
                    print(json.dumps({{'step': step, 'pid': pid, 'warm': warm}}), file=trace)

            report('load')
            time.sleep(0.10)
            if warm and {mode!r} == 'startup_stall':
                time.sleep(500)
            if warm and {mode!r} == 'startup_failure':
                sys.exit(1)
            if warm:
                with socket.socket(fileno=int(sys.argv[2])) as control:
                    if {mode!r} == 'idle_crash':
                        control.sendall(READY)
                        sys.exit(1)
                    source = receive_upload(control)
            else:
                source = sys.stdin.buffer
            report('received')
            with source:
                assert source.read(4) == b'RIFF'
                count = len(source.read())
                if warm and {mode!r} == 'inference_failure':
                    sys.exit(1)
                if warm and {mode!r} == 'stall':
                    time.sleep(500)
            print(json.dumps({{'pid': pid, 'warm': warm, 'bytes': count}}))
        """), encoding="utf-8")
        self.enterContext(patch.object(app, "SCRIPT", worker))
        self.service = app.SpeechService(directory=self.directory, prewarm=True)
        self.enterContext(patch.object(self.service, "available", return_value=True))
        events, replies = asyncio.Queue(), asyncio.Queue()
        await events.put({"type": "lifespan.startup"})
        self.lifespan = asyncio.create_task(self.service.lifespan(events.get, replies.put))

        async def shutdown():
            if self.lifespan.done():
                await self.lifespan
                return
            await events.put({"type": "lifespan.shutdown"})
            await asyncio.wait_for(self.lifespan, timeout=6)
            self.assertEqual(await replies.get(), {"type": "lifespan.shutdown.complete"})

        self.shutdown = shutdown
        self.addAsyncCleanup(shutdown)
        self.assertEqual(await replies.get(), {"type": "lifespan.startup.complete"})

    async def ready(self):
        async with asyncio.timeout(6):
            while self.service.prewarm.preparation is None:
                await asyncio.sleep(0.01)
            return await asyncio.shield(self.service.prewarm.preparation)

    async def submit(self, ip="192.0.2.1"):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setparams((1, 2, 16000, 1600, "NONE", "not compressed"))
            wav.writeframes(bytes(3200))
        wav_bytes = buf.getvalue()

        async def receive():
            return {"type": "http.request", "body": wav_bytes, "more_body": False}

        accepted = await self.service.upload(receive, ip, {b"content-type": b"audio/wav"})
        job = self.service.jobs[accepted["id"]]
        return job, job.upload

    def entries(self):
        return [json.loads(line) for line in self.trace.read_text().splitlines()] if self.trace.exists() else []

    async def test_pristine_process_receives_one_upload_and_is_reaped_before_the_next(self):
        await self.start()
        first = await self.ready()
        first_pid = first.process.pid
        self.assertEqual([entry["step"] for entry in self.entries()], ["load"])
        job, upload = await self.submit()
        await asyncio.wait_for(job.released.wait(), timeout=6)
        self.assertEqual(job.status, "done")
        self.assertEqual(json.loads(job.result), {"pid": first_pid, "warm": True, "bytes": 3240})
        self.assertTrue(upload.closed)
        self.assertIsNotNone(first.process.returncode)
        self.assertEqual(first.control.fileno(), -1)
        second = await self.ready()
        self.assertNotEqual(second.process.pid, first_pid)
        other, _ = await self.submit(ip="192.0.2.2")
        await asyncio.wait_for(other.released.wait(), timeout=6)
        self.assertEqual(json.loads(other.result)["pid"], second.process.pid)
        self.assertEqual(sum(row["pid"] == first_pid and row["step"] == "received" for row in self.entries()), 1)

    async def test_cancellation_kills_and_reaps_the_worker_after_handoff(self):
        await self.start("stall")
        worker = await self.ready()
        job, upload = await self.submit()
        async with asyncio.timeout(6):
            while not any(entry["step"] == "received" for entry in self.entries()):
                await asyncio.sleep(0.01)
        await asyncio.wait_for(self.service.remove(job), timeout=6)
        self.assertEqual(job.status, "cancelled")
        self.assertTrue(upload.closed)
        self.assertIsNotNone(worker.process.returncode)
        self.assertEqual(worker.control.fileno(), -1)
        self.assertNotEqual((await self.ready()).process.pid, worker.process.pid)

    async def test_startup_failure_falls_back_to_cold_without_retry_loop(self):
        await self.start("startup_failure")
        self.assertIsNone(await self.ready())
        for ip in ("192.0.2.1", "192.0.2.2"):
            job, _ = await self.submit(ip)
            await asyncio.wait_for(job.released.wait(), timeout=6)
            self.assertEqual(job.status, "done")
            self.assertFalse(json.loads(job.result)["warm"])
        self.assertFalse(self.service.prewarm.enabled)
        self.assertEqual(sum(row["warm"] and row["step"] == "load" for row in self.entries()), 1)

    async def test_idle_crash_falls_back_after_reaping(self):
        await self.start("idle_crash")
        worker = await self.ready()
        await asyncio.wait_for(worker.process.wait(), timeout=6)
        job, _ = await self.submit()
        await asyncio.wait_for(job.released.wait(), timeout=6)
        self.assertEqual(job.status, "done")
        self.assertFalse(json.loads(job.result)["warm"])
        self.assertFalse(self.service.prewarm.enabled)
        self.assertEqual(worker.control.fileno(), -1)

    async def test_stalled_startup_releases_the_single_slot_for_a_cold_job(self):
        self.enterContext(patch("prewarm.PREPARE_TIMEOUT", 1))
        await self.start("startup_stall")
        self.assertIsNone(await self.ready())
        job, _ = await self.submit()
        await asyncio.wait_for(job.released.wait(), timeout=6)
        self.assertEqual(job.status, "done")
        self.assertFalse(json.loads(job.result)["warm"])
        self.assertFalse(self.service.prewarm.enabled)

    async def test_after_handoff_failure_is_not_replayed(self):
        await self.start("inference_failure")
        worker = await self.ready()
        job, upload = await self.submit()
        await asyncio.wait_for(job.released.wait(), timeout=6)
        self.assertEqual((job.status, job.error), ("error", "recognition_failed"))
        self.assertTrue(upload.closed)
        self.assertIsNotNone(worker.process.returncode)
        self.assertFalse(self.service.prewarm.enabled)
        self.assertEqual([row["warm"] for row in self.entries() if row["step"] == "received"], [True])
        other, _ = await self.submit(ip="192.0.2.2")
        await asyncio.wait_for(other.released.wait(), timeout=6)
        self.assertFalse(json.loads(other.result)["warm"])

    async def test_idle_worker_is_reaped_on_shutdown(self):
        await self.start()
        worker = await self.ready()
        await self.shutdown()
        self.assertIsNotNone(worker.process.returncode)
        self.assertEqual(worker.control.fileno(), -1)

    async def test_extra_descriptors_are_rejected(self):
        control, client = socket.socketpair()
        with control, client, tempfile.TemporaryFile() as first, tempfile.TemporaryFile() as second:
            socket.send_fds(client, [REQUEST], [first.fileno(), second.fileno()])
            with self.assertRaises(ValueError):
                receive_upload(control)
            self.assertEqual(client.recv(1), READY)
