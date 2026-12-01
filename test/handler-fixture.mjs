import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
// Exercise the actual Node HTTP handler contract, including disconnect cancellation.
export const requestHandler = handler => request => new Promise((resolve, reject) => {
  const url = new URL(request.url);
  const req = request.body ? Readable.fromWeb(request.body) : Readable.from([]);
  Object.assign(req, { method: request.method, url: url.pathname + url.search, headers: { host: url.host, ...Object.fromEntries(request.headers) } });
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; res.headersSent = true; };
  res.end = body => resolve(new Response(body, { status: res.status || 200, headers: res.headers }));
  request.signal.addEventListener('abort', () => res.emit('close'), { once: true });
  const result = handler(req, res);
  if (request.signal.aborted) res.emit('close');
  Promise.resolve(result).catch(reject);
});
