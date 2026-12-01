/**
 * The microphone path in jsdom, end to end: click the mic, stream frames over
 * the bridge protocol, get a transcript back, and confirm it was sent and the
 * microphone closed.
 *
 * Only the audio seams are stubbed (getUserMedia, AudioContext, WebSocket). The
 * endpointing, the control frames and the submit are the real code.
 * Run with `node test/mic.test.mjs`.
 */
import assert from 'node:assert/strict';
import { withInstanceSocket } from './instance-socket.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');
const continuous = process.env.AURA_TEST_CONTINUOUS === '1';
const visualCall = continuous && process.env.AURA_TEST_VISUAL === '1';
const rtcCall = visualCall && process.env.AURA_TEST_RTC === '1';

/* ---- DOM + audio seams -------------------------------------------------- */

const dom = new JSDOM('<!doctype html><div id="root"></div>', {
  pretendToBeVisual: true, url: 'http://127.0.0.1:52147',
});
const { window } = dom;
const originalTimeout = window.setTimeout.bind(window), originalClear = window.clearTimeout.bind(window);
const speechWaits = new Map();
let speechWaitId = 0;
window.setTimeout = (fn, ms, ...args) => {
  if (ms !== 30000) return originalTimeout(fn, ms, ...args);
  speechWaits.set(--speechWaitId, () => fn(...args));
  return speechWaitId;
};
window.clearTimeout = id => { if (!speechWaits.delete(id)) originalClear(id); };
if (!continuous || visualCall) window.localStorage.setItem('dsh-aura.prefs', JSON.stringify({ character: true, voice: 'longyan_v3', model: 'cosyvoice-v3-flash' }));
const windowErrors = [];
window.addEventListener('error', event => windowErrors.push(String(event.error || event.message)));

const context2d = {
  fillStyle: '',
  clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, arc() {}, fill() {},
  createRadialGradient: () => ({ addColorStop() {} }),
};
window.HTMLCanvasElement.prototype.getContext = () => context2d;
// jsdom intentionally has no decoder; keep media cleanup silent if mounted.
const pausedVideos = [];
window.HTMLMediaElement.prototype.pause = function () { pausedVideos.push(this); };
window.HTMLMediaElement.prototype.load = function () {};
window.HTMLMediaElement.prototype.play = async function () {};
window.Element.prototype.getBoundingClientRect = () => ({
  x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 300, width: 300, height: 300,
});
window.matchMedia = (query) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
});
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub;
let frames = 0;
window.requestAnimationFrame = (callback) => {
  frames += 1;
  if (frames > 2) return 0;
  return window.setTimeout(() => callback(window.performance.now()), 4);
};
window.cancelAnimationFrame = (id) => window.clearTimeout(id);

let liveNode = null;
let graphCount = 0, mediaCount = 0;
const playbackSources = [];
class AudioContextStub {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.destination = {};
    this.state = 'running';
    this.currentTime = 0;
    this.audioWorklet = { addModule: async () => {} };
  }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createBuffer(_channels, length, rate) {
    const data = new Float32Array(length);
    return { length, sampleRate: rate, copyToChannel: samples => data.set(samples) };
  }
  createBufferSource() {
    const source = { context: this, onended: null, connect() {},
      start() { this.started = true; }, stop() { this.stopped = true; } };
    playbackSources.push(source);
    return source;
  }
  createAnalyser() {
    return { fftSize: 512, connect() {}, getByteTimeDomainData: data => data.fill(128) };
  }
  close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
}
class AudioWorkletNodeStub {
  constructor(ctx, name) {
    this.context = ctx;
    this.name = name;
    this.port = { onmessage: null };
    liveNode = this; graphCount += 1;
  }
  connect() {}
  disconnect() {}
}
window.AudioContext = AudioContextStub;
window.AudioWorkletNode = AudioWorkletNodeStub;
window.URL.createObjectURL = () => 'blob:aura-capture';
window.URL.revokeObjectURL = () => {};

let stoppedTracks = 0;
let track;
const mediaDevices = { getUserMedia: async () => {
  mediaCount += 1;
  const ownedTrack = { readyState: 'live', stop() { stoppedTracks += 1; this.readyState = 'ended'; } };
  track = ownedTrack;
  return { getTracks: () => [ownedTrack] };
} };
Object.defineProperty(window.navigator, 'mediaDevices', { value: mediaDevices, configurable: true });

/* ---- the bridge protocol on a fake socket -------------------------------- */

const sockets = [];
class WebSocketStub {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    sockets.push(this);
    /* Open on the next turn, as a real socket would. */
    window.setTimeout(() => {
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    }, 1);
  }
  send(value) {
    this.sent.push(value);
    if (typeof value !== 'string') {
      this.audio = (this.audio || 0) + value.byteLength;
      return;
    }
    const message = JSON.parse(value);
    const reply = (payload) => {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(payload) });
    };
    if (message.type === 'hello') {
      reply({ type: 'hello', audio_params: { format: 'pcm16', sample_rate: 16000 } });
      return;
    }
    if (message.type === 'listen' && message.state === 'start') {
      const ready = () => reply({ type: 'listen', state: 'start', mode: 'manual' });
      if (continuous || sockets.length === 1) this.makeReady = ready; else ready();
      /* One partial so the caption path is exercised too. */
      /* A sentence-final partial is what allows the short pause to end the turn. */
      if (!visualCall) reply({ type: 'stt', text: '打开插件市场。', partial: true });
      return;
    }
    if (message.type === 'listen' && message.state === 'stop') {
      reply({ type: 'stt', text: '打开插件市场', partial: false });
    }
  }
  close() {
    this.readyState = 3;
  }
}
window.WebSocket = WebSocketStub;

const peers = [];
const pendingFrames = new Map();
if (rtcCall) {
  window.HTMLVideoElement.prototype.requestVideoFrameCallback = function (cb) { pendingFrames.set(this, cb); return 1; };
  window.HTMLVideoElement.prototype.cancelVideoFrameCallback = function () { pendingFrames.delete(this); };
}
class PeerStub extends EventTarget {
  constructor() { super(); peers.push(this); this.transceivers = []; }
  addTransceiver(kind, options) { this.transceivers.push([kind, options.direction]); }
  async createOffer() { return { type: 'offer', sdp: 'fixture-offer' }; }
  async setLocalDescription(offer) {
    this.localDescription = { toJSON: () => offer };
    this.iceGatheringState = 'complete';
  }
  async setRemoteDescription(answer) {
    assert.equal(answer.sdp, 'fixture-answer');
    this.ontrack({ track: { kind: 'video' } });
    this.ontrack({ track: { kind: 'audio' } });
    this.connectionState = 'connected';
  }
  close() { this.connectionState = 'closed'; }
}
class ReceiveStream {
  tracks = [];
  addTrack(track) { this.tracks.push(track); }
}
const requests = [];
let rtcEpoch = 0, rtcState = 'idle', releaseRtcAudio, holdRtcAudio = false;
const rtcRequests = [];

let visualJobs = 0, finishFirstPoll, allowVisualConfig;
const visualConfigReady = visualCall ? new Promise(resolve => { allowVisualConfig = resolve; }) : null;
window.fetch = async (url, init = {}) => {
  requests.push({ url, init });
  if (url === '/aura/visual/config') {
    if (visualConfigReady) await visualConfigReady;
    return { ok: true, status: 200, async json() {
      return { version: 'test', enabled: true, editable: true, provider: visualCall ? 'quicktalk' : 'latentsync', live: rtcCall };
    } };
  }
  if (rtcCall && url.startsWith('/aura/quicktalk/call?')) {
    const params = new URL(url, 'http://host.test').searchParams;
    const action = params.get('action');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    assert.equal(init.headers['x-aura-instance'], 'test-instance-1');
    rtcRequests.push({ action, id: params.get('id'), body });
    let response = { epoch: rtcEpoch, state: rtcState };
    if (action === 'offer') response = { type: 'answer', sdp: 'fixture-answer' };
    if (action === 'audio') {
      assert.equal(body.epoch, rtcEpoch);
      if (holdRtcAudio) await new Promise(resolve => { releaseRtcAudio = resolve; });
      response.state = rtcState = 'speaking';
    }
    if (action === 'interrupt') response = { epoch: ++rtcEpoch, state: rtcState = 'idle' };
    return { ok: true, async json() { return response; } };
  }
  if (url === '/aura/visual' && init.method === 'POST') {
    if (visualCall) {
      const id = `call-job-${++visualJobs}`;
      return { ok: true, async json() {
        return visualJobs === 1 ? { id, state: 'preparing', stage: 'rendering' }
          : { id, state: 'ready', mediaUrl: `/aura/visual/media?id=${id}&ticket=test-only` };
      } };
    }
    return { ok: true, status: 202, async json() { return {
      id: 'visual-mic-fixture', state: 'ready', stage: 'ready',
      mediaUrl: '/aura/visual/media?id=visual-mic-fixture&ticket=test-only',
    }; } };
  }
  if (visualCall && url === '/aura/visual?id=call-job-1' && !init.method) {
    return new Promise(resolve => {
      finishFirstPoll = () => resolve({ ok: true, async json() {
        return { id: 'call-job-1', state: 'ready', mediaUrl: '/late-old-reply' };
      } });
    });
  }
  if (url === '/aura/tts') {
    let delivered = false;
    return {
      ok: true, status: 200, headers: { get: () => '16000' },
      body: { getReader: () => ({ read: async () => {
        if (delivered) return { done: true };
        delivered = true;
        return { done: false, value: new Uint8Array([176, 4, 80, 251]) };
      } }) },
    };
  }
  /* The pane asks the host for its origin before opening the socket, because a
   * dsh-app:// page has no usable location.host. */
  if (url === '/aura/version') {
    return {
      ok: true,
      status: 200,
      async json() { return { version: 'test', origin: 'http://127.0.0.1:63215' }; },
      async text() { return ''; },
    };
  }
  return { ok: true, status: 204, async json() { return {}; }, async text() { return ''; } };
};

const globals = {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  ResizeObserver: ResizeObserverStub,
  AudioWorkletNode: AudioWorkletNodeStub,
  RTCPeerConnection: PeerStub,
  MediaStream: ReceiveStream,
  URL: window.URL,
  Blob: window.Blob,
  WebSocket: withInstanceSocket(WebSocketStub),
  location: { protocol: 'http:', host: '127.0.0.1:63215' },
};
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
globalThis.fetch = window.fetch;
globalThis.btoa = (binary) => Buffer.from(binary, 'binary').toString('base64');

/* ---- load the plugin ---------------------------------------------------- */

let captured = null;
window.__ModuleLoader__ = { load: (definition) => { captured = definition; } };
new Function('window', source)(window);

const React = require('react');
const { createRoot } = require('react-dom/client');
const plugin = captured.factory((name) => {
  if (name === 'react') return React;
  throw new Error('unexpected module request: ' + name);
});

const prompts = [];
const microphoneAtRpc = () => ({
  stoppedTracks, trackState: track.readyState, audioClosed: liveNode?.context.closed === true,
  handler: liveNode?.port.onmessage, capture: window.__auraCapture,
  socketState: sockets.at(-1)?.readyState,
});
const session = {
  async prompt(content, mode) {
    // Snapshot AT publication, not after its promise settles. A late teardown
    // used to pass the final stoppedTracks assertion while still recording
    // during the command/prompt network round trip.
    prompts.push({ content, mode, microphone: microphoneAtRpc() });
    return { ok: true, value: { accepted: true } };
  },
  async cancel() { return { ok: true, value: { accepted: true } }; },
};
const entries = [];
const eventSource = {
  getSnapshot: () => ({ entries }),
  subscribe: () => () => {},
};
const services = { get: (name) => (name === 'sessions'
  ? { binding: () => ({ session, eventSource }) } : { openTab: () => {} }) };

const registrations = [];
const slots = {
  inject: (_key, callback) => {
    const disposer = callback();
    return typeof disposer === 'function' ? disposer : () => {};
  },
  register: (registration, component) => {
    registrations.push({ registration, component });
    return () => {};
  },
};
const commands = [];
plugin.apply({
  remote: { commands: { async execute(_id, line) {
    commands.push({ line, microphone: microphoneAtRpc() });
    assert.equal(line, '/aura on');
    return { ok: true, value: { result: { kind: 'success' } } };
  } } },
  inject: (_services, callback) =>
    callback({
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => {} },
      slots,
      get: services.get,
    }),
  slots,
  get: services.get,
});

const pane = registrations.find((entry) => entry.registration.name === 'sidebar.right.pane.tab');
const container = window.document.getElementById('root');
const root = createRoot(container);
let running = false;
const render = () => root.render(
  React.createElement(pane.component, {
    sessionId: 'session-test',
    useSessionStatus: (selector) => selector(new Map([['session-test', { running }]])),
  }),
);
render();
await new Promise((resolve) => setTimeout(resolve, 40));

/* Read-only status may be inspected alongside microphone/call activity, but
 * restarting configuration must remain locked throughout their lifetimes. */
const configToggle = () => container.querySelector(`[aria-label="切换${visualCall ? 'QuickTalk 回复生成' : '本地回复生成'}"]`);
if (!visualCall) {
  container.querySelector('[aria-label="Aura profile"]').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(configToggle().disabled, false, 'idle owner may edit config');
  assert.equal(requests.filter(r => r.url === '/aura/visual/config' && r.init.method === 'GET').length, 1);
  assert.equal(requests.filter(r => r.url === '/aura/visual/config' && r.init.method === 'POST').length, 0);
}

/* ---- speak, then stop speaking ----------------------------------------- */

const mic = container.querySelector(continuous ? 'button[aria-label="Start call"]' : 'button[aria-label="Start listening"]');
assert.ok(mic, 'the pane must offer a microphone control');
mic.click();
await new Promise((resolve) => setTimeout(resolve, 20));

if (!visualCall) {
  assert.equal(configToggle().disabled, true, 'live listening/call prevents restart/config save');
  configToggle().click();
  assert.equal(requests.filter(r => r.url === '/aura/visual/config' && r.init.method === 'POST').length, 0);
}
assert.ok(sockets.length === 1, 'one live socket per turn');
const socket = sockets[0];
assert.equal(socket.url, 'ws://127.0.0.1:63215/aura/asr/live?instance=test-instance-1');
assert.ok(socket.sent.some((value) => typeof value === 'string' && JSON.parse(value).type === 'hello'));

const frame = new Float32Array(320);
const loud = new Float32Array(320);
for (let i = 0; i < loud.length; i += 1) loud[i] = 0.2 * Math.sin((i / 16000) * 2 * Math.PI * 220);

if (visualCall) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const speak = (text, partial = false) => sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'stt', text, partial }) });
  const originalNode = liveNode;
  speak('开始测试。'); await wait(20);
  assert.equal(prompts.length, 0, 'the first turn waits for capability detection without closing the microphone');
  assert.equal(track.readyState, 'live');
  if (rtcCall) {
    const pendingLocal = container.querySelector('[data-aura-rtc-listen]');
    assert.ok(pendingLocal, 'new listening video must exist before config response');
    assert.equal(pendingLocal.parentElement.style.opacity, '1', 'call intent shows local listening without RTC capability');
    assert.equal(container.querySelector('[data-aura-visual="portrait"]'), null, 'no old portrait while config is pending');
    assert.equal(container.querySelector('[data-aura-visual="single-character"]'), null, 'no old listening clip while config is pending');
    assert.equal(peers.length, 0, 'local listening does not need a peer connection');
  }
  allowVisualConfig(); await wait(25);
  assert.equal(prompts.length, 1);
  const answer = async (seq, text) => {
    running = true; render(); await wait(25);
    entries.push({ type: 'event', event: { type: 'assistant/message', seq, data: { turn: seq,
      message: { content: [{ type: 'text', text }] } } } });
    running = false; render(); await wait(160);
  };
  if (rtcCall) {
    const player = container.querySelector('[aria-label="Aura 连续通话音画"]');
    assert.ok(player, 'configured QuickTalk call mounts its persistent receiver');
    assert.equal(player.parentElement.style.opacity, '0', 'receiver stays hidden before decoded first frame');
    assert.equal(container.querySelector('[data-aura-visual="single-character"]'), null, 'old single-task clip is excluded during RTC connection');
    const localListen = container.querySelector('[data-aura-rtc-listen]');
    assert.equal(localListen.getAttribute('src'), '/aura/character/live-listen.mp4');
    assert.equal(localListen.getAttribute('poster'), '/aura/character/live-listen-poster.jpg');
    assert.equal(localListen.muted, true);
    assert.equal(localListen.loop, true);
    assert.equal(localListen.style.opacity, '1');
    player.dispatchEvent(new window.Event('loadeddata')); await wait(20);
    assert.equal(player.parentElement.style.opacity, '0', 'metadata/data events cannot replace presentation readiness');
    pendingFrames.get(player)(); await wait(20);
    assert.equal(player.parentElement.style.opacity, '1');
    assert.equal(localListen.style.opacity, '0', 'same-source local clip hides only when RTC has a picture');
    assert.equal(container.querySelector('[data-aura-visual="single-character"]'), null, 'local fallback releases only after decoded frame');
    assert.deepEqual(peers[0].transceivers, [['video', 'recvonly'], ['audio', 'recvonly']]);
    assert.deepEqual(player.srcObject.tracks.map(track => track.kind), ['video', 'audio']);
    assert.equal(player.muted, true);
    const caption = () => container.querySelector('[data-aura-status-bar]').textContent;
    running = true; render(); await wait(25);
    assert.match(caption(), /正在思考/, 'open microphone must not hide thinking');
    holdRtcAudio = true;
    await answer(1, '第一段回答正在测试麦克风。');
    assert.match(caption(), /正在合成语音/, 'TTS pending must not display listening');
    holdRtcAudio = false; releaseRtcAudio(); await wait(30);
    assert.equal(player.muted, false);
    assert.match(caption(), /正在回答/);
    speak('正在测试麦克风', true); await wait(20);
    assert.equal(rtcEpoch, 0, 'speaker echo cannot interrupt the stream');
    speak('切换到下一个问题。', true);
    assert.equal(player.muted, true, 'barge-in immediately mutes remote audio');
    assert.equal(pausedVideos.at(-1), player, 'barge-in immediately pauses remote video');
    assert.equal(rtcEpoch, 1);
    speak('切换到下一个问题。'); await wait(20);
    await answer(2, '第二段回答在同一条连接上播放。');
    await wait(160);
    assert.equal(player.muted, false);
    assert.match(caption(), /正在回答/);
    rtcState = 'idle';
    await wait(440);
    assert.match(caption(), /正在收听/);
    assert.equal(player.muted, true);
    assert.equal(track.readyState, 'live');
    assert.equal(liveNode, originalNode);
    assert.equal(mediaCount, 1);
    assert.equal(peers.length, 1);
    assert.equal(new Set(rtcRequests.map(request => request.id)).size, 1);
    assert.deepEqual(rtcRequests.filter(request => request.action === 'audio').map(request => request.body.epoch), [0, 1]);
    assert.ok(!requests.some(request => ['/aura/tts', '/aura/visual'].includes(request.url)));
    container.querySelector('[aria-label="End call"]').click(); await wait(20);
    assert.equal(stoppedTracks, 1);
    assert.equal(peers[0].connectionState, 'closed');
    assert.equal(rtcRequests.at(-1).action, 'close');
    assert.equal(container.querySelector('[data-aura-state]').dataset.auraClip, 'side');
    root.unmount();
    console.log('mic.test.mjs: persistent RTC tracks, echo, barge-in, next reply, natural return and hangup ok');
  } else {
    const character = container.querySelector('[data-aura-visual="single-character"]');
    const front = character.querySelector('video');
    const player = character.querySelector('[data-aura-reply-player]');
    const play = () => { player.oncanplaythrough(); player.onplaying(); };
    const resumeFront = () => { front.onloadeddata(); front.onplaying(); };
    const deleted = id => requests.some(r => r.url === `/aura/visual?id=${id}` && r.init.method === 'DELETE');
    assert.equal(front.getAttribute('src'), '/aura/character/front.mp4');
    resumeFront();

    await answer(1, '正在生成的第一轮。');
    assert.equal(character.dataset.auraState, 'prepare');
    await wait(270); assert.equal(typeof finishFirstPoll, 'function');
    speak('换个问题。', true); await wait(20);
    assert.equal(character.dataset.auraState, 'listening');
    assert.ok(deleted('call-job-1'));
    finishFirstPoll(); await wait(20);
    assert.equal(player.getAttribute('src'), null, 'a late ready result cannot reappear');

    speak('换个问题。'); await wait(20); await answer(2, '我们现在检查麦克风和背景声。');
    play(); await wait(20);
    assert.equal(character.dataset.auraState, 'speaking');
    assert.equal(player.muted, false);
    speak('检查麦克风', true); await wait(20);
    assert.equal(character.dataset.auraState, 'speaking', 'speaker echo does not interrupt the AV');
    const latePlaying = player.onplaying;
    speak('请继续下一个话题。', true);
    assert.equal(player.muted, true, 'non-echo ASR partial silences the muxed audio immediately');
    assert.equal(pausedVideos.at(-1), player, 'the same interruption pauses the video');
    latePlaying(); await wait(20); resumeFront();
    assert.ok(deleted('call-job-2'));
    assert.equal(player.getAttribute('src'), null);
    assert.equal(character.dataset.auraClip, 'front');
    assert.equal(character.dataset.auraState, 'listening');

    speak('请继续下一个话题。'); await wait(20); await answer(3, '第三轮回复自然收尾。');
    play(); await wait(20); player.onended(); await wait(530); resumeFront();
    assert.equal(character.dataset.auraClip, 'front');
    assert.equal(character.dataset.auraState, 'listening');
    assert.ok(deleted('call-job-3'));
    assert.equal(prompts.length, 3);
    assert.equal(requests.filter(r => r.url === '/aura/tts').length, 0, 'the video owns the only answer audio');
    assert.equal(track.readyState, 'live');
    assert.equal(liveNode, originalNode);
    assert.equal(mediaCount, 1);
    assert.equal(stoppedTracks, 0);
    container.querySelector('[aria-label="End call"]').click(); await wait(20);
    assert.equal(stoppedTracks, 1);
    assert.equal(container.querySelector('[data-aura-state]').dataset.auraClip, 'side');
    root.unmount();
    console.log('mic.test.mjs: QuickTalk call AV, stale render, echo, barge-in and natural return ok');
  }
} else if (continuous) {
  const originalNode = liveNode;
  for (let round = 0; round < 10; round++) {
    const currentSocket = sockets[round];
    assert.ok(currentSocket?.makeReady, 'new ASR session, same microphone');
    const before = currentSocket.audio || 0;
    // 38 RAW samples blocks before actual readiness, not 38 network packets.
    for (let i = 0; i < 38; i++) liveNode.port.onmessage({ data: loud });
    assert.equal(currentSocket.audio || 0, before, 'no wire audio before ready');
    const held = window.__auraCapture.queue.stats().held;
    currentSocket.makeReady();
    assert.equal(currentSocket.audio, Math.floor(held / 1600) * 3200, 'all full 100ms blocks (including boundary remainder) flushed exactly once');
    for (let i = 0; i < 50; i++) liveNode.port.onmessage({ data: frame });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(prompts.length, round + 1, 'one final per synthetic turn');
    assert.equal(prompts[round].microphone.stoppedTracks, 0, 'continuous prompt keeps its live track');
    assert.equal(prompts[round].microphone.trackState, 'live');
    assert.equal(prompts[round].microphone.audioClosed, false);
    assert.equal(liveNode, originalNode, 'same worklet across all turns');
    assert.equal(mediaCount, 1); assert.equal(graphCount, 1); assert.equal(stoppedTracks, 0);
  }
  container.querySelector('button[aria-label="End call"]').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stoppedTracks, 1, 'hangup releases the single microphone');
  assert.equal(configToggle().disabled, false, 'hangup unlocks config save');
  root.unmount();
  console.log('mic.test.mjs: synthetic ten-turn call ok (NOT Mac microphone acceptance)');
} else {
const startedCharacter = container.querySelector('[data-aura-visual="single-character"]');
const frontVideo = startedCharacter.querySelector('video');
assert.equal(startedCharacter.dataset.auraState, 'listening');
assert.equal(frontVideo.getAttribute('src'), '/aura/character/front.mp4', 'capture goes directly to the frontal micro-motion clip');
assert.match(container.querySelector('[data-aura-status-bar]').textContent, /正在收音/);
assert.equal(speechWaits.size, 1, 'single-mode visible capture arms one 30-second onset timer');
for (let i = 0; i < 300; i += 1) liveNode.port.onmessage({ data: frame });
assert.equal(socket.audio || 0, 0, 'six seconds of startup audio are queued before ASR readiness');
socket.makeReady();
assert.equal(socket.audio, 6 * 32000);
assert.equal(speechWaits.size, 1, 'flushing six seconds of cached silence does not expire the visible wait');
assert.equal(track.readyState, 'live');
assert.equal(prompts.length, 0);
/* 400 ms of speech, then 1000 ms of silence: the endpoint is 900 ms. */
for (let i = 0; i < 20; i += 1) liveNode.port.onmessage({ data: loud });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(prompts.length, 0, 'speech alone must not finish a turn');
assert.equal(speechWaits.size, 0, 'confirmed onset disarms the initial silence deadline');
const audioBefore = socket.audio || 0;
assert.ok(audioBefore > 0, 'audio must stream while the user talks');

for (let i = 0; i < 50; i += 1) liveNode.port.onmessage({ data: frame });
await new Promise((resolve) => setTimeout(resolve, 60));

const stop = socket.sent.map((value) => (typeof value === 'string' ? JSON.parse(value) : null)).find(
  (message) => message && message.type === 'listen' && message.state === 'stop',
);
assert.ok(stop, 'the turn must end with a listen stop frame');
assert.equal(prompts.length, 1, 'the final transcript must be sent into the session');
assert.deepEqual(prompts[0].content, [{ type: 'text', text: '打开插件市场' }]);
assert.equal(prompts[0].mode, 'queue');
assert.equal(commands.length, 1);
for (const [name, snapshot] of [['/aura on', commands[0].microphone], ['prompt', prompts[0].microphone]]) {
  assert.equal(snapshot.stoppedTracks, 1, `single mode stops tracks BEFORE ${name}`);
  assert.equal(snapshot.trackState, 'ended', `the real track is ended at ${name}`);
  assert.equal(snapshot.audioClosed, true, `capture AudioContext is closed at ${name}`);
  assert.equal(snapshot.handler, null, `worklet can no longer deliver frames at ${name}`);
  assert.equal(snapshot.capture, null, `capture ownership is released at ${name}`);
  assert.equal(snapshot.socketState, 3, `ASR socket is closed at ${name}`);
}
assert.equal(stoppedTracks, 1, 'the turn must release the microphone exactly once');
assert.ok(
  container.querySelector('button[aria-label="Start listening"]'),
  'the control must return to its idle state',
);

// Full Pane integration: a code-only assistant reply is intentionally silent.
// It drains the real speech queue without constructing a playback/PCM source,
// so only the settle interval (not a PCM onended/stopSpeaking callback) can
// return SingleCharacter from waiting to idle. This is still not GUI acceptance.
const character = container.querySelector('[data-aura-visual="single-character"]');
assert.ok(character, 'single mode integration mounts the character');
assert.equal(character.dataset.auraState, 'waiting');
running = true;
render();
await new Promise(resolve => setTimeout(resolve, 20));
entries.push({ type: 'event', event: { type: 'assistant/message', data: {
  message: { role: 'assistant', content: [{ type: 'text', text: '```js\nconst silent = true;\n```' }] },
} } });
running = false;
render();
await new Promise(resolve => setTimeout(resolve, 250));
const diagStages = () => requests.filter(request => request.url === '/aura/diag')
  .map(request => JSON.parse(request.init.body).stage);
assert.ok(diagStages().includes('speak_skipped'), 'the real silent reply path drained its queue');
assert.equal(character.dataset.auraState, 'waiting', 'no PCM callback prematurely settled the character');
assert.equal(requests.filter(request => request.url === '/aura/tts').length, 0, 'silent reply creates no TTS or PCM');
await new Promise(resolve => setTimeout(resolve, 1800));
assert.equal(character.dataset.auraState, 'idle', 'silent reply settles through the actual Pane interval');
assert.deepEqual(windowErrors, [], 'settle interval must not throw a window ReferenceError');
assert.equal(stoppedTracks, 1, 'silent settlement never reopens or closes the microphone again');

// A later muxed reply is interrupted immediately when a new single microphone
// is opened (not delayed until ASR). A later partial must preserve listening.
const textarea = container.querySelector('textarea');
Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, '请继续回答');
textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
await new Promise(resolve => setTimeout(resolve, 20));
container.querySelector('button[aria-label="Send"]').click();
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(prompts.length, 2);
running = true; render();
await new Promise(resolve => setTimeout(resolve, 20));
entries.push({ type: 'event', event: { type: 'assistant/message', data: {
  message: { role: 'assistant', content: [{ type: 'text', text: '这是仍在播放的上一段回答。' }] },
} } });
running = false; render();
await new Promise(resolve => setTimeout(resolve, 200));
assert.equal(playbackSources.length, 0, 'single-character reply never schedules a separate PCM clock');
assert.equal(requests.filter(request => request.url === '/aura/tts').length, 0);
const answerVideo = character.querySelector('[data-aura-reply-player]');
assert.match(answerVideo.getAttribute('src'), /^\/aura\/visual\/media\?/);
assert.equal(answerVideo.muted, false, 'current answer video is the only sound owner');
assert.equal(character.dataset.auraState, 'prepare', 'ready/queued media is not yet audible');
answerVideo.oncanplaythrough();
answerVideo.onplaying();
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(character.dataset.auraState, 'speaking', 'only actual playing changes the UI to speaking');
container.querySelector('button[aria-label="Start listening"]').click();
await new Promise(resolve => setTimeout(resolve, 30));
assert.equal(sockets.at(-1).sent.map(value => typeof value === 'string' ? JSON.parse(value) : null)
  .some(message => message?.type === 'listen' && message.state === 'start'), true,
  'new capture starts immediately and exercises a later partial after single-mode AV cancellation');
assert.equal(answerVideo.muted, true, 'new listening cancels the AV answer and returns the decoder to quiet front');
const resumedFront = character.querySelector('video');
resumedFront.onloadeddata();
resumedFront.onplaying();
assert.equal(answerVideo.getAttribute('src'), null);
assert.equal(character.querySelector('video').getAttribute('src'), '/aura/character/front.mp4');
assert.ok(requests.some(request => request.init.method === 'DELETE' && request.url === '/aura/visual?id=visual-mic-fixture'),
  'barge-in cancels the backend job as well as media playback');
assert.equal(character.dataset.auraState, 'listening', 'barge-in preserves the new single listening stage');
assert.equal(track.readyState, 'live');
assert.equal(mediaCount, 2, 'one initial and one explicitly reopened microphone');
assert.equal(stoppedTracks, 1, 'barge-in stops old audio, not the new microphone');

// Transition directly from single listening to call and back. React has not
// updated modeRef inside toggleCall yet; hangup must still reset singleStage.
const reopenedNode = liveNode;
container.querySelector('button[aria-label="Start call"]').click();
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(container.querySelector('[data-aura-visual="portrait"]'), null);
assert.equal(container.querySelector('[data-aura-rtc-listen]').parentElement.style.opacity, '1', 'call listening is local even without an RTC backend');
assert.ok(!container.querySelector('[data-aura-visual="single-character"]'));
assert.equal(liveNode, reopenedNode, 'entering call reuses the open microphone');
container.querySelector('button[aria-label="End call"]').click();
await new Promise(resolve => setTimeout(resolve, 20));
const afterHangup = container.querySelector('[data-aura-visual="single-character"]');
assert.ok(afterHangup);
assert.equal(afterHangup.dataset.auraState, 'idle', 'hangup must not restore stale single listening');
assert.equal(afterHangup.dataset.auraClip, 'side');
assert.equal(afterHangup.querySelector('img').getAttribute('src'), '/aura/character/side.png');
assert.equal(afterHangup.querySelector('video').getAttribute('src'), null,
  'returning from call restores the idle portrait without reopening capture');
assert.equal(stoppedTracks, 2);
assert.equal(mediaCount, 2, 'hangup does not restart capture');
assert.equal(configToggle().disabled, false, 'ended capture/call/playback unlocks config save');
assert.equal(speechWaits.size, 0, 'hangup clears the prior capture deadline');
const beforeTimeout = prompts.length;
container.querySelector('[aria-label="Start listening"]').click();
await new Promise(resolve => setTimeout(resolve, 30));
assert.equal(speechWaits.size, 1);
const [id, timeout] = [...speechWaits.entries()][0];
speechWaits.delete(id); timeout();
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(track.readyState, 'ended');
assert.equal(afterHangup.querySelector('video').getAttribute('src'), '/aura/character/front.mp4', 'onset timeout retains activated quiet front');
assert.equal(prompts.length, beforeTimeout);
assert.match(container.querySelector('[data-aura-status-bar] [role="alert"]').textContent, /30 秒内未听到讲话/);
assert.deepEqual(windowErrors, []);

root.unmount();
console.log('mic.test.mjs: silent no-PCM waiting -> idle ok');
console.log('mic.test.mjs: one AV clock, barge-in listening and call hangup -> front ok');
console.log('mic.test.mjs: ok');
console.log('  audio streamed:', audioBefore, 'bytes');
}

/* ---- the interruption detector reads the samples it is given ----------- */

{
  /* The bug this guards: the worklet posts Float32 samples and the detector
   * parsed them as 16-bit integers, so every frame measured zero and nobody
   * could ever interrupt. The function is pulled out of the bundle because it
   * is a plain function, and evaluated on samples of each shape. */
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const start = source.indexOf('function levelOfFrame');
  const end = source.indexOf('function mountOrb', start);
  assert.ok(start > 0 && end > start, 'levelOfFrame is present');
  const factory = new Function(`${source.slice(start, end)}; return levelOfFrame;`);
  const levelOfFrame = factory();

  const loud = new Float32Array(1600).fill(0.3);
  const quiet = new Float32Array(1600).fill(0.001);
  assert.ok(levelOfFrame(loud) > 0.2, 'a loud float frame measures loud: ' + levelOfFrame(loud));
  assert.ok(levelOfFrame(quiet) < 0.01, 'a quiet float frame measures quiet');
  assert.ok(levelOfFrame(loud) > levelOfFrame(quiet) * 50, 'voice clearly beats room tone');

  /* PCM16 is accepted too, in case the capture path changes shape. */
  const pcm = new Int16Array(1600).fill(10000);
  assert.ok(levelOfFrame(pcm) > 0.2, 'a loud 16-bit frame measures loud: ' + levelOfFrame(pcm));
}
