import { useCallback, useContext } from 'react';
import { useAcpContext } from '../context/AcpContext';
import { PlatformContext } from '../context/PlatformContext';
import { sessionPrefsStore } from './useSessionPrefs';
import { isQuickChatSessionId } from './useQuickChat';
import { findManagedTaskBySessionId, isDispatcherSessionId } from './useDispatcher';
import {
  queuePrompt,
  steerPrompt,
  cancelPrompt,
  resumeQueuedPrompts,
  interruptPendingSteers,
  acpStore,
} from '@acp-components/core';
import type { AcpClient, SessionId, ContentBlock, PromptResult } from '@acp-components/core';

export function usePrompt(
  sessionId: SessionId | null,
  agentIdOverride?: string | null,
): {
  send: (contentBlocks: ContentBlock[]) => Promise<PromptResult | undefined>;
  steer: (contentBlocks?: ContentBlock[]) => Promise<PromptResult | undefined>;
  cancel: () => Promise<void>;
  resumeQueue: () => void;
  interruptSteers: () => Promise<PromptResult | undefined>;
} {
  const { getClient } = useAcpContext();
  const platform = useContext(PlatformContext);

  // Resolve the live client lazily on each call so in-place reconnectAgent()
  // and post-mount workspace hydration always route through the current AcpClient.
  // Subagent sessions are not registered in top-level workspaces, so they fall
  // back to `agentIdOverride`.
  const resolveClient = useCallback((): AcpClient | null => {
    if (!sessionId) return null;
    const state = acpStore.getState();
    for (const [, ws] of state.workspaces) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return getClient(meta.agentId);
    }
    if (agentIdOverride) {
      return getClient(agentIdOverride);
    }
    return null;
  }, [sessionId, agentIdOverride, getClient]);

  const promoteIfUnpinned = useCallback(
    (sid: SessionId) => {
      if (
        isQuickChatSessionId(sid) ||
        isDispatcherSessionId(sid) ||
        Boolean(findManagedTaskBySessionId(sid))
      ) {
        return;
      }
      // Only promote top-level workspace sessions in the sidebar; subagents do not live there.
      let isTopLevel = false;
      for (const [, ws] of acpStore.getState().workspaces) {
        if (ws.sessions.has(sid)) {
          isTopLevel = true;
          break;
        }
      }
      if (!isTopLevel) return;
      const prefs = sessionPrefsStore.getState();
      if (!prefs.pinned.includes(sid)) {
        prefs.promoteSession(sid, platform?.sessionPrefs);
      }
    },
    [platform?.sessionPrefs],
  );

  const send = useCallback(async (contentBlocks: ContentBlock[]) => {
    if (!sessionId) return;
    const client = resolveClient();
    if (!client) throw new Error('ACP client is not connected');
    promoteIfUnpinned(sessionId);
    return queuePrompt(client, sessionId, contentBlocks);
  }, [sessionId, resolveClient, promoteIfUnpinned]);

  const steer = useCallback(async (contentBlocks: ContentBlock[] = []) => {
    if (!sessionId) return;
    const client = resolveClient();
    if (!client) throw new Error('ACP client is not connected');
    promoteIfUnpinned(sessionId);
    return steerPrompt(client, sessionId, contentBlocks);
  }, [sessionId, resolveClient, promoteIfUnpinned]);

  const cancel = useCallback(async () => {
    if (!sessionId) return;
    const client = resolveClient();
    if (!client) return;
    return cancelPrompt(client, sessionId);
  }, [sessionId, resolveClient]);

  const resumeQueue = useCallback(() => {
    if (!sessionId) return;
    const client = resolveClient();
    if (!client) return;
    promoteIfUnpinned(sessionId);
    resumeQueuedPrompts(client, sessionId);
  }, [sessionId, resolveClient, promoteIfUnpinned]);

  const interruptSteers = useCallback(async () => {
    if (!sessionId) return;
    const client = resolveClient();
    if (!client) return;
    promoteIfUnpinned(sessionId);
    return interruptPendingSteers(client, sessionId);
  }, [sessionId, resolveClient, promoteIfUnpinned]);

  return { send, steer, cancel, resumeQueue, interruptSteers };
}
