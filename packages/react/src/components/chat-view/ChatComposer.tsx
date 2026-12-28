import React, { useCallback, useContext, useRef, useMemo, useState, useEffect, useSyncExternalStore } from 'react';
import {
  FileTextOutlined,
  FolderOutlined,
  CloseOutlined,
  PaperClipOutlined,
  PauseOutlined,
  ArrowUpOutlined,
  InboxOutlined,
  MessageOutlined,
  RightOutlined,
  HistoryOutlined,
  DeleteOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { ContentBlock, AvailableCommand, PromptCapabilities, SessionId } from '@acp-components/core';
import { acpStore } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostSearchFileEntry } from '../../context/PlatformContext';
import { sessionPrefsStore } from '../../hooks/useSessionPrefs';
import {
  createAttachedFile,
  getSessionAttachments,
  setSessionAttachments,
  type ComposerAttachedFile,
} from '../../hooks/useComposerStorage';
import {
  clearAttachmentHistory,
  getAttachmentHistorySnapshot,
  historyEntryToFile,
  hydrateAttachmentHistory,
  recordSentAttachments,
  removeAttachmentHistoryItem,
  subscribeAttachmentHistory,
  type AttachmentHistoryEntry,
  type AttachmentSource,
} from '../../utils/attachmentHistory';
import { showToast } from '../../hooks/useToast';
import { FILE_DRAG_MIME } from '../../constants';
import {
  isAudioPath,
  isImagePath,
  isPdfPath,
  isVideoPath,
  isViewableInFileViewer,
} from '../../utils/viewableFile';
import { CommandPalette } from '../command-palette';
import { useI18n } from '../../i18n';
import styles from './chat-composer.module.scss';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Pure presentational composer. Owns only attachment state + the slash-command
 * palette; the text value is controlled by the caller, and sending / cancelling
 * is delegated entirely to {@link ChatComposerProps.onSend} /
 * {@link ChatComposerProps.onCancel}. The component never touches the prompt
 * action or the acp store - that wiring lives in the host (ChatView,
 * NewSessionView, ...).
 */
export interface ChatComposerProps {
  /** Session id for isolating attachments and history navigation per session. */
  sessionId?: SessionId | null;
  /** Controlled text value. */
  value: string;
  /** Called on every text change. */
  onChange: (value: string) => void;
  /**
   * Send the assembled content blocks (text + attached files, already shaped
   * per `promptCapabilities`). The composer clears its attachments on send;
   * the caller is responsible for clearing the text value (via `onChange`).
   */
  onSend: (blocks: ContentBlock[]) => void | boolean | Promise<void | boolean>;
  /**
   * Immediately send in steer mode (`Ctrl+Enter` / `Cmd+Enter`), flushing any
   * host-queued messages together with the current draft without interrupting
   * ongoing work. When `queuedCount > 0`, may be called with `[]` even if the
   * input box is empty.
   */
  onSteer?: (blocks: ContentBlock[]) => void | Promise<void>;
  /** Number of host-managed queued messages waiting to be sent. */
  queuedCount?: number;
  /** Called when the cancel button is clicked (shown while `isStreaming`). */
  onCancel?: () => void;
  /** Show the cancel button while work is active. */
  isStreaming: boolean;
  /** Keep the send button available alongside cancel for receipt-based submissions. */
  allowSendWhileStreaming?: boolean;
  /** Disable the whole composer (e.g. no session yet). */
  disabled?: boolean;
  /** Override the textarea placeholder. */
  placeholder?: string;
  /** Drives attachment content-block shape (image / resource / link). */
  promptCapabilities?: PromptCapabilities;
  /** Slash-command catalog; when empty the palette never opens. */
  availableCommands?: AvailableCommand[];
  /** Prompt history (oldest → newest) for ↑/↓ recall at the first/last line. */
  history?: string[];
  /** Called after a successful send with the sent text (e.g. to record history). */
  onSent?: (text: string) => void;
  /** Active workspace directory — enables `@` fuzzy file/folder mention autocomplete. */
  workspaceCwd?: string | null;
  /** Optional ref populated with the composer's steer handler (flushes text + attachments). */
  steerTriggerRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  /** Optional controls rendered on the left side of the composer's bottom toolbar (beside Attach). */
  toolbarLeft?: React.ReactNode;
  /** Optional indicators rendered on the right side of the composer's bottom toolbar (beside Send/Cancel). */
  toolbarRight?: React.ReactNode;
}

type AttachedFile = ComposerAttachedFile;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getMentionQuery(value: string, cursorPos: number): { query: string; atIndex: number } | null {
  const beforeCursor = value.slice(0, cursorPos);
  const atIdx = beforeCursor.lastIndexOf('@');

  if (atIdx === -1) return null;
  if (atIdx > 0 && !/\s/.test(beforeCursor[atIdx - 1])) return null;

  const afterAt = beforeCursor.slice(atIdx + 1);
  if (/\s/.test(afterAt)) return null;

  return { query: afterAt, atIndex: atIdx };
}

function getCommandQuery(value: string, cursorPos: number): { query: string; slashIndex: number } | null {
  const beforeCursor = value.slice(0, cursorPos);
  const slashIdx = beforeCursor.lastIndexOf('/');

  if (slashIdx === -1) return null;
  if (slashIdx > 0 && !/\s/.test(beforeCursor[slashIdx - 1])) return null;

  const afterSlash = beforeCursor.slice(slashIdx + 1);
  if (/\s/.test(afterSlash)) return null;

  return { query: afterSlash, slashIndex: slashIdx };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRelativeTime(timestampMs: number, isZh: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin}分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr}小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return isZh ? `${diffDay}天前` : `${diffDay}d ago`;
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const MAX_INLINE_TEXT_EMBED_BYTES = 256 * 1024;

function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

async function tryReadUtf8TextAttachment(file: File): Promise<string | null> {
  if (file.size > MAX_INLINE_TEXT_EMBED_BYTES) return null;
  if (
    isImagePath(file.name) ||
    isPdfPath(file.name) ||
    isVideoPath(file.name) ||
    isAudioPath(file.name) ||
    !isViewableInFileViewer(file.name, file.type)
  ) {
    return null;
  }
  try {
    const buf = await readFileAsArrayBuffer(file);
    const bytes = new Uint8Array(buf);
    const sampleLen = Math.min(bytes.length, 8192);
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0) return null;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

async function buildContentBlocks(
  text: string,
  attachedFiles: AttachedFile[],
  promptCapabilities?: PromptCapabilities,
  options?: {
    workspaceCwd?: string | null;
    uploadFile?: (dir: string, file: File) => Promise<{ path: string; size: number }>;
  },
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];

  for (const af of attachedFiles) {
    const { file } = af;
    if (file.type.startsWith('image/')) {
      const data = await fileToBase64(file);
      blocks.push({
        type: 'image',
        data,
        mimeType: file.type,
        uri: `file://${file.name}`,
        _meta: null,
        annotations: null,
      });
    } else {
      let uploadedPath: string | null = null;
      let uri = `file://${file.name}`;
      if (options?.uploadFile && options.workspaceCwd) {
        try {
          const destDir = `${options.workspaceCwd.replace(/[/\\]+$/, '')}/.acp-uploads`;
          const uploaded = await options.uploadFile(destDir, file);
          if (uploaded?.path) {
            uploadedPath = uploaded.path;
            uri = `file://${uploaded.path}`;
          }
        } catch {
          // Fall back to filename URI if host upload fails
        }
      }
      if (promptCapabilities?.embeddedContext) {
        // ACP v1 servers such as `agy acp` extract `EmbeddedResource.InlineText`
        // (`resource.text`) and drop binary `resource.blob`. Embed UTF-8 text
        // directly when small, and pass the real on-disk path for large/binary
        // documents (PDF, Office, etc.) so the agent can inspect them via read_file.
        const inlineText = await tryReadUtf8TextAttachment(file);
        if (inlineText !== null) {
          const wrappedText = uploadedPath
            ? `[Attached file: ${uploadedPath}]\n${inlineText}`
            : inlineText;
          blocks.push({
            type: 'resource',
            resource: {
              text: wrappedText,
              uri,
              mimeType: file.type || 'text/plain',
            },
            _meta: null,
            annotations: null,
          });
        } else if (uploadedPath) {
          blocks.push({
            type: 'resource',
            resource: {
              text: `[Attached file saved at ${uploadedPath} (${file.name}, ${formatFileSize(file.size)}, ${file.type || 'application/octet-stream'}). Use read_file on this path to inspect its contents.]`,
              uri,
              mimeType: file.type || undefined,
            },
            _meta: null,
            annotations: null,
          });
        } else {
          const data = await fileToBase64(file);
          blocks.push({
            type: 'resource',
            resource: {
              blob: data,
              uri,
              mimeType: file.type || undefined,
            },
            _meta: null,
            annotations: null,
          });
        }
      } else {
        blocks.push({
          type: 'resource_link',
          uri,
          name: file.name,
          mimeType: file.type || undefined,
          size: file.size,
          _meta: null,
          annotations: null,
        });
      }
    }
  }

  if (text.trim()) {
    blocks.push({ type: 'text', text, _meta: null, annotations: null });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// ChatComposer
// ---------------------------------------------------------------------------

export function ChatComposer({
  sessionId,
  value,
  onChange,
  onSend,
  onSteer,
  queuedCount = 0,
  onCancel,
  isStreaming,
  allowSendWhileStreaming = false,
  disabled = false,
  placeholder,
  promptCapabilities,
  availableCommands,
  onSent,
  workspaceCwd,
  steerTriggerRef,
  toolbarLeft,
  toolbarRight,
}: ChatComposerProps) {
  const platform = useContext(PlatformContext);
  const searchFilesFn = platform?.fs?.searchFiles;
  const uploadFileFn = platform?.fs?.uploadFile;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  const [activeIndex, setActiveIndex] = useState(0);
  const [attachedFiles, setAttachedFilesState] = useState<AttachedFile[]>(() =>
    getSessionAttachments(sessionId),
  );
  const [cursorPos, setCursorPos] = useState<number>(value.length);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;

  const [isDragOver, setIsDragOver] = useState(false);
  const [paletteSuppressed, setPaletteSuppressed] = useState(false);
  const [mentionSuppressed, setMentionSuppressed] = useState(false);
  const [mentionResults, setMentionResults] = useState<HostSearchFileEntry[]>([]);
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [showAttachHistory, setShowAttachHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'image' | 'file'>('all');
  const attachGroupRef = useRef<HTMLDivElement>(null);
  const historyPopoverRef = useRef<HTMLDivElement>(null);
  const lastEscTimeRef = useRef<number>(0);

  const attachmentHistory = useSyncExternalStore(
    subscribeAttachmentHistory,
    getAttachmentHistorySnapshot,
    getAttachmentHistorySnapshot,
  );

  useEffect(() => {
    void hydrateAttachmentHistory();
  }, []);

  useEffect(() => {
    if (!showAttachHistory) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (historyPopoverRef.current?.contains(target) || attachGroupRef.current?.contains(target))
      ) {
        return;
      }
      setShowAttachHistory(false);
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowAttachHistory(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [showAttachHistory]);

  // Synchronously swap isolated attachments when switching sessions so
  // Session A's attachments never leak into Session B.
  if (prevSessionId !== sessionId) {
    setPrevSessionId(sessionId);
    setAttachedFilesState(getSessionAttachments(sessionId));
    setIsDragOver(false);
    setPaletteSuppressed(false);
    setMentionSuppressed(false);
    setShowAttachHistory(false);
  }

  const setAttachedFiles = useCallback(
    (updater: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) => {
      const sid = sessionIdRef.current;
      setAttachedFilesState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        setSessionAttachments(sid, next);
        return next;
      });
    },
    [],
  );

  const syncCaret = useCallback(() => {
    const pos = textareaRef.current?.selectionStart;
    if (typeof pos === 'number') {
      setCursorPos(pos);
    }
  }, []);

  const effectiveCursorPos = Math.min(cursorPos, value.length);

  const commandState = useMemo(() => {
    if (!availableCommands || availableCommands.length === 0) return null;
    const pos = textareaRef.current?.selectionStart ?? effectiveCursorPos;
    return getCommandQuery(value, pos);
  }, [value, availableCommands, effectiveCursorPos]);

  const showPalette = commandState !== null && !paletteSuppressed;

  const mentionState = useMemo(() => {
    if (showPalette) return null;
    if (!workspaceCwd || !searchFilesFn) {
      // Still allow @session mentions even without host fs search
      const pos = textareaRef.current?.selectionStart ?? effectiveCursorPos;
      const m = getMentionQuery(value, pos);
      if (m && m.query.toLowerCase().startsWith('session')) return m;
      return null;
    }
    const pos = textareaRef.current?.selectionStart ?? effectiveCursorPos;
    return getMentionQuery(value, pos);
  }, [value, workspaceCwd, searchFilesFn, showPalette, effectiveCursorPos]);

  const showMention = mentionState !== null && !mentionSuppressed;

  interface MentionOption {
    key: string;
    kind: 'file' | 'directory' | 'session';
    name: string;
    detail: string;
    insertText: string;
    drillPrefix?: string;
  }

  const sessionMentionOptions = useMemo<MentionOption[]>(() => {
    if (!showMention || !mentionState) return [];
    const rawQ = mentionState.query.trim().toLowerCase();
    const isExplicit = rawQ.startsWith('session:') || rawQ.startsWith('session');
    const q = rawQ.startsWith('session:') ? rawQ.slice(8).trim() : isExplicit ? '' : rawQ;
    if (!isExplicit && q.length < 2) return [];
    const customTitles = sessionPrefsStore.getState().titles;
    const out: MentionOption[] = [];
    for (const ws of acpStore.getState().workspaces.values()) {
      for (const s of ws.sessions.values()) {
        const title = customTitles[s.id] || s.title || s.id.slice(0, 8);
        if (!q || title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) {
          out.push({
            key: `session:${s.id}`,
            kind: 'session',
            name: title,
            detail: `session:${s.id.slice(0, 8)}`,
            insertText: `conversation://${s.id}`,
          });
        }
        if (out.length >= 6) break;
      }
      if (out.length >= 6) break;
    }
    return out;
  }, [showMention, mentionState]);

  const mentionOptions = useMemo<MentionOption[]>(() => {
    const fileOpts: MentionOption[] = mentionResults.map((entry) => ({
      key: entry.path,
      kind: entry.kind,
      name: entry.name,
      detail: entry.relPath,
      insertText: `@${entry.relPath}`,
      drillPrefix: entry.kind === 'directory' ? `${entry.relPath.replace(/\/+$/, '')}/` : undefined,
    }));
    return [...fileOpts, ...sessionMentionOptions];
  }, [mentionResults, sessionMentionOptions]);

  const drillMentionFolder = useCallback(
    (option: MentionOption) => {
      if (!mentionState || !option.drillPrefix) return;
      const before = value.slice(0, mentionState.atIndex);
      const pos = textareaRef.current?.selectionStart ?? value.length;
      const after = value.slice(pos);
      const insertion = `@${option.drillPrefix}`;
      const newValue = before + insertion + after;
      onChange(newValue);
      setMentionActiveIndex(0);
      setMentionSuppressed(false);
      const cursorTarget = before.length + insertion.length;
      setCursorPos(cursorTarget);
      setTimeout(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(cursorTarget, cursorTarget);
        }
      }, 0);
    },
    [value, mentionState, onChange],
  );

  const selectMentionOption = useCallback(
    (option: MentionOption) => {
      if (!mentionState) return;
      const before = value.slice(0, mentionState.atIndex);
      const pos = textareaRef.current?.selectionStart ?? value.length;
      const after = value.slice(pos);
      const insertion = `${option.insertText} `;
      const newValue = before + insertion + after;
      onChange(newValue);
      setMentionActiveIndex(0);
      setMentionSuppressed(true);
      const cursorTarget = before.length + insertion.length;
      setCursorPos(cursorTarget);
      setTimeout(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(cursorTarget, cursorTarget);
        }
      }, 0);
    },
    [value, mentionState, onChange],
  );

  const mentionQuery = mentionState?.query;
  useEffect(() => {
    if (!showMention || mentionQuery === undefined || !workspaceCwd || !searchFilesFn) {
      setMentionResults([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void searchFilesFn(workspaceCwd, mentionQuery, 20)
        .then((entries) => {
          if (!cancelled) {
            setMentionResults(entries);
            setMentionActiveIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setMentionResults([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [showMention, mentionQuery, workspaceCwd, searchFilesFn]);

  const closeMention = useCallback(() => {
    setMentionActiveIndex(0);
    setMentionSuppressed(true);
  }, []);

  const filteredCommands = useMemo(() => {
    if (!commandState || !commandState.query) return availableCommands ?? [];
    const q = commandState.query.toLowerCase();
    return (availableCommands ?? []).filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q)
    );
  }, [availableCommands, commandState]);

  const closePalette = useCallback(() => {
    setActiveIndex(0);
    setPaletteSuppressed(true);
  }, []);

  const selectCommand = useCallback(
    (cmd: AvailableCommand) => {
      if (!commandState) return;
      const before = value.slice(0, commandState.slashIndex);
      const cursorPos = textareaRef.current?.selectionStart ?? commandState.slashIndex;
      const after = value.slice(cursorPos);
      const insertion = `/${cmd.name} `;
      const newValue = before + insertion + after;
      onChange(newValue);
      setActiveIndex(0);
      setPaletteSuppressed(true);
      const cursorTarget = before.length + insertion.length;
      setTimeout(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(cursorTarget, cursorTarget);
        }
      }, 0);
    },
    [value, commandState, onChange]
  );

  const removeSentAttachments = useCallback(
    (capturedSessionId: SessionId | null | undefined, sentIds: Set<string>) => {
      if (sentIds.size === 0) return;
      const remaining = getSessionAttachments(capturedSessionId).filter((af) => !sentIds.has(af.id));
      setSessionAttachments(capturedSessionId, remaining);
      if (sessionIdRef.current === capturedSessionId) {
        setAttachedFilesState((prev) => prev.filter((af) => !sentIds.has(af.id)));
      }
    },
    [],
  );

  const restoreSentAttachments = useCallback(
    (capturedSessionId: SessionId | null | undefined, sentFiles: AttachedFile[]) => {
      if (sentFiles.length === 0) return;
      const currentCached = getSessionAttachments(capturedSessionId);
      const cachedIds = new Set(currentCached.map((af) => af.id));
      const mergedCached = [
        ...sentFiles.filter((af) => !cachedIds.has(af.id)),
        ...currentCached,
      ];
      setSessionAttachments(capturedSessionId, mergedCached);
      if (sessionIdRef.current === capturedSessionId) {
        setAttachedFilesState((prev) => {
          const prevIds = new Set(prev.map((af) => af.id));
          return [...sentFiles.filter((af) => !prevIds.has(af.id)), ...prev];
        });
      }
    },
    [],
  );

  const sendText = useCallback(
    async (text: string) => {
      if ((!text.trim() && attachedFiles.length === 0) || disabled) return;
      const capturedSessionId = sessionIdRef.current;
      const sentFiles = attachedFiles;
      const sentIds = new Set(sentFiles.map((af) => af.id));
      setShowAttachHistory(false);
      // Clear sent chips immediately by stable id so async preview/upload work
      // cannot leave stale attachments behind or trigger duplicate sends.
      removeSentAttachments(capturedSessionId, sentIds);
      let blocks: ContentBlock[];
      let result: void | boolean;
      try {
        blocks = await buildContentBlocks(text, sentFiles, promptCapabilities, {
          workspaceCwd,
          uploadFile: uploadFileFn,
        });
        result = await onSend(blocks);
      } catch (err) {
        restoreSentAttachments(capturedSessionId, sentFiles);
        throw err;
      }
      if (result === false) {
        restoreSentAttachments(capturedSessionId, sentFiles);
        return;
      }
      if (sentFiles.length > 0) {
        void recordSentAttachments(
          sentFiles.map((af) => ({
            file: af.file,
            source: af.source ?? 'upload',
            previewUrl: af.previewUrl,
            sessionId: capturedSessionId,
          })),
        );
      }
      onSent?.(text);
    },
    [
      disabled,
      attachedFiles,
      removeSentAttachments,
      restoreSentAttachments,
      onSend,
      promptCapabilities,
      workspaceCwd,
      uploadFileFn,
      onSent,
    ],
  );

  const handleSend = useCallback(async () => {
    await sendText(value);
  }, [value, sendText]);

  const handleSteer = useCallback(async () => {
    if (disabled) return;
    const sentFiles = attachedFiles;
    const hasInput = value.trim().length > 0 || sentFiles.length > 0;
    if (!hasInput && queuedCount === 0) return;
    const capturedSessionId = sessionIdRef.current;
    const sentIds = new Set(sentFiles.map((af) => af.id));
    setShowAttachHistory(false);
    removeSentAttachments(capturedSessionId, sentIds);
    let blocks: ContentBlock[];
    try {
      blocks = hasInput
        ? await buildContentBlocks(value, sentFiles, promptCapabilities, {
            workspaceCwd,
            uploadFile: uploadFileFn,
          })
        : [];
      if (onSteer) {
        await onSteer(blocks);
      } else if (hasInput) {
        const result = await onSend(blocks);
        if (result === false) {
          restoreSentAttachments(capturedSessionId, sentFiles);
          return;
        }
      }
    } catch (err) {
      restoreSentAttachments(capturedSessionId, sentFiles);
      throw err;
    }
    if (sentFiles.length > 0) {
      void recordSentAttachments(
        sentFiles.map((af) => ({
          file: af.file,
          source: af.source ?? 'upload',
          previewUrl: af.previewUrl,
          sessionId: capturedSessionId,
        })),
      );
    }
    if (hasInput) {
      onSent?.(value);
    }
  }, [
    disabled,
    value,
    attachedFiles,
    queuedCount,
    removeSentAttachments,
    restoreSentAttachments,
    promptCapabilities,
    workspaceCwd,
    uploadFileFn,
    onSteer,
    onSend,
    onSent,
  ]);

  useEffect(() => {
    if (!steerTriggerRef) return;
    steerTriggerRef.current = handleSteer;
    return () => {
      if (steerTriggerRef.current === handleSteer) {
        steerTriggerRef.current = null;
      }
    };
  }, [steerTriggerRef, handleSteer]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.nativeEvent?.isComposing) return;

      if (showPalette) {
        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault();
            setActiveIndex((i) => Math.min(i + 1, Math.max(0, filteredCommands.length - 1)));
            return;
          case 'ArrowUp':
            e.preventDefault();
            setActiveIndex((i) => Math.max(i - 1, 0));
            return;
          case 'Enter':
            if (!e.shiftKey && !e.ctrlKey && !e.metaKey && filteredCommands[activeIndex]) {
              e.preventDefault();
              selectCommand(filteredCommands[activeIndex]);
              return;
            }
            break;
          case 'Escape':
            e.preventDefault();
            closePalette();
            return;
          case 'Tab':
            if (filteredCommands[activeIndex]) {
              e.preventDefault();
              selectCommand(filteredCommands[activeIndex]);
              return;
            }
            break;
        }
      }

      if (showMention) {
        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault();
            setMentionActiveIndex((i) => Math.min(i + 1, Math.max(0, mentionOptions.length - 1)));
            return;
          case 'ArrowUp':
            e.preventDefault();
            setMentionActiveIndex((i) => Math.max(i - 1, 0));
            return;
          case 'Enter':
            if (!e.shiftKey && !e.ctrlKey && !e.metaKey && mentionOptions[mentionActiveIndex]) {
              e.preventDefault();
              selectMentionOption(mentionOptions[mentionActiveIndex]);
              return;
            }
            break;
          case 'Tab':
            if (mentionOptions[mentionActiveIndex]) {
              e.preventDefault();
              const opt = mentionOptions[mentionActiveIndex];
              if (opt.kind === 'directory' && opt.drillPrefix) {
                drillMentionFolder(opt);
              } else {
                selectMentionOption(opt);
              }
              return;
            }
            break;
          case 'Escape':
            e.preventDefault();
            closeMention();
            return;
        }
      }

      // Double-Escape while streaming cancels generation cleanly without losing draft or queue.
      if (e.key === 'Escape' && !showPalette && !showMention && isStreaming && onCancel) {
        const now = Date.now();
        if (now - lastEscTimeRef.current <= 550) {
          lastEscTimeRef.current = 0;
          e.preventDefault();
          onCancel();
        } else {
          lastEscTimeRef.current = now;
          showToast({
            kind: 'info',
            message: isZh ? '再按一次 Esc 停止当前生成' : 'Press Esc again to stop generation',
            durationMs: 1400,
          });
        }
        return;
      }

      // Shift+Enter inserts a newline (default textarea behavior).
      if (e.key === 'Enter' && e.shiftKey) {
        return;
      }

      // Ctrl+Enter / Cmd+Enter sends immediately in steer mode (including all queued messages).
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (showPalette) closePalette();
        if (showMention) closeMention();
        void handleSteer();
        return;
      }

      if (e.key === 'Enter' && !showPalette && !showMention) {
        e.preventDefault();
        void handleSend();
      }
    },
    [
      showPalette,
      filteredCommands,
      activeIndex,
      selectCommand,
      closePalette,
      showMention,
      mentionOptions,
      mentionActiveIndex,
      selectMentionOption,
      drillMentionFolder,
      closeMention,
      isStreaming,
      onCancel,
      isZh,
      handleSend,
      handleSteer,
    ]
  );

  // Auto-resize the textarea to fit its content (capped by CSS max-height so
  // long drafts scroll internally instead of growing the layout indefinitely).
  const autoResize = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, []);

  useEffect(() => {
    autoResize();
  }, [value, autoResize]);

  // Reusable attachment path shared by the file input, drag-and-drop, paste, and history re-attach.
  const addFiles = useCallback(
    (
      files: File[],
      source: AttachmentSource = 'upload',
      precomputedPreviews?: ReadonlyMap<File, string | null>,
    ) => {
      if (files.length === 0) return;
      const capturedSessionId = sessionIdRef.current;
      const newEntries: AttachedFile[] = files.map((file) =>
        createAttachedFile(file, source, precomputedPreviews?.get(file) ?? null),
      );
      setAttachedFiles((prev) => [...prev, ...newEntries]);

      // Generate previews for image files asynchronously, updating strictly by
      // entry id so already-sent/removed items are never resurrected.
      for (const entry of newEntries) {
        if (entry.file.type.startsWith('image/') && !entry.previewUrl) {
          const reader = new FileReader();
          reader.onload = () => {
            const previewUrl = reader.result as string;
            const updated: AttachedFile = { ...entry, previewUrl };
            if (capturedSessionId) {
              const cached = getSessionAttachments(capturedSessionId);
              if (cached.some((af) => af.id === entry.id)) {
                setSessionAttachments(
                  capturedSessionId,
                  cached.map((af) => (af.id === entry.id ? updated : af)),
                );
              }
            }
            if (sessionIdRef.current === capturedSessionId) {
              setAttachedFilesState((prev) =>
                prev.some((af) => af.id === entry.id)
                  ? prev.map((af) => (af.id === entry.id ? updated : af))
                  : prev,
              );
            }
          };
          reader.readAsDataURL(entry.file);
        }
      }
    },
    [setAttachedFiles],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (disabled) return;
    const types = Array.from(e.dataTransfer.types);
    if (types.includes('Files') || types.includes(FILE_DRAG_MIME)) {
      e.preventDefault();
      setIsDragOver(true);
    }
  }, [disabled]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related === null || !e.currentTarget.contains(related)) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (disabled) return;
    e.preventDefault();
    setIsDragOver(false);
    const draggedPath =
      typeof e.dataTransfer?.getData === 'function'
        ? e.dataTransfer.getData(FILE_DRAG_MIME)
        : '';
    if (draggedPath) {
      const normalizedCwd = workspaceCwd ? workspaceCwd.replace(/[/\\]+$/, '') : '';
      const rel =
        normalizedCwd && draggedPath.startsWith(normalizedCwd + '/')
          ? draggedPath.slice(normalizedCwd.length + 1)
          : draggedPath;
      const ta = textareaRef.current;
      const pos = ta?.selectionStart ?? value.length;
      const prefix = pos > 0 && !/\s/.test(value[pos - 1]) ? ' ' : '';
      const insertion = `${prefix}@${rel} `;
      const next = value.slice(0, pos) + insertion + value.slice(pos);
      const target = pos + insertion.length;
      setMentionSuppressed(true);
      setCursorPos(target);
      onChange(next);
      setTimeout(() => {
        if (ta) {
          ta.focus();
          ta.setSelectionRange(target, target);
        }
      }, 0);
      return;
    }
    addFiles(Array.from(e.dataTransfer.files ?? []));
  }, [disabled, workspaceCwd, value, onChange, addFiles]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    if (disabled) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const rawFile = item.getAsFile();
        if (rawFile) {
          if (rawFile.type.startsWith('image/') && (!rawFile.name || rawFile.name === 'image.png')) {
            const ext = rawFile.type.split('/')[1] || 'png';
            files.push(new File([rawFile], `screenshot-${Date.now()}.${ext}`, { type: rawFile.type }));
          } else {
            files.push(rawFile);
          }
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files, 'paste');
    }
  }, [disabled, addFiles]);

  const handleAttachClick = useCallback(() => {
    setShowAttachHistory(false);
    fileInputRef.current?.click();
  }, []);

  const handleFilesChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    addFiles(files, 'upload');
    // Reset input so the same file can be re-selected.
    e.target.value = '';
  }, [addFiles]);

  const handleReattachHistoryItem = useCallback(
    (entry: AttachmentHistoryEntry) => {
      const file = historyEntryToFile(entry);
      const previews = new Map<File, string | null>([[file, entry.previewUrl]]);
      addFiles([file], entry.source, previews);
      setShowAttachHistory(false);
      textareaRef.current?.focus();
    },
    [addFiles],
  );

  const handleRemoveFile = useCallback((id: string) => {
    setAttachedFiles((prev) => prev.filter((af) => af.id !== id));
  }, [setAttachedFiles]);

  const imageHistoryCount = useMemo(
    () => attachmentHistory.filter((item) => item.type.startsWith('image/')).length,
    [attachmentHistory],
  );
  const fileHistoryCount = attachmentHistory.length - imageHistoryCount;
  const filteredAttachmentHistory = useMemo(() => {
    if (historyFilter === 'image') {
      return attachmentHistory.filter((item) => item.type.startsWith('image/'));
    }
    if (historyFilter === 'file') {
      return attachmentHistory.filter((item) => !item.type.startsWith('image/'));
    }
    return attachmentHistory;
  }, [attachmentHistory, historyFilter]);

  const prevQuery = useRef(commandState?.query);
  if (commandState?.query !== prevQuery.current) {
    prevQuery.current = commandState?.query;
    if (activeIndex !== 0) {
      setActiveIndex(0);
    }
  }

  const hasDraft = value.trim().length > 0 || attachedFiles.length > 0;
  const canSend = hasDraft && !disabled;
  const showCancelAction = isStreaming && (!hasDraft || !allowSendWhileStreaming);
  const hasToolbar = Boolean(toolbarLeft || toolbarRight);

  const attachButton = (
    <div ref={attachGroupRef} className={styles.acpChatComposerAttachGroup}>
      <button
        type="button"
        className={styles.acpChatComposerAttachBtn}
        onClick={handleAttachClick}
        disabled={disabled}
        aria-label={t('composer.attachFileAriaLabel')}
        title={t('composer.attachFile')}
      >
        <PaperClipOutlined />
      </button>
      <button
        type="button"
        className={`${styles.acpChatComposerHistoryBtn}${
          showAttachHistory ? ` ${styles.acpChatComposerHistoryBtnActive}` : ''
        }`}
        onClick={() => setShowAttachHistory((open) => !open)}
        disabled={disabled}
        aria-label={isZh ? '最近发送的文件与图片' : 'Recent files and images'}
        aria-expanded={showAttachHistory}
        title={
          attachmentHistory.length > 0
            ? isZh
              ? `最近发送的附件 (${attachmentHistory.length})`
              : `Recent attachments (${attachmentHistory.length})`
            : isZh
              ? '最近发送的文件与图片'
              : 'Recent files & images'
        }
      >
        <HistoryOutlined />
        {attachmentHistory.length > 0 && (
          <span className={styles.acpChatComposerHistoryCount}>{attachmentHistory.length}</span>
        )}
      </button>
    </div>
  );

  const primaryActionButton = showCancelAction ? (
    <button
      type="button"
      className={styles.acpChatComposerCancel}
      onClick={onCancel}
      disabled={!onCancel}
      aria-label={t('composer.cancelAriaLabel')}
      title={t('composer.cancel')}
    >
      <PauseOutlined />
    </button>
  ) : (
    <button
      type="button"
      className={styles.acpChatComposerSend}
      onClick={handleSend}
      disabled={!canSend}
      aria-label={t('composer.sendAriaLabel')}
      title={isStreaming ? t('composer.queue') : t('composer.send')}
    >
      <ArrowUpOutlined />
    </button>
  );

  const textareaEl = (
    <textarea
      ref={textareaRef}
      className={`${styles.acpChatComposerInput}${hasToolbar ? '' : ` ${styles.acpChatComposerInputInline}`}`}
      placeholder={
        placeholder ??
        (isStreaming ? t('composer.placeholderStreaming') : t('composer.placeholder'))
      }
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
        setCursorPos(e.target.selectionStart ?? e.target.value.length);
        setActiveIndex(0);
        setPaletteSuppressed(false);
        setMentionSuppressed(false);
      }}
      onSelect={syncCaret}
      onClick={syncCaret}
      onKeyUp={syncCaret}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      onBlur={() => {
        if (showPalette) closePalette();
        if (showMention) closeMention();
      }}
      rows={1}
      disabled={disabled}
      aria-label={t('composer.ariaLabel')}
    />
  );

  return (
    <div
      className={styles.acpChatComposer}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {showPalette && (
        <CommandPalette
          inline
          open
          query={commandState.query}
          activeIndex={activeIndex}
          commands={availableCommands!}
          onSelect={selectCommand}
          onClose={closePalette}
          className={styles.acpComposerPalette}
        />
      )}
      {showMention && (
        <div
          className={styles.acpMentionPalette}
          role="listbox"
          aria-label={isZh ? '引用工作区文件或会话' : 'Reference workspace files or sessions'}
        >
          <div className={styles.acpMentionHeader}>
            <span>
              {mentionState?.query.includes('/')
                ? `@${mentionState.query.slice(0, mentionState.query.lastIndexOf('/') + 1)}`
                : isZh ? '引用文件或 @session' : 'Mention files or @session'}
            </span>
            <span className={styles.acpMentionHeaderHint}>
              {isZh ? 'Tab 进入目录 · Enter 插入' : 'Tab drill folder · Enter insert'}
            </span>
          </div>
          {mentionLoading && mentionOptions.length === 0 ? (
            <div className={styles.acpMentionEmpty}>
              {isZh ? '正在搜索文件…' : 'Searching files…'}
            </div>
          ) : mentionOptions.length === 0 ? (
            <div className={styles.acpMentionEmpty}>
              {isZh ? '未找到匹配项' : 'No matching items'}
            </div>
          ) : (
            mentionOptions.map((opt, idx) => (
              <div
                key={opt.key}
                role="option"
                aria-selected={idx === mentionActiveIndex}
                className={`${styles.acpMentionItem}${
                  idx === mentionActiveIndex ? ` ${styles.acpMentionItemActive}` : ''
                }`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  selectMentionOption(opt);
                }}
              >
                <span className={styles.acpMentionIcon}>
                  {opt.kind === 'directory' ? (
                    <FolderOutlined />
                  ) : opt.kind === 'session' ? (
                    <MessageOutlined />
                  ) : (
                    <FileTextOutlined />
                  )}
                </span>
                <span className={styles.acpMentionName}>{opt.name}</span>
                <span className={styles.acpMentionPath}>{opt.detail}</span>
                {opt.kind === 'directory' && opt.drillPrefix && (
                  <button
                    type="button"
                    className={styles.acpMentionDrillBtn}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      drillMentionFolder(opt);
                    }}
                    title={isZh ? '进入目录 (Tab)' : 'Browse folder (Tab)'}
                    aria-label={isZh ? '进入目录' : 'Browse folder'}
                  >
                    <RightOutlined />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}
      {showAttachHistory && (
        <div
          ref={historyPopoverRef}
          className={styles.acpAttachHistoryPopover}
          role="dialog"
          aria-label={isZh ? '最近发送的文件与图片' : 'Recent files and images'}
        >
          <div className={styles.acpAttachHistoryHeader}>
            <span className={styles.acpAttachHistoryTitle}>
              {isZh ? '最近发送' : 'Recent attachments'}
            </span>
            <div className={styles.acpAttachHistoryHeaderActions}>
              <button
                type="button"
                className={styles.acpAttachHistoryActionBtn}
                onClick={handleAttachClick}
                title={isZh ? '选择本地文件' : 'Upload from computer'}
              >
                <UploadOutlined />
                <span>{isZh ? '上传' : 'Upload'}</span>
              </button>
              {attachmentHistory.length > 0 && (
                <button
                  type="button"
                  className={styles.acpAttachHistoryActionBtn}
                  onClick={() => void clearAttachmentHistory()}
                  title={isZh ? '清空附件历史' : 'Clear history'}
                >
                  <DeleteOutlined />
                  <span>{isZh ? '清空' : 'Clear'}</span>
                </button>
              )}
            </div>
          </div>
          {attachmentHistory.length > 0 && (
            <div className={styles.acpAttachHistoryFilters} role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={historyFilter === 'all'}
                className={`${styles.acpAttachHistoryFilter}${
                  historyFilter === 'all' ? ` ${styles.acpAttachHistoryFilterActive}` : ''
                }`}
                onClick={() => setHistoryFilter('all')}
              >
                {isZh ? `全部 ${attachmentHistory.length}` : `All ${attachmentHistory.length}`}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={historyFilter === 'image'}
                className={`${styles.acpAttachHistoryFilter}${
                  historyFilter === 'image' ? ` ${styles.acpAttachHistoryFilterActive}` : ''
                }`}
                onClick={() => setHistoryFilter('image')}
              >
                {isZh ? `图片 ${imageHistoryCount}` : `Images ${imageHistoryCount}`}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={historyFilter === 'file'}
                className={`${styles.acpAttachHistoryFilter}${
                  historyFilter === 'file' ? ` ${styles.acpAttachHistoryFilterActive}` : ''
                }`}
                onClick={() => setHistoryFilter('file')}
              >
                {isZh ? `文件 ${fileHistoryCount}` : `Files ${fileHistoryCount}`}
              </button>
            </div>
          )}
          <div className={styles.acpAttachHistoryList}>
            {filteredAttachmentHistory.length === 0 ? (
              <div className={styles.acpAttachHistoryEmpty}>
                <span>
                  {attachmentHistory.length === 0
                    ? isZh
                      ? '发送过的文件和粘贴的图片会自动保存在这里，点击即可再次附加。'
                      : 'Sent files and pasted images are saved here for quick reuse.'
                    : isZh
                      ? '当前分类暂无记录'
                      : 'No items in this category'}
                </span>
              </div>
            ) : (
              filteredAttachmentHistory.map((entry) => (
                <div
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  className={styles.acpAttachHistoryItem}
                  onClick={() => handleReattachHistoryItem(entry)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleReattachHistoryItem(entry);
                    }
                  }}
                >
                  {entry.previewUrl ? (
                    <img
                      src={entry.previewUrl}
                      alt={entry.name}
                      className={styles.acpAttachHistoryThumb}
                    />
                  ) : (
                    <span className={styles.acpAttachHistoryThumb}>
                      <FileTextOutlined />
                    </span>
                  )}
                  <div className={styles.acpAttachHistoryMeta}>
                    <div className={styles.acpAttachHistoryName}>{entry.name}</div>
                    <div className={styles.acpAttachHistorySub}>
                      <span className={styles.acpAttachHistorySource}>
                        {entry.source === 'paste'
                          ? isZh
                            ? '粘贴'
                            : 'Pasted'
                          : isZh
                            ? '文件'
                            : 'File'}
                      </span>
                      <span>{formatFileSize(entry.size)}</span>
                      <span>·</span>
                      <span>{formatRelativeTime(entry.sentAt, isZh)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.acpAttachHistoryRemove}
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeAttachmentHistoryItem(entry.id);
                    }}
                    aria-label={isZh ? `删除 ${entry.name}` : `Remove ${entry.name}`}
                    title={isZh ? '从历史记录移除' : 'Remove from history'}
                  >
                    <CloseOutlined />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
      <div className={styles.acpChatComposerForm}>
        <div className={styles.acpChatComposerBody}>
          {attachedFiles.length > 0 && (
            <div className={styles.acpChatComposerFileList}>
              {attachedFiles.map((af) => (
                <div key={af.id} className={styles.acpChatComposerFileChip}>
                  {af.previewUrl ? (
                    <img src={af.previewUrl} alt={af.file.name} className={styles.acpChatComposerFileThumb} />
                  ) : (
                    <span className={styles.acpChatComposerFileThumb}><FileTextOutlined /></span>
                  )}
                  <span className={styles.acpChatComposerFileName}>{af.file.name}</span>
                  <span className={styles.acpChatComposerFileSize}>{formatFileSize(af.file.size)}</span>
                  <button
                    type="button"
                    className={styles.acpChatComposerFileRemove}
                    onClick={() => handleRemoveFile(af.id)}
                    aria-label={t('composer.removeFileAriaLabel')}
                  >
                    <CloseOutlined />
                  </button>
                </div>
              ))}
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={handleFilesChange}
          />
          {hasToolbar ? (
            <>
              {textareaEl}
              <div className={styles.acpChatComposerActions}>
                <div className={styles.acpChatComposerActionsLeft}>
                  {attachButton}
                  {toolbarLeft}
                </div>
                <div className={styles.acpChatComposerActionsRight}>
                  {toolbarRight}
                  {primaryActionButton}
                </div>
              </div>
            </>
          ) : (
            <div className={styles.acpChatComposerInlineRow}>
              {attachButton}
              {textareaEl}
              {primaryActionButton}
            </div>
          )}
        </div>
      </div>

      {isDragOver && (
        <div className={styles.acpChatComposerDropOverlay} aria-hidden="true">
          <span className={styles.acpChatComposerDropIcon}><InboxOutlined /></span>
          <span className={styles.acpChatComposerDropText}>{t('composer.dropFiles')}</span>
        </div>
      )}
    </div>
  );
}
