import { createContext, useContext, type ReactNode } from 'react';
import type {
  PlatformStorage,
  PlatformKind,
  PlatformOS,
  FileTreeNode,
  FileTreeWatchCallbacks,
  FileTreeWatcher,
  HostFileSystem,
  HostDialogs,
  HostTerminal,
  HostTerminalOptions,
  HostRequestContext,
  Skill,
} from '@acp-components/core';

/**
 * File-system slice — shared by the file tree, FileViewer, and ACP v1
 * read/write callbacks. A read-only host omits `writeFileContent`; a host that
 * cannot watch omits `watchFileTree`.
 */
export interface HostSearchFileEntry {
  path: string;
  relPath: string;
  name: string;
  kind: 'file' | 'directory';
}

export interface HostContentSearchMatch {
  path: string;
  relPath: string;
  line: number;
  column: number;
  text: string;
}

export interface HostContentSearchResult {
  matches: HostContentSearchMatch[];
  truncated: boolean;
}

export interface FileSystem extends HostFileSystem {
  /** Read a directory's direct children. */
  readDirectory(path: string, options?: { showHidden?: boolean }): Promise<FileTreeNode[]>;
  /** Create a new directory on the host. */
  createDirectory?(path: string): Promise<void>;
  // ACP calls inherited read/write methods with request context. Hosts enforce
  // workspace and permission policy here before accessing native files.
  /**
   * Subscribe to file-tree changes. Watching is per-workspace: the host creates
   * the watcher once, then the caller `subscribe(cwd)`s each workspace as it
   * appears, `unsubscribe(cwd)`s as it is removed, and `dispose()`s on teardown.
   * A host that does not support watching may omit this or return `void`.
   */
  watchFileTree?(callbacks: FileTreeWatchCallbacks): FileTreeWatcher | void;
  /** Fuzzy search files and directories inside a workspace cwd (used by @mention & Cmd+K). */
  searchFiles?(cwd: string, query: string, limit?: number): Promise<HostSearchFileEntry[]>;
  /** Full-text workspace content search (ripgrep-backed on host). */
  searchContent?(
    cwd: string,
    query: string,
    options?: { caseSensitive?: boolean; regex?: boolean; glob?: string; limit?: number },
  ): Promise<HostContentSearchResult>;
  /** Build a URL for raw file preview (e.g. images, PDF, media) or attachment download. */
  getFileRawUrl?(path: string, download?: boolean): string;
  /** Upload a local browser File into a target directory on the host. */
  uploadFile?(dir: string, file: File): Promise<{ path: string; size: number }>;
}

/**
 * User-interaction slice — external links, native pickers, notifications.
 */
export interface Dialogs extends HostDialogs {
  /** Open an external URL in the host's default way. */
  openLink(url: string): void;
  /**
   * Native file-system picker. `directory: true` (default) picks a directory,
   * `false` picks a file. Returns the chosen path or `null` on cancel.
   */
  openFilePicker(opts?: { directory?: boolean; title?: string }): Promise<string | null>;
  /** Show a host notification (toast / system notification). */
  notify(title: string, description?: string, href?: string): Promise<void>;
}

/**
 * Clipboard slice — system clipboard access (copy text, optionally read).
 * Hosts that cannot back clipboard access (or only support write) omit the
 * slice or the relevant methods; callers guard with `?.`.
 */
export interface Clipboard {
  /** Write text to the system clipboard. */
  writeText(text: string): Promise<void>;
  /**
   * Read text from the system clipboard. Optional — many hosts cannot read
   * (browser permission restrictions, no plugin wired). Callers must handle
   * absence / rejection.
   */
  readText?(): Promise<string>;
}

/**
 * External-editor integration. When provided, opening a file is delegated to
 * the host (e.g. it launches the user's `$EDITOR`) and the built-in
 * FileViewer is bypassed. Omit it to keep opening in-panel. This is a
 * dedicated, explicit capability — not a side effect of some event bus.
 */
export type OpenExternalEditor = (path: string, line?: number | null) => void;

/** ACP v1 client-owned terminals. */
export interface PlatformTerminal {
  create(options: HostTerminalOptions, context: HostRequestContext): Promise<HostTerminal>;
}

/**
 * Native menu bar integration slice. A desktop host that owns a native menu
 * bar (Tauri, Electron) implements this so application-level keyboard shortcuts
 * are driven by the OS menu system instead of (or in addition to) the webview
 * `keydown` listener. Web hosts omit it entirely - `useActions` falls back to
 * `useHotkey` for every shortcut.
 *
 * The flow: the React layer registers a set of named actions (id + label +
 * shortcut spec + optional submenu). The host maps these to native menu items
 * (translating "Mod" to its own cross-platform accelerator, e.g. Tauri's
 * `CmdOrCtrl+`). When the user clicks a menu item or triggers its accelerator,
 * the host calls back with the action id, and `useActions` routes it to the
 * registered handler. On Tauri, the per-item `action` callback (a Tauri
 * Channel) is the primary dispatch path; the Rust `on_menu_event` handler
 * emits a `menu-action` event as a secondary fallback.
 *
 * ALL actions are also registered via the webview `useHotkey` keydown listener
 * as a universal fallback. On desktop hosts with a native menu, the OS
 * intercepts the accelerator before the webview sees the keydown, so only one
 * path fires. When the native menu is unavailable (web) or not yet built, the
 * webview listener is the sole dispatch path.
 */
export interface PlatformMenu {
  /**
   * Register actions as native menu items. Called whenever the action set
   * changes. Every host that declares `platform.menu` must implement this -
   * the menu is built dynamically from the React action registry (e.g. via
   * the Tauri JS menu API), not statically in native code.
   */
  setActions(actions: MenuAction[]): void;
  /**
   * Subscribe to native menu-item activations (click + accelerator trigger).
   * The handler receives the action id. Returns an unsubscribe fn.
   */
  onAction(handler: (actionId: string) => void): () => void;
}

/**
 * A single action in the shared action registry. Actions with a `submenu` are
 * rendered as native menu items (when `Platform.menu` exists) for display and
 * discoverability. ALL actions are dispatched via the webview `useHotkey`
 * listener regardless of `submenu` or platform; on desktop the OS intercepts
 * the menu accelerator before the webview, so only one path fires.
 */
export interface MenuAction {
  /** Stable unique id, e.g. 'new-session', 'open-settings'. */
  id: string;
  /** Display label (already i18n-resolved by the caller). */
  label: string;
  /** Shortcut spec in the shared format, e.g. 'Mod+N'. */
  shortcut: string;
  /** Submenu path, e.g. 'File'. When set, this action is a menu item. */
  submenu?: string;
  /** Insert a separator before this item in the menu. */
  separatorBefore?: boolean;
  /** Whether the menu item is enabled (clickable). Default true. */
  enabled?: boolean;
}

/**
 * System / lifecycle slice. All members optional - a host that cannot back
 * them (e.g. a browser) omits the whole slice or the relevant methods.
 *
 * `getLocale` centralizes locale detection so the UI never reaches for
 * `navigator.language` directly: web delegates to the browser, a desktop host
 * reads the OS system locale. `onLocaleChanged` lets a host push live changes
 * (e.g. the user switches their system language while the app runs).
 */
export interface PlatformSystem {
  /**
   * Current system locale, as a BCP-47 tag the host can determine (e.g.
   * `navigator.language`, or the OS locale on desktop). `undefined` when the
   * host cannot determine one — callers fall back to their own default.
   */
  getLocale?(): string | undefined;
  /**
   * Subscribe to system-locale changes. Returns an unsubscribe fn. Optional —
   * hosts that cannot watch locale changes omit it; callers then rely on the
   * initial `getLocale` snapshot only.
   */
  onLocaleChanged?(handler: (locale: string | undefined) => void): () => void;
}

/**
 * Environment-agnostic native-capability contract, sharded into cohesive slices.
 *
 * UI components consume this via `usePlatform()` and must NOT touch host-native
 * APIs (`window.prompt`, `localStorage`, `@tauri-apps/plugin-*`, …) directly.
 * Each host (web demo, Tauri template, …) provides its own implementation
 * (`createWebPlatform` / `createTauriPlatform`) and injects it through
 * `<PlatformProvider>`.
 *
 * `Platform` is **orthogonal** to `AcpContext`: the former owns native
 * capabilities (dialogs, file tree, persistence, external editor, updates),
 * the latter owns agent connection / session state. Agent transport is
 * configured via `AgentConfig.transport` on `AcpProvider` and is NOT part of
 * `Platform`.
 *
 * Capability is expressed by slice / method presence: `fs?`, `dialogs?`,
 * `clipboard?`, `updater?`, `system?`, `process?`, `openExternalEditor?` are
 * optional, and callers guard with `?.` at the use site. `storage` is the one
 * always-required slice (i18n and workspace persistence both depend on it).
 *
 * Note: workspace load/save was previously on this interface; it has moved to
 * the `useWorkspacesPersistence` hook, which is built on `storage`.
 */
export interface HostUsageRow {
  model: string;
  metric: string;
  percent: string;
  resetAt?: string;
}

export interface HostSettingsData {
  path: string;
  settings: Record<string, unknown>;
  revision?: string;
}

export interface HostModelEntry {
  id: string;
  name: string;
}

export interface HostStatusData {
  usage: HostUsageRow[];
  usageRaw: string;
  plugins: string;
  mcp: string;
  models?: HostModelEntry[];
}

export interface HostQuotaBucket {
  id: string;
  name: string;
  window: 'weekly' | '5h' | string;
  remainingFraction: number;
  resetTime?: string;
  description?: string;
}

export interface HostQuotaGroup {
  name: string;
  description?: string;
  buckets: HostQuotaBucket[];
}

export interface HostQuotaData {
  groups: HostQuotaGroup[];
  description?: string;
  fetchedAt: string;
}

export interface HostAgyInstallProgress {
  state: 'idle' | 'fetching_manifest' | 'downloading' | 'verifying' | 'installed' | 'error';
  platformKey?: string;
  version?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  installedPath?: string;
  message?: string;
  error?: string;
}

export interface HostAgyBootstrapStatus {
  installed: boolean;
  agyBin: string;
  version?: string;
  authenticated: boolean;
  account?: string;
  method?: string;
  raw?: string;
  error?: string;
  platformKey: string | null;
  defaultInstallPath: string;
  install: HostAgyInstallProgress;
  pendingLogin: { loginId: string; authUrl: string; createdAt: string } | null;
}

export interface HostAgyWebBuildInfo {
  version: string;
  commit: string;
  buildDate?: string;
  compiled?: boolean;
  runtime?: string;
  platform?: string;
}

export interface HostAgyWebConfigData {
  path: string;
  config: {
    proxy: string;
    noProxy: string;
    agyBin?: string;
  };
  effectiveProxy: string;
  proxySource: 'cli' | 'env' | 'config' | 'none';
  effectiveNoProxy: string;
  daemonProxy?: string;
  daemonMode?: 'proxy' | 'embedded';
  agyBin?: string;
  daemonRestartRequired?: boolean;
  build?: HostAgyWebBuildInfo;
  daemonBuild?: {
    version?: string;
    commit?: string;
    buildDate?: string;
  };
}

export interface PlatformHostSettings {
  loadSettings(): Promise<HostSettingsData>;
  saveSettings(settings: Record<string, unknown>, expectedRevision?: string): Promise<HostSettingsData>;
  loadStatus(): Promise<HostStatusData>;
  loadQuota?(options?: { force?: boolean }): Promise<HostQuotaData>;
  loadAgyWebConfig?(): Promise<HostAgyWebConfigData | null>;
  saveAgyWebConfig?(patch: {
    proxy?: string;
    noProxy?: string;
    agyBin?: string;
    reloadDaemon?: boolean;
  }): Promise<HostAgyWebConfigData>;
  loadBootstrapStatus?(): Promise<HostAgyBootstrapStatus | null>;
  installAgy?(options?: {
    force?: boolean;
    wait?: boolean;
  }): Promise<{ ok: boolean; started?: boolean; progress: HostAgyInstallProgress }>;
  subscribeInstallProgress?(onProgress: (progress: HostAgyInstallProgress) => void): () => void;
  startAgyLogin?(): Promise<{ loginId: string; authUrl: string }>;
  submitAgyLoginCode?(loginId: string, code: string): Promise<{ ok: boolean; error?: string }>;
  cancelAgyLogin?(): Promise<void>;
  logoutAgy?(): Promise<{ ok: boolean; message?: string }>;
}

export interface HostSessionSubagent {
  sessionId: string;
  role: string;
  typeName?: string;
  status: 'running' | 'completed';
  createdAt?: string;
  logPath?: string;
}

export interface HostSessionBackgroundTask {
  taskId: string;
  toolCallId?: string;
  summary: string;
  commandLine?: string;
  status: 'running' | 'completed' | 'cancelled';
  createdAt?: string;
  completedAt?: string;
  logPath?: string;
  tail?: string;
}

export interface HostSessionUsage {
  used: number;
  size: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model?: string;
}

export interface HostSessionActivity {
  runningTasks: number;
  runningSubagents: number;
  activePrompt: boolean;
  pendingPermission?: boolean;
}

export interface HostSessionArtifact {
  path: string;
  name: string;
  relPath: string;
  kind: 'artifact' | 'edited_file' | 'scratch';
  size?: number;
  modifiedAt?: string;
}

export interface HostSessionSearchHit {
  sessionId: string;
  snippet: string;
  matchCount: number;
}

export interface HostSessionRuntime {
  subagents: HostSessionSubagent[];
  tasks: HostSessionBackgroundTask[];
  usage?: HostSessionUsage;
  activePrompt?: boolean;
  editedFiles?: string[];
}

export interface HostKillTaskResult {
  ok: boolean;
  killedPids?: number[];
  status?: 'completed' | 'cancelled';
  alreadyExited?: boolean;
  message?: string;
}

export interface HostSessionInternalEvent {
  stepIndex: number;
  kind: 'compaction' | 'agent_message' | 'system_notice';
  userTurnIndex: number;
  turnStartStepIndex?: number;
  createdAt?: string;
  sender?: string;
  senderLabel?: string;
  content: string;
  truncated?: boolean;
  tokens?: {
    input?: number;
    cacheRead?: number;
    output?: number;
  };
}

export interface HostActiveRuleFile {
  path: string;
  label: string;
  scope: 'global' | 'workspace';
  content: string;
}

export interface HostSessionInternalEventsResponse {
  events: HostSessionInternalEvent[];
  rules: HostActiveRuleFile[];
  systemPromptAppend?: string | null;
}

export interface PlatformSessionInspector {
  getRuntime(sessionId: string): Promise<HostSessionRuntime>;
  getSessionsActivity?(sessionIds: string[]): Promise<Record<string, HostSessionActivity>>;
  subscribeTaskTails?(
    sessionId: string,
    taskIds: string[],
    onTails: (tails: Record<string, string>) => void,
  ): () => void;
  killTask?(sessionId: string, taskId: string, commandLine?: string): Promise<HostKillTaskResult>;
  dismissSubagent?(sessionId: string, subagentId: string): Promise<{ ok: boolean; message?: string }>;
  getArtifacts?(sessionId: string): Promise<HostSessionArtifact[]>;
  searchTranscripts?(query: string, sessionIds: string[], limit?: number): Promise<HostSessionSearchHit[]>;
  getInternalEvents?(sessionId: string, cwd?: string | null): Promise<HostSessionInternalEventsResponse>;
  getInternalEventFullContent?(sessionId: string, stepIndex: number): Promise<string | null>;
}

export type HostGitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
export type HostGitDiffScope = 'all' | 'staged' | 'unstaged';

export interface HostGitChangedFile {
  path: string;
  relPath: string;
  status: HostGitFileStatus;
  staged: boolean;
  unstaged?: boolean;
  additions: number;
  deletions: number;
}

export interface HostGitStatus {
  isGitRepo: boolean;
  root: string | null;
  branch: string | null;
  files: HostGitChangedFile[];
}

export interface HostGitDiff {
  path: string;
  relPath: string;
  original: string;
  modified: string;
  unified: string;
  status: HostGitFileStatus;
  scope?: string;
  isBinary?: boolean;
}

export interface HostGitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface PlatformGit {
  getStatus(cwd: string): Promise<HostGitStatus>;
  getDiff(cwd: string, relPath: string, scope?: HostGitDiffScope): Promise<HostGitDiff>;
  revertFile(cwd: string, relPath: string): Promise<void>;
  stageFile?(cwd: string, relPath: string): Promise<void>;
  unstageFile?(cwd: string, relPath: string): Promise<void>;
  stageAll?(cwd: string): Promise<void>;
  unstageAll?(cwd: string): Promise<void>;
  commit?(cwd: string, message: string): Promise<{ ok: boolean; output: string }>;
  getLog?(cwd: string, limit?: number): Promise<HostGitCommit[]>;
  getCommitFiles?(cwd: string, hash: string): Promise<HostGitChangedFile[]>;
  getCommitDiff?(cwd: string, hash: string, relPath: string): Promise<HostGitDiff>;
}

export interface HostSessionPrefs {
  pinned: string[];
  order?: string[];
  archived: string[];
  titles: Record<string, string>;
}

export type SessionPrefPatch =
  | { op: 'pin'; sessionId: string }
  | { op: 'unpin'; sessionId: string }
  | { op: 'reorderPinned'; order: string[] }
  | { op: 'promote'; sessionId: string }
  | { op: 'reorderOrder'; order: string[] }
  | { op: 'archive'; sessionId: string }
  | { op: 'unarchive'; sessionId: string }
  | { op: 'rename'; sessionId: string; title: string };

export interface PlatformSessionPrefs {
  load(): Promise<HostSessionPrefs>;
  save(prefs: HostSessionPrefs): Promise<HostSessionPrefs>;
  patch?(patch: SessionPrefPatch): Promise<HostSessionPrefs>;
}

export interface HostTerminalShell {
  path: string;
  name: string;
}

export interface HostTerminalShellsResult {
  defaultShell: string;
  shells: HostTerminalShell[];
}

export interface PlatformWebTerminal {
  getWsUrl(
    cwd: string,
    options?: { termId?: string; reset?: boolean; shell?: string },
  ): string;
  killSession?(termId: string): Promise<void>;
  listShells?(): Promise<HostTerminalShellsResult>;
}

export interface HostSharedImageAttachment {
  name?: string;
  mimeType: string;
  dataUrl: string;
}

export interface HostSharedToolSummary {
  title: string;
  status: string;
}

export interface HostSharedMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: HostSharedImageAttachment[];
  attachments?: string[];
  thought?: string;
  toolSummaries?: HostSharedToolSummary[];
}

export interface HostSessionShareSummary {
  shareId: string;
  sessionId: string;
  title: string;
  showTitle?: boolean;
  createdAt: string;
  updatedAt?: string;
  messageCount: number;
}

export interface HostSessionShareDetail extends HostSessionShareSummary {
  version: 1;
  messages: HostSharedMessage[];
  selectedBlockIds?: string[];
}

export interface HostSessionShareSnapshot {
  version: 1;
  shareId: string;
  title: string;
  showTitle?: boolean;
  createdAt: string;
  updatedAt?: string;
  messageCount: number;
  messages: HostSharedMessage[];
}

export interface PlatformShares {
  create(input: {
    sessionId: string;
    title: string;
    showTitle?: boolean;
    messages: HostSharedMessage[];
    selectedBlockIds?: string[];
  }): Promise<HostSessionShareSummary>;
  get?(shareId: string): Promise<HostSessionShareDetail | null>;
  update?(
    shareId: string,
    input: {
      title: string;
      showTitle?: boolean;
      messages: HostSharedMessage[];
      selectedBlockIds?: string[];
    },
  ): Promise<HostSessionShareSummary>;
  list(sessionId?: string): Promise<HostSessionShareSummary[]>;
  remove(shareId: string): Promise<boolean>;
}

export interface HostQuickChatSegment {
  sessionId: string;
  createdAt: string;
  clearedAt?: string;
  summary?: string;
  turnCount?: number;
}

export interface HostQuickChatState {
  version: 1;
  cwd: string;
  indexFilePath?: string;
  segments: HostQuickChatSegment[];
}

export interface PlatformQuickChat {
  load(): Promise<HostQuickChatState>;
  appendSegment(sessionId: string): Promise<HostQuickChatState>;
  clear(): Promise<HostQuickChatState>;
}

export interface HostDispatcherSegment {
  sessionId: string;
  createdAt: string;
  clearedAt?: string;
  summary?: string;
}

export interface HostManagedProject {
  id: string;
  name: string;
  rootPath: string;
  gitUrl?: string;
  defaultBranch?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export type HostManagedTaskStatus = 'staged' | 'active' | 'archived';
export type HostRecommendedModelTier = 'fast' | 'balanced' | 'deep';

export interface HostManagedTaskProjectRef {
  name: string;
  rootPath: string;
  branch?: string;
  isWorktree?: boolean;
  gitUrl?: string;
  role: 'primary' | 'reference';
}

export interface HostManagedTaskWorktree {
  repoRoot: string;
  path: string;
  branch: string;
  baseBranch?: string;
}

export interface HostManagedTask {
  taskId: string;
  sessionId: string | null;
  status: HostManagedTaskStatus;
  title: string;
  cwd: string;
  additionalDirectories?: string[];
  projects: HostManagedTaskProjectRef[];
  initialPrompt: string;
  workspaceContext: string;
  recommendedTier?: HostRecommendedModelTier;
  worktree?: HostManagedTaskWorktree;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  archivedAt?: string;
}

export interface HostDispatcherState {
  version: 1;
  cwd: string;
  revision: number;
  segments: HostDispatcherSegment[];
  projects: HostManagedProject[];
  tasks: HostManagedTask[];
}

export interface HostDispatcherEvent {
  type: 'state_changed' | 'task_staged' | 'task_updated' | 'task_removed' | 'focus_target';
  revision: number;
  taskId?: string;
  sessionId?: string | null;
}

export interface PlatformDispatcher {
  load(): Promise<HostDispatcherState>;
  appendSegment(sessionId: string): Promise<HostDispatcherState>;
  clear(): Promise<HostDispatcherState>;
  updateTask(
    taskId: string,
    patch: {
      status?: HostManagedTaskStatus;
      sessionId?: string | null;
      title?: string;
      initialPrompt?: string;
      workspaceContext?: string;
      startedAt?: string;
      archivedAt?: string | null;
    },
  ): Promise<{ task: HostManagedTask; revision: number }>;
  deleteTask(
    taskId: string,
    options?: { removeWorktree?: boolean; force?: boolean },
  ): Promise<{ ok: boolean; worktreeRemoved: boolean; revision: number }>;
  subscribeEvents?(onEvent: (event: HostDispatcherEvent) => void): () => void;
}

export interface Platform {
  /** Host runtime kind. */
  platform: PlatformKind;
  /** Operating system hint, or `undefined` when undetermined. */
  os: PlatformOS;

  /** File-system slice. Optional as a whole (a host may be FS-less). */
  fs?: FileSystem;
  /** User-interaction slice (links / pickers / notifications). */
  dialogs?: Dialogs;
  /** System-clipboard access. Optional — callers guard with `?.`. */
  clipboard?: Clipboard;
  /** Optional host-side skill discovery fallback for agents without `_acp/skills/list`. */
  listSkills?(cwds?: string[]): Promise<Skill[]>;
  /** Optional host CLI settings and status adapter (e.g. ~/.gemini/antigravity-cli/settings.json). */
  hostSettings?: PlatformHostSettings;
  /** Optional host session runtime inspector (subagents + background async tasks + token usage). */
  sessionInspector?: PlatformSessionInspector;
  /** Optional host git status/diff/revert adapter. */
  git?: PlatformGit;
  /** Optional host-persisted session pins, archives, and custom titles. */
  sessionPrefs?: PlatformSessionPrefs;
  /** Optional interactive PTY web terminal endpoint builder. */
  webTerminal?: PlatformWebTerminal;
  /** Optional host-backed read-only session snapshot sharing (1-to-many per session). */
  shares?: PlatformShares;
  /** Optional host-backed persistent Quick Chat (scratch conversation with context clearing). */
  quickChat?: PlatformQuickChat;
  /** Optional host-backed Project & Session Dispatcher Console + Managed Tasks control plane. */
  dispatcher?: PlatformDispatcher;
  /** Named async KV storage. web: localStorage; tauri: shell command / file. */
  storage(name?: string): PlatformStorage;
  /** External-editor delegate. When set, file opening is delegated to the host. */
  openExternalEditor?: OpenExternalEditor;
  /** System / lifecycle capabilities (locale). Optional. */
  system?: PlatformSystem;
  /** Optional terminal lifecycle implementation for ACP v1 agent requests. */
  terminal?: PlatformTerminal;
  /** Native menu bar integration. Optional - web hosts omit it. */
  menu?: PlatformMenu;
}

export const PlatformContext = createContext<Platform | null>(null);

/**
 * Access the host `Platform`. Throws if used outside `<PlatformProvider>`.
 * `PlatformProvider` should wrap the whole tree (above `I18nProvider` and
 * `AcpProvider`) since i18n and core both need platform capabilities.
 */
export function usePlatform(): Platform {
  const ctx = useContext(PlatformContext);
  if (!ctx) {
    throw new Error('usePlatform must be used within a PlatformProvider');
  }
  return ctx;
}

export interface PlatformProviderProps {
  platform: Platform;
  children: ReactNode;
  /**
   * When `true` (default), mount `<PlatformWorkspacesAuto />` inside the
   * provider so the workspace list is loaded from / saved to
   * `platform.storage('workspaces')` automatically — zero-config. Set `false`
   * when the host wires its own workspace persistence (or none).
   */
  autoWorkspaces?: boolean;
  /**
   * When `true` (default), mount `<PlatformFileTreeAuto />` inside the provider
   * so the per-workspace file tree is driven from `platform.fs.readDirectory` /
   * `platform.fs.watchFileTree` automatically — zero-config. Set `false` when
   * the host wires its own file-tree setup (custom reader, bespoke watcher).
   */
  autoFileTree?: boolean;
  /**
   * When `true` (default), mount `<PlatformFileViewerAuto />` inside the
   * provider so `platform.fs.readFileContent` / `platform.openExternalEditor`
   * are wired to the global file-viewer store automatically — zero-config. Set
   * `false` when the host wires its own file-viewer setup.
   */
  autoFileViewer?: boolean;
}
