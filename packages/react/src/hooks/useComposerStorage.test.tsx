import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { PlatformStorage } from '@acp-components/core';
import { PlatformContext } from '../context/PlatformContext';
import type { Platform } from '../context/PlatformContext';
import {
  __resetComposerStorageForTests,
  clearComposerDraft,
  seedComposerDraft,
  useComposerStorage,
} from './useComposerStorage';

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

function makeWrapper(storageImpl: PlatformStorage) {
  const platform: Platform = {
    platform: 'web',
    os: 'linux',
    storage: () => storageImpl,
  };
  return ({ children }: { children: React.ReactNode }) =>
    React.createElement(PlatformContext.Provider, { value: platform }, children);
}

describe('useComposerStorage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', createMemoryStorage());
    __resetComposerStorageForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves pre-hydration draft edits and tolerates corrupt persisted JSON', async () => {
    let resolveDrafts!: (v: string | null) => void;
    const storageImpl: PlatformStorage = {
      getItem: vi.fn(() => new Promise<string | null>((r) => {
        resolveDrafts = r;
      })),
      setItem: vi.fn(async () => {}),
      removeItem: vi.fn(async () => {}),
    };

    const { result, unmount } = renderHook(() => useComposerStorage('s1'), {
      wrapper: makeWrapper(storageImpl),
    });

    act(() => {
      result.current.setDraft('early draft');
    });
    expect(storageImpl.setItem).not.toHaveBeenCalled();

    await act(async () => {
      resolveDrafts('{not-valid-json');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.hydrated).toBe(true);
    expect(result.current.draft).toBe('early draft');
    expect(storageImpl.setItem).toHaveBeenCalledWith(
      'composer-drafts',
      JSON.stringify({ s1: 'early draft' }),
    );
    unmount();
  });

  it('deletes empty draft keys, flushes pending drafts on beforeunload & unmount, and persists seedComposerDraft', async () => {
    const backed = new Map<string, string>([
      ['composer-drafts', JSON.stringify({ s1: 'existing', s2: 'keep' })],
    ]);
    const storageImpl: PlatformStorage = {
      getItem: vi.fn(async (key: string) => backed.get(key) ?? null),
      setItem: vi.fn(async (key: string, val: string) => {
        backed.set(key, val);
      }),
      removeItem: vi.fn(async (key: string) => {
        backed.delete(key);
      }),
    };

    const { result, unmount } = renderHook(() => useComposerStorage('s1'), {
      wrapper: makeWrapper(storageImpl),
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.draft).toBe('existing');

    // Clear s1 draft -> empty key must be omitted from serialized drafts
    act(() => {
      result.current.setDraft('');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(backed.get('composer-drafts')).toBe(JSON.stringify({ s2: 'keep' }));

    // Type new draft and immediately trigger beforeunload BEFORE the 500ms debounce fires
    act(() => {
      result.current.setDraft('last-second edit');
    });
    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });
    expect(backed.get('composer-drafts')).toBe(
      JSON.stringify({ s2: 'keep', s1: 'last-second edit' }),
    );

    // seedComposerDraft persists immediately once hydrated
    act(() => {
      seedComposerDraft('s3', 'seeded prompt');
    });
    expect(backed.get('composer-drafts')).toBe(
      JSON.stringify({ s2: 'keep', s1: 'last-second edit', s3: 'seeded prompt' }),
    );

    // Unmount flushes any newly queued debounced draft immediately
    act(() => {
      result.current.setDraft('unmount flush');
    });
    unmount();
    expect(backed.get('composer-drafts')).toBe(
      JSON.stringify({ s2: 'keep', s1: 'unmount flush', s3: 'seeded prompt' }),
    );
  });

  it('synchronously swaps draft on sessionId switch without a 1-render lag', async () => {
    const backed = new Map<string, string>([
      ['composer-drafts', JSON.stringify({ s1: 'draft-A', s2: 'draft-B' })],
    ]);
    const storageImpl: PlatformStorage = {
      getItem: vi.fn(async (key: string) => backed.get(key) ?? null),
      setItem: vi.fn(async (key: string, val: string) => {
        backed.set(key, val);
      }),
      removeItem: vi.fn(async (key: string) => {
        backed.delete(key);
      }),
    };

    const renderObservations: Array<{ sid: string | null; draft: string }> = [];
    const effectObservations: Array<{ sid: string | null; draft: string }> = [];

    const { result, rerender, unmount } = renderHook(
      ({ sid }: { sid: string | null }) => {
        const res = useComposerStorage(sid);
        renderObservations.push({ sid, draft: res.draft });
        React.useEffect(() => {
          effectObservations.push({ sid, draft: res.draft });
        }, [sid, res.draft]);
        return res;
      },
      {
        initialProps: { sid: 's1' as string | null },
        wrapper: makeWrapper(storageImpl),
      },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.hydrated).toBe(true);
    expect(result.current.draft).toBe('draft-A');

    renderObservations.length = 0;
    effectObservations.length = 0;

    // Switch session from s1 -> s2: neither render nor effect may EVER see 'draft-A' under 's2'
    rerender({ sid: 's2' });
    expect(result.current.draft).toBe('draft-B');
    expect(renderObservations.every((o) => o.sid === 's2' && o.draft === 'draft-B')).toBe(true);
    expect(effectObservations).toEqual([{ sid: 's2', draft: 'draft-B' }]);

    // Switch session from s2 -> s3 (no cached draft): immediately '' with zero lag
    renderObservations.length = 0;
    effectObservations.length = 0;
    rerender({ sid: 's3' });
    expect(result.current.draft).toBe('');
    expect(renderObservations.every((o) => o.sid === 's3' && o.draft === '')).toBe(true);
    expect(effectObservations).toEqual([{ sid: 's3', draft: '' }]);

    unmount();
  });

  it('prevents clearComposerDraft called before hydration from being resurrected by late hydration', async () => {
    let resolveLoad!: (val: string | null) => void;
    const backed = new Map<string, string>();
    const storageImpl: PlatformStorage = {
      getItem: vi.fn(() => new Promise<string | null>((r) => { resolveLoad = r; })),
      setItem: vi.fn(async (key: string, val: string) => {
        backed.set(key, val);
      }),
      removeItem: vi.fn(async () => {}),
    };

    const { result, unmount } = renderHook(() => useComposerStorage('s-cleared'), {
      wrapper: makeWrapper(storageImpl),
    });

    // Clear the draft BEFORE hydration resolves
    act(() => {
      clearComposerDraft('s-cleared');
    });

    // Late hydration returns an old persisted draft for `s-cleared`
    await act(async () => {
      resolveLoad(JSON.stringify({ 's-cleared': 'stale draft', 's-other': 'keep me' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.draft).toBe('');
    expect(backed.get('composer-drafts')).toBe(JSON.stringify({ 's-other': 'keep me' }));
    unmount();
  });
});
