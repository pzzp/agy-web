import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerWebSocket } from 'bun';
import { BunBridgeSocket } from '../src/bunSocket.js';

interface MockSocketOptions {
  /** Maximum buffered bytes before `send()` returns 0 (dropped), matching Bun/uWS semantics. */
  backpressureLimit?: number;
  /** Bytes accepted immediately (`> 0`) when buffer is empty before switching to `-1`. */
  immediateLimit?: number;
  /** Optional hook invoked before normal mock send (e.g. to inject a throw). */
  onSend?: (payload: string | Uint8Array) => void;
  /** When true, `raw.close()` throws instead of closing cleanly. */
  throwOnClose?: boolean;
}

function createMockServerWebSocket(opts: MockSocketOptions = {}) {
  const backpressureLimit = opts.backpressureLimit ?? 16 * 1024 * 1024;
  const immediateLimit = opts.immediateLimit ?? 0;

  let readyState = 1;
  let bufferedAmount = 0;
  const delivered: Array<string | Uint8Array> = [];
  const closeCalls: Array<{ code?: number; reason?: string }> = [];

  const raw: ServerWebSocket<unknown> = {
    data: undefined,
    get readyState() {
      return readyState;
    },
    getBufferedAmount() {
      return bufferedAmount;
    },
    send(data: string | ArrayBuffer | ArrayBufferView): number {
      if (readyState !== 1) return 0;
      const payload =
        typeof data === 'string'
          ? data
          : data instanceof Uint8Array
            ? data
            : new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer);
      opts.onSend?.(payload);
      const bytes =
        typeof payload === 'string' ? Buffer.byteLength(payload, 'utf-8') : payload.byteLength;
      // Match Bun 1.5.0 / uWebSockets semantics:
      // - If already at/above backpressureLimit (or frame overflows non-empty buffer): return 0 (drop), even for empty frames.
      // - Empty frame on empty buffer: delivers immediately and returns 0.
      // - Empty frame on non-empty buffer below limit: buffers 2B header and returns -1.
      const wireBytes = bytes === 0 ? 2 : bytes;
      if (bufferedAmount >= backpressureLimit || bufferedAmount + wireBytes > backpressureLimit) {
        return 0;
      }
      delivered.push(payload);
      if (bufferedAmount === 0 && bytes <= immediateLimit) {
        return bytes;
      }
      bufferedAmount += wireBytes;
      return -1;
    },
    close(code?: number, reason?: string) {
      closeCalls.push({ code, reason });
      readyState = 3;
      if (opts.throwOnClose) {
        throw new Error('simulated close failure');
      }
    },
  };

  return {
    raw,
    delivered,
    closeCalls,
    drainBytes(amount: number) {
      bufferedAmount = Math.max(0, bufferedAmount - amount);
    },
    drainAll() {
      bufferedAmount = 0;
    },
    setReadyState(state: number) {
      readyState = state;
    },
  };
}

describe('BunBridgeSocket', () => {
  it('preserves strict FIFO delivery when backpressure triggers queueing and drain resumes', () => {
    const mock = createMockServerWebSocket({
      immediateLimit: 0,
      backpressureLimit: 1024 * 1024, // 1 MiB
    });
    const socket = new BunBridgeSocket(mock.raw);
    const errors: unknown[] = [];
    socket.on('error', (err) => errors.push(err));

    const chunk = 'x'.repeat(256 * 1024); // 256 KiB each
    const expected: string[] = [];
    for (let i = 0; i < 20; i++) {
      const msg = `${i}:${chunk}`;
      expected.push(msg);
      socket.send(msg);
    }

    assert.ok(mock.delivered.length < expected.length);
    assert.equal(errors.length, 0);

    for (let step = 0; step < 30 && mock.delivered.length < expected.length; step++) {
      mock.drainBytes(512 * 1024);
      socket.emitDrain();
    }

    assert.deepEqual(mock.delivered, expected);
    assert.equal(errors.length, 0);
    assert.equal(mock.closeCalls.length, 0);
  });

  it('delivers empty text and binary payloads both on empty buffer and under full backpressure', () => {
    const mock = createMockServerWebSocket({
      immediateLimit: 1024,
      backpressureLimit: 1024 * 1024, // 1 MiB (< 2 MiB high-water)
    });
    const socket = new BunBridgeSocket(mock.raw);
    const errors: unknown[] = [];
    socket.on('error', (err) => errors.push(err));

    // Empty buffer: empty frames deliver immediately without error
    socket.send('');
    socket.send(new Uint8Array(0));
    assert.equal(mock.delivered.length, 2);

    // Fill socket buffer to backpressureLimit (1 MiB, still below 2 MiB high-water)
    socket.send('a'.repeat(1024 * 1024));
    assert.equal(mock.raw.getBufferedAmount(), 1024 * 1024);

    // Sending empty frames while buffer is full returns 0 from Bun and must enqueue rather than drop
    socket.send('');
    socket.send(new Uint8Array(0));
    socket.send('after-empty');
    assert.equal(mock.delivered.length, 3);

    // Drain buffer and verify all queued frames (including empty ones) flush in FIFO order
    mock.drainAll();
    socket.emitDrain();

    assert.equal(errors.length, 0);
    assert.equal(mock.closeCalls.length, 0);
    assert.equal(mock.delivered.length, 6);
    assert.equal(mock.delivered[3], '');
    assert.ok(mock.delivered[4] instanceof Uint8Array);
    assert.equal((mock.delivered[4] as Uint8Array).byteLength, 0);
    assert.equal(mock.delivered[5], 'after-empty');
  });

  it('errors and closes when a single frame exceeds backpressureLimit on an empty buffer', () => {
    const mock = createMockServerWebSocket({
      backpressureLimit: 1024,
    });
    const socket = new BunBridgeSocket(mock.raw);
    const events: string[] = [];
    let readyStateInError = -1;
    socket.on('error', () => {
      events.push('error');
      readyStateInError = socket.readyState;
      // Re-entrant send during error handler must be ignored
      socket.send('reentrant');
    });
    socket.on('close', () => events.push('close'));

    socket.send('a'.repeat(2048));

    assert.equal(readyStateInError, 3);
    assert.deepEqual(events, ['error']);
    assert.equal(mock.closeCalls.length, 1);
    assert.equal(mock.closeCalls[0]?.code, 1011);
    assert.equal(mock.delivered.length, 0);
    assert.equal(socket.readyState, 3);
  });

  it('closes cleanly even if raw.send throws during send or emitDrain or error listener throws', () => {
    // 1. Throw inside direct send() + throwing error listener still closes underlying socket
    const mock1 = createMockServerWebSocket({
      onSend() {
        throw new Error('direct send boom');
      },
    });
    const sock1 = new BunBridgeSocket(mock1.raw);
    sock1.on('error', () => {
      throw new Error('listener boom');
    });
    assert.throws(() => sock1.send('hello'), /listener boom/);
    assert.equal(mock1.closeCalls.length, 1);
    assert.equal(mock1.closeCalls[0]?.code, 1011);
    assert.equal(sock1.readyState, 3);

    // 2. Throw inside emitDrain() closes socket and emits fallback close if raw.close() also throws
    let failNow = false;
    const mock2 = createMockServerWebSocket({
      backpressureLimit: 1024,
      throwOnClose: true,
      onSend() {
        if (failNow) throw new Error('drain send boom');
      },
    });
    const sock2 = new BunBridgeSocket(mock2.raw);
    const order: string[] = [];
    sock2.on('error', () => order.push('error'));
    sock2.on('close', () => order.push('close'));

    sock2.send('a'.repeat(1024));
    sock2.send('b'.repeat(512)); // queued
    mock2.drainAll();
    failNow = true;
    sock2.emitDrain();

    assert.deepEqual(order, ['error', 'close']);
    assert.equal(mock2.closeCalls.length, 1);
    assert.equal(mock2.closeCalls[0]?.code, 1011);
    assert.equal(sock2.readyState, 3);
  });

  it('errors and closes when outbound queue overflows for an unresponsive peer', () => {
    const mock = createMockServerWebSocket({
      immediateLimit: 0,
      backpressureLimit: 4 * 1024 * 1024,
    });
    const socket = new BunBridgeSocket(mock.raw);
    const errors: unknown[] = [];
    socket.on('error', (err) => errors.push(err));

    const mb = 'z'.repeat(1024 * 1024);
    for (let i = 0; i < 140; i++) {
      socket.send(mb);
    }

    assert.equal(errors.length, 1);
    assert.equal(mock.closeCalls.length, 1);
    assert.equal(mock.closeCalls[0]?.code, 1011);
    assert.equal(socket.readyState, 3);
  });

  it('discards queued frames on close and emits close listener only once', () => {
    const mock = createMockServerWebSocket({
      immediateLimit: 0,
      backpressureLimit: 1024,
    });
    const socket = new BunBridgeSocket(mock.raw);
    let closeCount = 0;
    socket.on('close', () => closeCount++);

    socket.send('a'.repeat(512));
    socket.send('b'.repeat(1024)); // queued
    socket.close(1000, 'done');
    socket.emitClose();
    socket.emitClose();

    mock.drainAll();
    socket.emitDrain();

    assert.equal(closeCount, 1);
    assert.equal(mock.delivered.length, 1);
  });

  it('delivers 30 MiB burst including empty frames without drops over real Bun WebSocket', async () => {
    for (const deflate of [false, true]) {
      const errors: unknown[] = [];
      let drainCount = 0;

      const server = Bun.serve<{ adapter?: BunBridgeSocket }>({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: {} })) return undefined;
          return new Response('ok');
        },
        websocket: {
          perMessageDeflate: deflate,
          maxPayloadLength: 64 * 1024 * 1024,
          backpressureLimit: 1024 * 1024, // intentionally below 2 MiB high-water to exercise both paths
          open(ws) {
            const adapter = new BunBridgeSocket(ws);
            ws.data.adapter = adapter;
            adapter.on('error', (err) => errors.push(err));
            const payload = 'm'.repeat(200_000);
            for (let i = 0; i < 150; i++) {
              adapter.send(JSON.stringify({ seq: i, payload }));
              if (i === 10 || i === 50) {
                adapter.send('');
              }
            }
            adapter.send(JSON.stringify({ seq: 150, done: true }));
          },
          drain(ws) {
            drainCount++;
            ws.data.adapter?.emitDrain();
          },
          close(ws) {
            ws.data.adapter?.emitClose();
          },
        },
      });

      const received: number[] = [];
      let emptyFrames = 0;
      try {
        await new Promise<void>((resolve, reject) => {
          const client = new WebSocket(`ws://127.0.0.1:${server.port}/`);
          const timer = setTimeout(
            () => reject(new Error(`timeout (deflate=${deflate}, rx=${received.length})`)),
            20_000,
          );
          client.onmessage = (ev) => {
            const text = String(ev.data);
            if (text === '') {
              emptyFrames++;
              return;
            }
            const msg = JSON.parse(text) as { seq: number; done?: boolean };
            received.push(msg.seq);
            const until = performance.now() + 2;
            while (performance.now() < until) {}
            if (msg.done) {
              clearTimeout(timer);
              client.close();
              resolve();
            }
          };
          client.onerror = (err) => {
            clearTimeout(timer);
            reject(err);
          };
        });
      } finally {
        server.stop(true);
      }

      assert.equal(errors.length, 0, `unexpected errors for deflate=${deflate}`);
      assert.ok(drainCount > 0, `expected drain backpressure for deflate=${deflate}`);
      assert.equal(emptyFrames, 2, `empty frame dropped for deflate=${deflate}`);
      assert.equal(received.length, 151, `frame count mismatch for deflate=${deflate}`);
      assert.ok(
        received.every((seq, idx) => seq === idx),
        `out-of-order frames for deflate=${deflate}`,
      );
    }
  });
});
