import { create } from 'zustand';

const STORAGE_KEY = 'acp:unread-sessions';

function readInitialUnread(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set();
  }
}

function persistUnread(ids: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    if (ids.size === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(ids)));
    }
  } catch {
    // Ignore sessionStorage failures
  }
}

interface SessionUnreadState {
  unreadIds: Set<string>;
  markUnread: (sessionId: string) => void;
  markRead: (sessionId: string) => void;
  pruneUnknown: (validIds: ReadonlySet<string>) => void;
  clearAll: () => void;
}

export const sessionUnreadStore = create<SessionUnreadState>((set) => ({
  unreadIds: readInitialUnread(),
  markUnread: (sessionId) =>
    set((state) => {
      if (state.unreadIds.has(sessionId)) return state;
      const next = new Set(state.unreadIds);
      next.add(sessionId);
      persistUnread(next);
      return { unreadIds: next };
    }),
  markRead: (sessionId) =>
    set((state) => {
      if (!state.unreadIds.has(sessionId)) return state;
      const next = new Set(state.unreadIds);
      next.delete(sessionId);
      persistUnread(next);
      return { unreadIds: next };
    }),
  pruneUnknown: (validIds) =>
    set((state) => {
      let changed = false;
      for (const id of state.unreadIds) {
        if (!validIds.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return state;
      const next = new Set<string>();
      for (const id of state.unreadIds) {
        if (validIds.has(id)) next.add(id);
      }
      persistUnread(next);
      return { unreadIds: next };
    }),
  clearAll: () => {
    const empty = new Set<string>();
    persistUnread(empty);
    set({ unreadIds: empty });
  },
}));
