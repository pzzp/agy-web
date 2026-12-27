import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  BrowserBridge,
  BrowserBridgeError,
  isBrowserExtensionOrigin,
  isLoopbackDirectRequest,
} from '../dist/browserBridge.js';

function startTestServer(bridge) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {};
    if (req.url === '/poll') {
      bridge.handlePoll(req, res, body);
      return;
    }
    if (req.url === '/reply') {
      const r = bridge.handleReply(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('BrowserBridge dispatches read-page RPC over long-poll and resolves reply', async () => {
  const bridge = new BrowserBridge({ pollHoldMs: 5000, graceMs: 5000 });
  const { server, baseUrl } = await startTestServer(bridge);

  try {
    assert.equal(bridge.getStatus().connected, false);

    // Initial connect poll acknowledges immediately so popup flips to Connected right away
    const handshake = await fetch(`${baseUrl}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'ext-1',
        version: '0.1.0',
        enabled: true,
        allowedHosts: ['docs.example.com'],
        allowWrite: false,
      }),
    }).then((r) => r.json());
    assert.equal(handshake.ack, true);
    assert.deepEqual(handshake.requests, []);

    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.enabled, true);
    assert.deepEqual(status.allowedHosts, ['docs.example.com']);

    // Steady-state long-poll holds open and immediately receives the queued RPC
    const pollPromise = fetch(`${baseUrl}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'ext-1',
        version: '0.1.0',
        enabled: true,
        allowedHosts: ['docs.example.com'],
        allowWrite: false,
      }),
    }).then((r) => r.json());

    await new Promise((r) => setTimeout(r, 40));

    // Issue RPC from local agent
    const rpcPromise = bridge.request('read-page', { url: 'https://docs.example.com/wiki/abc' }, 5000);

    // Long-poll immediately receives the queued RPC
    const pollData = await pollPromise;
    assert.equal(pollData.requests.length, 1);
    const envelope = pollData.requests[0];
    assert.equal(envelope.action, 'read-page');
    assert.equal(envelope.params.url, 'https://docs.example.com/wiki/abc');

    // Extension posts reply
    const replyRes = await fetch(`${baseUrl}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'ext-1',
        id: envelope.id,
        ok: true,
        result: { title: 'Doc Title', content: '# Hello' },
      }),
    }).then((r) => r.json());
    assert.equal(replyRes.matched, true);

    const rpcResult = await rpcPromise;
    assert.deepEqual(rpcResult, { title: 'Doc Title', content: '# Hello' });
  } finally {
    bridge.shutdown();
    server.close();
  }
});

test('BrowserBridge rejects requests when offline, paused, or extension denies host', async () => {
  const bridge = new BrowserBridge({ pollHoldMs: 5000, graceMs: 5000 });
  const { server, baseUrl } = await startTestServer(bridge);

  try {
    await assert.rejects(
      () => bridge.request('fetch', { url: 'https://docs.example.com/' }, 2000),
      (err) => err instanceof BrowserBridgeError && err.code === 'BRIDGE_OFFLINE' && err.status === 503,
    );

    // Connect in paused state (immediate ack)
    await fetch(`${baseUrl}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'ext-1', enabled: false, allowedHosts: ['docs.example.com'] }),
    });

    await assert.rejects(
      () => bridge.request('fetch', { url: 'https://docs.example.com/' }, 2000),
      (err) => err instanceof BrowserBridgeError && err.code === 'BRIDGE_PAUSED' && err.status === 403,
    );

    // Settings change (enabled: false -> true) acknowledges immediately, then next poll holds
    const enableAck = await fetch(`${baseUrl}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'ext-1', enabled: true, allowedHosts: ['docs.example.com'] }),
    }).then((r) => r.json());
    assert.equal(enableAck.ack, true);

    const activePoll = fetch(`${baseUrl}/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'ext-1', enabled: true, allowedHosts: ['docs.example.com'] }),
    }).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 40));

    const rpcPromise = bridge.request('fetch', { url: 'https://example.com/' }, 5000);
    const expectRejected = assert.rejects(
      rpcPromise,
      (err) => err instanceof BrowserBridgeError && err.code === 'HOST_NOT_ALLOWED' && err.status === 403,
    );
    const pollData = await activePoll;
    await fetch(`${baseUrl}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'ext-1',
        id: pollData.requests[0].id,
        ok: false,
        code: 'HOST_NOT_ALLOWED',
        error: 'Not allowed',
      }),
    });

    await expectRejected;
  } finally {
    bridge.shutdown();
    server.close();
  }
});

test('isLoopbackDirectRequest and isBrowserExtensionOrigin enforce boundary contracts', () => {
  assert.equal(isLoopbackDirectRequest({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(isLoopbackDirectRequest({ headers: {}, socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(
    isLoopbackDirectRequest({
      headers: { 'x-forwarded-for': '10.0.0.2' },
      socket: { remoteAddress: '127.0.0.1' },
    }),
    false,
  );
  assert.equal(
    isLoopbackDirectRequest({
      headers: { 'x-real-ip': '10.0.0.2' },
      socket: { remoteAddress: '127.0.0.1' },
    }),
    false,
  );
  assert.equal(isLoopbackDirectRequest({ headers: {}, socket: { remoteAddress: '203.0.113.10' } }), false);

  assert.equal(isBrowserExtensionOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop'), true);
  assert.equal(isBrowserExtensionOrigin('moz-extension://1234-5678'), true);
  assert.equal(isBrowserExtensionOrigin('https://evil.example.com'), false);
  assert.equal(isBrowserExtensionOrigin(undefined), false);
});
