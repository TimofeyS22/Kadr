"""One loopback ASGI process, one inference child, and an in-memory job registry."""
import asyncio
from collections import deque
from dataclasses import dataclass, field
import hashlib
import hmac
import ipaddress
import json
import logging
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import time
from typing import BinaryIO

from prewarm import SingleUsePrewarm, kill_process, reap_process
from wav import MAX_BYTES, MAX_SECONDS, validate_wav

PREFIX = "/api/speech"
JOBS = PREFIX + "/jobs"
RETENTION = 900
INITIAL_LEASE = 120
POLL_LEASE = 90
POLL_WAIT = 4
QUEUE_TIMEOUT = 120
UPLOAD_TIMEOUT = 120
INFERENCE_TIMEOUT = 540
MAX_OUTSTANDING = 4
MAX_JOBS = 256
RATE_PERIOD = 3600
RATE_LIMIT = 10
MAX_RATE_IPS = 4096
MAX_RESULT_BYTES = 4 * 1024 * 1024
RESULT_BUDGET = 32 * 1024 * 1024
JOB_ID = re.compile(r"[A-Za-z0-9_-]{22}")
AUTH = re.compile(rb"Bearer ([A-Za-z0-9_-]{43})", re.IGNORECASE)
MODEL_ENV = ("SPEECH_MODEL", "SPEECH_VOCAB", "SPEECH_VAD")
SCRIPT = Path(__file__).with_name("infer.py")
log = logging.getLogger("uvicorn.error")


class RequestError(Exception):
    def __init__(self, status, code):
        self.status = status
        self.code = code


class Disconnected(Exception):
    pass


@dataclass
class Job:
    id: str
    token_hash: bytes
    ip: str
    upload: BinaryIO | None = None
    status: str = "uploading"
    cancel: asyncio.Event = field(default_factory=asyncio.Event)
    released: asyncio.Event = field(default_factory=asyncio.Event)
    expires: float = 0
    lease: float = 0
    queue_deadline: float = 0
    result: bytes | None = None
    error: str | None = None
    removing: bool = False
    waiter: asyncio.Future[None] | None = None

    def notify_waiter(self):
        if self.waiter is not None and not self.waiter.done():
            self.waiter.set_result(None)


async def json_response(send, status, body=None):
    raw = body if isinstance(body, bytes) else (
        json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else b""
    )
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [
            (b"content-type", b"application/json; charset=utf-8"),
            (b"cache-control", b"no-store"),
            (b"x-content-type-options", b"nosniff"),
        ],
    })
    await send({"type": "http.response.body", "body": raw})


async def wait_for_disconnect(receive):
    while (await receive())["type"] != "http.disconnect":
        pass


async def read_result(stream):
    data = bytearray()
    while chunk := await stream.read(65536):
        data += chunk
        if len(data) > MAX_RESULT_BYTES:
            raise ValueError("Inference result exceeded the size limit")
    # Validate stdout once, and retain the compact UTF-8 bytes within the shared budget.
    result = json.loads(data)
    if not isinstance(result, dict):
        raise ValueError("Invalid inference result")
    return bytes(data).strip()


async def completed_result(process):
    result = await read_result(process.stdout)
    if await process.wait() != 0:
        raise RuntimeError("Inference child failed")
    return result


class SpeechService:
    def __init__(self, directory=None, origin=None, prewarm=None):
        self.directory = directory or os.environ.get("RUNTIME_DIRECTORY")
        self.origin = (origin or os.environ.get("SPEECH_ORIGIN", "https://chetko-montazh.ru")).encode()
        self.jobs = {}
        self.pending = deque()
        self.rates = {}
        self.wake = asyncio.Event()
        self.running = None
        self.closing = False
        enabled = os.environ.get("SPEECH_PREWARM") == "1" if prewarm is None else prewarm
        self.prewarm = SingleUsePrewarm(enabled, log)

    def available(self):
        return bool(self.directory and all(
            os.path.isfile(os.environ.get(key, "")) and os.access(os.environ[key], os.R_OK)
            for key in MODEL_ENV
        ))

    def expire(self, now):
        for job in list(self.jobs.values()):
            if job.expires and job.expires <= now:
                del self.jobs[job.id]
                job.notify_waiter()
            elif job.status == "queued" and job.queue_deadline <= now:
                self.pending.remove(job)
                job.status = "error"
                job.error = "queue_timed_out"
                self.finish(job)
            elif job.lease and job.lease <= now:
                if job.status == "queued":
                    self.pending.remove(job)
                    job.status = "cancelled"
                    self.finish(job)
                elif job.status == "running":
                    job.cancel.set()
                    job.notify_waiter()
        for ip, attempts in list(self.rates.items()):
            while attempts and attempts[0] <= now - RATE_PERIOD:
                attempts.popleft()
            if not attempts:
                del self.rates[ip]

    def admit(self, ip):
        now = time.monotonic()
        self.expire(now)
        attempts = self.rates.get(ip)
        if attempts is not None and len(attempts) >= RATE_LIMIT:
            raise RequestError(429, "rate_limit")
        if attempts is None:
            if len(self.rates) >= MAX_RATE_IPS:
                raise RequestError(429, "rate_limit")
            attempts = self.rates[ip] = deque()
        # Invalid uploads consume the same per-IP allowance as valid uploads.
        attempts.append(now)
        active = [job for job in self.jobs.values() if not job.released.is_set()]
        if any(job.ip == ip for job in active):
            raise RequestError(429, "already_processing")
        retained = sum(len(job.result or b"") for job in self.jobs.values())
        reserved = (len(active) + 1) * MAX_RESULT_BYTES
        if len(active) >= MAX_OUTSTANDING or len(self.jobs) >= MAX_JOBS or retained + reserved > RESULT_BUDGET:
            raise RequestError(503, "queue_full")
        ident = secrets.token_urlsafe(16)
        token = secrets.token_urlsafe(32)
        job = Job(ident, hashlib.sha256(token.encode()).digest(), ip)
        self.jobs[ident] = job
        return job, token

    def authorize(self, ident, authorization):
        match = AUTH.fullmatch(authorization)
        job = self.jobs.get(ident)
        if job is None or job.removing or match is None or not hmac.compare_digest(
            job.token_hash, hashlib.sha256(match[1]).digest()
        ):
            raise RequestError(404, "job_not_found")
        return job

    def finish(self, job):
        if job.upload is not None:
            job.upload.close()
            job.upload = None
        job.expires = time.monotonic() + RETENTION
        job.lease = 0
        job.released.set()
        job.notify_waiter()

    async def upload(self, receive, ip, headers):
        if not self.available():
            raise RequestError(503, "unavailable")
        if headers.get(b"content-type", b"").split(b";", 1)[0].strip().lower() != b"audio/wav":
            raise RequestError(415, "expected_wav")
        if headers.get(b"content-encoding", b"identity").lower() != b"identity":
            raise RequestError(415, "expected_wav")
        length = headers.get(b"content-length")
        if length is not None:
            if not length.isdigit() or len(length) > 10:
                raise RequestError(400, "invalid_length")
            if int(length) > MAX_BYTES:
                raise RequestError(413, "audio_too_large")
        job, token = self.admit(ip)
        try:
            # Anonymous storage is deleted by the OS even when this process is killed.
            job.upload = tempfile.TemporaryFile(dir=self.directory, buffering=0)
            size = 0
            async with asyncio.timeout(UPLOAD_TIMEOUT):
                while True:
                    message = await receive()
                    if message["type"] == "http.disconnect":
                        raise Disconnected
                    body = message.get("body", b"")
                    size += len(body)
                    if size > MAX_BYTES:
                        raise RequestError(413, "audio_too_large")
                    if job.upload.write(body) != len(body):
                        raise OSError("Incomplete upload write")
                    if not message.get("more_body", False):
                        break
            if length is not None and size != int(length):
                raise RequestError(400, "invalid_length")
            validate_wav(job.upload)
            job.upload.seek(0)
        except BaseException as error:
            self.finish(job)
            del self.jobs[job.id]
            if isinstance(error, TimeoutError):
                raise RequestError(408, "upload_timed_out") from None
            if isinstance(error, ValueError):
                raise RequestError(400, "invalid_wav") from None
            raise
        job.status = "queued"
        now = time.monotonic()
        job.lease = now + INITIAL_LEASE
        job.queue_deadline = now + QUEUE_TIMEOUT
        self.pending.append(job)
        self.wake.set()
        return {"id": job.id, "token": token}

    async def remove(self, job):
        job.removing = True
        job.notify_waiter()
        if job.status == "queued":
            self.pending.remove(job)
            self.finish(job)
        elif job.status == "running":
            job.cancel.set()
            await job.released.wait()
        job.result = None
        self.jobs.pop(job.id, None)

    async def infer(self, job):
        process = reader = None
        warmed = False
        deadline = asyncio.get_running_loop().time() + INFERENCE_TIMEOUT
        cancelled = asyncio.create_task(job.cancel.wait())
        try:
            process = await self.prewarm.take(job.upload, cancelled, deadline)
            warmed = process is not None
            if job.cancel.is_set():
                job.status = "cancelled"
                return
            if process is None:
                process = await asyncio.create_subprocess_exec(
                    sys.executable, "-B", str(SCRIPT), stdin=job.upload, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL,
                )
            reader = asyncio.create_task(completed_result(process))
            async with asyncio.timeout_at(deadline):
                await asyncio.wait((reader, cancelled), return_when=asyncio.FIRST_COMPLETED)
                if job.cancel.is_set():
                    job.status = "cancelled"
                    return
                job.result = await reader
                job.status = "done"
        except Exception:
            if warmed:
                # The child may have read this request. A failed warmed job is never sent to another process.
                self.prewarm.disable()
            raise
        finally:
            # Kill before waiting so a stalled native kernel cannot leave the queue occupied.
            if process is not None:
                kill_process(process)
            cancelled.cancel()
            tasks = [cancelled]
            if reader is not None:
                reader.cancel()
                tasks.append(reader)
            # Drain the bounded pipe on cleanup so subprocess.wait can always reap the child.
            await asyncio.gather(*tasks, return_exceptions=True)
            if process is not None:
                await reap_process(process)

    async def reap_expired(self):
        while True:
            self.expire(time.monotonic())
            await asyncio.sleep(5)

    async def consume(self):
        while not self.closing:
            self.expire(time.monotonic())
            if not self.pending:
                if self.prewarm.enabled and self.available():
                    self.prewarm.start(SCRIPT)
                self.wake.clear()
                await self.wake.wait()
                continue
            job = self.running = self.pending.popleft()
            job.status = "running"
            try:
                await self.infer(job)
            except TimeoutError:
                job.status = "error"
                job.error = "recognition_timed_out"
                log.warning("Speech inference timed out")
            except Exception:
                job.status = "error"
                job.error = "recognition_failed"
                log.error("Speech inference failed")
            finally:
                self.finish(job)
                self.running = None

    async def lifespan(self, receive, send):
        await receive()
        consumer = asyncio.create_task(self.consume())
        reaper = asyncio.create_task(self.reap_expired())
        await send({"type": "lifespan.startup.complete"})
        await receive()
        self.closing = True
        self.wake.set()
        if self.running:
            self.running.cancel.set()
        reaper.cancel()
        await asyncio.gather(reaper, return_exceptions=True)
        try:
            await consumer
        finally:
            await self.prewarm.close()
        for job in self.pending:
            self.finish(job)
        await send({"type": "lifespan.shutdown.complete"})

    @staticmethod
    def headers(scope):
        headers = {}
        for name, value in scope["headers"]:
            if name in headers and name in {
                b"origin", b"authorization", b"x-real-ip", b"content-length",
                b"content-type", b"content-encoding",
            }:
                raise RequestError(400, "invalid_headers")
            headers[name] = value
        return headers

    @staticmethod
    def client_ip(scope, headers):
        peer = (scope.get("client") or ("", 0))[0]
        if peer != "127.0.0.1":
            raise RequestError(403, "invalid_peer")
        try:
            address = ipaddress.ip_address(headers.get(b"x-real-ip", b"").decode("ascii"))
            if isinstance(address, ipaddress.IPv6Address):
                if address.ipv4_mapped is not None:
                    return str(address.ipv4_mapped)
                return str(ipaddress.ip_network((address, 64), strict=False))
            return str(address)
        except ValueError:
            raise RequestError(403, "invalid_peer") from None

    async def wait_on_running_job(self, job, receive):
        if job.status != "running" or job.cancel.is_set() or job.waiter is not None:
            return False
        waiter = job.waiter = asyncio.get_running_loop().create_future()
        disconnected = asyncio.create_task(wait_for_disconnect(receive))
        try:
            finished, _ = await asyncio.wait((waiter, disconnected), timeout=POLL_WAIT, return_when=asyncio.FIRST_COMPLETED)
            if disconnected in finished:
                disconnected.result()
                raise Disconnected
        finally:
            job.waiter = None
            waiter.cancel()
            disconnected.cancel()
            await asyncio.gather(disconnected, return_exceptions=True)
        return True

    async def http(self, scope, receive, send):
        headers = self.headers(scope)
        ip = self.client_ip(scope, headers)
        path, method = scope["path"], scope["method"]
        origin = headers.get(b"origin")
        # Same-origin GET requests can omit Origin. Mutating browser requests include it.
        if (origin is not None or method != "GET") and origin != self.origin:
            raise RequestError(403, "invalid_origin")
        if scope.get("query_string"):
            raise RequestError(400, "unexpected_query")
        if path == PREFIX + "/capabilities" and method == "GET":
            await json_response(send, 200, {
                "available": self.available(),
                "model": "gigaam-v3",
                "language": "russian",
                "maxSeconds": MAX_SECONDS,
                "maxBytes": MAX_BYTES,
                "retentionSeconds": RETENTION,
            })
        elif path == JOBS and method == "POST":
            await json_response(send, 202, await self.upload(receive, ip, headers))
        elif path.startswith(JOBS + "/") and JOB_ID.fullmatch(path[len(JOBS) + 1:]):
            self.expire(time.monotonic())
            ident, authorization = path[len(JOBS) + 1:], headers.get(b"authorization", b"")
            job = self.authorize(ident, authorization)
            if method == "GET":
                if job.lease and not job.cancel.is_set():
                    job.lease = time.monotonic() + POLL_LEASE
                wants_wait = headers.get(b"prefer", b"").strip().lower() == b"wait=4"
                if wants_wait and await self.wait_on_running_job(job, receive):
                    self.expire(time.monotonic())
                    job = self.authorize(ident, authorization)
                status = "cancelled" if job.status == "running" and job.cancel.is_set() else job.status
                body = {"status": status}
                if status == "queued":
                    body["position"] = self.pending.index(job) + 1
                elif status == "done":
                    body = b'{"status":"done","result":' + job.result + b"}"
                elif status == "error":
                    body["error"] = job.error
                await json_response(send, 200, body)
            elif method == "DELETE":
                await self.remove(job)
                await json_response(send, 204)
            else:
                raise RequestError(405, "method_not_allowed")
        else:
            raise RequestError(404, "route_not_found")

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await self.lifespan(receive, send)
            return
        try:
            await self.http(scope, receive, send)
        except Disconnected:
            return
        except RequestError as error:
            await json_response(send, error.status, {"error": error.code})
        except Exception:
            log.error("Speech request failed")
            await json_response(send, 500, {"error": "server_error"})


app = SpeechService()
