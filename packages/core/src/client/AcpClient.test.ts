import { afterEach, describe, expect, it, vi } from 'vitest';
import * as v1 from '@agentclientprotocol/sdk/unstable';
import { AcpClient } from './AcpClient';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); });

describe('explicit agent protocol', () => {
  it('preserves an empty pagination cursor on the v1 wire', async () => {
    const outgoing = new TransformStream();
    const incoming = new TransformStream();
    const stream = { readable: outgoing.readable, writable: incoming.writable };
    const list = vi.fn(() => ({ sessions: [] }));
    const peer = v1.agent()
      .onRequest(v1.methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(v1.methods.agent.session.list, list)
      .connect(stream);
    const client = new AcpClient();
    cleanups.push(() => { client.disconnect(); peer.close(); });
    await client.connect({ type: 'custom', transport: {
      connect: async () => ({ readable: incoming.readable, writable: outgoing.writable }), disconnect: () => peer.close(),
    } }, 'v1');
    await client.initialize();
    await client.listSessions('', '/workspace');
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ cursor: '', cwd: '/workspace' }) }));
  });

  it('rejects missing protocol before creating a transport', async () => {
    const connect = vi.fn();
    const client = new AcpClient();
    // @ts-expect-error Untyped callers must also provide a protocol version.
    await expect(client.connect({ type: 'custom', transport: { connect, disconnect: vi.fn() } })).rejects.toThrow(/explicitly/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('retains an already-aborted signal and fires onClose cleanly after disconnect()', async () => {
    const outgoing = new TransformStream();
    const incoming = new TransformStream();
    const stream = { readable: outgoing.readable, writable: incoming.writable };
    const peer = v1.agent()
      .onRequest(v1.methods.agent.initialize, () => ({ protocolVersion: 1, agentInfo: { name: 'test', version: '1' } }))
      .connect(stream);
    const client = new AcpClient();
    const onClose = vi.fn();
    client.onClose(onClose);
    cleanups.push(() => { client.disconnect(); peer.close(); });

    await client.connect({
      type: 'custom',
      transport: {
        connect: async () => ({ readable: incoming.readable, writable: outgoing.writable }),
        disconnect: () => peer.close(),
      },
    }, 'v1');
    await client.initialize();

    expect(client.status).toBe('connected');
    expect(client.signal?.aborted).toBe(false);

    client.disconnect();

    expect(client.status).toBe('disconnected');
    expect(client.signal).toBeDefined();
    expect(client.signal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();

    // Calling disconnect() again is idempotent and preserves aborted signal.
    client.disconnect();
    expect(client.signal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('aborts in-flight initialize() on disconnect() without flipping status back to connected', async () => {
    const outgoing = new TransformStream();
    const incoming = new TransformStream();
    const stream = { readable: outgoing.readable, writable: incoming.writable };
    let resolveInit!: (res: { protocolVersion: number }) => void;
    let markReceived!: () => void;
    const initReceived = new Promise<void>((resolve) => { markReceived = resolve; });
    const peer = v1.agent()
      .onRequest(
        v1.methods.agent.initialize,
        () => new Promise<{ protocolVersion: number }>((resolve) => {
          resolveInit = resolve;
          markReceived();
        }),
      )
      .connect(stream);
    const client = new AcpClient();
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    cleanups.push(() => { client.disconnect(); peer.close(); });

    await client.connect({
      type: 'custom',
      transport: {
        connect: async () => ({ readable: incoming.readable, writable: outgoing.writable }),
        disconnect: () => { /* keep peer open briefly so late response can attempt to settle */ },
      },
    }, 'v1');

    const initPromise = client.initialize();
    const initExpect = expect(initPromise).rejects.toThrow();
    await initReceived;
    client.disconnect();
    resolveInit({ protocolVersion: 1 });

    await initExpect;
    expect(client.status).toBe('disconnected');
    expect(statuses.at(-1)).toBe('disconnected');
  });
});
