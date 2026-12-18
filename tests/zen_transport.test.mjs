import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createTransportServer } from '../zen_transport.mjs';

const token = 'local-test-token-'.repeat(3);
const body = { path: '/inference/openai/v1/chat/completions', headers: { Authorization: 'Bearer public', 'User-Agent': 'opencode/latest/2.2.6/cli' }, body: '{"model":"demo-free","stream":true}', proxy: null };
async function fixture(fn, fetchImpl, options) {
  const server = createTransportServer(token, fetchImpl, options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (value = body, headers = {}) => fetch(base + '/request', { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value) });
  try { await fn(request, base); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('relays SSE incrementally, preserves upstream status and keeps private auth local', async () => {
  let release;
  const later = new Promise(resolve => { release = resolve; });
  await fixture(async request => {
    const response = await request();
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /first/);
    release();
    let rest = ''; while (true) { const next = await reader.read(); if (next.done) break; rest += new TextDecoder().decode(next.value); }
    assert.match(rest, /DONE/);
  }, async (url, options) => {
    assert.equal(url, 'https://opencode.ai/inference/openai/v1/chat/completions');
    assert.equal(options.headers.get('authorization'), 'Bearer public');
    assert.ok(!JSON.stringify(options).includes(token));
    assert.equal(options.body, body.body);
    assert.equal(options.redirect, 'error');
    return new Response(new ReadableStream({ async start(c) {
      c.enqueue(new TextEncoder().encode('data: first\n\n'));
      await later; c.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); c.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
});

test('denied inputs never reach upstream', async () => {
  let calls = 0;
  await fixture(async (request, base) => {
    for (const headers of [{ Authorization: 'Bearer wrong' }, { Origin: 'https://evil.invalid' }])
      assert.equal((await request(body, headers)).status, 403);
    assert.equal((await fetch(base + '/request')).status, 403);
    for (const value of [{ ...body, path: '/zen/go/v1/chat/completions' },
      { ...body, path: 'https://evil.invalid/' }, { ...body, headers: { Authorization: 'Bearer paid-key' } },
      { ...body, proxy: 'http://user:password@localhost:80' }, { ...body, proxy: 'https://localhost:80' }]) {
      const response = await request(value); assert.equal(response.status, 502); await response.text();
    }
    assert.equal(calls, 0);
  }, async () => { calls++; return new Response('unexpected'); });
});

test('preserves 429 and Retry-After without retrying or changing model', async () => {
  let calls = 0;
  await fixture(async request => {
    const response = await request({ ...body, proxy: 'http://127.0.0.1:18090' });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '19000');
    assert.match(await response.text(), /FreeUsageLimitError/);
    assert.equal(calls, 1);
  }, async (url, options) => {
    calls++; assert.match(options.proxy, /^http:\/\/127\.0\.0\.1:\d+$/);  // the CONNECT relay
    return Response.json({ error: { type: 'FreeUsageLimitError' } }, { status: 429, headers: { 'Retry-After': '19000' } });
  });
});

test('client cancellation aborts the upstream request', async () => {
  let upstreamSignal; let signalAborted;
  const aborted = new Promise(resolve => { signalAborted = resolve; });
  await fixture(async request => {
    const response = await request(); const reader = response.body.getReader();
    await reader.read(); await reader.cancel();
    await Promise.race([aborted, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream not cancelled')), 2000))]);
    assert.equal(upstreamSignal.aborted, true);
  }, async (url, options) => {
    upstreamSignal = options.signal;
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('data: start\n\n'));
      options.signal.addEventListener('abort', () => { c.error(new Error('aborted')); signalAborted(); }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
});

const TINYPROXY_500 = 'HTTP/1.0 500 Unable to connect\r\nServer: tinyproxy/1.11.0\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n'
  + '<html><head><title>500 Unable to connect</title></head><body><h1>Unable to connect</h1>'
  + '<p>Tinyproxy was unable to connect to the remote web server.</p><hr /><p><em>Generated by tinyproxy version 1.11.0.</em></p></body></html>\n';

function readUntil(socket, marker) {
  return new Promise((resolve, reject) => {
    let data = '';
    const onData = chunk => { data += chunk; if (data.includes(marker)) { cleanup(); resolve(data); } };
    const onEnd = () => { cleanup(); reject(new TypeError('fetch failed')); };
    const cleanup = () => { socket.off('data', onData); socket.off('close', onEnd); socket.off('error', onEnd); };
    socket.setEncoding('latin1'); socket.on('data', onData); socket.on('close', onEnd); socket.on('error', onEnd);
  });
}

// A loopback HTTP proxy: `reply` answers CONNECT (null: accept and never answer);
// after a 200 it answers "ping" with "pong".
async function fakeProxy(reply) {
  const connects = []; const sockets = new Set();
  const server = net.createServer(async socket => {
    sockets.add(socket); socket.on('error', () => {});
    const head = await readUntil(socket, '\r\n\r\n').catch(() => null);
    if (head === null) return;
    connects.push(head.split('\r\n', 1)[0]);
    if (reply === null) return;
    socket.write(reply);
    if (!reply.startsWith('HTTP/1.1 200')) { socket.end(); return; }
    if ((await readUntil(socket, 'ping').catch(() => null)) !== null) socket.write('pong');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, connects,
    close: () => { server.close(); for (const socket of sockets) socket.destroy(); } };
}

// Bun's fetch semantics, observed with Bun 1.3.14: a refused CONNECT becomes the "response".
async function bunLikeFetch(url, options, originStatus) {
  const proxy = new URL(options.proxy);
  const socket = net.connect(Number(proxy.port), proxy.hostname);
  options.signal?.addEventListener('abort', () => socket.destroy(), { once: true });
  try {
    await once(socket, 'connect');
    socket.write('CONNECT opencode.ai:443 HTTP/1.1\r\nHost: opencode.ai:443\r\nProxy-Connection: Keep-Alive\r\n\r\n');
    const head = await readUntil(socket, '\r\n\r\n');
    const status = Number(head.split(' ')[1]);
    if (status !== 200) return new Response(head.split('\r\n\r\n')[1], { status, headers: { 'Content-Type': 'text/html' } });
    socket.write('ping');
    assert.match(await readUntil(socket, 'pong'), /pong/);  // the tunnel relays both ways
    return Response.json({ error: { type: 'server_error', message: 'genuine Zen 500' } }, { status: originStatus });
  } finally { socket.destroy(); }
}

test('a proxy that refuses CONNECT is reported as a proxy failure, never as a Zen answer', async () => {
  const proxy = await fakeProxy(TINYPROXY_500);
  try {
    await fixture(async request => {
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'connect-500');
      assert.match(await response.text(), /ZenProxyConnectFailed/);
      assert.deepEqual(proxy.connects, ['CONNECT opencode.ai:443 HTTP/1.1']);
    }, (url, options) => bunLikeFetch(url, options, 200));
  } finally { proxy.close(); }
});

test('an unreachable proxy is a proxy failure', async () => {
  const unused = net.createServer(); unused.listen(0, '127.0.0.1'); await once(unused, 'listening');
  const url = `http://127.0.0.1:${unused.address().port}`; unused.close(); await once(unused, 'close');
  await fixture(async request => {
    const response = await request({ ...body, proxy: url });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'unreachable');
    await response.text();
  }, (u, options) => bunLikeFetch(u, options, 200));
});

test('a genuine Zen 500 through an open tunnel keeps its status and is not a proxy failure', async () => {
  const proxy = await fakeProxy('HTTP/1.1 200 Connection established\r\n\r\n');
  try {
    await fixture(async request => {
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 500);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), null);
      assert.match(await response.text(), /genuine Zen 500/);
      assert.equal(proxy.connects.length, 1);
    }, (url, options) => bunLikeFetch(url, options, 500));
  } finally { proxy.close(); }
});

test('real Bun fetch: tinyproxy "500 Unable to connect" becomes a proxy failure', { skip: !globalThis.Bun && 'needs Bun' }, async () => {
  const proxy = await fakeProxy(TINYPROXY_500);
  try {
    await fixture(async request => {
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'connect-500');
      await response.text();
      assert.equal(proxy.connects.length, 1);
    });
  } finally { proxy.close(); }
});

test('a proxy that accepts but never answers CONNECT is a proxy hang, reported before the request timer', async () => {
  const proxy = await fakeProxy(null);
  try {
    await fixture(async request => {
      const started = Date.now();
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'hang');
      await response.text();
      assert.ok(Date.now() - started < 5000);
      assert.deepEqual(proxy.connects, ['CONNECT opencode.ai:443 HTTP/1.1']);
    }, (url, options) => bunLikeFetch(url, options, 200), { connectDeadlineMs: 300 });
  } finally { proxy.close(); }
});

test('a fetch that fails before any tunnel opened is a proxy failure', async () => {
  await fixture(async request => {
    const response = await request({ ...body, proxy: 'http://127.0.0.1:18090' });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'no-tunnel');
    await response.text();
  }, async () => { throw new TypeError('fetch failed'); });
});

test('a failure after the tunnel opened is not a proxy failure: Zen may have the request', async () => {
  const proxy = await fakeProxy('HTTP/1.1 200 Connection established\r\n\r\n');
  try {
    await fixture(async request => {
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), null);
      assert.match(await response.text(), /BunTransportError/);
    }, async (url, options) => { await bunLikeFetch(url, options, 200); throw new TypeError('stalled after tunnel'); });
  } finally { proxy.close(); }
});

test('real Bun fetch: a hung proxy becomes a proxy failure after the CONNECT deadline', { skip: !globalThis.Bun && 'needs Bun' }, async () => {
  const proxy = await fakeProxy(null);
  try {
    await fixture(async request => {
      const response = await request({ ...body, proxy: proxy.url });
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('x-omp-zen-proxy-failure'), 'hang');
      await response.text();
    }, undefined, { connectDeadlineMs: 300 });
  } finally { proxy.close(); }
});
