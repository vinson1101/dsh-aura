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
import cv2
import numpy as np

FPS = 25
SAMPLE_RATE = 16_000
SAMPLES = SAMPLE_RATE // FPS
PCM_BYTES = SAMPLES * 2
MAX_SAMPLES = 120 * SAMPLE_RATE
MAX_UPLOAD = MAX_SAMPLES * 2 + 4096
LOOKAHEAD = 3
BLEND_FRAMES = 6
POSE_WIDTH = 64
MAX_RETIME = .10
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


def ping_pong(frame, count):
    cycle, offset = divmod(frame, count)
    return count - 1 - offset if cycle % 2 else offset


class TemplatePoses:
    """Screen-space pose comparison with the lower face excluded."""

    def __init__(self, worker):
        self.fps = worker.fps
        self.frames = worker.frames
        self.height, self.width = self.frames[0].shape[:2]
        size = (POSE_WIDTH, round(POSE_WIDTH * self.height / self.width))
        self.thumbnails = np.stack([
            cv2.resize(frame, size, interpolation=cv2.INTER_AREA) for frame in self.frames
        ]).astype(np.float32)
        self.valid = np.ones(self.thumbnails.shape[:3], dtype=bool)
        scale = np.array(size) / (self.width, self.height)
        # The aligned eyes are at 20% and the nose at 40% of the crop height.
        lower_face = np.array([[.12, .43], [.88, .43], [.88, .85], [.12, .85]])
        for index, (_, box, affine) in enumerate(worker.face_det_results):
            width, height = box[2:]
            inverse = cv2.invertAffineTransform(affine)
            polygon = (lower_face * (width, height)) @ inverse[:, :2].T + inverse[:, 2]
            mask = np.zeros(self.valid.shape[1:], dtype=np.uint8)
            cv2.fillConvexPoly(mask, np.rint(polygon * scale).astype(np.int32), 1)
            self.valid[index] = mask == 0

    def phase(self, frame):
        return ping_pong(frame, len(self.frames))

    def closest(self, source, phase, near):
        valid = self.valid & source.valid[phase]
        delta = self.thumbnails - source.thumbnails[phase]
        np.square(delta, out=delta)
        delta *= valid[..., None]
        errors = np.sum(delta, axis=(1, 2, 3))
        errors /= np.maximum(valid.sum(axis=(1, 2)) * 3, 1)
        # Prefer the nearby phase only where the visual scores tie.
        count = len(self.frames)
        cycle = 2 * count
        positions = np.arange(cycle)
        distance = (positions - near + count) % cycle - count
        scores = np.concatenate((errors, errors[::-1]))
        selected = np.lexsort((np.abs(distance), scores))[0]
        return near + int(distance[selected]), round(float(np.sqrt(scores[selected])), 2)

    def return_travel(self, start, reply_frames):
        """Find a whole-clip path that returns to the entry pose at a near-native rate."""
        nominal = (reply_frames - 1) * self.fps / FPS
        if nominal <= 0:
            return None
        cycle = 2 * len(self.frames)
        phase = self.phase(start)
        nominal_end = start + nominal
        deltas = [(position - nominal_end + cycle / 2) % cycle - cycle / 2
                  for position in (phase, cycle - 1 - phase)]
        travel = round(nominal + min(deltas, key=abs))
        if travel > 0 and abs(travel / nominal - 1) <= MAX_RETIME:
            return travel
        return None


class PoseBridge:
    """A short, bounded morph between two whole-frame source poses."""

    def __init__(self, source, target):
        height, width = target.shape[:2]
        size = (POSE_WIDTH * 2, round(POSE_WIDTH * 2 * height / width))
        gray = [cv2.cvtColor(cv2.resize(frame, size, interpolation=cv2.INTER_AREA),
                             cv2.COLOR_BGR2GRAY) for frame in (source, target)]
        self.flow = []
        for first, second in (gray, gray[::-1]):
            flow = cv2.calcOpticalFlowFarneback(first, second, None, .5, 3, 21, 3, 5, 1.2, 0)
            limit = np.array(size, dtype=np.float32) * .08
            flow = np.clip(flow, -limit, limit)
            self.flow.append(cv2.resize(flow, (width, height)) * np.array(
                [width / size[0], height / size[1]], dtype=np.float32
            ))
        self.grid = np.moveaxis(np.indices((height, width), dtype=np.float32)[::-1], 0, -1).copy()

    def blend(self, source, target, step):
        if step == BLEND_FRAMES:
            return target
        alpha = step / BLEND_FRAMES
        first = cv2.remap(source, self.grid - alpha * self.flow[0], None, cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_REPLICATE)
        second = cv2.remap(target, self.grid - (1 - alpha) * self.flow[1], None, cv2.INTER_LINEAR,
                           borderMode=cv2.BORDER_REPLICATE)
        return cv2.addWeighted(first, 1 - alpha, second, alpha, 0)


@dataclass
class Reply:
    pcm: bytes
    hidden: object
    cancelled: threading.Event = field(default_factory=threading.Event)
    reps: list | None = None
    index: int = 0
    start: int | None = None
    travel: int | None = None
    entry_step: int = 0
    entry_bridge: PoseBridge | None = None


class LiveClock:
    def __init__(self, worker, lock, executor, idle, speech):
        self.worker = worker
        self.idle = idle
        self.speech = speech
        self.idle_offset = 0
        self.speech_next = 0
        self.last_speech = None
        self.exit_blend = None
        self.exit_step = 0
        self.entry_match = None
        self.exit_match = None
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
                "stalls": self.stalls, "speechFrames": self.spoken, "error": self.error,
                "entryMatch": self.entry_match, "exitMatch": self.exit_match}

    def phase(self, frame):
        return self.idle.phase(frame + self.idle_offset)

    def start_idle(self):
        if self.last_speech is None:
            return
        picture, phase = self.last_speech
        position, error = self.idle.closest(self.speech, phase, self.frame + self.idle_offset)
        idle_phase = self.idle.phase(position)
        self.idle_offset = position - self.frame
        self.exit_match = {"speechPhase": phase, "idlePhase": idle_phase, "poseError": error}
        self.exit_blend = (picture, PoseBridge(self.speech.frames[phase], self.idle.frames[idle_phase]))
        self.exit_step = 0
        self.last_speech = None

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
        self.start_idle()

    def prepare(self, reply):
        with self.lock:
            if reply.cancelled.is_set():
                return None
            samples = np.frombuffer(reply.pcm, dtype="<i2")
            features = self.worker.v2.extract_representations_pcm(samples, SAMPLE_RATE)
            return self.worker.v2.build_rep_chunks(features, len(samples) // SAMPLES, FPS)

    def render(self, reply, position, index):
        if not self.lock.acquire(blocking=False):
            return None
        try:
            if reply.cancelled.is_set():
                return None
            hidden = copy(reply.hidden)
            hidden.frame_index = position
            picture = next(self.worker.generate_frames_from_reps([reply.reps[index]], state=hidden))
            return picture, hidden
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
                if index == 0 and self.last_speech is not None:
                    await asyncio.sleep(1 / FPS)
                    continue
                if index == 0 and self.exit_blend is not None:
                    target = max(target, self.frame + BLEND_FRAMES - self.exit_step)
                if reply.start is None:
                    idle_phase = self.phase(target)
                    reply.start, error = self.speech.closest(self.idle, idle_phase, self.speech_next)
                    reply.travel = self.speech.return_travel(reply.start, len(reply.reps))
                    steps = len(reply.reps) - 1
                    nominal_travel = steps * self.speech.fps / FPS
                    self.entry_match = {
                        "idlePhase": idle_phase, "speechPhase": self.speech.phase(reply.start), "poseError": error,
                        "plannedEndPhase": self.speech.phase(reply.start + (reply.travel or int(nominal_travel))),
                        "playbackRate": round(reply.travel / nominal_travel, 3) if reply.travel is not None else 1,
                    }
                if reply.travel is None:
                    position = reply.start + int(index * self.speech.fps / FPS)
                else:
                    position = reply.start + index * reply.travel // (len(reply.reps) - 1)
                self.pending = (reply, target)
                rendered = await asyncio.get_running_loop().run_in_executor(
                    self.executor, self.render, reply, position, index
                )
                if self.reply is not reply:
                    continue
                if rendered is None or target < self.frame:
                    if index == 0:
                        reply.start = None
                    if rendered is None:
                        self.stalls += 1
                    await asyncio.sleep(1 / FPS)
                    continue
                picture, reply.hidden = rendered
                self.ready.append((target, index, position, picture))
            except Exception as error:
                if self.reply is reply:
                    self.interrupt()
                    self.error = "QuickTalk live render failed"
                    print(f"QuickTalk live render failed ({type(error).__name__})", flush=True)
            finally:
                self.pending = None

    def tick(self):
        frame, epoch = self.frame, self.epoch
        reply = self.reply
        pcm = SILENCE
        if reply is not None and self.ready and self.ready[0][0] == frame:
            _, index, position, picture = self.ready.popleft()
            phase = self.speech.phase(position)
            video = picture
            if self.last_speech is None:
                reply.entry_step = 0
                reply.entry_bridge = PoseBridge(self.idle.frames[self.phase(frame)], self.speech.frames[phase])
            if reply.entry_step < BLEND_FRAMES:
                idle_phase = self.phase(frame)
                reply.entry_step += 1
                video = reply.entry_bridge.blend(self.idle.frames[idle_phase], picture, reply.entry_step)
                if reply.entry_step == BLEND_FRAMES:
                    reply.entry_bridge = None
            self.exit_blend = None
            self.last_speech = (video, phase)
            self.speech_next = position + 1
            pcm = reply.pcm[index * PCM_BYTES : (index + 1) * PCM_BYTES]
            reply.index += 1
            self.spoken += 1
            self.active = True
            if reply.index == len(reply.reps):
                self.reply = None
                self.active = False
        elif reply is not None and self.last_speech is not None and reply.index:
            # A late render pauses the mouth and audio together without changing source.
            self.active = False
            video, _ = self.last_speech
            if self.pending == (reply, frame):
                self.stalls += 1
        else:
            self.start_idle()
            self.active = False
            idle_phase = self.phase(frame)
            video = self.idle.frames[idle_phase]
            if self.exit_blend is not None:
                picture, bridge = self.exit_blend
                self.exit_step += 1
                video = bridge.blend(picture, video, self.exit_step)
                if self.exit_step == BLEND_FRAMES:
                    self.exit_blend = None
            if self.pending is not None and self.pending == (reply, frame):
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
def serve(port, token, worker, idle_worker, lock, health):
    """Start an authenticated loopback signaling listener beside the formal HTTP server."""
    idle, speech = TemplatePoses(idle_worker), TemplatePoses(worker)
    if (idle.width, idle.height) != (speech.width, speech.height):
        raise ValueError("live idle and speech templates must have matching dimensions")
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
            clock = LiveClock(worker, lock, executor, idle, speech)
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
