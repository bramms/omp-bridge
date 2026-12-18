/** Private persistent Bun fetch transport. Python owns admission and SSE guards. */
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { timingSafeEqual } from 'node:crypto';

const TUNNEL_TARGET = 'opencode.ai:443';
const HEAD_LIMIT = 16 * 1024;
// Healthy WARP tinyproxies answered CONNECT in 25-49 ms (50 samples, 2026-12-18);
// a proxy silent this long is hung, well before the 30 s whole-request timer.
export const CONNECT_DEADLINE_MS = 10_000;

function readHead(socket) {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const done = (error, value) => {
      socket.off('data', onData); socket.off('end', onEnd); socket.off('close', onEnd); socket.off('error', onEnd);
      socket.pause();
      error ? reject(error) : resolve(value);
    };
    const onData = chunk => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf('\r\n\r\n');
      if (end >= 0) done(null, { head: data.subarray(0, end + 4), rest: data.subarray(end + 4) });
      else if (data.length > HEAD_LIMIT) done(new Error('head too large'));
    };
    const onEnd = () => done(new Error('closed before head'));
    socket.on('data', onData); socket.on('end', onEnd); socket.on('close', onEnd); socket.on('error', onEnd);
  });
}

// Bun's fetch returns a proxy's own CONNECT refusal (tinyproxy's "500 Unable to
// connect") as if it were Zen's HTTP answer. One loopback relay per request
// sees the proxy's CONNECT reply itself; TLS stays Bun's own, end to end.
export async function watchTunnel(proxyUrl, deadlineMs = CONNECT_DEADLINE_MS) {
  const proxy = new URL(proxyUrl);
  const host = proxy.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(proxy.port || 80);
  const watch = { failure: null, established: false, sockets: new Set() };
  let deadline = null;
  const fail = reason => {
    clearTimeout(deadline); watch.failure ??= reason;
    for (const socket of watch.sockets) socket.destroy();
  };
  const server = net.createServer(async client => {
    server.close();  // Exactly one tunnel per request.
    watch.sockets.add(client); client.on('error', () => {});
    try {
      const { head, rest } = await readHead(client);
      if (!head.toString('latin1').startsWith(`CONNECT ${TUNNEL_TARGET} HTTP/1.`)) { client.destroy(); return; }
      deadline = setTimeout(() => fail('hang'), deadlineMs);
      const upstream = net.connect({ host, port });
      watch.sockets.add(upstream); upstream.on('error', () => {});
      try { await once(upstream, 'connect'); } catch { fail('unreachable'); return; }
      upstream.write(head);
      let reply;
      try { reply = await readHead(upstream); } catch { fail('no-connect-reply'); return; }
      clearTimeout(deadline);
      if (watch.failure) return;
      const status = /^HTTP\/1\.[01] (\d{3})[ \r]/.exec(reply.head.toString('latin1'))?.[1];
      if (!status || !status.startsWith('2')) { fail(status ? `connect-${status}` : 'invalid-connect-reply'); return; }
      watch.established = true;
      client.write(reply.head); if (reply.rest.length) client.write(reply.rest);
      if (rest.length) upstream.write(rest);
      client.pipe(upstream); upstream.pipe(client);
      client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
    } catch { client.destroy(); }
  });
  server.on('error', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  watch.url = `http://127.0.0.1:${server.address().port}`;
  watch.close = () => { clearTimeout(deadline); server.close(); for (const socket of watch.sockets) socket.destroy(); };
  return watch;
}

function proxyFailure(res, reason) {
  if (res.headersSent || res.destroyed) return;
  // Only this transport sets the header; upstream headers are filtered below.
  res.writeHead(502, { 'content-type': 'application/json', 'x-omp-zen-proxy-failure': reason });
  res.end(JSON.stringify({ error: { code: 'ZenProxyConnectFailed',
    message: `The WARP proxy refused the tunnel (${reason}); the request never reached Zen.` } }));
}

export function createTransportServer(secret, upstreamFetch = fetch, { connectDeadlineMs = CONNECT_DEADLINE_MS } = {}) {
if (typeof secret !== 'string' || secret.length < 32) throw new Error('Invalid local token');
const token = Buffer.from(`Bearer ${secret}`);
const active = new Set();
const paths = new Set(['/inference/openai/v1/chat/completions', '/inference/openai/v1/responses', '/inference/anthropic/v1/messages']);
const server = http.createServer(async (req, res) => {
  const given = Buffer.from(req.headers.authorization || '');
  if (req.method !== 'POST' || req.url !== '/request' || req.headers.origin
      || given.length !== token.length || !timingSafeEqual(given, token)
      || req.headers.host !== `127.0.0.1:${server.address().port}`) {
    res.writeHead(403).end(); return;
  }
  const controller = new AbortController();
  active.add(controller);
  let timer = setTimeout(() => controller.abort(), 30_000);
  let tunnel = null;
  const abort = () => controller.abort();
  req.on('aborted', abort);
  res.on('close', () => { if (!res.writableFinished) abort(); });
  try {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) throw new Error('Body too large');
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString());
    const headers = new Headers(value.headers);
    if (!paths.has(value.path) || typeof value.body !== 'string'
        || headers.get('authorization') !== 'Bearer public') throw new Error('Invalid upstream request');
    if (value.proxy !== null) {
      const proxy = new URL(value.proxy);
      if (proxy.protocol !== 'http:' || proxy.username || proxy.password
          || proxy.pathname !== '/' || proxy.search || proxy.hash) throw new Error('Invalid proxy');
      tunnel = await watchTunnel(value.proxy, connectDeadlineMs);
    }
    // The private transport token never becomes an upstream header. Redirects
    // and POST replays are not allowed; no inherited proxy environment is used.
    let upstream;
    try {
      upstream = await upstreamFetch(`https://opencode.ai${value.path}`, {
        method: 'POST', headers, body: value.body, redirect: 'error',
        proxy: tunnel?.url, signal: controller.signal, keepalive: false,
      });
    } catch (error) {
      // Bun reaches Zen only through the relay: without a 2xx CONNECT reply
      // nothing was sent upstream, so the route may safely be failed over.
      if (tunnel && (tunnel.failure || !tunnel.established)) {
        proxyFailure(res, tunnel.failure ?? 'no-tunnel'); return;
      }
      throw error;
    }
    clearTimeout(timer);
    if (tunnel?.failure) {
      await upstream.body?.cancel().catch(() => {});
      proxyFailure(res, tunnel.failure); return;
    }
    const output = {};
    for (const name of ['content-type', 'retry-after', 'cache-control']) {
      if (upstream.headers.has(name)) output[name] = upstream.headers.get(name);
    }
    res.writeHead(upstream.status, output);
    timer = setTimeout(abort, 120_000);
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        clearTimeout(timer); timer = setTimeout(abort, 120_000);
        if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
      }
    }
    res.end();
  } catch {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'BunTransportError', message: 'Zen transport failed; no automatic replay.' } }));
    } else res.destroy();
  } finally {
    clearTimeout(timer); active.delete(controller); controller.abort(); tunnel?.close();
  }
});
return server;
}

if (import.meta.main) {
  const input = JSON.parse(await Bun.stdin.text());
  const server = createTransportServer(input.token);
  server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port, bun: Bun.version })));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
