import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type {
  HostSessionPrefs,
  PlatformSessionPrefs,
  SessionPrefPatch,
} from '../context/PlatformContext';
import {
  __resetSessionPrefsForTests,
  sessionPrefsStore,
  useSessionPrefs,
} from './useSessionPrefs';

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

describe('useSessionPrefs', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    __resetSessionPrefsForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps local state and retries hydration on window focus when load() fails', async () => {
    sessionPrefsStore.setState({ pinned: ['local-1'], archived: [], titles: {} });

    let attempt = 0;
    const adapter: PlatformSessionPrefs = {
      load: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('503 Service Unavailable');
        return { pinned: ['remote-1'], archived: [], titles: { 'remote-1': 'Remote Title' } };
      }),
      save: vi.fn(async (p) => p),
      patch: vi.fn(async () => ({ pinned: [], archived: [], titles: {} })),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));

    await waitFor(() => {
      expect(adapter.load).toHaveBeenCalledTimes(1);
    });
    // Failed load must NOT clear local fallback or mark hydrated=true
    expect(result.current.pinned).toEqual(['local-1']);
    expect(sessionPrefsStore.getState().hydrated).toBe(false);

    // Window focus triggers retry and hydrates remote prefs
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(sessionPrefsStore.getState().hydrated).toBe(true);
    });
    expect(result.current.pinned).toEqual(['remote-1']);
    expect(result.current.titles).toEqual({ 'remote-1': 'Remote Title' });
    unmount();
  });

  it('queues pre-hydration mutations and replays them via patch() on top of remote prefs', async () => {
    let resolveLoad!: (prefs: HostSessionPrefs) => void;
    const serverState: HostSessionPrefs = {
      pinned: ['remote-pin'],
      archived: ['remote-arch'],
      titles: { 'remote-pin': 'Server Title' },
    };
    const patchesReceived: SessionPrefPatch[] = [];

    const adapter: PlatformSessionPrefs = {
      load: vi.fn(
        () =>
          new Promise<HostSessionPrefs>((resolve) => {
            resolveLoad = resolve;
          }),
      ),
      save: vi.fn(async (p) => p),
      patch: vi.fn(async (patch: SessionPrefPatch) => {
        patchesReceived.push(patch);
        if (patch.op === 'pin' && !serverState.pinned.includes(patch.sessionId)) {
          serverState.pinned = [patch.sessionId, ...serverState.pinned];
        } else if (patch.op === 'rename') {
          serverState.titles = { ...serverState.titles, [patch.sessionId]: patch.title };
        }
        return { ...serverState };
      }),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));

    // Mutate BEFORE hydration completes: must NOT call blind save() or patch() yet
    act(() => {
      result.current.togglePin('s-local');
      result.current.renameSession('s-local', 'My Session');
    });
    expect(adapter.save).not.toHaveBeenCalled();
    expect(adapter.patch).not.toHaveBeenCalled();

    // Now hydration finishes — remote prefs must NOT be wiped, and queued patches replay!
    await act(async () => {
      resolveLoad({ ...serverState });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(adapter.patch).toHaveBeenCalledTimes(2);
    });
    expect(adapter.save).not.toHaveBeenCalled();
    expect(patchesReceived).toEqual([
      { op: 'pin', sessionId: 's-local' },
      { op: 'rename', sessionId: 's-local', title: 'My Session' },
    ]);
    expect(result.current.pinned).toEqual(['s-local', 'remote-pin']);
    expect(result.current.archived).toEqual(['remote-arch']);
    expect(result.current.titles).toEqual({
      'remote-pin': 'Server Title',
      's-local': 'My Session',
    });
    unmount();
  });

  it('syncs cross-tab changes received through window storage events', async () => {
    const adapter: PlatformSessionPrefs = {
      load: vi.fn(async () => ({ pinned: [], archived: [], titles: {} })),
      save: vi.fn(async (p) => p),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));
    await waitFor(() => expect(sessionPrefsStore.getState().hydrated).toBe(true));

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'acp:session-prefs',
          newValue: JSON.stringify({
            pinned: ['tab2-pin'],
            archived: ['tab2-arch'],
            titles: { 'tab2-pin': 'From Tab 2' },
          }),
        }),
      );
    });

    expect(result.current.pinned).toEqual(['tab2-pin']);
    expect(result.current.archived).toEqual(['tab2-arch']);
    expect(result.current.titles).toEqual({ 'tab2-pin': 'From Tab 2' });
    unmount();
  });

  it('bumps mutationVersion on cross-tab storage events so stale in-flight patch responses do not overwrite newer updates', async () => {
    let resolvePatch!: (prefs: HostSessionPrefs) => void;
    const adapter: PlatformSessionPrefs = {
      load: vi.fn(async () => ({ pinned: [], archived: [], titles: {} })),
      save: vi.fn(async (p) => p),
      patch: vi.fn(
        () =>
          new Promise<HostSessionPrefs>((resolve) => {
            resolvePatch = resolve;
          }),
      ),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));
    await waitFor(() => expect(sessionPrefsStore.getState().hydrated).toBe(true));

    // Tab A initiates a patch (in flight)
    act(() => {
      result.current.togglePin('s1');
    });
    await waitFor(() => {
      expect(adapter.patch).toHaveBeenCalledTimes(1);
    });

    // While Tab A's patch is still in flight, Tab B writes a newer state via storage event
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'acp:session-prefs',
          newValue: JSON.stringify({
            pinned: ['s1', 's-from-tab-b'],
            archived: [],
            titles: { 's-from-tab-b': 'Tab B Rename' },
          }),
        }),
      );
    });
    expect(result.current.pinned).toEqual(['s1', 's-from-tab-b']);
    expect(result.current.titles).toEqual({ 's-from-tab-b': 'Tab B Rename' });

    // Tab A's older in-flight patch response resolves with stale snapshot lacking Tab B's update
    await act(async () => {
      resolvePatch({ pinned: ['s1'], archived: [], titles: {} });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Tab B's newer state must NOT be clobbered by Tab A's stale patch snapshot
    expect(result.current.pinned).toEqual(['s1', 's-from-tab-b']);
    expect(result.current.titles).toEqual({ 's-from-tab-b': 'Tab B Rename' });
    unmount();
  });

  it('reorders pinned sessions via atomic reorderPinned patch while preserving unspecified pinned ids', async () => {
    const patchesReceived: SessionPrefPatch[] = [];
    const adapter: PlatformSessionPrefs = {
      load: vi.fn(async () => ({ pinned: ['p1', 'p2', 'p3'], archived: [], titles: {} })),
      save: vi.fn(async (p) => p),
      patch: vi.fn(async (patch: SessionPrefPatch) => {
        patchesReceived.push(patch);
        return { pinned: ['p3', 'p2', 'p1'], archived: [], titles: {} };
      }),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));
    await waitFor(() => expect(sessionPrefsStore.getState().hydrated).toBe(true));

    act(() => {
      result.current.reorderPinned(['p3', 'p1']);
    });

    expect(result.current.pinned).toEqual(['p3', 'p2', 'p1']);
    await waitFor(() => {
      expect(patchesReceived).toEqual([{ op: 'reorderPinned', order: ['p3', 'p1'] }]);
    });
    expect(adapter.save).not.toHaveBeenCalled();
    unmount();
  });

  it('promotes unpinned sessions on unpin/promote and merges same-zone reorderOrder without disturbing other workspaces', async () => {
    const patchesReceived: SessionPrefPatch[] = [];
    const adapter: PlatformSessionPrefs = {
      load: vi.fn(async () => ({
        pinned: ['p1'],
        order: ['n1', 'other-ws', 'n2'],
        archived: [],
        titles: {},
      })),
      save: vi.fn(async (p) => p),
      patch: vi.fn(async (patch: SessionPrefPatch) => {
        patchesReceived.push(patch);
        return {
          pinned: sessionPrefsStore.getState().pinned,
          order: sessionPrefsStore.getState().order,
          archived: [],
          titles: {},
        };
      }),
    };

    const { result, unmount } = renderHook(() => useSessionPrefs(adapter));
    await waitFor(() => expect(sessionPrefsStore.getState().hydrated).toBe(true));

    // Unpinning p1 places it at the front of order
    act(() => {
      result.current.togglePin('p1');
    });
    expect(result.current.pinned).toEqual([]);
    expect(result.current.order).toEqual(['p1', 'n1', 'other-ws', 'n2']);

    // Reordering only ['n2', 'n1'] preserves 'p1' and 'other-ws' in their slots
    act(() => {
      result.current.reorderSessionOrder(['n2', 'n1']);
    });
    expect(result.current.order).toEqual(['p1', 'n2', 'other-ws', 'n1']);

    // Promoting an older session puts it at index 0
    act(() => {
      result.current.promoteSession('n1');
    });
    expect(result.current.order).toEqual(['n1', 'p1', 'n2', 'other-ws']);

    await waitFor(() => {
      expect(patchesReceived).toEqual([
        { op: 'unpin', sessionId: 'p1' },
        { op: 'reorderOrder', order: ['n2', 'n1'] },
        { op: 'promote', sessionId: 'n1' },
      ]);
    });
    expect(adapter.save).not.toHaveBeenCalled();
    unmount();
  });
});
