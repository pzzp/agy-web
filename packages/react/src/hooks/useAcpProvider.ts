import { useEffect, useRef, useState, useCallback } from 'react';
import { useStore } from 'zustand/react';
import { useShallow } from 'zustand/shallow';
import { createAcpProvider, acpStore } from '@acp-components/core';
import type { MultiAgentProviderOptions, MultiAgentProviderInstance, AgentConfig, ReconnectAgentOptions } from '@acp-components/core';
import { usePlatform } from '../context/PlatformContext';
import { createAcpHost } from '../utils/acpHost';

export function useAcpProvider(options: MultiAgentProviderOptions) {
  const providerRef = useRef<MultiAgentProviderInstance | null>(null);
  const [ready, setReady] = useState(false);

  const platform = usePlatform();

  if (!providerRef.current) {
    providerRef.current = createAcpProvider(options, createAcpHost(platform));
  }

  useEffect(() => {
    const provider = providerRef.current!;
    const unsub = provider.subscribe(() => {
      setReady(provider.ready);
    });
    if (provider.ready) {
      setReady(true);
    }
    // Subscribe only — do NOT `provider.destroy()` on cleanup. The provider is
    // a singleton pinned by `providerRef`: destroying it on unmount (which
    // React 18 StrictMode triggers as mount→unmount→mount in dev) would tear
    // down every agent connection, and because the ref is NOT cleared, the
    // remount would reuse the destroyed instance — leaving `getClient` dead and
    // `ready` stale with no way to reconnect short of a full reload.
    return () => {
      unsub();
    };
  }, []);

  const agents = useStore(acpStore, useShallow((s) => Array.from(s.agents.values())));

  const getClient = useCallback((agentId: string) => {
    return providerRef.current?.getClient(agentId) ?? null;
  }, []);

  const addAgent = useCallback(async (config: AgentConfig) => {
    await providerRef.current?.addAgent(config);
  }, []);

  const removeAgent = useCallback(async (agentId: string) => {
    await providerRef.current?.removeAgent(agentId);
  }, []);

  const reconnectAgent = useCallback(async (agentId: string, options?: ReconnectAgentOptions) => {
    await providerRef.current?.reconnectAgent(agentId, options);
  }, []);

  return {
    getClient,
    agents,
    addAgent,
    removeAgent,
    reconnectAgent,
    isReady: ready,
  };
}
