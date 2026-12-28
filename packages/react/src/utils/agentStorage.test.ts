import { describe, expect, it, vi } from 'vitest';
import { loadAgents, saveAgents } from './agentStorage';
import type { AgentConfig } from '@acp-components/core';

function storageWith(configs: unknown[]) {
  let value = JSON.stringify(configs);
  return {
    getItem: vi.fn(async () => value),
    setItem: vi.fn(async (_key: string, next: string) => { value = next; }),
    removeItem: vi.fn(async () => {}),
  };
}

describe('agent protocol persistence', () => {
  it('does not persist capabilities independently of host handlers', async () => {
    const storage = storageWith([]);
    const configureApp = vi.fn();
    const config = {
      id: 'host', name: 'Host Agent', protocol: 'v1' as const, transport: { type: 'websocket' as const, url: 'ws://localhost' },
      clientInfo: { name: 'host', version: '1' }, clientCapabilities: { fs: { readTextFile: true } },
      v1: { capabilities: { fs: { readTextFile: true } }, configureApp },
    };
    await saveAgents(storage, [config]);
    const [restored] = await loadAgents(storage);
    expect(restored).toEqual({ id: config.id, name: config.name, protocol: 'v1', transport: config.transport, clientInfo: config.clientInfo });
    expect(restored).not.toHaveProperty('v1');
    expect(restored).not.toHaveProperty('clientCapabilities');
    expect(config.v1.configureApp).toBe(configureApp);
  });

  it('cleans capabilities left in older caches without losing plain agent configurations', async () => {
    const storage = storageWith([
      { id: 'old', name: 'Old', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' },
        clientCapabilities: { terminal: true }, v1: { capabilities: { fs: { readTextFile: true } } } },
      { id: 'plain', name: 'Plain', protocol: 'v1', transport: { type: 'websocket', url: 'wss://localhost/acp' } },
    ]);
    const configs = await loadAgents(storage);
    expect(configs).toHaveLength(2);
    expect(configs[0]).not.toHaveProperty('v1');
    expect(configs[0]).not.toHaveProperty('clientCapabilities');
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(await loadAgents(storage)).toEqual(configs);
    expect(storage.setItem).toHaveBeenCalledOnce();
  });

  it('round-trips WebSocket agent configurations with clientInfo', async () => {
    const configs: AgentConfig[] = [
      { id: 'ws', name: 'WebSocket', protocol: 'v1', transport: { type: 'websocket', url: 'wss://localhost/acp' },
        clientInfo: { name: 'host', version: '1', title: null, _meta: { source: ['web', 1, true, null] } } },
    ];
    const storage = storageWith([]);
    await saveAgents(storage, configs);
    await expect(loadAgents(storage)).resolves.toEqual(configs);
  });

  it('skips malformed cached transports and client info without discarding valid neighbors', async () => {
    const base = { id: 'a', name: 'Agent', protocol: 'v1' };
    const valid = { ...base, transport: { type: 'websocket', url: 'ws://localhost' } };
    const badTransports = [
      { type: 'stdio', command: 'agent' },
      { type: 'http', url: 'https://localhost' },
      { type: 'websocket', url: 'https://localhost' },
      { type: 'websocket', url: 'not-a-url' },
      { type: 'custom', transport: {} },
    ];
    const storage = storageWith([
      ...badTransports.map((transport) => ({ ...base, transport })),
      { ...valid, clientInfo: { name: 'host' } }, { ...valid, clientInfo: { name: 'host', version: 3 } },
      { ...valid, clientInfo: { name: 'host', version: '1', title: 3 } },
      { ...valid, id: '' }, { ...valid, name: '  ' }, valid,
    ]);
    await expect(loadAgents(storage)).resolves.toEqual([valid]);
    expect(storage.setItem).toHaveBeenCalledOnce();
    await expect(loadAgents(storage)).resolves.toEqual([valid]);
    expect(storage.setItem).toHaveBeenCalledOnce();
  });

  it('restores only the first valid configuration for a duplicated agent ID', async () => {
    const base = { id: 'a', name: 'First', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' } };
    const storage = storageWith([{ ...base, transport: {} }, base, { ...base, name: 'Duplicate' }]);
    await expect(loadAgents(storage)).resolves.toEqual([base]);
    expect(storage.setItem).toHaveBeenCalledOnce();
  });

  it('projects nested connection fields instead of retaining runtime objects', async () => {
    const storage = storageWith([]);
    const config = { id: 'a', name: 'Agent', protocol: 'v1' as const,
      transport: { type: 'websocket' as const, url: 'ws://localhost', runtime: { ignored: true }, configure: () => {} },
      clientInfo: { name: 'host', version: '1', extra: { ignored: true } }, status: 'connected',
    };
    await saveAgents(storage, [config]);
    const expected = { id: 'a', name: 'Agent', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' }, clientInfo: { name: 'host', version: '1' } };
    await expect(loadAgents(storage)).resolves.toEqual([expected]);
    const legacy = storageWith([config]);
    await expect(loadAgents(legacy)).resolves.toEqual([expected]);
    expect(legacy.setItem).toHaveBeenCalledOnce();
  });

  it('does not overwrite existing storage when saving invalid or duplicate configurations', async () => {
    const valid: AgentConfig = { id: 'a', name: 'Agent', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' } };
    const storage = storageWith([valid]);
    await expect(saveAgents(storage, [{ ...valid, transport: { type: 'websocket', url: 'https://bad' } }])).rejects.toThrow(/Invalid agent/);
    await expect(saveAgents(storage, [valid, valid])).rejects.toThrow(/Duplicate agent/);
    expect(storage.setItem).not.toHaveBeenCalled();
    await expect(loadAgents(storage)).resolves.toEqual([valid]);
  });

  it('does not silently stringify non-JSON implementation metadata', async () => {
    const storage = storageWith([]);
    const config: AgentConfig = { id: 'a', name: 'Agent', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' },
      clientInfo: { name: 'host', version: '1', _meta: { callback: () => {}, value: NaN } } };
    await expect(saveAgents(storage, [config])).rejects.toThrow(/Invalid agent/);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('keeps custom transports out of storage without affecting ordinary agents', async () => {
    const storage = storageWith([]);
    const plain: AgentConfig = { id: 'plain', name: 'Plain', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost' } };
    const custom: AgentConfig = { id: 'custom', name: 'Custom', protocol: 'v1', transport: { type: 'custom', transport: {
      connect: vi.fn(), disconnect: vi.fn(),
    } } };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await saveAgents(storage, [custom, plain]);
      await expect(loadAgents(storage)).resolves.toEqual([plain]);
      expect(warning).toHaveBeenCalledOnce();
    } finally { warning.mockRestore(); }
  });

  it('does not rewrite malformed JSON or non-array storage', async () => {
    for (const raw of ['invalid json', '{}', 'null']) {
      const storage = storageWith([]);
      storage.getItem.mockResolvedValue(raw);
      await expect(loadAgents(storage)).resolves.toEqual([]);
      expect(storage.setItem).not.toHaveBeenCalled();
    }
  });

  it('migrates a legacy entry to explicit v1 once', async () => {
    const config = { id: 'old', name: 'Old', transport: { type: 'websocket', url: 'ws://localhost' } };
    const storage = storageWith([config]);
    await expect(loadAgents(storage)).resolves.toEqual([{ ...config, protocol: 'v1' }]);
    expect(storage.setItem).toHaveBeenCalledOnce();
    await loadAgents(storage);
    expect(storage.setItem).toHaveBeenCalledOnce();
  });

  it('does not guess a protocol for invalid versions', async () => {
    const config = { id: 'a', name: 'A', transport: { type: 'websocket', url: 'ws://localhost' } };
    const storage = storageWith(['auto', 'v2', 'v3', null, 2].map((protocol) => ({ ...config, protocol })));
    await expect(loadAgents(storage)).resolves.toEqual([]);
  });

  it('still loads migrated agents when storage cannot be written', async () => {
    const config = { id: 'old', name: 'Old', transport: { type: 'websocket', url: 'ws://localhost' } };
    const storage = storageWith([config]);
    storage.setItem.mockRejectedValue(new Error('read only'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(loadAgents(storage)).resolves.toEqual([{ ...config, protocol: 'v1' }]);
    } finally {
      warning.mockRestore();
    }
  });
});
