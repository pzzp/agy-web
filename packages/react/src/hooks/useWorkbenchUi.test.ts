import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPendingWorkbenchUiPrefs, workbenchUiStore } from './useWorkbenchUi';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('useWorkbenchUi debounced dimension persistence (P2-6)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', createMemoryStorage());
    flushPendingWorkbenchUiPrefs();
    window.localStorage.clear();
  });

  afterEach(() => {
    flushPendingWorkbenchUiPrefs();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('debounces localStorage/cookie writes during rapid panelWidth & terminalHeight drags and flushes on beforeunload', () => {
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');

    // Simulate rapid pointermove frames
    workbenchUiStore.getState().setPanelWidth(360);
    workbenchUiStore.getState().setPanelWidth(400);
    workbenchUiStore.getState().setPanelWidth(440);
    workbenchUiStore.getState().setTerminalHeight(260);
    workbenchUiStore.getState().setTerminalHeight(320);

    // State updates immediately, but storage is NOT spammed synchronously
    expect(workbenchUiStore.getState().panelWidth).toBe(440);
    expect(workbenchUiStore.getState().terminalHeight).toBe(320);
    expect(setItemSpy).not.toHaveBeenCalled();

    // After 200ms debounce, only the final values are written once each
    vi.advanceTimersByTime(200);
    expect(window.localStorage.getItem('acp:ui:panel-width')).toBe('440');
    expect(window.localStorage.getItem('acp:ui:term-height')).toBe('320');
    expect(setItemSpy).toHaveBeenCalledTimes(2);

    // Rapid edit followed immediately by beforeunload flushes synchronously
    setItemSpy.mockClear();
    workbenchUiStore.getState().setPanelWidth(510);
    expect(setItemSpy).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('beforeunload'));
    expect(window.localStorage.getItem('acp:ui:panel-width')).toBe('510');
    expect(setItemSpy).toHaveBeenCalledTimes(1);
  });

  it('persists per-session terminal state in localStorage, skips drafts, and migrates/removes cleanly', () => {
    workbenchUiStore.setState({ sessionTerminals: {}, mountedTerminalSessions: [] });

    workbenchUiStore.getState().setSessionTerminalTabs(
      'sess-alpha',
      [{ id: 't1', title: 'bash 1', cwd: '/ws/a', shell: '/usr/bin/bash' }],
      't1',
      { open: true },
    );
    workbenchUiStore.getState().setSessionTerminalTabs(
      'draft:local-1',
      [{ id: 't-draft', title: 'zsh 1', cwd: '/ws/d', shell: '/usr/bin/zsh' }],
      't-draft',
      { open: true },
    );

    const stored = JSON.parse(window.localStorage.getItem('acp:session-terminals:v1') ?? '{}') as Record<
      string,
      unknown
    >;
    expect(Object.keys(stored)).toEqual(['sess-alpha']);

    // Migrating draft -> real session persists under the real session id
    workbenchUiStore.getState().migrateSessionTerminal('draft:local-1', 'sess-beta');
    const afterMigrate = JSON.parse(
      window.localStorage.getItem('acp:session-terminals:v1') ?? '{}',
    ) as Record<string, { open: boolean; tabs: Array<{ id: string }> }>;
    expect(afterMigrate['sess-beta']?.open).toBe(true);
    expect(afterMigrate['sess-beta']?.tabs[0]?.id).toBe('t-draft');

    // Removing a session returns its tabs and clears localStorage entry
    const removed = workbenchUiStore.getState().removeSessionTerminal('sess-alpha');
    expect(removed.map((t) => t.id)).toEqual(['t1']);
    const afterRemove = JSON.parse(
      window.localStorage.getItem('acp:session-terminals:v1') ?? '{}',
    ) as Record<string, unknown>;
    expect(afterRemove['sess-alpha']).toBeUndefined();
    expect(afterRemove['sess-beta']).toBeDefined();
  });

  it('persists per-session file panel state in localStorage, skips drafts, and migrates/removes cleanly', () => {
    workbenchUiStore.setState({ sessionFilePanels: {} });

    workbenchUiStore.getState().openSessionRightPanel('sess-alpha', 'changes');
    workbenchUiStore.getState().setSessionOpenFiles('sess-alpha', ['/ws/a.ts', '/ws/b.ts'], '/ws/b.ts');
    workbenchUiStore.getState().setSessionDirExpanded('sess-alpha', '/ws/src', true);

    workbenchUiStore.getState().openSessionRightPanel('draft:tmp-1', 'files');
    workbenchUiStore.getState().setSessionOpenFiles('draft:tmp-1', ['/ws/draft.ts'], '/ws/draft.ts');

    const stored = JSON.parse(window.localStorage.getItem('acp:session-files:v1') ?? '{}') as Record<
      string,
      { open: boolean; tab: string; openFiles: string[]; activeFilePath: string | null; expandedDirs: string[] }
    >;
    expect(Object.keys(stored)).toEqual(['sess-alpha']);
    expect(stored['sess-alpha']).toMatchObject({
      open: true,
      tab: 'changes',
      openFiles: ['/ws/a.ts', '/ws/b.ts'],
      activeFilePath: '/ws/b.ts',
      expandedDirs: ['/ws/src'],
    });

    workbenchUiStore.getState().migrateSessionFilePanel('draft:tmp-1', 'sess-beta');
    const afterMigrate = JSON.parse(window.localStorage.getItem('acp:session-files:v1') ?? '{}') as Record<
      string,
      { open: boolean; openFiles: string[] }
    >;
    expect(afterMigrate['sess-beta']?.open).toBe(true);
    expect(afterMigrate['sess-beta']?.openFiles).toEqual(['/ws/draft.ts']);

    workbenchUiStore.getState().removeSessionFilePanel('sess-alpha');
    const afterRemove = JSON.parse(window.localStorage.getItem('acp:session-files:v1') ?? '{}') as Record<
      string,
      unknown
    >;
    expect(afterRemove['sess-alpha']).toBeUndefined();
    expect(afterRemove['sess-beta']).toBeDefined();
  });

  it('preserves mountedTerminalSessions DOM order on revisit and evicts the least-recently-used session past 8', () => {
    workbenchUiStore.setState({ mountedTerminalSessions: [], sessionTerminals: {} });
    const ui = workbenchUiStore.getState();

    // Mount 8 sessions s1..s8
    for (let i = 1; i <= 8; i++) {
      ui.ensureSessionTerminalMounted(`s${i}`);
    }
    const beforeRevisit = workbenchUiStore.getState().mountedTerminalSessions;
    expect(beforeRevisit).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);

    // Revisit s1 -> DOM order and array reference must stay unchanged (no xterm DOM reparenting)
    ui.ensureSessionTerminalMounted('s1');
    expect(workbenchUiStore.getState().mountedTerminalSessions).toBe(beforeRevisit);

    // Mount s9 -> s2 (oldest untouched, NOT s1) is evicted while remaining sessions keep relative order
    ui.ensureSessionTerminalMounted('s9');
    expect(workbenchUiStore.getState().mountedTerminalSessions).toEqual([
      's1',
      's3',
      's4',
      's5',
      's6',
      's7',
      's8',
      's9',
    ]);
  });
});
