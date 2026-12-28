import { afterEach, describe, expect, it, vi } from 'vitest';
import * as v1 from '@agentclientprotocol/sdk/unstable';
import { ProtocolConnection } from './connection';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); });
const callbacks = () => ({ onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }) });

describe('explicit protocol connection', () => {
  it('creates the v1 adapter and fires onClose once', async () => {
    const onClose = vi.fn();
    const createStream = vi.fn(async () => {
      const outgoing = new TransformStream();
      const incoming = new TransformStream();
      const stream = { readable: outgoing.readable, writable: incoming.writable };
      const peer = v1.agent()
        .onRequest(v1.methods.agent.initialize, () => ({ protocolVersion: 1, agentInfo: { name: 'test', version: '1' } }))
        .connect(stream);
      cleanups.push(() => peer.close());
      return { readable: incoming.readable, writable: outgoing.writable };
    });
    const connection = new ProtocolConnection({ protocol: 'v1', createStream, ...callbacks(), onClose });
    cleanups.push(() => connection.close());
    await connection.connect();
    expect((await connection.initialize()).protocolVersion).toBe(1);
    expect(createStream).toHaveBeenCalledOnce();
    connection.close();
    connection.close();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not retry after v1 initialization errors', async () => {
    const createStream = vi.fn(async () => {
      let controller!: ReadableStreamDefaultController;
      return {
        readable: new ReadableStream({ start(value) { controller = value; } }),
        writable: new WritableStream({ write(message: { id: number }) {
          controller.enqueue({ jsonrpc: '2.0', id: message.id, error: {
            code: -32022, message: 'Unsupported protocol version', data: { requested: 1, supported: [1] },
          } });
        } }),
      };
    });
    const connection = new ProtocolConnection({ protocol: 'v1', createStream, ...callbacks() });
    cleanups.push(() => connection.close());
    await connection.connect();
    await expect(connection.initialize()).rejects.toMatchObject({ code: -32022 });
    expect(connection.version).toBe(1);
    expect(createStream).toHaveBeenCalledOnce();
  });

  it('rejects invalid or absent configuration before opening a transport', () => {
    for (const protocol of [undefined, null, 'auto', 'v2', 'v3']) {
      const createStream = vi.fn();
      // @ts-expect-error Exercise untyped host configuration.
      expect(() => new ProtocolConnection({ protocol, createStream, ...callbacks() })).toThrow(/explicitly/);
      expect(createStream).not.toHaveBeenCalled();
    }
  });

  it('forwards _acp/prompt_finished custom notification over v1 wire without Zod rejection', async () => {
    let controller!: ReadableStreamDefaultController;
    const onSessionEvent = vi.fn();
    const createStream = vi.fn(async () => ({
      readable: new ReadableStream({
        start(value) {
          controller = value;
        },
      }),
      writable: new WritableStream({
        write(message: { id?: number; method?: string }) {
          if (message.method === 'initialize' && message.id !== undefined) {
            controller.enqueue({
              jsonrpc: '2.0',
              id: message.id,
              result: { protocolVersion: 1, agentInfo: { name: 'bridge', version: '1' } },
            });
          }
        },
      }),
    }));
    const connection = new ProtocolConnection({
      protocol: 'v1',
      createStream,
      onSessionEvent,
      onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    });
    cleanups.push(() => connection.close());
    await connection.connect();
    await connection.initialize();

    controller.enqueue({
      jsonrpc: '2.0',
      method: '_acp/prompt_finished',
      params: { sessionId: 'sess-1', stopReason: 'end_turn' },
    });

    await vi.waitFor(() => {
      expect(onSessionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          update: {
            type: 'unhandled',
            name: '_acp_prompt_finished',
            data: { sessionId: 'sess-1', stopReason: 'end_turn' },
          },
        }),
      );
    });
  });

  it('forwards _acp/permission_resolved custom notification over v1 wire without Zod rejection', async () => {
    let controller!: ReadableStreamDefaultController;
    const onSessionEvent = vi.fn();
    const createStream = vi.fn(async () => ({
      readable: new ReadableStream({
        start(value) {
          controller = value;
        },
      }),
      writable: new WritableStream({
        write(message: { id?: number; method?: string }) {
          if (message.method === 'initialize' && message.id !== undefined) {
            controller.enqueue({
              jsonrpc: '2.0',
              id: message.id,
              result: { protocolVersion: 1, agentInfo: { name: 'bridge', version: '1' } },
            });
          }
        },
      }),
    }));
    const connection = new ProtocolConnection({
      protocol: 'v1',
      createStream,
      onSessionEvent,
      onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    });
    cleanups.push(() => connection.close());
    await connection.connect();
    await connection.initialize();

    controller.enqueue({
      jsonrpc: '2.0',
      method: '_acp/permission_resolved',
      params: { sessionId: 'sess-1', toolCallId: 'tc-42' },
    });

    await vi.waitFor(() => {
      expect(onSessionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          update: {
            type: 'unhandled',
            name: '_acp_permission_resolved',
            data: { sessionId: 'sess-1', toolCallId: 'tc-42' },
          },
        }),
      );
    });
  });
});
