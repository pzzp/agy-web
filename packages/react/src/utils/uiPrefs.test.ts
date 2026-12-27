import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetUiPrefsStateForTests,
  deleteUiCookie,
  getUiCookie,
  readUiPref,
  setUiCookie,
  writeUiPref,
} from './uiPrefs';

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

describe('uiPrefs cookie persistence', () => {
  beforeEach(() => {
    __resetUiPrefsStateForTests();
    deleteUiCookie('acp_theme');
    deleteUiCookie('acp_font');
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('writes, reads, and deletes cookies cleanly', () => {
    expect(getUiCookie('acp_theme')).toBeNull();
    setUiCookie('acp_theme', 'light');
    expect(getUiCookie('acp_theme')).toBe('light');
    deleteUiCookie('acp_theme');
    expect(getUiCookie('acp_theme')).toBeNull();
  });

  it('includes Secure flag when deleting cookies on https origins', () => {
    const cookieSetter = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, protocol: 'https:' },
    });
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: cookieSetter,
    });
    try {
      deleteUiCookie('acp_theme');
      expect(cookieSetter).toHaveBeenCalledTimes(1);
      expect(cookieSetter.mock.calls[0][0]).toContain('Max-Age=0');
      expect(cookieSetter.mock.calls[0][0]).toContain('; Secure');
    } finally {
      if (desc) Object.defineProperty(document, 'cookie', desc);
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('prefers cookie value over localStorage, mirrors cookie to localStorage, and validates allowed values', () => {
    window.localStorage.setItem('acp:ui:theme', 'light');
    expect(readUiPref('acp_theme', 'acp:ui:theme', 'dark', ['dark', 'light'] as const)).toBe('light');

    window.localStorage.setItem('acp:ui:theme', 'dark');
    setUiCookie('acp_theme', 'light');
    expect(readUiPref('acp_theme', 'acp:ui:theme', 'dark', ['dark', 'light'] as const)).toBe('light');
    // Reading a valid cookie mirrors it into localStorage to prevent drift.
    expect(window.localStorage.getItem('acp:ui:theme')).toBe('light');

    window.localStorage.removeItem('acp:ui:theme');
    setUiCookie('acp_theme', 'invalid');
    expect(readUiPref('acp_theme', 'acp:ui:theme', 'dark', ['dark', 'light'] as const)).toBe('dark');

    writeUiPref('acp_font', 'acp:ui:font', 'mono');
    expect(getUiCookie('acp_font')).toBe('mono');
    expect(window.localStorage.getItem('acp:ui:font')).toBe('mono');
  });

  it('falls back to localStorage precedence when cookie writes are blocked', () => {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => 'acp_theme=dark',
      set: () => {
        // Simulate browser blocking cookie writes (cookie stays stale 'dark')
      },
    });
    try {
      writeUiPref('acp_theme', 'acp:ui:theme', 'light');
      expect(readUiPref('acp_theme', 'acp:ui:theme', 'dark', ['dark', 'light'] as const)).toBe('light');
    } finally {
      if (desc) Object.defineProperty(document, 'cookie', desc);
    }
  });
});
