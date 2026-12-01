import { requestHandler } from './handler-fixture.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { installQuickTalkCall } from '../quicktalk-call.js';

const id = '01234567-89ab-cdef-0123-456789abcdef';
const remote = '89abcdef-0123-4567-89ab-cdef01234567';
let epoch = 0, deleted = 0, uploaded = 0, state = 'idle';
let unblockOffer, offerSeen;
const upstream = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, 'Bearer fixture-secret');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    let result;
    if (req.url === '/v1/live/offer') {
      assert.deepEqual(JSON.parse(body), { type: 'offer', sdp: 'fixture-sdp' });
      if (unblockOffer) { offerSeen(); await unblockOffer; }
      epoch = 0;
      result = { type: 'answer', sdp: 'fixture-answer', sessionId: remote, epoch };
    } else if (req.url === `/v1/live/${remote}/audio`) {
      assert.equal(req.headers['content-type'], 'audio/wav');
      assert.equal(req.headers['x-quicktalk-epoch'], String(epoch));
      assert.equal(body.toString('ascii', 0, 4), 'RIFF');
      assert.equal(body.readUInt16LE(22), 1);
      assert.equal(body.readUInt32LE(24), 16000);
      assert.equal(body.readUInt16LE(34), 16);
      assert.deepEqual(body.subarray(44), Buffer.from([1, 2, 3, 4]));
      uploaded++;
      state = 'preparing';
      result = { epoch, state };
    } else if (req.url === `/v1/live/${remote}/interrupt`) {
      assert.equal(JSON.parse(body).epoch, epoch);
      result = { epoch: ++epoch, state: state = 'idle' };
    } else if (req.url === `/v1/live/${remote}/state`) {
      result = { epoch, state, connection: 'connected' };
    } else {
      assert.equal(req.method, 'DELETE');
      assert.equal(req.url, `/v1/live/${remote}`);
      deleted++;
      result = { state: 'closed' };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(500).end(JSON.stringify({ error: error.message }));
  }
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');

const callbacks = new Set();
let resource, dispose, owner = 'fixture-owner', blockSynthesis = false, synthesisStarted;
installQuickTalkCall({
  effect(effect) { const cleanup = effect(); if (cleanup) dispose = cleanup; },
  webServer: { register(route) { assert.equal(typeof route.handler, 'function'); resource = requestHandler(route.handler); } },
  get() { return { requestRejection: request => request.headers.get('origin') === 'http://host.test' ? 0 : 403 }; },
}, {
  instance: { authorize(token, cancel) {
    if (token !== owner) return null;
    callbacks.add(cancel);
    return () => callbacks.delete(cancel);
  } },
  origin: `http://127.0.0.1:${upstream.address().port}`,
  readToken: async () => 'fixture-secret',
  tts: { async stream({ text, voice, model, signal, onChunk }) {
    assert.equal(text, '你好。');
    assert.equal(voice, 'longyan_v3');
    assert.equal(model, 'cosyvoice-v3-flash');
    if (blockSynthesis) {
      synthesisStarted();
      await delay(10000, undefined, { signal });
    }
    onChunk(Buffer.from([1, 2, 3, 4]));
  } },
});

const methods = { offer: 'POST', state: 'GET', audio: 'POST', interrupt: 'POST', close: 'DELETE' };
function call(action, body, patch = {}) {
  return resource(new Request(`http://host.test/aura/quicktalk/call?id=${id}&action=${action}`, {
    method: methods[action],
    headers: { 'x-aura-instance': owner, origin: 'http://host.test', 'content-type': 'application/json', ...patch },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}
async function until(condition) {
  for (let retry = 0; retry < 100; retry++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Expected upstream cleanup');
}
const offer = { sdp: 'fixture-sdp', type: 'offer' };
const speech = { text: '你好。', voice: 'longyan_v3', model: 'cosyvoice-v3-flash', taskId: 'turn', sessionId: 'chat' };
try {
  assert.equal((await call('offer', offer, { origin: 'http://cross-origin.test' })).status, 403);
  assert.equal((await call('offer', offer, { 'x-aura-instance': 'other-owner' })).status, 409);
  assert.deepEqual(await (await call('offer', offer)).json(), { type: 'answer', sdp: 'fixture-answer' });
  assert.equal((await call('offer', offer)).status, 409);
  assert.equal((await call('audio', { ...speech, epoch: 0 })).status, 202);
  assert.equal((await (await call('state')).json()).state, 'preparing');
  assert.deepEqual(await (await call('interrupt', {})).json(), { epoch: 1, state: 'idle' });
  assert.equal((await call('audio', { ...speech, epoch: 0 })).status, 409);
  assert.equal(uploaded, 1, 'old reply cannot upload after interruption');

  blockSynthesis = true;
  const started = new Promise(resolve => { synthesisStarted = resolve; });
  const cancelled = call('audio', { ...speech, epoch: 1 });
  await started;
  assert.equal((await (await call('state')).json()).stage, '正在合成语音');
  assert.deepEqual(await (await call('interrupt', {})).json(), { epoch: 2, state: 'idle' });
  assert.equal((await cancelled).status, 502);
  blockSynthesis = false;
  assert.equal((await call('audio', { ...speech, epoch: 2 })).status, 202);
  assert.equal(uploaded, 2, 'same peer can accept next reply');

  owner = 'next-owner';
  assert.equal((await call('state')).status, 404, 'new owner cannot operate previous peer');
  for (const revoke of callbacks) revoke();
  await until(() => deleted === 1 && !callbacks.size);
  // When hangup races the offer, the pending remote allocation is still closed.
  let releaseOffer;
  unblockOffer = new Promise(resolve => { releaseOffer = resolve; });
  const observed = new Promise(resolve => { offerSeen = resolve; });
  const newOffer = call('offer', offer);
  await observed;
  const closing = call('close');
  releaseOffer();
  assert.equal((await newOffer).status, 409);
  assert.equal((await closing).status, 200);
  assert.equal(deleted, 2);
  assert.equal((await call('offer', offer)).status, 200);
  dispose();
  await until(() => deleted === 3 && !callbacks.size);
  console.log('quicktalk-call.test.mjs: authenticated ownership, WAV, epoch cancellation, reuse, hangup race and disposal');
} finally {
  upstream.closeAllConnections();
  upstream.close();
}
