import { acpStore, fileViewerStore, sessionStore } from '@acp-components/core';
import type { SessionConfigOption, SessionId } from '@acp-components/core';
import {
  clearComposerDraft,
  getComposerDraft,
  getSessionAttachments,
  setSessionAttachments,
} from '../hooks/useComposerStorage';
import { gitDiffViewerStore } from '../hooks/useGitDiffViewer';
import { workbenchUiStore } from '../hooks/useWorkbenchUi';

export const DRAFT_SESSION_PREFIX = 'draft:';

export function isDraftSessionId(sessionId: string | null | undefined): sessionId is SessionId {
  return Boolean(sessionId && sessionId.startsWith(DRAFT_SESSION_PREFIX));
}

const draftConfigOverrides = new Map<string, Map<string, string | boolean>>();
const materializingDrafts = new Set<string>();
const mountedDraftCounts = new Map<string, number>();

function generateDraftId(): SessionId {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${DRAFT_SESSION_PREFIX}${crypto.randomUUID()}`;
  }
  return `${DRAFT_SESSION_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Create a local-only draft session without calling `session/new` on the agent.
 * If the user leaves without typing text or attaching files, it is discarded cleanly
 * without ever persisting an empty session on the agent or in session-prefs.
 */
export function createDraftSession(agentId: string, cwd: string): SessionId {
  // Reuse an already-active empty draft in the same workspace & agent instead of stacking duplicates.
  const state = acpStore.getState();
  const activeId = state.activeSessionId;
  if (activeId && isDraftSessionId(activeId)) {
    const ws = state.workspaces.get(cwd);
    const meta = ws?.sessions.get(activeId);
    if (
      meta &&
      meta.agentId === agentId &&
      !getComposerDraft(activeId).trim() &&
      getSessionAttachments(activeId).length === 0
    ) {
      return activeId;
    }
  }

  const draftId = generateDraftId();
  const agent = state.agents.get(agentId);
  acpStore.getState().addSession({
    id: draftId,
    cwd,
    agentId,
    loaded: true,
    updatedAt: new Date().toISOString(),
  });
  sessionStore.getState().ensureSession(draftId);
  if (agent?.configOptions?.length) {
    sessionStore.getState().setConfigOptions(draftId, agent.configOptions);
  }
  if (agent?.availableCommands?.length) {
    sessionStore.getState().setAvailableCommands(draftId, agent.availableCommands);
  }
  return draftId;
}

/** Update a config option locally on a draft session until it materializes on send. */
export function setDraftConfigOverride(
  draftId: SessionId,
  configId: string,
  value: string | boolean,
): void {
  let overrides = draftConfigOverrides.get(draftId);
  if (!overrides) {
    overrides = new Map();
    draftConfigOverrides.set(draftId, overrides);
  }
  overrides.set(configId, value);

  const current = sessionStore.getState().sessions.get(draftId)?.configOptions;
  if (!current) return;
  const next: SessionConfigOption[] = current.map((opt) => {
    if (opt.id !== configId) return opt;
    if (opt.type === 'boolean' && typeof value === 'boolean') {
      return { ...opt, currentValue: value };
    }
    if (opt.type === 'select' && typeof value === 'string') {
      return { ...opt, currentValue: value };
    }
    return opt;
  });
  sessionStore.getState().setConfigOptions(draftId, next);
}

export function getDraftConfigOverrides(draftId: SessionId): Array<[string, string | boolean]> {
  const overrides = draftConfigOverrides.get(draftId);
  return overrides ? Array.from(overrides.entries()) : [];
}

export function markDraftMaterializing(draftId: SessionId, active: boolean): void {
  if (active) materializingDrafts.add(draftId);
  else materializingDrafts.delete(draftId);
}

export function isDraftMaterializing(draftId: SessionId): boolean {
  return materializingDrafts.has(draftId);
}

export function registerDraftMount(draftId: SessionId): void {
  mountedDraftCounts.set(draftId, (mountedDraftCounts.get(draftId) ?? 0) + 1);
}

export function unregisterDraftMount(draftId: SessionId): void {
  const next = (mountedDraftCounts.get(draftId) ?? 0) - 1;
  if (next <= 0) mountedDraftCounts.delete(draftId);
  else mountedDraftCounts.set(draftId, next);
}

export function getDraftMountCount(draftId: SessionId): number {
  return mountedDraftCounts.get(draftId) ?? 0;
}

/** Remove a local draft session and all of its transient client-side state. */
export function discardDraftSession(draftId: SessionId): void {
  draftConfigOverrides.delete(draftId);
  materializingDrafts.delete(draftId);
  mountedDraftCounts.delete(draftId);
  clearComposerDraft(draftId);
  setSessionAttachments(draftId, []);
  workbenchUiStore.getState().removeSessionTerminal(draftId);
  workbenchUiStore.getState().removeSessionFilePanel(draftId);
  fileViewerStore.getState().removeSession(draftId);
  gitDiffViewerStore.getState().removeSession(draftId);
  acpStore.getState().removeSession(draftId);
  sessionStore.getState().removeSession(draftId);
}

/**
 * Discard a draft session if no ChatView is currently showing it, it is not
 * being materialized into a real session, and it has no messages, draft text,
 * or attached files.
 */
export function maybeDiscardEmptyDraft(draftId: SessionId): boolean {
  if (!isDraftSessionId(draftId)) return false;
  if (draftId === 'draft:quick-chat' || draftId === 'draft:dispatcher') return false;
  if (getDraftMountCount(draftId) > 0 || isDraftMaterializing(draftId)) return false;
  const draftText = getComposerDraft(draftId);
  const attachments = getSessionAttachments(draftId);
  const sess = sessionStore.getState().sessions.get(draftId);
  const hasActivity = Boolean(
    sess &&
      (sess.messages.length > 0 ||
        sess.queuedMessages.length > 0 ||
        sess.isStreaming ||
        Object.keys(sess.submissions ?? {}).length > 0),
  );
  if (hasActivity || draftText.trim().length > 0 || attachments.length > 0) {
    return false;
  }
  discardDraftSession(draftId);
  return true;
}

/** Test-only reset helper. */
export function __resetDraftSessionsForTests(): void {
  draftConfigOverrides.clear();
  materializingDrafts.clear();
  mountedDraftCounts.clear();
}
