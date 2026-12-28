import { beforeEach, describe, expect, it } from 'vitest';
import { acpStore, sessionStore } from '@acp-components/core';
import {
  __resetComposerStorageForTests,
  clearComposerDraft,
  seedComposerDraft,
  setSessionAttachments,
} from '../hooks/useComposerStorage';
import {
  __resetDraftSessionsForTests,
  createDraftSession,
  getDraftConfigOverrides,
  isDraftSessionId,
  markDraftMaterializing,
  maybeDiscardEmptyDraft,
  registerDraftMount,
  setDraftConfigOverride,
  unregisterDraftMount,
} from './draftSessions';

const CWD = '/workspace';

beforeEach(() => {
  __resetDraftSessionsForTests();
  __resetComposerStorageForTests();
  acpStore.setState({ agents: new Map(), workspaces: new Map(), activeSessionId: null, pendingAuth: null });
  sessionStore.setState({ sessions: new Map() });
  acpStore.getState().addWorkspace(CWD);
  acpStore.getState().addAgent({
    id: 'agent-1',
    name: 'Agent',
    status: 'connected',
    agentInfo: null,
    capabilities: null,
    authMethods: [],
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'fast', name: 'Fast' },
        ],
      },
    ],
  });
});

describe('draftSessions', () => {
  it('creates a local draft session, seeds agent configOptions, and reuses active empty draft', () => {
    const draftId = createDraftSession('agent-1', CWD);
    expect(isDraftSessionId(draftId)).toBe(true);
    acpStore.getState().setActiveSession(draftId);

    // Calling again in same workspace while empty reuses the active draft
    expect(createDraftSession('agent-1', CWD)).toBe(draftId);

    const sess = sessionStore.getState().sessions.get(draftId);
    expect(sess?.configOptions[0]?.currentValue).toBe('default');

    setDraftConfigOverride(draftId, 'model', 'fast');
    expect(sessionStore.getState().sessions.get(draftId)?.configOptions[0]?.currentValue).toBe('fast');
    expect(getDraftConfigOverrides(draftId)).toEqual([['model', 'fast']]);
  });

  it('auto-discards an empty draft on leave, keeps drafts with text or attachments, and discards once cleared', () => {
    const draftId = createDraftSession('agent-1', CWD);
    acpStore.getState().setActiveSession(draftId);

    // While mounted, never discarded
    registerDraftMount(draftId);
    expect(maybeDiscardEmptyDraft(draftId)).toBe(false);

    // Leaving with text preserves the draft
    seedComposerDraft(draftId, 'hello world');
    unregisterDraftMount(draftId);
    expect(maybeDiscardEmptyDraft(draftId)).toBe(false);
    expect(acpStore.getState().workspaces.get(CWD)?.sessions.has(draftId)).toBe(true);

    // Leaving with attachment preserves the draft even if text is cleared
    clearComposerDraft(draftId);
    const file = new File(['abc'], 'a.txt', { type: 'text/plain' });
    setSessionAttachments(draftId, [{ id: 'att-1', file, previewUrl: null }]);
    expect(maybeDiscardEmptyDraft(draftId)).toBe(false);

    // Once text and attachments are both empty and unmounted, draft is discarded
    setSessionAttachments(draftId, []);
    expect(maybeDiscardEmptyDraft(draftId)).toBe(true);
    expect(acpStore.getState().workspaces.get(CWD)?.sessions.has(draftId)).toBe(false);
    expect(sessionStore.getState().sessions.has(draftId)).toBe(false);
  });

  it('never discards while materializing and survives acpStore.setSessions refresh', () => {
    const draftId = createDraftSession('agent-1', CWD);
    seedComposerDraft(draftId, 'keep me');

    acpStore.getState().setSessions(
      [{ sessionId: 'real-1', cwd: CWD, title: 'Real' }],
      'agent-1',
      CWD,
    );
    expect(acpStore.getState().workspaces.get(CWD)?.sessions.has(draftId)).toBe(true);
    expect(acpStore.getState().workspaces.get(CWD)?.sessions.has('real-1')).toBe(true);

    clearComposerDraft(draftId);
    markDraftMaterializing(draftId, true);
    expect(maybeDiscardEmptyDraft(draftId)).toBe(false);
  });
});
