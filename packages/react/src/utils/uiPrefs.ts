/**
 * Cookie-first frontend UI preference persistence with localStorage fallback.
 * Cookies use `Path=/; SameSite=Lax; Max-Age=31536000` (1 year) so theme,
 * language, typography, sidebar layout, and last session survive reloads.
 */

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

// Set to true when a cookie write fails to stick (e.g. cookies blocked by the
// browser / sandboxed iframe) so subsequent reads prefer localStorage instead
// of returning a stale or empty cookie value.
let cookiesBlocked = false;

export function getUiCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const prefix = `${encodeURIComponent(name)}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return trimmed.slice(prefix.length);
      }
    }
  }
  return null;
}

export function setUiCookie(name: string, value: string, maxAgeSec = ONE_YEAR_SECONDS): void {
  if (typeof document === 'undefined') return;
  try {
    const secure =
      typeof window !== 'undefined' && window.location?.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax${secure}`;
  } catch {
    // Ignore cookie write errors in restricted environments
  }
}

export function deleteUiCookie(name: string): void {
  if (typeof document === 'undefined') return;
  try {
    const secure =
      typeof window !== 'undefined' && window.location?.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${encodeURIComponent(name)}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  } catch {
    // Ignore
  }
}

function readLocalPref<T extends string>(localKey: string, allowed?: readonly T[]): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const fromLocal = window.localStorage.getItem(localKey);
    if (fromLocal && (!allowed || (allowed as readonly string[]).includes(fromLocal))) {
      return fromLocal as T;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function readUiPref<T extends string>(
  cookieName: string,
  localKey: string,
  fallback: T,
  allowed?: readonly T[],
): T {
  if (cookiesBlocked) {
    const fromLocal = readLocalPref(localKey, allowed);
    if (fromLocal !== null) return fromLocal;
    const fromCookie = getUiCookie(cookieName);
    if (fromCookie && (!allowed || (allowed as readonly string[]).includes(fromCookie))) {
      return fromCookie as T;
    }
    return fallback;
  }

  const fromCookie = getUiCookie(cookieName);
  if (fromCookie && (!allowed || (allowed as readonly string[]).includes(fromCookie))) {
    // Mirror valid cookie values into localStorage to prevent drift.
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(localKey, fromCookie);
      } catch {
        // Ignore storage errors
      }
    }
    return fromCookie as T;
  }

  const fromLocal = readLocalPref(localKey, allowed);
  if (fromLocal !== null) {
    return fromLocal;
  }
  return fallback;
}

export function writeUiPref(cookieName: string, localKey: string, value: string): void {
  setUiCookie(cookieName, value);
  if (typeof document !== 'undefined') {
    cookiesBlocked = getUiCookie(cookieName) !== value;
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(localKey, value);
    } catch {
      // Ignore storage errors
    }
  }
}

export function __resetUiPrefsStateForTests(): void {
  cookiesBlocked = false;
}
