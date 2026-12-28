export { AcpClient } from './client/AcpClient';
export type { SessionUpdateHandler, PermissionHandler, StdioTransportFactory, TerminalAuthFactory } from './client/AcpClient';
export { HttpTransport, WebSocketTransport } from './transport';
export type { AcpTransport, AcpWireStream, StdioTransportOptions } from './transport';
export type { AcpProtocolPreference, AcpProtocolVersion, ProtocolAdapter } from './protocol';
export type { ProtocolSessionNotification, SessionEventHandler } from './protocol/types';
export type * from './types/domain';
export type * from './types/host';
export type { PromptResult, PromptSubmission, SubmissionState, ForegroundState } from './types';
export { acpStore, findWorkspaceBySession } from './store/acpStore';
export { sessionStore } from './store/sessionStore';
export type { SessionData, SessionStoreState } from './store/sessionStore';
export { fileTreeStore, findNodeByPath } from './store/fileTreeStore';
export type { WorkspaceFileTreeState } from './store/fileTreeStore';
export {
  fileViewerStore,
  DEFAULT_FILE_VIEWER_SESSION_KEY,
  resolveFileViewerSessionKey,
} from './store/fileViewerStore';
export type {
  FileViewerState,
  SessionFileViewerSnapshot,
  OpenFileEntry,
  FileContentReader,
  FileOpenDelegate,
} from './store/fileViewerStore';
export { skillStore } from './store/skillStore';
export type { Skill, SkillStoreState } from './store/skillStore';
export {
  createAcpProvider,
  subscribeHostActivity,
  emitHostActivityUpdate,
} from './provider';
export type {
  HostActivityEntry,
  HostActivityMap,
  MultiAgentProviderOptions,
  MultiAgentProviderInstance,
  ReconnectAgentOptions,
} from './provider';
export { isUserVisibleContent } from './utils/content';
export {
  materializeUpdatesToMessages,
  reconcileRoundToolCallPatches,
} from './utils/replayUpdates';
export {
  INITIAL_TAIL_ROUNDS,
  clientSupportsWindowedHistory,
  clientSupportsSelfContainedRounds,
  createSession,
  loadSession,
  loadTailSession,
  fetchHistoricalRounds,
  syncSession,
  syncOrLoadSession,
  getClientTabId,
  flushSessionChunkBatcher,
  selectSession,
  closeSession,
  deleteSession,
  forkSession,
  branchSessionAtMessage,
  refreshSessions,
  loadMoreSessions,
  setSessionConfigOption,
  probeAgentConfigOptions,
  authenticate,
  logout,
  authenticateWithEnv,
} from './actions/sessions';
export type { CreateSessionOptions, FetchHistoricalRoundsOptions } from './actions/sessions';
export {
  sendPrompt,
  cancelPrompt,
  queuePrompt,
  dequeuePrompt,
  dequeuePromptsFrom,
  steerPrompt,
  resumeQueuedPrompts,
  interruptPendingSteers,
  setQueueFlushMode,
  getQueueFlushMode,
  flushQueuedPromptIfIdle,
  rebindQueuedPromptClient,
  rebindAllQueuedPromptClients,
} from './actions/prompt';
export { respondToPermission, denyPermission } from './actions/permission';
export { callExtMethod, sendExtNotification } from './actions/extensions';
export { loadFileTree, expandDirectory, collapseDirectory, refreshFileTree, refreshNode, revealFileInTree } from './actions/fileTree';
export { openFile, restoreSessionFiles, closeFile, setActiveFile, clearRevealLine, detectLanguage } from './actions/fileViewer';
export { clearSkills, setAgentSkills, removeAgentSkills } from './actions/skills';
export {
  parseShortcut,
  matchShortcut,
  matchesShortcut,
  formatShortcut,
  primaryModifier,
  usesMeta,
} from './utils/keyboard';
export type { ShortcutKeyEvent, ParsedShortcut } from './utils/keyboard';
export type {
  ConnectionStatus,
  Session,
  Message,
  MessagePart,
  QueuedMessage,
  PendingSteerMessage,
  QueueFlushMode,
  ToolCallState,
  SessionSnapshotData,
  AcpClientConfig,
  TransportConfig,
  PermissionRequest,
  AgentTerminalState,
  SessionMeta,
  AgentConfig,
  AgentConnection,
  WorkspaceState,
  FileTreeNode,
  DirectoryReadHandler,
  FileTreeWatchCallbacks,
  FileTreeWatcher,
  PlatformKind,
  PlatformOS,
  PlatformStorage,
  UpdaterState,
  UpdaterStatus,
} from './types';
export { RequestError } from './types';
