import React, { useRef, useMemo, useState, useCallback, useContext, useEffect, useLayoutEffect } from 'react';
import {
  Virtuoso,
  type Components as VirtuosoComponents,
  type StateSnapshot,
  type VirtuosoHandle,
} from 'react-virtuoso';
import { useStore } from 'zustand/react';
import { useShallow } from 'zustand/react/shallow';
import {
  CheckOutlined,
  ClearOutlined,
  CloseOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  ExportOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOutlined,
  HistoryOutlined,
  LinkOutlined,
  LoadingOutlined,
  MessageOutlined,
  RightOutlined,
  RobotOutlined,
  SearchOutlined,
  ShareAltOutlined,
  StopOutlined,
  SyncOutlined,
  ThunderboltOutlined,
  UpOutlined,
} from '@ant-design/icons';
import {
  useSessionMessages,
  useSessionIsStreaming,
  useSessionIsLoadingHistory,
  useSessionIsSyncing,
  useSessionTurnIndex,
  useSessionLoadedFromRound,
  useSessionPlan,
  useSessionAvailableCommands,
  useSessionPendingPermissions,
  useSessionQueuedMessages,
  useSessionPendingSteers,
  useSessionQueuePaused,
  useSessionForegroundState,
  useSessionForegroundError,
  useSessionTerminals,
} from '../../hooks/useSession';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useFileViewer } from '../../hooks/useFileViewer';
import { usePrompt } from '../../hooks/usePrompt';
import { useSessions } from '../../hooks/useSessions';
import {
  QUICK_CHAT_DRAFT_ID,
  clearQuickChatContextWithFeedback,
  getQuickChatPrecedingSegments,
  isQuickChatSessionId,
  quickChatStore,
} from '../../hooks/useQuickChat';
import { useSkills } from '../../hooks/useSkills';
import {
  getComposerDraft,
  seedComposerDraft,
  useComposerStorage,
} from '../../hooks/useComposerStorage';
import { exportFullSessionToMarkdown } from '../../utils/exportSession';
import { gitDiffViewerStore } from '../../hooks/useGitDiffViewer';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import {
  extractCurrentTurnToolCalls,
  mergeSessionTasks,
  resolveSessionLocalTask,
  sessionActivityStore,
} from '../../hooks/useSessionActivity';
import { showToast } from '../../hooks/useToast';
import { useAcpContext } from '../../context/AcpContext';
import { PlatformContext } from '../../context/PlatformContext';
import type {
  HostActiveRuleFile,
  HostQuickChatSegment,
  HostSessionBackgroundTask,
  HostSessionInternalEvent,
  HostSessionShareSummary,
} from '../../context/PlatformContext';
import {
  acpStore,
  dequeuePrompt,
  dequeuePromptsFrom,
  fileViewerStore,
  findWorkspaceBySession,
  reconcileRoundToolCallPatches,
  sendPrompt,
  sessionStore,
  setSessionConfigOption,
  syncOrLoadSession,
} from '@acp-components/core';
import { fetchAndCacheSessionRounds, hydrateSessionFromCache } from '../../utils/sessionCache';
import {
  createDraftSession,
  discardDraftSession,
  getDraftConfigOverrides,
  isDraftMaterializing,
  isDraftSessionId,
  markDraftMaterializing,
  maybeDiscardEmptyDraft,
  registerDraftMount,
  unregisterDraftMount,
} from '../../utils/draftSessions';
import type { SessionId, ContentBlock, PromptCapabilities } from '@acp-components/core';
import type { Message } from '@acp-components/core';
import { buildWebSystemPromptAppend } from '../../utils/webSystemPrompt';
import {
  applyShareBlockSplits,
  buildPublicShareUrl,
  buildSharedMessagesFromBlocks,
  collectDefaultSelectedBlockIds,
  extractShareableBlocks,
  extractSplitsFromSelectedIds,
  getUserShareBlockId,
  makeSplitBlockId,
  parseSplitBlockId,
  sliceBlockOffsets,
  type ShareConversationChunk,
  type ShareSelectionController,
} from '../../utils/shareSession';
import { FileNavigationProvider } from '../../context/FileNavigationContext';
import {
  InternalEventBlock,
  SystemRulesHeaderBar,
  groupInternalEventsByRound,
  interleaveRoundItems,
} from './InternalEventBlock';
import { MessageBubble, ShareSelectRow } from './MessageBubble';
import { UserMessage } from './UserMessage';
import { ChatComposer } from './ChatComposer';
import { PlanView } from './PlanView';
import { StreamingIndicator } from './StreamingIndicator';
import { TurnNavigator } from './TurnNavigator';
import type { TurnNavigatorEntry } from './TurnNavigator';
import { UsageBar } from '../status-bar/UsageBar';
import { SessionConfigPanel } from '../session-config-panel';
import { useI18n } from '../../i18n';
import styles from './chat-view.module.scss';
import { PermissionPrompt } from '../permission-prompt/PermissionPrompt';
import { ElicitationPrompt } from '../elicitation-prompt';
import {
  getScrollDistanceFromBottom,
  isConversationEndVisible,
} from './scrollVisibility';
import {
  alignRoundToViewportTop,
  alignViewportBottomAnchor,
  captureScrollAnchor,
  captureViewportBottomAnchor,
  findTopVisibleRoundIndex,
  getSessionScrollState,
  restoreScrollAnchor,
  setSessionScrollState,
  type ScrollAnchorSnapshot,
  type ViewportBottomAnchor,
  type VirtuosoScrollSnapshot,
} from './scrollAnchor';

export interface ChatViewProps {
  sessionId: SessionId | null;
  /**
   * Override the file-open handler. Defaults to the global `useFileViewer`
   * `openFile` action (drives the built-in FileViewer). Provide this to route
   * file navigation to a custom destination instead.
   */
  onNavigateFile?: (path: string, line?: number | null) => void;
  /**
   * Whether to render the built-in header bar (session title). Defaults to
   * true. Set to false when embedding ChatView inside a container that
   * provides its own header (e.g. split panes in SessionView).
   */
  showHeader?: boolean;
  /**
   * Whether to render inline background-task and plan bars above the composer.
   * Defaults to `showHeader` (hidden inside SessionPanes, which moves plan and
   * background tasks into compact header status chips).
   */
  showRuntimeBars?: boolean;
  /** Optional workspace cwd fallback when viewing a subagent transcript. */
  workspaceCwdOverride?: string | null;
  /** Optional title override when viewing a subagent transcript not listed in top-level workspaces. */
  sessionTitleOverride?: string | null;
  /** Optional agentId override when viewing a subagent transcript so historical round loading and prompts work identically. */
  agentIdOverride?: string | null;
  /** True when viewing a subagent session (enables direct messaging while hiding top-level-only actions like fork/new). */
  isSubagent?: boolean;
  /** When true, activates in-place multi-select share mode inside the conversation. */
  shareMode?: boolean;
  /** Called when the user exits in-place share selection mode. */
  onExitShareMode?: () => void;
  /** Optional existing shareId to update in place while shareMode is active. */
  editingShareId?: string | null;
  /** Called when switching between creating a new share and updating an existing share. */
  onChangeEditingShareId?: (shareId: string | null) => void;
  /** Notifies parent containers whenever this session's shares list changes. */
  onSessionSharesChange?: (sessionId: SessionId, shares: HostSessionShareSummary[]) => void;
  /** Whether this ChatView belongs to the active split pane (defaults to true). */
  isActivePane?: boolean;
  /** Stable identifier of the host split pane so split panes maintain independent scroll state. */
  paneId?: string;
}

const INITIAL_VISIBLE_ROUNDS = 4;
const PREFETCH_ROUNDS_STEP = 6;
const LOAD_MORE_ROUNDS_STEP = 6;
const SCROLL_PREFETCH_LOOKAHEAD_ROUNDS = 3;
const VIRTUOSO_BASE_INDEX = 100000;
const VIRTUOSO_OVERSCAN = { top: 900, bottom: 400 };
const AT_BOTTOM_THRESHOLD_PX = 40;
const OFF_BOTTOM_SETTLE_MS = 200;

interface Round {
  serverIndex: number;
  userMessage?: Message;
  agentMessages: Message[];
}

type ChatListItem =
  | {
      kind: 'round';
      key: string;
      sessionId: SessionId;
      round: Round;
      isHistoricalSegment: boolean;
      anchorIndex: number;
    }
  | {
      kind: 'clear-divider';
      key: string;
      clearedAt?: string;
      segmentSessionId: SessionId;
    };

const EMPTY_QUICK_CHAT_SEGMENTS: HostQuickChatSegment[] = [];
const EMPTY_INTERNAL_EVENTS: HostSessionInternalEvent[] = [];
const EMPTY_ACTIVE_RULES: HostActiveRuleFile[] = [];

interface CachedSessionInternalData {
  events: HostSessionInternalEvent[];
  rules: HostActiveRuleFile[];
  systemPromptAppend: string | null | undefined;
  sig: string;
}

const MAX_INTERNAL_DATA_CACHE = 64;
const sessionInternalDataCache = new Map<string, CachedSessionInternalData>();

function getCachedSessionInternalData(
  sessionId: string | null | undefined,
): CachedSessionInternalData | undefined {
  if (!sessionId) return undefined;
  const hit = sessionInternalDataCache.get(sessionId);
  if (!hit) return undefined;
  sessionInternalDataCache.delete(sessionId);
  sessionInternalDataCache.set(sessionId, hit);
  return hit;
}

function setCachedSessionInternalData(
  sessionId: string,
  entry: CachedSessionInternalData,
): void {
  sessionInternalDataCache.delete(sessionId);
  sessionInternalDataCache.set(sessionId, entry);
  while (sessionInternalDataCache.size > MAX_INTERNAL_DATA_CACHE) {
    const oldest = sessionInternalDataCache.keys().next().value;
    if (oldest === undefined) break;
    sessionInternalDataCache.delete(oldest);
  }
}
const EMPTY_PRECEDING_SESSIONS: Array<{
  messages: Message[];
  loadedFromRound: number;
} | null> = [];

function formatClearDividerTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return hhmm;
  }
  const mmdd = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${mmdd} ${hhmm}`;
  }
  return `${date.getFullYear()}-${mmdd} ${hhmm}`;
}

/** Extract raw editable text from a queued message (preserving newlines). */
function extractQueuedEditableText(content: ContentBlock[]): string {
  const texts: string[] = [];
  for (const b of content) {
    if (b.type === 'text') {
      const text = (b as { text: string }).text;
      if (text) texts.push(text);
    }
  }
  return texts.join('\n');
}

/** One-line preview of a queued prompt: text plus compact attachment markers. */
function extractQueuedPreview(content: ContentBlock[], labels: { image: string; file: string }): string {
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === 'text') {
      const text = (b as { text: string }).text.trim();
      if (text) parts.push(text);
    } else if (b.type === 'resource_link') {
      const name = (b as { name?: string | null }).name;
      parts.push(`@${name || (b as { uri: string }).uri}`);
    } else if (b.type === 'image') {
      parts.push(labels.image);
    } else if (b.type === 'resource') {
      parts.push(labels.file);
    }
  }
  return parts.join(' ');
}

function extractRoundSearchText(round: Round): string {
  const chunks: string[] = [];
  const collect = (msg?: Message) => {
    if (!msg) return;
    for (const part of msg.parts) {
      if (part.type === 'content') {
        for (const b of part.content) {
          if (b.type === 'text') chunks.push((b as { text: string }).text);
        }
      } else if (part.type === 'thought') {
        for (const b of part.thought) {
          if (b.type === 'text') chunks.push((b as { text: string }).text);
        }
      } else if (part.type === 'tool_calls') {
        for (const tc of part.toolCalls) {
          if (tc.title) chunks.push(tc.title);
          if (tc.name) chunks.push(tc.name);
        }
      } else if (part.type === 'notice') {
        chunks.push(part.title);
        if (part.description) chunks.push(part.description);
      }
    }
  };
  collect(round.userMessage);
  for (const am of round.agentMessages) collect(am);
  return chunks.join('\n').toLowerCase();
}

function groupMessagesIntoRounds(messages: Message[], loadedFromRound = 0): Round[] {
  const rounds: Round[] = [];
  let currentRound: Round | null = null;

  const nextServerIndex = (msg: Message): number => {
    if (msg.roundIndex !== undefined) return msg.roundIndex;
    return rounds.length > 0 ? rounds[rounds.length - 1].serverIndex + 1 : loadedFromRound;
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (currentRound) {
        rounds.push(currentRound);
      }
      currentRound = {
        serverIndex: nextServerIndex(msg),
        userMessage: msg,
        agentMessages: [],
      };
    } else {
      if (!currentRound) {
        currentRound = {
          serverIndex: nextServerIndex(msg),
          agentMessages: [],
        };
      } else if (
        currentRound.userMessage?.roundIndex === undefined &&
        msg.roundIndex !== undefined &&
        currentRound.agentMessages.every((m) => m.roundIndex === undefined)
      ) {
        currentRound.serverIndex = msg.roundIndex;
      }
      currentRound.agentMessages.push(msg);
    }
  }

  if (currentRound && (currentRound.userMessage || currentRound.agentMessages.length > 0)) {
    rounds.push(currentRound);
  }

  return rounds;
}

/**
 * Incremental round grouping — avoids O(n) full recomputation on every chunk
 * during streaming. When only the last message changed (the common streaming
 * pattern from appendContent/appendThought fast-path), we patch just the last
 * round instead of rebuilding the entire rounds array.
 */
function useRounds(
  messages: Message[],
  sessionId: SessionId | null,
  loadedFromRound: number,
): Round[] {
  const prevMessagesRef = useRef<Message[]>([]);
  const roundsRef = useRef<Round[]>([]);
  const sessionRef = useRef(sessionId);
  const loadedFromRef = useRef(loadedFromRound);

  return useMemo(() => {
    // Full reset when session or window start changes — done inline (during render)
    // instead of in an effect, so the refs are correct before the first useMemo pass.
    if (sessionRef.current !== sessionId || loadedFromRef.current !== loadedFromRound) {
      sessionRef.current = sessionId;
      loadedFromRef.current = loadedFromRound;
      prevMessagesRef.current = [];
      roundsRef.current = [];
    }

    const prev = prevMessagesRef.current;

    // Fast path: same-length array, only the last message changed in place (streaming)
    if (
      prev.length === messages.length &&
      messages.length > 0 &&
      roundsRef.current.length > 0 &&
      prev[messages.length - 1].id === messages[messages.length - 1].id &&
      prev[messages.length - 1].role === messages[messages.length - 1].role
    ) {
      let onlyLastChanged = true;
      for (let i = 0; i < messages.length - 1; i++) {
        if (prev[i] !== messages[i]) {
          onlyLastChanged = false;
          break;
        }
      }

      if (onlyLastChanged) {
        const lastMsg = messages[messages.length - 1];
        const rounds = roundsRef.current;
        const lastIdx = rounds.length - 1;
        const lastRound = rounds[lastIdx];

        const updatedRound: Round = {
          ...lastRound,
          ...(lastMsg.roundIndex !== undefined ? { serverIndex: lastMsg.roundIndex } : {}),
        };
        if (lastMsg.role === 'user') {
          updatedRound.userMessage = lastMsg;
        } else {
          const agentMsgs = lastRound.agentMessages;
          const agentLastIdx = agentMsgs.length - 1;
          if (agentLastIdx >= 0 && agentMsgs[agentLastIdx].id === lastMsg.id) {
            // Replace existing last agent message (streaming update)
            updatedRound.agentMessages = [
              ...agentMsgs.slice(0, agentLastIdx),
              lastMsg,
            ];
          } else {
            // Append new agent message (new message in the same round, e.g. tool_call)
            updatedRound.agentMessages = [...agentMsgs, lastMsg];
          }
        }

        const newRounds = [...rounds.slice(0, lastIdx), updatedRound];
        prevMessagesRef.current = messages;
        roundsRef.current = newRounds;
        return newRounds;
      }
    }

    // Slow path: full recomputation (structural change or initial render)
    const newRounds = groupMessagesIntoRounds(messages, loadedFromRound);
    prevMessagesRef.current = messages;
    roundsRef.current = newRounds;
    return newRounds;
  }, [messages, sessionId, loadedFromRound]);
}

interface ChatVirtuosoContext {
  hiddenRoundCount: number;
  unloadedPrecedingCount: number;
  loadingEarlierRounds: boolean;
  isZh: boolean;
  isQuickChat: boolean;
  hasItems: boolean;
  isStreaming: boolean;
  isLoadingHistory: boolean;
  streamingLabel?: string;
  streamingHint?: string;
  activeRules: HostActiveRuleFile[];
  webPromptAppend?: string;
  cwd?: string | null;
  onNavigateFile?: (path: string, line?: number | null) => void;
  onLoadEarlier: () => void;
}

const CHAT_VIRTUOSO_COMPONENTS: VirtuosoComponents<ChatListItem, ChatVirtuosoContext> = {
  Header: ({ context }) => {
    const hasRules = Boolean(
      context && (context.activeRules.length > 0 || context.webPromptAppend),
    );
    const hasEarlier = Boolean(
      context && (context.hiddenRoundCount > 0 || context.unloadedPrecedingCount > 0),
    );
    if (!hasRules && !hasEarlier) {
      return <div className={styles.acpVirtuosoHeader} />;
    }
    return (
      <>
        {hasRules && context && (
          <SystemRulesHeaderBar
            rules={context.activeRules}
            webPromptAppend={context.webPromptAppend}
            isZh={context.isZh}
            cwd={context.cwd}
            onNavigateFile={context.onNavigateFile}
          />
        )}
        {hasEarlier && context && (
          <div className={styles.acpLoadEarlierBar}>
            <button
              type="button"
              className={styles.acpLoadEarlierBtn}
              disabled={context.loadingEarlierRounds}
              onClick={context.onLoadEarlier}
            >
              {context.loadingEarlierRounds ? <LoadingOutlined spin /> : <UpOutlined />}
              <span>
                {context.loadingEarlierRounds
                  ? context.isZh
                    ? '正在加载更早对话…'
                    : 'Loading earlier turns…'
                  : context.hiddenRoundCount > 0
                    ? context.isZh
                      ? `加载更早对话（还有 ${context.hiddenRoundCount} 轮）`
                      : `Load earlier turns (${context.hiddenRoundCount} more)`
                    : context.isZh
                      ? '加载更早的历史上下文'
                      : 'Load earlier history'}
              </span>
            </button>
          </div>
        )}
      </>
    );
  },
  Footer: ({ context }) =>
    context?.isStreaming && !context.isLoadingHistory ? (
      <div className={styles.acpVirtuosoFooter}>
        <StreamingIndicator label={context.streamingLabel} hint={context.streamingHint} />
      </div>
    ) : context?.isQuickChat && !context.hasItems && !context.isLoadingHistory ? (
      <div className={styles.acpQuickChatEmpty}>
        {context.isZh
          ? '临时会话 · 适合随时提问与临时任务，可点击右上角「清除上下文」或输入 /clear 开启新上下文并保留全部历史'
          : 'Quick Chat · Ready for quick tasks. Click "Clear Context" or type /clear anytime to start fresh while keeping history.'}
      </div>
    ) : (
      <div className={styles.acpVirtuosoFooterSpacer} />
    ),
};

export function ChatView({
  sessionId,
  onNavigateFile,
  showHeader = true,
  showRuntimeBars = showHeader,
  workspaceCwdOverride,
  sessionTitleOverride,
  agentIdOverride,
  isSubagent = false,
  shareMode = false,
  onExitShareMode,
  editingShareId,
  onChangeEditingShareId,
  onSessionSharesChange,
  isActivePane = true,
  paneId = 'default',
}: ChatViewProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n.language?.startsWith('zh');
  const { getClient } = useAcpContext();
  const platform = useContext(PlatformContext);
  const sessionInspector = platform?.sessionInspector;
  const quickChatCwd = quickChatStore((s) => s.cwd);
  const quickChatSegments = quickChatStore((s) => s.segments);
  const quickChatClearing = quickChatStore((s) => s.clearing);
  const isQuickChat = !isSubagent && isQuickChatSessionId(sessionId, quickChatSegments);
  const listScopeKey = isQuickChat ? 'quick-chat' : sessionId;
  const listScopeKeyRef = useRef<string | null>(listScopeKey);
  listScopeKeyRef.current = listScopeKey;
  const scrollStateKey = listScopeKey ? `${paneId}:${listScopeKey}` : null;
  const scrollStateKeyRef = useRef<string | null>(scrollStateKey);
  scrollStateKeyRef.current = scrollStateKey;
  const activeScrollStateKeyRef = useRef<string | null>(null);
  const savedScrollState = getSessionScrollState(scrollStateKey);
  const precedingQuickChatSegments = useMemo(
    () =>
      isQuickChat
        ? getQuickChatPrecedingSegments(sessionId, quickChatSegments)
        : EMPTY_QUICK_CHAT_SEGMENTS,
    [isQuickChat, sessionId, quickChatSegments],
  );
  const [earliestPrecedingId, setEarliestPrecedingId] = useState<string | null>(null);
  const [loadingPrecedingSegment, setLoadingPrecedingSegment] = useState(false);
  const syncedPrecedingSegmentsRef = useRef<Set<string>>(new Set());
  const inFlightPrecedingSyncRef = useRef<Map<string, Promise<void>>>(new Map());
  const messages = useSessionMessages(sessionId);
  const isStreaming = useSessionIsStreaming(sessionId);
  const isLoadingHistory = useSessionIsLoadingHistory(sessionId);
  const isSyncing = useSessionIsSyncing(sessionId);
  const serverTurnIndex = useSessionTurnIndex(sessionId);
  const loadedFromRound = useSessionLoadedFromRound(sessionId);
  const [loadingEarlierRounds, setLoadingEarlierRounds] = useState(false);
  const loadingRoundsInFlightRef = useRef<Promise<boolean> | null>(null);
  const warmingRoundsInFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const prefetchedSessionRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const loadedFromRoundRef = useRef(loadedFromRound);
  loadedFromRoundRef.current = loadedFromRound;
  const isPrependingRef = useRef(false);
  const isJumpingRef = useRef(false);
  const isRestoringScrollRef = useRef(false);
  const isScrollingToBottomRef = useRef(false);
  const isCompensatingResizeRef = useRef(false);
  const userInteractedSinceRestoreRef = useRef(true);
  const jumpTokenRef = useRef(0);
  const jumpRafIdRef = useRef<number | null>(null);
  const restoreTokenRef = useRef(0);
  const restoreRafIdRef = useRef<number | null>(null);
  const scrollToBottomRafIdRef = useRef<number | null>(null);
  const firstItemIndexRef = useRef(VIRTUOSO_BASE_INDEX);
  const hiddenRoundCountRef = useRef(0);
  const chatListItemsRef = useRef<ChatListItem[]>([]);
  const [revealedScopeKey, setRevealedScopeKey] = useState<string | null>(null);
  const revealScopeNow = useCallback((scopeKey: string | null) => {
    if (!scopeKey) return;
    setRevealedScopeKey((prev) => (prev === scopeKey ? prev : scopeKey));
  }, []);
  const focusComposerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingJumpRef = useRef<{
    token: number;
    sessionId: string | null;
    roundIdx: number;
  } | null>(null);
  const pendingRestoreAnchorRef = useRef<{
    token: number;
    key: string;
    anchor: ViewportBottomAnchor;
  } | null>(null);
  const [jumpRequestSeq, setJumpRequestSeq] = useState(0);
  const [restoreRequestSeq, setRestoreRequestSeq] = useState(0);

  useEffect(() => {
    return () => {
      if (focusComposerTimerRef.current !== null) {
        clearTimeout(focusComposerTimerRef.current);
        focusComposerTimerRef.current = null;
      }
    };
  }, []);

  const cancelActiveJump = useCallback(() => {
    jumpTokenRef.current += 1;
    pendingJumpRef.current = null;
    isJumpingRef.current = false;
    if (jumpRafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(jumpRafIdRef.current);
      jumpRafIdRef.current = null;
    }
  }, []);

  const cancelActiveRestore = useCallback(() => {
    restoreTokenRef.current += 1;
    pendingRestoreAnchorRef.current = null;
    isRestoringScrollRef.current = false;
    if (restoreRafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(restoreRafIdRef.current);
      restoreRafIdRef.current = null;
    }
  }, []);

  const cancelScrollToBottomSettle = useCallback(() => {
    isScrollingToBottomRef.current = false;
    if (scrollToBottomRafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(scrollToBottomRafIdRef.current);
      scrollToBottomRafIdRef.current = null;
    }
  }, []);
  const pendingPrependAnchorRef = useRef<{
    scopeKey: string | null;
    anchor: ScrollAnchorSnapshot;
    prevItemCount: number;
    prevEarlierCount: number;
  } | null>(null);
  const userScrolledDuringSettleRef = useRef(false);
  const prevScrollTopRef = useRef(0);
  const plan = useSessionPlan(sessionId);
  const availableCommands = useSessionAvailableCommands(sessionId);
  const terminals = useSessionTerminals(sessionId);
  const pendingPermissions = useSessionPendingPermissions(sessionId);
  const queuedMessages = useSessionQueuedMessages(sessionId);
  const pendingSteers = useSessionPendingSteers(sessionId);
  const queuePaused = useSessionQueuePaused(sessionId);
  const queueFlushMode = workbenchUiStore((s) => s.queueFlushMode);
  const setQueueFlushMode = workbenchUiStore((s) => s.setQueueFlushMode);
  const webRichPromptEnabled = workbenchUiStore((s) => s.webRichPromptEnabled);
  const webCustomPrompt = workbenchUiStore((s) => s.webCustomPrompt);
  const [internalDataState, setInternalDataState] = useState<{
    sessionId: string | null;
    events: HostSessionInternalEvent[];
    rules: HostActiveRuleFile[];
    systemPromptAppend: string | null | undefined;
  }>(() => {
    const cached = getCachedSessionInternalData(sessionId);
    return {
      sessionId,
      events: cached?.events ?? EMPTY_INTERNAL_EVENTS,
      rules: cached?.rules ?? EMPTY_ACTIVE_RULES,
      systemPromptAppend: cached?.systemPromptAppend,
    };
  });
  const activeInternalData =
    internalDataState.sessionId === sessionId
      ? internalDataState
      : getCachedSessionInternalData(sessionId);
  const internalEvents = activeInternalData?.events ?? EMPTY_INTERNAL_EVENTS;
  const activeRules = activeInternalData?.rules ?? EMPTY_ACTIVE_RULES;
  const sessionSystemPromptAppend = activeInternalData?.systemPromptAppend;
  const webPromptAppend = useMemo(() => {
    if (sessionId && isDraftSessionId(sessionId)) {
      return isSubagent
        ? undefined
        : buildWebSystemPromptAppend(webRichPromptEnabled, webCustomPrompt);
    }
    if (sessionSystemPromptAppend !== undefined) {
      return sessionSystemPromptAppend || undefined;
    }
    if (!sessionInspector?.getInternalEvents) {
      return isSubagent
        ? undefined
        : buildWebSystemPromptAppend(webRichPromptEnabled, webCustomPrompt);
    }
    return undefined;
  }, [
    sessionId,
    isSubagent,
    sessionSystemPromptAppend,
    sessionInspector,
    webRichPromptEnabled,
    webCustomPrompt,
  ]);
  const hostActivity = sessionActivityStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  const [interruptingSteer, setInterruptingSteer] = useState(false);
  const [confirmInterruptSteer, setConfirmInterruptSteer] = useState(false);
  const confirmInterruptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foregroundState = useSessionForegroundState(sessionId);
  const foregroundError = useSessionForegroundError(sessionId);
  const { send, steer, cancel, resumeQueue, interruptSteers } = usePrompt(
    sessionId,
    agentIdOverride,
  );
  const { forkSession, branchSessionAtMessage, setActiveSession, createSession } = useSessions();
  const { agentSkills } = useSkills();
  const agent = useAcpStore((s) => {
    if (agentIdOverride) {
      const explicit = s.agents.get(agentIdOverride);
      if (explicit) return explicit;
    }
    if (!sessionId) return undefined;
    for (const [, ws] of s.workspaces) {
      const meta = ws.sessions.get(sessionId);
      if (meta) {
        return s.agents.get(meta.agentId);
      }
    }
    return undefined;
  });
  const promptCapabilities: PromptCapabilities | undefined = agent?.capabilities?.promptCapabilities;
  const supportsFork = !!agent?.capabilities?.sessionCapabilities?.fork;

  // Populate draft session configOptions / availableCommands once the agent
  // finishes connecting (e.g. when auto-entering Quick Chat before WS init).
  useEffect(() => {
    if (!sessionId || !isDraftSessionId(sessionId) || !agent) return;
    const sess = sessionStore.getState().sessions.get(sessionId);
    if ((!sess?.configOptions || sess.configOptions.length === 0) && agent.configOptions?.length) {
      sessionStore.getState().setConfigOptions(sessionId, agent.configOptions);
    }
    if (
      (!sess?.availableCommands || sess.availableCommands.length === 0) &&
      agent.availableCommands?.length
    ) {
      sessionStore.getState().setAvailableCommands(sessionId, agent.availableCommands);
    }
  }, [sessionId, agent, agent?.configOptions, agent?.availableCommands]);
  const mergedCommands = useMemo(() => {
    const map = new Map<string, { name: string; description: string; input?: { hint: string } | null }>();
    for (const c of availableCommands) {
      map.set(c.name, c);
    }
    for (const group of agentSkills) {
      for (const sk of group.skills) {
        if (!map.has(sk.name)) {
          map.set(sk.name, {
            name: sk.name,
            description: sk.description ? `[skill] ${sk.description}` : '[skill]',
          });
        }
      }
    }
    if (!isSubagent && !isQuickChat && supportsFork && !map.has('fork')) {
      map.set('fork', { name: 'fork', description: `[builtin] ${t('sessionList.forkSession')}` });
    }
    if (isQuickChat && !map.has('clear')) {
      map.set('clear', {
        name: 'clear',
        description: `[builtin] ${isZh ? '清除远程上下文并开启新对话（保留历史记录）' : 'Clear remote context and start fresh (keeps history)'}`,
      });
    }
    if (!map.has('export')) {
      map.set('export', {
        name: 'export',
        description: `[builtin] ${isZh ? '导出当前会话为 Markdown 文件' : 'Export current session as Markdown'}`,
      });
    }
    if (!isSubagent && !isQuickChat && !map.has('new')) {
      map.set('new', {
        name: 'new',
        description: `[builtin] ${isZh ? '在当前工作区新建会话' : 'Start a new session in this workspace'}`,
      });
    }
    return Array.from(map.values());
  }, [availableCommands, agentSkills, isSubagent, isQuickChat, supportsFork, t, isZh]);
  const { openFile: openFileAction } = useFileViewer();
  // Host override takes precedence; otherwise route to the global file viewer.
  const navigateFile = onNavigateFile ?? openFileAction;
  const storeSessionTitle = useAcpStore((s) => {
    if (!sessionId) return null;
    for (const ws of s.workspaces.values()) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return meta.title;
    }
    return null;
  });
  const sessionTitle = isQuickChat
    ? sessionTitleOverride || (isZh ? '临时会话' : 'Quick Chat')
    : sessionTitleOverride || storeSessionTitle;
  const storeWorkspaceCwd = useAcpStore((s) => {
    if (!sessionId) return null;
    for (const ws of s.workspaces.values()) {
      const meta = ws.sessions.get(sessionId);
      if (meta?.cwd) return meta.cwd;
    }
    return findWorkspaceBySession(s.workspaces, sessionId);
  });
  const workspaceCwd = workspaceCwdOverride ?? storeWorkspaceCwd;
  const handleCopyCwd = useCallback(async () => {
    if (!workspaceCwd) return;
    try {
      if (platform?.clipboard?.writeText) {
        await platform.clipboard.writeText(workspaceCwd);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(workspaceCwd);
      } else {
        throw new Error('Clipboard unavailable');
      }
      showToast({
        kind: 'success',
        message: isZh ? `已复制工作目录：${workspaceCwd}` : `Copied CWD: ${workspaceCwd}`,
      });
    } catch {
      showToast({
        kind: 'error',
        message: isZh ? '复制工作目录失败' : 'Failed to copy working directory',
      });
    }
  }, [workspaceCwd, platform?.clipboard, isZh]);
  const chatViewRef = useRef<HTMLDivElement>(null);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const composerSteerRef = useRef<(() => Promise<void>) | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatchCursor, setSearchMatchCursor] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listWrapperRef = useRef<HTMLDivElement>(null);
  const [activeTurnIdx, setActiveTurnIdx] = useState<number | null>(null);
  const [quoteSelection, setQuoteSelection] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);
  const [hostTasks, setHostTasks] = useState<HostSessionBackgroundTask[]>([]);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [confirmKillTaskId, setConfirmKillTaskId] = useState<string | null>(null);
  const [killingTaskIds, setKillingTaskIds] = useState<Set<string>>(() => new Set());
  const confirmKillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTasksSigRef = useRef('');
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Reset search and ephemeral state when switching sessions
  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchMatchCursor(0);
    setQuoteSelection(null);
    setHostTasks([]);
    setTasksExpanded(false);
    setConfirmKillTaskId(null);
    setKillingTaskIds(new Set());
    lastTasksSigRef.current = '';
  }, [sessionId]);

  const chatSearchRequest = workbenchUiStore((s) => s.chatSearchRequest);
  const lastHandledSearchSeqRef = useRef(0);
  useEffect(() => {
    if (!chatSearchRequest || chatSearchRequest.seq === lastHandledSearchSeqRef.current) return;
    if (chatSearchRequest.sessionId && chatSearchRequest.sessionId !== sessionId) return;
    lastHandledSearchSeqRef.current = chatSearchRequest.seq;
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, [chatSearchRequest, sessionId]);

  // Event-driven host background task refresh when standalone runtime bars are enabled
  // (driven by WS activity revision bumps and streaming transitions — zero timer polling).
  const runtimeRevision = sessionActivityStore((s) => (sessionId ? s.runtimeRevisions[sessionId] ?? 0 : 0));
  useEffect(() => {
    if (!showRuntimeBars || !sessionId || isDraftSessionId(sessionId) || !sessionInspector || isLoadingHistory) return;
    let cancelled = false;
    void sessionInspector
      .getRuntime(sessionId)
      .then((info) => {
        if (cancelled) return;
        const nextTasks = info.tasks ?? [];
        const sig = JSON.stringify(nextTasks);
        if (sig !== lastTasksSigRef.current) {
          lastTasksSigRef.current = sig;
          setHostTasks(nextTasks);
        }
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [showRuntimeBars, sessionId, sessionInspector, isLoadingHistory, isStreaming, runtimeRevision]);

  const currentTurnToolCalls = useMemo(() => extractCurrentTurnToolCalls(messages), [messages]);
  const isTurnActive = isStreaming || Boolean(hostActivity?.activePrompt);

  // Authoritative host background tasks, supplemented only by live current-turn
  // foreground commands while the turn is actively running (or always when no
  // host runtime inspector is available).
  const activeCommands = useMemo(() => {
    if (!showRuntimeBars || isLoadingHistory) return [];
    const includeLocal = !sessionInspector || isTurnActive;
    return mergeSessionTasks(
      includeLocal ? currentTurnToolCalls : [],
      includeLocal ? terminals : [],
      hostTasks,
      'Running command',
    ).map((item) => ({
      ...item,
      label: item.shortId ? `${item.shortId}: ${item.label}` : item.label,
    }));
  }, [
    showRuntimeBars,
    isLoadingHistory,
    sessionInspector,
    isTurnActive,
    currentTurnToolCalls,
    terminals,
    hostTasks,
  ]);

  const handleKillInlineTask = useCallback(
    async (cmd: { id: string; shortId?: string; commandLine?: string }) => {
      if (!sessionId || !sessionInspector?.killTask) return;
      const capturedSessionId = sessionId;
      if (confirmKillTaskId !== cmd.id) {
        setConfirmKillTaskId(cmd.id);
        if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
        confirmKillTimerRef.current = setTimeout(() => {
          setConfirmKillTaskId((cur) => (cur === cmd.id ? null : cur));
        }, 3500);
        return;
      }
      if (confirmKillTimerRef.current) {
        clearTimeout(confirmKillTimerRef.current);
        confirmKillTimerRef.current = null;
      }
      const killTargetId = cmd.shortId ?? cmd.id;
      const matchIds = cmd.shortId && cmd.shortId !== cmd.id ? [cmd.id, cmd.shortId] : [cmd.id];
      setConfirmKillTaskId(null);
      setKillingTaskIds((prev) => new Set(prev).add(cmd.id));
      try {
        const res = await sessionInspector.killTask(capturedSessionId, killTargetId, cmd.commandLine);
        if (res && res.ok === false) {
          showToast({
            kind: 'warning',
            message: res.message || (isZh ? '未找到可终止的后台任务进程' : 'Task process not found or already exited'),
          });
        } else {
          const resolvedStatus: 'completed' | 'cancelled' =
            res?.status ?? (res?.alreadyExited ? 'completed' : 'cancelled');
          const nowIso = new Date().toISOString();
          const normTargetCmd = (cmd.commandLine ?? '').replace(/\s+/g, ' ').trim();
          if (sessionIdRef.current === capturedSessionId) {
            setHostTasks((prev) =>
              prev.map((ht) => {
                const idHit = matchIds.includes(ht.taskId);
                const cmdHit =
                  ht.status === 'running' &&
                  Boolean(normTargetCmd) &&
                  (ht.commandLine ?? '').replace(/\s+/g, ' ').trim() === normTargetCmd;
                return idHit || cmdHit
                  ? { ...ht, status: resolvedStatus, completedAt: ht.completedAt ?? nowIso }
                  : ht;
              }),
            );
            lastTasksSigRef.current = '';
          }
          resolveSessionLocalTask(capturedSessionId, matchIds, cmd.commandLine, resolvedStatus);
          const prevAct = sessionActivityStore.getState().bySession[capturedSessionId];
          sessionActivityStore.getState().setSessionActivity(capturedSessionId, {
            runningTasks: Math.max(0, (prevAct?.runningTasks ?? 1) - 1),
            runningSubagents: prevAct?.runningSubagents ?? 0,
            activePrompt: Boolean(prevAct?.activePrompt),
            ...(prevAct?.pendingPermission ? { pendingPermission: true } : {}),
          });
          sessionActivityStore.getState().bumpRuntimeRevision(capturedSessionId);
          showToast({
            kind: res?.alreadyExited ? 'info' : 'success',
            message: res?.alreadyExited
              ? isZh
                ? '进程已不存在，已将该任务更新为已退出'
                : 'Process already exited; task marked as completed'
              : isZh
                ? '已发送终止信号'
                : 'Sent termination signal to task',
          });
        }
        try {
          const refreshed = await sessionInspector.getRuntime(capturedSessionId);
          if (refreshed?.tasks) {
            if (sessionIdRef.current === capturedSessionId) {
              setHostTasks(refreshed.tasks);
              lastTasksSigRef.current = JSON.stringify(refreshed.tasks);
            }
            sessionActivityStore.getState().setSessionActivity(capturedSessionId, {
              runningTasks: refreshed.tasks.filter((t) => t.status === 'running').length,
              runningSubagents: (refreshed.subagents ?? []).filter((s) => s.status === 'running').length,
              activePrompt: Boolean(refreshed.activePrompt),
            });
          }
        } catch {
          // Non-fatal: optimistic state already applied
        }
      } catch (err) {
        console.error('Failed to kill task:', err);
        showToast({
          kind: 'error',
          message: isZh ? '终止后台任务失败' : 'Failed to kill background task',
        });
      } finally {
        if (sessionIdRef.current === capturedSessionId) {
          setKillingTaskIds((prev) => {
            const next = new Set(prev);
            next.delete(cmd.id);
            return next;
          });
        }
      }
    },
    [sessionId, sessionInspector, confirmKillTaskId, isZh],
  );

  useEffect(() => {
    return () => {
      if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
    };
  }, []);

  const runningCommandCount = useMemo(
    () => activeCommands.filter((c) => c.status === 'running').length,
    [activeCommands],
  );

  // Auto-expand running commands bar when an async command becomes active
  const prevRunningCountRef = useRef(0);
  useEffect(() => {
    if (runningCommandCount > 0 && prevRunningCountRef.current === 0) {
      setTasksExpanded(true);
    } else if (runningCommandCount === 0 && prevRunningCountRef.current > 0) {
      setTasksExpanded(false);
    }
    prevRunningCountRef.current = runningCommandCount;
  }, [runningCommandCount]);

  // Intent-based auto-scroll tracking: only stop following when the user
  // *explicitly* scrolls up (wheel/touch). Content growth alone never stops it.
  const userScrolledUpRef = useRef(false);

  // Debounce timer for showing the scroll-to-bottom button. During streaming,
  // content growth can transiently push us off the bottom (before followOutput
  // catches up); debouncing here keeps the button from flickering on/off every
  // chunk. Cancelled if we return to bottom within the window.
  const showBtnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const {
    draft: composerValue,
    setDraft: setComposerValue,
    hydrated: composerHydrated,
  } = useComposerStorage(sessionId);

  // Auto-discard an unsent local draft session when leaving this session page
  // (switching to another session or unmounting ChatView) if the composer has no
  // text or attachments. Deferring to a microtask keeps React StrictMode mounts safe.
  useEffect(() => {
    if (!sessionId || !isDraftSessionId(sessionId)) return;
    registerDraftMount(sessionId);
    return () => {
      unregisterDraftMount(sessionId);
      queueMicrotask(() => {
        maybeDiscardEmptyDraft(sessionId);
      });
    };
  }, [sessionId]);

  const rounds = useRounds(messages, sessionId, loadedFromRound);

  // Stable ref for rounds.length and last server round index so itemContent and
  // send handlers don't invalidate when a new round starts.
  const roundsLengthRef = useRef(rounds.length);
  roundsLengthRef.current = rounds.length;
  const lastRoundServerIdxRef = useRef(
    rounds.length > 0 ? rounds[rounds.length - 1].serverIndex : -1,
  );
  lastRoundServerIdxRef.current =
    rounds.length > 0 ? rounds[rounds.length - 1].serverIndex : -1;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const pendingScrollToBottomRef = useRef(false);

  const captureVirtuosoSnapshot = useCallback((): VirtuosoScrollSnapshot | undefined => {
    const handle = virtuosoRef.current;
    const scroller = scrollerElRef.current;
    if (!handle || typeof handle.getState !== 'function' || !scroller) return undefined;
    const viewportWidth = listWrapperRef.current?.clientWidth || scroller.clientWidth;
    let captured: StateSnapshot | null = null;
    try {
      handle.getState((state) => {
        captured = state;
      });
    } catch {
      return undefined;
    }
    if (!captured) return undefined;
    const snap = captured as StateSnapshot;
    if (!Array.isArray(snap.ranges) || snap.ranges.length === 0) return undefined;
    return {
      ranges: snap.ranges,
      scrollTop: snap.scrollTop,
      firstItemIndex: firstItemIndexRef.current,
      firstItemKey: chatListItemsRef.current[0]?.key ?? null,
      hiddenRoundCount: hiddenRoundCountRef.current,
      viewportWidth,
    };
  }, []);

  // Derive scroll-to-bottom button visibility and per-pane/session scroll state
  // ('bottom' | 'scrolled' with bottom-edge anchor) from a single DOM geometry
  // source of truth so button presence and anchored state never diverge.
  // Non-user layout callbacks (Virtuoso height changes, resize, restore settle)
  // never overwrite an existing 'scrolled' anchor — only explicit user scroll
  // (`updateAnchor: true`) or the initial transition from 'bottom' -> 'scrolled'
  // writes a new anchor.
  const syncBottomStateFromDom = useCallback(
    (opts?: { reengageAutoFollow?: boolean; updateAnchor?: boolean }) => {
      const scroller = scrollerElRef.current;
      if (
        !scroller ||
        activeScrollStateKeyRef.current !== scrollStateKeyRef.current ||
        isPrependingRef.current ||
        isRestoringScrollRef.current ||
        isScrollingToBottomRef.current
      ) {
        return;
      }
      if (scroller.scrollHeight <= 0 && scroller.clientHeight <= 0) {
        return;
      }

      const distanceFromBottom = getScrollDistanceFromBottom(scroller);
      if (distanceFromBottom <= AT_BOTTOM_THRESHOLD_PX) {
        if (showBtnTimerRef.current) {
          clearTimeout(showBtnTimerRef.current);
          showBtnTimerRef.current = null;
        }
        setIsAtBottom(true);
        if (opts?.reengageAutoFollow) {
          userScrolledUpRef.current = false;
        }
        if (!userScrolledUpRef.current) {
          setSessionScrollState(scrollStateKeyRef.current, { mode: 'bottom' });
        }
        return;
      }

      if (userScrolledUpRef.current) {
        if (showBtnTimerRef.current) {
          clearTimeout(showBtnTimerRef.current);
          showBtnTimerRef.current = null;
        }
        setIsAtBottom(false);
        if (!isJumpingRef.current && !isCompensatingResizeRef.current) {
          const curSaved = getSessionScrollState(scrollStateKeyRef.current);
          if (opts?.updateAnchor || curSaved?.mode !== 'scrolled') {
            const anchor = captureViewportBottomAnchor(scroller);
            if (anchor) {
              setSessionScrollState(scrollStateKeyRef.current, {
                mode: 'scrolled',
                anchor,
                virtuosoSnapshot: captureVirtuosoSnapshot(),
              });
            }
          }
        }
        return;
      }

      // User has not explicitly scrolled up (e.g., initial mount settling or
      // live streaming growth before auto-follow catches up): wait briefly
      // before showing the button, and re-verify real DOM geometry when the
      // window elapses. Keep an already-running timer so rapid chunks cannot
      // starve button visibility.
      if (!showBtnTimerRef.current) {
        showBtnTimerRef.current = setTimeout(() => {
          showBtnTimerRef.current = null;
          const el = scrollerElRef.current;
          if (
            !el ||
            isPrependingRef.current ||
            isRestoringScrollRef.current ||
            isScrollingToBottomRef.current
          ) {
            return;
          }
          const atBottomNow = getScrollDistanceFromBottom(el) <= AT_BOTTOM_THRESHOLD_PX;
          setIsAtBottom(atBottomNow);
          if (atBottomNow) {
            setSessionScrollState(scrollStateKeyRef.current, { mode: 'bottom' });
          } else {
            userScrolledUpRef.current = true;
            const curSaved = getSessionScrollState(scrollStateKeyRef.current);
            if (curSaved?.mode !== 'scrolled') {
              const anchor = captureViewportBottomAnchor(el);
              if (anchor) {
                setSessionScrollState(scrollStateKeyRef.current, {
                  mode: 'scrolled',
                  anchor,
                  virtuosoSnapshot: captureVirtuosoSnapshot(),
                });
              }
            }
          }
        }, OFF_BOTTOM_SETTLE_MS);
      }
    },
    [captureVirtuosoSnapshot],
  );

  const scrollConversationToBottom = useCallback(() => {
    const el = scrollerElRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
  }, []);

  // When sending a message: if the last character of the conversation is visible
  // in the viewport, focus the newly sent message by scrolling to the bottom and
  // re-enabling auto-follow. Otherwise preserve the user's reading position.
  const syncScrollIntentOnSend = useCallback(() => {
    const endVisible = isConversationEndVisible(
      scrollerElRef.current,
      lastRoundServerIdxRef.current + 1,
    );
    if (endVisible) {
      cancelActiveRestore();
      userScrolledUpRef.current = false;
      if (showBtnTimerRef.current) {
        clearTimeout(showBtnTimerRef.current);
        showBtnTimerRef.current = null;
      }
      setIsAtBottom(true);
      setSessionScrollState(scrollStateKeyRef.current, { mode: 'bottom' });
      pendingScrollToBottomRef.current = true;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          if (!userScrolledUpRef.current) {
            scrollConversationToBottom();
          }
        });
      }
    } else {
      userScrolledUpRef.current = true;
      pendingScrollToBottomRef.current = false;
      syncBottomStateFromDom();
    }
    return endVisible;
  }, [cancelActiveRestore, scrollConversationToBottom, syncBottomStateFromDom]);

  const turnNavEntries = useMemo<TurnNavigatorEntry[]>(() => {
    const pickFirstText = (msg?: Message): string => {
      if (!msg) return '';
      for (const part of msg.parts) {
        if (part.type === 'content') {
          for (const b of part.content) {
            if (b.type === 'text') {
              const txt = (b as { text: string }).text.trim();
              if (txt) return txt.replace(/\s+/g, ' ').slice(0, 120);
            }
          }
        }
      }
      return '';
    };
    const buildLocalEntry = (r: Round, globalIdx: number): TurnNavigatorEntry => {
      let agentPreview = '';
      let hasError = false;
      for (const am of r.agentMessages) {
        if (!agentPreview) agentPreview = pickFirstText(am);
        if (am.stopReason && am.stopReason !== 'end_turn') hasError = true;
      }
      return {
        index: globalIdx,
        userPreview: pickFirstText(r.userMessage),
        agentPreview,
        hasError,
      };
    };

    const lastServerIdx =
      rounds.length > 0 ? rounds[rounds.length - 1].serverIndex : loadedFromRound - 1;
    const totalCount = Math.max(serverTurnIndex.length, lastServerIdx + 1);
    if (totalCount < 2) return [];

    const roundByServerIdx = new Map<number, Round>();
    for (const r of rounds) {
      roundByServerIdx.set(r.serverIndex, r);
    }

    const merged: TurnNavigatorEntry[] = [];
    for (let i = 0; i < totalCount; i++) {
      const serverEntry = serverTurnIndex[i];
      const localRound = roundByServerIdx.get(i);
      if (localRound) {
        const localEntry = buildLocalEntry(localRound, i);
        merged.push({
          index: i,
          userPreview: localEntry.userPreview || serverEntry?.userPreview || '',
          agentPreview: localEntry.agentPreview || serverEntry?.agentPreview || '',
          hasError: localEntry.hasError,
        });
      } else if (serverEntry) {
        merged.push({ ...serverEntry, index: i });
      } else {
        merged.push({ index: i, userPreview: '', agentPreview: '' });
      }
    }
    return merged;
  }, [rounds, serverTurnIndex, loadedFromRound]);

  /**
   * Resolve a list of round indices from local IndexedDB + backend RPC via the
   * shared round loader. Shared by `warmRoundsCache` and `loadRoundRange`.
   */
  const fetchAndCacheRounds = useCallback(
    (sid: string, wanted: number[]) =>
      fetchAndCacheSessionRounds(sid, wanted, agent ? getClient(agent.id) : null),
    [agent, getClient],
  );

  /**
   * Silently warm the next window of earlier rounds into IndexedDB without
   * mutating React state or DOM. When the user scrolls up into that range,
   * `loadRoundRange` hits local IndexedDB (~2ms) with zero network stall.
   */
  const warmRoundsCache = useCallback(
    (sid: string, fromRound: number, toRoundExclusive: number) => {
      const start = Math.max(0, Math.floor(fromRound));
      const end = Math.max(start, Math.floor(toRoundExclusive));
      if (start >= end) return;
      if (!agent || !getClient(agent.id)) return;

      const key = `${sid}:${start}:${end}`;
      if (warmingRoundsInFlightRef.current.has(key)) return;

      const wanted: number[] = [];
      for (let i = start; i < end; i++) wanted.push(i);

      const task = (async () => {
        try {
          await fetchAndCacheRounds(sid, wanted);
        } catch {
          // Best-effort silent cache warming
        } finally {
          warmingRoundsInFlightRef.current.delete(key);
        }
      })();

      warmingRoundsInFlightRef.current.set(key, task);
    },
    [agent, getClient, fetchAndCacheRounds],
  );

  const loadRoundRangeForSession = useCallback(
    async (
      sid: SessionId,
      targetFromRound: number,
      options?: { preserveAnchor?: boolean; warmNext?: boolean },
    ): Promise<boolean> => {
      const target = Math.max(0, Math.floor(targetFromRound));
      const preserveAnchor = options?.preserveAnchor !== false;
      const warmNext = options?.warmNext !== false;
      const isInCurrentScope = () =>
        activeSessionIdRef.current === sid ||
        (listScopeKeyRef.current === 'quick-chat' && isQuickChatSessionId(sid));

      const run = async (): Promise<boolean> => {
        const currentFrom = sessionStore.getState().sessions.get(sid)?.loadedFromRound ?? 0;
        if (target >= currentFrom) return true;

        // If a background cache warm overlaps `[target, currentFrom)`, await it
        // first so we reuse its result instead of issuing duplicate RPCs.
        const overlappingWarms: Promise<void>[] = [];
        for (const [key, promise] of warmingRoundsInFlightRef.current) {
          const parts = key.split(':');
          if (parts.length !== 3 || parts[0] !== sid) continue;
          const wStart = Number(parts[1]);
          const wEnd = Number(parts[2]);
          if (wStart < currentFrom && wEnd > target) {
            overlappingWarms.push(promise);
          }
        }
        if (overlappingWarms.length > 0) {
          await Promise.allSettled(overlappingWarms);
        }

        const wanted: number[] = [];
        for (let i = target; i < currentFrom; i++) wanted.push(i);

        const resolved = await fetchAndCacheRounds(sid, wanted);
        if (!resolved) return false;
        const { cached, orphanUpdatesByRound, batchUnresolvedOrphans } = resolved;

        // Only advance `loadedFromRound` over a contiguous suffix ending at `currentFrom - 1`
        // so we never skip over a missing round if a network call failed partway.
        let effectiveTarget = currentFrom;
        for (let i = currentFrom - 1; i >= target; i--) {
          if (!cached.has(i)) break;
          effectiveTarget = i;
        }
        if (effectiveTarget >= currentFrom) return false;

        const toPrepend: Message[] = [];
        for (let i = effectiveTarget; i < currentFrom; i++) {
          const msgs = cached.get(i);
          if (msgs) {
            toPrepend.push(...msgs);
          }
        }
        let unresolvedOrphans = batchUnresolvedOrphans;
        if (effectiveTarget > target && orphanUpdatesByRound.size > 0) {
          const prependedRounds = new Map<number, Message[]>();
          for (let i = effectiveTarget; i < currentFrom; i++) {
            const msgs = cached.get(i);
            if (msgs) prependedRounds.set(i, msgs);
          }
          unresolvedOrphans = reconcileRoundToolCallPatches(prependedRounds, orphanUpdatesByRound);
        }

        // Capture exact visual anchor right before state commit so the viewport
        // stays pixel-locked across variable-height prepends.
        if (preserveAnchor && isInCurrentScope()) {
          const anchor = captureScrollAnchor(scrollerElRef.current);
          if (anchor) {
            pendingPrependAnchorRef.current = {
              scopeKey: listScopeKeyRef.current,
              anchor,
              prevItemCount: chatListItemsRef.current.length,
              prevEarlierCount: totalEarlierCountRef.current,
            };
          }
        }

        sessionStore
          .getState()
          .prependHistoricalMessages(sid, toPrepend, effectiveTarget, unresolvedOrphans);

        // Proactively warm the NEXT batch into IndexedDB in the background so
        // continued upward scrolling hits local cache with zero wait.
        if (warmNext && effectiveTarget > 0) {
          warmRoundsCache(
            sid,
            Math.max(0, effectiveTarget - PREFETCH_ROUNDS_STEP),
            effectiveTarget,
          );
        }

        return effectiveTarget <= target;
      };

      const prev = loadingRoundsInFlightRef.current;
      const task = (async () => {
        if (prev) {
          try {
            await prev;
          } catch {
            // Continue with fresh range attempt
          }
        }
        if (isInCurrentScope()) {
          setLoadingEarlierRounds(true);
        }
        try {
          return await run();
        } finally {
          if (isInCurrentScope()) {
            setLoadingEarlierRounds(false);
          }
        }
      })();

      loadingRoundsInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (loadingRoundsInFlightRef.current === task) {
          loadingRoundsInFlightRef.current = null;
        }
      }
    },
    [fetchAndCacheRounds, warmRoundsCache],
  );

  const loadRoundRange = useCallback(
    async (
      targetFromRound: number,
      options?: { preserveAnchor?: boolean; warmNext?: boolean },
    ): Promise<boolean> => {
      if (!sessionId) return false;
      return loadRoundRangeForSession(sessionId, targetFromRound, options);
    },
    [sessionId, loadRoundRangeForSession],
  );

  // Quietly prefetch one window of earlier rounds right after initial tail paint
  // (using local per-round IndexedDB cache first, only fetching cache misses).
  useEffect(() => {
    if (!sessionId || isLoadingHistory) {
      prefetchedSessionRef.current = null;
      return;
    }
    if (loadedFromRound <= 0 || prefetchedSessionRef.current === sessionId) return;
    prefetchedSessionRef.current = sessionId;
    const timer = window.setTimeout(() => {
      if (isRestoringScrollRef.current) return;
      const currentFrom = sessionStore.getState().sessions.get(sessionId)?.loadedFromRound ?? 0;
      if (currentFrom > 0) {
        void loadRoundRange(Math.max(0, currentFrom - PREFETCH_ROUNDS_STEP));
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [sessionId, isLoadingHistory, loadedFromRound, loadRoundRange]);

  // Selection-to-Quote: capture selected text inside the chat message list.
  const handleListMouseUp = useCallback(() => {
    if (shareMode || !sessionId) {
      setQuoteSelection(null);
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setQuoteSelection(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      setQuoteSelection(null);
      return;
    }
    const wrapper = listWrapperRef.current;
    if (!wrapper) return;
    const range = sel.getRangeAt(0);
    if (!wrapper.contains(range.commonAncestorContainer)) {
      setQuoteSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const wrapRect = wrapper.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setQuoteSelection(null);
      return;
    }
    const top = Math.max(8, rect.top - wrapRect.top - 34);
    const left = Math.max(12, Math.min(wrapRect.width - 96, rect.left - wrapRect.left + rect.width / 2 - 40));
    setQuoteSelection({ text: text.slice(0, 1600), top, left });
  }, [shareMode, sessionId]);

  const handleApplyQuote = useCallback(() => {
    if (!quoteSelection || !sessionId) return;
    const quoted = quoteSelection.text
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n') + '\n\n';
    workbenchUiStore.getState().insertToComposer(sessionId, quoted, 'quote');
    setQuoteSelection(null);
    window.getSelection()?.removeAllRanges();
  }, [quoteSelection, sessionId]);

  const handleRetryRound = useCallback(
    (round: Round) => {
      if (!sessionId || !round.userMessage) return;
      const blocks: ContentBlock[] = [];
      for (const part of round.userMessage.parts) {
        if (part.type === 'content') {
          for (const b of part.content) blocks.push(b);
        }
      }
      if (blocks.length === 0) return;
      syncScrollIntentOnSend();
      void send(blocks).catch(() => {});
    },
    [sessionId, send, syncScrollIntentOnSend],
  );

  // Anchor the hidden-round prefix on session switch / history load completion
  // so appending new rounds (user sends or steer commits) never evicts top items
  // or shifts Virtuoso's `firstItemIndex` upward. Derived purely during render
  // and committed inside `useLayoutEffect` (no render-phase setState or ref mutation).
  const [windowAnchor, setWindowAnchor] = useState<{
    sessionId: string | null;
    wasLoading: boolean;
    hiddenCount: number;
  }>(() => ({
    sessionId,
    wasLoading: isLoadingHistory,
    hiddenCount: Math.max(0, rounds.length - INITIAL_VISIBLE_ROUNDS),
  }));

  const shouldResetWindow =
    windowAnchor.sessionId !== sessionId ||
    (windowAnchor.wasLoading && !isLoadingHistory) ||
    (windowAnchor.hiddenCount > 0 && windowAnchor.hiddenCount >= rounds.length);

  const defaultHiddenCount = Math.max(0, rounds.length - INITIAL_VISIBLE_ROUNDS);
  let resetHiddenCount = defaultHiddenCount;
  if (
    shouldResetWindow &&
    savedScrollState?.mode === 'scrolled' &&
    savedScrollState.anchor.roundIndex >= 0
  ) {
    const targetLocalIdx = rounds.findIndex(
      (r) => r.serverIndex >= savedScrollState.anchor.roundIndex,
    );
    if (targetLocalIdx >= 0) {
      const snapHidden = savedScrollState.virtuosoSnapshot?.hiddenRoundCount;
      if (snapHidden !== undefined && snapHidden >= 0 && snapHidden <= targetLocalIdx) {
        resetHiddenCount = snapHidden;
      } else if (targetLocalIdx < defaultHiddenCount) {
        // Keep a small context buffer above the anchored round so content visible
        // above the bottom edge is mounted immediately without waiting for prepend.
        resetHiddenCount = Math.max(0, targetLocalIdx - 3);
      }
    }
  }

  const hiddenRoundCount = shouldResetWindow
    ? resetHiddenCount
    : windowAnchor.hiddenCount;
  hiddenRoundCountRef.current = hiddenRoundCount;

  useLayoutEffect(() => {
    if (shouldResetWindow || windowAnchor.wasLoading !== isLoadingHistory) {
      setWindowAnchor({
        sessionId,
        wasLoading: isLoadingHistory,
        hiddenCount: hiddenRoundCount,
      });
    }
  }, [
    sessionId,
    isLoadingHistory,
    shouldResetWindow,
    hiddenRoundCount,
    windowAnchor.sessionId,
    windowAnchor.wasLoading,
  ]);

  const visibleRounds = useMemo(() => {
    if (hiddenRoundCount <= 0) return rounds;
    return rounds.slice(hiddenRoundCount);
  }, [rounds, hiddenRoundCount]);

  const visibleRoundsRef = useRef(visibleRounds);
  visibleRoundsRef.current = visibleRounds;

  // Reset Quick Chat preceding-segment window when leaving Quick Chat;
  // auto-include the most recent sealed segment when entering a fresh/short
  // active segment or immediately after clearing context.
  const prevQuickChatSessionRef = useRef<SessionId | null>(sessionId);
  useEffect(() => {
    const prevSid = prevQuickChatSessionRef.current;
    prevQuickChatSessionRef.current = sessionId;

    if (!isQuickChat) {
      setEarliestPrecedingId((cur) => (cur === null ? cur : null));
      return;
    }

    if (
      prevSid &&
      prevSid !== QUICK_CHAT_DRAFT_ID &&
      sessionId === QUICK_CHAT_DRAFT_ID
    ) {
      // Just cleared context: immediately keep the just-sealed segment visible
      // above the newly appended clear divider and scroll to bottom.
      userScrolledUpRef.current = false;
      pendingScrollToBottomRef.current = true;
      setEarliestPrecedingId((cur) => cur ?? prevSid);
      return;
    }

    if (
      savedScrollState?.mode === 'scrolled' &&
      savedScrollState.anchor.quickChatSegmentId &&
      precedingQuickChatSegments.some(
        (s) => s.sessionId === savedScrollState.anchor.quickChatSegmentId,
      )
    ) {
      const targetSegId = savedScrollState.anchor.quickChatSegmentId;
      const targetIdx = precedingQuickChatSegments.findIndex((s) => s.sessionId === targetSegId);
      const curIdx = earliestPrecedingId
        ? precedingQuickChatSegments.findIndex((s) => s.sessionId === earliestPrecedingId)
        : -1;
      if (curIdx < 0 || targetIdx < curIdx) {
        setEarliestPrecedingId(targetSegId);
        return;
      }
    }

    if (
      precedingQuickChatSegments.length > 0 &&
      !earliestPrecedingId &&
      (sessionId === QUICK_CHAT_DRAFT_ID ||
        (!isLoadingHistory && loadedFromRound === 0 && rounds.length < INITIAL_VISIBLE_ROUNDS))
    ) {
      setEarliestPrecedingId(
        precedingQuickChatSegments[precedingQuickChatSegments.length - 1].sessionId,
      );
    }
  }, [
    isQuickChat,
    sessionId,
    precedingQuickChatSegments,
    earliestPrecedingId,
    isLoadingHistory,
    loadedFromRound,
    rounds.length,
    savedScrollState,
  ]);

  const { visiblePrecedingSegments, unloadedPrecedingCount } = useMemo(() => {
    if (!isQuickChat || precedingQuickChatSegments.length === 0) {
      return {
        visiblePrecedingSegments: EMPTY_QUICK_CHAT_SEGMENTS,
        unloadedPrecedingCount: 0,
      };
    }
    if (!earliestPrecedingId) {
      return {
        visiblePrecedingSegments: EMPTY_QUICK_CHAT_SEGMENTS,
        unloadedPrecedingCount: precedingQuickChatSegments.length,
      };
    }
    const startIdx = precedingQuickChatSegments.findIndex(
      (s) => s.sessionId === earliestPrecedingId,
    );
    if (startIdx < 0) {
      return {
        visiblePrecedingSegments: EMPTY_QUICK_CHAT_SEGMENTS,
        unloadedPrecedingCount: precedingQuickChatSegments.length,
      };
    }
    return {
      visiblePrecedingSegments: precedingQuickChatSegments.slice(startIdx),
      unloadedPrecedingCount: startIdx,
    };
  }, [isQuickChat, precedingQuickChatSegments, earliestPrecedingId]);

  const visiblePrecedingIds = useMemo(
    () => visiblePrecedingSegments.map((s) => s.sessionId),
    [visiblePrecedingSegments],
  );

  // Return stable Session object references directly so `useShallow` compares
  // element references without allocating fresh wrapper objects each render.
  const visiblePrecedingSessions = useStore(
    sessionStore,
    useShallow((s) => {
      if (visiblePrecedingIds.length === 0) return EMPTY_PRECEDING_SESSIONS;
      return visiblePrecedingIds.map((sid) => s.sessions.get(sid) ?? null);
    }),
  );

  const visiblePrecedingData = useMemo(
    () =>
      visiblePrecedingIds.map((sid, idx) => {
        const sess = visiblePrecedingSessions[idx];
        return {
          sessionId: sid,
          messages: sess?.messages ?? [],
          loadedFromRound: sess?.loadedFromRound ?? 0,
        };
      }),
    [visiblePrecedingIds, visiblePrecedingSessions],
  );

  const ensurePrecedingSegmentLoaded = useCallback(
    async (segId: SessionId): Promise<void> => {
      if (!segId || syncedPrecedingSegmentsRef.current.has(segId)) return;
      // If this segment is already live-loaded in `acpStore` (e.g. the segment
      // that was just sealed via Clear Context), keep its live messages intact
      // without issuing a destructive full reload.
      const wsCwd = findWorkspaceBySession(acpStore.getState().workspaces, segId);
      const isAlreadyLiveLoaded = Boolean(
        wsCwd && acpStore.getState().workspaces.get(wsCwd)?.sessions.get(segId)?.loaded,
      );
      const existingMsgs = sessionStore.getState().sessions.get(segId)?.messages;
      if (isAlreadyLiveLoaded && existingMsgs && existingMsgs.length > 0) {
        syncedPrecedingSegmentsRef.current.add(segId);
        return;
      }

      const inFlight = inFlightPrecedingSyncRef.current.get(segId);
      if (inFlight) return inFlight;

      const task = (async () => {
        if (!existingMsgs || existingMsgs.length === 0) {
          try {
            await hydrateSessionFromCache(segId);
          } catch {
            // Non-fatal: continue with live RPC load
          }
        }
        // Only mark the segment synced after a connected live sync completes so
        // partial/offline cache hydration always reconciles once online.
        const client = agent ? getClient(agent.id) : null;
        const cwd = quickChatCwd || workspaceCwd;
        if (client && cwd && agent?.status === 'connected') {
          try {
            await syncOrLoadSession(client, segId, cwd);
            syncedPrecedingSegmentsRef.current.add(segId);
          } catch {
            // Historical segment may have been manually pruned on disk; mark
            // attempted while connected so upward scroll never stalls retrying it.
            syncedPrecedingSegmentsRef.current.add(segId);
          }
        }
      })().finally(() => {
        inFlightPrecedingSyncRef.current.delete(segId);
      });

      inFlightPrecedingSyncRef.current.set(segId, task);
      return task;
    },
    [agent, getClient, quickChatCwd, workspaceCwd],
  );

  useEffect(() => {
    if (!isQuickChat || visiblePrecedingSegments.length === 0) return;
    for (const seg of visiblePrecedingSegments) {
      if (!syncedPrecedingSegmentsRef.current.has(seg.sessionId)) {
        void ensurePrecedingSegmentLoaded(seg.sessionId);
      }
    }
  }, [isQuickChat, visiblePrecedingSegments, agent?.status, ensurePrecedingSegmentLoaded]);

  const chatListItems = useMemo<ChatListItem[]>(() => {
    const items: ChatListItem[] = [];
    if (isQuickChat && visiblePrecedingSegments.length > 0) {
      const dataBySid = new Map(visiblePrecedingData.map((d) => [d.sessionId, d]));
      const segIndexBySid = new Map(quickChatSegments.map((s, idx) => [s.sessionId, idx]));
      const lastPrecedingIdx = visiblePrecedingSegments.length - 1;
      for (let i = 0; i < visiblePrecedingSegments.length; i++) {
        const seg = visiblePrecedingSegments[i];
        const segData = dataBySid.get(seg.sessionId);
        const segRounds = segData
          ? groupMessagesIntoRounds(segData.messages, segData.loadedFromRound)
          : [];
        const globalSegIdx = segIndexBySid.get(seg.sessionId) ?? i;
        for (const r of segRounds) {
          const baseKey = r.userMessage?.id ?? r.agentMessages[0]?.id ?? String(r.serverIndex);
          items.push({
            kind: 'round',
            key: `qc:${seg.sessionId}:${baseKey}`,
            sessionId: seg.sessionId,
            round: r,
            isHistoricalSegment: true,
            anchorIndex: -((globalSegIdx + 1) * 100000) + r.serverIndex,
          });
        }
        if (segRounds.length > 0 || i === lastPrecedingIdx) {
          items.push({
            kind: 'clear-divider',
            key: `qc-divider:${seg.sessionId}`,
            clearedAt: seg.clearedAt,
            segmentSessionId: seg.sessionId,
          });
        }
      }
    }
    if (sessionId) {
      for (const round of visibleRounds) {
        const baseKey = round.userMessage?.id ?? round.agentMessages[0]?.id ?? `round-${round.serverIndex}`;
        items.push({
          kind: 'round',
          key: isQuickChat ? `qc:${sessionId}:${baseKey}` : baseKey,
          sessionId,
          round,
          isHistoricalSegment: false,
          anchorIndex: round.serverIndex,
        });
      }
    }
    return items;
  }, [
    isQuickChat,
    visiblePrecedingSegments,
    visiblePrecedingData,
    quickChatSegments,
    sessionId,
    visibleRounds,
  ]);

  chatListItemsRef.current = chatListItems;

  const oldestPrecedingData = visiblePrecedingData[0] ?? null;
  const oldestPrecedingEarlierRounds = oldestPrecedingData?.loadedFromRound ?? 0;
  const totalEarlierRounds = loadedFromRound + hiddenRoundCount;
  const totalEarlierCount = totalEarlierRounds + oldestPrecedingEarlierRounds;
  const hasEarlierHistory = totalEarlierCount > 0 || unloadedPrecedingCount > 0;

  // Keep Virtuoso's `firstItemIndex` locked to a stable anchor item's identity
  // (`anchorVirtuosoIndex - anchorLocalIdx`) as a pure derivation — resilient
  // to React StrictMode double renders, 0-message archived rounds, Quick Chat
  // clear-context transitions, and concurrent prepend + tail-append batches.
  const [virtuosoAnchor, setVirtuosoAnchor] = useState<{
    scopeKey: string | null;
    wasLoading: boolean;
    key: string | null;
    virtuosoIndex: number;
  }>(() => {
    const first = chatListItems[0];
    return {
      scopeKey: listScopeKey,
      wasLoading: isLoadingHistory,
      key: first?.key ?? null,
      virtuosoIndex: VIRTUOSO_BASE_INDEX + totalEarlierCount,
    };
  });

  useLayoutEffect(() => {
    const needsReset =
      virtuosoAnchor.scopeKey !== listScopeKey ||
      (virtuosoAnchor.wasLoading && !isLoadingHistory) ||
      (virtuosoAnchor.key === null && chatListItems.length > 0);
    if (needsReset) {
      const first = chatListItems[0];
      setVirtuosoAnchor({
        scopeKey: listScopeKey,
        wasLoading: isLoadingHistory,
        key: first?.key ?? null,
        virtuosoIndex: VIRTUOSO_BASE_INDEX + totalEarlierCount,
      });
    } else if (virtuosoAnchor.wasLoading !== isLoadingHistory) {
      setVirtuosoAnchor((prev) => ({ ...prev, wasLoading: isLoadingHistory }));
    }
  }, [
    listScopeKey,
    isLoadingHistory,
    chatListItems,
    totalEarlierCount,
    virtuosoAnchor.scopeKey,
    virtuosoAnchor.wasLoading,
    virtuosoAnchor.key,
  ]);

  const firstItemIndex = useMemo(() => {
    if (
      virtuosoAnchor.scopeKey === listScopeKey &&
      !virtuosoAnchor.wasLoading &&
      !isLoadingHistory &&
      virtuosoAnchor.key !== null
    ) {
      const anchorLocalIdx = chatListItems.findIndex((it) => it.key === virtuosoAnchor.key);
      if (anchorLocalIdx >= 0) {
        return Math.max(0, virtuosoAnchor.virtuosoIndex - anchorLocalIdx);
      }
    }
    return VIRTUOSO_BASE_INDEX + totalEarlierCount;
  }, [virtuosoAnchor, listScopeKey, isLoadingHistory, chatListItems, totalEarlierCount]);

  firstItemIndexRef.current = firstItemIndex;
  const totalEarlierCountRef = useRef(totalEarlierCount);
  totalEarlierCountRef.current = totalEarlierCount;
  const hasEarlierHistoryRef = useRef(hasEarlierHistory);
  hasEarlierHistoryRef.current = hasEarlierHistory;

  // Freeze Virtuoso mount-time positioning props per `listScopeKey` mount so
  // re-renders never re-emit `restoreStateFrom` or `initialTopMostItemIndex`.
  const virtuosoMountConfigRef = useRef<{
    scopeKey: string | null;
    wasLoading: boolean;
    hadItems: boolean;
    restoreStateFrom: StateSnapshot | undefined;
    initialTopMostItemIndex: number | { index: number; align: 'end' } | undefined;
    usesVirtuosoSnapshot: boolean;
  }>({
    scopeKey: null,
    wasLoading: true,
    hadItems: false,
    restoreStateFrom: undefined,
    initialTopMostItemIndex: undefined,
    usesVirtuosoSnapshot: false,
  });

  if (
    virtuosoMountConfigRef.current.scopeKey !== listScopeKey ||
    (virtuosoMountConfigRef.current.wasLoading && !isLoadingHistory) ||
    (!virtuosoMountConfigRef.current.hadItems && chatListItems.length > 0)
  ) {
    let restoreStateFrom: StateSnapshot | undefined;
    let initialTopMostItemIndex: number | { index: number; align: 'end' } | undefined;
    let usesVirtuosoSnapshot = false;

    if (!isLoadingHistory && chatListItems.length > 0) {
      if (savedScrollState?.mode === 'scrolled') {
        const snap = savedScrollState.virtuosoSnapshot;
        const wrapperWidth = listWrapperRef.current?.clientWidth ?? 0;
        const widthMatches =
          snap !== undefined &&
          (wrapperWidth === 0 || Math.abs(snap.viewportWidth - wrapperWidth) <= 2);
        const prefixMatches =
          snap !== undefined &&
          snap.firstItemIndex === firstItemIndex &&
          snap.firstItemKey === (chatListItems[0]?.key ?? null) &&
          snap.ranges.length > 0;
        if (snap && widthMatches && prefixMatches) {
          restoreStateFrom = { ranges: snap.ranges, scrollTop: snap.scrollTop };
          usesVirtuosoSnapshot = true;
        }
        // When snapshot cannot be reused (e.g. resized while away or prefix shifted),
        // omit initialTopMostItemIndex so Virtuoso mounts immediately without je(4)
        // or its 150ms listRefresh retry fighting semantic bottom-anchor alignment.
      } else {
        initialTopMostItemIndex =
          chatListItems.length > 1
            ? { index: chatListItems.length - 1, align: 'end' as const }
            : 0;
      }
    }

    virtuosoMountConfigRef.current = {
      scopeKey: listScopeKey,
      wasLoading: isLoadingHistory,
      hadItems: chatListItems.length > 0,
      restoreStateFrom,
      initialTopMostItemIndex,
      usesVirtuosoSnapshot,
    };
  }

  // Mask Virtuoso's 4-frame initialTopMostItemIndex / restoreStateFrom mount cycle
  // (probe frame -> empty frames -> je(4) scroll -> aligned paint) so switching
  // sessions reveals once at the settled position with zero blank flash.
  const isAwaitingInitialReveal =
    !isLoadingHistory &&
    chatListItems.length > 0 &&
    Boolean(listScopeKey) &&
    revealedScopeKey !== listScopeKey;

  useEffect(() => {
    if (isLoadingHistory) {
      setRevealedScopeKey(null);
    }
  }, [isLoadingHistory]);

  useEffect(() => {
    if (!isAwaitingInitialReveal || !listScopeKey) return;
    if (typeof window === 'undefined') {
      revealScopeNow(listScopeKey);
      return;
    }
    const safetyTimer = window.setTimeout(() => {
      revealScopeNow(listScopeKey);
    }, 250);
    return () => window.clearTimeout(safetyTimer);
  }, [isAwaitingInitialReveal, listScopeKey, revealScopeNow]);

  const matchedRoundIndices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!searchOpen || !q) return [];
    const hits: number[] = [];
    for (const item of chatListItems) {
      if (item.kind === 'round' && item.isHistoricalSegment) {
        if (extractRoundSearchText(item.round).includes(q)) {
          hits.push(item.anchorIndex);
        }
      }
    }
    for (let i = 0; i < rounds.length; i++) {
      if (extractRoundSearchText(rounds[i]).includes(q)) {
        hits.push(rounds[i].serverIndex);
      }
    }
    return hits;
  }, [searchOpen, searchQuery, chatListItems, rounds]);

  const activeMatchedRoundIdx =
    matchedRoundIndices.length > 0
      ? matchedRoundIndices[Math.min(searchMatchCursor, matchedRoundIndices.length - 1)]
      : null;

  useEffect(() => {
    setSearchMatchCursor(matchedRoundIndices.length > 0 ? matchedRoundIndices.length - 1 : 0);
  }, [searchQuery, matchedRoundIndices.length]);

  const jumpToMatchedRound = useCallback(
    (roundIdx: number) => {
      cancelActiveJump();
      cancelActiveRestore();
      cancelScrollToBottomSettle();
      const token = jumpTokenRef.current;
      // Always pause auto-follow to bottom when jumping to a round's start
      // (even for the latest round, whose model reply may be taller than the viewport).
      userScrolledUpRef.current = true;
      userInteractedSinceRestoreRef.current = true;
      revealScopeNow(listScopeKeyRef.current);
      isJumpingRef.current = true;
      pendingPrependAnchorRef.current = null;
      setActiveTurnIdx(roundIdx);
      pendingJumpRef.current = { token, sessionId, roundIdx };

      if (roundIdx >= 0 && roundIdx < loadedFromRound) {
        void loadRoundRange(roundIdx, { preserveAnchor: false, warmNext: false })
          .then((ok) => {
            if (
              jumpTokenRef.current !== token ||
              !sessionId ||
              activeSessionIdRef.current !== sessionId
            ) {
              return;
            }
            const nowFrom = sessionStore.getState().sessions.get(sessionId)?.loadedFromRound ?? 0;
            if (!ok && nowFrom > roundIdx) {
              cancelActiveJump();
              return;
            }
            if (hiddenRoundCount > 0) {
              setWindowAnchor((prev) => ({ ...prev, hiddenCount: 0 }));
            }
            if (pendingJumpRef.current?.token === token) {
              setJumpRequestSeq((n) => n + 1);
            }
          })
          .catch(() => {
            if (jumpTokenRef.current === token) {
              cancelActiveJump();
            }
          });
        return;
      }

      if (roundIdx >= 0) {
        const localInLoaded = rounds.findIndex((r) => r.serverIndex >= roundIdx);
        if (localInLoaded >= 0 && localInLoaded < hiddenRoundCount) {
          setWindowAnchor((prev) => ({ ...prev, hiddenCount: Math.max(0, localInLoaded) }));
        }
      }
      setJumpRequestSeq((n) => n + 1);
    },
    [
      cancelActiveJump,
      cancelActiveRestore,
      cancelScrollToBottomSettle,
      loadedFromRound,
      hiddenRoundCount,
      loadRoundRange,
      revealScopeNow,
      rounds,
      sessionId,
    ],
  );

  // Align the target round's `<UserMessage>` cleanly to the top of the viewport
  // (with the model output flowing right below it), absorbing Virtuoso's initial
  // variable-height estimate error across a short, user-cancellable rAF settle loop.
  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || pending.sessionId !== sessionId) return;
    if (pending.roundIdx >= 0 && pending.roundIdx < loadedFromRound) return;
    if (
      pending.roundIdx >= 0 &&
      hiddenRoundCount > 0 &&
      rounds[hiddenRoundCount - 1] !== undefined &&
      rounds[hiddenRoundCount - 1].serverIndex >= pending.roundIdx
    ) {
      return;
    }

    const { token, roundIdx } = pending;
    const localIdx = chatListItems.findIndex(
      (it) =>
        it.kind === 'round' &&
        (roundIdx < 0 ? it.anchorIndex === roundIdx : it.anchorIndex >= roundIdx),
    );
    pendingJumpRef.current = null;

    if (localIdx < 0 || localIdx >= chatListItems.length) {
      if (jumpTokenRef.current === token) {
        cancelActiveJump();
      }
      return;
    }

    const targetItem = chatListItems[localIdx];
    const targetRoundIdx = targetItem.kind === 'round' ? targetItem.anchorIndex : roundIdx;
    const JUMP_TOP_PADDING = 16;
    const MAX_SETTLE_FRAMES = 14;

    const initialAlign = alignRoundToViewportTop(
      scrollerElRef.current,
      targetRoundIdx,
      JUMP_TOP_PADDING,
    );
    if (initialAlign === 'not_mounted') {
      virtuosoRef.current?.scrollToIndex({
        index: localIdx,
        align: 'start',
        offset: -JUMP_TOP_PADDING,
        behavior: 'auto',
      });
    } else if (scrollerElRef.current) {
      prevScrollTopRef.current = scrollerElRef.current.scrollTop;
      if (getScrollDistanceFromBottom(scrollerElRef.current) > AT_BOTTOM_THRESHOLD_PX) {
        const anchor = captureViewportBottomAnchor(scrollerElRef.current);
        if (anchor) {
          setSessionScrollState(scrollStateKeyRef.current, {
            mode: 'scrolled',
            anchor,
            virtuosoSnapshot: captureVirtuosoSnapshot(),
          });
        }
      }
    }
    syncBottomStateFromDom();

    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      if (jumpTokenRef.current === token) {
        isJumpingRef.current = false;
      }
      syncBottomStateFromDom({ updateAnchor: true });
      return;
    }

    let frame = 0;
    let consecutiveAligned = initialAlign === 'aligned' ? 1 : 0;

    const step = () => {
      jumpRafIdRef.current = null;
      if (jumpTokenRef.current !== token || activeSessionIdRef.current !== sessionId) {
        return;
      }
      frame += 1;
      const scroller = scrollerElRef.current;
      const status = alignRoundToViewportTop(scroller, targetRoundIdx, JUMP_TOP_PADDING);
      if (status === 'not_mounted') {
        consecutiveAligned = 0;
        const currentLocalIdx = chatListItemsRef.current.findIndex(
          (it) =>
            it.kind === 'round' &&
            (targetRoundIdx < 0 ? it.anchorIndex === targetRoundIdx : it.anchorIndex >= targetRoundIdx),
        );
        if (currentLocalIdx >= 0) {
          virtuosoRef.current?.scrollToIndex({
            index: currentLocalIdx,
            align: 'start',
            offset: -JUMP_TOP_PADDING,
            behavior: 'auto',
          });
        }
      } else {
        if (scroller) {
          prevScrollTopRef.current = scroller.scrollTop;
        }
        setActiveTurnIdx(targetRoundIdx);
        consecutiveAligned = status === 'aligned' ? consecutiveAligned + 1 : 0;
      }

      if (consecutiveAligned >= 2 || frame >= MAX_SETTLE_FRAMES) {
        if (jumpTokenRef.current === token) {
          isJumpingRef.current = false;
        }
        syncBottomStateFromDom({ updateAnchor: true });
        return;
      }
      jumpRafIdRef.current = window.requestAnimationFrame(step);
    };

    jumpRafIdRef.current = window.requestAnimationFrame(step);
  }, [
    jumpRequestSeq,
    sessionId,
    loadedFromRound,
    hiddenRoundCount,
    rounds,
    chatListItems,
    cancelActiveJump,
    captureVirtuosoSnapshot,
    syncBottomStateFromDom,
  ]);

  useEffect(() => {
    if (activeMatchedRoundIdx !== null) {
      jumpToMatchedRound(activeMatchedRoundIdx);
    }
  }, [activeMatchedRoundIdx, jumpToMatchedRound]);

  const handleForkAtRound = useCallback(
    async (round: Round, roundIdx: number) => {
      if (!sessionId || !round.userMessage) return;
      if (loadedFromRound > 0) {
        await loadRoundRange(0);
      }
      const msgs = sessionStore.getState().sessions.get(sessionId)?.messages ?? messagesRef.current;
      const pos = msgs.findIndex((m) => m.id === round.userMessage!.id);
      if (pos <= 0) return;
      try {
        const newId = await branchSessionAtMessage(
          sessionId,
          pos,
          'fork',
          roundIdx + 1,
        );
        setActiveSession(newId);
      } catch (err) {
        console.error('Failed to fork before round:', err);
      }
    },
    [sessionId, loadedFromRound, loadRoundRange, branchSessionAtMessage, setActiveSession],
  );

  const handleUnwindAtRound = useCallback(
    async (round: Round, roundIdx: number, promptText: string) => {
      if (!sessionId || !round.userMessage) return;
      if (loadedFromRound > 0) {
        await loadRoundRange(0);
      }
      const msgs = sessionStore.getState().sessions.get(sessionId)?.messages ?? messagesRef.current;
      const pos = msgs.findIndex((m) => m.id === round.userMessage!.id);
      if (pos < 0) return;
      try {
        const newId = await branchSessionAtMessage(
          sessionId,
          pos,
          'unwind',
          roundIdx + 1,
        );
        if (promptText) {
          seedComposerDraft(newId, promptText);
        }
        setActiveSession(newId);
      } catch (err) {
        console.error('Failed to unwind to round:', err);
      }
    },
    [sessionId, loadedFromRound, loadRoundRange, branchSessionAtMessage, setActiveSession],
  );

  const focusComposerEnd = useCallback((textLength: number) => {
    if (focusComposerTimerRef.current !== null) {
      clearTimeout(focusComposerTimerRef.current);
    }
    focusComposerTimerRef.current = setTimeout(() => {
      focusComposerTimerRef.current = null;
      const ta = chatViewRef.current?.querySelector<HTMLTextAreaElement>('textarea');
      if (ta) {
        ta.focus();
        ta.setSelectionRange(textLength, textLength);
      }
    }, 0);
  }, []);

  const handleUserMessageEdit = useCallback((text: string) => {
    setComposerValue(text);
    // Focus the composer so the user can edit immediately.
    focusComposerEnd(text.length);
  }, [setComposerValue, focusComposerEnd]);

  // Handle cross-component quote/insert requests targeting this session's composer.
  const composerInsert = workbenchUiStore((s) => s.composerInsert);
  useEffect(() => {
    if (!composerInsert || !sessionId || !composerHydrated) return;
    if (composerInsert.sessionId && composerInsert.sessionId !== sessionId) return;
    const { seq, text, mode } = composerInsert;
    // Guard against duplicate consumption when two split panes show the same session.
    if (workbenchUiStore.getState().composerInsert?.seq !== seq) return;
    workbenchUiStore.getState().clearComposerInsert(seq);
    const nextValue =
      mode === 'quote'
        ? composerValue.trim()
          ? `${composerValue.replace(/\s+$/, '')}\n\n${text}`
          : text
        : composerValue.length > 0 && !/\s$/.test(composerValue)
          ? `${composerValue} ${text}`
          : `${composerValue}${text}`;
    setComposerValue(nextValue);
    focusComposerEnd(nextValue.length);
  }, [composerInsert, composerHydrated, sessionId, composerValue, setComposerValue, focusComposerEnd]);

  const handleRecallQueuedFrom = useCallback(
    (queuedId: string) => {
      if (!sessionId) return;
      const recalledItems = dequeuePromptsFrom(sessionId, queuedId);
      if (recalledItems.length === 0) return;
      const parts = recalledItems
        .map(
          (item) =>
            extractQueuedEditableText(item.content).trim() ||
            extractQueuedPreview(item.content, { image: t('chat.queueImage'), file: t('chat.queueFile') }),
        )
        .filter(Boolean);
      if (composerValue.trim()) {
        parts.push(composerValue);
      }
      const nextValue = parts.join('\n\n');
      setComposerValue(nextValue);
      focusComposerEnd(nextValue.length);
    },
    [sessionId, composerValue, setComposerValue, focusComposerEnd, t],
  );

  const runningSubagentCount = hostActivity?.runningSubagents ?? 0;
  const runningBackgroundTaskCount = Math.max(hostActivity?.runningTasks ?? 0, runningCommandCount);
  const hasRunningBackgroundWork = runningSubagentCount > 0 || runningBackgroundTaskCount > 0;

  // Fetch compaction checkpoints, agent-to-agent messages, and active rule files
  // when history settles or runtime activity changes (no polling loop).
  // Cached per session so returning to a visited session renders header rules
  // and internal event cards synchronously on Frame 0 without layout shift.
  useEffect(() => {
    if (!sessionId || !sessionInspector?.getInternalEvents || isLoadingHistory) return;
    let cancelled = false;
    void sessionInspector
      .getInternalEvents(sessionId, workspaceCwd)
      .then((res) => {
        if (cancelled) return;
        const nextEvents = res.events ?? EMPTY_INTERNAL_EVENTS;
        const nextRules = res.rules ?? EMPTY_ACTIVE_RULES;
        const nextAppend =
          res.systemPromptAppend !== undefined ? res.systemPromptAppend : undefined;
        const sig = JSON.stringify([nextEvents, nextRules, nextAppend ?? null]);
        const cached = getCachedSessionInternalData(sessionId);
        if (cached && cached.sig === sig) {
          setInternalDataState((prev) =>
            prev.sessionId === sessionId
              ? prev
              : {
                  sessionId,
                  events: cached.events,
                  rules: cached.rules,
                  systemPromptAppend: cached.systemPromptAppend,
                },
          );
          return;
        }
        setCachedSessionInternalData(sessionId, {
          events: nextEvents,
          rules: nextRules,
          systemPromptAppend: nextAppend,
          sig,
        });
        setInternalDataState({
          sessionId,
          events: nextEvents,
          rules: nextRules,
          systemPromptAppend: nextAppend,
        });
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    workspaceCwd,
    sessionInspector,
    isLoadingHistory,
    isStreaming,
    runtimeRevision,
    runningSubagentCount,
  ]);

  const handleLoadInternalEventFullContent = useCallback(
    async (stepIndex: number): Promise<string | null> => {
      if (!sessionId || !sessionInspector?.getInternalEventFullContent) return null;
      return sessionInspector.getInternalEventFullContent(sessionId, stepIndex);
    },
    [sessionId, sessionInspector],
  );

  const internalEventsByRound = useMemo(
    () => groupInternalEventsByRound(rounds, internalEvents, loadedFromRound),
    [rounds, internalEvents, loadedFromRound],
  );

  useEffect(() => {
    setConfirmInterruptSteer(false);
    if (confirmInterruptTimerRef.current) {
      clearTimeout(confirmInterruptTimerRef.current);
      confirmInterruptTimerRef.current = null;
    }
  }, [sessionId, pendingSteers.length]);

  useEffect(() => {
    return () => {
      if (confirmInterruptTimerRef.current) {
        clearTimeout(confirmInterruptTimerRef.current);
      }
    };
  }, []);

  const handleInterruptSteers = useCallback(async () => {
    if (!sessionId || interruptingSteer) return;
    if (hasRunningBackgroundWork && !confirmInterruptSteer) {
      setConfirmInterruptSteer(true);
      if (confirmInterruptTimerRef.current) clearTimeout(confirmInterruptTimerRef.current);
      confirmInterruptTimerRef.current = setTimeout(() => {
        setConfirmInterruptSteer(false);
        confirmInterruptTimerRef.current = null;
      }, 4500);
      return;
    }
    if (confirmInterruptTimerRef.current) {
      clearTimeout(confirmInterruptTimerRef.current);
      confirmInterruptTimerRef.current = null;
    }
    setConfirmInterruptSteer(false);
    syncScrollIntentOnSend();
    setInterruptingSteer(true);
    try {
      await interruptSteers();
    } catch (err) {
      console.error('Failed to interrupt and send steer:', err);
    } finally {
      setInterruptingSteer(false);
    }
  }, [
    sessionId,
    interruptingSteer,
    hasRunningBackgroundWork,
    confirmInterruptSteer,
    interruptSteers,
    syncScrollIntentOnSend,
  ]);

  const handlePromptSendError = useCallback(
    (
      capturedSid: SessionId,
      blocks: ContentBlock[],
      prevLastAgent: Message | undefined,
      err: unknown,
    ) => {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: unknown }).code === -32800
      ) {
        return;
      }
      const curMsgs = sessionStore.getState().sessions.get(capturedSid)?.messages ?? [];
      let curLastAgent: Message | undefined;
      for (let i = curMsgs.length - 1; i >= 0; i--) {
        if (curMsgs[i].role === 'agent') {
          curLastAgent = curMsgs[i];
          break;
        }
      }
      const receivedAgentReply = curLastAgent !== prevLastAgent;
      if (receivedAgentReply) {
        showToast({
          kind: 'warning',
          message: isZh
            ? '连接中断，正在等待重连恢复会话'
            : 'Connection lost mid-turn; waiting to reconnect',
        });
        return;
      }
      const editableText = extractQueuedEditableText(blocks);
      let restored = false;
      if (editableText && !getComposerDraft(capturedSid).trim()) {
        seedComposerDraft(capturedSid, editableText);
        if (sessionIdRef.current === capturedSid) {
          setComposerValue(editableText);
        }
        restored = true;
      }
      showToast({
        kind: 'error',
        message: restored
          ? isZh
            ? '消息发送失败（连接中断），已退回输入框，请重发'
            : 'Failed to send message (connection lost); restored to input'
          : isZh
            ? '消息发送失败（连接中断），请重试'
            : 'Failed to send message (connection lost); please retry',
      });
    },
    [isZh, setComposerValue],
  );

  const handleClearQuickChat = useCallback(async () => {
    if (!sessionId || !isQuickChat || sessionId === QUICK_CHAT_DRAFT_ID || isStreaming || quickChatClearing) {
      return;
    }
    await clearQuickChatContextWithFeedback(sessionId, platform?.quickChat, Boolean(isZh));
  }, [sessionId, isQuickChat, isStreaming, quickChatClearing, platform?.quickChat, isZh]);

  const materializeDraftAndSend = useCallback(
    async (draftId: SessionId, blocks: ContentBlock[]): Promise<boolean> => {
      if (isDraftMaterializing(draftId)) return false;
      const state = acpStore.getState();
      const cwd = findWorkspaceBySession(state.workspaces, draftId);
      const meta = cwd ? state.workspaces.get(cwd)?.sessions.get(draftId) : undefined;
      if (!meta || !cwd) return false;
      const client = getClient(meta.agentId);
      if (!client) return false;

      const isQuickChatDraft = draftId === QUICK_CHAT_DRAFT_ID;
      markDraftMaterializing(draftId, true);
      let createdRealId: SessionId | null = null;
      try {
        const overrides = getDraftConfigOverrides(draftId);
        const realId = await createSession(meta.agentId, cwd);
        createdRealId = realId;
        for (const [configId, cfgVal] of overrides) {
          try {
            await setSessionConfigOption(client, realId, configId, cfgVal);
          } catch {
            // Non-fatal: continue sending prompt with default option
          }
        }
        if (isQuickChatDraft) {
          // Persist segment registration before sending so a host write failure
          // never produces an unindexed orphan Quick Chat conversation.
          await quickChatStore.getState().appendSegment(realId, platform?.quickChat);
        }
        syncScrollIntentOnSend();
        setComposerValue('');
        workbenchUiStore.getState().migrateSessionTerminal(draftId, realId);
        workbenchUiStore.getState().migrateSessionFilePanel(draftId, realId);
        fileViewerStore.getState().migrateSession(draftId, realId);
        gitDiffViewerStore.getState().migrateSession(draftId, realId);
        setActiveSession(realId);
        discardDraftSession(draftId);
        void sendPrompt(client, realId, blocks).catch((err) => {
          handlePromptSendError(realId, blocks, undefined, err);
        });
        return true;
      } catch (err) {
        if (isQuickChatDraft && createdRealId) {
          acpStore.getState().removeSession(createdRealId);
          sessionStore.getState().removeSession(createdRealId);
        }
        markDraftMaterializing(draftId, false);
        showToast({
          kind: 'error',
          message:
            err instanceof Error && err.message
              ? err.message
              : isZh ? '创建会话失败，请重试' : 'Failed to create session',
        });
        return false;
      }
    },
    [
      getClient,
      createSession,
      platform?.quickChat,
      syncScrollIntentOnSend,
      setComposerValue,
      setActiveSession,
      handlePromptSendError,
      isZh,
    ],
  );

  const handleComposerSend = useCallback(
    async (blocks: ContentBlock[]) => {
      if (!sessionId) return;
      const singleText =
        blocks.length === 1 && blocks[0].type === 'text'
          ? blocks[0].text.trim()
          : '';
      if (isQuickChat && singleText === '/clear') {
        setComposerValue('');
        if (isStreaming) {
          showToast({
            kind: 'warning',
            message: isZh
              ? '当前正在回复，请等待完成后再清除上下文'
              : 'Wait for current reply to finish before clearing context',
          });
          return;
        }
        if (sessionId === QUICK_CHAT_DRAFT_ID) {
          showToast({
            kind: 'info',
            message: isZh ? '当前已是全新上下文' : 'Already on a fresh context',
          });
          return;
        }
        await handleClearQuickChat();
        return;
      }
      if (!isSubagent && !isQuickChat && supportsFork && !isDraftSessionId(sessionId) && singleText === '/fork') {
        setComposerValue('');
        try {
          const newId = await forkSession(sessionId);
          setActiveSession(newId);
          showToast({ kind: 'success', message: isZh ? '已分叉为新会话' : 'Session forked' });
        } catch (err) {
          console.error('Failed to fork session:', err);
        }
        return;
      }
      if (singleText === '/export') {
        setComposerValue('');
        try {
          const ok = await exportFullSessionToMarkdown(sessionId, {
            title: sessionTitle,
            cwd: workspaceCwd,
            agentId: agent?.id ?? agentIdOverride,
            getClient,
            loadEarlierRounds: loadedFromRound > 0 ? () => loadRoundRange(0) : undefined,
          });
          showToast(
            ok
              ? { kind: 'success', message: isZh ? '已导出 Markdown' : 'Exported Markdown' }
              : { kind: 'warning', message: isZh ? '会话暂无可导出的消息' : 'No messages to export' },
          );
        } catch {
          showToast({
            kind: 'error',
            message: isZh ? '加载会话历史失败，无法导出' : 'Failed to load session history for export',
          });
        }
        return;
      }
      if (!isSubagent && !isQuickChat && singleText === '/new' && agent && workspaceCwd) {
        setComposerValue('');
        const newId = createDraftSession(agent.id, workspaceCwd);
        setActiveSession(newId);
        focusComposerEnd(0);
        showToast({ kind: 'info', message: isZh ? '已在当前工作区新建会话' : 'Started new session in workspace' });
        return;
      }
      if (isDraftSessionId(sessionId)) {
        return materializeDraftAndSend(sessionId, blocks);
      }
      const capturedSid = sessionId;
      const prevMsgs = sessionStore.getState().sessions.get(capturedSid)?.messages ?? [];
      let prevLastAgent: Message | undefined;
      for (let i = prevMsgs.length - 1; i >= 0; i--) {
        if (prevMsgs[i].role === 'agent') {
          prevLastAgent = prevMsgs[i];
          break;
        }
      }
      syncScrollIntentOnSend();
      setComposerValue('');
      void send(blocks).catch((err) => {
        handlePromptSendError(capturedSid, blocks, prevLastAgent, err);
      });
    },
    [
      sessionId,
      isSubagent,
      isQuickChat,
      isStreaming,
      handleClearQuickChat,
      supportsFork,
      forkSession,
      setActiveSession,
      materializeDraftAndSend,
      focusComposerEnd,
      agent,
      agentIdOverride,
      getClient,
      workspaceCwd,
      sessionTitle,
      isZh,
      loadedFromRound,
      loadRoundRange,
      send,
      setComposerValue,
      syncScrollIntentOnSend,
      handlePromptSendError,
    ],
  );

  const handleComposerSteer = useCallback(
    async (blocks: ContentBlock[]): Promise<boolean | void> => {
      if (!sessionId) return;
      if (isDraftSessionId(sessionId)) {
        if (blocks.length === 0) return;
        return materializeDraftAndSend(sessionId, blocks);
      }
      const capturedSid = sessionId;
      const prevMsgs = sessionStore.getState().sessions.get(capturedSid)?.messages ?? [];
      let prevLastAgent: Message | undefined;
      for (let i = prevMsgs.length - 1; i >= 0; i--) {
        if (prevMsgs[i].role === 'agent') {
          prevLastAgent = prevMsgs[i];
          break;
        }
      }
      syncScrollIntentOnSend();
      if (blocks.length > 0 || !composerValue.trim()) {
        setComposerValue('');
      }
      void steer(blocks).catch((err) => {
        handlePromptSendError(capturedSid, blocks, prevLastAgent, err);
      });
    },
    [sessionId, composerValue, setComposerValue, steer, materializeDraftAndSend, syncScrollIntentOnSend, handlePromptSendError],
  );

  const handleSteerQueueBar = useCallback(() => {
    if (!sessionId) return;
    if (composerSteerRef.current) {
      void composerSteerRef.current();
      return;
    }
    const draftText = composerValue.trim();
    const draftBlocks: ContentBlock[] = draftText
      ? [{ type: 'text', text: composerValue, _meta: null, annotations: null }]
      : [];
    void handleComposerSteer(draftBlocks);
  }, [sessionId, composerValue, handleComposerSteer]);

  const handleComposerCancel = useCallback(() => {
    void cancel().catch((error: unknown) => console.error('ACP cancellation failed:', error));
  }, [cancel]);

  const handleScrollerRef = useCallback((el: HTMLElement | Window | null) => {
    const next = el instanceof HTMLElement ? el : null;
    scrollerElRef.current = next;
    setScrollerEl((prev) => (prev === next ? prev : next));
  }, []);

  // Listen for user-initiated scroll events (wheel / touch / scrollbar drag / keys)
  // to detect when the user explicitly scrolls up — only then stop auto-following.
  useEffect(() => {
    const scroller = scrollerEl;
    if (!scroller) return;

    let touchStartY = 0;
    prevScrollTopRef.current = scroller.scrollTop;
    let lastWidth = scroller.clientWidth;
    let lastHeight = scroller.clientHeight;
    let resizeReleaseRafId: number | null = null;

    const handleWheel = (e: WheelEvent) => {
      userInteractedSinceRestoreRef.current = true;
      revealScopeNow(listScopeKeyRef.current);
      if (e.deltaY < 0) {
        userScrolledUpRef.current = true;
        prevScrollTopRef.current = scroller.scrollTop;
      } else if (
        e.deltaY > 0 &&
        getScrollDistanceFromBottom(scroller) <= AT_BOTTOM_THRESHOLD_PX
      ) {
        userScrolledUpRef.current = false;
      }
      if (isPrependingRef.current) {
        userScrolledDuringSettleRef.current = true;
      }
      if (isJumpingRef.current) {
        cancelActiveJump();
      }
      if (isRestoringScrollRef.current) {
        cancelActiveRestore();
      }
      if (isScrollingToBottomRef.current) {
        cancelScrollToBottomSettle();
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? 0;
    };

    const handleTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchStartY;
      const deltaY = touchStartY - y;
      if (Math.abs(deltaY) > 3) {
        userInteractedSinceRestoreRef.current = true;
        revealScopeNow(listScopeKeyRef.current);
      }
      if (deltaY < -5) {
        // finger moved downward → scrolling up in content
        userScrolledUpRef.current = true;
      }
      if (isPrependingRef.current && Math.abs(deltaY) > 3) {
        userScrolledDuringSettleRef.current = true;
      }
      if (isJumpingRef.current && Math.abs(deltaY) > 3) {
        cancelActiveJump();
      }
      if (isRestoringScrollRef.current && Math.abs(deltaY) > 3) {
        cancelActiveRestore();
      }
      if (isScrollingToBottomRef.current && Math.abs(deltaY) > 3) {
        cancelScrollToBottomSettle();
      }
    };

    // Clicking or dragging the native scrollbar directly targets the scroller itself.
    const handlePointerDown = (e: PointerEvent) => {
      if (e.target !== scroller) return;
      userInteractedSinceRestoreRef.current = true;
      revealScopeNow(listScopeKeyRef.current);
      if (isJumpingRef.current) cancelActiveJump();
      if (isRestoringScrollRef.current) cancelActiveRestore();
      if (isScrollingToBottomRef.current) cancelScrollToBottomSettle();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== 'PageUp' &&
        e.key !== 'PageDown' &&
        e.key !== 'ArrowUp' &&
        e.key !== 'ArrowDown' &&
        e.key !== 'Home' &&
        e.key !== 'End' &&
        e.key !== ' '
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      userInteractedSinceRestoreRef.current = true;
    };

    let activeTurnRafId: number | null = null;
    const handleScroll = () => {
      const curTop = scroller.scrollTop;
      if (
        activeScrollStateKeyRef.current !== scrollStateKeyRef.current ||
        isCompensatingResizeRef.current ||
        isRestoringScrollRef.current ||
        isScrollingToBottomRef.current
      ) {
        prevScrollTopRef.current = curTop;
        return;
      }
      const distanceFromBottom = getScrollDistanceFromBottom(scroller);
      const scrolledDown = curTop > prevScrollTopRef.current;
      if (
        !isPrependingRef.current &&
        !isJumpingRef.current &&
        curTop < prevScrollTopRef.current - 4 &&
        distanceFromBottom > AT_BOTTOM_THRESHOLD_PX
      ) {
        // Catches scrollbar drags, PageUp/Home, and keyboard scroll upward too.
        // Ignore browser scrollTop clamping when scrollHeight shrinks while still at bottom.
        userScrolledUpRef.current = true;
      }
      prevScrollTopRef.current = curTop;
      setQuoteSelection((prev) => (prev ? null : prev));
      syncBottomStateFromDom({
        reengageAutoFollow: !isPrependingRef.current && !isJumpingRef.current && scrolledDown,
        updateAnchor: userInteractedSinceRestoreRef.current,
      });

      if (!isJumpingRef.current && activeTurnRafId === null) {
        const updateActiveTurn = () => {
          activeTurnRafId = null;
          if (isJumpingRef.current) return;
          const topRound = findTopVisibleRoundIndex(scroller);
          if (topRound !== null) {
            setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
          }
        };
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          activeTurnRafId = window.requestAnimationFrame(updateActiveTurn);
        } else {
          updateActiveTurn();
        }
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            const nextWidth = scroller.clientWidth;
            const nextHeight = scroller.clientHeight;
            const sizeChanged = nextWidth !== lastWidth || nextHeight !== lastHeight;
            lastWidth = nextWidth;
            lastHeight = nextHeight;

            if (
              !sizeChanged ||
              isPrependingRef.current ||
              isJumpingRef.current ||
              isRestoringScrollRef.current ||
              isScrollingToBottomRef.current
            ) {
              syncBottomStateFromDom();
              return;
            }

            const curState = getSessionScrollState(scrollStateKeyRef.current);
            if (curState?.mode === 'scrolled') {
              isCompensatingResizeRef.current = true;
              alignViewportBottomAnchor(scroller, curState.anchor);
              prevScrollTopRef.current = scroller.scrollTop;
              const release = () => {
                resizeReleaseRafId = null;
                isCompensatingResizeRef.current = false;
                if (scrollerElRef.current !== scroller) return;
                const dist = getScrollDistanceFromBottom(scroller);
                const fitsEntirely =
                  scroller.scrollHeight <= scroller.clientHeight + AT_BOTTOM_THRESHOLD_PX;
                if (dist <= AT_BOTTOM_THRESHOLD_PX && fitsEntirely) {
                  userScrolledUpRef.current = false;
                  setIsAtBottom(true);
                  setSessionScrollState(scrollStateKeyRef.current, { mode: 'bottom' });
                } else {
                  setIsAtBottom(dist <= AT_BOTTOM_THRESHOLD_PX);
                  // Keep the original semantic anchor intact while refreshing the
                  // Virtuoso snapshot for the new viewport width.
                  const latest = getSessionScrollState(scrollStateKeyRef.current);
                  if (latest?.mode === 'scrolled') {
                    setSessionScrollState(scrollStateKeyRef.current, {
                      mode: 'scrolled',
                      anchor: latest.anchor,
                      virtuosoSnapshot: captureVirtuosoSnapshot(),
                    });
                  }
                }
              };
              if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
                if (resizeReleaseRafId !== null) window.cancelAnimationFrame(resizeReleaseRafId);
                resizeReleaseRafId = window.requestAnimationFrame(release);
              } else {
                release();
              }
            } else {
              if (!userScrolledUpRef.current) {
                scroller.scrollTop = scroller.scrollHeight;
                prevScrollTopRef.current = scroller.scrollTop;
              }
              syncBottomStateFromDom();
            }
          })
        : null;
    resizeObserver?.observe(scroller);

    scroller.addEventListener('wheel', handleWheel, { passive: true });
    scroller.addEventListener('touchstart', handleTouchStart, { passive: true });
    scroller.addEventListener('touchmove', handleTouchMove, { passive: true });
    scroller.addEventListener('pointerdown', handlePointerDown, { passive: true });
    scroller.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('keydown', handleKeyDown, { passive: true });
    return () => {
      if (activeTurnRafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(activeTurnRafId);
      }
      if (resizeReleaseRafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(resizeReleaseRafId);
      }
      isCompensatingResizeRef.current = false;
      resizeObserver?.disconnect();
      scroller.removeEventListener('wheel', handleWheel);
      scroller.removeEventListener('touchstart', handleTouchStart);
      scroller.removeEventListener('touchmove', handleTouchMove);
      scroller.removeEventListener('pointerdown', handlePointerDown);
      scroller.removeEventListener('scroll', handleScroll);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    scrollerEl,
    cancelActiveJump,
    cancelActiveRestore,
    cancelScrollToBottomSettle,
    captureVirtuosoSnapshot,
    revealScopeNow,
    syncBottomStateFromDom,
  ]);

  // Restore saved per-pane/session scroll state ('bottom' vs 'scrolled' anchor)
  // when switching conversations or drilling into / returning from subagents.
  // Runs in `useLayoutEffect` (with `activeScrollStateKeyRef` gating child
  // Virtuoso mount callbacks) so child mount effects from the newly mounted
  // Virtuoso never clobber the incoming session's saved state using stale refs
  // from the previous session.
  useLayoutEffect(() => {
    cancelActiveJump();
    cancelActiveRestore();
    cancelScrollToBottomSettle();
    if (showBtnTimerRef.current) {
      clearTimeout(showBtnTimerRef.current);
      showBtnTimerRef.current = null;
    }
    activeScrollStateKeyRef.current = scrollStateKey;
    const saved = getSessionScrollState(scrollStateKey);
    if (saved?.mode === 'scrolled' && scrollStateKey) {
      userScrolledUpRef.current = true;
      userInteractedSinceRestoreRef.current = false;
      setIsAtBottom(false);
      const token = ++restoreTokenRef.current;
      isRestoringScrollRef.current = true;
      pendingRestoreAnchorRef.current = {
        token,
        key: scrollStateKey,
        anchor: saved.anchor,
      };
      setRestoreRequestSeq((n) => n + 1);
    } else {
      userScrolledUpRef.current = false;
      userInteractedSinceRestoreRef.current = true;
      setIsAtBottom(true);
    }
    return () => {
      cancelActiveJump();
      cancelActiveRestore();
      cancelScrollToBottomSettle();
    };
  }, [scrollStateKey, cancelActiveJump, cancelActiveRestore, cancelScrollToBottomSettle]);

  // Settle a restored scroll position once history and target round mount.
  // Uses Virtuoso's exact `restoreStateFrom` snapshot when viewport width and
  // list prefix match (waiting past Virtuoso's 4-frame `je(4)` cycle without
  // fighting it), and falls back to semantic bottom-edge anchor alignment after
  // resizes or prefix changes. Never overwrites the user's saved anchor.
  useEffect(() => {
    const pending = pendingRestoreAnchorRef.current;
    if (!pending || pending.key !== scrollStateKey || isLoadingHistory || !scrollerEl) return;

    const targetScope = listScopeKeyRef.current;
    const { token, anchor } = pending;
    if (anchor.roundIndex >= 0 && anchor.roundIndex < loadedFromRound) {
      void loadRoundRange(anchor.roundIndex, { preserveAnchor: false, warmNext: false })
        .then(() => {
          if (restoreTokenRef.current === token && pendingRestoreAnchorRef.current?.token === token) {
            setRestoreRequestSeq((n) => n + 1);
          }
        })
        .catch(() => {
          if (restoreTokenRef.current === token) {
            cancelActiveRestore();
            syncBottomStateFromDom();
            revealScopeNow(targetScope);
          }
        });
      return;
    }

    if (
      anchor.roundIndex >= 0 &&
      hiddenRoundCount > 0 &&
      rounds[hiddenRoundCount - 1] !== undefined &&
      rounds[hiddenRoundCount - 1].serverIndex >= anchor.roundIndex
    ) {
      const targetLocalIdx = rounds.findIndex((r) => r.serverIndex >= anchor.roundIndex);
      if (targetLocalIdx >= 0 && targetLocalIdx < hiddenRoundCount) {
        setWindowAnchor((prev) => ({ ...prev, hiddenCount: Math.max(0, targetLocalIdx - 3) }));
        return;
      }
    }

    const localIdx =
      anchor.roundIndex === -1
        ? -1
        : chatListItems.findIndex(
            (it) =>
              it.kind === 'round' &&
              (anchor.roundIndex < 0
                ? it.anchorIndex === anchor.roundIndex
                : it.anchorIndex >= anchor.roundIndex),
          );
    if (anchor.roundIndex !== -1 && (localIdx < 0 || localIdx >= chatListItems.length)) {
      // Wait for Quick Chat historical segment hydration to mount the anchored round.
      if (
        isQuickChat &&
        anchor.roundIndex < 0 &&
        anchor.quickChatSegmentId &&
        precedingQuickChatSegments.some((s) => s.sessionId === anchor.quickChatSegmentId)
      ) {
        return;
      }
      pendingRestoreAnchorRef.current = null;
      if (restoreTokenRef.current === token) {
        cancelActiveRestore();
        syncBottomStateFromDom();
        revealScopeNow(targetScope);
      }
      return;
    }
    pendingRestoreAnchorRef.current = null;

    const scrollerRect = scrollerEl.getBoundingClientRect();
    const zeroRectEnv = scrollerRect.height <= 0 && scrollerRect.width <= 0;
    const usingVirtuosoSnapshot =
      virtuosoMountConfigRef.current.scopeKey === targetScope &&
      virtuosoMountConfigRef.current.usesVirtuosoSnapshot;

    if (
      zeroRectEnv ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      if (!usingVirtuosoSnapshot) {
        alignViewportBottomAnchor(scrollerEl, anchor);
      }
      prevScrollTopRef.current = scrollerEl.scrollTop;
      if (restoreTokenRef.current === token) {
        isRestoringScrollRef.current = false;
        if (scrollerEl.scrollHeight > scrollerEl.clientHeight + 2) {
          syncBottomStateFromDom();
        }
        revealScopeNow(targetScope);
      }
      return;
    }

    if (usingVirtuosoSnapshot) {
      // Wait cleanly past react-virtuoso's 4-frame `je(4)` initial positioning
      // while masked at opacity:0, then verify the target round is mounted and
      // scrollTop has stabilized before revealing in a single clean frame.
      let frame = 0;
      let stableFrames = 0;
      let lastScrollTop = -1;
      const MIN_VIRTUOSO_INIT_FRAMES = 5;
      const MAX_SNAPSHOT_SETTLE_FRAMES = 14;

      const stepSnapshot = () => {
        restoreRafIdRef.current = null;
        if (restoreTokenRef.current !== token || scrollStateKeyRef.current !== scrollStateKey) {
          return;
        }
        frame += 1;
        const scroller = scrollerElRef.current;
        if (!scroller) {
          isRestoringScrollRef.current = false;
          revealScopeNow(targetScope);
          return;
        }
        if (frame >= MIN_VIRTUOSO_INIT_FRAMES) {
          const targetMounted =
            anchor.roundIndex === -1 ||
            Boolean(scroller.querySelector(`[data-acp-round-index="${anchor.roundIndex}"]`));
          const curTop = scroller.scrollTop;
          if (targetMounted && lastScrollTop >= 0 && Math.abs(curTop - lastScrollTop) <= 1) {
            stableFrames += 1;
          } else {
            stableFrames = 0;
          }
          lastScrollTop = curTop;
          prevScrollTopRef.current = curTop;
        }

        if (stableFrames >= 2 || frame >= MAX_SNAPSHOT_SETTLE_FRAMES) {
          if (restoreTokenRef.current === token) {
            isRestoringScrollRef.current = false;
            prevScrollTopRef.current = scroller.scrollTop;
            const topRound = findTopVisibleRoundIndex(scroller);
            if (topRound !== null) {
              setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
            }
            syncBottomStateFromDom();
            revealScopeNow(targetScope);
          }
          return;
        }
        restoreRafIdRef.current = window.requestAnimationFrame(stepSnapshot);
      };

      restoreRafIdRef.current = window.requestAnimationFrame(stepSnapshot);
      return;
    }

    // Semantic anchor alignment path (after viewport resize or list prefix shift):
    // Virtuoso mounted without initialTopMostItemIndex so je(4)/Uo(150) cannot
    // fight our positioning. Steer scrollTop to bring the target round into the
    // DOM, align its bottom-edge anchor, then refresh the Virtuoso snapshot for
    // the new width while keeping the semantic anchor unchanged.
    const MAX_SETTLE_FRAMES = 16;
    let frame = 0;
    let consecutiveAligned = 0;
    let triedFallbackScrollTop = false;

    const steerTowardAnchorRound = (scroller: HTMLElement) => {
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (!triedFallbackScrollTop && anchor.fallbackScrollTop !== undefined && maxTop > 0) {
        triedFallbackScrollTop = true;
        scroller.scrollTop = Math.max(0, Math.min(maxTop, anchor.fallbackScrollTop));
        prevScrollTopRef.current = scroller.scrollTop;
        return;
      }
      const mounted = scroller.querySelectorAll<HTMLElement>('[data-acp-round-index]');
      if (mounted.length > 0 && anchor.roundIndex !== -1 && frame < 6) {
        const firstIdx = Number(mounted[0].getAttribute('data-acp-round-index'));
        const lastIdx = Number(mounted[mounted.length - 1].getAttribute('data-acp-round-index'));
        if (Number.isInteger(firstIdx) && Number.isInteger(lastIdx)) {
          const stepPx = Math.max(scroller.clientHeight * 0.85, 240);
          if (anchor.roundIndex > lastIdx) {
            scroller.scrollTop = Math.min(maxTop, scroller.scrollTop + stepPx);
            prevScrollTopRef.current = scroller.scrollTop;
            return;
          }
          if (anchor.roundIndex < firstIdx) {
            scroller.scrollTop = Math.max(0, scroller.scrollTop - stepPx);
            prevScrollTopRef.current = scroller.scrollTop;
            return;
          }
        }
      }
      const curIdx = chatListItemsRef.current.findIndex(
        (it) =>
          it.kind === 'round' &&
          (anchor.roundIndex < 0
            ? it.anchorIndex === anchor.roundIndex
            : it.anchorIndex >= anchor.roundIndex),
      );
      if (curIdx >= 0) {
        const approx = Math.round(
          ((curIdx + 1) / Math.max(1, chatListItemsRef.current.length)) * scroller.scrollHeight -
            scroller.clientHeight,
        );
        scroller.scrollTop = Math.max(0, Math.min(maxTop, approx));
        prevScrollTopRef.current = scroller.scrollTop;
      }
    };

    const stepAnchor = () => {
      restoreRafIdRef.current = null;
      if (restoreTokenRef.current !== token || scrollStateKeyRef.current !== scrollStateKey) {
        return;
      }
      frame += 1;
      const scroller = scrollerElRef.current;
      if (!scroller) {
        isRestoringScrollRef.current = false;
        revealScopeNow(targetScope);
        return;
      }
      const status = alignViewportBottomAnchor(scroller, anchor);
      if (status === 'not_mounted') {
        consecutiveAligned = 0;
        steerTowardAnchorRound(scroller);
      } else {
        prevScrollTopRef.current = scroller.scrollTop;
        const hasOverflow = scroller.scrollHeight > scroller.clientHeight + 2;
        consecutiveAligned = status === 'aligned' && hasOverflow ? consecutiveAligned + 1 : 0;
      }

      if (consecutiveAligned >= 2 || frame >= MAX_SETTLE_FRAMES) {
        if (restoreTokenRef.current === token) {
          isRestoringScrollRef.current = false;
          prevScrollTopRef.current = scroller.scrollTop;
          const topRound = findTopVisibleRoundIndex(scroller);
          if (topRound !== null) {
            setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
          }
          // Preserve the original semantic anchor while updating the Virtuoso
          // snapshot for this viewport width / prefix so subsequent switches
          // restore pixel-exact via restoreStateFrom.
          const latest = getSessionScrollState(scrollStateKeyRef.current);
          if (latest?.mode === 'scrolled') {
            setSessionScrollState(scrollStateKeyRef.current, {
              mode: 'scrolled',
              anchor: latest.anchor,
              virtuosoSnapshot: captureVirtuosoSnapshot(),
            });
          }
          syncBottomStateFromDom();
          revealScopeNow(targetScope);
        }
        return;
      }
      restoreRafIdRef.current = window.requestAnimationFrame(stepAnchor);
    };

    restoreRafIdRef.current = window.requestAnimationFrame(stepAnchor);
  }, [
    restoreRequestSeq,
    scrollStateKey,
    isLoadingHistory,
    scrollerEl,
    loadedFromRound,
    hiddenRoundCount,
    rounds,
    chatListItems,
    isQuickChat,
    precedingQuickChatSegments,
    loadRoundRange,
    cancelActiveRestore,
    captureVirtuosoSnapshot,
    revealScopeNow,
    syncBottomStateFromDom,
  ]);

  // Reconcile bottom state once history finishes loading and the scroller mounts,
  // waiting cleanly past Virtuoso's initial je(4) cycle while masked at opacity:0
  // so switching to a bottom-pinned session renders once with zero blank flash.
  useEffect(() => {
    if (isLoadingHistory || !scrollerEl) return;
    if (isRestoringScrollRef.current || pendingRestoreAnchorRef.current) return;
    const saved = getSessionScrollState(scrollStateKey);
    if (saved?.mode === 'scrolled') return;

    const targetScope = listScopeKeyRef.current;
    if (chatListItemsRef.current.length === 0) {
      revealScopeNow(targetScope);
      return;
    }

    const scrollerRect = scrollerEl.getBoundingClientRect();
    const zeroRectEnv = scrollerRect.height <= 0 && scrollerRect.width <= 0;
    if (
      zeroRectEnv ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      scrollConversationToBottom();
      syncBottomStateFromDom();
      revealScopeNow(targetScope);
      return;
    }

    cancelScrollToBottomSettle();
    isScrollingToBottomRef.current = true;
    const targetKey = scrollStateKeyRef.current;
    const minInitFrames = chatListItemsRef.current.length > 1 ? 5 : 1;
    const MAX_MOUNT_BOTTOM_FRAMES = 14;
    let frame = 0;
    let settledFrames = 0;

    const stepMountBottom = () => {
      scrollToBottomRafIdRef.current = null;
      if (
        !isScrollingToBottomRef.current ||
        userScrolledUpRef.current ||
        scrollStateKeyRef.current !== targetKey
      ) {
        isScrollingToBottomRef.current = false;
        revealScopeNow(targetScope);
        return;
      }
      frame += 1;
      const scroller = scrollerElRef.current;
      if (!scroller) {
        isScrollingToBottomRef.current = false;
        revealScopeNow(targetScope);
        return;
      }

      if (frame >= minInitFrames) {
        const lastRoundIdx = lastRoundServerIdxRef.current;
        const lastRoundMounted =
          lastRoundIdx < 0 ||
          Boolean(scroller.querySelector(`[data-acp-round-index="${lastRoundIdx}"]`));
        const dist = getScrollDistanceFromBottom(scroller);
        if (!lastRoundMounted || dist > 2) {
          settledFrames = 0;
          if (!lastRoundMounted) {
            virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
          }
          scroller.scrollTop = scroller.scrollHeight;
          prevScrollTopRef.current = scroller.scrollTop;
        } else {
          settledFrames += 1;
        }
      }

      if (settledFrames >= 2 || frame >= MAX_MOUNT_BOTTOM_FRAMES) {
        isScrollingToBottomRef.current = false;
        prevScrollTopRef.current = scroller.scrollTop;
        const topRound = findTopVisibleRoundIndex(scroller);
        if (topRound !== null) {
          setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
        }
        syncBottomStateFromDom();
        revealScopeNow(targetScope);
        return;
      }
      scrollToBottomRafIdRef.current = window.requestAnimationFrame(stepMountBottom);
    };

    scrollToBottomRafIdRef.current = window.requestAnimationFrame(stepMountBottom);
    return () => {
      cancelScrollToBottomSettle();
    };
  }, [
    isLoadingHistory,
    scrollerEl,
    scrollStateKey,
    cancelScrollToBottomSettle,
    revealScopeNow,
    scrollConversationToBottom,
    syncBottomStateFromDom,
  ]);

  // Clean up the debounce timer on unmount.
  useEffect(() => {
    return () => {
      if (showBtnTimerRef.current) {
        clearTimeout(showBtnTimerRef.current);
        showBtnTimerRef.current = null;
      }
    };
  }, []);

  const handleAtBottomStateChange = useCallback(
    (atBottom: boolean) => {
      if (isPrependingRef.current) {
        // Never force-scroll to bottom while prepending historical rounds above.
        return;
      }

      if (!atBottom && !userScrolledUpRef.current && isStreamingRef.current) {
        // Content grew mid-stream and we fell off the bottom before followOutput
        // caught up — scroll the native scroller element directly. Unlike
        // Virtuoso's scrollToIndex (which computes its target from the item-size
        // tree that lags behind the real DOM mid-stream), scrollHeight stays
        // accurate while the last message is still growing.
        const el = scrollerElRef.current;
        if (el) {
          el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
        }
      }

      syncBottomStateFromDom();
    },
    [syncBottomStateFromDom],
  );

  const handleTotalListHeightChanged = useCallback(() => {
    syncBottomStateFromDom();
  }, [syncBottomStateFromDom]);

  const handleScrollToBottom = useCallback(() => {
    cancelActiveJump();
    cancelActiveRestore();
    cancelScrollToBottomSettle();
    userScrolledUpRef.current = false;
    userInteractedSinceRestoreRef.current = true;
    revealScopeNow(listScopeKeyRef.current);
    if (showBtnTimerRef.current) {
      clearTimeout(showBtnTimerRef.current);
      showBtnTimerRef.current = null;
    }
    setIsAtBottom(true);
    const targetKey = scrollStateKeyRef.current;
    setSessionScrollState(targetKey, { mode: 'bottom' });

    const el = scrollerElRef.current;
    if (
      !el ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
      if (el) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
        prevScrollTopRef.current = el.scrollTop;
        const topRound = findTopVisibleRoundIndex(el);
        if (topRound !== null) {
          setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
        }
      }
      syncBottomStateFromDom();
      return;
    }

    // Settle across a few frames so Virtuoso mounting/measuring tall bottom items
    // never leaves the viewport short of the real DOM bottom or triggers the
    // off-bottom timer to overwrite 'bottom' back to 'scrolled'.
    isScrollingToBottomRef.current = true;
    virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    prevScrollTopRef.current = el.scrollTop;

    let frame = 0;
    let settledFrames = 0;
    const MAX_BOTTOM_SETTLE_FRAMES = 12;

    const step = () => {
      scrollToBottomRafIdRef.current = null;
      if (
        !isScrollingToBottomRef.current ||
        userScrolledUpRef.current ||
        scrollStateKeyRef.current !== targetKey
      ) {
        isScrollingToBottomRef.current = false;
        return;
      }
      frame += 1;
      const scroller = scrollerElRef.current;
      if (!scroller) {
        isScrollingToBottomRef.current = false;
        return;
      }
      const lastRoundIdx = lastRoundServerIdxRef.current;
      const lastRoundMounted =
        lastRoundIdx < 0 ||
        Boolean(scroller.querySelector(`[data-acp-round-index="${lastRoundIdx}"]`));
      const dist = getScrollDistanceFromBottom(scroller);
      if (!lastRoundMounted || dist > 2) {
        settledFrames = 0;
        virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
        scroller.scrollTop = scroller.scrollHeight;
        prevScrollTopRef.current = scroller.scrollTop;
      } else {
        settledFrames += 1;
      }

      if (settledFrames >= 2 || frame >= MAX_BOTTOM_SETTLE_FRAMES) {
        isScrollingToBottomRef.current = false;
        prevScrollTopRef.current = scroller.scrollTop;
        const topRound = findTopVisibleRoundIndex(scroller);
        if (topRound !== null) {
          setActiveTurnIdx((prev) => (prev === topRound ? prev : topRound));
        }
        setSessionScrollState(targetKey, { mode: 'bottom' });
        syncBottomStateFromDom();
        return;
      }
      scrollToBottomRafIdRef.current = window.requestAnimationFrame(step);
    };

    scrollToBottomRafIdRef.current = window.requestAnimationFrame(step);
  }, [
    cancelActiveJump,
    cancelActiveRestore,
    cancelScrollToBottomSettle,
    revealScopeNow,
    syncBottomStateFromDom,
  ]);


  // Pixel-exact scroll anchoring across historical prepends: synchronously
  // restore the topmost visible round's viewport offset before browser paint,
  // plus a single rAF settle check to absorb Virtuoso's ResizeObserver pass.
  useLayoutEffect(() => {
    const pending = pendingPrependAnchorRef.current;
    if (!pending || pending.scopeKey !== listScopeKey) return;
    if (
      chatListItems.length <= pending.prevItemCount &&
      totalEarlierCount >= pending.prevEarlierCount
    ) {
      return;
    }

    pendingPrependAnchorRef.current = null;
    const scroller = scrollerElRef.current;
    if (!scroller) return;

    isPrependingRef.current = true;
    userScrolledDuringSettleRef.current = false;

    if (!userScrolledUpRef.current) {
      // User was reading at the bottom during initial background prefetch:
      // keep them cleanly pinned to the bottom without flicker.
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      restoreScrollAnchor(scroller, pending.anchor);
    }
    prevScrollTopRef.current = scroller.scrollTop;

    let rafId: number | null = null;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (!userScrolledDuringSettleRef.current && scrollerElRef.current === scroller) {
          if (!userScrolledUpRef.current) {
            scroller.scrollTop = scroller.scrollHeight;
          } else {
            restoreScrollAnchor(scroller, pending.anchor);
          }
          prevScrollTopRef.current = scroller.scrollTop;
        }
        isPrependingRef.current = false;
        syncBottomStateFromDom({
          updateAnchor: userScrolledUpRef.current && userInteractedSinceRestoreRef.current,
        });
        // If the user kept scrolling up to the very top while this prepend was
        // settling, trigger the next batch cleanly so scrolling never stalls.
        if (
          userScrolledUpRef.current &&
          !isJumpingRef.current &&
          hasEarlierHistoryRef.current &&
          scrollerElRef.current === scroller &&
          scroller.scrollTop <= 16 &&
          scroller.scrollHeight > scroller.clientHeight + 40
        ) {
          handleLoadEarlierRef.current();
        }
      });
    } else {
      isPrependingRef.current = false;
      syncBottomStateFromDom({
        updateAnchor: userScrolledUpRef.current && userInteractedSinceRestoreRef.current,
      });
    }

    return () => {
      if (rafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
      isPrependingRef.current = false;
    };
  }, [listScopeKey, totalEarlierCount, chatListItems.length, syncBottomStateFromDom]);

  // Keep scroll anchored to the bottom before browser paint when the pending-steer
  // bar unmounts into the transcript, when an atomic incremental sync completes,
  // or when the user sends a message while the last character is visible.
  const prevPendingSteersLenRef = useRef(pendingSteers.length);
  const prevIsSyncingRef = useRef(isSyncing);
  useLayoutEffect(() => {
    const prevLen = prevPendingSteersLenRef.current;
    prevPendingSteersLenRef.current = pendingSteers.length;
    const steersCollapsed = prevLen > pendingSteers.length;
    const wasSyncing = prevIsSyncingRef.current;
    prevIsSyncingRef.current = isSyncing;
    const syncJustFinished = wasSyncing && !isSyncing;
    const focusAfterSend = pendingScrollToBottomRef.current;
    if (focusAfterSend) {
      pendingScrollToBottomRef.current = false;
    }
    if ((steersCollapsed || syncJustFinished || focusAfterSend) && !userScrolledUpRef.current) {
      scrollConversationToBottom();
    }
  }, [pendingSteers.length, queuedMessages.length, isSyncing, rounds.length, messages.length, chatListItems.length, scrollConversationToBottom]);

  const followOutput = useCallback(
    (_isAtBottom: boolean) => {
      if (userScrolledUpRef.current) return false;
      return 'auto';
    },
    [],
  );

  const computeItemKey = useCallback(
    (_index: number, item: ChatListItem) => item.key,
    [],
  );

  const [shareSelectedIds, setShareSelectedIds] = useState<Set<string>>(() => new Set());
  const [shareBlockSplits, setShareBlockSplits] = useState<Record<string, number[]>>({});
  const shareBlockSplitsRef = useRef(shareBlockSplits);
  shareBlockSplitsRef.current = shareBlockSplits;
  const [shareTitle, setShareTitle] = useState('');
  const [shareShowTitle, setShareShowTitle] = useState(true);
  const [creatingShare, setCreatingShare] = useState(false);
  const [createdShare, setCreatedShare] = useState<HostSessionShareSummary | null>(null);
  const [lastShareAction, setLastShareAction] = useState<'created' | 'updated'>('created');
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null);
  const [existingShares, setExistingShares] = useState<HostSessionShareSummary[]>([]);
  const [loadingExistingShares, setLoadingExistingShares] = useState(false);
  const [existingSharesOpen, setExistingSharesOpen] = useState(false);
  const [deletingShareId, setDeletingShareId] = useState<string | null>(null);
  const [internalEditingShareId, setInternalEditingShareId] = useState<string | null>(null);
  const [loadingEditingShare, setLoadingEditingShare] = useState(false);
  const [shareRestoreFailed, setShareRestoreFailed] = useState(false);
  const lastShareClickedIdRef = useRef<string | null>(null);
  const [pendingShareBulkSelect, setPendingShareBulkSelect] = useState<'all' | 'outputs' | null>(null);
  const pendingRestoreShareIdsRef = useRef<Set<string> | null>(null);
  const sharePopoverRef = useRef<HTMLDivElement>(null);

  const activeEditingShareId =
    editingShareId !== undefined ? editingShareId : internalEditingShareId;
  const setActiveEditingShareId = useCallback(
    (nextId: string | null) => {
      if (onChangeEditingShareId) onChangeEditingShareId(nextId);
      else setInternalEditingShareId(nextId);
    },
    [onChangeEditingShareId],
  );
  const onSessionSharesChangeRef = useRef(onSessionSharesChange);
  onSessionSharesChangeRef.current = onSessionSharesChange;

  const baseShareBlocks = useMemo(() => {
    if (!shareMode) return [];
    const chunks: ShareConversationChunk[] = [];
    for (let i = 0; i < rounds.length; i++) {
      const round = rounds[i];
      if (round.userMessage) {
        chunks.push({ type: 'user', message: round.userMessage });
      }
      const roundEvents = internalEventsByRound.get(round.serverIndex) ?? [];
      const segs = interleaveRoundItems(round.agentMessages, roundEvents);
      for (const seg of segs) {
        if (seg.type === 'messages' && seg.messages.length > 0) {
          chunks.push({ type: 'agent_chunk', messages: seg.messages });
        }
      }
    }
    return extractShareableBlocks(chunks);
  }, [shareMode, rounds, internalEventsByRound]);

  const baseShareBlocksRef = useRef(baseShareBlocks);
  baseShareBlocksRef.current = baseShareBlocks;

  const shareBlocks = useMemo(
    () => applyShareBlockSplits(baseShareBlocks, shareBlockSplits),
    [baseShareBlocks, shareBlockSplits],
  );

  const shareSelectableIds = useMemo(
    () => new Set(shareBlocks.map((b) => b.id)),
    [shareBlocks],
  );
  const shareBlockOrder = useMemo(() => shareBlocks.map((b) => b.id), [shareBlocks]);
  const defaultShareBlockIds = useMemo(
    () => collectDefaultSelectedBlockIds(shareBlocks),
    [shareBlocks],
  );
  const selectedShareCount = useMemo(() => {
    if (!shareMode) return 0;
    let count = 0;
    for (const block of shareBlocks) {
      if (shareSelectedIds.has(block.id)) count++;
    }
    return count;
  }, [shareMode, shareBlocks, shareSelectedIds]);

  const allDefaultShareSelected = useMemo(() => {
    if (!shareMode || loadedFromRound > 0 || defaultShareBlockIds.size === 0) return false;
    for (const id of defaultShareBlockIds) {
      if (!shareSelectedIds.has(id)) return false;
    }
    return true;
  }, [shareMode, loadedFromRound, defaultShareBlockIds, shareSelectedIds]);

  const selectedSharePayload = useMemo(
    () => (shareMode ? buildSharedMessagesFromBlocks(shareBlocks, shareSelectedIds) : []),
    [shareMode, shareBlocks, shareSelectedIds],
  );
  const orderedSelectedShareBlockIds = useMemo(
    () => (shareMode ? shareBlocks.filter((b) => shareSelectedIds.has(b.id)).map((b) => b.id) : []),
    [shareMode, shareBlocks, shareSelectedIds],
  );

  const sessionTitleRef = useRef(sessionTitle);
  sessionTitleRef.current = sessionTitle;
  const loadedFromRoundForShareRef = useRef(loadedFromRound);
  loadedFromRoundForShareRef.current = loadedFromRound;
  const loadRoundRangeRef = useRef(loadRoundRange);
  loadRoundRangeRef.current = loadRoundRange;

  // Load existing 1-to-many shares when entering share mode (works for main sessions and subagents).
  useEffect(() => {
    if (!shareMode || !sessionId) {
      setPendingShareBulkSelect(null);
      pendingRestoreShareIdsRef.current = null;
      setExistingSharesOpen(false);
      setLoadingEditingShare(false);
      setShareBlockSplits({});
      if (editingShareId === undefined) {
        setInternalEditingShareId(null);
      }
      return;
    }
    let cancelled = false;
    setCreatedShare(null);
    setCopiedShareId(null);
    setExistingSharesOpen(false);
    setQuoteSelection(null);
    lastShareClickedIdRef.current = null;

    if (platform?.shares) {
      setLoadingExistingShares(true);
      void platform.shares
        .list(sessionId)
        .then((list) => {
          if (cancelled) return;
          setExistingShares(list);
          onSessionSharesChangeRef.current?.(sessionId, list);
        })
        .catch(() => {
          if (!cancelled) setExistingShares([]);
        })
        .finally(() => {
          if (!cancelled) setLoadingExistingShares(false);
        });
    } else {
      setExistingShares([]);
    }

    return () => {
      cancelled = true;
    };
  }, [shareMode, sessionId, editingShareId, platform]);

  // Initialize selection either for a new share (default Select All) or for updating an existing share in place.
  useEffect(() => {
    if (!shareMode || !sessionId) return;
    let cancelled = false;
    setCreatedShare(null);
    lastShareClickedIdRef.current = null;
    setPendingShareBulkSelect(null);
    setShareRestoreFailed(false);
    pendingRestoreShareIdsRef.current = null;

    if (!activeEditingShareId) {
      setLoadingEditingShare(false);
      setShareBlockSplits({});
      setShareSelectedIds(collectDefaultSelectedBlockIds(baseShareBlocksRef.current));
      setShareTitle(
        (sessionTitleRef.current || '').trim() || (isZh ? '共享会话' : 'Shared Conversation'),
      );
      setShareShowTitle(true);
      return;
    }

    if (!platform?.shares?.get) {
      setLoadingEditingShare(false);
      return;
    }

    setLoadingEditingShare(true);
    void (async () => {
      try {
        const detail = await platform.shares!.get!(activeEditingShareId);
        if (cancelled) return;
        if (!detail) {
          showToast({
            kind: 'warning',
            message: isZh ? '未找到要更新的分享链接' : 'Share link not found',
          });
          setActiveEditingShareId(null);
          return;
        }
        setShareTitle(detail.title);
        setShareShowTitle(detail.showTitle !== false);
        const restoredList =
          detail.selectedBlockIds && detail.selectedBlockIds.length > 0
            ? detail.selectedBlockIds
            : detail.messages.map((m) => m.id);
        const restoredSet = new Set(restoredList);
        const currentBaseIds = new Set(baseShareBlocksRef.current.map((b) => b.id));
        const hasUnloadedSelection = restoredList.some((id) => {
          const parsed = parseSplitBlockId(id);
          return !currentBaseIds.has(parsed ? parsed.baseId : id);
        });
        if (hasUnloadedSelection && loadedFromRoundForShareRef.current > 0) {
          pendingRestoreShareIdsRef.current = restoredSet;
          const ok = await loadRoundRangeRef.current(0);
          if (cancelled) return;
          if (!ok) {
            pendingRestoreShareIdsRef.current = null;
            setShareRestoreFailed(true);
            showToast({
              kind: 'error',
              message: isZh
                ? '加载原分享关联的历史轮次失败，已阻止覆盖提交'
                : 'Failed to load earlier rounds for existing share',
            });
            return;
          }
        }
        setShareBlockSplits(extractSplitsFromSelectedIds(restoredList, baseShareBlocksRef.current));
        setShareSelectedIds(restoredSet);
      } catch (err) {
        if (cancelled) return;
        setShareRestoreFailed(true);
        showToast({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : isZh
                ? '读取原分享内容失败'
                : 'Failed to load existing share',
        });
      } finally {
        if (!cancelled) setLoadingEditingShare(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [shareMode, sessionId, activeEditingShareId, isZh, platform, setActiveEditingShareId]);

  // Complete Select All / Outputs Only or restored update selection once earlier rounds finish loading.
  useEffect(() => {
    if (!shareMode) return;
    if (loadedFromRound === 0 && !loadingEarlierRounds) {
      if (pendingShareBulkSelect) {
        const mode = pendingShareBulkSelect;
        setPendingShareBulkSelect(null);
        setShareSelectedIds(
          collectDefaultSelectedBlockIds(
            shareBlocks,
            mode === 'outputs' ? { assistantOnly: true } : undefined,
          ),
        );
      } else if (pendingRestoreShareIdsRef.current) {
        const restored = pendingRestoreShareIdsRef.current;
        pendingRestoreShareIdsRef.current = null;
        setShareBlockSplits(
          extractSplitsFromSelectedIds(Array.from(restored), baseShareBlocks),
        );
        setShareSelectedIds(new Set(restored));
      }
    }
  }, [shareMode, loadedFromRound, loadingEarlierRounds, pendingShareBulkSelect, shareBlocks, baseShareBlocks]);

  // Close popover or exit share mode on Escape (only in the active pane and
  // when not already consumed by a nested popover or search input).
  useEffect(() => {
    if (!shareMode || !isActivePane) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const otherChatPane = activeEl?.closest(`.${styles.acpChatView}`);
      if (otherChatPane && chatViewRef.current && otherChatPane !== chatViewRef.current) {
        return;
      }
      e.preventDefault();
      if (existingSharesOpen) {
        setExistingSharesOpen(false);
      } else {
        onExitShareMode?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shareMode, isActivePane, existingSharesOpen, onExitShareMode]);

  // Close existing shares popover on outside click.
  useEffect(() => {
    if (!existingSharesOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (sharePopoverRef.current && !sharePopoverRef.current.contains(e.target as Node)) {
        setExistingSharesOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [existingSharesOpen]);

  const handleToggleShareBlock = useCallback(
    (blockId: string, shiftKey: boolean) => {
      setCreatedShare(null);
      setShareSelectedIds((prev) => {
        const next = new Set(prev);
        const shouldSelect = !next.has(blockId);
        if (shiftKey && lastShareClickedIdRef.current) {
          const from = shareBlockOrder.indexOf(lastShareClickedIdRef.current);
          const to = shareBlockOrder.indexOf(blockId);
          if (from !== -1 && to !== -1) {
            const [lo, hi] = from < to ? [from, to] : [to, from];
            for (let i = lo; i <= hi; i++) {
              if (shouldSelect) next.add(shareBlockOrder[i]);
              else next.delete(shareBlockOrder[i]);
            }
            lastShareClickedIdRef.current = blockId;
            return next;
          }
        }
        if (shouldSelect) next.add(blockId);
        else next.delete(blockId);
        lastShareClickedIdRef.current = blockId;
        return next;
      });
    },
    [shareBlockOrder],
  );

  const loadAllRoundsForShareBulk = useCallback(
    (mode: 'all' | 'outputs') => {
      const capturedSid = sessionId;
      setPendingShareBulkSelect(mode);
      void loadRoundRange(0)
        .then((ok) => {
          if (activeSessionIdRef.current !== capturedSid) return;
          if (!ok) {
            setPendingShareBulkSelect(null);
            showToast({
              kind: 'error',
              message: isZh ? '加载完整会话历史失败' : 'Failed to load earlier rounds',
            });
          }
        })
        .catch(() => {
          if (activeSessionIdRef.current !== capturedSid) return;
          setPendingShareBulkSelect(null);
          showToast({
            kind: 'error',
            message: isZh ? '加载完整会话历史失败' : 'Failed to load earlier rounds',
          });
        });
    },
    [sessionId, loadRoundRange, isZh],
  );

  const handleShareSelectAll = useCallback(() => {
    setCreatedShare(null);
    if (loadedFromRound > 0) {
      loadAllRoundsForShareBulk('all');
      return;
    }
    if (allDefaultShareSelected && selectedShareCount === defaultShareBlockIds.size) {
      setShareSelectedIds(new Set());
      return;
    }
    setShareSelectedIds(new Set(defaultShareBlockIds));
  }, [
    loadedFromRound,
    loadAllRoundsForShareBulk,
    allDefaultShareSelected,
    selectedShareCount,
    defaultShareBlockIds,
  ]);

  const handleShareOutputsOnly = useCallback(() => {
    setCreatedShare(null);
    if (loadedFromRound > 0) {
      loadAllRoundsForShareBulk('outputs');
      return;
    }
    setShareSelectedIds(collectDefaultSelectedBlockIds(shareBlocks, { assistantOnly: true }));
  }, [loadedFromRound, loadAllRoundsForShareBulk, shareBlocks]);

  const handleShareClear = useCallback(() => {
    setCreatedShare(null);
    setShareSelectedIds(new Set());
  }, []);

  const copyShareUrl = useCallback(
    async (shareId: string) => {
      const url = buildPublicShareUrl(shareId);
      try {
        if (platform?.clipboard?.writeText) {
          await platform.clipboard.writeText(url);
        } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url);
        } else {
          throw new Error('Clipboard unavailable');
        }
        setCopiedShareId(shareId);
        showToast({ kind: 'success', message: isZh ? '分享链接已复制' : 'Share link copied' });
        window.setTimeout(() => {
          setCopiedShareId((cur) => (cur === shareId ? null : cur));
        }, 2000);
      } catch {
        showToast({ kind: 'error', message: isZh ? '复制失败，请手动复制' : 'Copy failed' });
      }
    },
    [platform, isZh],
  );

  const handleCreateOrUpdateShare = useCallback(async () => {
    if (
      !sessionId ||
      !platform?.shares ||
      creatingShare ||
      loadingEditingShare ||
      loadingEarlierRounds ||
      pendingShareBulkSelect !== null ||
      shareRestoreFailed ||
      selectedSharePayload.length === 0
    ) {
      return;
    }
    setCreatingShare(true);
    try {
      const resolvedTitle =
        shareTitle.trim() || (isZh ? '共享会话' : 'Shared Conversation');
      const isUpdating = Boolean(activeEditingShareId && platform.shares.update);
      const summary = isUpdating
        ? await platform.shares.update!(activeEditingShareId!, {
            title: resolvedTitle,
            showTitle: shareShowTitle,
            messages: selectedSharePayload,
            selectedBlockIds: orderedSelectedShareBlockIds,
          })
        : await platform.shares.create({
            sessionId,
            title: resolvedTitle,
            showTitle: shareShowTitle,
            messages: selectedSharePayload,
            selectedBlockIds: orderedSelectedShareBlockIds,
          });
      setLastShareAction(isUpdating ? 'updated' : 'created');
      setCreatedShare(summary);
      setExistingShares((prev) => {
        const next = [summary, ...prev.filter((s) => s.shareId !== summary.shareId)];
        onSessionSharesChangeRef.current?.(sessionId, next);
        return next;
      });
      showToast({
        kind: 'success',
        message: isUpdating
          ? isZh
            ? '分享链接内容已更新（原链接不变）'
            : 'Share link updated in place'
          : isZh
            ? '已生成只读分享链接'
            : 'Read-only share link created',
      });
    } catch (err) {
      showToast({
        kind: 'error',
        message:
          err instanceof Error
            ? err.message
            : activeEditingShareId
              ? isZh
                ? '更新分享失败'
                : 'Failed to update share'
              : isZh
                ? '创建分享失败'
                : 'Failed to create share',
      });
    } finally {
      setCreatingShare(false);
    }
  }, [
    sessionId,
    platform,
    creatingShare,
    loadingEditingShare,
    loadingEarlierRounds,
    pendingShareBulkSelect,
    shareRestoreFailed,
    selectedSharePayload,
    orderedSelectedShareBlockIds,
    shareTitle,
    shareShowTitle,
    activeEditingShareId,
    isZh,
  ]);

  const handleDeleteShare = useCallback(
    async (shareId: string) => {
      if (!sessionId || !platform?.shares || deletingShareId) return;
      setDeletingShareId(shareId);
      try {
        await platform.shares.remove(shareId);
        setExistingShares((prev) => {
          const next = prev.filter((s) => s.shareId !== shareId);
          onSessionSharesChangeRef.current?.(sessionId, next);
          return next;
        });
        setCreatedShare((cur) => (cur?.shareId === shareId ? null : cur));
        if (activeEditingShareId === shareId) {
          setActiveEditingShareId(null);
        }
        showToast({ kind: 'info', message: isZh ? '已撤销分享链接' : 'Share link revoked' });
      } catch (err) {
        showToast({
          kind: 'error',
          message:
            err instanceof Error ? err.message : isZh ? '撤销分享失败' : 'Failed to delete share',
        });
      } finally {
        setDeletingShareId(null);
      }
    },
    [sessionId, platform, deletingShareId, activeEditingShareId, setActiveEditingShareId, isZh],
  );

  const handleSplitShareBlock = useCallback((baseBlockId: string, cutOffset: number) => {
    const baseBlock = baseShareBlocksRef.current.find((b) => b.id === baseBlockId);
    const rawLen = baseBlock?.rawText?.length ?? 0;
    const curCuts = shareBlockSplitsRef.current[baseBlockId] ?? [];
    if (cutOffset <= 0 || cutOffset >= rawLen || curCuts.includes(cutOffset)) return;

    const oldPieces = sliceBlockOffsets(baseBlockId, rawLen, curCuts);
    const containing = oldPieces.find((p) => cutOffset > p.start && cutOffset < p.end);
    if (!containing) return;

    const nextCuts = [...curCuts, cutOffset].sort((a, b) => a - b);
    setCreatedShare(null);
    setShareBlockSplits((prev) => ({ ...prev, [baseBlockId]: nextCuts }));
    setShareSelectedIds((prev) => {
      if (!prev.has(containing.id)) return prev;
      const next = new Set(prev);
      next.delete(containing.id);
      next.add(makeSplitBlockId(baseBlockId, containing.start, cutOffset));
      next.add(makeSplitBlockId(baseBlockId, cutOffset, containing.end));
      return next;
    });
  }, []);

  const handleMergeShareSplit = useCallback((baseBlockId: string, cutOffset: number) => {
    const baseBlock = baseShareBlocksRef.current.find((b) => b.id === baseBlockId);
    const rawLen = baseBlock?.rawText?.length ?? 0;
    const curCuts = shareBlockSplitsRef.current[baseBlockId] ?? [];
    if (!curCuts.includes(cutOffset)) return;

    const oldPieces = sliceBlockOffsets(baseBlockId, rawLen, curCuts);
    const leftPiece = oldPieces.find((p) => p.end === cutOffset);
    const rightPiece = oldPieces.find((p) => p.start === cutOffset);
    const nextCuts = curCuts.filter((c) => c !== cutOffset);

    setCreatedShare(null);
    setShareBlockSplits((prev) => {
      const next = { ...prev };
      if (nextCuts.length === 0) delete next[baseBlockId];
      else next[baseBlockId] = nextCuts;
      return next;
    });
    if (leftPiece && rightPiece) {
      const mergedId =
        nextCuts.length === 0
          ? baseBlockId
          : makeSplitBlockId(baseBlockId, leftPiece.start, rightPiece.end);
      setShareSelectedIds((prev) => {
        const wasSelected = prev.has(leftPiece.id) || prev.has(rightPiece.id);
        const next = new Set(prev);
        next.delete(leftPiece.id);
        next.delete(rightPiece.id);
        if (wasSelected) next.add(mergedId);
        return next;
      });
    }
  }, []);

  const shareSelectionController = useMemo<ShareSelectionController | undefined>(() => {
    if (!shareMode) return undefined;
    return {
      selectableIds: shareSelectableIds,
      selectedIds: shareSelectedIds,
      onToggle: handleToggleShareBlock,
      blockSplits: shareBlockSplits,
      onSplitBlock: handleSplitShareBlock,
      onMergeSplit: handleMergeShareSplit,
    };
  }, [
    shareMode,
    shareSelectableIds,
    shareSelectedIds,
    handleToggleShareBlock,
    shareBlockSplits,
    handleSplitShareBlock,
    handleMergeShareSplit,
  ]);

  const itemContent = useCallback(
    (virtuosoIndex: number, item: ChatListItem) => {
      if (item.kind === 'clear-divider') {
        const timeStr = formatClearDividerTime(item.clearedAt);
        const label = timeStr
          ? isZh
            ? `上下文已清除 · ${timeStr}`
            : `Context cleared · ${timeStr}`
          : isZh
            ? '上下文已清除'
            : 'Context cleared';
        return (
          <div className={styles.acpVirtuosoItem}>
            <div className={styles.acpQuickChatDivider} role="separator" aria-label={label}>
              <span className={styles.acpQuickChatDividerLine} aria-hidden="true" />
              <span className={styles.acpQuickChatDividerLabel}>{label}</span>
              <span className={styles.acpQuickChatDividerLine} aria-hidden="true" />
            </div>
          </div>
        );
      }

      const { round, isHistoricalSegment, anchorIndex, sessionId: itemSessionId } = item;
      const localIndex = virtuosoIndex - firstItemIndexRef.current;
      const actualRoundIdx = round.serverIndex;
      const isLastRound =
        !isHistoricalSegment && localIndex === chatListItemsRef.current.length - 1;
      const isSearchHit = activeMatchedRoundIdx === anchorIndex;
      const canBranch = !isSubagent && !isQuickChat && !isHistoricalSegment && !!agent;
      const roundEvents = isHistoricalSegment
        ? EMPTY_INTERNAL_EVENTS
        : (internalEventsByRound.get(actualRoundIdx) ?? EMPTY_INTERNAL_EVENTS);
      const segments = interleaveRoundItems(round.agentMessages, roundEvents);
      let lastMessageSegmentIdx = -1;
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].type === 'messages') {
          lastMessageSegmentIdx = i;
          break;
        }
      }
      const activeShareSelection = isHistoricalSegment ? undefined : shareSelectionController;
      const userBlockId = round.userMessage ? getUserShareBlockId(round.userMessage.id) : null;
      const userNode = round.userMessage ? (
        <UserMessage
          message={round.userMessage}
          onNavigateFile={navigateFile}
          cwd={workspaceCwd}
          hideActions={shareMode && !isHistoricalSegment}
          onEdit={handleUserMessageEdit}
          onForkHere={
            canBranch && actualRoundIdx > 0
              ? () => void handleForkAtRound(round, actualRoundIdx)
              : undefined
          }
          onUnwindHere={
            canBranch
              ? (text) => void handleUnwindAtRound(round, actualRoundIdx, text)
              : undefined
          }
        />
      ) : null;

      return (
        <div className={styles.acpVirtuosoItem}>
          <div
            data-acp-round-index={anchorIndex}
            data-acp-qc-segment={isHistoricalSegment ? itemSessionId : undefined}
            className={`${styles.acpRound}${isSearchHit ? ` ${styles.acpRoundSearchMatch}` : ''}`}
          >
            {userNode &&
              (activeShareSelection &&
              userBlockId &&
              activeShareSelection.selectableIds.has(userBlockId) ? (
                <ShareSelectRow
                  blockId={userBlockId}
                  selected={activeShareSelection.selectedIds.has(userBlockId)}
                  onToggle={activeShareSelection.onToggle}
                  label={isZh ? '选择用户输入' : 'Select user message'}
                >
                  {userNode}
                </ShareSelectRow>
              ) : (
                userNode
              ))}
            {segments.map((seg, segIdx) =>
              seg.type === 'event' ? (
                <InternalEventBlock
                  key={seg.key}
                  event={seg.event}
                  isZh={Boolean(isZh)}
                  cwd={workspaceCwd}
                  onNavigateFile={navigateFile}
                  onLoadFullContent={handleLoadInternalEventFullContent}
                />
              ) : (
                <MessageBubble
                  key={seg.key}
                  sessionId={itemSessionId}
                  messages={seg.messages}
                  isStreaming={isLastRound && isStreaming && segIdx === lastMessageSegmentIdx}
                  onNavigateFile={navigateFile}
                  shareSelection={activeShareSelection}
                  onRetry={
                    isLastRound &&
                    !isHistoricalSegment &&
                    segIdx === lastMessageSegmentIdx &&
                    round.userMessage
                      ? () => handleRetryRound(round)
                      : undefined
                  }
                />
              ),
            )}
          </div>
        </div>
      );
    },
    [
      activeMatchedRoundIdx,
      isSubagent,
      isQuickChat,
      agent,
      internalEventsByRound,
      isZh,
      handleLoadInternalEventFullContent,
      isStreaming,
      handleUserMessageEdit,
      handleForkAtRound,
      handleUnwindAtRound,
      handleRetryRound,
      navigateFile,
      workspaceCwd,
      shareMode,
      shareSelectionController,
    ],
  );

  const handleLoadEarlier = useCallback(() => {
    if (hiddenRoundCount > 0) {
      if (listScopeKey) {
        const anchor = captureScrollAnchor(scrollerElRef.current);
        if (anchor) {
          pendingPrependAnchorRef.current = {
            scopeKey: listScopeKey,
            anchor,
            prevItemCount: chatListItemsRef.current.length,
            prevEarlierCount: totalEarlierCountRef.current,
          };
        }
      }
      setWindowAnchor((prev) => ({
        ...prev,
        hiddenCount: Math.max(0, prev.hiddenCount - LOAD_MORE_ROUNDS_STEP),
      }));
      return;
    }
    if (loadedFromRound > 0 && !loadingEarlierRounds) {
      void loadRoundRange(Math.max(0, loadedFromRound - LOAD_MORE_ROUNDS_STEP));
      return;
    }
    if (isQuickChat && oldestPrecedingData && oldestPrecedingData.loadedFromRound > 0 && !loadingEarlierRounds) {
      void loadRoundRangeForSession(
        oldestPrecedingData.sessionId,
        Math.max(0, oldestPrecedingData.loadedFromRound - LOAD_MORE_ROUNDS_STEP),
      );
      return;
    }
    if (isQuickChat && unloadedPrecedingCount > 0 && !loadingPrecedingSegment) {
      setLoadingPrecedingSegment(true);
      const isOnline = Boolean(agent && getClient(agent.id) && agent.status === 'connected');
      void (async () => {
        try {
          // Walk backwards until we find a non-empty segment when online so
          // pruned/empty segments never stall scrolling. When offline, step at
          // most one segment from local cache to avoid cascading all segments.
          let cursor = unloadedPrecedingCount - 1;
          let chosenId: SessionId | null = null;
          while (cursor >= 0) {
            const candidate = precedingQuickChatSegments[cursor];
            if (!candidate) break;
            await ensurePrecedingSegmentLoaded(candidate.sessionId);
            chosenId = candidate.sessionId;
            if (!isOnline || !syncedPrecedingSegmentsRef.current.has(candidate.sessionId)) {
              break;
            }
            const loadedMsgs =
              sessionStore.getState().sessions.get(candidate.sessionId)?.messages.length ?? 0;
            if (loadedMsgs > 0 || cursor === 0) break;
            cursor -= 1;
          }
          if (chosenId && listScopeKeyRef.current === 'quick-chat') {
            const anchor = captureScrollAnchor(scrollerElRef.current);
            if (anchor) {
              pendingPrependAnchorRef.current = {
                scopeKey: 'quick-chat',
                anchor,
                prevItemCount: chatListItemsRef.current.length,
                prevEarlierCount: totalEarlierCountRef.current,
              };
            }
            setEarliestPrecedingId(chosenId);
          }
        } finally {
          setLoadingPrecedingSegment(false);
        }
      })();
    }
  }, [
    listScopeKey,
    hiddenRoundCount,
    loadedFromRound,
    loadingEarlierRounds,
    loadRoundRange,
    isQuickChat,
    oldestPrecedingData,
    loadRoundRangeForSession,
    unloadedPrecedingCount,
    loadingPrecedingSegment,
    precedingQuickChatSegments,
    ensurePrecedingSegmentLoaded,
    agent,
    getClient,
  ]);

  const handleLoadEarlierRef = useRef(handleLoadEarlier);
  handleLoadEarlierRef.current = handleLoadEarlier;

  const handleStartReached = useCallback(() => {
    if (
      !hasEarlierHistory ||
      loadingEarlierRounds ||
      loadingPrecedingSegment ||
      isJumpingRef.current ||
      isPrependingRef.current
    ) {
      return;
    }
    const el = scrollerElRef.current;
    // Only auto-load on scroll-up when the conversation actually overflows the
    // viewport (avoids an unbounded cascade on short screens while initial
    // background prefetch already fills the first screen).
    if (!el || el.scrollHeight <= el.clientHeight + 40) return;
    handleLoadEarlier();
  }, [hasEarlierHistory, loadingEarlierRounds, loadingPrecedingSegment, handleLoadEarlier]);

  const streamingStatusInfo = useMemo(() => {
    if (!isStreaming || !hasRunningBackgroundWork || pendingSteers.length > 0) {
      return { label: undefined, hint: undefined };
    }
    const lastMsg = messages[messages.length - 1];
    const lastPart = lastMsg?.parts[lastMsg.parts.length - 1];
    const hasActiveForegroundTool = currentTurnToolCalls.some(
      (tc) =>
        (tc.status === 'pending' || tc.status === 'in_progress') &&
        !/^(?:run_command|invoke_subagent|schedule)$/i.test(tc.name ?? ''),
    );
    // When the parent agent has already outputted text (or has no foreground tool
    // running) while subagents/async tasks run in the background, clarify that it
    // is parked in reactive wait rather than busy-waiting.
    if (hasActiveForegroundTool || lastPart?.type === 'thought') {
      return { label: undefined, hint: undefined };
    }
    let label: string;
    if (runningSubagentCount > 0 && runningBackgroundTaskCount > 0) {
      label = isZh
        ? `等待子代理 (${runningSubagentCount}) 与后台任务 (${runningBackgroundTaskCount}) 完成`
        : `Waiting for ${runningSubagentCount} subagent(s) and ${runningBackgroundTaskCount} background task(s)`;
    } else if (runningSubagentCount > 0) {
      label = isZh
        ? `等待子代理完成 (${runningSubagentCount})`
        : `Waiting for ${runningSubagentCount} subagent(s)`;
    } else {
      label = isZh
        ? `等待后台任务完成 (${runningBackgroundTaskCount})`
        : `Waiting for ${runningBackgroundTaskCount} background task(s)`;
    }
    const hint = isZh
      ? '· 按 Ctrl+Enter 可直接插话唤醒（不打断后台）'
      : '· Press Ctrl+Enter to wake agent without interrupting background work';
    return { label, hint };
  }, [
    isStreaming,
    hasRunningBackgroundWork,
    pendingSteers.length,
    messages,
    currentTurnToolCalls,
    runningSubagentCount,
    runningBackgroundTaskCount,
    isZh,
  ]);

  const virtuosoContext = useMemo<ChatVirtuosoContext>(
    () => ({
      hiddenRoundCount: totalEarlierCount,
      unloadedPrecedingCount,
      loadingEarlierRounds: loadingEarlierRounds || loadingPrecedingSegment,
      isZh: Boolean(isZh),
      isQuickChat,
      hasItems: chatListItems.length > 0,
      isStreaming,
      isLoadingHistory,
      streamingLabel: streamingStatusInfo.label,
      streamingHint: streamingStatusInfo.hint,
      activeRules,
      webPromptAppend,
      cwd: workspaceCwd,
      onNavigateFile: navigateFile,
      onLoadEarlier: handleLoadEarlier,
    }),
    [
      totalEarlierCount,
      unloadedPrecedingCount,
      loadingEarlierRounds,
      loadingPrecedingSegment,
      isZh,
      isQuickChat,
      chatListItems.length,
      isStreaming,
      isLoadingHistory,
      streamingStatusInfo.label,
      streamingStatusInfo.hint,
      activeRules,
      webPromptAppend,
      workspaceCwd,
      navigateFile,
      handleLoadEarlier,
    ],
  );

  if (!sessionId) {
    return (
      <div className={styles.acpChatView}>
        <div className={styles.acpChatEmpty}>
          {t('chat.emptyState')}
        </div>
      </div>
    );
  }

  return (
    <FileNavigationProvider onNavigateFile={navigateFile} cwd={workspaceCwd}>
      <div ref={chatViewRef} className={styles.acpChatView}>
        {showHeader && (
          <div className={styles.acpChatHeader}>
            <span className={styles.acpChatHeaderTitle}>{sessionTitle || t('chat.title')}</span>
            {isQuickChat && (
              <button
                type="button"
                className={styles.acpChatHeaderClearBtn}
                disabled={isStreaming || sessionId === QUICK_CHAT_DRAFT_ID || quickChatClearing}
                onClick={() => void handleClearQuickChat()}
                aria-label={isZh ? '清除上下文' : 'Clear context'}
                title={
                  sessionId === QUICK_CHAT_DRAFT_ID
                    ? isZh
                      ? '当前已是全新上下文'
                      : 'Already on a fresh context'
                    : isZh
                      ? '清除远程上下文（保留当前页面历史记录）'
                      : 'Clear remote context (keeps history visible)'
                }
              >
                <ClearOutlined />
                <span>{isZh ? '清除上下文' : 'Clear Context'}</span>
              </button>
            )}
          </div>
        )}
        {searchOpen && (
          <div className={styles.acpChatSearchBar} role="search">
            <SearchOutlined className={styles.acpChatSearchIcon} />
            <input
              ref={searchInputRef}
              type="text"
              className={styles.acpChatSearchInput}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isZh ? '在当前对话内搜索…' : 'Search in conversation…'}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setSearchOpen(false);
                  setSearchQuery('');
                } else if (e.key === 'Enter' && matchedRoundIndices.length > 0) {
                  e.preventDefault();
                  setSearchMatchCursor((c) =>
                    e.shiftKey
                      ? (c - 1 + matchedRoundIndices.length) % matchedRoundIndices.length
                      : (c + 1) % matchedRoundIndices.length,
                  );
                }
              }}
            />
            {searchQuery.trim() && (
              <span className={styles.acpChatSearchCount}>
                {matchedRoundIndices.length > 0
                  ? `${Math.min(searchMatchCursor + 1, matchedRoundIndices.length)} / ${matchedRoundIndices.length}`
                  : '0 / 0'}
              </span>
            )}
            <button
              type="button"
              className={styles.acpChatSearchBtn}
              disabled={matchedRoundIndices.length === 0}
              onClick={() =>
                setSearchMatchCursor(
                  (c) => (c - 1 + matchedRoundIndices.length) % matchedRoundIndices.length,
                )
              }
              title={isZh ? '上一条匹配' : 'Previous match'}
            >
              <UpOutlined />
            </button>
            <button
              type="button"
              className={styles.acpChatSearchBtn}
              disabled={matchedRoundIndices.length === 0}
              onClick={() =>
                setSearchMatchCursor((c) => (c + 1) % matchedRoundIndices.length)
              }
              title={isZh ? '下一条匹配' : 'Next match'}
            >
              <DownOutlined />
            </button>
            <button
              type="button"
              className={styles.acpChatSearchBtn}
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery('');
              }}
              title={isZh ? '关闭搜索' : 'Close search'}
            >
              <CloseOutlined />
            </button>
          </div>
        )}
        {shareMode && (
          <div
            className={styles.acpShareTopBar}
            role="toolbar"
            aria-label={isZh ? '分享消息选择' : 'Select messages to share'}
          >
            <div className={styles.acpShareTopBarLeft}>
              <button
                type="button"
                className={`${styles.acpShareSelectAllBtn}${
                  allDefaultShareSelected ? ` ${styles.acpShareSelectAllBtnActive}` : ''
                }`}
                onClick={handleShareSelectAll}
                disabled={loadingEarlierRounds}
                title={
                  isZh
                    ? '全选用户输入与模型输出（默认忽略思考过程和工具调用，可在下方单独勾选）'
                    : 'Select all user inputs and model outputs (thinking and tool calls stay unchecked by default)'
                }
              >
                <span
                  className={`${styles.acpShareMiniCheck}${
                    allDefaultShareSelected
                      ? ` ${styles.acpShareMiniCheckChecked}`
                      : selectedShareCount > 0
                        ? ` ${styles.acpShareMiniCheckPartial}`
                        : ''
                  }`}
                  aria-hidden="true"
                >
                  {loadingEarlierRounds && pendingShareBulkSelect === 'all' ? (
                    <LoadingOutlined spin />
                  ) : allDefaultShareSelected ? (
                    <CheckOutlined />
                  ) : null}
                </span>
                <span>{isZh ? '全选' : 'Select All'}</span>
              </button>
              <button
                type="button"
                className={styles.acpShareTopChip}
                onClick={handleShareOutputsOnly}
                disabled={loadingEarlierRounds}
              >
                {loadingEarlierRounds && pendingShareBulkSelect === 'outputs' && <LoadingOutlined spin />}
                <span>{isZh ? '仅模型输出' : 'Outputs Only'}</span>
              </button>
              <button
                type="button"
                className={styles.acpShareTopChip}
                onClick={handleShareClear}
                disabled={selectedShareCount === 0}
              >
                {isZh ? '清空' : 'Clear'}
              </button>
              {loadedFromRound > 0 && (
                <button
                  type="button"
                  className={styles.acpShareTopChip}
                  disabled={loadingEarlierRounds}
                  onClick={() => void loadRoundRange(0)}
                >
                  {loadingEarlierRounds && <LoadingOutlined spin />}
                  <span>
                    {isZh
                      ? `加载更早 ${loadedFromRound} 轮`
                      : `Load ${loadedFromRound} earlier`}
                  </span>
                </button>
              )}
              {activeEditingShareId && (
                <span className={styles.acpShareEditingBadge}>
                  {loadingEditingShare && <LoadingOutlined spin />}
                  <span>
                    {isZh ? '正在更新已有分享' : 'Updating share'}
                  </span>
                  <button
                    type="button"
                    className={styles.acpShareEditingSwitchBtn}
                    onClick={() => setActiveEditingShareId(null)}
                  >
                    {isZh ? '改为新建' : 'New'}
                  </button>
                </span>
              )}
            </div>

            <div className={styles.acpShareTopBarRight}>
              <span className={styles.acpShareTopHint}>
                {isZh ? '悬停段间可拆分' : 'Hover gaps to split'}
              </span>
              <span className={styles.acpShareTopCount}>
                {isZh ? `已选 ${selectedShareCount} 项` : `${selectedShareCount} selected`}
              </span>
              {platform?.shares && (
                <div ref={sharePopoverRef} className={styles.acpShareHistoryWrap}>
                  <button
                    type="button"
                    className={`${styles.acpShareTopChip}${
                      existingSharesOpen ? ` ${styles.acpShareTopChipActive}` : ''
                    }`}
                    aria-expanded={existingSharesOpen}
                    onClick={() => setExistingSharesOpen((v) => !v)}
                  >
                    <HistoryOutlined />
                    <span>
                      {isZh
                        ? `已分享 (${existingShares.length})`
                        : `Shared (${existingShares.length})`}
                    </span>
                  </button>
                  {existingSharesOpen && (
                    <div
                      className={styles.acpShareHistoryPopover}
                      role="dialog"
                      aria-label={isZh ? '该会话已生成的分享链接' : 'Existing share links'}
                    >
                      <div className={styles.acpShareHistoryHeader}>
                        <span>{isZh ? '已生成的只读分享' : 'Existing Read-only Shares'}</span>
                        <span className={styles.acpShareHistoryCount}>{existingShares.length}</span>
                      </div>
                      {loadingExistingShares ? (
                        <div className={styles.acpShareHistoryEmpty}>
                          {isZh ? '正在加载…' : 'Loading…'}
                        </div>
                      ) : existingShares.length === 0 ? (
                        <div className={styles.acpShareHistoryEmpty}>
                          {isZh ? '该会话暂无分享记录' : 'No shares created yet'}
                        </div>
                      ) : (
                        <div className={styles.acpShareHistoryList}>
                          {existingShares.map((item) => {
                            const url = buildPublicShareUrl(item.shareId);
                            const displayIso = item.updatedAt || item.createdAt;
                            const createdDate = new Date(displayIso);
                            const timeLabel = Number.isNaN(createdDate.getTime())
                              ? displayIso
                              : createdDate.toLocaleString();
                            const isEditingThis = activeEditingShareId === item.shareId;
                            return (
                              <div
                                key={item.shareId}
                                className={`${styles.acpShareHistoryItem}${
                                  isEditingThis ? ` ${styles.acpShareHistoryItemActive}` : ''
                                }`}
                              >
                                <a
                                  href={url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.acpShareHistoryMeta}
                                  title={
                                    isZh
                                      ? `${item.title}（点击在新窗口打开）`
                                      : `${item.title} (open in new tab)`
                                  }
                                >
                                  <div className={styles.acpShareHistoryTitle}>
                                    {item.title}
                                  </div>
                                  <div className={styles.acpShareHistorySub}>
                                    <span>
                                      {item.updatedAt
                                        ? isZh
                                          ? `更新于 ${timeLabel}`
                                          : `Updated ${timeLabel}`
                                        : timeLabel}
                                    </span>
                                    <span>·</span>
                                    <span>
                                      {isZh
                                        ? `${item.messageCount} 条`
                                        : `${item.messageCount} msg`}
                                    </span>
                                    {item.showTitle === false && (
                                      <>
                                        <span>·</span>
                                        <span>{isZh ? '无标题' : 'No title'}</span>
                                      </>
                                    )}
                                  </div>
                                </a>
                                <div className={styles.acpShareHistoryActions}>
                                  {platform?.shares?.update && (
                                    <button
                                      type="button"
                                      className={`${styles.acpShareTopChip}${
                                        isEditingThis ? ` ${styles.acpShareTopChipActive}` : ''
                                      }`}
                                      onClick={() => {
                                        setActiveEditingShareId(item.shareId);
                                        setExistingSharesOpen(false);
                                      }}
                                      title={isZh ? '重新勾选内容并原址更新此分享' : 'Update this share in place'}
                                    >
                                      <EditOutlined />
                                      <span>{isZh ? '更新' : 'Update'}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={styles.acpShareTopChip}
                                    onClick={() => void copyShareUrl(item.shareId)}
                                    title={url}
                                  >
                                    {copiedShareId === item.shareId ? (
                                      <CheckOutlined />
                                    ) : (
                                      <CopyOutlined />
                                    )}
                                    <span>
                                      {copiedShareId === item.shareId
                                        ? isZh
                                          ? '已复制'
                                          : 'Copied'
                                        : isZh
                                          ? '复制'
                                          : 'Copy'}
                                    </span>
                                  </button>
                                  <a
                                    href={url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className={styles.acpShareTopChip}
                                    title={isZh ? '在新窗口查看' : 'Open in new tab'}
                                  >
                                    <ExportOutlined />
                                  </a>
                                  <button
                                    type="button"
                                    className={`${styles.acpShareTopChip} ${styles.acpShareDangerChip}`}
                                    disabled={deletingShareId === item.shareId}
                                    onClick={() => void handleDeleteShare(item.shareId)}
                                    aria-label={isZh ? '撤销分享' : 'Revoke share'}
                                    title={isZh ? '撤销分享链接' : 'Revoke share link'}
                                  >
                                    <DeleteOutlined />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              <button
                type="button"
                className={styles.acpShareTopCancelBtn}
                onClick={() => onExitShareMode?.()}
              >
                <CloseOutlined />
                <span>{isZh ? '取消' : 'Cancel'}</span>
              </button>
            </div>
          </div>
        )}
        <div
          ref={listWrapperRef}
          className={styles.acpMessageListWrapper}
          onMouseUp={handleListMouseUp}
          onMouseDown={() => {
            if (quoteSelection) setQuoteSelection(null);
          }}
        >
          {isLoadingHistory ? (
            <div className={styles.acpChatLoading}>
              <LoadingOutlined spin />
              <span>{isZh ? '正在加载会话历史…' : 'Loading session history…'}</span>
            </div>
          ) : (
            <Virtuoso
              key={listScopeKey ?? 'empty'}
              ref={virtuosoRef}
              scrollerRef={handleScrollerRef}
              className={styles.acpMessageList}
              style={isAwaitingInitialReveal ? { opacity: 0 } : undefined}
              firstItemIndex={firstItemIndex}
              data={chatListItems}
              increaseViewportBy={VIRTUOSO_OVERSCAN}
              computeItemKey={computeItemKey}
              itemContent={itemContent}
              context={virtuosoContext}
              components={CHAT_VIRTUOSO_COMPONENTS}
              followOutput={followOutput}
              atBottomStateChange={handleAtBottomStateChange}
              totalListHeightChanged={handleTotalListHeightChanged}
              startReached={hasEarlierHistory ? handleStartReached : undefined}
              rangeChanged={(range) => {
                const localStart = range.startIndex - firstItemIndex;
                if (!isJumpingRef.current) {
                  const topRound = findTopVisibleRoundIndex(scrollerElRef.current);
                  const clampedLocal = Math.max(
                    0,
                    Math.min(chatListItems.length - 1, Math.max(0, localStart)),
                  );
                  const fallbackItem = chatListItems[clampedLocal];
                  const fallbackStart =
                    fallbackItem?.kind === 'round' ? fallbackItem.anchorIndex : 0;
                  const nextActive = topRound ?? fallbackStart;
                  setActiveTurnIdx((prev) => (prev === nextActive ? prev : nextActive));
                }

                // Proactive lookahead prefetch while scrolling up: trigger before
                // hitting the very top so cached/prefetched rounds prepend seamlessly.
                if (
                  userScrolledUpRef.current &&
                  !isJumpingRef.current &&
                  !isRestoringScrollRef.current &&
                  !isScrollingToBottomRef.current &&
                  !isPrependingRef.current &&
                  hasEarlierHistory &&
                  !loadingEarlierRounds &&
                  !loadingPrecedingSegment &&
                  localStart <= SCROLL_PREFETCH_LOOKAHEAD_ROUNDS
                ) {
                  const el = scrollerElRef.current;
                  if (el && el.scrollHeight > el.clientHeight + 40) {
                    handleLoadEarlier();
                  }
                }
              }}
              {...(virtuosoMountConfigRef.current.restoreStateFrom
                ? { restoreStateFrom: virtuosoMountConfigRef.current.restoreStateFrom }
                : {})}
              {...(virtuosoMountConfigRef.current.initialTopMostItemIndex !== undefined
                ? {
                    initialTopMostItemIndex:
                      virtuosoMountConfigRef.current.initialTopMostItemIndex,
                  }
                : {})}
            />
          )}
          {!isLoadingHistory && turnNavEntries.length >= 2 && (
            <TurnNavigator
              entries={turnNavEntries}
              activeIndex={activeTurnIdx}
              onJump={jumpToMatchedRound}
            />
          )}
          {quoteSelection && (
            <button
              type="button"
              className={styles.acpQuoteFloatingBtn}
              style={{ top: quoteSelection.top, left: quoteSelection.left }}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleApplyQuote();
              }}
            >
              <MessageOutlined />
              <span>{isZh ? '引用回复' : 'Quote'}</span>
            </button>
          )}
          {!isLoadingHistory && !isAtBottom && (
            <button
              className={styles.acpScrollToBottom}
              onClick={handleScrollToBottom}
              aria-label={t('chat.scrollToBottom')}
              type="button"
            >
              <span className={styles.acpScrollToBottomArrow} />
            </button>
          )}
        </div>
        <div className={styles.acpChatBottom}>
        {showRuntimeBars && !isLoadingHistory && activeCommands.length > 0 && (
          <div className={styles.acpAsyncTasksBar}>
            <button
              type="button"
              className={styles.acpAsyncTasksHeader}
              onClick={() => setTasksExpanded((v) => !v)}
              aria-expanded={tasksExpanded}
            >
              <span
                className={`${styles.acpAsyncTasksChevron}${tasksExpanded ? ` ${styles.acpAsyncTasksChevronOpen}` : ''}`}
              >
                <RightOutlined />
              </span>
              <span className={styles.acpAsyncTasksIcon}>
                {runningCommandCount > 0 ? <SyncOutlined spin /> : <CodeOutlined />}
              </span>
              <span className={styles.acpAsyncTasksTitle}>
                {runningCommandCount > 0
                  ? (isZh ? `正在执行异步命令 (${runningCommandCount})` : `Running commands (${runningCommandCount})`)
                  : (isZh ? `最近后台任务 (${activeCommands.length})` : `Recent background tasks (${activeCommands.length})`)}
              </span>
            </button>
            {tasksExpanded && (
              <div className={styles.acpAsyncTasksBody}>
                {activeCommands.map((cmd) => (
                  <div key={cmd.id} className={styles.acpAsyncTaskItem}>
                    <div className={styles.acpAsyncTaskRow}>
                      <span
                        className={`${styles.acpAsyncTaskDot}${
                          cmd.status === 'running' ? ` ${styles.acpAsyncTaskDotRunning}` : ''
                        }`}
                      />
                      <span className={styles.acpAsyncTaskLabel} title={cmd.label}>
                        {cmd.label}
                      </span>
                      {cmd.status === 'running' && sessionInspector?.killTask && (
                        <button
                          type="button"
                          className={styles.acpAsyncTaskKillBtn}
                          disabled={killingTaskIds.has(cmd.id)}
                          onClick={() => void handleKillInlineTask(cmd)}
                        >
                          <StopOutlined />
                          <span>
                            {killingTaskIds.has(cmd.id)
                              ? isZh ? '终止中…' : 'Killing…'
                              : confirmKillTaskId === cmd.id
                                ? isZh ? '确认终止?' : 'Confirm?'
                                : 'Kill'}
                          </span>
                        </button>
                      )}
                      {cmd.logPath && navigateFile && (
                        <button
                          type="button"
                          className={styles.acpAsyncTaskLogBtn}
                          onClick={() => navigateFile(cmd.logPath!)}
                          title={cmd.logPath}
                        >
                          <FileTextOutlined />
                          <span>{isZh ? '日志' : 'Log'}</span>
                        </button>
                      )}
                    </div>
                    {cmd.tail && cmd.status === 'running' && (
                      <pre className={styles.acpAsyncTaskTail}>{cmd.tail}</pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {(foregroundState === 'unknown' || foregroundState === 'unconfirmed') && <div role="status">{t('chat.activityUnconfirmed')}</div>}
        {foregroundError && <div role="alert">{foregroundError}</div>}
        {showRuntimeBars && !isLoadingHistory && plan.length > 0 && (
          <PlanView entries={plan} isStreaming={isStreaming} />
        )}
        {shareMode ? (
          <div className={styles.acpShareBottomBar}>
            {createdShare ? (
              <div className={styles.acpShareResultBar}>
                <div className={styles.acpShareResultHead}>
                  <span className={styles.acpShareResultBadge}>
                    <CheckOutlined />
                    <span>
                      {lastShareAction === 'updated'
                        ? isZh
                          ? '分享链接已更新'
                          : 'Share link updated'
                        : isZh
                          ? '只读分享链接已生成'
                          : 'Read-only link ready'}
                    </span>
                  </span>
                  <a
                    href={buildPublicShareUrl(createdShare.shareId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.acpShareResultUrl}
                    aria-label={isZh ? '分享链接' : 'Share URL'}
                    title={isZh ? '点击在新窗口打开查看' : 'Click to open in new tab'}
                  >
                    <span className={styles.acpShareResultUrlText}>
                      {buildPublicShareUrl(createdShare.shareId)}
                    </span>
                    <ExportOutlined aria-hidden="true" className={styles.acpShareResultUrlIcon} />
                  </a>
                </div>
                <div className={styles.acpShareResultActions}>
                  <button
                    type="button"
                    className={styles.acpSharePrimaryBtn}
                    onClick={() => void copyShareUrl(createdShare.shareId)}
                  >
                    {copiedShareId === createdShare.shareId ? <CheckOutlined /> : <CopyOutlined />}
                    <span>
                      {copiedShareId === createdShare.shareId
                        ? isZh
                          ? '已复制链接'
                          : 'Copied'
                        : isZh
                          ? '复制链接'
                          : 'Copy Link'}
                    </span>
                  </button>
                  <a
                    href={buildPublicShareUrl(createdShare.shareId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.acpShareSecondaryBtn}
                  >
                    <ExportOutlined />
                    <span>{isZh ? '预览' : 'Preview'}</span>
                  </a>
                  <button
                    type="button"
                    className={styles.acpShareSecondaryBtn}
                    onClick={() => setCreatedShare(null)}
                  >
                    {isZh ? '继续选择' : 'Select More'}
                  </button>
                  <button
                    type="button"
                    className={styles.acpShareSecondaryBtn}
                    onClick={() => onExitShareMode?.()}
                  >
                    {isZh ? '完成' : 'Done'}
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.acpShareActionBar}>
                <div className={styles.acpShareActionLeft}>
                  <ShareAltOutlined className={styles.acpShareActionIcon} />
                  <button
                    type="button"
                    role="switch"
                    aria-checked={shareShowTitle}
                    className={`${styles.acpShareTitleToggle}${
                      shareShowTitle ? ` ${styles.acpShareTitleToggleActive}` : ''
                    }`}
                    onClick={() => setShareShowTitle((v) => !v)}
                    title={
                      isZh
                        ? '控制分享页面与 Markdown 是否显示标题'
                        : 'Toggle title visibility on shared page and Markdown'
                    }
                  >
                    {shareShowTitle ? (
                      <EyeOutlined aria-hidden="true" />
                    ) : (
                      <EyeInvisibleOutlined aria-hidden="true" />
                    )}
                    <span>{isZh ? '显示标题' : 'Show title'}</span>
                  </button>
                  <input
                    type="text"
                    className={styles.acpShareTitleInput}
                    value={shareShowTitle ? shareTitle : ''}
                    onChange={(e) => setShareTitle(e.target.value)}
                    disabled={!shareShowTitle}
                    placeholder={
                      shareShowTitle
                        ? isZh
                          ? '输入分享标题…'
                          : 'Share title…'
                        : isZh
                          ? '分享页不显示标题'
                          : 'Title hidden on shared page'
                    }
                    maxLength={240}
                    aria-label={isZh ? '分享标题' : 'Share title'}
                  />
                  <span className={styles.acpShareActionHint}>
                    {activeEditingShareId
                      ? isZh
                        ? '原链接不变 · 路径自动脱敏'
                        : 'Same URL · paths sanitized'
                      : isZh
                        ? '静态快照 · 路径自动脱敏'
                        : 'Static snapshot · paths sanitized'}
                  </span>
                </div>
                <div className={styles.acpShareActionBtns}>
                  <button
                    type="button"
                    className={styles.acpShareSecondaryBtn}
                    onClick={() => onExitShareMode?.()}
                  >
                    {isZh ? '取消' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    className={styles.acpSharePrimaryBtn}
                    disabled={
                      creatingShare ||
                      loadingEditingShare ||
                      loadingEarlierRounds ||
                      pendingShareBulkSelect !== null ||
                      shareRestoreFailed ||
                      selectedSharePayload.length === 0 ||
                      !platform?.shares
                    }
                    onClick={() => void handleCreateOrUpdateShare()}
                  >
                    <LinkOutlined />
                    <span>
                      {creatingShare
                        ? activeEditingShareId
                          ? isZh
                            ? '更新中…'
                            : 'Updating…'
                          : isZh
                            ? '生成中…'
                            : 'Creating…'
                        : activeEditingShareId
                          ? isZh
                            ? `更新分享 (${selectedShareCount})`
                            : `Update Share (${selectedShareCount})`
                          : isZh
                            ? `生成分享链接 (${selectedShareCount})`
                            : `Create Share Link (${selectedShareCount})`}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {pendingSteers.length > 0 && (
              <div
                className={`${styles.acpChatQueue} ${styles.acpChatQueueSteerGroup}`}
                aria-label={isZh ? '已插话待吸收消息' : 'Pending steer messages'}
              >
                <div className={styles.acpChatQueueHeader}>
                  <span className={styles.acpChatQueueSteerDot} aria-hidden="true" />
                  <span className={styles.acpChatQueueTitle}>
                    {isZh
                      ? `已插话 (${pendingSteers.length})`
                      : `Steering (${pendingSteers.length})`}
                  </span>
                  <span className={styles.acpChatQueueHint}>
                    {hasRunningBackgroundWork
                      ? isZh
                        ? '已发给 ACP 唤醒模型，等待首字响应（普通插话不会打断后台子代理/任务）'
                        : 'Sent to ACP to wake model · waiting for first token (keeps background work alive)'
                      : isZh
                        ? '已发送给 ACP，将在模型下一步读取'
                        : 'Sent to ACP · waiting for next model step'}
                  </span>
                  <button
                    type="button"
                    className={styles.acpChatQueueInterruptBtn}
                    disabled={interruptingSteer}
                    onClick={() => void handleInterruptSteers()}
                    title={
                      hasRunningBackgroundWork
                        ? isZh
                          ? '注意：强行打断会同时终止当前运行中的子代理和后台任务；通常只需等待几秒普通插话即可自动唤醒'
                          : 'Warning: Force-interrupting stops all running subagents and background tasks; normally waiting a few seconds wakes the model safely'
                        : isZh
                          ? '强行打断当前轮次并立刻发送插话消息'
                          : 'Force-interrupt current turn and send steer immediately'
                    }
                  >
                    <ThunderboltOutlined />
                    <span>
                      {interruptingSteer
                        ? isZh ? '发送中…' : 'Sending…'
                        : confirmInterruptSteer
                          ? isZh ? '确认强行打断？（将终止后台）' : 'Confirm? (stops background)'
                          : isZh ? '立即发送' : 'Send now'}
                    </span>
                  </button>
                </div>
                {pendingSteers.map((st) => (
                  <div
                    key={st.id}
                    className={`${styles.acpChatQueueItem} ${styles.acpChatQueueItemSteer}`}
                    role="status"
                  >
                    <ThunderboltOutlined className={styles.acpChatQueueSteerIcon} />
                    <span className={styles.acpChatQueueText}>
                      {extractQueuedPreview(st.content, { image: t('chat.queueImage'), file: t('chat.queueFile') })}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {queuedMessages.length > 0 && (
              <div className={styles.acpChatQueue} aria-label={t('chat.queueAriaLabel')}>
                <div className={styles.acpChatQueueHeader}>
                  <span className={styles.acpChatQueueTitle}>
                    {isZh
                      ? `待发送队列 (${queuedMessages.length})`
                      : `Queued (${queuedMessages.length})`}
                  </span>
                  {queuePaused && (
                    <span className={styles.acpChatQueuePausedTag}>
                      {isZh ? '已暂停' : 'Paused'}
                    </span>
                  )}
                  <button
                    type="button"
                    className={styles.acpChatQueueModeBtn}
                    onClick={() =>
                      setQueueFlushMode(queueFlushMode === 'all' ? 'one-by-one' : 'all')
                    }
                    title={
                      isZh
                        ? '切换队列发送方式：合并发送 / 逐条发送'
                        : 'Switch queue flush mode: send all together / one by one'
                    }
                  >
                    {queueFlushMode === 'all'
                      ? isZh ? '合并发送' : 'Send all'
                      : isZh ? '逐条发送' : 'One by one'}
                  </button>
                  <span className={styles.acpChatQueueHint}>
                    {isZh ? 'Ctrl+Enter 全部转为插话' : 'Ctrl+Enter to steer all'}
                  </span>
                  {queuePaused && !isStreaming ? (
                    <button
                      type="button"
                      className={styles.acpChatQueueSteerAll}
                      onClick={resumeQueue}
                      title={isZh ? '继续发送队列中的消息' : 'Resume sending queued messages'}
                    >
                      <ThunderboltOutlined />
                      <span>{isZh ? '继续发送' : 'Resume'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={styles.acpChatQueueSteerAll}
                      onClick={handleSteerQueueBar}
                      title={t('composer.steer')}
                    >
                      <ThunderboltOutlined />
                      <span>{isZh ? '转为插话' : 'Steer all'}</span>
                    </button>
                  )}
                </div>
                {queuedMessages.map((q, idx) => (
                  <div key={q.id} className={styles.acpChatQueueItem}>
                    {queuedMessages.length > 1 && (
                      <span className={styles.acpChatQueueIdx}>#{idx + 1}</span>
                    )}
                    <span className={styles.acpChatQueueText}>
                      {extractQueuedPreview(q.content, { image: t('chat.queueImage'), file: t('chat.queueFile') })}
                    </span>
                    <button
                      type="button"
                      className={styles.acpChatQueueEdit}
                      aria-label={t('chat.editQueuedMessageAriaLabel')}
                      title={
                        isZh
                          ? '撤回此条及之后全部队列到输入框编辑'
                          : 'Withdraw this and subsequent queued messages to editor'
                      }
                      onClick={() => handleRecallQueuedFrom(q.id)}
                    >
                      <EditOutlined />
                    </button>
                    <button
                      type="button"
                      className={styles.acpChatQueueRemove}
                      aria-label={t('chat.dequeueMessageAriaLabel')}
                      title={t('chat.dequeueMessage')}
                      onClick={() => sessionId && dequeuePrompt(sessionId, q.id)}
                    >
                      <CloseOutlined />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {pendingPermissions.length > 0 && (
              <PermissionPrompt sessionId={sessionId} />
            )}
            <ElicitationPrompt sessionId={sessionId} />
            <ChatComposer
              sessionId={sessionId}
              value={composerValue}
              onChange={setComposerValue}
              onSend={handleComposerSend}
              onSteer={handleComposerSteer}
              steerTriggerRef={composerSteerRef}
              queuedCount={queuedMessages.length}
              onCancel={handleComposerCancel}
              isStreaming={isStreaming}
              allowSendWhileStreaming={true}
              disabled={!sessionId || agent?.status === 'disconnected'}
              placeholder={
                isSubagent
                  ? isZh
                    ? `给子代理${sessionTitle ? `「${sessionTitle}」` : ''}发送消息…`
                    : `Message subagent${sessionTitle ? ` "${sessionTitle}"` : ''}…`
                  : undefined
              }
              promptCapabilities={promptCapabilities}
              availableCommands={mergedCommands}
              workspaceCwd={workspaceCwd}
              toolbarLeft={
                <>
                  {isSubagent && (
                    <span
                      className={styles.acpChatSubagentTag}
                      title={
                        isZh
                          ? '当前直接向子代理发送消息，保留其独立上下文且不打断主会话'
                          : 'Messaging subagent directly without interrupting the parent session'
                      }
                    >
                      <RobotOutlined />
                      <span>{isZh ? '子代理' : 'Subagent'}</span>
                    </span>
                  )}
                  <SessionConfigPanel
                    sessionId={sessionId}
                    agentIdOverride={agent?.id ?? agentIdOverride}
                  />
                  {workspaceCwd && !isQuickChat && (
                    <button
                      type="button"
                      className={styles.acpChatFooterCwd}
                      onClick={() => void handleCopyCwd()}
                      title={isZh ? `工作目录：${workspaceCwd}（点击复制）` : `CWD: ${workspaceCwd} (click to copy)`}
                      aria-label={isZh ? `复制工作目录 ${workspaceCwd}` : `Copy CWD ${workspaceCwd}`}
                    >
                      <FolderOutlined className={styles.acpChatFooterCwdIcon} />
                      <span className={styles.acpChatFooterCwdText}>{workspaceCwd}</span>
                    </button>
                  )}
                </>
              }
              toolbarRight={<UsageBar sessionId={sessionId} />}
            />
          </>
        )}
      </div>
    </div>
    </FileNavigationProvider>
  );
}
