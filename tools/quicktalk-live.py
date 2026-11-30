"""Optional continuous WebRTC output using the existing QuickTalk worker."""

import asyncio
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from copy import copy
from dataclasses import dataclass, field
from fractions import Fraction
import hmac
import io
import threading
import uuid
import wave

from aiohttp import web
from aiortc import MediaStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
import av
import numpy as np

FPS = 25
SAMPLE_RATE = 16_000
SAMPLES = SAMPLE_RATE // FPS
PCM_BYTES = SAMPLES * 2
MAX_SAMPLES = 120 * SAMPLE_RATE
MAX_UPLOAD = MAX_SAMPLES * 2 + 4096
LOOKAHEAD = 3
SILENCE = bytes(PCM_BYTES)


def load_live_template(worker, template):
    live = copy(worker)
    live.v2 = copy(worker.v2)
    live.v2.image_processor = copy(worker.v2.image_processor)
    live.v2.image_processor.restorer = copy(worker.v2.image_processor.restorer)
    live.v2.image_processor.restorer.p_bias = None
    live.template_video = template
    live.face_cache_file = None
    live.frames, live.fps = live._load_template_frames(template, None)
    if not live.frames or abs(live.fps - FPS) > 0.001:
        raise ValueError("live template must provide 25 fps frames")
    live.face_det_results = live._load_or_build_template_cache(None)
    live.restore_contexts = live._build_fast_restore_contexts()
    if len(live.restore_contexts) != len(live.frames):
        raise ValueError("live template context count mismatch")
    return live


def read_wav(body):
    with wave.open(io.BytesIO(body), "rb") as audio:
        count = audio.getnframes()
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getcomptype()) != (
            1, 2, SAMPLE_RATE, "NONE"
        ) or not 0 < count <= MAX_SAMPLES:
            raise ValueError("invalid WAV format")
        pcm = audio.readframes(count)
    if len(pcm) != count * 2:
        raise ValueError("incomplete WAV data")
    return pcm + bytes(-len(pcm) % PCM_BYTES)


@dataclass
class Reply:
    pcm: bytes
    hidden: object
    cancelled: threading.Event = field(default_factory=threading.Event)
    reps: list | None = None
    index: int = 0


class LiveClock:
    def __init__(self, worker, lock, executor):
        self.worker = worker
        self.lock = lock
        self.executor = executor
        self.frame = 0
        self.epoch = 0
        self.stalls = 0
        self.spoken = 0
        self.error = None
        self.reply = None
        self.pending = None
        self.ready = deque()
        self.video = asyncio.Queue(maxsize=2)
        self.audio = asyncio.Queue(maxsize=2)
        self.active = False
        self.task = None
        self.closing = False

    def describe(self):
        phase = self.phase(max(0, self.frame - 1))
        state = "idle"
        if self.reply is not None:
            state = "speaking" if self.active else "preparing"
        return {"epoch": self.epoch, "state": state, "frame": self.frame, "phase": phase,
                "stalls": self.stalls, "speechFrames": self.spoken, "error": self.error}

    def phase(self, frame):
        cycle, offset = divmod(frame, len(self.worker.frames))
        return len(self.worker.frames) - 1 - offset if cycle % 2 else offset

    def submit(self, pcm):
        self.error = None
        self.reply = Reply(pcm, self.worker.make_state())

    def interrupt(self):
        self.epoch += 1
        self.active = False
        self.error = None
        if self.reply is not None:
            self.reply.cancelled.set()
        self.reply = None
        self.ready.clear()
        for queue in (self.video, self.audio):
            while not queue.empty():
                queue.get_nowait()

    def prepare(self, reply):
        with self.lock:
            if reply.cancelled.is_set():
                return None
            samples = np.frombuffer(reply.pcm, dtype="<i2")
            features = self.worker.v2.extract_representations_pcm(samples, SAMPLE_RATE)
            return self.worker.v2.build_rep_chunks(features, len(samples) // SAMPLES, FPS)

    def render(self, reply, target, index):
        if not self.lock.acquire(blocking=False):
            return None
        try:
            if reply.cancelled.is_set():
                return None
            reply.hidden.frame_index = target
            return next(self.worker.generate_frames_from_reps([reply.reps[index]], state=reply.hidden))
        finally:
            self.lock.release()

    async def fill(self):
        """Prepare ordered speech frames ahead of the shared AV clock."""
        while True:
            reply = self.reply
            if reply is None or (reply.reps is not None and reply.index + len(self.ready) >= len(reply.reps)):
                await asyncio.sleep(0.005)
                continue
            if len(self.ready) >= LOOKAHEAD:
                await asyncio.sleep(0.005)
                continue
            try:
                if reply.reps is None:
                    reps = await asyncio.get_running_loop().run_in_executor(self.executor, self.prepare, reply)
                    if self.reply is reply:
                        if reps is None or len(reps) != len(reply.pcm) // PCM_BYTES:
                            raise ValueError("invalid QuickTalk feature count")
                        reply.reps = reps
                    continue
                target = self.ready[-1][0] + 1 if self.ready else self.frame + LOOKAHEAD - 1
                index = reply.index + len(self.ready)
                self.pending = (reply, target)
                frame = await asyncio.get_running_loop().run_in_executor(self.executor, self.render, reply, target, index)
                if self.reply is not reply:
                    continue
                if frame is None or target < self.frame:
                    reply.hidden = self.worker.make_state()
                    if frame is None:
                        self.stalls += 1
                    await asyncio.sleep(1 / FPS)
                    continue
                self.ready.append((target, index, frame))
            except Exception as error:
                if self.reply is reply:
                    self.interrupt()
                    self.error = "QuickTalk live render failed"
                    print(f"QuickTalk live render failed ({type(error).__name__})", flush=True)
            finally:
                self.pending = None

    def tick(self):
        frame, epoch = self.frame, self.epoch
        video = self.worker.frames[self.phase(frame)]
        pcm = SILENCE
        reply = self.reply
        if reply is not None and self.ready and self.ready[0][0] == frame:
            _, index, video = self.ready.popleft()
            pcm = reply.pcm[index * PCM_BYTES : (index + 1) * PCM_BYTES]
            reply.index += 1
            self.spoken += 1
            self.active = True
            if reply.index == len(reply.reps):
                self.reply = None
                self.active = False
        elif self.pending is not None and self.pending == (reply, frame):
            self.stalls += 1
        self.frame += 1
        for queue, data in ((self.video, video), (self.audio, pcm)):
            if queue.full():
                queue.get_nowait()
            queue.put_nowait((frame, epoch, data))

    async def run(self):
        loop = asyncio.get_running_loop()
        deadline = loop.time()
        producer = asyncio.create_task(self.fill())
        try:
            while True:
                self.tick()
                deadline += 1 / FPS
                if deadline <= loop.time():
                    deadline = loop.time() + 1 / FPS
                await asyncio.sleep(deadline - loop.time())
        finally:
            producer.cancel()
            await asyncio.gather(producer, return_exceptions=True)


class LiveTrack(MediaStreamTrack):
    def __init__(self, clock, kind):
        super().__init__()
        self.clock = clock
        self.kind = kind
        self.second_half = None

    async def recv(self):
        if self.kind == "video":
            index, _, data = await self.clock.video.get()
            frame = av.VideoFrame.from_ndarray(data, format="bgr24")
            frame.pts = index * (90_000 // FPS)
            frame.time_base = Fraction(1, 90_000)
        else:
            if self.second_half is None:
                index, epoch, data = await self.clock.audio.get()
                self.second_half = (index, epoch, data[PCM_BYTES // 2 :])
                data = data[:PCM_BYTES // 2]
                offset = 0
            else:
                index, epoch, data = self.second_half
                self.second_half = None
                await asyncio.sleep(0.02)
                offset = SAMPLES // 2
                if epoch != self.clock.epoch:
                    data = bytes(PCM_BYTES // 2)
            frame = av.AudioFrame(format="s16", layout="mono", samples=SAMPLES // 2)
            frame.planes[0].update(data)
            frame.sample_rate = SAMPLE_RATE
            frame.pts = index * SAMPLES + offset
            frame.time_base = Fraction(1, SAMPLE_RATE)
        return frame


@contextmanager
def serve(port, token, worker, lock, health):
    """Start an authenticated loopback signaling listener beside the formal HTTP server."""
    started = Future()
    expected_bearer = b"Bearer " + token.encode()
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="QuickTalk-live-model")

    async def run():
        stopped = asyncio.Event()
        session = None

        @web.middleware
        async def authorized(request, handler):
            if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), expected_bearer):
                return web.json_response({"error": "unauthorized"}, status=401)
            return await handler(request)

        async def status(request):
            return web.json_response({**health, "sessionActive": session is not None})

        async def close(key):
            nonlocal session
            if session is None or session[0] != key:
                return
            _, peer, clock = session
            if clock.closing:
                return
            clock.closing = True
            clock.interrupt()
            if clock.task is not None:
                clock.task.cancel()
                await asyncio.gather(clock.task, return_exceptions=True)
            await peer.close()
            session = None

        async def reap(key, peer):
            await asyncio.sleep(15)
            if peer.connectionState != "connected":
                await close(key)

        async def offer(request):
            nonlocal session
            try:
                payload = await asyncio.wait_for(request.json(), timeout=10)
                sdp = payload["sdp"]
                if payload["type"] != "offer" or not isinstance(sdp, str) or not 0 < len(sdp) <= 65536:
                    raise ValueError()
            except (KeyError, TypeError, ValueError, TimeoutError):
                return web.json_response({"error": "expected a WebRTC offer"}, status=400)
            if session is not None:
                return web.json_response({"error": "live session already active"}, status=409)
            key = str(uuid.uuid4())
            peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
            clock = LiveClock(worker, lock, executor)
            session = (key, peer, clock)

            @peer.on("connectionstatechange")
            async def connection_state():
                if peer.connectionState == "connected" and clock.task is None and not clock.closing:
                    clock.task = asyncio.create_task(clock.run())
                elif peer.connectionState in {"failed", "disconnected", "closed"}:
                    asyncio.create_task(reap(key, peer))

            try:
                await peer.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="offer"))
                if sorted(transceiver.kind for transceiver in peer.getTransceivers()) != ["audio", "video"]:
                    raise ValueError()
                peer.addTrack(LiveTrack(clock, "video"))
                peer.addTrack(LiveTrack(clock, "audio"))
                await asyncio.wait_for(peer.setLocalDescription(await peer.createAnswer()), timeout=10)
                asyncio.create_task(reap(key, peer))
            except asyncio.CancelledError:
                await close(key)
                raise
            except Exception:
                await close(key)
                return web.json_response({"error": "could not negotiate live audio and video"}, status=400)
            return web.json_response({"sessionId": key, "type": "answer", "sdp": peer.localDescription.sdp, "epoch": 0})

        async def control(request):
            def current():
                return session is not None and request.match_info["key"] == session[0] and not session[2].closing

            if not current():
                return web.json_response({"error": "not found"}, status=404)
            key, peer, clock = session
            action = request.match_info.get("action")
            if request.method == "GET":
                return web.json_response({**clock.describe(), "connection": peer.connectionState})
            if request.method == "DELETE":
                await close(key)
                return web.json_response({"state": "closed"})
            try:
                if action == "audio":
                    if request.content_type != "audio/wav":
                        return web.json_response({"error": "expected audio/wav"}, status=415)
                    epoch = int(request.headers["X-QuickTalk-Epoch"])
                    pcm = read_wav(await asyncio.wait_for(request.read(), timeout=20))
                else:
                    epoch = (await asyncio.wait_for(request.json(), timeout=10))["epoch"]
                    if type(epoch) is not int:
                        raise ValueError()
            except (KeyError, TypeError, ValueError, EOFError, wave.Error, TimeoutError):
                return web.json_response({"error": "expected epoch and valid live request"}, status=400)
            if not current() or epoch != clock.epoch or (action == "audio" and clock.reply is not None):
                return web.json_response({"error": "live epoch or reply conflict", **clock.describe()}, status=409)
            if action == "interrupt":
                clock.interrupt()
                return web.json_response(clock.describe())
            clock.submit(pcm)
            return web.json_response(clock.describe(), status=202)

        app = web.Application(middlewares=[authorized], client_max_size=MAX_UPLOAD)
        app.router.add_get("/healthlive", status, allow_head=False)
        app.router.add_post("/v1/live/offer", offer)
        app.router.add_get("/v1/live/{key}/state", control, allow_head=False)
        app.router.add_post(r"/v1/live/{key}/{action:audio|interrupt}", control)
        app.router.add_delete("/v1/live/{key}", control)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
        await runner.setup()
        try:
            await web.TCPSite(runner, "127.0.0.1", port).start()
            started.set_result((asyncio.get_running_loop(), stopped))
            await stopped.wait()
        finally:
            if session is not None:
                await close(session[0])
            await runner.cleanup()

    def run_thread():
        try:
            asyncio.run(run())
        except Exception as error:
            if not started.done():
                started.set_exception(error)
            else:
                print(f"QuickTalk live server stopped ({type(error).__name__})", flush=True)

    thread = threading.Thread(target=run_thread, name="QuickTalk-live-RTC")
    thread.start()
    try:
        loop, stopped = started.result()
        yield
    finally:
        if started.done() and started.exception() is None and thread.is_alive():
            loop.call_soon_threadsafe(stopped.set)
        thread.join()
        executor.shutdown(wait=True)
