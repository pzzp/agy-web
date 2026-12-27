import React from 'react';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore } from '@acp-components/core';
import { AcpContext } from '../context/AcpContext';
import { usePrompt } from './usePrompt';

function makeWrapper(getClient: (agentId: string) => null) {
  const ctxValue = {
    getClient,
    addAgent: vi.fn(),
    removeAgent: vi.fn(),
    reconnectAgent: vi.fn(),
  } as unknown as React.ContextType<typeof AcpContext>;
  return ({ children }: { children: React.ReactNode }) => (
    <AcpContext.Provider value={ctxValue}>{children}</AcpContext.Provider>
  );
}

describe('usePrompt disconnected failure propagation', () => {
  beforeEach(() => {
    acpStore.setState({
      agents: new Map(),
      workspaces: new Map(),
      activeSessionId: null,
      pendingAuth: null,
    });
  });

  it('rejects send and steer when the owning ACP client is unavailable', async () => {
    const { result } = renderHook(() => usePrompt('sess-missing'), {
      wrapper: makeWrapper(() => null),
    });

    await expect(
      result.current.send([{ type: 'text', text: 'hello', _meta: null, annotations: null }]),
    ).rejects.toThrow(/not connected/i);

    await expect(
      result.current.steer([{ type: 'text', text: 'hello', _meta: null, annotations: null }]),
    ).rejects.toThrow(/not connected/i);
  });
});
