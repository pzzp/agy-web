import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sessionStore } from '@acp-components/core';
import type { Message, SessionSyncCursor } from '@acp-components/core';
import {
  clearSessionSnapshots,
  deleteSessionSnapshot,
  getCachedRounds,
  hydrateSessionFromCache,
  loadSessionSnapshot,
  MAX_CACHED_SESSIONS,
  MAX_SNAPSHOT_BYTES,
  putCachedRounds,
  saveSessionSnapshot,
  setSessionCacheIdbFactoryForTests,
} from './sessionCache';

/** Minimal in-memory IDBFactory sufficient to exercise sessionCache.ts's IndexedDB code paths. */
function createFakeIdbFactory(): IDBFactory {
  const stores = new Map<string, Map<string, Record<string, unknown>>>();
  const indexes = new Map<string, Map<string, string>>();

  function fireAsync(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeReq<T>(execute: () => T): IDBRequest<T> {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    fireAsync(() => {
      try {
        req.result = execute();
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') (req.onerror as () => void)();
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  function makeStoreProxy(name: string) {
    let map = stores.get(name);
    if (!map) {
      map = new Map();
      stores.set(name, map);
    }
    let idxMap = indexes.get(name);
    if (!idxMap) {
      idxMap = new Map();
      indexes.set(name, idxMap);
    }
    return {
      indexNames: {
        contains: (idxName: string) => idxMap!.has(idxName),
      },
      createIndex: (idxName: string, keyPath: string) => {
        idxMap!.set(idxName, keyPath);
        return {} as IDBIndex;
      },
      get: (key: string) => makeReq(() => structuredClone(map!.get(key))),
      getAll: () => makeReq(() => Array.from(map!.values()).map((v) => structuredClone(v))),
      count: () => makeReq(() => map!.size),
      put: (value: Record<string, unknown>) => {
        const id = String(value.key ?? value.sessionId ?? '');
        map!.set(id, structuredClone(value));
        return makeReq(() => id);
      },
      delete: (key: string) => {
        map!.delete(String(key));
        return makeReq(() => undefined);
      },
      clear: () => {
        map!.clear();
        return makeReq(() => undefined);
      },
      index: (idxName: string) => {
        const keyPath = idxMap!.get(idxName);
        if (!keyPath) throw new Error(`Unknown index: ${idxName}`);
        return {
          openKeyCursor: (query?: unknown) => {
            const entries = Array.from(map!.entries())
              .map(([pk, val]) => ({ pk, idxVal: val[keyPath] }))
              .filter(({ idxVal }) => (query === undefined ? true : idxVal === query))
              .sort((a, b) => {
                if (typeof a.idxVal === 'number' && typeof b.idxVal === 'number') {
                  return a.idxVal - b.idxVal;
                }
                return String(a.idxVal ?? '').localeCompare(String(b.idxVal ?? ''));
              });
            let pos = 0;
            const req: Record<string, unknown> = {
              result: null,
              error: null,
              onsuccess: null,
              onerror: null,
            };
            const advance = () => {
              fireAsync(() => {
                if (pos >= entries.length) {
                  req.result = null;
                } else {
                  const cur = entries[pos++];
                  req.result = {
                    key: cur.idxVal,
                    primaryKey: cur.pk,
                    continue: () => advance(),
                  };
                }
                if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
              });
            };
            advance();
            return req as unknown as IDBRequest<IDBCursor | null>;
          },
        };
      },
    };
  }

  function makeDb(): IDBDatabase {
    const db = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        if (!indexes.has(name)) indexes.set(name, new Map());
        return makeStoreProxy(name) as unknown as IDBObjectStore;
      },
      close: () => {},
      onversionchange: null,
      transaction: (storeName: string) => {
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (name?: string) => makeStoreProxy(name ?? storeName),
        };
        setTimeout(() => {
          if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)();
        }, 0);
        return tx as unknown as IDBTransaction;
      },
    };
    return db as unknown as IDBDatabase;
  }

  return {
    open: () => {
      const db = makeDb();
      const req: Record<string, unknown> = {
        result: db,
        transaction: {
          objectStore: (name: string) => makeStoreProxy(name),
        },
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      fireAsync(() => {
        if (typeof req.onupgradeneeded === 'function') (req.onupgradeneeded as () => void)();
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

function makeMessage(id: string, text: string): Message {
  return {
    id,
    role: 'agent',
    timestamp: 1000,
    parts: [{ type: 'content', content: [{ type: 'text', text }] }],
  };
}

const CURSOR: SessionSyncCursor = {
  epoch: 'epoch-1',
  generation: 2,
  seq: 15,
  clientId: 'tab-a',
};

describe('sessionCache (IndexedDB snapshot persistence)', () => {
  beforeEach(() => {
    sessionStore.setState({ sessions: new Map() });
    setSessionCacheIdbFactoryForTests(createFakeIdbFactory());
  });

  afterEach(() => {
    setSessionCacheIdbFactoryForTests(null);
  });

  it('saves, loads, and hydrates a session snapshot with its syncCursor', async () => {
    const saved = await saveSessionSnapshot('sess-1', {
      messages: [makeMessage('m1', 'hello cached')],
      syncCursor: CURSOR,
      plan: [{ content: 'Step 1', priority: 'medium', status: 'completed' }],
    });
    expect(saved).toBe(true);

    const loaded = await loadSessionSnapshot('sess-1');
    expect(loaded).not.toBeNull();
    expect(loaded!.syncCursor).toEqual(CURSOR);
    expect(loaded!.messages).toHaveLength(1);

    const hydrated = await hydrateSessionFromCache('sess-1');
    expect(hydrated).toBe(true);

    const storeSess = sessionStore.getState().sessions.get('sess-1');
    expect(storeSess?.messages[0]?.id).toBe('m1');
    expect(storeSess?.syncCursor).toEqual(CURSOR);
    expect(storeSess?.plan).toHaveLength(1);
  });

  it('does not overwrite existing in-memory messages during hydrateSessionFromCache', async () => {
    await saveSessionSnapshot('sess-2', {
      messages: [makeMessage('cached', 'old')],
      syncCursor: CURSOR,
    });

    sessionStore.getState().ensureSession('sess-2');
    sessionStore.getState().addMessage('sess-2', makeMessage('live', 'fresh'));

    const hydrated = await hydrateSessionFromCache('sess-2');
    expect(hydrated).toBe(false);
    expect(sessionStore.getState().sessions.get('sess-2')?.messages[0]?.id).toBe('live');
  });

  it('skips draft sessions, empty messages, or missing syncCursor', async () => {
    expect(
      await saveSessionSnapshot('draft:123', {
        messages: [makeMessage('m1', 'hi')],
        syncCursor: CURSOR,
      }),
    ).toBe(false);
    expect(
      await saveSessionSnapshot('sess-empty', {
        messages: [],
        syncCursor: CURSOR,
      }),
    ).toBe(false);
    expect(
      await saveSessionSnapshot('sess-nocursor', {
        messages: [makeMessage('m1', 'hi')],
        syncCursor: null,
      }),
    ).toBe(false);
  });

  it('evicts oldest snapshots beyond MAX_CACHED_SESSIONS', async () => {
    for (let i = 0; i < MAX_CACHED_SESSIONS + 3; i++) {
      await saveSessionSnapshot(`sess-${i}`, {
        messages: [makeMessage(`m-${i}`, `msg ${i}`)],
        syncCursor: { ...CURSOR, seq: i + 1 },
      });
      // Slight tick so savedAt increases monotonically if Date.now() resolves fast
      await new Promise((r) => setTimeout(r, 2));
    }

    expect(await loadSessionSnapshot('sess-0')).toBeNull();
    expect(await loadSessionSnapshot('sess-1')).toBeNull();
    expect(await loadSessionSnapshot('sess-2')).toBeNull();
    expect(await loadSessionSnapshot(`sess-${MAX_CACHED_SESSIONS + 2}`)).not.toBeNull();
  });

  it('skips and purges oversized snapshots exceeding MAX_SNAPSHOT_BYTES', async () => {
    await saveSessionSnapshot('sess-big', {
      messages: [makeMessage('m1', 'small initial')],
      syncCursor: CURSOR,
    });
    expect(await loadSessionSnapshot('sess-big')).not.toBeNull();

    const oversizedText = 'x'.repeat(MAX_SNAPSHOT_BYTES + 1024);
    const saved = await saveSessionSnapshot('sess-big', {
      messages: [makeMessage('m1', oversizedText)],
      syncCursor: { ...CURSOR, seq: 99 },
    });
    expect(saved).toBe(false);
    // Stale smaller copy was purged so reload cannot hydrate stale history
    expect(await loadSessionSnapshot('sess-big')).toBeNull();
  });

  it('supports deleteSessionSnapshot and clearSessionSnapshots', async () => {
    await saveSessionSnapshot('sess-a', { messages: [makeMessage('m1', 'a')], syncCursor: CURSOR });
    await saveSessionSnapshot('sess-b', { messages: [makeMessage('m2', 'b')], syncCursor: CURSOR });

    await deleteSessionSnapshot('sess-a');
    expect(await loadSessionSnapshot('sess-a')).toBeNull();
    expect(await loadSessionSnapshot('sess-b')).not.toBeNull();

    await clearSessionSnapshots();
    expect(await loadSessionSnapshot('sess-b')).toBeNull();
  });

  it('caches and retrieves immutable historical rounds lazily per session', async () => {
    await putCachedRounds('sess-rounds', [
      { index: 0, messages: [makeMessage('r0-u', 'Question 0'), makeMessage('r0-a', 'Answer 0')] },
      { index: 2, messages: [makeMessage('r2-u', 'Question 2')] },
    ]);
    await putCachedRounds('sess-other', [
      { index: 0, messages: [makeMessage('other-0', 'Other session')] },
    ]);

    const hits = await getCachedRounds('sess-rounds', [0, 1, 2]);
    expect(hits.size).toBe(2);
    expect(hits.get(0)?.map((m) => m.id)).toEqual(['r0-u', 'r0-a']);
    expect(hits.has(1)).toBe(false);
    expect(hits.get(2)?.map((m) => m.id)).toEqual(['r2-u']);

    // Deleting a session snapshot also purges its cached historical rounds
    await deleteSessionSnapshot('sess-rounds');
    const afterDelete = await getCachedRounds('sess-rounds', [0, 2]);
    expect(afterDelete.size).toBe(0);

    // Unrelated session rounds stay intact until clearSessionSnapshots
    const otherHits = await getCachedRounds('sess-other', [0]);
    expect(otherHits.size).toBe(1);

    await clearSessionSnapshots();
    expect((await getCachedRounds('sess-other', [0])).size).toBe(0);
  });

  it('never caches historical rounds that still contain unsettled in_progress tool calls', async () => {
    const unsettledRound: Message = {
      id: 'r507-a',
      role: 'agent',
      timestamp: 0,
      parts: [
        {
          type: 'tool_calls',
          toolCalls: [
            {
              toolCallId: 'call_507',
              title: 'Build LLVM',
              kind: 'execute',
              status: 'in_progress',
              content: [],
            },
          ],
        },
      ],
    };
    await putCachedRounds('sess-unsettled', [
      { index: 507, messages: [unsettledRound] },
      { index: 506, messages: [makeMessage('r506-u', 'Settled round')] },
    ]);

    const hits = await getCachedRounds('sess-unsettled', [506, 507]);
    expect(hits.has(506)).toBe(true);
    expect(hits.has(507)).toBe(false);
  });

  it('persists per-round orphanToolCallUpdates so cached rounds still heal earlier fetched rounds', async () => {
    await putCachedRounds('sess-orphans', [
      {
        index: 190,
        messages: [makeMessage('r190-u', 'Follow-up after failed deploy')],
        orphanToolCallUpdates: [['call_189', { status: 'failed' }]],
      },
    ]);

    const orphanUpdatesByRound = new Map<
      number,
      Array<[string, Partial<import('@acp-components/core').ToolCallState>]>
    >();
    const hits = await getCachedRounds('sess-orphans', [189, 190], { orphanUpdatesByRound });
    expect(hits.has(189)).toBe(false);
    expect(hits.has(190)).toBe(true);
    expect(orphanUpdatesByRound.get(190)).toEqual([['call_189', { status: 'failed' }]]);
  });

  it('ignores legacy v1 cached round records missing cross-round orphan metadata', async () => {
    const idb = createFakeIdbFactory();
    setSessionCacheIdbFactoryForTests(idb);
    // Seed a legacy schema v1 round record directly into IndexedDB.
    const legacyDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open('acp-session-cache-v1', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'sessionId' });
        }
        if (!db.objectStoreNames.contains('rounds')) {
          db.createObjectStore('rounds', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = legacyDb.transaction('rounds', 'readwrite');
      tx.objectStore('rounds').put({
        key: 'sess-legacy:190',
        version: 1,
        sessionId: 'sess-legacy',
        roundIndex: 190,
        messages: [makeMessage('r190-old', 'Legacy v1 round')],
        savedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    legacyDb.close();

    const hits = await getCachedRounds('sess-legacy', [190]);
    expect(hits.size).toBe(0);
  });
});
