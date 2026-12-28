const DB_NAME = 'acp-attachment-history-v1';
const DB_VERSION = 1;
const STORE_NAME = 'attachments';

/** Maximum number of recently sent files/images retained (newest first). */
export const MAX_ATTACHMENT_HISTORY = 30;
/** Skip persisting single files larger than 15 MiB to avoid bloating IndexedDB. */
export const MAX_PERSISTED_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export type AttachmentSource = 'paste' | 'upload';

export interface AttachmentHistoryEntry {
  id: string;
  fingerprint: string;
  name: string;
  type: string;
  size: number;
  source: AttachmentSource;
  blob: Blob;
  /** Runtime preview URL for image items (not persisted to IndexedDB). */
  previewUrl: string | null;
  sentAt: number;
  sessionId?: string;
}

interface PersistedAttachmentRecord {
  id: string;
  fingerprint: string;
  name: string;
  type: string;
  size: number;
  source: AttachmentSource;
  blob: Blob;
  sentAt: number;
  sessionId?: string;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;
let customIdbFactory: IDBFactory | null = null;
let hydratePromise: Promise<AttachmentHistoryEntry[]> | null = null;
let hydrated = false;
let historySnapshot: AttachmentHistoryEntry[] = [];
const ownedObjectUrls = new Set<string>();
const listeners = new Set<() => void>();
let entrySeq = 0;

function emitChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

function revokeIfOwned(url: string | null | undefined): void {
  if (!url || !ownedObjectUrls.has(url)) return;
  ownedObjectUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors
  }
}

function makePreviewUrl(blob: Blob, type: string, preferred?: string | null): string | null {
  if (!type.startsWith('image/')) return null;
  if (preferred) return preferred;
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      const url = URL.createObjectURL(blob);
      ownedObjectUrls.add(url);
      return url;
    } catch {
      return null;
    }
  }
  return null;
}

function resolveIdb(): IDBFactory | null {
  if (idbDisabled) return null;
  if (customIdbFactory) return customIdbFactory;
  if (typeof indexedDB !== 'undefined') return indexedDB;
  return null;
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const factory = resolveIdb();
  if (!factory) {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };
    try {
      const req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('sentAt', 'sentAt', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => {
        if (settled) return;
        idbDisabled = true;
        dbPromise = null;
        finish(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        finish(null);
      };
    } catch {
      idbDisabled = true;
      dbPromise = null;
      finish(null);
    }
  });
  return dbPromise;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
    reader.readAsArrayBuffer(blob);
  });
}

async function computeContentFingerprint(file: File): Promise<string> {
  const metaPrefix = `${file.type || 'application/octet-stream'}:${file.size}`;
  try {
    const bytes = await readBlobBytes(file);
    if (typeof crypto !== 'undefined' && crypto.subtle && bytes.byteLength <= 4 * 1024 * 1024) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(digest).slice(0, 12))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `${metaPrefix}:${hex}`;
    }
    // Fast FNV-1a sample across head, middle, and tail for large files or non-subtle environments
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5;
    const len = bytes.byteLength;
    const sampleRanges: Array<[number, number]> =
      len <= 8192
        ? [[0, len]]
        : [
            [0, 2048],
            [Math.floor(len / 2) - 1024, Math.floor(len / 2) + 1024],
            [len - 2048, len],
          ];
    for (const [start, end] of sampleRanges) {
      for (let i = start; i < end; i++) {
        h1 ^= bytes[i];
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= bytes[i] ^ (i & 0xff);
        h2 = Math.imul(h2, 0x01000193);
      }
    }
    return `${metaPrefix}:${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
  } catch {
    return `${metaPrefix}:${file.name}:${file.lastModified}`;
  }
}

function mergeAndTrimEntries(
  incoming: AttachmentHistoryEntry[],
  existing: AttachmentHistoryEntry[],
): { next: AttachmentHistoryEntry[]; evicted: AttachmentHistoryEntry[] } {
  const byFingerprint = new Map<string, AttachmentHistoryEntry>();
  const evicted: AttachmentHistoryEntry[] = [];

  // Process incoming (newer) first, then existing, keeping highest sentAt per fingerprint.
  for (const item of [...incoming, ...existing]) {
    const prev = byFingerprint.get(item.fingerprint);
    if (!prev) {
      byFingerprint.set(item.fingerprint, item);
    } else if (item.sentAt > prev.sentAt) {
      evicted.push(prev);
      byFingerprint.set(item.fingerprint, item);
    } else if (prev !== item) {
      evicted.push(item);
    }
  }

  const sorted = Array.from(byFingerprint.values()).sort((a, b) => b.sentAt - a.sentAt);
  const kept = sorted.slice(0, MAX_ATTACHMENT_HISTORY);
  const overflow = sorted.slice(MAX_ATTACHMENT_HISTORY);
  return { next: kept, evicted: [...evicted, ...overflow] };
}

function toPersistedRecord(entry: AttachmentHistoryEntry): PersistedAttachmentRecord {
  return {
    id: entry.id,
    fingerprint: entry.fingerprint,
    name: entry.name,
    type: entry.type,
    size: entry.size,
    source: entry.source,
    blob: entry.blob,
    sentAt: entry.sentAt,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
  };
}

async function persistChanges(
  puts: AttachmentHistoryEntry[],
  deleteIds: string[],
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of deleteIds) {
        store.delete(id);
      }
      for (const entry of puts) {
        if (entry.size <= MAX_PERSISTED_ATTACHMENT_BYTES) {
          store.put(toPersistedRecord(entry));
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function hydrateAttachmentHistory(): Promise<AttachmentHistoryEntry[]> {
  if (hydrated) return Promise.resolve(historySnapshot);
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    const db = await openDb();
    let loaded: AttachmentHistoryEntry[] = [];
    if (db) {
      loaded = await new Promise<AttachmentHistoryEntry[]>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).getAll();
          req.onsuccess = () => {
            const raw = Array.isArray(req.result) ? (req.result as PersistedAttachmentRecord[]) : [];
            const entries: AttachmentHistoryEntry[] = [];
            for (const rec of raw) {
              if (!rec || typeof rec.id !== 'string' || !(rec.blob instanceof Blob)) continue;
              const type = typeof rec.type === 'string' ? rec.type : rec.blob.type || '';
              entries.push({
                id: rec.id,
                fingerprint: typeof rec.fingerprint === 'string' ? rec.fingerprint : rec.id,
                name: typeof rec.name === 'string' ? rec.name : 'file',
                type,
                size: typeof rec.size === 'number' ? rec.size : rec.blob.size,
                source: rec.source === 'paste' ? 'paste' : 'upload',
                blob: rec.blob,
                previewUrl: makePreviewUrl(rec.blob, type),
                sentAt: typeof rec.sentAt === 'number' ? rec.sentAt : 0,
                ...(typeof rec.sessionId === 'string' ? { sessionId: rec.sessionId } : {}),
              });
            }
            resolve(entries);
          };
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
    }

    const { next, evicted } = mergeAndTrimEntries(historySnapshot, loaded);
    for (const item of evicted) {
      revokeIfOwned(item.previewUrl);
    }
    historySnapshot = next;
    hydrated = true;
    emitChange();
    return historySnapshot;
  })();
  return hydratePromise;
}

export function getAttachmentHistorySnapshot(): AttachmentHistoryEntry[] {
  return historySnapshot;
}

export function subscribeAttachmentHistory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function recordSentAttachments(
  items: ReadonlyArray<{
    file: File;
    source: AttachmentSource;
    previewUrl?: string | null;
    sessionId?: string | null;
  }>,
): Promise<void> {
  if (items.length === 0) return;
  const now = Date.now();
  const created: AttachmentHistoryEntry[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const fingerprint = await computeContentFingerprint(item.file);
    const existing = historySnapshot.find((e) => e.fingerprint === fingerprint);
    const id = existing?.id ?? `att-hist-${now}-${++entrySeq}`;
    const type = item.file.type || existing?.type || '';
    const blob: Blob = item.file;
    // Reuse existing preview URL if it belongs to the same entry; otherwise create fresh
    const previewUrl =
      item.previewUrl ??
      (existing?.previewUrl ? existing.previewUrl : makePreviewUrl(blob, type));
    created.push({
      id,
      fingerprint,
      name: item.file.name || existing?.name || 'file',
      type,
      size: item.file.size,
      source: item.source,
      blob,
      previewUrl,
      sentAt: now + i,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    });
  }

  const { next, evicted } = mergeAndTrimEntries(created, historySnapshot);
  const keptUrls = new Set(next.map((e) => e.previewUrl).filter(Boolean));
  const deleteIds: string[] = [];
  for (const old of evicted) {
    if (old.previewUrl && !keptUrls.has(old.previewUrl)) {
      revokeIfOwned(old.previewUrl);
    }
    if (!next.some((k) => k.id === old.id)) {
      deleteIds.push(old.id);
    }
  }

  historySnapshot = next;
  emitChange();

  await persistChanges(created, deleteIds);
}

export async function removeAttachmentHistoryItem(id: string): Promise<void> {
  const target = historySnapshot.find((e) => e.id === id);
  if (!target) return;
  revokeIfOwned(target.previewUrl);
  historySnapshot = historySnapshot.filter((e) => e.id !== id);
  emitChange();
  await persistChanges([], [id]);
}

export async function clearAttachmentHistory(): Promise<void> {
  for (const item of historySnapshot) {
    revokeIfOwned(item.previewUrl);
  }
  historySnapshot = [];
  emitChange();
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function historyEntryToFile(entry: AttachmentHistoryEntry): File {
  return new File([entry.blob], entry.name, {
    type: entry.type || entry.blob.type || '',
    lastModified: entry.sentAt || Date.now(),
  });
}

export function setAttachmentHistoryIdbFactoryForTests(factory: IDBFactory | null): void {
  customIdbFactory = factory;
  dbPromise = null;
  idbDisabled = false;
}

export function __resetAttachmentHistoryForTests(): void {
  for (const item of historySnapshot) {
    revokeIfOwned(item.previewUrl);
  }
  historySnapshot = [];
  hydrated = false;
  hydratePromise = null;
  dbPromise = null;
  idbDisabled = false;
  customIdbFactory = null;
  entrySeq = 0;
  emitChange();
}
