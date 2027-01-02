import React, {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
} from 'react';
import { useStore } from 'zustand/react';
import { useShallow } from 'zustand/react/shallow';
import {
  CheckCircleFilled,
  CheckCircleOutlined,
  CheckOutlined,
  ClearOutlined,
  CloseCircleFilled,
  CloseCircleOutlined,
  CloseOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ExportOutlined,
  FileTextOutlined,
  ForkOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SearchOutlined,
  ShareAltOutlined,
  SplitCellsOutlined,
  StopOutlined,
  SyncOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';
import {
  acpStore,
  loadSession as coreLoadSession,
  syncOrLoadSession as coreSyncOrLoadSession,
  sessionStore,
} from '@acp-components/core';
import type { PlanEntry, SessionId, SessionMeta, Subagent } from '@acp-components/core';
import { canHydrateSessionFromCache, hydrateSessionFromCache } from '../../utils/sessionCache';
import { useAcpContext } from '../../context/AcpContext';
import { PlatformContext } from '../../context/PlatformContext';
import type {
  HostSessionBackgroundTask,
  HostSessionRuntime,
  HostSessionShareSummary,
  HostSessionSubagent,
} from '../../context/PlatformContext';
import { useAcpStore } from '../../hooks/useAcpStore';
import {
  QUICK_CHAT_DRAFT_ID,
  clearQuickChatContextWithFeedback,
  isQuickChatSessionId,
  quickChatStore,
} from '../../hooks/useQuickChat';
import {
  DISPATCHER_DRAFT_ID,
  clearDispatcherContextWithFeedback,
  dispatcherStore,
  findManagedTaskBySessionId,
  isDispatcherSessionId,
} from '../../hooks/useDispatcher';
import { useFileViewer } from '../../hooks/useFileViewer';
import { sessionPrefsStore } from '../../hooks/useSessionPrefs';
import {
  extractCurrentTurnToolCalls,
  getCachedSessionRuntime,
  mergeSessionTasks,
  prefetchSessionRuntime,
  resolveSessionLocalTask,
  sessionActivityStore,
  setCachedSessionRuntime,
  type MergedSessionTask,
} from '../../hooks/useSessionActivity';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import {
  useSessionIsLoadingHistory,
  useSessionIsStreaming,
  useSessionMessages,
  useSessionPlan,
  useSessionTerminals,
} from '../../hooks/useSession';
import { useSessions } from '../../hooks/useSessions';
import { useI18n } from '../../i18n';
import { ChatView } from '../chat-view/ChatView';
import { clearSessionScrollStates } from '../chat-view/scrollAnchor';
import { exportFullSessionToMarkdown } from '../../utils/exportSession';
import { isDraftSessionId } from '../../utils/draftSessions';
import { buildPublicShareUrl } from '../../utils/shareSession';
import styles from './session-panes.module.scss';
import { SESSION_DRAG_MIME } from '../../constants';

// Maximum number of side-by-side panes. Beyond this the chat columns become
// too narrow to read; dragging or splitting at the cap swaps the active pane
// instead of adding a new column.
const MAX_PANES = 4;
// Maximum number of recently viewed session/subagent ChatView instances kept
// mounted per pane so switching back preserves native DOM scrollTop with zero
// flicker.
const MAX_KEEP_ALIVE_SLOTS = 6;
const SPLIT_PANES_STORAGE_KEY = 'acp:split-panes';

interface KeepAliveSlot {
  /** Stable React key: `'quick-chat'` for Quick Chat (shared across clears), otherwise `sessionId`. */
  slotKey: string;
  sessionId: SessionId;
  rootSessionId: SessionId;
  isSubagent: boolean;
  workspaceCwd: string | null;
  sessionTitle: string | null;
  agentId: string | null;
  /** Monotonic activation sequence used for LRU eviction without reordering DOM nodes. */
  lastActiveSeq: number;
}

interface KeepAliveState {
  slots: KeepAliveSlot[];
  seq: number;
}

function reconcileKeepAliveState(
  prev: KeepAliveState,
  active: Omit<KeepAliveSlot, 'lastActiveSeq'>,
  knownSessionIds: ReadonlySet<SessionId> | null,
): KeepAliveState {
  const prevSlots = prev.slots;
  let maxSeq = 0;
  for (const s of prevSlots) {
    if (s.lastActiveSeq > maxSeq) maxSeq = s.lastActiveSeq;
  }

  const shouldDropInactive = (slot: KeepAliveSlot): boolean => {
    if (slot.slotKey === active.slotKey) return false;
    // Unmount inactive non-Quick-Chat / non-Dispatcher local drafts immediately
    // so empty drafts auto-discard cleanly on leave.
    if (
      slot.slotKey !== 'quick-chat' &&
      slot.slotKey !== 'dispatcher' &&
      isDraftSessionId(slot.sessionId)
    ) {
      return true;
    }
    if (
      knownSessionIds &&
      knownSessionIds.size > 0 &&
      slot.slotKey !== 'quick-chat' &&
      slot.slotKey !== 'dispatcher' &&
      !knownSessionIds.has(slot.rootSessionId)
    ) {
      return true;
    }
    return false;
  };

  let needsDrop = false;
  for (const s of prevSlots) {
    if (shouldDropInactive(s)) {
      needsDrop = true;
      break;
    }
  }

  const existingIdx = prevSlots.findIndex((s) => s.slotKey === active.slotKey);
  if (existingIdx >= 0 && !needsDrop) {
    const existing = prevSlots[existingIdx];
    const isMostRecent = existing.lastActiveSeq === maxSeq && prevSlots.length > 0;
    const sameMeta =
      existing.sessionId === active.sessionId &&
      existing.rootSessionId === active.rootSessionId &&
      existing.isSubagent === active.isSubagent &&
      existing.workspaceCwd === active.workspaceCwd &&
      existing.sessionTitle === active.sessionTitle &&
      existing.agentId === active.agentId;
    if (isMostRecent && sameMeta) {
      return prev;
    }
  }

  const nextSeq = prev.seq + 1;
  // Keep every surviving slot in stable insertion order so React never moves
  // existing DOM nodes (reordering a DOM node resets its native scrollTop).
  const kept = needsDrop ? prevSlots.filter((s) => !shouldDropInactive(s)) : [...prevSlots];
  const keptIdx = kept.findIndex((s) => s.slotKey === active.slotKey);

  if (keptIdx >= 0) {
    const existing = kept[keptIdx];
    const keepSeq = existing.lastActiveSeq === maxSeq;
    kept[keptIdx] = {
      ...active,
      lastActiveSeq: keepSeq ? existing.lastActiveSeq : nextSeq,
    };
    return {
      slots: kept,
      seq: keepSeq ? prev.seq : nextSeq,
    };
  }

  while (kept.length >= MAX_KEEP_ALIVE_SLOTS) {
    let evictIdx = -1;
    let oldestSeq = Infinity;
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].lastActiveSeq < oldestSeq) {
        oldestSeq = kept[i].lastActiveSeq;
        evictIdx = i;
      }
    }
    if (evictIdx < 0) break;
    kept.splice(evictIdx, 1);
  }

  kept.push({ ...active, lastActiveSeq: nextSeq });
  return { slots: kept, seq: nextSeq };
}

// Drop target computed from the cursor position during a session drag:
// - kind 'gap'  -> insert a new pane at this index; paneIndex/side record
//   which pane and which half the cursor is over so the render layer can
//   tint that half as a directional cue.
// - kind 'pane' -> replace the session in this pane (only at the pane cap,
//   where there is no room to insert).
type DropTarget =
  | { kind: 'gap'; index: number; paneIndex: number; side: 'left' | 'right'; x: number }
  | { kind: 'pane'; index: number; x: number };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionPanesProps {
  /** Active session id from the store (driven by sidebar selection). */
  sessionId: SessionId | null;
  /** Override the file-open handler passed down to ChatView. */
  onNavigateFile?: (path: string, line?: number | null) => void;
  /** Extra ReactNode rendered in every pane header actions area. */
  headerExtras?: React.ReactNode;
}

// ---------------------------------------------------------------------------
// Split resize handle — multi-pane percentage-based drag.
//
// Unlike the 2-pane useResizable hook (pixel widths, left/right direction),
// this operates on an array of percentage widths and transfers width between
// the two adjacent panes on either side of the handle.
// ---------------------------------------------------------------------------

// True when two drop targets are visually identical (same kind, index, and
// for gaps the same pane half). Used to avoid setState churn on dragover; it
// must compare paneIndex/side too, because the same gap index can be reached
// from the right half of one pane or the left half of the next.
function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'pane' && b.kind === 'pane') return a.index === b.index;
  if (a.kind === 'gap' && b.kind === 'gap') {
    return a.index === b.index && a.paneIndex === b.paneIndex && a.side === b.side;
  }
  return false;
}

// Compute the drop target from the drag cursor X position. While the pane
// count is below the cap, dropping over a pane inserts a new pane beside it:
// the cursor's half (left/right of the pane center) decides whether the new
// pane is inserted before or after it, so the user never has to aim for an
// edge. At the pane cap there is no room to insert, so the drop instead
// targets the pane under the cursor for replacement. Returns the pixel
// position so the render layer can draw an insertion bar without recomputing.
function computeDropTarget(
  e: React.DragEvent,
  panes: readonly unknown[],
  widths: number[],
  container: HTMLDivElement | null,
): DropTarget | null {
  if (!container || panes.length === 0) return null;
  const rect = container.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const total = widths.reduce((a, b) => a + b, 0) || 100;
  // Pixel position of the right edge of each pane.
  const edges: number[] = [];
  let acc = 0;
  for (let i = 0; i < panes.length; i++) {
    acc += (widths[i] / total) * rect.width;
    edges.push(acc);
  }
  // At the pane cap a drop must replace a pane, never insert. Target the pane
  // the cursor is over (clamped to the last pane).
  if (panes.length >= MAX_PANES) {
    for (let i = 0; i < edges.length; i++) {
      if (x <= edges[i]) return { kind: 'pane', index: i, x: edges[i] };
    }
    return { kind: 'pane', index: panes.length - 1, x: rect.width };
  }
  // Below the cap, splitting is decided by which half of the pane the cursor
  // is in. Left half -> insert before (gap i, bar at the pane's left edge);
  // right half -> insert after (gap i+1, bar at the pane's right edge). At a
  // pane boundary the right half of one pane and the left half of the next
  // both resolve to the same gap, so there is no dead band between panes.
  for (let i = 0; i < edges.length; i++) {
    if (x <= edges[i]) {
      const leftEdge = i === 0 ? 0 : edges[i - 1];
      const center = (leftEdge + edges[i]) / 2;
      const side: 'left' | 'right' = x < center ? 'left' : 'right';
      return {
        kind: 'gap',
        index: side === 'left' ? i : i + 1,
        paneIndex: i,
        side,
        x: side === 'left' ? leftEdge : edges[i],
      };
    }
  }
  // Cursor is past the last pane's right edge (e.g. trailing padding): append.
  return {
    kind: 'gap',
    index: panes.length,
    paneIndex: panes.length - 1,
    side: 'right',
    x: rect.width,
  };
}

interface SplitHandleProps {
  index: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
  widthsRef: React.RefObject<number[]>;
  onResize: (next: number[]) => void;
  ariaLabel: string;
}

function computeWidths(
  startWidths: number[],
  index: number,
  deltaPct: number,
  minPct: number,
): number[] {
  const next = [...startWidths];
  let left = startWidths[index] + deltaPct;
  let right = startWidths[index + 1] - deltaPct;
  if (left < minPct) {
    right -= minPct - left;
    left = minPct;
  }
  if (right < minPct) {
    left -= minPct - right;
    right = minPct;
  }
  next[index] = left;
  next[index + 1] = right;
  return next;
}

function SplitResizeHandle({
  index,
  containerRef,
  widthsRef,
  onResize,
  ariaLabel,
}: SplitHandleProps) {
  const [isResizing, setIsResizing] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragCleanupRef.current?.();

      const startX = e.clientX;
      const containerEl = containerRef.current;
      const containerWidth = containerEl?.getBoundingClientRect().width ?? 1;
      const startWidths = [...widthsRef.current];
      const minPct = 15;

      setIsResizing(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      document.body.classList.add('acp-resizing');

      const handleMove = (ev: PointerEvent) => {
        const deltaPct = ((ev.clientX - startX) / containerWidth) * 100;
        onResize(computeWidths(startWidths, index, deltaPct, minPct));
      };

      const cleanup = () => {
        dragCleanupRef.current = null;
        setIsResizing(false);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.body.classList.remove('acp-resizing');
        document.removeEventListener('pointermove', handleMove);
        document.removeEventListener('pointerup', cleanup);
        document.removeEventListener('pointercancel', cleanup);
      };

      dragCleanupRef.current = cleanup;
      document.addEventListener('pointermove', handleMove);
      document.addEventListener('pointerup', cleanup);
      document.addEventListener('pointercancel', cleanup);
    },
    [index, containerRef, widthsRef, onResize],
  );

  return (
    <div
      className={`${styles.acpSplitHandle}${isResizing ? ` ${styles.acpSplitHandleActive}` : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      tabIndex={0}
      onPointerDown={onPointerDown}
    >
      <span className={styles.acpSplitHandleLine} aria-hidden="true" />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pane — a single chat column (unified for single-pane and multi-pane).
// ---------------------------------------------------------------------------

interface PaneProps {
  paneId: string;
  sessionId: SessionId;
  knownSessionIds: ReadonlySet<SessionId> | null;
  index: number;
  isActive: boolean;
  widthPct: number;
  onSplit: (index: number) => void;
  canSplit: boolean;
  onClose: (index: number) => void;
  onFocus: (index: number) => void;
  onNavigateFile?: (path: string, line?: number | null) => void;
  extras?: React.ReactNode;
  canClose: boolean;
  isDropTarget: boolean;
  // 'left'/'right' when a gap drop tints this pane's corresponding half as a
  // directional cue; null otherwise (no gap target over this pane).
  dropSide?: 'left' | 'right' | null;
}

type HeaderPopoverState =
  | { kind: 'plan' }
  | { kind: 'tasks' }
  | { kind: 'shares' }
  | { kind: 'subagents'; level: number };

interface MergedSubagentItem {
  sessionId: string;
  label: string;
  typeName?: string;
  running: boolean;
  createdAt?: string;
  logPath?: string;
}

function mergeSubagentLevel(
  hostList: HostSessionSubagent[] | undefined,
  nativeMap: Map<string, Subagent> | null | undefined,
): MergedSubagentItem[] {
  const map = new Map<string, MergedSubagentItem>();
  for (const sub of hostList ?? []) {
    map.set(sub.sessionId, {
      sessionId: sub.sessionId,
      label: sub.role || sub.typeName || sub.sessionId.slice(0, 8),
      typeName: sub.typeName,
      running: sub.status === 'running',
      createdAt: sub.createdAt,
      logPath: sub.logPath,
    });
  }
  if (nativeMap) {
    for (const sub of nativeMap.values()) {
      const running = sub.state?.state === 'running' || sub.state?.state === 'requires_action';
      const existing = map.get(sub.sessionId);
      map.set(sub.sessionId, {
        sessionId: sub.sessionId,
        label: sub.title || existing?.label || sub.sessionId.slice(0, 8),
        typeName: existing?.typeName,
        running: running || existing?.running || false,
        createdAt: existing?.createdAt,
        logPath: existing?.logPath,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const ta = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
    const tb = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    if (Number.isNaN(ta) !== Number.isNaN(tb)) {
      return Number.isNaN(ta) ? -1 : 1;
    }
    return 0;
  });
}

type MergedTaskItem = MergedSessionTask;

const EMPTY_PLAN: PlanEntry[] = [];

function formatShortTime(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function renderPlanEntryIcon(status: string): React.ReactNode {
  switch (status) {
    case 'in_progress':
      return <SyncOutlined spin />;
    case 'completed':
      return <CheckCircleFilled />;
    case 'failed':
      return <CloseCircleFilled />;
    case 'skipped':
      return <MinusCircleOutlined />;
    default:
      return <CheckCircleOutlined />;
  }
}

const EMPTY_SUBAGENT_PATH: string[] = [];
const EMPTY_HOST_SUBAGENTS: Record<string, HostSessionSubagent[]> = {};
const EMPTY_HOST_TASKS: HostSessionBackgroundTask[] = [];

const Pane = memo(function Pane({
  paneId,
  sessionId,
  knownSessionIds,
  index,
  isActive,
  widthPct,
  onSplit,
  canSplit,
  onClose,
  onFocus,
  onNavigateFile,
  extras,
  canClose,
  isDropTarget,
  dropSide,
}: PaneProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n.language?.startsWith('zh');
  const { getClient } = useAcpContext();
  const platform = useContext(PlatformContext);
  const { openFile: openFileAction } = useFileViewer();
  const navigateFile = onNavigateFile ?? openFileAction;
  const { forkSession, setActiveSession } = useSessions();
  const [isForking, setIsForking] = useState(false);
  const [subagentPath, setSubagentPath] = useState<string[]>([]);
  const [openPopover, setOpenPopover] = useState<HeaderPopoverState | null>(null);
  const [shareSelectMode, setShareSelectMode] = useState(false);
  const [editingShareId, setEditingShareId] = useState<string | null>(null);
  const [sessionShares, setSessionShares] = useState<HostSessionShareSummary[]>([]);
  const [copiedHeaderShareId, setCopiedHeaderShareId] = useState<string | null>(null);
  const [deletingHeaderShareId, setDeletingHeaderShareId] = useState<string | null>(null);
  const [expandedTaskTailId, setExpandedTaskTailId] = useState<string | null>(null);
  const [confirmKillTaskId, setConfirmKillTaskId] = useState<string | null>(null);
  const [killingTaskIds, setKillingTaskIds] = useState<Set<string>>(() => new Set());
  const confirmKillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [confirmDismissSubId, setConfirmDismissSubId] = useState<string | null>(null);
  const [dismissingSubIds, setDismissingSubIds] = useState<Set<string>>(() => new Set());
  const confirmDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hostSubagentsByParent, setHostSubagentsByParent] = useState<
    Record<string, HostSessionSubagent[]>
  >({});
  const [hostTasksBySession, setHostTasksBySession] = useState<
    Record<string, HostSessionBackgroundTask[]>
  >({});
  const runtimeSigBySessionRef = useRef<Record<string, string>>({});
  const loadedWhileRunningRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const headerRef = useRef<HTMLDivElement>(null);

  // Synchronously swap per-session UI state during render when the pane switches
  // root sessions so render-phase derivations and effects never observe the
  // previous session's subagentPath or host runtime under the new sessionId.
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  const sessionSwitched = prevSessionId !== sessionId;
  if (sessionSwitched) {
    setPrevSessionId(sessionId);
    setSubagentPath([]);
    setOpenPopover(null);
    setShareSelectMode(false);
    setEditingShareId(null);
    setSessionShares([]);
    setExpandedTaskTailId(null);
    setConfirmKillTaskId(null);
    setKillingTaskIds(new Set());
    setConfirmDismissSubId(null);
    setDismissingSubIds(new Set());
    setHostSubagentsByParent({});
    setHostTasksBySession({});
  }
  const effectiveSubagentPath = sessionSwitched ? EMPTY_SUBAGENT_PATH : subagentPath;
  const effectiveHostSubagentsByParent = sessionSwitched
    ? EMPTY_HOST_SUBAGENTS
    : hostSubagentsByParent;

  const chainParents = useMemo(
    () => [sessionId, ...effectiveSubagentPath],
    [sessionId, effectiveSubagentPath],
  );
  const viewedSessionId = effectiveSubagentPath[effectiveSubagentPath.length - 1] ?? sessionId;
  const viewedSessionIdRef = useRef(viewedSessionId);
  viewedSessionIdRef.current = viewedSessionId;
  const handleExitShareMode = useCallback(() => {
    setShareSelectMode(false);
    setEditingShareId(null);
  }, []);
  const handleSessionSharesChange = useCallback(
    (targetSid: SessionId, shares: HostSessionShareSummary[]) => {
      if (targetSid === viewedSessionIdRef.current) {
        setSessionShares(shares);
      }
    },
    [],
  );
  useEffect(() => {
    setShareSelectMode(false);
    setEditingShareId(null);
    if (!platform?.shares) {
      setSessionShares([]);
      return;
    }
    let cancelled = false;
    setSessionShares([]);
    void platform.shares
      .list(viewedSessionId)
      .then((list) => {
        if (!cancelled) setSessionShares(list);
      })
      .catch(() => {
        if (!cancelled) setSessionShares([]);
      });
    return () => {
      cancelled = true;
    };
  }, [viewedSessionId, platform]);

  const handleCopyHeaderShare = useCallback(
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
        setCopiedHeaderShareId(shareId);
        showToast({ kind: 'success', message: isZh ? '分享链接已复制' : 'Share link copied' });
        window.setTimeout(() => {
          setCopiedHeaderShareId((cur) => (cur === shareId ? null : cur));
        }, 2000);
      } catch {
        showToast({ kind: 'error', message: isZh ? '复制失败，请手动复制' : 'Copy failed' });
      }
    },
    [platform, isZh],
  );

  const handleDeleteHeaderShare = useCallback(
    async (shareId: string) => {
      if (!platform?.shares || deletingHeaderShareId) return;
      setDeletingHeaderShareId(shareId);
      try {
        await platform.shares.remove(shareId);
        setSessionShares((prev) => {
          const next = prev.filter((s) => s.shareId !== shareId);
          if (next.length === 0) {
            setOpenPopover((cur) => (cur?.kind === 'shares' ? null : cur));
          }
          return next;
        });
        if (editingShareId === shareId) {
          setEditingShareId(null);
        }
        showToast({ kind: 'info', message: isZh ? '已撤销分享链接' : 'Share link revoked' });
      } catch (err) {
        showToast({
          kind: 'error',
          message:
            err instanceof Error ? err.message : isZh ? '撤销分享失败' : 'Failed to delete share',
        });
      } finally {
        setDeletingHeaderShareId(null);
      }
    },
    [platform, deletingHeaderShareId, editingShareId, isZh],
  );
  const cachedViewedTasks = getCachedSessionRuntime(viewedSessionId)?.tasks;
  const effectiveHostTasks = sessionSwitched
    ? (cachedViewedTasks ?? EMPTY_HOST_TASKS)
    : (hostTasksBySession[viewedSessionId] ?? cachedViewedTasks ?? EMPTY_HOST_TASKS);

  const isLoadingHistory = useSessionIsLoadingHistory(sessionId);
  const isViewedLoadingHistory = useSessionIsLoadingHistory(viewedSessionId);
  const rawPlan = useSessionPlan(viewedSessionId);
  const viewedMessages = useSessionMessages(viewedSessionId);
  const viewedHostActivity = sessionActivityStore((s) => s.bySession[viewedSessionId]);
  const terminals = useSessionTerminals(viewedSessionId);
  const nativeSubagentMaps = useStore(
    sessionStore,
    useShallow((s) => chainParents.map((pid) => s.sessions.get(pid)?.subagents ?? null)),
  );
  const isStreaming = useSessionIsStreaming(sessionId);
  const isViewedStreaming = useSessionIsStreaming(viewedSessionId);

  const customTitle = sessionPrefsStore((s) => s.titles[sessionId] ?? null);
  const quickChatSegments = quickChatStore((s) => s.segments);
  const quickChatClearing = quickChatStore((s) => s.clearing);
  const isQuickChat = isQuickChatSessionId(sessionId, quickChatSegments);
  const dispatcherSegments = dispatcherStore((s) => s.segments);
  const dispatcherClearing = dispatcherStore((s) => s.clearing);
  const dispatcherTasks = dispatcherStore((s) => s.tasks);
  const isDispatcher = isDispatcherSessionId(sessionId, dispatcherSegments);
  const managedTask = findManagedTaskBySessionId(sessionId, dispatcherTasks);
  const { sessionTitle: rawSessionTitle, supportsFork, agentId, workspaceCwd } = useAcpStore(
    useShallow((s) => {
      for (const [cwd, ws] of s.workspaces) {
        const meta = ws.sessions.get(sessionId);
        if (meta) {
          return {
            sessionTitle: meta.title ?? null,
            supportsFork: !!s.agents.get(meta.agentId)?.capabilities?.sessionCapabilities?.fork,
            agentId: meta.agentId,
            workspaceCwd: cwd,
          };
        }
      }
      return { sessionTitle: null, supportsFork: false, agentId: null, workspaceCwd: null };
    }),
  );
  const sessionTitle = isQuickChat
    ? isZh
      ? '临时会话'
      : 'Quick Chat'
    : isDispatcher
      ? isZh
        ? '总控台'
        : 'Dispatcher'
      : managedTask?.title || customTitle || rawSessionTitle;

  // Reset per-session mutable refs when switching parent sessions.
  useEffect(() => {
    runtimeSigBySessionRef.current = {};
    loadedWhileRunningRef.current.clear();
    prevActiveLeafRunningRef.current = { rootSessionId: sessionId, id: null, running: false };
  }, [sessionId]);

  // Reset transient per-task card states when switching between main agent and subagents.
  useEffect(() => {
    setExpandedTaskTailId(null);
    setConfirmKillTaskId(null);
  }, [viewedSessionId]);

  // Dismiss header popovers on outside click, Escape, or workbench view switch.
  useEffect(() => {
    if (!openPopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setOpenPopover(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && isActive) {
        e.preventDefault();
        setOpenPopover(null);
      }
    };
    const handleViewChange = () => setOpenPopover(null);
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('acp:view-change', handleViewChange);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('acp:view-change', handleViewChange);
    };
  }, [openPopover, isActive]);

  const applyHostRuntime = useCallback((targetId: string, info: HostSessionRuntime) => {
    setCachedSessionRuntime(targetId, info);
    const nextSubagents = info.subagents ?? [];
    const nextTasks = info.tasks ?? [];
    if (targetId === sessionIdRef.current) {
      sessionActivityStore.getState().setSessionActivity(targetId, {
        runningTasks: nextTasks.filter((t) => t.status === 'running').length,
        runningSubagents: nextSubagents.filter((s) => s.status === 'running').length,
        activePrompt: Boolean(info.activePrompt),
      });
    }
    if (info.usage && info.usage.used > 0) {
      const curUsage = sessionStore.getState().sessions.get(targetId)?.usage;
      if (!curUsage || curUsage.used !== info.usage.used || curUsage.size !== info.usage.size) {
        sessionStore.getState().setUsage(targetId, {
          used: info.usage.used,
          size: info.usage.size,
          cost: curUsage?.cost,
        });
      }
    }
    const sig = JSON.stringify({ subagents: nextSubagents, tasks: nextTasks });
    if (sig !== runtimeSigBySessionRef.current[targetId]) {
      runtimeSigBySessionRef.current[targetId] = sig;
      setHostSubagentsByParent((prev) => ({ ...prev, [targetId]: nextSubagents }));
      setHostTasksBySession((prev) => ({ ...prev, [targetId]: nextTasks }));
    }
  }, []);

  // Event-driven runtime inspector fetch for the root session (subagents + background tasks).
  // Runs in parallel with history replay (never blocked by `isLoadingHistory`) and
  // reuses in-flight prefetches started by `selectSession` so header chips render
  // without lagging behind the conversation area.
  const runtimeRevision = sessionActivityStore((s) => s.runtimeRevisions[sessionId] ?? 0);

  useEffect(() => {
    if (openPopover?.kind === 'tasks') {
      sessionActivityStore.getState().bumpRuntimeRevision(viewedSessionId);
    } else if (openPopover?.kind === 'subagents') {
      const targetParentId = chainParents[openPopover.level] ?? sessionId;
      sessionActivityStore.getState().bumpRuntimeRevision(targetParentId);
    }
  }, [openPopover, viewedSessionId, chainParents, sessionId]);

  useEffect(() => {
    const inspector = platform?.sessionInspector;
    if (!inspector) return;
    let cancelled = false;
    void prefetchSessionRuntime(inspector, sessionId, { force: runtimeRevision > 0 }).then(
      (info) => {
        if (!cancelled && info) applyHostRuntime(sessionId, info);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    platform?.sessionInspector,
    sessionId,
    isStreaming,
    runtimeRevision,
    applyHostRuntime,
  ]);

  // On-demand SSE live log tailing ONLY while the Tasks popover is open and
  // at least one host background task for the viewed agent session is running.
  const runningHostTaskIdsKey = useMemo(
    () =>
      effectiveHostTasks
        .filter((t) => t.status === 'running')
        .map((t) => t.taskId)
        .join(','),
    [effectiveHostTasks],
  );

  useEffect(() => {
    const subscribe = platform?.sessionInspector?.subscribeTaskTails;
    if (openPopover?.kind !== 'tasks' || !subscribe || !runningHostTaskIdsKey) {
      return;
    }
    const targetSessionId = viewedSessionId;
    const ids = runningHostTaskIdsKey.split(',').filter(Boolean);
    return subscribe(targetSessionId, ids, (tails) => {
      setHostTasksBySession((prev) => {
        const cur = prev[targetSessionId] ?? getCachedSessionRuntime(targetSessionId)?.tasks;
        if (!cur) return prev;
        let changed = false;
        const next = cur.map((ht) => {
          const nextTail = tails[ht.taskId];
          if (nextTail !== undefined && nextTail !== ht.tail) {
            changed = true;
            return { ...ht, tail: nextTail };
          }
          return ht;
        });
        if (!changed) return prev;
        const cached = getCachedSessionRuntime(targetSessionId);
        if (cached) setCachedSessionRuntime(targetSessionId, { ...cached, tasks: next });
        return { ...prev, [targetSessionId]: next };
      });
    });
  }, [
    platform?.sessionInspector?.subscribeTaskTails,
    openPopover?.kind,
    viewedSessionId,
    runningHostTaskIdsKey,
  ]);

  const subagentLevels = useMemo(() => {
    return chainParents.map((parentId, level) => {
      const hostList =
        effectiveHostSubagentsByParent[parentId] ?? getCachedSessionRuntime(parentId)?.subagents;
      const items = mergeSubagentLevel(
        hostList,
        isLoadingHistory ? null : nativeSubagentMaps[level],
      );
      const selectedId = effectiveSubagentPath[level] ?? null;
      const selectedItem = selectedId
        ? items.find((item) => item.sessionId === selectedId) ?? {
            sessionId: selectedId,
            label: selectedId.slice(0, 8),
            running: false,
          }
        : null;
      const runningCount = items.filter((item) => item.running).length;
      return { level, parentId, items, selectedId, selectedItem, runningCount };
    });
  }, [
    isLoadingHistory,
    chainParents,
    effectiveHostSubagentsByParent,
    nativeSubagentMaps,
    effectiveSubagentPath,
  ]);

  // Inspect nested subagents on demand & on WS activity revision bumps (zero timer polling).
  const activeLeafSubagentId = effectiveSubagentPath[effectiveSubagentPath.length - 1] ?? null;
  const activeLeafParentSubagentId =
    effectiveSubagentPath.length >= 2
      ? effectiveSubagentPath[effectiveSubagentPath.length - 2]
      : null;
  const activeLeafSubagentRunning = useMemo(() => {
    if (!activeLeafSubagentId) return false;
    const parentLevel = subagentLevels[effectiveSubagentPath.length - 1];
    return parentLevel?.selectedItem?.running ?? false;
  }, [activeLeafSubagentId, subagentLevels, effectiveSubagentPath.length]);
  const nestedRuntimeRevision = sessionActivityStore(
    (s) =>
      (s.runtimeRevisions[sessionId] ?? 0) +
      (activeLeafSubagentId ? s.runtimeRevisions[activeLeafSubagentId] ?? 0 : 0) +
      (activeLeafParentSubagentId ? s.runtimeRevisions[activeLeafParentSubagentId] ?? 0 : 0),
  );

  useEffect(() => {
    const inspector = platform?.sessionInspector;
    if (!inspector || !activeLeafSubagentId) return;
    let cancelled = false;
    const refreshParent = Boolean(activeLeafParentSubagentId && activeLeafSubagentRunning);
    const fetchRuntimeFor = async (targetId: string) => {
      const info = await prefetchSessionRuntime(inspector, targetId, {
        force: nestedRuntimeRevision > 0,
      });
      if (!cancelled && info) applyHostRuntime(targetId, info);
    };
    const targets =
      refreshParent && activeLeafParentSubagentId
        ? [activeLeafSubagentId, activeLeafParentSubagentId]
        : [activeLeafSubagentId];
    void Promise.all(targets.map((targetId) => fetchRuntimeFor(targetId)));
    return () => {
      cancelled = true;
    };
  }, [
    platform?.sessionInspector,
    activeLeafSubagentId,
    activeLeafParentSubagentId,
    activeLeafSubagentRunning,
    isViewedStreaming,
    nestedRuntimeRevision,
    applyHostRuntime,
  ]);

  // Suppress transient ACP-replayed plan/tool calls while history replays,
  // while keeping authoritative host tasks visible immediately without lag.
  const plan = isViewedLoadingHistory ? EMPTY_PLAN : rawPlan;
  const planCompletedCount = useMemo(
    () => plan.filter((e) => e.status === 'completed').length,
    [plan],
  );
  const planInProgressCount = useMemo(
    () => plan.filter((e) => e.status === 'in_progress').length,
    [plan],
  );
  const planFailedCount = useMemo(
    () => plan.filter((e) => e.status === 'failed').length,
    [plan],
  );

  const hasHostInspector = Boolean(platform?.sessionInspector);
  const isViewedTurnActive =
    isViewedStreaming || Boolean(viewedHostActivity?.activePrompt) || activeLeafSubagentRunning;
  const includeLocalRunning = !isViewedLoadingHistory && (!hasHostInspector || isViewedTurnActive);
  const currentTurnToolCalls = useMemo(
    () => (includeLocalRunning ? extractCurrentTurnToolCalls(viewedMessages) : []),
    [includeLocalRunning, viewedMessages],
  );

  const taskItems = useMemo<MergedTaskItem[]>(() => {
    return mergeSessionTasks(
      currentTurnToolCalls,
      includeLocalRunning ? terminals : [],
      effectiveHostTasks,
      isZh ? '执行命令' : 'Running command',
    );
  }, [currentTurnToolCalls, includeLocalRunning, terminals, effectiveHostTasks, isZh]);

  const runningTaskCount = useMemo(
    () => taskItems.filter((item) => item.status === 'running').length,
    [taskItems],
  );

  // Auto-refresh an open subagent transcript when it transitions from running -> completed.
  const prevActiveLeafRunningRef = useRef<{
    rootSessionId: string;
    id: string | null;
    running: boolean;
  }>({
    rootSessionId: sessionId,
    id: null,
    running: false,
  });

  useEffect(() => {
    if (isLoadingHistory) return;
    const prev = prevActiveLeafRunningRef.current;
    prevActiveLeafRunningRef.current = {
      rootSessionId: sessionId,
      id: activeLeafSubagentId,
      running: activeLeafSubagentRunning,
    };
    if (
      activeLeafSubagentId &&
      prev.rootSessionId === sessionId &&
      prev.id === activeLeafSubagentId &&
      prev.running &&
      !activeLeafSubagentRunning &&
      agentId &&
      workspaceCwd
    ) {
      const client = getClient(agentId);
      const isDirectStreaming =
        sessionStore.getState().sessions.get(activeLeafSubagentId)?.isStreaming ?? false;
      if (client && !isDirectStreaming) {
        loadedWhileRunningRef.current.delete(activeLeafSubagentId);
        void coreLoadSession(client, activeLeafSubagentId, workspaceCwd).catch(() => {});
      }
    }
  }, [
    sessionId,
    isLoadingHistory,
    activeLeafSubagentId,
    activeLeafSubagentRunning,
    agentId,
    workspaceCwd,
    getClient,
  ]);

  const togglePopover = useCallback((next: HeaderPopoverState, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenPopover((prev) => {
      if (!prev) return next;
      if (prev.kind !== next.kind) return next;
      if (prev.kind === 'subagents' && next.kind === 'subagents') {
        return prev.level === next.level ? null : next;
      }
      return null;
    });
  }, []);

  const handleKillTask = useCallback(
    async (task: MergedTaskItem) => {
      const killFn = platform?.sessionInspector?.killTask;
      if (!killFn) return;
      const capturedRootSessionId = sessionId;
      const capturedSessionId = viewedSessionId;
      if (confirmKillTaskId !== task.id) {
        setConfirmKillTaskId(task.id);
        if (confirmKillTimerRef.current) clearTimeout(confirmKillTimerRef.current);
        confirmKillTimerRef.current = setTimeout(() => {
          setConfirmKillTaskId((cur) => (cur === task.id ? null : cur));
        }, 3500);
        return;
      }
      if (confirmKillTimerRef.current) {
        clearTimeout(confirmKillTimerRef.current);
        confirmKillTimerRef.current = null;
      }
      setConfirmKillTaskId(null);
      setKillingTaskIds((prev) => new Set(prev).add(task.id));
      try {
        const res = await killFn(capturedSessionId, task.shortId ?? task.id, task.commandLine);
        if (res && res.ok === false) {
          showToast({
            kind: 'warning',
            message: res.message || (isZh ? '未找到可终止的后台任务进程' : 'Task process not found or already exited'),
          });
        } else {
          const resolvedStatus: 'completed' | 'cancelled' =
            res?.status ?? (res?.alreadyExited ? 'completed' : 'cancelled');
          const nowIso = new Date().toISOString();
          const normTargetCmd = (task.commandLine ?? '').replace(/\s+/g, ' ').trim();
          const matchesKilled = (ht: HostSessionBackgroundTask): boolean => {
            const idHit = ht.taskId === task.id || (Boolean(task.shortId) && ht.taskId === task.shortId);
            const cmdHit =
              ht.status === 'running' &&
              Boolean(normTargetCmd) &&
              (ht.commandLine ?? '').replace(/\s+/g, ' ').trim() === normTargetCmd;
            return idHit || cmdHit;
          };
          if (sessionIdRef.current === capturedRootSessionId) {
            setHostTasksBySession((prev) => {
              const cur = prev[capturedSessionId] ?? getCachedSessionRuntime(capturedSessionId)?.tasks;
              if (!cur) return prev;
              const nextTasks = cur.map((ht) =>
                matchesKilled(ht)
                  ? { ...ht, status: resolvedStatus, completedAt: ht.completedAt ?? nowIso }
                  : ht,
              );
              const cached = getCachedSessionRuntime(capturedSessionId);
              if (cached) setCachedSessionRuntime(capturedSessionId, { ...cached, tasks: nextTasks });
              return {
                ...prev,
                [capturedSessionId]: nextTasks,
              };
            });
            delete runtimeSigBySessionRef.current[capturedSessionId];
          }
          resolveSessionLocalTask(capturedSessionId, [task.id, task.shortId], task.commandLine, resolvedStatus);
          const prevAct = sessionActivityStore.getState().bySession[capturedSessionId];
          if (prevAct || capturedSessionId === capturedRootSessionId) {
            sessionActivityStore.getState().setSessionActivity(capturedSessionId, {
              runningTasks: Math.max(0, (prevAct?.runningTasks ?? 1) - 1),
              runningSubagents: prevAct?.runningSubagents ?? 0,
              activePrompt: Boolean(prevAct?.activePrompt),
              ...(prevAct?.pendingPermission ? { pendingPermission: true } : {}),
            });
          }
          sessionActivityStore.getState().bumpRuntimeRevision(capturedSessionId);
          if (capturedSessionId !== capturedRootSessionId) {
            sessionActivityStore.getState().bumpRuntimeRevision(capturedRootSessionId);
          }
          showToast({
            kind: res?.alreadyExited ? 'info' : 'success',
            message: res?.alreadyExited
              ? isZh
                ? '进程已不存在，已将该任务更新为已退出'
                : 'Process already exited; task marked as completed'
              : isZh
                ? '已终止后台任务'
                : 'Background task terminated',
          });
        }
        try {
          const refreshed = await platform?.sessionInspector?.getRuntime(capturedSessionId);
          if (refreshed?.tasks) {
            if (sessionIdRef.current === capturedRootSessionId) {
              applyHostRuntime(capturedSessionId, refreshed);
            } else if (capturedSessionId === capturedRootSessionId) {
              sessionActivityStore.getState().setSessionActivity(capturedSessionId, {
                runningTasks: refreshed.tasks.filter((t) => t.status === 'running').length,
                runningSubagents: (refreshed.subagents ?? []).filter((s) => s.status === 'running').length,
                activePrompt: Boolean(refreshed.activePrompt),
              });
            }
          }
        } catch {
          // Non-fatal: optimistic update already applied
        }
      } catch (err) {
        console.error('Failed to kill background task:', err);
        showToast({
          kind: 'error',
          message: isZh ? '终止后台任务失败' : 'Failed to kill background task',
        });
      } finally {
        if (sessionIdRef.current === capturedRootSessionId) {
          setKillingTaskIds((prev) => {
            const next = new Set(prev);
            next.delete(task.id);
            return next;
          });
        }
      }
    },
    [platform?.sessionInspector, sessionId, viewedSessionId, confirmKillTaskId, isZh, applyHostRuntime],
  );

  const handleDismissSubagent = useCallback(
    async (parentId: string, sub: MergedSubagentItem) => {
      const dismissFn = platform?.sessionInspector?.dismissSubagent;
      if (!dismissFn) return;
      const capturedRootSessionId = sessionId;
      if (confirmDismissSubId !== sub.sessionId) {
        setConfirmDismissSubId(sub.sessionId);
        if (confirmDismissTimerRef.current) clearTimeout(confirmDismissTimerRef.current);
        confirmDismissTimerRef.current = setTimeout(() => {
          setConfirmDismissSubId((cur) => (cur === sub.sessionId ? null : cur));
        }, 3500);
        return;
      }
      if (confirmDismissTimerRef.current) {
        clearTimeout(confirmDismissTimerRef.current);
        confirmDismissTimerRef.current = null;
      }
      setConfirmDismissSubId(null);
      setDismissingSubIds((prev) => new Set(prev).add(sub.sessionId));
      try {
        const res = await dismissFn(parentId, sub.sessionId);
        if (res && res.ok === false) {
          showToast({
            kind: 'warning',
            message:
              res.message ||
              (isZh ? '未能标记该子代理为已结束' : 'Failed to dismiss running subagent'),
          });
        } else {
          if (sessionIdRef.current === capturedRootSessionId) {
            setHostSubagentsByParent((prev) => {
              const list = prev[parentId] ?? getCachedSessionRuntime(parentId)?.subagents;
              if (!list) return prev;
              const nextList = list.map((item) =>
                item.sessionId === sub.sessionId
                  ? { ...item, status: 'completed' as const }
                  : item,
              );
              const cached = getCachedSessionRuntime(parentId);
              if (cached) setCachedSessionRuntime(parentId, { ...cached, subagents: nextList });
              return {
                ...prev,
                [parentId]: nextList,
              };
            });
            delete runtimeSigBySessionRef.current[parentId];
          }
          // Also mark native ACP subagent entry idle so merged status updates immediately.
          const nativeSub = sessionStore
            .getState()
            .sessions.get(parentId)
            ?.subagents.get(sub.sessionId);
          if (nativeSub && (nativeSub.state?.state === 'running' || nativeSub.state?.state === 'requires_action')) {
            sessionStore.getState().updateSubagent(parentId, {
              ...nativeSub,
              state: { state: 'idle' },
            });
          }
          if (parentId === capturedRootSessionId) {
            const prevAct = sessionActivityStore.getState().bySession[capturedRootSessionId];
            sessionActivityStore.getState().setSessionActivity(capturedRootSessionId, {
              runningTasks: prevAct?.runningTasks ?? 0,
              runningSubagents: Math.max(0, (prevAct?.runningSubagents ?? 1) - 1),
              activePrompt: Boolean(prevAct?.activePrompt),
            });
            sessionActivityStore.getState().bumpRuntimeRevision(capturedRootSessionId);
          }
          showToast({
            kind: 'success',
            message: res?.message || (isZh ? '已将子代理标记为已结束' : 'Marked subagent as exited'),
          });
        }
      } catch (err) {
        console.error('Failed to dismiss subagent:', err);
        showToast({
          kind: 'error',
          message: isZh ? '标记子代理结束失败' : 'Failed to dismiss subagent',
        });
      } finally {
        if (sessionIdRef.current === capturedRootSessionId) {
          setDismissingSubIds((prev) => {
            const next = new Set(prev);
            next.delete(sub.sessionId);
            return next;
          });
        }
      }
    },
    [platform?.sessionInspector, sessionId, confirmDismissSubId, isZh],
  );

  useEffect(() => {
    return () => {
      if (confirmKillTimerRef.current) {
        clearTimeout(confirmKillTimerRef.current);
      }
      if (confirmDismissTimerRef.current) {
        clearTimeout(confirmDismissTimerRef.current);
      }
    };
  }, []);

  const handleRefreshSubagent = useCallback(
    async (subSessionId: string, isRunning: boolean) => {
      sessionActivityStore.getState().bumpRuntimeRevision(subSessionId);
      if (!agentId || !workspaceCwd) return;
      const client = getClient(agentId);
      if (!client) return;
      if (isRunning) {
        loadedWhileRunningRef.current.add(subSessionId);
      } else {
        loadedWhileRunningRef.current.delete(subSessionId);
      }
      try {
        await coreLoadSession(client, subSessionId, workspaceCwd);
      } catch (err) {
        console.error('Failed to reload subagent session:', err);
      }
    },
    [agentId, workspaceCwd, getClient],
  );

  const handleSelectSubagent = useCallback(
    async (level: number, subSessionId: string | null) => {
      setOpenPopover(null);
      if (!subSessionId) {
        setSubagentPath((prev) => prev.slice(0, level));
        return;
      }
      setSubagentPath((prev) => [...prev.slice(0, level), subSessionId]);
      const isRunning =
        subagentLevels[level]?.items.find((item) => item.sessionId === subSessionId)?.running ??
        false;
      const subSessionState = sessionStore.getState().sessions.get(subSessionId);
      const alreadyLoaded = (subSessionState?.messages.length ?? 0) > 0;
      const isDirectStreaming = subSessionState?.isStreaming ?? false;
      const wasLoadedWhileRunning = loadedWhileRunningRef.current.has(subSessionId);
      if (
        !isDirectStreaming &&
        (!alreadyLoaded || wasLoadedWhileRunning || isRunning) &&
        agentId &&
        workspaceCwd
      ) {
        const client = getClient(agentId);
        if (client) {
          if (isRunning) {
            loadedWhileRunningRef.current.add(subSessionId);
          } else {
            loadedWhileRunningRef.current.delete(subSessionId);
          }
          try {
            await coreLoadSession(client, subSessionId, workspaceCwd);
          } catch (err) {
            console.error('Failed to load subagent session:', err);
          }
        }
      }
    },
    [subagentLevels, agentId, workspaceCwd, getClient],
  );

  const handleClearQuickChat = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!isQuickChat || sessionId === QUICK_CHAT_DRAFT_ID || isStreaming || quickChatClearing) {
        return;
      }
      onFocus(index);
      const nextId = await clearQuickChatContextWithFeedback(
        sessionId,
        platform?.quickChat,
        Boolean(isZh),
      );
      if (nextId) {
        setSubagentPath([]);
        setOpenPopover(null);
      }
    },
    [isQuickChat, sessionId, isStreaming, quickChatClearing, onFocus, index, platform?.quickChat, isZh],
  );

  const handleClearDispatcher = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!isDispatcher || sessionId === DISPATCHER_DRAFT_ID || isStreaming || dispatcherClearing) {
        return;
      }
      onFocus(index);
      const nextId = await clearDispatcherContextWithFeedback(
        sessionId,
        platform?.dispatcher,
        Boolean(isZh),
      );
      if (nextId) {
        setSubagentPath([]);
        setOpenPopover(null);
      }
    },
    [isDispatcher, sessionId, isStreaming, dispatcherClearing, onFocus, index, platform?.dispatcher, isZh],
  );

  const handleFork = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isForking) return;
      setIsForking(true);
      try {
        const newId = await forkSession(sessionId);
        setActiveSession(newId);
      } catch (err) {
        console.error('Failed to fork session:', err);
      } finally {
        setIsForking(false);
      }
    },
    [forkSession, isForking, sessionId, setActiveSession],
  );

  const activeKeepAliveSlot = useMemo<Omit<KeepAliveSlot, 'lastActiveSeq'>>(
    () => ({
      slotKey: isQuickChatSessionId(viewedSessionId, quickChatSegments)
        ? 'quick-chat'
        : isDispatcherSessionId(viewedSessionId, dispatcherSegments)
          ? 'dispatcher'
          : viewedSessionId,
      sessionId: viewedSessionId,
      rootSessionId: sessionId,
      isSubagent: effectiveSubagentPath.length > 0,
      workspaceCwd,
      sessionTitle:
        effectiveSubagentPath.length > 0
          ? subagentLevels[effectiveSubagentPath.length - 1]?.selectedItem?.label || sessionTitle
          : sessionTitle,
      agentId,
    }),
    [
      viewedSessionId,
      quickChatSegments,
      dispatcherSegments,
      sessionId,
      effectiveSubagentPath.length,
      workspaceCwd,
      subagentLevels,
      sessionTitle,
      agentId,
    ],
  );

  const [keepAliveState, setKeepAliveState] = useState<KeepAliveState>(() => ({
    slots: [{ ...activeKeepAliveSlot, lastActiveSeq: 1 }],
    seq: 1,
  }));
  const nextKeepAliveState = reconcileKeepAliveState(
    keepAliveState,
    activeKeepAliveSlot,
    knownSessionIds,
  );
  if (nextKeepAliveState !== keepAliveState) {
    setKeepAliveState(nextKeepAliveState);
  }
  const effectiveKeepAliveSlots = nextKeepAliveState.slots;

  const cls = [
    styles.acpSplitPane,
    isActive ? styles.acpSplitPaneActive : '',
    isDropTarget ? styles.acpSplitPaneDropTarget : '',
  ]
    .filter(Boolean)
    .join(' ');

  // Pick the drop-zone modifier: a half tint (left/right) when a gap drop
  // inserts beside this pane, or a full-pane tint when a replace drop (at the
  // cap) targets this pane. The two are mutually exclusive.
  const dropZoneClass = isDropTarget
    ? styles.acpSplitPaneDropZoneFull
    : dropSide === 'left'
      ? styles.acpSplitPaneDropZoneLeft
      : dropSide === 'right'
        ? styles.acpSplitPaneDropZoneRight
        : null;

  return (
    <div
      className={cls}
      style={{ flexGrow: widthPct, flexBasis: 0 }}
      onMouseDown={() => onFocus(index)}
    >
      <div className={styles.acpSplitPaneHeader} ref={headerRef}>
        <div className={styles.acpSplitPaneHeaderLeft}>
          <button
            type="button"
            className={`${styles.acpSplitPaneTitleBtn}${
              effectiveSubagentPath.length === 0 ? ` ${styles.acpSplitPaneTitleBtnActive}` : ''
            }`}
            onClick={(e) => {
              e.stopPropagation();
              setSubagentPath([]);
              setOpenPopover(null);
            }}
            title={sessionTitle || t('chat.title')}
          >
            {sessionTitle || t('chat.title')}
          </button>

          {subagentLevels.map((lvl) => {
            if (lvl.items.length === 0 && !lvl.selectedItem) return null;
            const isPopoverOpen =
              openPopover?.kind === 'subagents' && openPopover.level === lvl.level;
            const isActiveLeaf =
              lvl.selectedItem !== null && lvl.level === effectiveSubagentPath.length - 1;
            const hasRunning = lvl.selectedItem
              ? lvl.selectedItem.running
              : lvl.runningCount > 0;

            return (
              <Fragment key={`${lvl.parentId}-${lvl.level}`}>
                <span className={styles.acpSplitPaneSubagentSep} aria-hidden="true">/</span>
                <div className={styles.acpSplitPaneSubagentChipWrap}>
                  <button
                    type="button"
                    className={`${styles.acpStatusChip} ${styles.acpStatusChipBreadcrumb}${
                      hasRunning || isActiveLeaf ? ` ${styles.acpStatusChipActive}` : ''
                    }${isPopoverOpen ? ` ${styles.acpStatusChipOpen}` : ''}`}
                    aria-expanded={isPopoverOpen}
                    aria-haspopup="dialog"
                    onClick={(e) => togglePopover({ kind: 'subagents', level: lvl.level }, e)}
                    title={
                      lvl.selectedItem
                        ? isZh
                          ? `当前子代理：${lvl.selectedItem.label}（共 ${lvl.items.length} 个，点击切换）`
                          : `Subagent: ${lvl.selectedItem.label} (${lvl.items.length} total)`
                        : lvl.runningCount > 0
                          ? isZh
                            ? `子代理：${lvl.runningCount} 个运行中，共 ${lvl.items.length} 个`
                            : `Subagents: ${lvl.runningCount} running / ${lvl.items.length} total`
                          : isZh
                            ? `子代理：共 ${lvl.items.length} 个`
                            : `Subagents: ${lvl.items.length}`
                    }
                  >
                    <span className={styles.acpStatusChipIcon}>
                      {hasRunning ? <SyncOutlined spin /> : <RobotOutlined />}
                    </span>
                    <span className={styles.acpStatusChipText}>
                      {lvl.selectedItem
                        ? lvl.items.length > 1
                          ? `${lvl.selectedItem.label} (${lvl.items.length})`
                          : lvl.selectedItem.label
                        : lvl.runningCount > 0
                          ? isZh
                            ? `子代理 ${lvl.runningCount}/${lvl.items.length}`
                            : `Subagents ${lvl.runningCount}/${lvl.items.length}`
                          : isZh
                            ? `子代理 ${lvl.items.length}`
                            : `Subagents ${lvl.items.length}`}
                    </span>
                  </button>
                  {lvl.selectedItem && (
                    <>
                      {isActiveLeaf && agentId && workspaceCwd && (
                        <button
                          type="button"
                          className={styles.acpSplitPaneSubagentCrumbClose}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRefreshSubagent(
                              lvl.selectedItem!.sessionId,
                              lvl.selectedItem!.running,
                            );
                          }}
                          aria-label={isZh ? '刷新子代理记录' : 'Refresh subagent transcript'}
                          title={isZh ? '刷新子代理对话记录' : 'Refresh subagent transcript'}
                        >
                          <ReloadOutlined />
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.acpSplitPaneSubagentCrumbClose}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSubagentPath((prev) => prev.slice(0, lvl.level));
                          setOpenPopover(null);
                        }}
                        aria-label={isZh ? '返回上一级会话' : 'Back to parent session'}
                        title={isZh ? '返回上一级会话' : 'Back to parent session'}
                      >
                        <CloseOutlined />
                      </button>
                    </>
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>

        <div className={styles.acpSplitPaneHeaderRight}>
          {(plan.length > 0 || taskItems.length > 0) && (
            <div
              className={styles.acpSplitPaneStatusGroup}
              role="group"
              aria-label={isZh ? '会话状态摘要' : 'Session status summary'}
            >
              {plan.length > 0 && (
                <button
                  type="button"
                  className={`${styles.acpStatusChip}${
                    planInProgressCount > 0
                      ? ` ${styles.acpStatusChipActive}`
                      : planFailedCount > 0
                        ? ` ${styles.acpStatusChipError}`
                        : planCompletedCount === plan.length
                          ? ` ${styles.acpStatusChipDone}`
                          : ''
                  }${openPopover?.kind === 'plan' ? ` ${styles.acpStatusChipOpen}` : ''}`}
                  aria-expanded={openPopover?.kind === 'plan'}
                  aria-haspopup="dialog"
                  onClick={(e) => togglePopover({ kind: 'plan' }, e)}
                  title={
                    isZh
                      ? `计划：已完成 ${planCompletedCount}/${plan.length}`
                      : `Plan: ${planCompletedCount}/${plan.length} completed`
                  }
                >
                  <span className={styles.acpStatusChipIcon}>
                    {planInProgressCount > 0 ? (
                      <SyncOutlined spin />
                    ) : planFailedCount > 0 ? (
                      <CloseCircleFilled />
                    ) : planCompletedCount === plan.length ? (
                      <CheckCircleFilled />
                    ) : (
                      <UnorderedListOutlined />
                    )}
                  </span>
                  <span className={styles.acpStatusChipText}>
                    {isZh ? `计划 ${planCompletedCount}/${plan.length}` : `Plan ${planCompletedCount}/${plan.length}`}
                  </span>
                </button>
              )}

              {taskItems.length > 0 && (
                <button
                  type="button"
                  className={`${styles.acpStatusChip}${
                    runningTaskCount > 0 ? ` ${styles.acpStatusChipActive}` : ''
                  }${openPopover?.kind === 'tasks' ? ` ${styles.acpStatusChipOpen}` : ''}`}
                  aria-expanded={openPopover?.kind === 'tasks'}
                  aria-haspopup="dialog"
                  onClick={(e) => togglePopover({ kind: 'tasks' }, e)}
                  title={
                    runningTaskCount > 0
                      ? isZh
                        ? `后台任务：${runningTaskCount} 个运行中，共 ${taskItems.length} 个`
                        : `Background tasks: ${runningTaskCount} running / ${taskItems.length} total`
                      : isZh
                        ? `最近后台任务：${taskItems.length} 个`
                        : `Recent background tasks: ${taskItems.length}`
                  }
                >
                  <span className={styles.acpStatusChipIcon}>
                    {runningTaskCount > 0 ? <SyncOutlined spin /> : <CodeOutlined />}
                  </span>
                  <span className={styles.acpStatusChipText}>
                    {runningTaskCount > 0
                      ? isZh
                        ? `任务 ${runningTaskCount}/${taskItems.length}`
                        : `Tasks ${runningTaskCount}/${taskItems.length}`
                      : isZh
                        ? `任务 ${taskItems.length}`
                        : `Tasks ${taskItems.length}`}
                  </span>
                </button>
              )}
            </div>
          )}

          <div className={styles.acpSplitPaneActions}>
            {isQuickChat && effectiveSubagentPath.length === 0 && (
              <button
                type="button"
                className={styles.acpClearContextBtn}
                disabled={isStreaming || sessionId === QUICK_CHAT_DRAFT_ID || quickChatClearing}
                onClick={(e) => void handleClearQuickChat(e)}
                aria-label={isZh ? '清除上下文' : 'Clear context'}
                title={
                  sessionId === QUICK_CHAT_DRAFT_ID
                    ? isZh
                      ? '当前已是全新上下文'
                      : 'Already on a fresh context'
                    : isStreaming
                      ? isZh
                        ? '等待当前回复完成后可清除上下文'
                        : 'Wait for current reply to finish before clearing'
                      : isZh
                        ? '清除远程上下文（历史记录保留在当前窗口，下一条消息开启新上下文）'
                        : 'Clear remote context (keeps history visible; next message starts a fresh session)'
                }
              >
                <ClearOutlined />
                <span>{isZh ? '清除上下文' : 'Clear Context'}</span>
              </button>
            )}
            {isDispatcher && effectiveSubagentPath.length === 0 && (
              <button
                type="button"
                className={styles.acpClearContextBtn}
                disabled={isStreaming || sessionId === DISPATCHER_DRAFT_ID || dispatcherClearing}
                onClick={(e) => void handleClearDispatcher(e)}
                aria-label={isZh ? '清除上下文' : 'Clear context'}
                title={
                  sessionId === DISPATCHER_DRAFT_ID
                    ? isZh ? '当前已是全新上下文' : 'Already on a fresh context'
                    : isStreaming
                      ? isZh ? '等待当前回复完成后可清除上下文' : 'Wait for current reply to finish before clearing'
                      : isZh ? '清除总控台上下文（下一条消息开启新会话）' : 'Clear Dispatcher context'
                }
              >
                <ClearOutlined />
                <span>{isZh ? '清除上下文' : 'Clear Context'}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.acpSplitPaneBtn}
              onClick={(e) => {
                e.stopPropagation();
                workbenchUiStore.getState().requestChatSearch(viewedSessionId);
              }}
              aria-label={isZh ? '搜索对话' : 'Search conversation'}
              title={isZh ? '搜索当前对话' : 'Search conversation'}
            >
              <SearchOutlined />
            </button>
            <button
              type="button"
              className={styles.acpSplitPaneBtn}
              onClick={(e) => {
                e.stopPropagation();
                const viewedTitle =
                  effectiveSubagentPath.length > 0
                    ? subagentLevels[effectiveSubagentPath.length - 1]?.selectedItem?.label ||
                      sessionTitle
                    : sessionTitle;
                void exportFullSessionToMarkdown(viewedSessionId, {
                  title: viewedTitle,
                  cwd: workspaceCwd,
                  agentId,
                  getClient,
                })
                  .then((ok) => {
                    showToast(
                      ok
                        ? { kind: 'success', message: isZh ? '已导出 Markdown' : 'Exported Markdown' }
                        : { kind: 'warning', message: isZh ? '会话暂无可导出的消息' : 'No messages to export' },
                    );
                  })
                  .catch(() => {
                    showToast({
                      kind: 'error',
                      message: isZh ? '加载会话历史失败，无法导出' : 'Failed to load session history for export',
                    });
                  });
              }}
              aria-label={isZh ? '导出 Markdown' : 'Export Markdown'}
              title={isZh ? '导出当前会话为 Markdown' : 'Export as Markdown'}
            >
              <DownloadOutlined />
            </button>
            {platform?.shares && (
              <button
                type="button"
                className={`${styles.acpSplitPaneBtn}${
                  sessionShares.length > 0 ? ` ${styles.acpSplitPaneBtnWithCount}` : ''
                }${
                  shareSelectMode || openPopover?.kind === 'shares'
                    ? ` ${styles.acpSplitPaneBtnActive}`
                    : ''
                }`}
                onClick={(e) => {
                  if (shareSelectMode) {
                    e.stopPropagation();
                    setOpenPopover(null);
                    setShareSelectMode(false);
                    setEditingShareId(null);
                  } else if (sessionShares.length > 0) {
                    togglePopover({ kind: 'shares' }, e);
                  } else {
                    e.stopPropagation();
                    setOpenPopover(null);
                    setEditingShareId(null);
                    setShareSelectMode(true);
                  }
                }}
                aria-expanded={
                  !shareSelectMode && sessionShares.length > 0
                    ? openPopover?.kind === 'shares'
                    : undefined
                }
                aria-haspopup={!shareSelectMode && sessionShares.length > 0 ? 'dialog' : undefined}
                aria-pressed={
                  shareSelectMode || sessionShares.length === 0 ? shareSelectMode : undefined
                }
                aria-label={
                  sessionShares.length > 0
                    ? isZh
                      ? `分享会话（已分享 ${sessionShares.length} 个）`
                      : `Share conversation (${sessionShares.length} shared)`
                    : isZh
                      ? '分享会话'
                      : 'Share conversation'
                }
                title={
                  shareSelectMode
                    ? isZh
                      ? '退出分享选择模式'
                      : 'Exit share selection mode'
                    : sessionShares.length > 0
                      ? isZh
                        ? `已生成 ${sessionShares.length} 个分享链接（点击查看、更新、撤销或新建）`
                        : `${sessionShares.length} share link(s) — click to manage or create a new share`
                      : isZh
                        ? '分享当前会话（在对话内勾选内容生成只读链接）'
                        : 'Share conversation (select items in chat)'
                }
              >
                <ShareAltOutlined />
                {sessionShares.length > 0 && (
                  <span className={styles.acpSplitPaneBtnCount}>{sessionShares.length}</span>
                )}
              </button>
            )}
            {supportsFork && !isQuickChat && !isDispatcher && effectiveSubagentPath.length === 0 && (
              <button
                type="button"
                className={styles.acpSplitPaneBtn}
                disabled={isForking}
                onClick={(e) => void handleFork(e)}
                aria-label={t('sessionList.forkSession')}
                title={t('sessionList.forkSession')}
              >
                <ForkOutlined />
              </button>
            )}
            <button
              type="button"
              className={styles.acpSplitPaneBtn}
              disabled={!canSplit}
              onClick={(e) => { e.stopPropagation(); onSplit(index); }}
              aria-label={t('splitView.split')}
              title={canSplit ? t('splitView.split') : t('splitView.maxPanes')}
            >
              <SplitCellsOutlined />
            </button>
            {extras}
            {canClose && (
              <button
                type="button"
                className={styles.acpSplitPaneBtn}
                onClick={(e) => { e.stopPropagation(); onClose(index); }}
                aria-label={t('splitView.closePane')}
                title={t('splitView.closePane')}
              >
                <CloseOutlined />
              </button>
            )}
          </div>
        </div>

        {openPopover && (
          <div
            className={`${styles.acpHeaderPopover}${
              openPopover.kind === 'subagents' ? ` ${styles.acpHeaderPopoverLeft}` : ''
            }`}
            role="dialog"
            aria-label={
              openPopover.kind === 'plan'
                ? isZh ? '执行计划' : 'Execution Plan'
                : openPopover.kind === 'tasks'
                  ? isZh ? '后台任务' : 'Background Tasks'
                  : openPopover.kind === 'shares'
                    ? isZh ? '已分享链接' : 'Shared Links'
                    : isZh ? '子代理列表' : 'Subagents'
            }
            onClick={(e) => e.stopPropagation()}
          >
            {openPopover.kind === 'plan' && (
              <>
                <div className={styles.acpHeaderPopoverHeader}>
                  <span className={styles.acpHeaderPopoverTitle}>
                    <UnorderedListOutlined />
                    <span>{isZh ? '执行计划' : t('plan.title')}</span>
                  </span>
                  <span className={styles.acpHeaderPopoverMeta}>
                    {planCompletedCount}/{plan.length}
                  </span>
                </div>
                <div className={styles.acpHeaderPopoverBody}>
                  <ol className={styles.acpHeaderPlanList}>
                    {plan.map((entry, idx) => (
                      <li key={idx} className={styles.acpHeaderPlanItem}>
                        <span
                          className={`${styles.acpHeaderPlanStatus} ${
                            entry.status === 'in_progress'
                              ? styles.acpHeaderStatusRunning
                              : entry.status === 'completed'
                                ? styles.acpHeaderStatusDone
                                : entry.status === 'failed'
                                  ? styles.acpHeaderStatusError
                                  : styles.acpHeaderStatusMuted
                          }`}
                        >
                          {renderPlanEntryIcon(entry.status)}
                        </span>
                        <span
                          className={`${styles.acpHeaderPlanText}${
                            entry.status === 'completed' ? ` ${styles.acpHeaderPlanTextDone}` : ''
                          }`}
                        >
                          {entry.content}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              </>
            )}

            {openPopover.kind === 'tasks' && (
              <>
                <div className={styles.acpHeaderPopoverHeader}>
                  <span className={styles.acpHeaderPopoverTitle}>
                    <CodeOutlined />
                    <span>{isZh ? '后台任务' : 'Background Tasks'}</span>
                  </span>
                  <span className={styles.acpHeaderPopoverMeta}>
                    {runningTaskCount > 0
                      ? isZh
                        ? `${runningTaskCount} 运行中 · 共 ${taskItems.length}`
                        : `${runningTaskCount} running · ${taskItems.length} total`
                      : isZh
                        ? `最近 ${taskItems.length} 个`
                        : `${taskItems.length} recent`}
                  </span>
                </div>
                <div className={styles.acpHeaderPopoverBody}>
                  <div className={styles.acpHeaderDetailList}>
                    {taskItems.map((task) => {
                      const timeText = formatShortTime(task.createdAt);
                      const showTail =
                        Boolean(task.tail) &&
                        (task.status === 'running' || expandedTaskTailId === task.id);
                      return (
                        <div key={task.id} className={styles.acpHeaderTaskCard}>
                          <div className={styles.acpHeaderTaskRow}>
                            <span
                              className={`${styles.acpHeaderItemIcon} ${
                                task.status === 'running'
                                  ? styles.acpHeaderStatusRunning
                                  : task.status === 'completed'
                                    ? styles.acpHeaderStatusDone
                                    : styles.acpHeaderStatusMuted
                              }`}
                            >
                              {task.status === 'running' ? (
                                <SyncOutlined spin />
                              ) : task.status === 'completed' ? (
                                <CheckCircleFilled />
                              ) : (
                                <CloseCircleOutlined />
                              )}
                            </span>
                            <div className={styles.acpHeaderTaskInfo}>
                              <div className={styles.acpHeaderTaskLabel} title={task.label}>
                                {task.label}
                              </div>
                              <div className={styles.acpHeaderTaskSub}>
                                {task.shortId && <span>{task.shortId}</span>}
                                <span>
                                  {task.status === 'running'
                                    ? isZh ? '运行中' : 'Running'
                                    : task.status === 'completed'
                                      ? isZh ? '已完成' : 'Completed'
                                      : isZh ? '已停止' : 'Stopped'}
                                </span>
                                {timeText && <span>{timeText}</span>}
                              </div>
                            </div>
                            <div className={styles.acpHeaderTaskActions}>
                              {task.status === 'running' && platform?.sessionInspector?.killTask && (
                                <button
                                  type="button"
                                  className={`${styles.acpHeaderMiniBtn} ${styles.acpHeaderMiniBtnDanger}`}
                                  disabled={killingTaskIds.has(task.id)}
                                  onClick={() => void handleKillTask(task)}
                                  title={
                                    confirmKillTaskId === task.id
                                      ? isZh
                                        ? '再次点击以确认终止该任务进程'
                                        : 'Click again to confirm killing this task'
                                      : isZh
                                        ? '手动终止该后台任务'
                                        : 'Kill this running task'
                                  }
                                >
                                  <StopOutlined />
                                  <span>
                                    {killingTaskIds.has(task.id)
                                      ? isZh ? '终止中…' : 'Killing…'
                                      : confirmKillTaskId === task.id
                                        ? isZh ? '确认终止?' : 'Confirm?'
                                        : 'Kill'}
                                  </span>
                                </button>
                              )}
                              {task.tail && task.status !== 'running' && (
                                <button
                                  type="button"
                                  className={styles.acpHeaderMiniBtn}
                                  onClick={() =>
                                    setExpandedTaskTailId((prev) => (prev === task.id ? null : task.id))
                                  }
                                >
                                  {expandedTaskTailId === task.id
                                    ? isZh ? '收起' : 'Hide'
                                    : isZh ? '输出' : 'Tail'}
                                </button>
                              )}
                              {task.logPath && navigateFile && (
                                <button
                                  type="button"
                                  className={styles.acpHeaderMiniBtn}
                                  onClick={() => {
                                    navigateFile(task.logPath!);
                                    setOpenPopover(null);
                                  }}
                                  title={task.logPath}
                                >
                                  <FileTextOutlined />
                                  <span>{isZh ? '日志' : 'Log'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {showTail && (
                            <pre className={styles.acpHeaderTaskTail}>{task.tail}</pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {openPopover.kind === 'shares' && (
              <>
                <div className={styles.acpHeaderPopoverHeader}>
                  <span className={styles.acpHeaderPopoverTitle}>
                    <ShareAltOutlined />
                    <span>{isZh ? '已分享链接' : 'Shared Links'}</span>
                  </span>
                  <div className={styles.acpHeaderPopoverHeaderRight}>
                    <span className={styles.acpHeaderPopoverMeta}>
                      {isZh ? `共 ${sessionShares.length} 个` : `${sessionShares.length} total`}
                    </span>
                    <button
                      type="button"
                      className={styles.acpHeaderMiniBtn}
                      onClick={() => {
                        setOpenPopover(null);
                        setEditingShareId(null);
                        setShareSelectMode(true);
                      }}
                    >
                      <PlusOutlined />
                      <span>{isZh ? '新建分享' : 'New Share'}</span>
                    </button>
                  </div>
                </div>
                <div className={styles.acpHeaderPopoverBody}>
                  {sessionShares.length === 0 ? (
                    <div className={styles.acpHeaderPopoverEmpty}>
                      {isZh ? '当前会话暂无分享链接' : 'No shared links yet'}
                    </div>
                  ) : (
                    <div className={styles.acpHeaderDetailList}>
                      {sessionShares.map((item) => {
                        const url = buildPublicShareUrl(item.shareId);
                        const displayIso = item.updatedAt || item.createdAt;
                        const d = new Date(displayIso);
                        const timeLabel = Number.isNaN(d.getTime())
                          ? displayIso
                          : d.toLocaleString();
                        return (
                          <div key={item.shareId} className={styles.acpHeaderTaskCard}>
                            <div className={styles.acpHeaderTaskRow}>
                              <a
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={`${styles.acpHeaderTaskInfo} ${styles.acpHeaderShareLink}`}
                                title={
                                  isZh
                                    ? `${item.title}（点击在新窗口打开）`
                                    : `${item.title} (open in new tab)`
                                }
                              >
                                <div className={styles.acpHeaderTaskLabel}>
                                  {item.title}
                                </div>
                                <div className={styles.acpHeaderTaskSub}>
                                  <span>
                                    {item.updatedAt
                                      ? isZh
                                        ? `更新于 ${timeLabel}`
                                        : `Updated ${timeLabel}`
                                      : timeLabel}
                                  </span>
                                  <span>
                                    {isZh
                                      ? `${item.messageCount} 条`
                                      : `${item.messageCount} msg`}
                                  </span>
                                  {item.showTitle === false && (
                                    <span>{isZh ? '无标题' : 'No title'}</span>
                                  )}
                                </div>
                              </a>
                              <div className={styles.acpHeaderTaskActions}>
                                {platform?.shares?.update && (
                                  <button
                                    type="button"
                                    className={styles.acpHeaderMiniBtn}
                                    onClick={() => {
                                      setOpenPopover(null);
                                      setEditingShareId(item.shareId);
                                      setShareSelectMode(true);
                                    }}
                                    title={
                                      isZh
                                        ? '重新勾选内容并原址更新此分享链接'
                                        : 'Update this share link in place'
                                    }
                                  >
                                    <EditOutlined />
                                    <span>{isZh ? '更新' : 'Update'}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={styles.acpHeaderMiniBtn}
                                  onClick={() => void handleCopyHeaderShare(item.shareId)}
                                  title={url}
                                >
                                  {copiedHeaderShareId === item.shareId ? (
                                    <CheckOutlined />
                                  ) : (
                                    <CopyOutlined />
                                  )}
                                  <span>
                                    {copiedHeaderShareId === item.shareId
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
                                  className={styles.acpHeaderMiniBtn}
                                  title={isZh ? '在新窗口打开' : 'Open in new tab'}
                                  style={{ textDecoration: 'none' }}
                                >
                                  <ExportOutlined />
                                </a>
                                <button
                                  type="button"
                                  className={`${styles.acpHeaderMiniBtn} ${styles.acpHeaderMiniBtnDanger}`}
                                  disabled={deletingHeaderShareId === item.shareId}
                                  onClick={() => void handleDeleteHeaderShare(item.shareId)}
                                  aria-label={isZh ? '撤销分享' : 'Revoke share'}
                                  title={isZh ? '撤销分享链接' : 'Revoke share link'}
                                >
                                  <DeleteOutlined />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}

            {openPopover.kind === 'subagents' && (() => {
              const lvl = subagentLevels[openPopover.level];
              if (!lvl) return null;
              return (
                <>
                  <div className={styles.acpHeaderPopoverHeader}>
                    <span className={styles.acpHeaderPopoverTitle}>
                      <RobotOutlined />
                      <span>
                        {lvl.level === 0
                          ? isZh ? '子代理' : 'Subagents'
                          : isZh ? '嵌套子代理' : 'Nested Subagents'}
                      </span>
                    </span>
                    <div className={styles.acpHeaderPopoverHeaderRight}>
                      {effectiveSubagentPath.length > lvl.level && (
                        <button
                          type="button"
                          className={styles.acpHeaderMiniBtn}
                          onClick={() => {
                            setSubagentPath((prev) => prev.slice(0, lvl.level));
                            setOpenPopover(null);
                          }}
                        >
                          {lvl.level === 0
                            ? isZh ? '返回主会话' : 'Main session'
                            : isZh ? '返回上级' : 'Parent'}
                        </button>
                      )}
                      <span className={styles.acpHeaderPopoverMeta}>
                        {lvl.runningCount > 0
                          ? isZh
                            ? `${lvl.runningCount} 运行中 · 共 ${lvl.items.length}`
                            : `${lvl.runningCount} running · ${lvl.items.length} total`
                          : isZh
                            ? `共 ${lvl.items.length} 个`
                            : `${lvl.items.length} total`}
                      </span>
                    </div>
                  </div>
                  <div className={styles.acpHeaderPopoverBody}>
                    <div className={styles.acpHeaderDetailList}>
                      {lvl.items.map((sub) => {
                        const active = lvl.selectedId === sub.sessionId;
                        const timeText = formatShortTime(sub.createdAt);
                        return (
                          <div
                            key={sub.sessionId}
                            className={`${styles.acpHeaderSubagentCard}${
                              active ? ` ${styles.acpHeaderSubagentCardActive}` : ''
                            }`}
                          >
                            <button
                              type="button"
                              className={styles.acpHeaderSubagentMain}
                              onClick={() => void handleSelectSubagent(lvl.level, sub.sessionId)}
                            >
                              <span
                                className={`${styles.acpHeaderItemIcon} ${
                                  sub.running
                                    ? styles.acpHeaderStatusRunning
                                    : styles.acpHeaderStatusDone
                                }`}
                              >
                                {sub.running ? <SyncOutlined spin /> : <CheckCircleFilled />}
                              </span>
                              <div className={styles.acpHeaderTaskInfo}>
                                <div className={styles.acpHeaderTaskLabel} title={sub.label}>
                                  {sub.label}
                                </div>
                                <div className={styles.acpHeaderTaskSub}>
                                  {sub.typeName && <span>{sub.typeName}</span>}
                                  <span>
                                    {sub.running
                                      ? isZh ? '运行中' : 'Running'
                                      : isZh ? '已完成' : 'Completed'}
                                  </span>
                                  <span>{sub.sessionId.slice(0, 8)}</span>
                                  {timeText && <span>{timeText}</span>}
                                </div>
                              </div>
                            </button>
                            <div className={styles.acpHeaderTaskActions}>
                              {sub.running && platform?.sessionInspector?.dismissSubagent && (
                                <button
                                  type="button"
                                  className={`${styles.acpHeaderMiniBtn} ${styles.acpHeaderMiniBtnDanger}`}
                                  disabled={dismissingSubIds.has(sub.sessionId)}
                                  onClick={() => void handleDismissSubagent(lvl.parentId, sub)}
                                  title={
                                    confirmDismissSubId === sub.sessionId
                                      ? isZh
                                        ? '再次点击确认将该子代理标记为已结束'
                                        : 'Click again to confirm marking this subagent as exited'
                                      : isZh
                                        ? '将该卡住的子代理标记为已结束'
                                        : 'Dismiss running subagent'
                                  }
                                >
                                  <StopOutlined />
                                  <span>
                                    {dismissingSubIds.has(sub.sessionId)
                                      ? isZh ? '处理中…' : 'Dismissing…'
                                      : confirmDismissSubId === sub.sessionId
                                        ? isZh ? '确认结束?' : 'Confirm?'
                                        : isZh ? '标记结束' : 'Dismiss'}
                                  </span>
                                </button>
                              )}
                              {agentId && workspaceCwd && (
                                <button
                                  type="button"
                                  className={styles.acpHeaderMiniBtn}
                                  onClick={() => {
                                    void handleRefreshSubagent(sub.sessionId, sub.running);
                                    setSubagentPath((prev) => [...prev.slice(0, lvl.level), sub.sessionId]);
                                    setOpenPopover(null);
                                  }}
                                  aria-label={isZh ? '刷新子代理记录' : 'Reload subagent transcript'}
                                  title={isZh ? '重新加载子代理对话记录' : 'Reload subagent transcript'}
                                >
                                  <ReloadOutlined />
                                </button>
                              )}
                              {sub.logPath && navigateFile && (
                                <button
                                  type="button"
                                  className={styles.acpHeaderMiniBtn}
                                  onClick={() => {
                                    navigateFile(sub.logPath!);
                                    setOpenPopover(null);
                                  }}
                                  title={sub.logPath}
                                >
                                  <FileTextOutlined />
                                  <span>{isZh ? '日志' : 'Log'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        )}
      </div>
      <div className={styles.acpSplitPaneBody}>
        {effectiveKeepAliveSlots.map((slot) => {
          const isSlotActive = slot.slotKey === activeKeepAliveSlot.slotKey;
          return (
            <div
              key={slot.slotKey}
              data-acp-keepalive-slot={slot.slotKey}
              data-acp-keepalive-active={isSlotActive ? 'true' : 'false'}
              className={`${styles.acpSplitPaneSlot} ${
                isSlotActive ? styles.acpSplitPaneSlotActive : styles.acpSplitPaneSlotHidden
              }`}
              aria-hidden={isSlotActive ? undefined : true}
              inert={isSlotActive ? undefined : true}
            >
              <ChatView
                paneId={paneId}
                sessionId={slot.sessionId}
                onNavigateFile={onNavigateFile}
                showHeader={false}
                showRuntimeBars={false}
                workspaceCwdOverride={slot.workspaceCwd}
                sessionTitleOverride={slot.sessionTitle}
                agentIdOverride={slot.agentId}
                isSubagent={slot.isSubagent}
                shareMode={isSlotActive ? shareSelectMode : false}
                onExitShareMode={isSlotActive ? handleExitShareMode : undefined}
                editingShareId={isSlotActive ? editingShareId : null}
                onChangeEditingShareId={isSlotActive ? setEditingShareId : undefined}
                onSessionSharesChange={isSlotActive ? handleSessionSharesChange : undefined}
                isActivePane={isActive && isSlotActive}
                isVisible={isSlotActive}
              />
            </div>
          );
        })}
      </div>
      {dropZoneClass && (
        <div
          className={`${styles.acpSplitPaneDropZone} ${dropZoneClass}`}
          data-acp-drop-zone={isDropTarget ? 'full' : dropSide ?? undefined}
          aria-hidden="true"
        />
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// SessionPanes
// ---------------------------------------------------------------------------

interface PaneEntry {
  paneId: string;
  sessionId: SessionId;
}

interface PersistedSplitPanes {
  panes: string[];
  activePane: number;
  widths: number[];
}

function readKnownSessionIdsFromStore(): Set<SessionId> {
  const known = new Set<SessionId>();
  for (const ws of acpStore.getState().workspaces.values()) {
    for (const sid of ws.sessions.keys()) known.add(sid);
  }
  return known;
}

function normalizeWidths(rawWidths: unknown, count: number): number[] {
  if (count <= 0) return [100];
  if (
    Array.isArray(rawWidths) &&
    rawWidths.length === count &&
    rawWidths.every((w) => typeof w === 'number' && Number.isFinite(w) && w > 0)
  ) {
    const nums = rawWidths as number[];
    const total = nums.reduce((a, b) => a + b, 0);
    if (total > 0) {
      return nums.map((w) => (w / total) * 100);
    }
  }
  const equal = 100 / count;
  return Array.from({ length: count }, () => equal);
}

function readInitialSplitState(
  initialSessionId: SessionId | null,
  makeEntry: (sid: SessionId) => PaneEntry,
): { panes: PaneEntry[]; activePane: number; widths: number[] } {
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(SPLIT_PANES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedSplitPanes>;
        if (Array.isArray(parsed?.panes) && parsed.panes.length > 0) {
          let ids = parsed.panes
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .slice(0, MAX_PANES);
          let widths = normalizeWidths(parsed.widths, ids.length);
          let activePane =
            typeof parsed.activePane === 'number' && Number.isFinite(parsed.activePane)
              ? Math.max(0, Math.min(Math.round(parsed.activePane), ids.length - 1))
              : 0;

          const known = readKnownSessionIdsFromStore();
          if (known.size > 0) {
            const survivingIds: string[] = [];
            const survivingWidths: number[] = [];
            let freed = 0;
            let removedBefore = 0;
            for (let i = 0; i < ids.length; i++) {
              if (known.has(ids[i])) {
                survivingIds.push(ids[i]);
                survivingWidths.push(widths[i] ?? 0);
              } else {
                freed += widths[i] ?? 0;
                if (i < activePane) removedBefore += 1;
              }
            }
            if (survivingIds.length > 0) {
              survivingWidths[0] += freed;
              ids = survivingIds;
              widths = normalizeWidths(survivingWidths, ids.length);
              activePane = Math.max(0, Math.min(activePane - removedBefore, ids.length - 1));
            } else {
              ids = [];
            }
          }

          if (ids.length > 0) {
            if (initialSessionId) {
              const existingIdx = ids.indexOf(initialSessionId);
              if (existingIdx >= 0 && ids[activePane] !== initialSessionId) {
                activePane = existingIdx;
              }
            }
            return {
              panes: ids.map((sid) => makeEntry(sid)),
              activePane,
              widths,
            };
          }
        }
      }
    } catch {
      // Ignore corrupt sessionStorage payload
    }
  }
  return {
    panes: initialSessionId ? [makeEntry(initialSessionId)] : [],
    activePane: 0,
    widths: [100],
  };
}

export function SessionPanes({
  sessionId,
  onNavigateFile,
  headerExtras,
}: SessionPanesProps) {
  const { t } = useI18n();
  const { getClient } = useAcpContext();
  const setActiveSession = useAcpStore((s) => s.setActiveSession);
  const { selectSession } = useSessions();
  const loadingPanesRef = useRef<Set<SessionId>>(new Set());

  // Pane state — each entry has a stable unique paneId so splitting the same
  // session never causes duplicate React keys. widths[i] is the flex-grow
  // percentage for panes[i]. They are kept in sync (same length).
  const nextPaneIdRef = useRef(0);
  const createPaneEntry = useCallback(
    (sid: SessionId): PaneEntry => ({ paneId: `pane-${nextPaneIdRef.current++}`, sessionId: sid }),
    [],
  );
  const initialSplitRef = useRef<{ panes: PaneEntry[]; activePane: number; widths: number[] } | null>(
    null,
  );
  if (!initialSplitRef.current) {
    initialSplitRef.current = readInitialSplitState(sessionId, createPaneEntry);
  }
  const [panes, setPanes] = useState<PaneEntry[]>(() => initialSplitRef.current!.panes);
  const [activePane, setActivePane] = useState(() => initialSplitRef.current!.activePane);
  const [widths, setWidths] = useState<number[]>(() => initialSplitRef.current!.widths);

  // Refs for use inside event handlers / effects that must read latest state
  // without re-subscribing.
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const activePaneRef = useRef(activePane);
  activePaneRef.current = activePane;
  const widthsRef = useRef(widths);
  widthsRef.current = widths;

  const prevSessionIdRef = useRef<SessionId | null>(
    initialSplitRef.current.panes[initialSplitRef.current.activePane]?.sessionId ?? null,
  );
  const containerRef = useRef<HTMLDivElement>(null);

  // Persist split-pane layout to sessionStorage so page reloads & remounts keep splits.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (panes.length === 0) {
        window.sessionStorage.removeItem(SPLIT_PANES_STORAGE_KEY);
      } else {
        const clampedActive = Math.max(0, Math.min(activePane, panes.length - 1));
        const payload: PersistedSplitPanes = {
          panes: panes.map((p) => p.sessionId),
          activePane: clampedActive,
          widths,
        };
        window.sessionStorage.setItem(SPLIT_PANES_STORAGE_KEY, JSON.stringify(payload));
      }
    } catch {
      // Ignore sessionStorage failures
    }
  }, [panes, activePane, widths]);

  // Route the store's activeSessionId to the active pane.
  useEffect(() => {
    if (sessionId === prevSessionIdRef.current) return;
    prevSessionIdRef.current = sessionId;
    if (!sessionId) return;

    const prev = panesRef.current;
    if (prev.length === 0) {
      const next = [createPaneEntry(sessionId)];
      const nextWidths = [100];
      panesRef.current = next;
      widthsRef.current = nextWidths;
      activePaneRef.current = 0;
      setPanes(next);
      setWidths(nextWidths);
      setActivePane(0);
      return;
    }
    const activeIdx = Math.min(activePaneRef.current, prev.length - 1);
    const qcSegments = quickChatStore.getState().segments;
    if (isQuickChatSessionId(sessionId, qcSegments)) {
      const hasQuickChatPane = prev.some((p) => isQuickChatSessionId(p.sessionId, qcSegments));
      if (hasQuickChatPane) {
        // Keep every split pane showing Quick Chat synchronized across context
        // clears (`seg-1` -> `draft:quick-chat`) and materializations (`draft:quick-chat` -> `seg-2`)
        // so no pane remains stranded on a sealed segment.
        let changed = false;
        const synced = prev.map((p) => {
          if (isQuickChatSessionId(p.sessionId, qcSegments) && p.sessionId !== sessionId) {
            changed = true;
            return { ...p, sessionId };
          }
          return p;
        });
        if (changed) {
          panesRef.current = synced;
          setPanes(synced);
        }
        const firstQcIdx = synced.findIndex((p) => p.sessionId === sessionId);
        if (firstQcIdx >= 0 && firstQcIdx !== activeIdx && !isQuickChatSessionId(prev[activeIdx]?.sessionId, qcSegments)) {
          activePaneRef.current = firstQcIdx;
          setActivePane(firstQcIdx);
        }
        return;
      }
    }
    const dispSegments = dispatcherStore.getState().segments;
    if (isDispatcherSessionId(sessionId, dispSegments)) {
      const hasDispatcherPane = prev.some((p) => isDispatcherSessionId(p.sessionId, dispSegments));
      if (hasDispatcherPane) {
        let changed = false;
        const synced = prev.map((p) => {
          if (isDispatcherSessionId(p.sessionId, dispSegments) && p.sessionId !== sessionId) {
            changed = true;
            return { ...p, sessionId };
          }
          return p;
        });
        if (changed) {
          panesRef.current = synced;
          setPanes(synced);
        }
        const firstDispIdx = synced.findIndex((p) => p.sessionId === sessionId);
        if (
          firstDispIdx >= 0 &&
          firstDispIdx !== activeIdx &&
          !isDispatcherSessionId(prev[activeIdx]?.sessionId, dispSegments)
        ) {
          activePaneRef.current = firstDispIdx;
          setActivePane(firstDispIdx);
        }
        return;
      }
    }
    if (prev[activeIdx]?.sessionId === sessionId) return;
    const existingIdx = prev.findIndex((p) => p.sessionId === sessionId);
    if (existingIdx >= 0) {
      activePaneRef.current = existingIdx;
      setActivePane(existingIdx);
      return;
    }
    const next = [...prev];
    next[activeIdx] = { ...next[activeIdx], sessionId };
    // Keep panesRef in sync synchronously so sibling effects in the same commit
    // (such as the deleted-session pruner when a draft session materializes into
    // a real session and is discarded in the same tick) see the updated pane.
    panesRef.current = next;
    setPanes(next);
  }, [sessionId, createPaneEntry]);

  // Prune panes whose sessions have been deleted from the store.
  const validSessionIds = useAcpStore(
    useShallow((s) => {
      const ids: SessionId[] = [];
      for (const ws of s.workspaces.values()) {
        for (const sid of ws.sessions.keys()) ids.push(sid);
      }
      return ids;
    }),
  );
  const sessionIdSet = useMemo(() => new Set(validSessionIds), [validSessionIds]);
  const hadSessionsRef = useRef(validSessionIds.length > 0);

  useEffect(() => {
    if (sessionIdSet.size > 0) {
      hadSessionsRef.current = true;
    } else if (!hadSessionsRef.current) {
      // Sessions have not loaded into acpStore yet — preserve restored split panes.
      return;
    }
    const prev = panesRef.current;
    if (prev.length === 0) return;
    const survivor = prev.filter((p) => sessionIdSet.has(p.sessionId));
    if (survivor.length === prev.length) return;

    const curWidths = widthsRef.current;
    const nextWidths: number[] = [];
    let freed = 0;
    for (let i = 0; i < prev.length; i++) {
      if (sessionIdSet.has(prev[i].sessionId)) {
        nextWidths.push(curWidths[i] ?? 0);
      } else {
        freed += curWidths[i] ?? 0;
      }
    }
    if (nextWidths.length === 0) {
      nextWidths.push(100);
    } else {
      nextWidths[0] += freed;
    }

    if (survivor.length === 0 && sessionId && sessionIdSet.has(sessionId)) {
      const recovered = [createPaneEntry(sessionId)];
      const recoveredWidths = [100];
      panesRef.current = recovered;
      widthsRef.current = recoveredWidths;
      activePaneRef.current = 0;
      setPanes(recovered);
      setWidths(recoveredWidths);
      setActivePane(0);
      return;
    }

    let removedBefore = 0;
    for (let i = 0; i < activePaneRef.current && i < prev.length; i++) {
      if (!sessionIdSet.has(prev[i].sessionId)) removedBefore++;
    }
    let nextActive = activePaneRef.current - removedBefore;
    if (nextActive >= survivor.length) {
      nextActive = Math.max(0, survivor.length - 1);
    }

    panesRef.current = survivor;
    widthsRef.current = nextWidths;
    activePaneRef.current = nextActive;
    setPanes(survivor);
    setWidths(nextWidths);
    setActivePane(nextActive);

    const nextActiveSessionId = survivor[nextActive]?.sessionId;
    if (nextActiveSessionId && acpStore.getState().activeSessionId !== nextActiveSessionId) {
      prevSessionIdRef.current = nextActiveSessionId;
      setActiveSession(nextActiveSessionId);
    }
  }, [sessionIdSet, sessionId, createPaneEntry, setActiveSession]);

  // Publish visible pane session IDs to workbenchUiStore so host reconnect/sync
  // callers do not couple to SessionPanes' private sessionStorage key.
  useEffect(() => {
    workbenchUiStore
      .getState()
      .setVisiblePaneSessionIds(panes.map((p) => p.sessionId));
  }, [panes]);

  useEffect(() => {
    return () => {
      workbenchUiStore.getState().setVisiblePaneSessionIds([]);
    };
  }, []);

  // Eagerly hydrate cached IndexedDB snapshots for visible panes so page
  // reloads paint immediately even before the WebSocket handshake completes.
  useEffect(() => {
    for (const pane of panes) {
      void hydrateSessionFromCache(pane.sessionId);
    }
  }, [panes]);

  // Load or incrementally sync history for any visible pane whose session exists
  // in acpStore with `!meta.loaded` once its agent is connected (e.g. non-active
  // split panes restored from sessionStorage after a page reload or reconnect).
  const loadPaneSessionIfNeeded = useCallback(
    (sid: SessionId) => {
      if (loadingPanesRef.current.has(sid)) return;
      const state = acpStore.getState();
      let meta: SessionMeta | undefined;
      for (const ws of state.workspaces.values()) {
        const found = ws.sessions.get(sid);
        if (found) {
          meta = found;
          break;
        }
      }
      if (!meta || meta.loaded) return;
      const sessState = sessionStore.getState().sessions.get(sid);
      if (sessState?.isLoadingHistory || sessState?.isSyncing) return;
      if (state.agents.get(meta.agentId)?.status !== 'connected') return;
      const client = getClient(meta.agentId);
      if (!client) return;

      loadingPanesRef.current.add(sid);
      void (async () => {
        if (canHydrateSessionFromCache(sid)) {
          await hydrateSessionFromCache(sid);
        }
        await coreSyncOrLoadSession(client, sid, meta.cwd);
        acpStore.getState().updateSession(sid, { loaded: true });
      })()
        .catch(() => {
          // loadSession optional — match selectSession behavior
        })
        .finally(() => {
          loadingPanesRef.current.delete(sid);
        });
    },
    [getClient],
  );

  const unloadedReadyPaneIds = useAcpStore(
    useShallow((s) => {
      const ready: SessionId[] = [];
      for (const pane of panes) {
        const sid = pane.sessionId;
        if (ready.includes(sid)) continue;
        for (const ws of s.workspaces.values()) {
          const meta = ws.sessions.get(sid);
          if (meta) {
            if (!meta.loaded && s.agents.get(meta.agentId)?.status === 'connected') {
              ready.push(sid);
            }
            break;
          }
        }
      }
      return ready;
    }),
  );

  useEffect(() => {
    for (const sid of unloadedReadyPaneIds) {
      loadPaneSessionIfNeeded(sid);
    }
  }, [unloadedReadyPaneIds, loadPaneSessionIfNeeded]);

  // --- Actions ---

  const handleSplit = useCallback((idx?: number) => {
    const current = panesRef.current;
    const i = idx ?? activePaneRef.current;
    // Respect the pane cap: the split button is disabled at the cap, but
    // guard here too in case split is triggered another way.
    if (current.length === 0 || current.length >= MAX_PANES || !current[i]) return;
    const nextPanes = [...current];
    nextPanes.splice(i + 1, 0, createPaneEntry(current[i].sessionId));
    const curWidths = widthsRef.current;
    const w = curWidths[i] ?? 100 / current.length;
    const half = w / 2;
    const nextWidths = [...curWidths];
    nextWidths[i] = half;
    nextWidths.splice(i + 1, 0, half);
    setPanes(nextPanes);
    setWidths(nextWidths);
    setActivePane(i + 1);
  }, [createPaneEntry]);

  const handleClosePane = useCallback(
    (idx: number) => {
      const current = panesRef.current;
      if (current.length <= 1) return;
      const nextPanes = [...current];
      const [closedPane] = nextPanes.splice(idx, 1);
      if (closedPane) {
        clearSessionScrollStates(closedPane.paneId);
      }

      const curWidths = widthsRef.current;
      const nextWidths = [...curWidths];
      const freed = nextWidths.splice(idx, 1)[0] ?? 0;
      const neighbor = Math.min(idx, nextWidths.length - 1);
      if (neighbor >= 0) nextWidths[neighbor] += freed;

      const prevActive = activePaneRef.current;
      const nextActive =
        idx < prevActive
          ? prevActive - 1
          : Math.min(prevActive, Math.max(0, nextPanes.length - 1));

      panesRef.current = nextPanes;
      widthsRef.current = nextWidths;
      activePaneRef.current = nextActive;
      setPanes(nextPanes);
      setWidths(nextWidths);
      setActivePane(nextActive);

      const nextActiveSessionId = nextPanes[nextActive]?.sessionId;
      if (nextActiveSessionId) {
        if (
          nextActiveSessionId !== prevSessionIdRef.current ||
          acpStore.getState().activeSessionId !== nextActiveSessionId
        ) {
          prevSessionIdRef.current = nextActiveSessionId;
          setActiveSession(nextActiveSessionId);
        }
        loadPaneSessionIfNeeded(nextActiveSessionId);
      }
    },
    [setActiveSession, loadPaneSessionIfNeeded],
  );

  const focusPane = useCallback(
    (idx: number) => {
      setActivePane(idx);
      const entry = panesRef.current[idx];
      if (entry) {
        setActiveSession(entry.sessionId);
        loadPaneSessionIfNeeded(entry.sessionId);
      }
    },
    [setActiveSession, loadPaneSessionIfNeeded],
  );

  // --- Drag-and-drop: drop a session dragged from the sidebar (SessionList)
  // onto the split view to add it as a new pane. A depth counter distinguishes
  // leaving the container from moving between its children (dragenter/leave
  // fire in pairs as the cursor crosses element boundaries). ---
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const dropTargetRef = useRef<DropTarget | null>(null);
  dropTargetRef.current = dropTarget;

  // Replace the session in pane `index` with `sid`. If `sid` is already shown
  // in a different pane, the two sessions swap places (no duplicates).
  const replacePane = useCallback(
    (index: number, sid: SessionId) => {
      const current = panesRef.current;
      if (current[index]?.sessionId === sid) {
        setActivePane(index);
        return;
      }
      const existing = current.findIndex((p) => p.sessionId === sid);
      if (existing >= 0) {
        const swapped = [...current];
        const targetEntry = current[index];
        swapped[index] = { ...targetEntry, sessionId: sid };
        swapped[existing] = { ...current[existing], sessionId: targetEntry.sessionId };
        setPanes(swapped);
        setActivePane(index);
        return;
      }
      const next = [...current];
      next[index] = { ...next[index], sessionId: sid };
      setPanes(next);
      setActivePane(index);
    },
    [],
  );

  // Insert a new pane at `index` holding `sid`. If the session is already
  // visible, focus its pane instead of duplicating. At the pane cap, degrade
  // to replacing the pane at `index` (clamped) so a drop always does something.
  // Declared after replacePane so it can depend on it without a temporal dead
  // zone reference.
  const insertAt = useCallback(
    (index: number, sid: SessionId) => {
      const current = panesRef.current;
      const existing = current.findIndex((p) => p.sessionId === sid);
      if (existing >= 0) {
        setActivePane(existing);
        return;
      }
      const at = Math.max(0, Math.min(index, current.length));
      if (current.length >= MAX_PANES) {
        replacePane(Math.min(at, current.length - 1), sid);
        return;
      }
      const next = [...current.slice(0, at), createPaneEntry(sid), ...current.slice(at)];
      const curWidths = widthsRef.current;
      let nextWidths: number[];
      if (next.length === 1) {
        nextWidths = [100];
      } else {
        const total = curWidths.reduce((a, b) => a + b, 0) || 100;
        const newSlice = 100 / (curWidths.length + 1);
        const remaining = 100 - newSlice;
        nextWidths = curWidths.map((w) => (w / total) * remaining);
        nextWidths.splice(at, 0, newSlice);
      }
      setPanes(next);
      setWidths(nextWidths);
      setActivePane(at);
    },
    [replacePane, createPaneEntry],
  );

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes(SESSION_DRAG_MIME)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes(SESSION_DRAG_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const next = computeDropTarget(e, panesRef.current, widthsRef.current, containerRef.current);
    setDropTarget((prev) =>
      sameTarget(prev, next) ? prev : next,
    );
  }, []);

  const handleDragLeave = useCallback(() => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
      setDropTarget(null);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      const sid = e.dataTransfer.getData(SESSION_DRAG_MIME) as SessionId;
      if (!sid || !sessionIdSet.has(sid)) return;
      const target = dropTargetRef.current;
      setDropTarget(null);
      if (!target) {
        insertAt(panesRef.current.length, sid);
      } else if (target.kind === 'gap') {
        insertAt(target.index, sid);
      } else {
        replacePane(target.index, sid);
      }
      // Reuse the sidebar's selectSession path: it sets the session active
      // and fetches its history when not yet loaded.
      void selectSession(sid);
    },
    [sessionIdSet, insertAt, replacePane, selectSession],
  );

  // --- Render ---

  // No session selected: show the empty state.
  if (panes.length === 0) {
    return (
      <div
        className={styles.acpSplitView}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className={styles.acpSplitEmpty}>{t('chat.emptyState')}</div>
        {isDragOver && (
          <div className={styles.acpSplitDropOverlay} aria-hidden="true">
            <span className={styles.acpSplitDropOverlayText}>{t('splitView.dropToAdd')}</span>
          </div>
        )}
      </div>
    );
  }

  // Unified pane rendering — same path for 1 or N panes.
  return (
    <div
      className={styles.acpSplitView}
      ref={containerRef}
      role="application"
      aria-label={panes.length > 1 ? t('splitView.ariaLabel') : t('sessionView.ariaLabel')}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {panes.map((pane, i) => (
        <Fragment key={pane.paneId}>
          {i > 0 && (
            <SplitResizeHandle
              index={i - 1}
              containerRef={containerRef}
              widthsRef={widthsRef}
              onResize={setWidths}
              ariaLabel={t('splitView.resize')}
            />
          )}
          <Pane
            paneId={pane.paneId}
            sessionId={pane.sessionId}
            knownSessionIds={hadSessionsRef.current ? sessionIdSet : null}
            index={i}
            isActive={i === activePane}
            widthPct={widths[i] ?? 100 / panes.length}
            onSplit={handleSplit}
            canSplit={panes.length < MAX_PANES}
            onClose={handleClosePane}
            onFocus={focusPane}
            onNavigateFile={onNavigateFile}
            extras={headerExtras}
            canClose={panes.length > 1}
            isDropTarget={isDragOver && dropTarget?.kind === 'pane' && dropTarget.index === i}
            dropSide={
              isDragOver && dropTarget?.kind === 'gap' && dropTarget.paneIndex === i
                ? dropTarget.side
                : null
            }
          />
        </Fragment>
      ))}
      {isDragOver && dropTarget?.kind === 'gap' && (
        <div
          className={styles.acpSplitDropInsert}
          style={{ left: dropTarget?.x ?? 0 }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
