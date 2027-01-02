import { useShallow } from 'zustand/react/shallow';
import { useCallback, useContext } from 'react';
import { useAcpContext } from '../context/AcpContext';
import { PlatformContext } from '../context/PlatformContext';
import { useAcpStore } from './useAcpStore';
import { sessionPrefsStore } from './useSessionPrefs';
import { isQuickChatWorkspace, quickChatStore } from './useQuickChat';
import { isDispatcherWorkspace } from './useDispatcher';
import { prefetchSessionRuntime } from './useSessionActivity';
import { gitDiffViewerStore } from './useGitDiffViewer';
import { workbenchUiStore } from './useWorkbenchUi';
import { buildWebSystemPromptAppend } from '../utils/webSystemPrompt';
import {
  canHydrateSessionFromCache,
  deleteSessionSnapshot,
  hydrateSessionFromCache,
} from '../utils/sessionCache';
import {
  createSession as coreCreateSession,
  loadSession as coreLoadSession,
  selectSession as coreSelectSession,
  closeSession as coreCloseSession,
  deleteSession as coreDeleteSession,
  forkSession as coreForkSession,
  branchSessionAtMessage as coreBranchSessionAtMessage,
  refreshSessions as coreRefreshSessions,
  loadMoreSessions as coreLoadMoreSessions,
  acpStore,
  fileViewerStore,
} from '@acp-components/core';
import type { SessionId } from '@acp-components/core';
import { RequestError } from '@acp-components/core';
import type { AcpClient, SessionMeta } from '@acp-components/core';

export function useSessions() {
  const { getClient } = useAcpContext();
  const platform = useContext(PlatformContext);
  const activeSessionId = useAcpStore((s) => s.activeSessionId);
  const setActiveSession = useAcpStore((s) => s.setActiveSession);

  const sessions = useAcpStore(
    useShallow((s) => {
      const all: SessionMeta[] = [];
      for (const ws of s.workspaces.values()) {
        for (const meta of ws.sessions.values()) {
          all.push(meta);
        }
      }
      return all;
    }),
  );

  const getClientForSession = useCallback((sessionId: SessionId): AcpClient | null => {
    const state = acpStore.getState();
    for (const [, ws] of state.workspaces) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return getClient(meta.agentId);
    }
    return null;
  }, [getClient]);

  const createSession = useCallback(async (agentId: string, cwd: string) => {
    const client = getClient(agentId);
    if (!client) throw new Error(`Agent ${agentId} not found`);
    const { webRichPromptEnabled, webCustomPrompt } = workbenchUiStore.getState();
    const isQuickChat = isQuickChatWorkspace(cwd);
    const qcState = isQuickChat ? quickChatStore.getState() : null;
    const systemPromptAppend = buildWebSystemPromptAppend(
      webRichPromptEnabled,
      webCustomPrompt,
      qcState
        ? { indexFilePath: qcState.indexFilePath, segments: qcState.segments }
        : undefined,
    );
    try {
      const id = await coreCreateSession(
        client,
        agentId,
        cwd,
        systemPromptAppend ? { systemPromptAppend } : undefined,
      );
      if (!isQuickChat && !isDispatcherWorkspace(cwd)) {
        sessionPrefsStore.getState().promoteSession(id, platform?.sessionPrefs);
      }
      return id;
    } catch (err) {
      if (err instanceof RequestError && err.code === -32000) {
        acpStore.getState().setAuthRequired(agentId);
      }
      throw err;
    }
  }, [getClient, platform?.sessionPrefs]);

  const loadSession = useCallback(async (sessionId: SessionId, cwd: string) => {
    const client = getClientForSession(sessionId);
    if (!client) throw new Error('No client for session');
    return coreLoadSession(client, sessionId, cwd);
  }, [getClientForSession]);

  const selectSession = useCallback(async (sessionId: SessionId) => {
    const client = getClientForSession(sessionId);
    if (!client) return;
    // Start fetching host runtime (subagents, background tasks, usage) in
    // parallel with cache hydration and ACP sync so header chips appear on the
    // same beat as the conversation rather than waiting for history replay.
    void prefetchSessionRuntime(platform?.sessionInspector, sessionId);
    let alreadyLoaded = false;
    for (const ws of acpStore.getState().workspaces.values()) {
      const meta = ws.sessions.get(sessionId);
      if (meta) {
        alreadyLoaded = Boolean(meta.loaded);
        break;
      }
    }
    if (!alreadyLoaded && canHydrateSessionFromCache(sessionId)) {
      await hydrateSessionFromCache(sessionId);
    }
    return coreSelectSession(client, sessionId);
  }, [getClientForSession, platform?.sessionInspector]);

  const closeSession = useCallback(async (sessionId: SessionId) => {
    const client = getClientForSession(sessionId);
    if (!client) return;
    const res = await coreCloseSession(client, sessionId);
    void deleteSessionSnapshot(sessionId);
    const removedTabs = workbenchUiStore.getState().removeSessionTerminal(sessionId);
    workbenchUiStore.getState().removeSessionFilePanel(sessionId);
    fileViewerStore.getState().removeSession(sessionId);
    gitDiffViewerStore.getState().removeSession(sessionId);
    for (const tab of removedTabs) {
      void platform?.webTerminal?.killSession?.(tab.id).catch(() => {});
    }
    return res;
  }, [getClientForSession, platform?.webTerminal]);

  const deleteSession = useCallback(async (sessionId: SessionId) => {
    const client = getClientForSession(sessionId);
    if (!client) return;
    const res = await coreDeleteSession(client, sessionId);
    void deleteSessionSnapshot(sessionId);
    const removedTabs = workbenchUiStore.getState().removeSessionTerminal(sessionId);
    workbenchUiStore.getState().removeSessionFilePanel(sessionId);
    fileViewerStore.getState().removeSession(sessionId);
    gitDiffViewerStore.getState().removeSession(sessionId);
    for (const tab of removedTabs) {
      void platform?.webTerminal?.killSession?.(tab.id).catch(() => {});
    }
    return res;
  }, [getClientForSession, platform?.webTerminal]);

  const forkSession = useCallback(async (sourceSessionId: SessionId) => {
    const client = getClientForSession(sourceSessionId);
    if (!client) throw new Error('No client for session');
    const id = await coreForkSession(client, sourceSessionId);
    sessionPrefsStore.getState().promoteSession(id, platform?.sessionPrefs);
    return id;
  }, [getClientForSession, platform?.sessionPrefs]);

  const branchSessionAtMessage = useCallback(
    async (
      sourceSessionId: SessionId,
      cutoffMessageIndex: number,
      mode: 'fork' | 'unwind',
      roundNumber?: number,
    ) => {
      const client = getClientForSession(sourceSessionId);
      if (!client) throw new Error('No client for session');
      const { webRichPromptEnabled, webCustomPrompt } = workbenchUiStore.getState();
      const systemPromptAppend = buildWebSystemPromptAppend(webRichPromptEnabled, webCustomPrompt);
      const id = await coreBranchSessionAtMessage(
        client,
        sourceSessionId,
        cutoffMessageIndex,
        mode,
        roundNumber,
        systemPromptAppend ? { systemPromptAppend } : undefined,
      );
      if (id) sessionPrefsStore.getState().promoteSession(id, platform?.sessionPrefs);
      return id;
    },
    [getClientForSession, platform?.sessionPrefs],
  );

  const refreshSessions = useCallback(async (agentId: string, cwd: string) => {
    const client = getClient(agentId);
    if (!client) return;
    return coreRefreshSessions(client, agentId, cwd);
  }, [getClient]);

  const loadMoreSessions = useCallback(async (agentId: string, cwd: string) => {
    const client = getClient(agentId);
    if (!client) return;
    const cursor = acpStore.getState().workspaces.get(cwd)?.sessionListCursors.get(agentId);
    if (cursor === undefined) return;
    return coreLoadMoreSessions(client, agentId, cwd, cursor);
  }, [getClient]);

  const sessionListCursors = useAcpStore(
    useShallow((s) => {
      const all: string[] = [];
      for (const ws of s.workspaces.values()) {
        for (const key of ws.sessionListCursors.keys()) {
          if (!all.includes(key)) all.push(key);
        }
      }
      return all;
    }),
  );

  return {
    sessions,
    activeSessionId,
    sessionListCursors,
    setActiveSession,
    selectSession,
    createSession,
    loadSession,
    closeSession,
    deleteSession,
    forkSession,
    branchSessionAtMessage,
    refreshSessions,
    loadMoreSessions,
  };
}
