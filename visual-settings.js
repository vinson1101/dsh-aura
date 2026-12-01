import { Readable } from 'node:stream';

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

/** Read-only status and explicit, owner-authenticated local enablement. No TTS or inference. */
export function installVisualSettings(ctx, { instance, enabled, version, provider = 'latentsync', live = false }) {
  const editable = () => ctx.fiber?.entry !== undefined && ctx.get?.('configEditor') !== undefined;
  const json = (status, value) => new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
  // A DSH `resource` route is GET/HEAD only and answers anything else with an
  // empty 405 without reading the body. This endpoint must accept POST, so it
  // registers a raw `handler` and adapts the request inside.
  const route = {
    async resource(request, peer) {
      if (!peer) {
        const connection = ctx.get?.('connection');
        const rejection = connection ? connection.requestRejection(request) : 401;
        if (rejection) return json(rejection, { error: 'Browser authentication required' });
      }
      if (request.method === 'GET') {
        const canEdit = editable();
        return json(200, { version, enabled, provider, editable: canEdit,
          ...(live ? { live } : {}),
          ...(!canEdit ? { reason: '当前运行环境不能保存配置' } : {}) });
      }
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
      let revoked = false;
      const release = instance.authorize(request.headers.get('x-aura-instance'), () => { revoked = true; });
      if (!release) return json(409, { error: '请先在当前会话打开 Aura' });
      try {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
          return json(400, { error: 'application/json required' });
        }
        // Bounded streaming read; never materialize an arbitrary request body.
        const reader = request.body?.getReader();
        let size = 0, text = '';
        const decoder = new TextDecoder();
        if (reader) try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 256) { await reader.cancel(); return json(400, { error: 'Oversized config body' }); }
            text += decoder.decode(value, { stream: true });
          }
          text += decoder.decode();
        } finally { reader.releaseLock(); }
        let body;
        try { body = JSON.parse(text); } catch { return json(400, { error: 'Invalid JSON' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') {
          return json(400, { error: 'Only enabled:boolean is accepted' });
        }
        if (!editable()) return json(503, { error: '当前运行环境不能保存配置' });
        // Saving ordinary config restarts this plugin. No audio/provider is invoked.
        const entry = ctx.fiber.entry;
        const editor = ctx.get('configEditor');
        const assertOwner = () => {
          if (revoked || request.signal.aborted) throw Object.assign(new Error('Aura ownership was lost; reopen and retry'), { status: 409 });
        };
        assertOwner();
        await editor.edit(entry, current => {
          assertOwner();
          return { ...current, visualResponse: { ...current.visualResponse, enabled: body.enabled } };
        });
        return json(200, { saved: true, enabled: body.enabled, reopen: true });
      } catch (error) {
        return json(error.status || 500, { error: String(error.message || error).slice(0, 240) });
      } finally { release(); }
    },
  };
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/aura/visual/config',
    handler: async (req, res) => {
      const controller = new AbortController();
      const closed = () => controller.abort();
      res.once('close', closed);
      try {
        const response = await route.resource(fetchRequest(req, controller.signal), undefined);
        await sendResponse(res, response);
      } catch {
        if (res.headersSent) res.end();
        else sendJson(res, 500, { error: 'Aura 配置请求失败' });
      } finally { res.off('close', closed); }
    },
  }), 'dsh-aura: explicit local visual settings');
}
