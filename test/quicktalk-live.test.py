"""Run with Python 3.10+ and aiohttp, aiortc, av and numpy installed."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
import io
from pathlib import Path
import socket
import sys
from threading import Event, Lock
from types import SimpleNamespace
import unittest
import wave

from aiohttp import ClientSession
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
live = import_module("quicktalk-live")


class Worker:
    def __init__(self):
        self.frames = [np.full((16, 16, 3), phase * 20, dtype=np.uint8) for phase in range(4)]
        self.v2 = self
        self.rendered = []
        self.prepared = 0
        self.entered = Event()
        self.release = Event()
        self.release.set()

    def make_state(self):
        return SimpleNamespace(frame_index=0)

    def extract_representations_pcm(self, samples, sample_rate):
        self.prepared += 1
        return samples

    def build_rep_chunks(self, samples, count, fps):
        return list(range(count))

    def generate_frames_from_reps(self, reps, state):
        self.entered.set()
        assert self.release.wait(5)
        for rep in reps:
            phase = live.LiveClock.phase(SimpleNamespace(worker=self), state.frame_index)
            self.rendered.append((state.frame_index, rep))
            yield self.frames[phase] + 10


async def check_until(predicate, timeout=4):
    async def poll():
        while not predicate():
            await asyncio.sleep(0.005)

    await asyncio.wait_for(poll(), timeout=timeout)


class ContinuousStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_shared_clock_and_late_interrupt(self):
        worker = Worker()
        lock = Lock()
        with ThreadPoolExecutor(1) as executor:
            clock = live.LiveClock(worker, lock, executor)
            video = live.LiveTrack(clock, "video")
            audio = live.LiveTrack(clock, "audio")
            producer = asyncio.create_task(clock.run())
            try:
                for index in range(9):
                    picture, first_audio = await asyncio.gather(video.recv(), audio.recv())
                    second_audio = await audio.recv()
                    self.assertEqual(picture.pts / 90000, first_audio.pts / 16000)
                    self.assertEqual(second_audio.pts - first_audio.pts, 320)
                    np.testing.assert_array_equal(
                        picture.to_ndarray(format="bgr24"), worker.frames[clock.phase(index)]
                    )
                    self.assertFalse(any(bytes(first_audio.planes[0])))
                    self.assertFalse(any(bytes(second_audio.planes[0])))
                self.assertEqual((worker.prepared, worker.rendered), (0, []))
                worker.release.clear()
                clock.submit(b"\x10\x10" * live.SAMPLES * 6)
                await check_until(worker.entered.is_set)
                clock.interrupt()
                interrupted_at = clock.frame
                worker.release.set()
                self.assertEqual(clock.epoch, 1)
                await check_until(lambda: clock.pending is None)
                self.assertEqual(clock.spoken, 0)
                self.assertEqual(len(clock.ready), 0)
                picture, first_audio = await asyncio.gather(video.recv(), audio.recv())
                index = picture.pts // 3600
                self.assertGreaterEqual(index, interrupted_at)
                np.testing.assert_array_equal(picture.to_ndarray(format="bgr24"), worker.frames[clock.phase(index)])
                self.assertFalse(any(bytes(first_audio.planes[0])))

                with lock:
                    clock.submit(b"\x10\x10" * live.SAMPLES * 6)
                    await asyncio.sleep(0.08)
                    self.assertEqual(clock.describe()["state"], "preparing")
                    self.assertEqual(clock.spoken, 0)
                await check_until(lambda: clock.spoken == 6)
                self.assertEqual(clock.describe()["state"], "idle")
                rendered = worker.rendered[-6:]
                self.assertEqual([rep for _, rep in rendered], list(range(6)))
                self.assertEqual([index for index, _ in rendered], list(range(rendered[0][0], rendered[0][0] + 6)))
                self.assertEqual(clock.epoch, 1)
            finally:
                producer.cancel()
                await asyncio.gather(producer, return_exceptions=True)
                worker.release.set()

    async def test_authenticated_peer_continues_after_interrupt(self):
        worker = Worker()
        with socket.socket() as port_socket:
            port_socket.bind(("127.0.0.1", 0))
            port = port_socket.getsockname()[1]
        origin = f"http://127.0.0.1:{port}"
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        tracks = {}

        @peer.on("track")
        def track_received(track):
            tracks[track.kind] = track

        with live.serve(port, "test-token", worker, Lock(), {"ready": True}):
            try:
                async with ClientSession() as http:
                    self.assertEqual((await http.get(origin + "/healthlive")).status, 401)
                async with ClientSession(headers={"Authorization": "Bearer test-token"}) as http:
                    peer.addTransceiver("video", direction="recvonly")
                    peer.addTransceiver("audio", direction="recvonly")
                    await peer.setLocalDescription(await peer.createOffer())
                    offer = {"type": "offer", "sdp": peer.localDescription.sdp}
                    response = await http.post(origin + "/v1/live/offer", json=offer)
                    self.assertEqual(response.status, 200)
                    answer = await response.json()
                    base = origin + "/v1/live/" + answer["sessionId"]
                    self.assertEqual((await http.post(origin + "/v1/live/offer", json=offer)).status, 409)
                    await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type=answer["type"]))
                    await check_until(lambda: set(tracks) == {"video", "audio"})
                    video, audio = await asyncio.wait_for(
                        asyncio.gather(tracks["video"].recv(), tracks["audio"].recv()), timeout=5
                    )
                    self.assertEqual(worker.prepared, 0)
                    wav = io.BytesIO()
                    with wave.open(wav, "wb") as output:
                        output.setparams((1, 2, 16000, 0, "NONE", ""))
                        output.writeframes(b"\x10\x10" * live.SAMPLES * 50)
                    headers = {"Content-Type": "audio/wav", "X-QuickTalk-Epoch": "0"}
                    response = await http.post(base + "/audio", data=wav.getvalue(), headers=headers)
                    self.assertEqual(response.status, 202)
                    state = {}
                    for _ in range(100):
                        state = await (await http.get(base + "/state")).json()
                        if state["speechFrames"] >= 3:
                            break
                        await asyncio.sleep(0.02)
                    self.assertGreaterEqual(state["speechFrames"], 3)
                    response = await http.post(base + "/interrupt", json={"epoch": 0})
                    interrupted = await response.json()
                    self.assertEqual((interrupted["state"], interrupted["epoch"]), ("idle", 1))
                    response = await http.post(base + "/audio", data=wav.getvalue(), headers=headers)
                    self.assertEqual(response.status, 409)
                    next_video, next_audio = await asyncio.wait_for(
                        asyncio.gather(tracks["video"].recv(), tracks["audio"].recv()), timeout=5
                    )
                    self.assertGreater(next_video.pts, video.pts)
                    self.assertGreater(next_audio.pts, audio.pts)
                    self.assertEqual(peer.connectionState, "connected")
                    self.assertEqual((await http.delete(base)).status, 200)
            finally:
                await peer.close()


if __name__ == "__main__":
    unittest.main()
