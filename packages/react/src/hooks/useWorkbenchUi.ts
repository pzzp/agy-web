import { create } from 'zustand';
import { acpStore, setQueueFlushMode as setCoreQueueFlushMode } from '@acp-components/core';
import type { QueueFlushMode } from '@acp-components/core';
import { readUiPref, writeUiPref } from '../utils/uiPrefs';

export type RightPanelTabId = 'files' | 'changes' | 'artifacts' | 'search';
export type WorkDetailsMode = 'compact' | 'standard' | 'detailed' | 'verbose';
export type { QueueFlushMode };

export interface PersistedTerminalTab {
  id: string;
  title: string;
  cwd?: string;
  shell?: string;
}

export interface SessionTerminalState {
  open: boolean;
  tabs: PersistedTerminalTab[];
  activeTabId: string | null;
  updatedAt?: number;
}

export interface SessionFilePanelState {
  open: boolean;
  tab: RightPanelTabId;
  openFiles: string[];
  activeFilePath: string | null;
  expandedDirs: string[];
  viewerExpanded?: boolean;
  updatedAt?: number;
}

export const DEFAULT_TERMINAL_SESSION_KEY = '__global__';
export const EMPTY_SESSION_TERMINAL_STATE: SessionTerminalState = {
  open: false,
  tabs: [],
  activeTabId: null,
};
export const EMPTY_SESSION_FILE_PANEL_STATE: SessionFilePanelState = {
  open: false,
  tab: 'files',
  openFiles: [],
  activeFilePath: null,
  expandedDirs: [],
  viewerExpanded: false,
};

export function resolveTerminalSessionKey(sessionId?: string | null): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  return trimmed || DEFAULT_TERMINAL_SESSION_KEY;
}

const RIGHT_PANEL_TABS: readonly RightPanelTabId[] = [
  'files',
  'changes',
  'artifacts',
  'search',
];

const WORK_DETAILS_ORDER: readonly WorkDetailsMode[] = [
  'compact',
  'standard',
  'detailed',
  'verbose',
];

const TERMINAL_TABS_STORAGE_KEY = 'acp:terminal-tabs';
const SESSION_TERMINALS_STORAGE_KEY = 'acp:session-terminals:v1';
const SESSION_FILE_PANELS_STORAGE_KEY = 'acp:session-files:v1';
const MAX_PERSISTED_TERMINAL_SESSIONS = 40;
const MAX_PERSISTED_FILE_SESSIONS = 40;
const MAX_PERSISTED_OPEN_FILES = 30;
const MAX_PERSISTED_EXPANDED_DIRS = 100;
const WEB_CUSTOM_PROMPT_STORAGE_KEY = 'acp:ui:web-custom-prompt';
export const DEFAULT_PANEL_WIDTH = 340;
const UI_PREF_DEBOUNCE_MS = 200;

interface PendingUiPrefWrite {
  cookieName: string;
  localKey: string;
  value: string;
  timer: ReturnType<typeof setTimeout>;
}

const pendingDebouncedUiPrefs = new Map<string, PendingUiPrefWrite>();
let unloadFlushRegistered = false;

export function flushPendingWorkbenchUiPrefs(): void {
  for (const [key, entry] of pendingDebouncedUiPrefs) {
    clearTimeout(entry.timer);
    writeUiPref(entry.cookieName, entry.localKey, entry.value);
    pendingDebouncedUiPrefs.delete(key);
  }
}

function writeUiPrefDebounced(cookieName: string, localKey: string, value: string): void {
  if (!unloadFlushRegistered && typeof window !== 'undefined') {
    unloadFlushRegistered = true;
    window.addEventListener('beforeunload', flushPendingWorkbenchUiPrefs);
    window.addEventListener('pagehide', flushPendingWorkbenchUiPrefs);
  }
  const existing = pendingDebouncedUiPrefs.get(cookieName);
  if (existing) {
    clearTimeout(existing.timer);
  }
  const timer = setTimeout(() => {
    pendingDebouncedUiPrefs.delete(cookieName);
    writeUiPref(cookieName, localKey, value);
  }, UI_PREF_DEBOUNCE_MS);
  pendingDebouncedUiPrefs.set(cookieName, { cookieName, localKey, value, timer });
}

function readBoolPref(cookieName: string, localKey: string, fallback: boolean): boolean {
  const val = readUiPref(cookieName, localKey, fallback ? '1' : '0', ['0', '1'] as const);
  return val === '1';
}

function readClampedIntPref(
  cookieName: string,
  localKey: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = readUiPref(cookieName, localKey, String(fallback));
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function readLocalTextPref(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeLocalTextPref(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (value) {
      window.localStorage.setItem(key, value);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

function sanitizeTerminalTabs(rawTabs: unknown): PersistedTerminalTab[] {
  if (!Array.isArray(rawTabs)) return [];
  const seen = new Set<string>();
  const tabs: PersistedTerminalTab[] = [];
  for (const item of rawTabs) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd : undefined;
    const shell = typeof rec.shell === 'string' && rec.shell.trim() ? rec.shell : undefined;
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    tabs.push({
      id,
      title,
      ...(cwd ? { cwd } : {}),
      ...(shell ? { shell } : {}),
    });
  }
  return tabs;
}

function normalizeSessionTerminalEntry(raw: unknown): SessionTerminalState | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const tabs = sanitizeTerminalTabs(rec.tabs);
  const open = rec.open === true;
  if (!open && tabs.length === 0) return null;
  const rawActive = typeof rec.activeTabId === 'string' ? rec.activeTabId : null;
  const activeTabId =
    rawActive && tabs.some((t) => t.id === rawActive) ? rawActive : (tabs[0]?.id ?? null);
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : undefined;
  return {
    open,
    tabs,
    activeTabId,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function readSessionTerminalsState(): Record<string, SessionTerminalState> {
  if (typeof window === 'undefined') return {};
  try {
    if (typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(SESSION_TERMINALS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const out: Record<string, SessionTerminalState> = {};
          for (const [key, val] of Object.entries(parsed)) {
            if (!key || key.startsWith('draft:')) continue;
            const entry = normalizeSessionTerminalEntry(val);
            if (entry) out[key] = entry;
          }
          return out;
        }
      }
    }
  } catch {
    // Ignore corrupt localStorage payload
  }
  return {};
}

function writeSessionTerminalsState(map: Record<string, SessionTerminalState>): void {
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.localStorage?.setItem !== 'function') return;
    const entries: Array<[string, SessionTerminalState]> = [];
    for (const [key, val] of Object.entries(map)) {
      if (!key || key.startsWith('draft:')) continue;
      if (!val.open && val.tabs.length === 0) continue;
      entries.push([key, val]);
    }
    if (entries.length === 0) {
      if (typeof window.localStorage.removeItem === 'function') {
        window.localStorage.removeItem(SESSION_TERMINALS_STORAGE_KEY);
      }
      return;
    }
    if (entries.length > MAX_PERSISTED_TERMINAL_SESSIONS) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      entries.length = MAX_PERSISTED_TERMINAL_SESSIONS;
    }
    const payload: Record<string, SessionTerminalState> = {};
    for (const [k, v] of entries) {
      payload[k] = v;
    }
    window.localStorage.setItem(SESSION_TERMINALS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore localStorage quota/security errors
  }
}

function readTerminalTabsState(): { tabs: PersistedTerminalTab[]; activeTabId: string | null } {
  if (typeof window === 'undefined') return { tabs: [], activeTabId: null };
  try {
    const raw = window.sessionStorage.getItem(TERMINAL_TABS_STORAGE_KEY);
    if (!raw) return { tabs: [], activeTabId: null };
    const parsed = JSON.parse(raw) as {
      tabs?: unknown;
      activeTabId?: unknown;
    };
    const tabs = sanitizeTerminalTabs(parsed?.tabs);
    const rawActive = typeof parsed?.activeTabId === 'string' ? parsed.activeTabId : null;
    const activeTabId =
      rawActive && tabs.some((t) => t.id === rawActive) ? rawActive : (tabs[0]?.id ?? null);
    return { tabs, activeTabId };
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

function writeTerminalTabsState(tabs: PersistedTerminalTab[], activeTabId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (tabs.length === 0) {
      window.sessionStorage.removeItem(TERMINAL_TABS_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(
        TERMINAL_TABS_STORAGE_KEY,
        JSON.stringify({ tabs, activeTabId }),
      );
    }
  } catch {
    // Ignore sessionStorage errors
  }
}

function sameTerminalTabs(a: PersistedTerminalTab[], b: PersistedTerminalTab[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].title !== b[i].title ||
      a[i].cwd !== b[i].cwd ||
      a[i].shell !== b[i].shell
    ) {
      return false;
    }
  }
  return true;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sanitizeStringList(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

function isEmptyFilePanelEntry(entry: SessionFilePanelState): boolean {
  return (
    !entry.open &&
    entry.tab === 'files' &&
    entry.openFiles.length === 0 &&
    entry.activeFilePath === null &&
    entry.expandedDirs.length === 0 &&
    !entry.viewerExpanded
  );
}

function normalizeSessionFilePanelEntry(raw: unknown): SessionFilePanelState | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const open = rec.open === true;
  const rawTab = typeof rec.tab === 'string' ? rec.tab : 'files';
  const tab: RightPanelTabId = (RIGHT_PANEL_TABS as readonly string[]).includes(rawTab)
    ? (rawTab as RightPanelTabId)
    : 'files';
  const openFiles = sanitizeStringList(rec.openFiles, MAX_PERSISTED_OPEN_FILES);
  const rawActive = typeof rec.activeFilePath === 'string' ? rec.activeFilePath.trim() : null;
  const activeFilePath =
    rawActive && openFiles.includes(rawActive) ? rawActive : (openFiles[0] ?? null);
  const expandedDirs = sanitizeStringList(rec.expandedDirs, MAX_PERSISTED_EXPANDED_DIRS);
  const viewerExpanded = rec.viewerExpanded === true;
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : undefined;
  const entry: SessionFilePanelState = {
    open,
    tab,
    openFiles,
    activeFilePath,
    expandedDirs,
    ...(viewerExpanded ? { viewerExpanded: true } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
  return isEmptyFilePanelEntry(entry) ? null : entry;
}

function readSessionFilePanelsState(): Record<string, SessionFilePanelState> {
  if (typeof window === 'undefined') return {};
  try {
    if (typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(SESSION_FILE_PANELS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const out: Record<string, SessionFilePanelState> = {};
          for (const [key, val] of Object.entries(parsed)) {
            if (!key || key.startsWith('draft:')) continue;
            const entry = normalizeSessionFilePanelEntry(val);
            if (entry) out[key] = entry;
          }
          return out;
        }
      }
    }
  } catch {
    // Ignore corrupt localStorage payload
  }
  return {};
}

function writeSessionFilePanelsState(map: Record<string, SessionFilePanelState>): void {
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.localStorage?.setItem !== 'function') return;
    const entries: Array<[string, SessionFilePanelState]> = [];
    for (const [key, val] of Object.entries(map)) {
      if (!key || key.startsWith('draft:')) continue;
      if (isEmptyFilePanelEntry(val)) continue;
      entries.push([key, val]);
    }
    if (entries.length === 0) {
      if (typeof window.localStorage.removeItem === 'function') {
        window.localStorage.removeItem(SESSION_FILE_PANELS_STORAGE_KEY);
      }
      return;
    }
    if (entries.length > MAX_PERSISTED_FILE_SESSIONS) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      entries.length = MAX_PERSISTED_FILE_SESSIONS;
    }
    const payload: Record<string, SessionFilePanelState> = {};
    for (const [k, v] of entries) {
      payload[k] = v;
    }
    window.localStorage.setItem(SESSION_FILE_PANELS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore localStorage quota/security errors
  }
}

export interface ChatSearchRequest {
  seq: number;
  sessionId?: string;
}

export interface ComposerInsertRequest {
  seq: number;
  sessionId: string | null;
  text: string;
  mode: 'quote' | 'append';
}

export interface WorkbenchUiState {
  sidebarCollapsed: boolean;
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTabId;
  panelWidth: number;
  terminalOpen: boolean;
  terminalMounted: boolean;
  terminalHeight: number;
  activeWorkbenchView: string;
  terminalTabs: PersistedTerminalTab[];
  activeTerminalTabId: string | null;
  sessionTerminals: Record<string, SessionTerminalState>;
  mountedTerminalSessions: string[];
  sessionFilePanels: Record<string, SessionFilePanelState>;
  chatSearchRequest: ChatSearchRequest | null;
  composerInsert: ComposerInsertRequest | null;
  workDetailsMode: WorkDetailsMode;
  queueFlushMode: QueueFlushMode;
  desktopNotifications: boolean;
  terminalFontSize: number;
  terminalShell: string;
  showHiddenFiles: boolean;
  webRichPromptEnabled: boolean;
  webCustomPrompt: string;

  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setRightPanelOpen: (open: boolean) => void;
  setRightPanelTab: (tab: RightPanelTabId) => void;
  openRightPanel: (tab?: RightPanelTabId) => void;
  toggleRightPanel: (tab?: RightPanelTabId) => void;
  setSessionRightPanelOpen: (sessionId: string | null | undefined, open: boolean) => void;
  setSessionRightPanelTab: (sessionId: string | null | undefined, tab: RightPanelTabId) => void;
  openSessionRightPanel: (sessionId: string | null | undefined, tab?: RightPanelTabId) => void;
  toggleSessionRightPanel: (sessionId: string | null | undefined, tab?: RightPanelTabId) => void;
  setSessionViewerExpanded: (sessionId: string | null | undefined, expanded: boolean) => void;
  setSessionOpenFiles: (
    sessionId: string | null | undefined,
    openFiles: readonly string[],
    activeFilePath: string | null,
  ) => void;
  setSessionDirExpanded: (
    sessionId: string | null | undefined,
    dirPath: string,
    expanded: boolean,
  ) => void;
  addSessionExpandedDirs: (
    sessionId: string | null | undefined,
    dirPaths: readonly string[],
  ) => void;
  migrateSessionFilePanel: (fromSessionId: string, toSessionId: string) => void;
  removeSessionFilePanel: (sessionId: string) => void;
  setPanelWidth: (width: number) => void;
  setTerminalOpen: (open: boolean) => void;
  toggleTerminal: () => void;
  ensureSessionTerminalMounted: (sessionId?: string | null) => void;
  setSessionTerminalOpen: (sessionId: string | null | undefined, open: boolean) => void;
  toggleSessionTerminal: (sessionId?: string | null) => void;
  setSessionTerminalTabs: (
    sessionId: string | null | undefined,
    tabs: PersistedTerminalTab[],
    activeTabId?: string | null,
    options?: { open?: boolean },
  ) => void;
  setSessionActiveTerminalTabId: (sessionId: string | null | undefined, id: string | null) => void;
  migrateSessionTerminal: (fromSessionId: string, toSessionId: string) => void;
  removeSessionTerminal: (sessionId: string) => PersistedTerminalTab[];
  setTerminalHeight: (height: number) => void;
  setActiveWorkbenchView: (view: string) => void;
  setTerminalTabs: (tabs: PersistedTerminalTab[], activeTabId?: string | null) => void;
  setActiveTerminalTabId: (id: string | null) => void;
  requestChatSearch: (sessionId?: string) => void;
  insertToComposer: (sessionId: string | null, text: string, mode?: 'quote' | 'append') => void;
  clearComposerInsert: (seq: number) => void;
  setWorkDetailsMode: (mode: WorkDetailsMode) => void;
  cycleWorkDetailsMode: () => WorkDetailsMode;
  setQueueFlushMode: (mode: QueueFlushMode) => void;
  setDesktopNotifications: (enabled: boolean) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalShell: (shell: string) => void;
  toggleShowHiddenFiles: () => void;
  setWebRichPromptEnabled: (enabled: boolean) => void;
  setWebCustomPrompt: (prompt: string) => void;
}

let nextSeq = 1;

const initialTerminalOpen = readBoolPref('acp_term_open', 'acp:ui:term-open', false);
const initialTerminalTabsState = readTerminalTabsState();
const initialSessionTerminals = readSessionTerminalsState();
const initialSessionFilePanels = readSessionFilePanelsState();
const initialQueueFlushMode: QueueFlushMode = readUiPref(
  'acp_queue_flush',
  'acp:ui:queue-flush',
  'all',
  ['all', 'one-by-one'] as const,
);
setCoreQueueFlushMode(initialQueueFlushMode);

export const workbenchUiStore = create<WorkbenchUiState>((set, get) => ({
  sidebarCollapsed: readBoolPref('acp_sidebar_collapsed', 'acp:ui:sidebar-collapsed', false),
  rightPanelOpen: readBoolPref('acp_right_open', 'acp:ui:right-open', false),
  rightPanelTab: readUiPref(
    'acp_right_tab',
    'acp:ui:right-tab',
    'files',
    RIGHT_PANEL_TABS,
  ),
  panelWidth: readClampedIntPref('acp_panel_width', 'acp:ui:panel-width', DEFAULT_PANEL_WIDTH, 220, 680),
  terminalOpen: initialTerminalOpen,
  terminalMounted: initialTerminalOpen,
  terminalHeight: readClampedIntPref('acp_term_height', 'acp:ui:term-height', 240, 140, 560),
  activeWorkbenchView: 'sessions',
  terminalTabs: initialTerminalTabsState.tabs,
  activeTerminalTabId: initialTerminalTabsState.activeTabId,
  sessionTerminals: initialSessionTerminals,
  mountedTerminalSessions: [],
  sessionFilePanels: initialSessionFilePanels,
  chatSearchRequest: null,
  composerInsert: null,
  workDetailsMode: readUiPref(
    'acp_work_details',
    'acp:ui:work-details',
    'standard',
    WORK_DETAILS_ORDER,
  ),
  queueFlushMode: initialQueueFlushMode,
  desktopNotifications: readBoolPref('acp_desktop_notify', 'acp:ui:desktop-notify', true),
  terminalFontSize: readClampedIntPref('acp_term_font', 'acp:ui:term-font', 13, 11, 18),
  terminalShell: readUiPref('acp_term_shell', 'acp:ui:term-shell', ''),
  showHiddenFiles: readBoolPref('acp_show_hidden', 'acp:ui:show-hidden', false),
  webRichPromptEnabled: readBoolPref('acp_web_rich_prompt', 'acp:ui:web-rich-prompt', true),
  webCustomPrompt: readLocalTextPref(WEB_CUSTOM_PROMPT_STORAGE_KEY),

  setSidebarCollapsed: (collapsed) => {
    writeUiPref('acp_sidebar_collapsed', 'acp:ui:sidebar-collapsed', collapsed ? '1' : '0');
    set({ sidebarCollapsed: collapsed });
  },
  toggleSidebarCollapsed: () => {
    const next = !get().sidebarCollapsed;
    writeUiPref('acp_sidebar_collapsed', 'acp:ui:sidebar-collapsed', next ? '1' : '0');
    set({ sidebarCollapsed: next });
  },

  setSessionRightPanelOpen: (sessionId, open) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    if (prev.open === open && Object.prototype.hasOwnProperty.call(state.sessionFilePanels, key)) {
      if (key === resolveTerminalSessionKey(acpStore.getState().activeSessionId) && state.rightPanelOpen !== open) {
        set({ rightPanelOpen: open });
      }
      return;
    }
    const nextEntry: SessionFilePanelState = { ...prev, open, updatedAt: Date.now() };
    const nextMap = { ...state.sessionFilePanels };
    if (isEmptyFilePanelEntry(nextEntry)) {
      delete nextMap[key];
    } else {
      nextMap[key] = nextEntry;
    }
    writeSessionFilePanelsState(nextMap);
    const isActive = key === resolveTerminalSessionKey(acpStore.getState().activeSessionId);
    set({
      sessionFilePanels: nextMap,
      ...(isActive ? { rightPanelOpen: open } : {}),
    });
  },
  setSessionRightPanelTab: (sessionId, tab) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    if (prev.tab === tab && Object.prototype.hasOwnProperty.call(state.sessionFilePanels, key)) {
      if (key === resolveTerminalSessionKey(acpStore.getState().activeSessionId) && state.rightPanelTab !== tab) {
        set({ rightPanelTab: tab });
      }
      return;
    }
    const nextEntry: SessionFilePanelState = { ...prev, tab, updatedAt: Date.now() };
    const nextMap = { ...state.sessionFilePanels };
    if (isEmptyFilePanelEntry(nextEntry)) {
      delete nextMap[key];
    } else {
      nextMap[key] = nextEntry;
    }
    writeSessionFilePanelsState(nextMap);
    const isActive = key === resolveTerminalSessionKey(acpStore.getState().activeSessionId);
    set({
      sessionFilePanels: nextMap,
      ...(isActive ? { rightPanelTab: tab } : {}),
    });
  },
  openSessionRightPanel: (sessionId, tab) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    const nextTab = tab ?? prev.tab;
    const nextEntry: SessionFilePanelState = {
      ...prev,
      open: true,
      tab: nextTab,
      updatedAt: Date.now(),
    };
    const nextMap = { ...state.sessionFilePanels, [key]: nextEntry };
    writeSessionFilePanelsState(nextMap);
    const isActive = key === resolveTerminalSessionKey(acpStore.getState().activeSessionId);
    set({
      sessionFilePanels: nextMap,
      ...(isActive ? { rightPanelOpen: true, rightPanelTab: nextTab } : {}),
    });
  },
  toggleSessionRightPanel: (sessionId, tab) => {
    const key = resolveTerminalSessionKey(sessionId);
    const prev = get().sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    if (tab && (!prev.open || prev.tab !== tab)) {
      get().openSessionRightPanel(key, tab);
      return;
    }
    get().setSessionRightPanelOpen(key, !prev.open);
  },
  setSessionViewerExpanded: (sessionId, expanded) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    if (Boolean(prev.viewerExpanded) === expanded) return;
    const nextEntry: SessionFilePanelState = {
      ...prev,
      viewerExpanded: expanded,
      updatedAt: Date.now(),
    };
    const nextMap = { ...state.sessionFilePanels };
    if (isEmptyFilePanelEntry(nextEntry)) {
      delete nextMap[key];
    } else {
      nextMap[key] = nextEntry;
    }
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },
  setSessionOpenFiles: (sessionId, openFiles, activeFilePath) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    const cleanFiles = sanitizeStringList(openFiles, MAX_PERSISTED_OPEN_FILES);
    const resolvedActive =
      activeFilePath && cleanFiles.includes(activeFilePath)
        ? activeFilePath
        : (cleanFiles[0] ?? null);
    if (
      sameStringArray(prev.openFiles, cleanFiles) &&
      prev.activeFilePath === resolvedActive
    ) {
      return;
    }
    const nextEntry: SessionFilePanelState = {
      ...prev,
      openFiles: cleanFiles,
      activeFilePath: resolvedActive,
      updatedAt: Date.now(),
    };
    const nextMap = { ...state.sessionFilePanels };
    if (isEmptyFilePanelEntry(nextEntry)) {
      delete nextMap[key];
    } else {
      nextMap[key] = nextEntry;
    }
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },
  setSessionDirExpanded: (sessionId, dirPath, expanded) => {
    const cleanDir = dirPath.trim();
    if (!cleanDir) return;
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    const has = prev.expandedDirs.includes(cleanDir);
    if (expanded === has) return;
    const nextDirs = expanded
      ? [...prev.expandedDirs, cleanDir].slice(-MAX_PERSISTED_EXPANDED_DIRS)
      : prev.expandedDirs.filter((p) => p !== cleanDir);
    const nextEntry: SessionFilePanelState = {
      ...prev,
      expandedDirs: nextDirs,
      updatedAt: Date.now(),
    };
    const nextMap = { ...state.sessionFilePanels };
    if (isEmptyFilePanelEntry(nextEntry)) {
      delete nextMap[key];
    } else {
      nextMap[key] = nextEntry;
    }
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },
  addSessionExpandedDirs: (sessionId, dirPaths) => {
    const clean = dirPaths.map((p) => p.trim()).filter(Boolean);
    if (clean.length === 0) return;
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prev = state.sessionFilePanels[key] ?? EMPTY_SESSION_FILE_PANEL_STATE;
    const setDirs = new Set(prev.expandedDirs);
    let changed = false;
    for (const d of clean) {
      if (!setDirs.has(d)) {
        setDirs.add(d);
        changed = true;
      }
    }
    if (!changed) return;
    const nextDirs = Array.from(setDirs).slice(-MAX_PERSISTED_EXPANDED_DIRS);
    const nextEntry: SessionFilePanelState = {
      ...prev,
      expandedDirs: nextDirs,
      updatedAt: Date.now(),
    };
    const nextMap = { ...state.sessionFilePanels, [key]: nextEntry };
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },
  migrateSessionFilePanel: (fromSessionId, toSessionId) => {
    const fromKey = resolveTerminalSessionKey(fromSessionId);
    const toKey = resolveTerminalSessionKey(toSessionId);
    if (fromKey === toKey) return;
    const state = get();
    const source = state.sessionFilePanels[fromKey];
    if (!source) return;
    const nextMap = { ...state.sessionFilePanels };
    delete nextMap[fromKey];
    nextMap[toKey] = { ...source, updatedAt: Date.now() };
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },
  removeSessionFilePanel: (sessionId) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    if (!Object.prototype.hasOwnProperty.call(state.sessionFilePanels, key)) return;
    const nextMap = { ...state.sessionFilePanels };
    delete nextMap[key];
    writeSessionFilePanelsState(nextMap);
    set({ sessionFilePanels: nextMap });
  },

  setRightPanelOpen: (open) => {
    get().setSessionRightPanelOpen(acpStore.getState().activeSessionId, open);
  },
  setRightPanelTab: (tab) => {
    get().setSessionRightPanelTab(acpStore.getState().activeSessionId, tab);
  },
  openRightPanel: (tab) => {
    get().openSessionRightPanel(acpStore.getState().activeSessionId, tab);
  },
  toggleRightPanel: (tab) => {
    get().toggleSessionRightPanel(acpStore.getState().activeSessionId, tab);
  },

  setPanelWidth: (width) => {
    const clamped = Math.max(220, Math.min(680, Math.round(width)));
    if (clamped !== get().panelWidth) {
      set({ panelWidth: clamped });
    }
    writeUiPrefDebounced('acp_panel_width', 'acp:ui:panel-width', String(clamped));
  },

  ensureSessionTerminalMounted: (sessionId) => {
    const key = resolveTerminalSessionKey(sessionId);
    set((s) =>
      s.mountedTerminalSessions.includes(key)
        ? s
        : {
            mountedTerminalSessions: [...s.mountedTerminalSessions, key],
            terminalMounted: true,
          },
    );
  },

  setSessionTerminalOpen: (sessionId, open) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prevEntry = state.sessionTerminals[key] ?? EMPTY_SESSION_TERMINAL_STATE;
    const nextMounted =
      open && !state.mountedTerminalSessions.includes(key)
        ? [...state.mountedTerminalSessions, key]
        : state.mountedTerminalSessions;
    const nextMap = { ...state.sessionTerminals };
    if (!open && prevEntry.tabs.length === 0) {
      delete nextMap[key];
    } else {
      nextMap[key] = {
        ...prevEntry,
        open,
        updatedAt: Date.now(),
      };
    }
    writeSessionTerminalsState(nextMap);
    set({
      sessionTerminals: nextMap,
      mountedTerminalSessions: nextMounted,
      terminalOpen: open,
      terminalMounted: state.terminalMounted || open,
    });
  },

  toggleSessionTerminal: (sessionId) => {
    const target = sessionId !== undefined ? sessionId : acpStore.getState().activeSessionId;
    const key = resolveTerminalSessionKey(target);
    const currentOpen = get().sessionTerminals[key]?.open ?? false;
    get().setSessionTerminalOpen(key, !currentOpen);
  },

  setSessionTerminalTabs: (sessionId, tabs, activeTabId, options) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prevEntry = state.sessionTerminals[key] ?? EMPTY_SESSION_TERMINAL_STATE;
    const nextOpen = options?.open !== undefined ? options.open : prevEntry.open;
    const resolvedActive =
      activeTabId !== undefined
        ? activeTabId && tabs.some((t) => t.id === activeTabId)
          ? activeTabId
          : (tabs[0]?.id ?? null)
        : prevEntry.activeTabId && tabs.some((t) => t.id === prevEntry.activeTabId)
          ? prevEntry.activeTabId
          : (tabs[0]?.id ?? null);
    if (
      sameTerminalTabs(prevEntry.tabs, tabs) &&
      prevEntry.activeTabId === resolvedActive &&
      prevEntry.open === nextOpen
    ) {
      return;
    }
    const nextMap = { ...state.sessionTerminals };
    if (!nextOpen && tabs.length === 0) {
      delete nextMap[key];
    } else {
      nextMap[key] = {
        open: nextOpen,
        tabs,
        activeTabId: resolvedActive,
        updatedAt: Date.now(),
      };
    }
    writeSessionTerminalsState(nextMap);
    const nextMounted =
      tabs.length > 0 && !state.mountedTerminalSessions.includes(key)
        ? [...state.mountedTerminalSessions, key]
        : state.mountedTerminalSessions;
    const isGlobal = key === DEFAULT_TERMINAL_SESSION_KEY;
    if (isGlobal) {
      writeTerminalTabsState(tabs, resolvedActive);
    }
    set({
      sessionTerminals: nextMap,
      mountedTerminalSessions: nextMounted,
      ...(isGlobal ? { terminalTabs: tabs, activeTerminalTabId: resolvedActive } : {}),
      ...(options?.open !== undefined &&
      key === resolveTerminalSessionKey(acpStore.getState().activeSessionId)
        ? { terminalOpen: nextOpen }
        : {}),
    });
  },

  setSessionActiveTerminalTabId: (sessionId, id) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const prevEntry = state.sessionTerminals[key];
    if (!prevEntry) return;
    const resolved =
      id && prevEntry.tabs.some((t) => t.id === id) ? id : (prevEntry.tabs[0]?.id ?? null);
    if (prevEntry.activeTabId === resolved) return;
    const nextMap = {
      ...state.sessionTerminals,
      [key]: {
        ...prevEntry,
        activeTabId: resolved,
        updatedAt: Date.now(),
      },
    };
    writeSessionTerminalsState(nextMap);
    set({
      sessionTerminals: nextMap,
      ...(key === DEFAULT_TERMINAL_SESSION_KEY ? { activeTerminalTabId: resolved } : {}),
    });
  },

  migrateSessionTerminal: (fromSessionId, toSessionId) => {
    const fromKey = resolveTerminalSessionKey(fromSessionId);
    const toKey = resolveTerminalSessionKey(toSessionId);
    if (fromKey === toKey) return;
    const state = get();
    const source = state.sessionTerminals[fromKey];
    const wasMounted = state.mountedTerminalSessions.includes(fromKey);
    if (!source && !wasMounted) return;
    const nextMap = { ...state.sessionTerminals };
    if (source) {
      delete nextMap[fromKey];
      nextMap[toKey] = { ...source, updatedAt: Date.now() };
      writeSessionTerminalsState(nextMap);
    }
    const nextMounted = state.mountedTerminalSessions.filter((k) => k !== fromKey);
    if (wasMounted && !nextMounted.includes(toKey)) {
      nextMounted.push(toKey);
    }
    set({
      sessionTerminals: nextMap,
      mountedTerminalSessions: nextMounted,
    });
  },

  removeSessionTerminal: (sessionId) => {
    const key = resolveTerminalSessionKey(sessionId);
    const state = get();
    const existing = state.sessionTerminals[key];
    const removedTabs = existing?.tabs ?? [];
    if (!existing && !state.mountedTerminalSessions.includes(key)) {
      return removedTabs;
    }
    const nextMap = { ...state.sessionTerminals };
    delete nextMap[key];
    writeSessionTerminalsState(nextMap);
    set({
      sessionTerminals: nextMap,
      mountedTerminalSessions: state.mountedTerminalSessions.filter((k) => k !== key),
    });
    return removedTabs;
  },

  setTerminalOpen: (open) => {
    get().setSessionTerminalOpen(acpStore.getState().activeSessionId, open);
  },
  toggleTerminal: () => {
    get().toggleSessionTerminal(acpStore.getState().activeSessionId);
  },

  setTerminalHeight: (height) => {
    const clamped = Math.max(140, Math.min(560, Math.round(height)));
    if (clamped !== get().terminalHeight) {
      set({ terminalHeight: clamped });
    }
    writeUiPrefDebounced('acp_term_height', 'acp:ui:term-height', String(clamped));
  },

  setActiveWorkbenchView: (view) =>
    set((s) => (s.activeWorkbenchView === view ? s : { activeWorkbenchView: view })),

  setTerminalTabs: (tabs, activeTabId) => {
    get().setSessionTerminalTabs(acpStore.getState().activeSessionId, tabs, activeTabId);
  },

  setActiveTerminalTabId: (id) => {
    get().setSessionActiveTerminalTabId(acpStore.getState().activeSessionId, id);
  },

  requestChatSearch: (sessionId) =>
    set({ chatSearchRequest: { seq: nextSeq++, sessionId } }),

  insertToComposer: (sessionId, text, mode = 'quote') =>
    set({ composerInsert: { seq: nextSeq++, sessionId, text, mode } }),

  clearComposerInsert: (seq) =>
    set((s) => (s.composerInsert?.seq === seq ? { composerInsert: null } : s)),

  setWorkDetailsMode: (mode) => {
    writeUiPref('acp_work_details', 'acp:ui:work-details', mode);
    set({ workDetailsMode: mode });
  },
  cycleWorkDetailsMode: () => {
    const cur = get().workDetailsMode;
    const idx = WORK_DETAILS_ORDER.indexOf(cur);
    const next = WORK_DETAILS_ORDER[(idx + 1) % WORK_DETAILS_ORDER.length];
    writeUiPref('acp_work_details', 'acp:ui:work-details', next);
    set({ workDetailsMode: next });
    return next;
  },

  setQueueFlushMode: (mode) => {
    writeUiPref('acp_queue_flush', 'acp:ui:queue-flush', mode);
    setCoreQueueFlushMode(mode);
    set({ queueFlushMode: mode });
  },

  setDesktopNotifications: (enabled) => {
    writeUiPref('acp_desktop_notify', 'acp:ui:desktop-notify', enabled ? '1' : '0');
    set({ desktopNotifications: enabled });
  },

  setTerminalFontSize: (size) => {
    const clamped = Math.max(11, Math.min(18, Math.round(size)));
    writeUiPref('acp_term_font', 'acp:ui:term-font', String(clamped));
    set({ terminalFontSize: clamped });
  },

  setTerminalShell: (shell) => {
    const trimmed = shell.trim();
    writeUiPref('acp_term_shell', 'acp:ui:term-shell', trimmed);
    set({ terminalShell: trimmed });
  },

  toggleShowHiddenFiles: () => {
    const next = !get().showHiddenFiles;
    writeUiPref('acp_show_hidden', 'acp:ui:show-hidden', next ? '1' : '0');
    set({ showHiddenFiles: next });
  },

  setWebRichPromptEnabled: (enabled) => {
    writeUiPref('acp_web_rich_prompt', 'acp:ui:web-rich-prompt', enabled ? '1' : '0');
    set({ webRichPromptEnabled: enabled });
  },

  setWebCustomPrompt: (prompt) => {
    writeLocalTextPref(WEB_CUSTOM_PROMPT_STORAGE_KEY, prompt);
    set({ webCustomPrompt: prompt });
  },
}));
