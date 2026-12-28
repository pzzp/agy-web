import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BrowserBridge,
  BrowserBridgeError,
  isBrowserExtensionOrigin,
} from '../dist/browserBridge.js';
import { isLoopbackDirect } from '../dist/routes/httpUtils.js';

test('BrowserBridge dispatches read-page RPC over pollAsync and resolves reply', async () => {
  const bridge = new BrowserBridge({ pollHoldMs: 5000, graceMs: 5000 });

  try {
    assert.equal(bridge.getStatus().connected, false);

    // Initial connect poll acknowledges immediately so popup flips to Connected right away
    const handshake = await bridge.pollAsync({
      clientId: 'ext-1',
      version: '0.1.0',
      enabled: true,
      allowedHosts: ['docs.example.com'],
      allowWrite: false,
    });
    assert.equal(handshake.ack, true);
    assert.deepEqual(handshake.requests, []);

    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.enabled, true);
    assert.deepEqual(status.allowedHosts, ['docs.example.com']);

    // Steady-state long-poll holds open and immediately receives the queued RPC
    const pollPromise = bridge.pollAsync({
      clientId: 'ext-1',
      version: '0.1.0',
      enabled: true,
      allowedHosts: ['docs.example.com'],
      allowWrite: false,
    });

    // Issue RPC from local agent
    const rpcPromise = bridge.request('read-page', { url: 'https://docs.example.com/wiki/abc' }, 5000);

    // Long-poll immediately receives the queued RPC
    const pollData = await pollPromise;
    assert.equal(pollData.requests.length, 1);
    const envelope = pollData.requests[0];
    assert.equal(envelope.action, 'read-page');
    assert.equal(envelope.params.url, 'https://docs.example.com/wiki/abc');

    // Extension posts reply
    const replyRes = bridge.handleReply({
      clientId: 'ext-1',
      id: envelope.id,
      ok: true,
      result: { title: 'Doc Title', content: '# Hello' },
    });
    assert.equal(replyRes.matched, true);

    const rpcResult = await rpcPromise;
    assert.deepEqual(rpcResult, { title: 'Doc Title', content: '# Hello' });
  } finally {
    bridge.shutdown();
  }
});

test('BrowserBridge rejects requests when offline, paused, or extension denies host', async () => {
  const bridge = new BrowserBridge({ pollHoldMs: 5000, graceMs: 5000 });

  try {
    await assert.rejects(
      () => bridge.request('fetch', { url: 'https://docs.example.com/' }, 2000),
      (err) => err instanceof BrowserBridgeError && err.code === 'BRIDGE_OFFLINE' && err.status === 503,
    );

    // Connect in paused state (immediate ack)
    await bridge.pollAsync({
      clientId: 'ext-1',
      enabled: false,
      allowedHosts: ['docs.example.com'],
    });

    await assert.rejects(
      () => bridge.request('fetch', { url: 'https://docs.example.com/' }, 2000),
      (err) => err instanceof BrowserBridgeError && err.code === 'BRIDGE_PAUSED' && err.status === 403,
    );

    // Settings change (enabled: false -> true) acknowledges immediately, then next poll holds
    const enableAck = await bridge.pollAsync({
      clientId: 'ext-1',
      enabled: true,
      allowedHosts: ['docs.example.com'],
    });
    assert.equal(enableAck.ack, true);

    const activePoll = bridge.pollAsync({
      clientId: 'ext-1',
      enabled: true,
      allowedHosts: ['docs.example.com'],
    });

    const rpcPromise = bridge.request('fetch', { url: 'https://example.com/' }, 5000);
    const expectRejected = assert.rejects(
      rpcPromise,
      (err) => err instanceof BrowserBridgeError && err.code === 'HOST_NOT_ALLOWED' && err.status === 403,
    );
    const pollData = await activePoll;
    bridge.handleReply({
      clientId: 'ext-1',
      id: pollData.requests[0].id,
      ok: false,
      code: 'HOST_NOT_ALLOWED',
      error: 'Not allowed',
    });

    await expectRejected;
  } finally {
    bridge.shutdown();
  }
});

test('pollAsync cancels cleanly when AbortSignal fires', async () => {
  const bridge = new BrowserBridge({ pollHoldMs: 5000, graceMs: 5000 });
  try {
    await bridge.pollAsync({ clientId: 'ext-1', enabled: true });
    const ac = new AbortController();
    const poll = bridge.pollAsync({ clientId: 'ext-1', enabled: true }, ac.signal);
    ac.abort();
    const res = await poll;
    assert.deepEqual(res, { requests: [] });
  } finally {
    bridge.shutdown();
  }
});

test('isLoopbackDirect and isBrowserExtensionOrigin enforce boundary contracts', () => {
  const makeReq = (headers = {}) => new Request('http://127.0.0.1:31004/api/browser-bridge/read-page', { headers });

  assert.equal(isLoopbackDirect(makeReq(), '127.0.0.1'), true);
  assert.equal(isLoopbackDirect(makeReq(), '::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackDirect(makeReq({ 'x-forwarded-for': '10.0.0.2' }), '127.0.0.1'), false);
  assert.equal(isLoopbackDirect(makeReq({ 'x-real-ip': '10.0.0.2' }), '127.0.0.1'), false);
  assert.equal(isLoopbackDirect(makeReq({ forwarded: 'for=10.0.0.2' }), '127.0.0.1'), false);
  assert.equal(isLoopbackDirect(makeReq({ origin: 'http://evil.example' }), '127.0.0.1'), false);
  assert.equal(isLoopbackDirect(makeReq(), '203.0.113.10'), false);

  assert.equal(isBrowserExtensionOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop'), true);
  assert.equal(isBrowserExtensionOrigin('moz-extension://1234-5678'), true);
  assert.equal(isBrowserExtensionOrigin('https://evil.example.com'), false);
  assert.equal(isBrowserExtensionOrigin(undefined), false);
});
