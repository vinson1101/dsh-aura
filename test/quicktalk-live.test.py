"""Run with Python 3.10+ and aiohttp, aiortc, av, OpenCV and numpy installed."""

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
    def __init__(self, values=(0, 20, 40, 60), fps=25):
        self.frames = [np.full((16, 16, 3), value, dtype=np.uint8) for value in values]
        self.fps = fps
        self.face_det_results = [(None, [0, 0, 16, 16], np.eye(2, 3, dtype=np.float32))] * len(values)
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
            phase = live.ping_pong(state.frame_index, len(self.frames))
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
            poses = live.TemplatePoses(worker)
            clock = live.LiveClock(worker, lock, executor, poses, poses)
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

    async def test_separate_templates_preserve_cue_cadence_and_resume_idle(self):
        cue = Worker((0, 20, 40, 60, 80, 100, 120, 140), 24)
        front = Worker((40, 40, 40, 40))
        idle, speech = live.TemplatePoses(front), live.TemplatePoses(cue)
        with ThreadPoolExecutor(1) as executor:
            clock = live.LiveClock(cue, Lock(), executor, idle, speech)
            producer = asyncio.create_task(clock.fill())

            async def advance():
                if clock.reply is not None:
                    await check_until(lambda: bool(clock.ready) or clock.reply is None)
                clock.tick()
                return clock.video.get_nowait(), clock.audio.get_nowait()

            try:
                initial_video, initial_audio = await advance()
                np.testing.assert_array_equal(initial_video[2], front.frames[0])
                self.assertEqual(initial_audio[2], live.SILENCE)
                clock.submit(b"\x10\x10" * live.SAMPLES * 40)
                for _ in range(14):
                    (_, _, picture), (_, _, pcm) = await advance()
                self.assertEqual(front.rendered, [])
                self.assertEqual(front.prepared, 0)
                self.assertEqual(clock.entry_match["speechPhase"], 2)
                positions = [position for position, _ in cue.rendered[:7]]
                self.assertEqual(positions, [positions[0] + index * 24 // 25 for index in range(7)])
                phase = speech.phase(cue.rendered[clock.spoken - 1][0])
                np.testing.assert_array_equal(picture, cue.frames[phase] + 10)
                self.assertTrue(any(pcm))

                clock.interrupt()
                for _ in range(live.BLEND_FRAMES):
                    (_, epoch, picture), (_, audio_epoch, pcm) = await advance()
                    self.assertEqual((epoch, audio_epoch, pcm), (1, 1, live.SILENCE))
                np.testing.assert_array_equal(picture, front.frames[0])
                self.assertIsNotNone(clock.exit_match)
                self.assertEqual(len(clock.ready), 0)

                spoken = clock.spoken
                clock.submit(b"\x20\x20" * live.SAMPLES * 8)
                for _ in range(30):
                    if clock.reply is None:
                        break
                    await advance()
                self.assertEqual(clock.spoken, spoken + 8)
                for _ in range(live.BLEND_FRAMES):
                    (_, _, picture), (_, _, pcm) = await advance()
                    self.assertEqual(pcm, live.SILENCE)
                np.testing.assert_array_equal(picture, front.frames[0])
            finally:
                producer.cancel()
                await asyncio.gather(producer, return_exceptions=True)

    async def test_stall_holds_speech_pose_and_silences_gap(self):
        worker = Worker()
        poses = live.TemplatePoses(worker)
        clock = live.LiveClock(worker, Lock(), None, poses, poses)
        clock.submit(b"\x10\x10" * live.SAMPLES * 2)
        clock.reply.reps = [0, 1]
        clock.ready.append((0, 0, 2, worker.frames[2]))
        clock.tick()
        (_, _, last), (_, _, spoken) = clock.video.get_nowait(), clock.audio.get_nowait()
        self.assertTrue(any(spoken))
        clock.tick()
        (_, _, stalled), (_, _, pcm) = clock.video.get_nowait(), clock.audio.get_nowait()
        np.testing.assert_array_equal(stalled, last)
        self.assertEqual(pcm, live.SILENCE)
        self.assertEqual(clock.reply.index, 1)
        self.assertIsNone(clock.exit_match)
        clock.ready.append((2, 1, 3, worker.frames[3]))
        clock.tick()
        self.assertTrue(any(clock.audio.get_nowait()[2]))
        self.assertEqual(clock.spoken, 2)

    async def test_twenty_two_second_reply_can_return_to_entry_pose(self):
        cue = live.TemplatePoses(Worker(tuple(range(243)), 24))
        frames = 22 * live.FPS
        start = 1
        travel = cue.return_travel(start, frames)
        self.assertEqual(cue.phase(start + travel), start)
        self.assertLess(abs(travel / ((frames - 1) * 24 / 25) - 1), live.MAX_RETIME)
        self.assertIsNone(cue.return_travel(start, 80))
        self.assertIsNone(cue.return_travel(start, 1))

    async def test_pose_matching_excludes_mouth(self):
        worker = Worker((10, 10))
        target = Worker((10,))
        worker.frames[0][8:11, 5:11] = 250
        worker.frames[1][0:3, 5:11] = 250
        poses, source = live.TemplatePoses(worker), live.TemplatePoses(target)
        selected, error = poses.closest(source, 0, 1)
        self.assertEqual((poses.phase(selected), error), (0, 0))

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

        with live.serve(port, "test-token", worker, Worker(), Lock(), {"ready": True}):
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
