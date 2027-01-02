import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';

export { AcpProvider } from './components/workbench';
export type { AcpProviderProps } from './components/workbench/AcpProvider';
export { AcpApp } from './components/AcpApp';
export type { AcpAppProps } from './components/AcpApp';
export { Workbench, WorkbenchShell } from './components/workbench';
export type {
  WorkbenchProps,
  WorkbenchShellProps,
  WorkbenchNavItem,
} from './components/workbench';
export {
  SIDEBAR_VIEW_SESSIONS,
  SIDEBAR_VIEW_SKILLS,
  SIDEBAR_VIEW_NEW_SESSION,
  SIDEBAR_VIEW_SETTINGS,
} from './components/workbench/WorkbenchShell';
export { ResizeHandle } from './components/workbench';
export type { ResizeHandleProps } from './components/workbench/ResizeHandle';
export { SessionView } from './components/session-view';
export type {
  SessionViewProps,
  SessionViewTab,
  SessionViewTabId,
} from './components/session-view/SessionView';
export { SESSION_VIEW_TAB_FILES } from './components/session-view/SessionView';
export {
  SESSION_VIEW_TAB_CHANGES,
  SESSION_VIEW_TAB_ARTIFACTS,
  SESSION_VIEW_TAB_SEARCH,
} from './components/session-view/SessionPanel';
export { SessionList } from './components/session-list';
export { ManagedTaskList, StagedTaskModal, ManagedTaskInfoStrip } from './components/dispatcher';
export type {
  ManagedTaskListProps,
  StagedTaskModalProps,
  ManagedTaskInfoStripProps,
} from './components/dispatcher';
export { Sidebar } from './components/sidebar';
export type {
  SidebarProps,
  SidebarViewId,
  SidebarNavItem,
} from './components/sidebar/Sidebar';
export { SkillView } from './components/skill-view';
export type { SkillViewProps, Skill } from './components/skill-view/SkillView';
export { NewSessionView } from './components/new-session-view';
export type { NewSessionViewProps } from './components/new-session-view/NewSessionView';
export { SettingsView } from './components/settings-view';
export type { SettingsViewProps } from './components/settings-view/SettingsView';
export {
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_APPEARANCE,
  SETTINGS_SECTION_ANTIGRAVITY,
  SETTINGS_SECTION_SKILLS,
  SETTINGS_SECTION_SHORTCUTS,
  SETTINGS_SECTION_AGENTS,
} from './components/settings-view/SettingsView';
export { WebTerminalPanel } from './components/terminal-panel/WebTerminalPanel';
export type { WebTerminalPanelProps } from './components/terminal-panel/WebTerminalPanel';
export { GlobalCommandPalette } from './components/global-palette/GlobalCommandPalette';
export type { GlobalCommandPaletteProps } from './components/global-palette/GlobalCommandPalette';
export { DirectoryPickerModal } from './components/directory-picker/DirectoryPickerModal';
export type { DirectoryPickerModalProps } from './components/directory-picker/DirectoryPickerModal';
export { ShareViewer } from './components/share/ShareViewer';
export type { ShareViewerProps } from './components/share/ShareViewer';
export { ToastContainer } from './components/toast/ToastContainer';
export { Markdown } from './components/markdown';
export type { MarkdownProps } from './components/markdown/Markdown';
export { ChatView, MessageBubble, ChatComposer, ToolCallCard, StreamingIndicator, ThoughtView, PlanView } from './components/chat-view';
export type { ChatViewProps } from './components/chat-view/ChatView';
export type { MessageBubbleProps } from './components/chat-view/MessageBubble';
export type { ChatComposerProps } from './components/chat-view/ChatComposer';
export type { ToolCallCardProps } from './components/chat-view/ToolCallCard';
export type { ThoughtViewProps } from './components/chat-view/ThoughtView';
export type { PlanViewProps } from './components/chat-view/PlanView';
export { DiffView } from './components/diff-view';
export type { DiffEntry, DiffViewProps } from './components/diff-view/DiffView';
export type { DiffViewMode } from './components/diff-view/diffEngine';
export { PermissionPrompt } from './components/permission-prompt';
export type { PermissionPromptProps } from './components/permission-prompt/PermissionPrompt';
export { ElicitationPrompt } from './components/elicitation-prompt';
export type { ElicitationPromptProps } from './components/elicitation-prompt';
export { LoginDialog } from './components/login-dialog';
export { ConnectionStatus, UsageBar } from './components/status-bar';
export type { UsageBarProps } from './components/status-bar/UsageBar';
export { SessionConfigPanel } from './components/session-config-panel';
export type { SessionConfigPanelProps } from './components/session-config-panel/SessionConfigPanel';
export { Select } from './components/select';
export type { SelectProps, SelectOption, SelectOptionGroup } from './components/select';
export { CommandPalette } from './components/command-palette';
export type { CommandPaletteProps } from './components/command-palette/CommandPalette';
export { FileTree } from './components/file-tree';
export type { FileTreeProps, FileTreeNode, DroppedUploadFile } from './components/file-tree/FileTree';
export { FileViewer } from './components/file-viewer';
export type { FileViewerProps } from './components/file-viewer/FileViewer';
export { SettingsMenu } from './components/settings-menu/SettingsMenu';
export type { SettingsMenuProps } from './components/settings-menu/SettingsMenu';
export { Dropdown } from './components/dropdown';
export type {
  DropdownProps,
  DropdownTriggerProps,
  DropdownContentProps,
  DropdownSectionProps,
  DropdownItemProps,
  DropdownSubmenuProps,
  DropdownSubmenuItemProps,
} from './components/dropdown';

// Re-export hooks (now defined locally)
export { useAcpProvider } from './hooks/useAcpProvider';
export { useAcpStore } from './hooks/useAcpStore';
export { useSessionStore } from './hooks/useSessionStore';
export { useSessionSubmissions, useSessionForegroundState, useSessionForegroundError } from './hooks/useSession';
export { useSessions } from './hooks/useSessions';
export { useWorkspaces } from './hooks/useWorkspaces';
export { useSessionMessages, useSessionIsStreaming, useSessionIsLoadingHistory, useSessionIsSyncing, useSessionTurnIndex, useSessionLoadedFromRound, useSessionSubagents, useSessionPlan, useSessionAvailableCommands, useSessionPendingToolCalls, useSessionPendingPermissions, useSessionConfigOptions, useSessionUsage, useSessionQueuedMessages, useSessionPendingSteers, useSessionQueuePaused, useSessionTerminals } from './hooks/useSession';
export { usePrompt } from './hooks/usePrompt';
export { useComposerStorage } from './hooks/useComposerStorage';
export { useToolCalls } from './hooks/useToolCalls';
export { usePermission } from './hooks/usePermission';
export {
  elicitationStore,
  enqueueElicitationForm,
  enqueueElicitationUrl,
  completeElicitationById,
  useElicitation,
} from './hooks/useElicitation';
export type {
  PendingElicitation,
  PendingElicitationForm,
  PendingElicitationUrl,
} from './hooks/useElicitation';
export { useConnectionStatus, useAllAgentStatuses } from './hooks/useConnectionStatus';
export { useExtensions } from './hooks/useExtensions';
export { useCopy } from './hooks/useCopy';
export type { UseCopyReturn } from './hooks/useCopy';
export { useFileTree } from './hooks/useFileTree';
export { useFileViewer } from './hooks/useFileViewer';
export type { OpenFileEntry, UseFileViewerReturn } from './hooks/useFileViewer';
export { toastStore, showToast, dismissToast, useToasts } from './hooks/useToast';
export type { ToastItem, ToastKind, ToastOptions } from './hooks/useToast';
export { workbenchUiStore } from './hooks/useWorkbenchUi';
export { sessionUnreadStore } from './hooks/useSessionUnread';
export {
  QUICK_CHAT_DRAFT_ID,
  quickChatStore,
  readCachedQuickChatState,
  isQuickChatSessionId,
  isQuickChatWorkspace,
  ensureQuickChatDraft,
  prepareQuickChatSession,
} from './hooks/useQuickChat';
export {
  DISPATCHER_DRAFT_ID,
  dispatcherStore,
  getDispatcherActiveSegment,
  isDispatcherSessionId,
  isDispatcherWorkspace,
  findManagedTaskBySessionId,
  ensureDispatcherDraft,
  prepareDispatcherSession,
  clearDispatcherContextWithFeedback,
} from './hooks/useDispatcher';
export type { SidebarColumnTab, DispatcherStoreState } from './hooks/useDispatcher';
export type {
  WorkbenchUiState,
  RightPanelTabId,
  QueueFlushMode,
  PersistedTerminalTab,
} from './hooks/useWorkbenchUi';
export { useSkills } from './hooks/useSkills';
export type { UseSkillsReturn } from './hooks/useSkills';
export { loadWorkspaces, saveWorkspaces } from './components/platform/PlatformWorkspacesAuto';
export { loadAgents, saveAgents } from './utils/agentStorage';
export {
  hydrateSessionFromCache,
  loadSessionSnapshot,
  saveSessionSnapshot,
  deleteSessionSnapshot,
  clearSessionSnapshots,
  getCachedRounds,
  putCachedRounds,
  useSessionSnapshotPersistence,
} from './utils/sessionCache';
export {
  getCachedSessionRuntime,
  setCachedSessionRuntime,
  clearSessionRuntimeCache,
  prefetchSessionRuntime,
} from './hooks/useSessionActivity';
export type { CachedSessionSnapshot, CachedRoundRecord, SaveSessionSnapshotInput } from './utils/sessionCache';
export { useResizable } from './hooks/useResizable';
export type { UseResizableOptions, UseResizableReturn } from './hooks/useResizable';
export { useHotkey, useHotkeys } from './hooks/useHotkey';
export type { UseHotkeyOptions, HotkeyBinding } from './hooks/useHotkey';
export { HotkeysProvider, useHotkeysContext, useActions } from './context/HotkeysContext';
export type { ActionBinding, HotkeysProviderProps } from './context/HotkeysContext';
export { AcpContext, useAcpContext } from './context/AcpContext';
export type { AcpContextValue } from './context/AcpContext';
export { PlatformContext, usePlatform } from './context/PlatformContext';
export type {
  Platform,
  FileSystem,
  Dialogs,
  OpenExternalEditor,
  PlatformSystem,
  PlatformTerminal,
  PlatformProviderProps,
  PlatformMenu,
  MenuAction,
  PlatformHostSettings,
  PlatformSessionInspector,
  PlatformGit,
  PlatformSessionPrefs,
  PlatformQuickChat,
  HostQuickChatSegment,
  HostQuickChatState,
  PlatformDispatcher,
  HostDispatcherSegment,
  HostDispatcherState,
  HostDispatcherEvent,
  HostManagedProject,
  HostManagedTask,
  HostManagedTaskStatus,
  HostRecommendedModelTier,
  HostManagedTaskProjectRef,
  HostManagedTaskWorktree,
  SessionPrefPatch,
  PlatformWebTerminal,
  HostTerminalShell,
  HostTerminalShellsResult,
  HostStatusData,
  HostUsageRow,
  HostSettingsData,
  HostAgyInstallProgress,
  HostAgyBootstrapStatus,
  HostAgyWebConfigData,
  HostModelEntry,
  HostSessionSubagent,
  HostSessionBackgroundTask,
  HostSessionUsage,
  HostSessionRuntime,
  HostSessionActivity,
  HostSessionArtifact,
  HostSessionSearchHit,
  HostKillTaskResult,
  HostGitFileStatus,
  HostGitDiffScope,
  HostGitChangedFile,
  HostGitStatus,
  HostGitDiff,
  HostGitCommit,
  HostSessionPrefs,
  HostSearchFileEntry,
  HostContentSearchMatch,
  HostContentSearchResult,
} from './context/PlatformContext';
export {
  getUiCookie,
  setUiCookie,
  deleteUiCookie,
  readUiPref,
  writeUiPref,
} from './utils/uiPrefs';
export { PlatformProvider } from './components/platform';
export { useSettings } from './context/SettingsContext';
export type { SettingsContextValue } from './context/SettingsContext';

// Re-export types from core for convenience
export type {
  AcpProtocolPreference,
  HostRequestContext,
  HostTerminal,
  HostTerminalOptions,
  HostFormRequest,
  HostUrlRequest,
  HostElicitationResult,
  Session,
  Message,
  ToolCallState,
  TransportConfig,
  PermissionRequest,
  AgentTerminalState,
  ConnectionStatus as ConnectionStatusType,
  MessagePart,
  AgentConfig,
  AgentConnection,
  ReconnectAgentOptions,
  WorkspaceState,
  DirectoryReadHandler,
  FileTreeWatchCallbacks,
  FileTreeWatcher,
  PlatformStorage,
  PlatformKind,
  PlatformOS,
} from '@acp-components/core';
export {
  parseShortcut,
  matchShortcut,
  matchesShortcut,
  formatShortcut,
  primaryModifier,
  usesMeta,
} from '@acp-components/core';
export type { ShortcutKeyEvent, ParsedShortcut } from '@acp-components/core';

// i18n
export { I18nProvider, useI18n } from './i18n';
export type { I18nProviderProps } from './i18n';
