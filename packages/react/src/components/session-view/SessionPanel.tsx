import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  BranchesOutlined,
  CheckCircleFilled,
  CheckCircleOutlined,
  CheckOutlined,
  CloseOutlined,
  DiffOutlined,
  DownloadOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FileSearchOutlined,
  FileTextOutlined,
  FolderAddOutlined,
  HistoryOutlined,
  InboxOutlined,
  MinusOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  SendOutlined,
  UndoOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { SessionId } from '@acp-components/core';
import {
  canonicalFsPath,
  expandDirectory,
  isSameFsPath,
  refreshFileTree,
  refreshNode,
  revealFileInTree,
} from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type {
  HostContentSearchMatch,
  HostGitChangedFile,
  HostGitCommit,
  HostGitDiffScope,
  HostGitStatus,
  HostSessionArtifact,
} from '../../context/PlatformContext';
import { useFileTree } from '../../hooks/useFileTree';
import { useFileViewer } from '../../hooks/useFileViewer';
import { useSessionIsStreaming } from '../../hooks/useSession';
import { gitDiffViewerStore } from '../../hooks/useGitDiffViewer';
import { resolveTerminalSessionKey, workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { useResizable } from '../../hooks/useResizable';
import { useI18n } from '../../i18n';
import { FileTree, type DroppedUploadFile } from '../file-tree/FileTree';
import { ResizeHandle } from '../workbench/ResizeHandle';
import styles from './session-panel.module.scss';

// ---------------------------------------------------------------------------
// Types (re-exported by SessionView for the public API)
// ---------------------------------------------------------------------------

export type SessionViewTabId = string;

export interface SessionViewTab {
  id: SessionViewTabId;
  label: string;
  icon?: React.ReactNode;
  content: React.ReactNode;
  onClose?: () => void;
  disabled?: boolean;
}

export const SESSION_VIEW_TAB_FILES = 'files';
export const SESSION_VIEW_TAB_CHANGES = 'changes';
export const SESSION_VIEW_TAB_ARTIFACTS = 'artifacts';
export const SESSION_VIEW_TAB_SEARCH = 'search';

// ---------------------------------------------------------------------------
// Files tab body — tree + upload + new folder + show hidden + filter
// ---------------------------------------------------------------------------

const EMPTY_EXPANDED_DIRS: readonly string[] = [];

function getAncestorDirectories(cwd: string, targetPath: string): string[] {
  const canonCwd = canonicalFsPath(cwd);
  const canonTarget = canonicalFsPath(targetPath);
  if (!canonCwd || !canonTarget) return [];

  let rel: string;
  if (canonCwd.endsWith('/')) {
    if (!canonTarget.startsWith(canonCwd)) return [];
    rel = canonTarget.slice(canonCwd.length);
  } else if (canonTarget.startsWith(`${canonCwd}/`)) {
    rel = canonTarget.slice(canonCwd.length + 1);
  } else {
    return [];
  }
  const segments = rel.split('/').filter(Boolean);
  if (segments.length <= 1) return [];
  const useBackslash = targetPath.includes('\\') || (cwd.includes('\\') && !cwd.includes('/'));
  const sep = useBackslash ? '\\' : '/';
  const rootBase = useBackslash ? canonCwd.replace(/\//g, '\\') : canonCwd;
  const ancestors: string[] = [];
  let cur = rootBase;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = cur.endsWith(sep) ? `${cur}${segments[i]}` : `${cur}${sep}${segments[i]}`;
    ancestors.push(cur);
  }
  return ancestors;
}

interface FilesTabBodyProps {
  cwd: string | null;
  sessionId?: SessionId | null;
  onNavigate?: (path: string, line?: number | null) => void;
}

function FilesTabBody({ cwd, sessionId, onNavigate }: FilesTabBodyProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const uploadFile = platform?.fs?.uploadFile;
  const createDirectory = platform?.fs?.createDirectory;
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const showHiddenFiles = workbenchUiStore((s) => s.showHiddenFiles);
  const toggleShowHiddenFiles = workbenchUiStore((s) => s.toggleShowHiddenFiles);
  const sessionKey = resolveTerminalSessionKey(sessionId);
  const expandedDirs = workbenchUiStore(
    (s) => s.sessionFilePanels[sessionKey]?.expandedDirs ?? EMPTY_EXPANDED_DIRS,
  );
  const setSessionDirExpanded = workbenchUiStore((s) => s.setSessionDirExpanded);
  const addSessionExpandedDirs = workbenchUiStore((s) => s.addSessionExpandedDirs);
  const expandedPaths = useMemo(() => new Set(expandedDirs), [expandedDirs]);

  const { files, loaded, loading, error, load, onExpand } = useFileTree({
    cwd: cwd ?? '',
  });
  const { activeFile } = useFileViewer();
  const activeFilePath = activeFile?.path ?? null;

  // Reset transient filter & folder creation state when switching sessions.
  useEffect(() => {
    setFilterQuery('');
    setCreatingFolder(false);
    setNewFolderName('');
  }, [sessionKey]);

  const handleExpand = useCallback(
    (path: string) => {
      setSessionDirExpanded(sessionKey, path, true);
      onExpand(path);
    },
    [sessionKey, setSessionDirExpanded, onExpand],
  );

  const handleCollapse = useCallback(
    (path: string) => {
      setSessionDirExpanded(sessionKey, path, false);
    },
    [sessionKey, setSessionDirExpanded],
  );

  useEffect(() => {
    if (cwd && !loaded && !loading && !error) {
      load();
    }
  }, [cwd, loaded, loading, error, load]);

  // Hydrate directory children for this session's persisted expanded folders (parents before children).
  useEffect(() => {
    if (!cwd || files.length === 0 || expandedDirs.length === 0) return;
    let cancelled = false;
    const sorted = [...expandedDirs].sort((a, b) => a.length - b.length);
    void (async () => {
      for (const dirPath of sorted) {
        if (cancelled) return;
        await expandDirectory(cwd, dirPath).catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd, sessionKey, files.length, expandedDirs]);

  useEffect(() => {
    if (!cwd || !activeFilePath) return;
    const ancestors = getAncestorDirectories(cwd, activeFilePath);
    if (ancestors.length > 0) {
      addSessionExpandedDirs(sessionKey, ancestors);
    }
    void revealFileInTree(cwd, activeFilePath);
  }, [cwd, sessionKey, activeFilePath, addSessionExpandedDirs]);

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!cwd || !uploadFile || selected.length === 0) return;
    setUploading(true);
    try {
      for (const file of selected) {
        await uploadFile(cwd, file);
      }
      await refreshFileTree(cwd);
      showToast({
        kind: 'success',
        message: isZh ? `已上传 ${selected.length} 个文件` : `Uploaded ${selected.length} file(s)`,
      });
    } catch (err) {
      console.error('Upload failed:', err);
      showToast({ kind: 'error', message: isZh ? '上传失败' : 'Upload failed' });
    } finally {
      setUploading(false);
    }
  };

  const handleDropFiles = useCallback(
    async (targetDir: string, entries: DroppedUploadFile[]) => {
      if (!cwd || !uploadFile || entries.length === 0) return;
      setUploading(true);
      try {
        const isDriveRoot = /^[A-Za-z]:[/\\]+$/.test(targetDir);
        const cleanTarget =
          targetDir === '/'
            ? '/'
            : isDriveRoot
              ? targetDir.slice(0, 3)
              : targetDir.replace(/[/\\]+$/, '');
        const sep = cleanTarget.includes('\\') ? '\\' : '/';
        for (const { file, subDir } of entries) {
          const cleanSub = subDir?.replace(/^[/\\]+|[/\\]+$/g, '');
          const normalizedSub = cleanSub && sep === '\\' ? cleanSub.replace(/\//g, '\\') : cleanSub;
          const destDir = normalizedSub
            ? cleanTarget.endsWith('/') || cleanTarget.endsWith('\\')
              ? `${cleanTarget}${normalizedSub}`
              : `${cleanTarget}${sep}${normalizedSub}`
            : cleanTarget;
          await uploadFile(destDir, file);
        }
        if (cleanTarget && !isSameFsPath(cleanTarget, cwd)) {
          await refreshNode(cwd, targetDir);
          handleExpand(targetDir);
        } else {
          await refreshFileTree(cwd);
        }
        const canonCwd = canonicalFsPath(cwd);
        const canonTarget = canonicalFsPath(cleanTarget);
        const relTarget =
          canonTarget === canonCwd
            ? (isZh ? '工作区根目录' : 'workspace root')
            : canonCwd.endsWith('/') && canonTarget.startsWith(canonCwd)
              ? canonTarget.slice(canonCwd.length)
              : canonTarget.startsWith(`${canonCwd}/`)
                ? canonTarget.slice(canonCwd.length + 1)
                : cleanTarget;
        showToast({
          kind: 'success',
          message: isZh
            ? `已上传 ${entries.length} 个文件到 ${relTarget}`
            : `Uploaded ${entries.length} file(s) to ${relTarget}`,
        });
      } catch (err) {
        console.error('Drop upload failed:', err);
        showToast({
          kind: 'error',
          message: err instanceof Error ? err.message : (isZh ? '拖拽上传失败' : 'Drop upload failed'),
        });
      } finally {
        setUploading(false);
      }
    },
    [cwd, uploadFile, handleExpand, isZh],
  );

  const handleCreateFolder = async () => {
    const name = newFolderName.trim().replace(/^[/\\]+|[/\\]+$/g, '');
    if (!cwd || !createDirectory || !name) return;
    const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
    const base = cwd === '/' || /^[A-Za-z]:[/\\]$/.test(cwd) ? cwd : cwd.replace(/[/\\]+$/, '');
    const fullPath = base.endsWith('/') || base.endsWith('\\') ? `${base}${name}` : `${base}${sep}${name}`;
    try {
      await createDirectory(fullPath);
      setNewFolderName('');
      setCreatingFolder(false);
      load();
      showToast({
        kind: 'success',
        message: isZh ? `已创建文件夹 ${name}` : `Created folder ${name}`,
      });
    } catch (err) {
      showToast({
        kind: 'error',
        message: err instanceof Error ? err.message : (isZh ? '创建文件夹失败' : 'Failed to create folder'),
      });
    }
  };

  if (!cwd) {
    return <div className={styles.acpSessionPanelEmpty}>{t('sidebar.noWorkspace')}</div>;
  }

  let treeContent: React.ReactNode;
  if (error) {
    treeContent = <div className={styles.acpSessionPanelEmpty}>Error: {error}</div>;
  } else if (loading && files.length === 0) {
    treeContent = <div className={styles.acpSessionPanelEmpty}>{t('fileViewer.loading')}</div>;
  } else {
    treeContent = (
      <FileTree
        files={files}
        selectedPath={activeFilePath}
        expandedPaths={expandedPaths}
        workspaceCwd={cwd}
        filterQuery={filterQuery}
        onExpand={handleExpand}
        onCollapse={handleCollapse}
        onNavigate={onNavigate}
        onDropFiles={uploadFile ? handleDropFiles : undefined}
      />
    );
  }

  return (
    <div className={styles.acpSessionPanelFilesColumns}>
      <div className={styles.acpSessionPanelFilesCol} style={{ flex: '1 1 0' }}>
        <div className={styles.acpSessionPanelSubbar}>
          <div className={styles.acpSessionPanelSubbarGroup}>
            {uploadFile && (
              <>
                <input
                  ref={uploadInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => void handleUploadChange(e)}
                />
                <button
                  type="button"
                  className={styles.acpSessionPanelMiniBtn}
                  disabled={uploading}
                  onClick={() => uploadInputRef.current?.click()}
                  title={isZh ? '上传文件到工作区' : 'Upload files'}
                >
                  <UploadOutlined />
                  <span>{uploading ? (isZh ? '上传中…' : 'Uploading…') : (isZh ? '上传' : 'Upload')}</span>
                </button>
              </>
            )}
            {createDirectory && (
              <button
                type="button"
                className={styles.acpSessionPanelMiniBtn}
                onClick={() => setCreatingFolder((v) => !v)}
                title={isZh ? '新建文件夹' : 'New folder'}
              >
                <FolderAddOutlined />
              </button>
            )}
          </div>
          <div className={styles.acpSessionPanelSubbarGroup}>
            <button
              type="button"
              className={`${styles.acpSessionPanelMiniBtn}${showHiddenFiles ? ` ${styles.acpSessionPanelMiniBtnActive}` : ''}`}
              onClick={toggleShowHiddenFiles}
              title={showHiddenFiles ? (isZh ? '隐藏点文件 (.*)' : 'Hide dotfiles') : (isZh ? '显示隐藏文件 (.*)' : 'Show dotfiles (.*)')}
            >
              {showHiddenFiles ? <EyeOutlined /> : <EyeInvisibleOutlined />}
              <span>.*</span>
            </button>
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => load()}
              title={isZh ? '刷新文件树' : 'Refresh'}
            >
              <ReloadOutlined />
            </button>
          </div>
        </div>

        {creatingFolder && (
          <div className={styles.acpSessionPanelInlineBar}>
            <input
              type="text"
              className={styles.acpSessionPanelFilterInput}
              value={newFolderName}
              autoFocus
              placeholder={isZh ? '新文件夹名称…' : 'New folder name…'}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateFolder();
                if (e.key === 'Escape') {
                  setCreatingFolder(false);
                  setNewFolderName('');
                }
              }}
            />
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => void handleCreateFolder()}
            >
              <CheckOutlined />
            </button>
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => {
                setCreatingFolder(false);
                setNewFolderName('');
              }}
            >
              <CloseOutlined />
            </button>
          </div>
        )}

        <div className={styles.acpSessionPanelInlineBar}>
          <SearchOutlined className={styles.acpSessionPanelFilterIcon} />
          <input
            type="text"
            className={styles.acpSessionPanelFilterInput}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={isZh ? '过滤文件名…' : 'Filter files…'}
          />
          {filterQuery && (
            <button
              type="button"
              className={styles.acpSessionPanelClearBtn}
              onClick={() => setFilterQuery('')}
              aria-label="Clear filter"
            >
              <CloseOutlined />
            </button>
          )}
        </div>
        {treeContent}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Changes tab body — Git working-tree review + Stage/Unstage + Commit + Log
// ---------------------------------------------------------------------------

const STATUS_BADGE: Record<HostGitChangedFile['status'], { code: string; cls: string }> = {
  modified: { code: 'M', cls: 'Modified' },
  added: { code: 'A', cls: 'Added' },
  deleted: { code: 'D', cls: 'Deleted' },
  renamed: { code: 'R', cls: 'Modified' },
  untracked: { code: '?', cls: 'Added' },
};

type ChangesScope = HostGitDiffScope | 'commits';

function ChangesTabBody({
  cwd,
  sessionId,
  active,
  onNavigate,
}: {
  cwd: string | null;
  sessionId?: SessionId | null;
  active: boolean;
  onNavigate?: (path: string, line?: number | null) => void;
}) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const git = platform?.git;
  const isStreaming = useSessionIsStreaming(sessionId ?? null);

  const [scope, setScope] = useState<ChangesScope>('all');
  const [status, setStatus] = useState<HostGitStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState<string | null>(null);
  const [reverting, setReverting] = useState<string | null>(null);
  const [reviewedSet, setReviewedSet] = useState<Set<string>>(() => new Set());
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [committing, setCommitting] = useState(false);

  // Commits log state
  const [commits, setCommits] = useState<HostGitCommit[]>([]);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [expandedCommit, setExpandedCommit] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<Record<string, HostGitChangedFile[]>>({});
  const refreshSeqRef = useRef(0);
  const commitsSeqRef = useRef(0);
  const commitFilesSeqRef = useRef<Record<string, number>>({});
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const activeRef = useRef(active);
  activeRef.current = active;

  const refresh = useCallback(async () => {
    if (!cwd || !git) return;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const next = await git.getStatus(cwd);
      if (seq !== refreshSeqRef.current) return;
      setStatus(next);
    } catch {
      if (seq !== refreshSeqRef.current) return;
      setStatus(null);
    } finally {
      if (seq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, [cwd, git]);

  const refreshCommits = useCallback(async () => {
    if (!cwd || !git?.getLog) return;
    const seq = ++commitsSeqRef.current;
    setCommitsLoading(true);
    try {
      const log = await git.getLog(cwd, 30);
      if (seq !== commitsSeqRef.current) return;
      setCommits(log);
    } catch {
      if (seq !== commitsSeqRef.current) return;
      setCommits([]);
    } finally {
      if (seq === commitsSeqRef.current) {
        setCommitsLoading(false);
      }
    }
  }, [cwd, git]);

  // Reset workspace-scoped review, commit, and history state when switching workspaces.
  useEffect(() => {
    refreshSeqRef.current += 1;
    commitsSeqRef.current += 1;
    commitFilesSeqRef.current = {};
    setLoading(false);
    setCommitsLoading(false);
    setStatus(null);
    setReviewedSet(new Set());
    setCommitMsg('');
    setCommitOpen(false);
    setCommitting(false);
    setExpandedCommit(null);
    setCommitFiles({});
    setConfirmRevert(null);
    setReverting(null);
    setCommits([]);
  }, [cwd]);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  useEffect(() => {
    if (scope !== 'commits' || !active) return;
    void refreshCommits();
  }, [scope, active, refreshCommits]);

  // Auto-refresh on fs-changed events (debounced 500ms) and when streaming finishes.
  // Skip background git status calls while the Changes tab is hidden; reopening the
  // tab triggers a fresh read in the effect above.
  useEffect(() => {
    if (!cwd || !git) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onFsChanged = () => {
      if (!activeRef.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (activeRef.current) {
          void refresh();
        }
      }, 500);
    };
    window.addEventListener('acp:fs-changed', onFsChanged);
    return () => {
      window.removeEventListener('acp:fs-changed', onFsChanged);
      if (timer) clearTimeout(timer);
    };
  }, [cwd, git, refresh]);

  const prevStreamingRef = useRef(isStreaming);
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && activeRef.current) {
      void refresh();
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, refresh]);

  const scopedFiles = useMemo(() => {
    const all = status?.files ?? [];
    if (scope === 'staged') return all.filter((f) => f.staged);
    if (scope === 'unstaged') return all.filter((f) => f.unstaged ?? !f.staged);
    return all;
  }, [status?.files, scope]);

  const reviewedCount = useMemo(
    () => scopedFiles.filter((f) => reviewedSet.has(f.relPath)).length,
    [scopedFiles, reviewedSet],
  );

  const toggleReviewed = (relPath: string) => {
    setReviewedSet((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const handleOpenDiff = async (file: HostGitChangedFile) => {
    if (!cwd || !git) return;
    const targetSessionKey = resolveTerminalSessionKey(sessionId);
    const diffScope: HostGitDiffScope = scope === 'staged' || scope === 'unstaged' ? scope : 'all';
    gitDiffViewerStore.getState().setLoading(true, targetSessionKey);
    try {
      const diff = await git.getDiff(cwd, file.relPath, diffScope);
      gitDiffViewerStore.getState().setDiff({ ...diff, cwd }, targetSessionKey);
    } catch (err) {
      gitDiffViewerStore
        .getState()
        .setError(err instanceof Error ? err.message : 'Failed to load diff', targetSessionKey);
    }
  };

  const handleOpenCommitDiff = async (hash: string, file: HostGitChangedFile) => {
    if (!cwd || !git?.getCommitDiff) return;
    const targetSessionKey = resolveTerminalSessionKey(sessionId);
    gitDiffViewerStore.getState().setLoading(true, targetSessionKey);
    try {
      const diff = await git.getCommitDiff(cwd, hash, file.relPath);
      gitDiffViewerStore.getState().setDiff({ ...diff, cwd }, targetSessionKey);
    } catch (err) {
      gitDiffViewerStore
        .getState()
        .setError(err instanceof Error ? err.message : 'Failed to load commit diff', targetSessionKey);
    }
  };

  const handleToggleCommit = async (hash: string) => {
    if (expandedCommit === hash) {
      setExpandedCommit(null);
      return;
    }
    setExpandedCommit(hash);
    const capturedCwd = cwd;
    if (!commitFiles[hash] && capturedCwd && git?.getCommitFiles) {
      const seq = (commitFilesSeqRef.current[hash] ?? 0) + 1;
      commitFilesSeqRef.current[hash] = seq;
      try {
        const files = await git.getCommitFiles(capturedCwd, hash);
        if (cwdRef.current !== capturedCwd || commitFilesSeqRef.current[hash] !== seq) return;
        setCommitFiles((prev) => ({ ...prev, [hash]: files }));
      } catch {
        if (cwdRef.current !== capturedCwd || commitFilesSeqRef.current[hash] !== seq) return;
        setCommitFiles((prev) => ({ ...prev, [hash]: [] }));
      }
    }
  };

  const handleStageToggle = async (file: HostGitChangedFile) => {
    const capturedCwd = cwd;
    if (!capturedCwd || !git) return;
    const shouldUnstage = scope === 'staged' || (file.staged && !file.unstaged);
    try {
      if (shouldUnstage) {
        await git.unstageFile?.(capturedCwd, file.relPath);
      } else {
        await git.stageFile?.(capturedCwd, file.relPath);
      }
      if (cwdRef.current !== capturedCwd) return;
      await refresh();
    } catch (err) {
      if (cwdRef.current !== capturedCwd) return;
      showToast({ kind: 'error', message: err instanceof Error ? err.message : 'Git action failed' });
    }
  };

  const handleStageAll = async () => {
    const capturedCwd = cwd;
    if (!capturedCwd || !git?.stageAll) return;
    try {
      await git.stageAll(capturedCwd);
      if (cwdRef.current !== capturedCwd) return;
      await refresh();
      showToast({ kind: 'success', message: isZh ? '已暂存全部改动' : 'Staged all changes' });
    } catch (err) {
      if (cwdRef.current !== capturedCwd) return;
      showToast({ kind: 'error', message: err instanceof Error ? err.message : 'Stage all failed' });
    }
  };

  const handleUnstageAll = async () => {
    const capturedCwd = cwd;
    if (!capturedCwd || !git?.unstageAll) return;
    try {
      await git.unstageAll(capturedCwd);
      if (cwdRef.current !== capturedCwd) return;
      await refresh();
      showToast({ kind: 'info', message: isZh ? '已取消暂存全部改动' : 'Unstaged all changes' });
    } catch (err) {
      if (cwdRef.current !== capturedCwd) return;
      showToast({ kind: 'error', message: err instanceof Error ? err.message : 'Unstage all failed' });
    }
  };

  const handleCommit = async () => {
    const capturedCwd = cwd;
    const msg = commitMsg.trim();
    if (!capturedCwd || !git?.commit || !msg) return;
    setCommitting(true);
    try {
      const res = await git.commit(capturedCwd, msg);
      if (cwdRef.current !== capturedCwd) return;
      if (res.ok) {
        setCommitMsg('');
        setCommitOpen(false);
        setReviewedSet(new Set());
        await refresh();
        showToast({ kind: 'success', message: isZh ? '已提交到 Git' : 'Committed changes' });
      } else {
        showToast({ kind: 'error', message: res.output || 'Commit failed' });
      }
    } catch (err) {
      if (cwdRef.current !== capturedCwd) return;
      showToast({ kind: 'error', message: err instanceof Error ? err.message : 'Commit failed' });
    } finally {
      if (cwdRef.current === capturedCwd) {
        setCommitting(false);
      }
    }
  };

  const handleRevert = async (file: HostGitChangedFile) => {
    const capturedCwd = cwd;
    if (!capturedCwd || !git) return;
    setReverting(file.relPath);
    try {
      await git.revertFile(capturedCwd, file.relPath);
      if (cwdRef.current !== capturedCwd) return;
      setConfirmRevert(null);
      const diff = gitDiffViewerStore.getState().activeDiff;
      if (diff?.relPath === file.relPath && (!diff.cwd || diff.cwd === capturedCwd)) {
        gitDiffViewerStore.getState().closeDiff();
      }
      await refresh();
      showToast({ kind: 'info', message: isZh ? `已撤销 ${file.relPath}` : `Reverted ${file.relPath}` });
    } catch (err) {
      if (cwdRef.current !== capturedCwd) return;
      console.error('Revert failed:', err);
      showToast({ kind: 'error', message: isZh ? '撤销失败' : 'Revert failed' });
    } finally {
      if (cwdRef.current === capturedCwd) {
        setReverting(null);
      }
    }
  };

  if (!cwd || !git) {
    return (
      <div className={styles.acpSessionPanelEmpty}>
        {isZh ? '未关联工作区' : 'No workspace'}
      </div>
    );
  }

  const stagedCount = (status?.files ?? []).filter((f) => f.staged).length;
  const unstagedCount = (status?.files ?? []).filter((f) => f.unstaged ?? !f.staged).length;

  return (
    <div className={styles.acpChangesTab}>
      <div className={styles.acpSessionPanelSubbar}>
        <span className={styles.acpChangesBranch} title={status?.branch ?? ''}>
          <BranchesOutlined />
          <span>{status?.branch ?? (status?.isGitRepo === false ? (isZh ? '非 Git 仓库' : 'Not a git repo') : '—')}</span>
        </span>
        <div className={styles.acpSessionPanelSubbarGroup}>
          {scope !== 'commits' && scopedFiles.length > 0 && (
            <span className={styles.acpChangesReviewedBadge} title={isZh ? '已审阅进度' : 'Review progress'}>
              {reviewedCount}/{scopedFiles.length}
            </span>
          )}
          {git.stageAll && scope !== 'commits' && unstagedCount > 0 && (
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => void handleStageAll()}
              title={isZh ? '暂存全部' : 'Stage all'}
            >
              <PlusOutlined />
            </button>
          )}
          {git.unstageAll && scope !== 'commits' && stagedCount > 0 && (
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => void handleUnstageAll()}
              title={isZh ? '取消暂存全部' : 'Unstage all'}
            >
              <MinusOutlined />
            </button>
          )}
          {git.commit && scope !== 'commits' && stagedCount > 0 && (
            <button
              type="button"
              className={`${styles.acpSessionPanelMiniBtn}${commitOpen ? ` ${styles.acpSessionPanelMiniBtnActive}` : ''}`}
              onClick={() => setCommitOpen((v) => !v)}
              title={isZh ? '提交已暂存更改' : 'Commit staged changes'}
            >
              <SendOutlined />
            </button>
          )}
          <button
            type="button"
            className={styles.acpSessionPanelMiniBtn}
            disabled={loading || commitsLoading}
            onClick={() => void (scope === 'commits' ? refreshCommits() : refresh())}
            title={isZh ? '刷新' : 'Refresh'}
          >
            <ReloadOutlined spin={loading || commitsLoading} />
          </button>
        </div>
      </div>

      {/* Scope pills */}
      {status?.isGitRepo !== false && (
        <div className={styles.acpChangesScopes} role="tablist">
          {([
            ['all', isZh ? `全部 (${status?.files.length ?? 0})` : `All (${status?.files.length ?? 0})`],
            ['staged', isZh ? `已暂存 (${stagedCount})` : `Staged (${stagedCount})`],
            ['unstaged', isZh ? `未暂存 (${unstagedCount})` : `Unstaged (${unstagedCount})`],
            ...(git.getLog ? [['commits', isZh ? '提交历史' : 'Commits'] as const] : []),
          ] as ReadonlyArray<readonly [ChangesScope, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={scope === id}
              className={`${styles.acpChangesScopeBtn}${scope === id ? ` ${styles.acpChangesScopeBtnActive}` : ''}`}
              onClick={() => setScope(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Quick Commit box */}
      {commitOpen && scope !== 'commits' && (
        <div className={styles.acpChangesCommitBox}>
          <textarea
            className={styles.acpChangesCommitInput}
            rows={2}
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder={isZh ? '输入 commit message (Ctrl+Enter 提交)…' : 'Commit message (Ctrl+Enter)…'}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleCommit();
              }
            }}
          />
          <div className={styles.acpChangesCommitActions}>
            <button
              type="button"
              className={styles.acpSessionPanelMiniBtn}
              onClick={() => setCommitOpen(false)}
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className={`${styles.acpSessionPanelMiniBtn} ${styles.acpSessionPanelMiniBtnActive}`}
              disabled={committing || !commitMsg.trim()}
              onClick={() => void handleCommit()}
            >
              {committing ? (isZh ? '提交中…' : 'Committing…') : (isZh ? `提交 (${stagedCount})` : `Commit (${stagedCount})`)}
            </button>
          </div>
        </div>
      )}

      <div className={styles.acpChangesList}>
        {scope === 'commits' ? (
          commitsLoading && commits.length === 0 ? (
            <div className={styles.acpSessionPanelEmpty}>{isZh ? '正在加载提交历史…' : 'Loading commits…'}</div>
          ) : commits.length === 0 ? (
            <div className={styles.acpSessionPanelEmpty}>{isZh ? '暂无提交记录' : 'No commits found'}</div>
          ) : (
            commits.map((c) => {
              const isExp = expandedCommit === c.hash;
              const files = commitFiles[c.hash];
              return (
                <div key={c.hash} className={styles.acpCommitCard}>
                  <button
                    type="button"
                    className={styles.acpCommitHeader}
                    onClick={() => void handleToggleCommit(c.hash)}
                    aria-expanded={isExp}
                  >
                    <HistoryOutlined className={styles.acpCommitIcon} />
                    <div className={styles.acpCommitInfo}>
                      <div className={styles.acpCommitSubject} title={c.subject}>{c.subject}</div>
                      <div className={styles.acpCommitMeta}>
                        <code>{c.shortHash}</code>
                        <span>{c.author}</span>
                        <span>{c.date.slice(0, 10)}</span>
                      </div>
                    </div>
                  </button>
                  {isExp && (
                    <div className={styles.acpCommitFiles}>
                      {!files ? (
                        <div className={styles.acpCommitFilesHint}>{isZh ? '加载变更文件中…' : 'Loading files…'}</div>
                      ) : files.length === 0 ? (
                        <div className={styles.acpCommitFilesHint}>{isZh ? '无文件改动' : 'No changed files'}</div>
                      ) : (
                        files.map((f) => {
                          const badge = STATUS_BADGE[f.status];
                          return (
                            <button
                              key={f.relPath}
                              type="button"
                              className={styles.acpChangesRowMain}
                              onClick={() => void handleOpenCommitDiff(c.hash, f)}
                              title={f.relPath}
                            >
                              <span
                                className={`${styles.acpChangesBadge} ${
                                  styles[`acpChangesBadge${badge.cls}` as keyof typeof styles] ?? ''
                                }`}
                              >
                                {badge.code}
                              </span>
                              <span className={styles.acpChangesPath}>{f.relPath}</span>
                              {(f.additions > 0 || f.deletions > 0) && (
                                <span className={styles.acpChangesStats}>
                                  {f.additions > 0 && <span className={styles.acpChangesAdd}>+{f.additions}</span>}
                                  {f.deletions > 0 && <span className={styles.acpChangesDel}>-{f.deletions}</span>}
                                </span>
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )
        ) : loading && !status ? (
          <div className={styles.acpSessionPanelEmpty}>{isZh ? '正在检查变更…' : 'Checking changes…'}</div>
        ) : !status?.isGitRepo ? (
          <div className={styles.acpSessionPanelEmpty}>
            {isZh ? '当前工作区不是 Git 仓库' : 'Current workspace is not a git repository'}
          </div>
        ) : scopedFiles.length === 0 ? (
          <div className={styles.acpSessionPanelEmpty}>
            {scope === 'staged'
              ? isZh ? '暂无已暂存改动' : 'No staged changes'
              : scope === 'unstaged'
                ? isZh ? '暂无未暂存改动' : 'No unstaged changes'
                : isZh ? '工作区干净，暂无未提交改动' : 'Working tree clean'}
          </div>
        ) : (
          scopedFiles.map((file) => {
            const badge = STATUS_BADGE[file.status];
            const isConfirming = confirmRevert === file.relPath;
            const isReviewed = reviewedSet.has(file.relPath);
            return (
              <div
                key={file.relPath}
                className={`${styles.acpChangesRow}${isReviewed ? ` ${styles.acpChangesRowReviewed}` : ''}`}
              >
                <button
                  type="button"
                  className={styles.acpChangesReviewBtn}
                  onClick={() => toggleReviewed(file.relPath)}
                  title={isReviewed ? (isZh ? '取消已审阅标记' : 'Mark unreviewed') : (isZh ? '标记已审阅' : 'Mark reviewed')}
                  aria-pressed={isReviewed}
                >
                  {isReviewed ? <CheckCircleFilled /> : <CheckCircleOutlined />}
                </button>
                <button
                  type="button"
                  className={styles.acpChangesRowMain}
                  onClick={() => void handleOpenDiff(file)}
                  title={`${file.relPath} (${file.status}${file.staged ? ', staged' : ''})`}
                >
                  <span
                    className={`${styles.acpChangesBadge} ${
                      styles[`acpChangesBadge${badge.cls}` as keyof typeof styles] ?? ''
                    }`}
                  >
                    {badge.code}
                  </span>
                  <span className={styles.acpChangesPath}>{file.relPath}</span>
                  {(file.additions > 0 || file.deletions > 0) && (
                    <span className={styles.acpChangesStats}>
                      {file.additions > 0 && (
                        <span className={styles.acpChangesAdd}>+{file.additions}</span>
                      )}
                      {file.deletions > 0 && (
                        <span className={styles.acpChangesDel}>-{file.deletions}</span>
                      )}
                    </span>
                  )}
                </button>
                <div className={styles.acpChangesRowActions}>
                  {(git.stageFile || git.unstageFile) && (() => {
                    const willUnstage = scope === 'staged' || (file.staged && !file.unstaged);
                    return (
                      <button
                        type="button"
                        className={styles.acpChangesActionBtn}
                        onClick={() => void handleStageToggle(file)}
                        title={
                          willUnstage
                            ? isZh ? '取消暂存' : 'Unstage'
                            : isZh ? '暂存文件' : 'Stage'
                        }
                      >
                        {willUnstage ? <MinusOutlined /> : <PlusOutlined />}
                      </button>
                    );
                  })()}
                  {file.status !== 'deleted' && onNavigate && (
                    <button
                      type="button"
                      className={styles.acpChangesActionBtn}
                      onClick={() => onNavigate(file.path)}
                      title={isZh ? '打开源文件' : 'Open file'}
                    >
                      <FileTextOutlined />
                    </button>
                  )}
                  {isConfirming ? (
                    <button
                      type="button"
                      className={`${styles.acpChangesActionBtn} ${styles.acpChangesActionBtnDanger}`}
                      disabled={reverting === file.relPath}
                      onClick={() => void handleRevert(file)}
                      onBlur={() => setConfirmRevert(null)}
                    >
                      {isZh ? '确认?' : 'Sure?'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={styles.acpChangesActionBtn}
                      onClick={() => setConfirmRevert(file.relPath)}
                      title={isZh ? '撤销此文件改动' : 'Revert file'}
                    >
                      <UndoOutlined />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Artifacts tab body — session artifacts, edited files, and scratch outputs
// ---------------------------------------------------------------------------

function formatBytes(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ArtifactsTabBody({
  sessionId,
  active,
  onNavigate,
}: {
  sessionId?: SessionId | null;
  active: boolean;
  onNavigate?: (path: string, line?: number | null) => void;
}) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const getArtifacts = platform?.sessionInspector?.getArtifacts;
  const getFileRawUrl = platform?.fs?.getFileRawUrl;
  const isStreaming = useSessionIsStreaming(sessionId ?? null);
  const [items, setItems] = useState<HostSessionArtifact[]>([]);
  const [loading, setLoading] = useState(false);
  const refreshSeqRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    refreshSeqRef.current += 1;
    setItems([]);
    setLoading(false);
  }, [sessionId]);

  const refresh = useCallback(async () => {
    if (!sessionId || !getArtifacts) return;
    const capturedSessionId = sessionId;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const next = await getArtifacts(capturedSessionId);
      if (seq !== refreshSeqRef.current || sessionIdRef.current !== capturedSessionId) return;
      setItems(next ?? []);
    } catch {
      if (seq !== refreshSeqRef.current || sessionIdRef.current !== capturedSessionId) return;
      setItems([]);
    } finally {
      if (seq === refreshSeqRef.current && sessionIdRef.current === capturedSessionId) {
        setLoading(false);
      }
    }
  }, [sessionId, getArtifacts]);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  const prevStreamingRef = useRef(isStreaming);
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && activeRef.current) {
      void refresh();
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, refresh]);

  const groups = useMemo(() => {
    const artifacts = items.filter((i) => i.kind === 'artifact');
    const edited = items.filter((i) => i.kind === 'edited_file');
    const scratch = items.filter((i) => i.kind === 'scratch');
    return [
      { key: 'artifact', title: isZh ? '会话文档 / 产物' : 'Artifacts', list: artifacts },
      { key: 'edited_file', title: isZh ? '本会话改动文件' : 'Edited Files', list: edited },
      { key: 'scratch', title: isZh ? '临时脚本 / 数据' : 'Scratch', list: scratch },
    ].filter((g) => g.list.length > 0);
  }, [items, isZh]);

  if (!sessionId) {
    return (
      <div className={styles.acpSessionPanelEmpty}>
        {isZh ? '请先选择一个会话' : 'Select a session first'}
      </div>
    );
  }

  return (
    <div className={styles.acpChangesTab}>
      <div className={styles.acpSessionPanelSubbar}>
        <span className={styles.acpChangesBranch}>
          <InboxOutlined />
          <span>{isZh ? `产物 (${items.length})` : `Artifacts (${items.length})`}</span>
        </span>
        <button
          type="button"
          className={styles.acpSessionPanelMiniBtn}
          disabled={loading}
          onClick={() => void refresh()}
          title={isZh ? '刷新产物列表' : 'Refresh artifacts'}
        >
          <ReloadOutlined spin={loading} />
        </button>
      </div>
      <div className={styles.acpChangesList}>
        {loading && items.length === 0 ? (
          <div className={styles.acpSessionPanelEmpty}>{isZh ? '正在加载产物…' : 'Loading artifacts…'}</div>
        ) : groups.length === 0 ? (
          <div className={styles.acpSessionPanelEmpty}>
            {isZh ? '当前会话暂无文档产物或编辑记录' : 'No artifacts or edited files in this session'}
          </div>
        ) : (
          groups.map((grp) => (
            <div key={grp.key} className={styles.acpArtifactGroup}>
              <div className={styles.acpArtifactGroupTitle}>
                {grp.title} ({grp.list.length})
              </div>
              {grp.list.map((art) => (
                <div key={`${art.kind}-${art.path}`} className={styles.acpChangesRow}>
                  <button
                    type="button"
                    className={styles.acpChangesRowMain}
                    onClick={() => onNavigate?.(art.path)}
                    title={art.path}
                  >
                    <FileTextOutlined className={styles.acpCommitIcon} />
                    <span className={styles.acpChangesPath}>{art.name}</span>
                    {art.size != null && (
                      <span className={styles.acpArtifactSize}>{formatBytes(art.size)}</span>
                    )}
                  </button>
                  {getFileRawUrl && (
                    <div className={styles.acpChangesRowActions}>
                      <a
                        href={getFileRawUrl(art.path, true)}
                        download={art.name}
                        className={styles.acpChangesActionBtn}
                        title={isZh ? '下载文件' : 'Download'}
                      >
                        <DownloadOutlined />
                      </a>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Search tab body — ripgrep-backed workspace full-text search
// ---------------------------------------------------------------------------

function SearchTabBody({
  cwd,
  active,
  onNavigate,
}: {
  cwd: string | null;
  active: boolean;
  onNavigate?: (path: string, line?: number | null) => void;
}) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const searchContent = platform?.fs?.searchContent;

  const [query, setQuery] = useState('');
  const [glob, setGlob] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [loading, setLoading] = useState(false);
  const [matches, setMatches] = useState<HostContentSearchMatch[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    searchSeqRef.current++;
    setMatches([]);
    setTruncated(false);
    setError(null);
    setLoading(false);
  }, [cwd]);

  useEffect(() => {
    if (active) {
      inputRef.current?.focus();
    }
  }, [active]);

  const runSearch = useCallback(async () => {
    const q = query.trim();
    const seq = ++searchSeqRef.current;
    if (!cwd || !searchContent || q.length < 2) {
      setMatches([]);
      setTruncated(false);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await searchContent(cwd, q, {
        caseSensitive,
        regex,
        glob: glob.trim() || undefined,
        limit: 150,
      });
      if (seq !== searchSeqRef.current) return;
      setMatches(res.matches ?? []);
      setTruncated(Boolean(res.truncated));
    } catch (err) {
      if (seq !== searchSeqRef.current) return;
      setMatches([]);
      setError(err instanceof Error ? err.message : 'Search failed');
    } finally {
      if (seq === searchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [cwd, searchContent, query, caseSensitive, regex, glob]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      searchSeqRef.current++;
      setMatches([]);
      setTruncated(false);
      setError(null);
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(() => void runSearch(), 280);
    return () => window.clearTimeout(timer);
  }, [query, caseSensitive, regex, glob, runSearch]);

  const grouped = useMemo(() => {
    const map = new Map<string, { path: string; relPath: string; items: HostContentSearchMatch[] }>();
    for (const m of matches) {
      let grp = map.get(m.path);
      if (!grp) {
        grp = { path: m.path, relPath: m.relPath, items: [] };
        map.set(m.path, grp);
      }
      grp.items.push(m);
    }
    return Array.from(map.values());
  }, [matches]);

  if (!cwd || !searchContent) {
    return (
      <div className={styles.acpSessionPanelEmpty}>
        {isZh ? '当前工作区不支持内容搜索' : 'Content search unavailable'}
      </div>
    );
  }

  return (
    <div className={styles.acpChangesTab}>
      <div className={styles.acpSearchControls}>
        <div className={styles.acpSessionPanelInlineBar}>
          <SearchOutlined className={styles.acpSessionPanelFilterIcon} />
          <input
            ref={inputRef}
            type="text"
            className={styles.acpSessionPanelFilterInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void runSearch();
            }}
            placeholder={isZh ? '在工作区代码中搜索…' : 'Search workspace content…'}
          />
          <button
            type="button"
            className={`${styles.acpSearchFlagBtn}${caseSensitive ? ` ${styles.acpSearchFlagBtnActive}` : ''}`}
            onClick={() => setCaseSensitive((v) => !v)}
            title={isZh ? '区分大小写' : 'Match Case'}
          >
            Aa
          </button>
          <button
            type="button"
            className={`${styles.acpSearchFlagBtn}${regex ? ` ${styles.acpSearchFlagBtnActive}` : ''}`}
            onClick={() => setRegex((v) => !v)}
            title={isZh ? '正则表达式' : 'Use Regular Expression'}
          >
            .*
          </button>
        </div>
        <div className={styles.acpSessionPanelInlineBar}>
          <input
            type="text"
            className={styles.acpSessionPanelFilterInput}
            value={glob}
            onChange={(e) => setGlob(e.target.value)}
            placeholder={isZh ? '文件过滤（如 *.ts, src/**）' : 'Files to include (e.g. *.ts)'}
          />
        </div>
      </div>

      {query.trim().length >= 2 && (
        <div className={styles.acpSearchMeta}>
          {loading
            ? isZh ? '正在搜索…' : 'Searching…'
            : error
              ? error
              : isZh
                ? `${matches.length}${truncated ? '+' : ''} 处匹配，分布于 ${grouped.length} 个文件`
                : `${matches.length}${truncated ? '+' : ''} match(es) in ${grouped.length} file(s)`}
        </div>
      )}

      <div className={styles.acpChangesList}>
        {query.trim().length < 2 ? (
          <div className={styles.acpSessionPanelEmpty}>
            {isZh ? '输入至少 2 个字符开始全局搜索' : 'Type at least 2 characters to search'}
          </div>
        ) : !loading && grouped.length === 0 && !error ? (
          <div className={styles.acpSessionPanelEmpty}>
            {isZh ? '未找到匹配内容' : 'No matches found'}
          </div>
        ) : (
          grouped.map((grp) => (
            <div key={grp.path} className={styles.acpSearchFileGroup}>
              <div className={styles.acpSearchFileHeader} title={grp.path}>
                <FileTextOutlined />
                <span>{grp.relPath}</span>
                <span className={styles.acpSearchFileCount}>{grp.items.length}</span>
              </div>
              {grp.items.map((m, idx) => (
                <button
                  key={`${m.path}:${m.line}:${idx}`}
                  type="button"
                  className={styles.acpSearchHitRow}
                  onClick={() => onNavigate?.(m.path, m.line)}
                >
                  <span className={styles.acpSearchHitLine}>{m.line}</span>
                  <span className={styles.acpSearchHitText}>{m.text.trim()}</span>
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SessionPanel — collapsible 4-tab side panel
// ---------------------------------------------------------------------------

export interface SessionPanelProps {
  /** Cwd of the active session's workspace (for file tree, git, and search). */
  cwd: string | null;
  /** Active session id (for session artifacts and auto-refresh). */
  sessionId?: SessionId | null;
  /** Host-injected tabs (appear after built-ins). */
  tabs?: SessionViewTab[];
  /** Controlled active tab id. Defaults to 'files'. */
  activeTabId?: SessionViewTabId;
  onActiveTabChange?: (id: SessionViewTabId) => void;
  /** Toggle the built-in Files tab (file tree). */
  showFilesTab?: boolean;
  /** Initial panel width in px (default 280) */
  panelWidth?: number;
  /** Default width restored on resize handle double-click */
  defaultPanelWidth?: number;
  minPanelWidth?: number;
  maxPanelWidth?: number;
  onPanelWidthChange?: (width: number) => void;
  /** File-open handler for the file tree, git review, artifacts, and search. */
  onNavigate?: (path: string, line?: number | null) => void;
  /** Called to close/collapse the panel (used by mobile drawer overlay). */
  onClose?: () => void;
}

export function SessionPanel({
  cwd,
  sessionId,
  tabs,
  activeTabId,
  onActiveTabChange,
  showFilesTab = true,
  panelWidth = 280,
  defaultPanelWidth,
  minPanelWidth = 220,
  maxPanelWidth = 520,
  onPanelWidthChange,
  onNavigate,
  onClose,
}: SessionPanelProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const hasGit = Boolean(platform?.git);
  const hasArtifacts = Boolean(platform?.sessionInspector?.getArtifacts);
  const hasSearch = Boolean(platform?.fs?.searchContent);
  const { openFile: navigateFile } = useFileViewer();
  const resolvedNavigate = onNavigate ?? navigateFile;

  const activeWorkbenchView = workbenchUiStore((s) => s.activeWorkbenchView);

  const panelResize = useResizable({
    initialWidth: panelWidth,
    defaultWidth: defaultPanelWidth,
    minWidth: minPanelWidth,
    maxWidth: maxPanelWidth,
    direction: 'right',
    onChange: onPanelWidthChange,
  });

  const [internalTab, setInternalTab] = useState<SessionViewTabId>(SESSION_VIEW_TAB_FILES);
  const activeId = activeTabId ?? internalTab;
  const [visitedTabs, setVisitedTabs] = useState<Set<SessionViewTabId>>(() => new Set([activeId]));

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(activeId)) return prev;
      const next = new Set(prev);
      next.add(activeId);
      return next;
    });
  }, [activeId]);

  // Allow Escape to close the mobile overlay drawer when not typing in an input.
  useEffect(() => {
    if (!onClose || activeWorkbenchView !== 'sessions') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (typeof window !== 'undefined' && window.innerWidth > 768) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, activeWorkbenchView]);

  const allTabs: SessionViewTab[] = useMemo(() => {
    const builtins: SessionViewTab[] = [];
    if (showFilesTab) {
      builtins.push({
        id: SESSION_VIEW_TAB_FILES,
        label: t('sessionView.tabFiles'),
        content: null,
      });
    }
    if (hasGit) {
      builtins.push({
        id: SESSION_VIEW_TAB_CHANGES,
        label: isZh ? '变更' : 'Changes',
        icon: <DiffOutlined />,
        content: null,
      });
    }
    if (hasArtifacts) {
      builtins.push({
        id: SESSION_VIEW_TAB_ARTIFACTS,
        label: isZh ? '产物' : 'Artifacts',
        icon: <InboxOutlined />,
        content: null,
      });
    }
    if (hasSearch) {
      builtins.push({
        id: SESSION_VIEW_TAB_SEARCH,
        label: isZh ? '搜索' : 'Search',
        icon: <FileSearchOutlined />,
        content: null,
      });
    }
    return [...builtins, ...(tabs ?? [])];
  }, [showFilesTab, hasGit, hasArtifacts, hasSearch, isZh, tabs, t]);

  useEffect(() => {
    if (allTabs.length === 0) return;
    const exists = allTabs.some((tab) => tab.id === activeId && !tab.disabled);
    if (!exists) {
      const fallback = allTabs.find((tab) => !tab.disabled)?.id;
      if (fallback && fallback !== activeId) {
        if (activeTabId === undefined) setInternalTab(fallback);
        onActiveTabChange?.(fallback);
      }
    }
  }, [allTabs, activeId, activeTabId, onActiveTabChange]);

  const setActiveTab = useCallback(
    (id: SessionViewTabId) => {
      if (activeTabId === undefined) setInternalTab(id);
      onActiveTabChange?.(id);
    },
    [activeTabId, onActiveTabChange],
  );

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent, idx: number) => {
      const enabled = allTabs.filter((tab) => !tab.disabled);
      const currentEnabledIdx = enabled.findIndex((tab) => tab.id === activeId);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const next = enabled[(currentEnabledIdx + 1) % enabled.length];
        if (next) setActiveTab(next.id);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next =
          enabled[(currentEnabledIdx - 1 + enabled.length) % enabled.length];
        if (next) setActiveTab(next.id);
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (enabled[0]) setActiveTab(enabled[0].id);
      } else if (e.key === 'End') {
        e.preventDefault();
        if (enabled[enabled.length - 1]) setActiveTab(enabled[enabled.length - 1].id);
      }
      void idx;
    },
    [allTabs, activeId, setActiveTab],
  );

  const handleTabClose = useCallback(
    (e: React.MouseEvent, tab: SessionViewTab) => {
      e.stopPropagation();
      tab.onClose?.();
    },
    [],
  );

  const activeTab = allTabs.find((tab) => tab.id === activeId);

  if (allTabs.length === 0) return null;

  return (
    <>
      {onClose && (
        <div
          className={styles.acpSessionPanelMobileBackdrop}
          onClick={onClose}
          aria-hidden="true"
        />
      )}
      <ResizeHandle
        {...panelResize.handleProps}
        isResizing={panelResize.isResizing}
        aria-label={t('sessionView.resizePanel')}
        aria-valuenow={panelResize.width}
        aria-valuemin={minPanelWidth}
        aria-valuemax={maxPanelWidth}
      />
      <section
        className={styles.acpSessionPanel}
        role="complementary"
        style={{ width: panelResize.width }}
      >
        <div className={styles.acpSessionPanelTabs} role="tablist" aria-label={t('sessionView.ariaLabel')}>
          {allTabs.map((tab, idx) => {
            const selected = tab.id === activeId;
            const cls = [
              styles.acpSessionPanelTab,
              selected ? styles.acpSessionPanelTabActive : '',
              tab.disabled ? styles.acpSessionPanelTabDisabled : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`acp-session-panel-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`acp-session-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                className={cls}
                disabled={tab.disabled}
                onClick={() => !tab.disabled && setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                title={tab.label}
              >
                {tab.icon && (
                  <span className={styles.acpSessionPanelTabIcon} aria-hidden="true">
                    {tab.icon}
                  </span>
                )}
                <span className={styles.acpSessionPanelTabLabel}>{tab.label}</span>
                {tab.onClose && (
                  <span
                    className={styles.acpSessionPanelTabClose}
                    role="button"
                    tabIndex={0}
                    aria-label={`${t('sessionView.closeTab')}: ${tab.label}`}
                    onClick={(e) => handleTabClose(e, tab)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        tab.onClose?.();
                      }
                    }}
                  >
                    <CloseOutlined />
                  </span>
                )}
              </button>
            );
          })}
          {onClose && (
            <button
              type="button"
              className={styles.acpSessionPanelMobileClose}
              onClick={onClose}
              aria-label={t('sessionView.collapse')}
              title={t('sessionView.collapse')}
            >
              <CloseOutlined />
            </button>
          )}
        </div>
        <div
          className={styles.acpSessionPanelBody}
          role="tabpanel"
          id={`acp-session-panel-${activeTab?.id ?? ''}`}
          aria-labelledby={
            activeTab ? `acp-session-panel-tab-${activeTab.id}` : undefined
          }
          tabIndex={0}
        >
          {allTabs
            .filter((tab) => visitedTabs.has(tab.id) || tab.id === activeId)
            .map((tab) => {
              const isTabActive = tab.id === activeId;
              const body =
                tab.id === SESSION_VIEW_TAB_FILES ? (
                  <FilesTabBody cwd={cwd} sessionId={sessionId} onNavigate={resolvedNavigate} />
                ) : tab.id === SESSION_VIEW_TAB_CHANGES ? (
                  <ChangesTabBody
                    cwd={cwd}
                    sessionId={sessionId}
                    active={isTabActive}
                    onNavigate={resolvedNavigate}
                  />
                ) : tab.id === SESSION_VIEW_TAB_ARTIFACTS ? (
                  <ArtifactsTabBody
                    sessionId={sessionId}
                    active={isTabActive}
                    onNavigate={resolvedNavigate}
                  />
                ) : tab.id === SESSION_VIEW_TAB_SEARCH ? (
                  <SearchTabBody
                    cwd={cwd}
                    active={isTabActive}
                    onNavigate={resolvedNavigate}
                  />
                ) : (
                  tab.content
                );
              return (
                <div
                  key={tab.id}
                  className={styles.acpSessionPanelTabPane}
                  style={{ display: isTabActive ? 'flex' : 'none' }}
                >
                  {body}
                </div>
              );
            })}
        </div>
      </section>
    </>
  );
}
