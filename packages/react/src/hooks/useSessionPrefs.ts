import { useEffect } from 'react';
import { create } from 'zustand';
import type {
  HostSessionPrefs,
  PlatformSessionPrefs,
  SessionPrefPatch,
} from '../context/PlatformContext';

const LOCAL_KEY = 'acp:session-prefs';
const MAX_ORDER_ENTRIES = 500;

interface NormalizedSessionPrefs {
  pinned: string[];
  order: string[];
  archived: string[];
  titles: Record<string, string>;
}

interface SessionPrefsStore {
  pinned: string[];
  order: string[];
  archived: string[];
  titles: Record<string, string>;
  hydrated: boolean;
  pendingPatches: SessionPrefPatch[];
  setAll: (prefs: HostSessionPrefs, adapter?: PlatformSessionPrefs) => void;
  togglePin: (sessionId: string, adapter?: PlatformSessionPrefs) => void;
  reorderPinned: (order: string[], adapter?: PlatformSessionPrefs) => void;
  promoteSession: (sessionId: string, adapter?: PlatformSessionPrefs) => void;
  reorderSessionOrder: (order: string[], adapter?: PlatformSessionPrefs) => void;
  toggleArchive: (sessionId: string, adapter?: PlatformSessionPrefs) => void;
  setTitle: (sessionId: string, title: string, adapter?: PlatformSessionPrefs) => void;
}

function mergeOrderSlice(current: string[], slice: string[]): string[] {
  const cleanSlice = Array.from(
    new Set(slice.map((id) => String(id).trim()).filter(Boolean)),
  );
  if (cleanSlice.length === 0) return current;
  const sliceSet = new Set(cleanSlice);
  const slotIndices: number[] = [];
  for (let i = 0; i < current.length; i++) {
    if (sliceSet.has(current[i])) slotIndices.push(i);
  }
  if (slotIndices.length === 0) {
    return [...current, ...cleanSlice];
  }
  const result: string[] = [];
  let sliceCursor = 0;
  const lastSlot = slotIndices[slotIndices.length - 1];
  for (let i = 0; i < current.length; i++) {
    if (sliceSet.has(current[i])) {
      if (sliceCursor < cleanSlice.length) {
        result.push(cleanSlice[sliceCursor++]);
      }
      if (i === lastSlot) {
        while (sliceCursor < cleanSlice.length) {
          result.push(cleanSlice[sliceCursor++]);
        }
      }
    } else {
      result.push(current[i]);
    }
  }
  return result;
}

function normalizePrefs(raw?: Partial<HostSessionPrefs> | null): NormalizedSessionPrefs {
  if (!raw || typeof raw !== 'object') {
    return { pinned: [], order: [], archived: [], titles: {} };
  }
  const titles: Record<string, string> = {};
  if (raw.titles && typeof raw.titles === 'object' && !Array.isArray(raw.titles)) {
    for (const [k, v] of Object.entries(raw.titles)) {
      if (typeof v === 'string' && v.trim()) {
        titles[k] = v.trim();
      }
    }
  }
  return {
    pinned: Array.isArray(raw.pinned) ? Array.from(new Set(raw.pinned.map(String).filter(Boolean))) : [],
    order: Array.isArray(raw.order)
      ? Array.from(new Set(raw.order.map(String).filter(Boolean))).slice(0, MAX_ORDER_ENTRIES)
      : [],
    archived: Array.isArray(raw.archived) ? Array.from(new Set(raw.archived.map(String).filter(Boolean))) : [],
    titles,
  };
}

function parsePrefsJson(raw: string | null): NormalizedSessionPrefs | null {
  if (!raw) return null;
  try {
    return normalizePrefs(JSON.parse(raw) as Partial<HostSessionPrefs>);
  } catch {
    return null;
  }
}

function readLocal(): NormalizedSessionPrefs {
  if (typeof window === 'undefined') return { pinned: [], order: [], archived: [], titles: {} };
  try {
    return (
      parsePrefsJson(window.localStorage.getItem(LOCAL_KEY)) ?? {
        pinned: [],
        order: [],
        archived: [],
        titles: {},
      }
    );
  } catch {
    return { pinned: [], order: [], archived: [], titles: {} };
  }
}

function writeLocal(next: NormalizedSessionPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_KEY, JSON.stringify(next));
  } catch {
    // Ignore localStorage failures
  }
}

function applyPatch(prefs: NormalizedSessionPrefs, patch: SessionPrefPatch): NormalizedSessionPrefs {
  switch (patch.op) {
    case 'pin': {
      const pinned = [patch.sessionId, ...prefs.pinned.filter((id) => id !== patch.sessionId)];
      return { ...prefs, pinned };
    }
    case 'unpin': {
      const pinned = prefs.pinned.filter((id) => id !== patch.sessionId);
      const order = [patch.sessionId, ...prefs.order.filter((id) => id !== patch.sessionId)].slice(
        0,
        MAX_ORDER_ENTRIES,
      );
      return { ...prefs, pinned, order };
    }
    case 'reorderPinned': {
      const currentSet = new Set(prefs.pinned);
      const validSlice = patch.order.filter((id) => currentSet.has(id));
      return { ...prefs, pinned: mergeOrderSlice(prefs.pinned, validSlice) };
    }
    case 'promote': {
      const order = [patch.sessionId, ...prefs.order.filter((id) => id !== patch.sessionId)].slice(
        0,
        MAX_ORDER_ENTRIES,
      );
      return { ...prefs, order };
    }
    case 'reorderOrder': {
      const order = mergeOrderSlice(prefs.order, patch.order).slice(0, MAX_ORDER_ENTRIES);
      return { ...prefs, order };
    }
    case 'archive': {
      const archived = prefs.archived.includes(patch.sessionId)
        ? prefs.archived
        : [...prefs.archived, patch.sessionId];
      const pinned = prefs.pinned.filter((id) => id !== patch.sessionId);
      return { ...prefs, pinned, archived };
    }
    case 'unarchive': {
      const archived = prefs.archived.filter((id) => id !== patch.sessionId);
      const order = [patch.sessionId, ...prefs.order.filter((id) => id !== patch.sessionId)].slice(
        0,
        MAX_ORDER_ENTRIES,
      );
      return { ...prefs, archived, order };
    }
    case 'rename': {
      const cleaned = patch.title.trim();
      const titles = { ...prefs.titles };
      if (cleaned) {
        titles[patch.sessionId] = cleaned;
      } else {
        delete titles[patch.sessionId];
      }
      return { ...prefs, titles };
    }
  }
}

// Monotonic version & serialized network queue so rapid optimistic mutations
// never flicker backwards when earlier responses settle out of order.
let mutationVersion = 0;
let mutationChain: Promise<void> = Promise.resolve();
let inFlightLoad: Promise<void> | null = null;

function reconcileServerSnapshot(snapshot: HostSessionPrefs, expectedVersion: number): void {
  if (expectedVersion !== mutationVersion) return;
  const normalized = normalizePrefs(snapshot);
  sessionPrefsStore.setState({
    pinned: normalized.pinned,
    order: normalized.order,
    archived: normalized.archived,
    titles: normalized.titles,
  });
  writeLocal(normalized);
}

function enqueuePatchSend(
  patch: SessionPrefPatch,
  fallbackFull: HostSessionPrefs,
  adapter: PlatformSessionPrefs,
  version: number,
): void {
  mutationChain = mutationChain
    .then(async () => {
      if (typeof adapter.patch === 'function') {
        const snapshot = await adapter.patch(patch);
        if (snapshot) reconcileServerSnapshot(snapshot, version);
      } else {
        const snapshot = await adapter.save(fallbackFull);
        if (snapshot) reconcileServerSnapshot(snapshot, version);
      }
    })
    .catch(() => {
      // Keep local optimistic state on transient server error
    });
}

function enqueueReplayPatches(
  patches: SessionPrefPatch[],
  mergedFull: HostSessionPrefs,
  adapter: PlatformSessionPrefs,
  version: number,
): void {
  mutationChain = mutationChain
    .then(async () => {
      if (typeof adapter.patch === 'function') {
        let lastSnapshot: HostSessionPrefs | undefined;
        for (const p of patches) {
          lastSnapshot = await adapter.patch(p);
        }
        if (lastSnapshot) reconcileServerSnapshot(lastSnapshot, version);
      } else {
        const snapshot = await adapter.save(mergedFull);
        if (snapshot) reconcileServerSnapshot(snapshot, version);
      }
    })
    .catch(() => {
      // Keep local merged state on transient server error
    });
}

const initial = readLocal();

export const sessionPrefsStore = create<SessionPrefsStore>((set, get) => ({
  pinned: initial.pinned,
  order: initial.order,
  archived: initial.archived,
  titles: initial.titles,
  hydrated: false,
  pendingPatches: [],

  setAll: (prefs, adapter) => {
    const remote = normalizePrefs(prefs);
    const queued = get().pendingPatches;
    if (queued.length === 0) {
      set({
        pinned: remote.pinned,
        order: remote.order,
        archived: remote.archived,
        titles: remote.titles,
        hydrated: true,
        pendingPatches: [],
      });
      writeLocal(remote);
      return;
    }

    let merged = remote;
    for (const p of queued) {
      merged = applyPatch(merged, p);
    }
    const version = ++mutationVersion;
    set({
      pinned: merged.pinned,
      order: merged.order,
      archived: merged.archived,
      titles: merged.titles,
      hydrated: true,
      pendingPatches: [],
    });
    writeLocal(merged);
    if (adapter) {
      enqueueReplayPatches(queued, merged, adapter, version);
    }
  },

  togglePin: (sessionId, adapter) => {
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    const patch: SessionPrefPatch = pinned.includes(sessionId)
      ? { op: 'unpin', sessionId }
      : { op: 'pin', sessionId };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },

  reorderPinned: (sliceOrder, adapter) => {
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    const patch: SessionPrefPatch = { op: 'reorderPinned', order: sliceOrder };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    const unchanged =
      next.pinned.length === pinned.length &&
      next.pinned.every((id, idx) => id === pinned[idx]);
    if (unchanged) return;
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },

  promoteSession: (sessionId, adapter) => {
    const sid = sessionId.trim();
    if (!sid) return;
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    if (order[0] === sid) return;
    const patch: SessionPrefPatch = { op: 'promote', sessionId: sid };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },

  reorderSessionOrder: (sliceOrder, adapter) => {
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    const patch: SessionPrefPatch = { op: 'reorderOrder', order: sliceOrder };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    const unchanged =
      next.order.length === order.length &&
      next.order.every((id, idx) => id === order[idx]);
    if (unchanged) return;
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },

  toggleArchive: (sessionId, adapter) => {
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    const patch: SessionPrefPatch = archived.includes(sessionId)
      ? { op: 'unarchive', sessionId }
      : { op: 'archive', sessionId };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },

  setTitle: (sessionId, title, adapter) => {
    const { pinned, order, archived, titles, hydrated, pendingPatches } = get();
    const patch: SessionPrefPatch = { op: 'rename', sessionId, title: title.trim() };
    const next = applyPatch({ pinned, order, archived, titles }, patch);
    writeLocal(next);
    if (!hydrated && adapter) {
      set({ ...next, pendingPatches: [...pendingPatches, patch] });
      return;
    }
    const version = ++mutationVersion;
    set(next);
    if (adapter) {
      enqueuePatchSend(patch, next, adapter, version);
    }
  },
}));

function triggerHydrate(adapter: PlatformSessionPrefs): void {
  if (sessionPrefsStore.getState().hydrated || inFlightLoad) return;
  inFlightLoad = adapter
    .load()
    .then((remote) => {
      sessionPrefsStore.getState().setAll(remote, adapter);
    })
    .catch(() => {
      // Preserve local fallback & pendingPatches and leave hydrated=false so
      // next window focus or mount retries cleanly.
    })
    .finally(() => {
      inFlightLoad = null;
    });
}

export function __resetSessionPrefsForTests(): void {
  mutationVersion = 0;
  mutationChain = Promise.resolve();
  inFlightLoad = null;
  sessionPrefsStore.setState({
    pinned: [],
    order: [],
    archived: [],
    titles: {},
    hydrated: false,
    pendingPatches: [],
  });
}

export function useSessionPrefs(adapter?: PlatformSessionPrefs) {
  const pinned = sessionPrefsStore((s) => s.pinned);
  const order = sessionPrefsStore((s) => s.order);
  const archived = sessionPrefsStore((s) => s.archived);
  const titles = sessionPrefsStore((s) => s.titles);
  const hydrated = sessionPrefsStore((s) => s.hydrated);
  const togglePin = sessionPrefsStore((s) => s.togglePin);
  const reorderPinned = sessionPrefsStore((s) => s.reorderPinned);
  const promoteSession = sessionPrefsStore((s) => s.promoteSession);
  const reorderSessionOrder = sessionPrefsStore((s) => s.reorderSessionOrder);
  const toggleArchive = sessionPrefsStore((s) => s.toggleArchive);
  const setTitle = sessionPrefsStore((s) => s.setTitle);

  useEffect(() => {
    if (!adapter || hydrated) return;
    triggerHydrate(adapter);
  }, [adapter, hydrated]);

  // Retry failed initial hydration when the window regains focus.
  useEffect(() => {
    if (!adapter || hydrated || typeof window === 'undefined') return;
    const onFocus = () => {
      if (!sessionPrefsStore.getState().hydrated) {
        triggerHydrate(adapter);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [adapter, hydrated]);

  // Live cross-tab sync via localStorage storage events.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== LOCAL_KEY || !ev.newValue) return;
      const incoming = parsePrefsJson(ev.newValue);
      if (!incoming) return;
      mutationVersion += 1;
      const queued = sessionPrefsStore.getState().pendingPatches;
      let merged = incoming;
      for (const p of queued) {
        merged = applyPatch(merged, p);
      }
      sessionPrefsStore.setState({
        pinned: merged.pinned,
        order: merged.order,
        archived: merged.archived,
        titles: merged.titles,
      });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return {
    pinned,
    order,
    archived,
    titles,
    togglePin: (sessionId: string) => togglePin(sessionId, adapter),
    reorderPinned: (nextOrder: string[]) => reorderPinned(nextOrder, adapter),
    promoteSession: (sessionId: string) => promoteSession(sessionId, adapter),
    reorderSessionOrder: (nextOrder: string[]) => reorderSessionOrder(nextOrder, adapter),
    toggleArchive: (sessionId: string) => toggleArchive(sessionId, adapter),
    renameSession: (sessionId: string, title: string) => setTitle(sessionId, title, adapter),
  };
}
