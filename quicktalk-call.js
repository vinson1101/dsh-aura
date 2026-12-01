import { Readable } from 'node:stream';
import { textSegments } from './tts.js';
import { pcmWave, validateVisualRequest } from './visual-response.js';

const ROOT = '/v1/live';
const MAX_PCM = 120 * 16000 * 2;
const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * A DSH `handler` route receives Node's IncomingMessage/ServerResponse. Rebuild
 * the Fetch Request the route logic below already speaks: same method, headers,
 * URL query and body stream, plus a signal that fires when the client hangs up.
 */
function fetchRequest(req, signal) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers[name] = value;
  }
  const init = { method: req.method, headers, signal };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(new URL(req.url || '/', `http://${headers.host || 'localhost'}`), init);
}

/** Write one Fetch Response back through the Node response. */
async function sendResponse(res, response) {
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(body);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

export function installQuickTalkCall(ctx, { instance, origin, readToken, tts }) {
  let call;
  const json = (value, status = 200) => Response.json(value, {
    status, headers: { 'cache-control': 'no-store' },
  });

  const upstream = async (seat, suffix, method, body, options = {}) => {
    const { signal, epoch } = options;
    const audio = Buffer.isBuffer(body);
    const timeout = AbortSignal.timeout(12000);
    const response = await fetch(origin + ROOT + suffix, {
      method, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { authorization: 'Bearer ' + seat.secret,
        ...(body === undefined ? {} : { 'content-type': audio ? 'audio/wav' : 'application/json' }),
        ...(audio ? { 'x-quicktalk-epoch': String(epoch) } : {}) },
      body: audio || body === undefined ? body : JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw fail(response.status === 409 ? 409 : 502, `QuickTalk 音画服务请求失败（${response.status}）`);
    }
    return response.json();
  };

  function close(seat) {
    seat.closed = true;
    seat.audio?.abort();
    return seat.closing ??= (async () => {
      try {
        // Obtain the upstream ID even if the browser hangs up during signaling.
        await seat.offering?.catch(() => {});
        if (seat.remote) await upstream(seat, '/' + seat.remote, 'DELETE');
      } finally {
        seat.detach();
        if (call === seat) call = undefined;
      }
    })();
  }

  async function readJson(request, limit) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '') || !request.body) {
      throw fail(400, 'application/json required');
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of request.body) {
      size += chunk.length;
      if (size > limit) throw fail(413, 'Request too large');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw fail(400, 'Invalid JSON'); }
  }

  ctx.effect(() => () => { if (call) void close(call).catch(() => {}); }, 'dsh-aura: continuous call lifetime');
  // A DSH `resource` route admits only GET/HEAD: every other method is answered
  // with an empty 405 before the plugin runs and the body is never read. This
  // endpoint takes POST/DELETE bodies, so it registers a raw `handler` (Node
  // req/res) and adapts the request to the Fetch Request the logic below speaks.
  const route = {
    async resource(request, peer) {
      if (!peer) {
        const connection = ctx.get?.('connection');
        const rejection = connection ? connection.requestRejection(request) : 401;
        if (rejection) return json({ error: 'Browser authentication required' }, rejection);
      }
      const owner = request.headers.get('x-aura-instance');
      const detach = instance.authorize(owner, () => {});
      if (!detach) return json({ error: '请先在当前会话打开 Aura' }, 409);
      detach();
      const params = new URL(request.url).searchParams;
      const id = params.get('id');
      const action = params.get('action');
      if (!/^[a-f0-9-]{36}$/.test(id || '')) return json({ error: 'Invalid call ID' }, 400);
      const allowed = { offer: 'POST', state: 'GET', audio: 'POST', interrupt: 'POST', close: 'DELETE' };
      if (!Object.hasOwn(allowed, action)) return json({ error: 'Unknown call operation' }, 404);
      if (request.method !== allowed[action]) return json({ error: 'Method not allowed' }, 405);

      try {
        if (action === 'offer') {
          const value = await readJson(request, 96 * 1024);
          if (value?.type !== 'offer' || typeof value.sdp !== 'string' || !value.sdp.length || value.sdp.length > 65536) {
            throw fail(400, 'Invalid WebRTC offer');
          }
          request.signal.throwIfAborted();
          if (call?.closed) await call.closing.catch(() => {});
          if (call) throw fail(409, '已有活跃的 QuickTalk 通话');
          const seat = { owner, id, epoch: 0, closed: false };
          seat.detach = instance.authorize(owner, () => { void close(seat).catch(() => {}); });
          if (!seat.detach) throw fail(409, 'Aura ownership changed');
          call = seat;
          seat.offering = (async () => {
            seat.secret = await readToken();
            if (!seat.secret) throw fail(503, 'QuickTalk 音画令牌未配置');
            if (seat.closed) throw fail(409, 'Call closed');
            const answer = await upstream(seat, '/offer', 'POST', { type: value.type, sdp: value.sdp });
            if (!/^[a-f0-9-]{36}$/.test(answer.sessionId || '')) throw fail(502, 'Invalid QuickTalk session ID');
            seat.remote = answer.sessionId;
            if (answer.type !== 'answer' || typeof answer.sdp !== 'string' || answer.epoch !== 0) {
              throw fail(502, 'Invalid QuickTalk answer');
            }
            return { type: answer.type, sdp: answer.sdp };
          })();
          try {
            const answer = await seat.offering;
            if (seat.closed || request.signal.aborted) throw fail(409, 'Call closed');
            return json(answer);
          } catch (error) {
            await close(seat).catch(() => {});
            throw error;
          }
        }

        const seat = call;
        if (!seat || seat.owner !== owner || seat.id !== id) {
          if (action === 'close') return json({ state: 'closed' });
          throw fail(404, 'QuickTalk 通话已结束');
        }
        if (action === 'close') { await close(seat); return json({ state: 'closed' }); }
        if (seat.closed || !seat.remote) throw fail(409, 'QuickTalk 通话尚未连接');
        const route = '/' + seat.remote + '/' + action;
        if (action === 'state') {
          if (seat.audio && !seat.audio.signal.aborted) return json({ epoch: seat.epoch, state: 'preparing', stage: seat.stage });
          return json(await upstream(seat, route, 'GET', undefined, { signal: request.signal }));
        }
        if (action === 'interrupt') {
          seat.audio?.abort();
          if (!seat.interrupting) {
            seat.interrupting = (async () => {
              const value = await upstream(seat, route, 'POST', { epoch: seat.epoch });
              if (value.epoch !== seat.epoch + 1) throw fail(502, 'Invalid QuickTalk interrupt acknowledgement');
              seat.epoch = value.epoch;
              return value;
            })().finally(() => { seat.interrupting = null; });
          }
          return json(await seat.interrupting);
        }

        const value = await readJson(request, 24 * 1024);
        const { epoch, ...speech } = value ?? {};
        const { text, voice, model } = validateVisualRequest(speech);
        if (seat.closed || seat.interrupting || (seat.audio && !seat.audio.signal.aborted) || seat.epoch !== epoch) throw fail(409, 'QuickTalk 通话正在切换音画');
        const controller = new AbortController();
        seat.audio = controller;
        seat.stage = '正在合成语音';
        const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(90000)]);
        try {
          const chunks = [];
          let size = 0;
          for (const segment of textSegments(text, 60)) {
            signal.throwIfAborted();
            await tts.stream({ text: segment, voice, model, signal, onChunk(chunk) {
              signal.throwIfAborted();
              size += chunk.length;
              if (size > MAX_PCM) throw fail(413, '通话回答时长超过 2 分钟');
              chunks.push(Buffer.from(chunk));
            } });
          }
          signal.throwIfAborted();
          const wav = pcmWave(Buffer.concat(chunks, size));
          seat.stage = '正在准备音画';
          return json(await upstream(seat, route, 'POST', wav, { epoch, signal }), 202);
        } finally { if (seat.audio === controller) seat.audio = null; }
      } catch (error) {
        return json({ error: error.status ? error.message : 'QuickTalk 连续音画服务不可用或请求已取消' }, error.status || 502);
      }
    },
  };
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/aura/quicktalk/call',
    handler: async (req, res) => {
      const controller = new AbortController();
      const closed = () => controller.abort();
      res.once('close', closed);
      try {
        // Over HTTP there is no Peer, so the existing browser gate inside the
        // route still runs against the rebuilt request's Host/Origin/cookie.
        const response = await route.resource(fetchRequest(req, controller.signal), undefined);
        await sendResponse(res, response);
      } catch {
        if (res.headersSent) res.end();
        else sendJson(res, 500, { error: 'QuickTalk 连续音画服务不可用或请求已取消' });
      } finally { res.off('close', closed); }
    },
  }), 'dsh-aura: owned QuickTalk continuous call');
}
