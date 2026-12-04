"""One preloaded inference process that accepts at most one anonymous input."""
import asyncio
from dataclasses import dataclass
import os
import socket
import sys

READY = b"R"
REQUEST = b"I"
PREPARE_TIMEOUT = 15


def receive_upload(control):
    """The worker announces readiness after model load and receives exactly one input."""
    control.sendall(READY)
    message, descriptors, flags, _ = socket.recv_fds(control, 1, 1)
    try:
        if not message and not descriptors:
            return None
        if message != REQUEST or len(descriptors) != 1 or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
            raise ValueError("Invalid inference handoff")
        fd = descriptors[0]
        os.set_inheritable(fd, False)
        source = os.fdopen(fd, "rb")
        descriptors.clear()
        return source
    finally:
        for fd in descriptors:
            os.close(fd)


def kill_process(process):
    if process.returncode is None:
        try:
            process.kill()
        except ProcessLookupError:
            pass


async def reap_process(process):
    # The pipe must be drained before waiting. A child may have filled it immediately before being killed.
    while await process.stdout.read(65536):
        pass
    await process.wait()


@dataclass
class IdleWorker:
    process: asyncio.subprocess.Process
    control: socket.socket

    async def close(self):
        self.control.close()
        kill_process(self.process)
        await reap_process(self.process)


class SingleUsePrewarm:
    def __init__(self, enabled, logger):
        self.enabled = enabled and hasattr(socket, "send_fds") and hasattr(socket, "recv_fds")
        self.log = logger
        self.preparation = None

    def start(self, script):
        # Called only by the single consumer, while it has no queued or running job.
        if self.enabled and self.preparation is None:
            self.preparation = asyncio.create_task(self.prepare(script))

    def disable(self):
        self.enabled = False
        self.log.warning("Speech prewarm unavailable; using cold inference")

    async def prepare(self, script):
        worker = None
        try:
            control, child = socket.socketpair()
            try:
                with child:
                    descriptor = child.fileno()
                    process = await asyncio.create_subprocess_exec(
                        sys.executable, "-B", str(script), "--prewarm", str(descriptor),
                        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.DEVNULL, pass_fds=(descriptor,),
                    )
                worker = IdleWorker(process, control)
                control.setblocking(False)
                async with asyncio.timeout(PREPARE_TIMEOUT):
                    if await asyncio.get_running_loop().sock_recv(control, 1) != READY:
                        raise RuntimeError("Inference process did not become ready")
                return worker
            except BaseException:
                if worker is None:
                    control.close()
                else:
                    await worker.close()
                raise
        except Exception:
            self.disable()
            return None

    async def take(self, upload, cancelled, deadline):
        preparation = self.preparation
        if preparation is None or cancelled.done():
            return None
        seconds = max(0, deadline - asyncio.get_running_loop().time())
        await asyncio.wait((preparation, cancelled), timeout=seconds, return_when=asyncio.FIRST_COMPLETED)
        if cancelled.done():
            # The worker is still pristine. A cancelled request never gives it an input.
            return None
        if not preparation.done():
            raise TimeoutError
        self.preparation = None
        worker = preparation.result()
        if worker is None:
            return None
        try:
            if worker.process.returncode is not None:
                raise BrokenPipeError
            if socket.send_fds(worker.control, [REQUEST], [upload.fileno()]) != len(REQUEST):
                raise OSError("Incomplete inference handoff")
        except (OSError, ValueError):
            self.disable()
            await worker.close()
            return None
        worker.control.close()
        # The consumer now owns the process. It cannot return to this slot after receiving user input.
        return worker.process

    async def close(self):
        preparation, self.preparation = self.preparation, None
        if preparation is None:
            return
        if not preparation.done():
            preparation.cancel()
        [result] = await asyncio.gather(preparation, return_exceptions=True)
        if isinstance(result, IdleWorker):
            await result.close()
