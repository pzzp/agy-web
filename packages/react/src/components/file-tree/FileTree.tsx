import { useCallback, useContext, useEffect, useMemo, useRef, useState, memo } from 'react';
import {
  RightOutlined,
  FolderOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  DownloadOutlined,
  CopyOutlined,
  MessageOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { FileTreeNode } from '@acp-components/core';
import { acpStore, canonicalFsPath, isSameFsPath } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { FILE_DRAG_MIME } from '../../constants';
import { useI18n } from '../../i18n';
import styles from './file-tree.module.scss';

export type { FileTreeNode };

export interface DroppedUploadFile {
  file: File;
  /** Optional relative subdirectory path when a folder is dragged from the OS. */
  subDir?: string;
}

export interface FileTreeProps {
  /** Root nodes of the file tree */
  files: FileTreeNode[];
  /** Currently active/selected file path to highlight and reveal */
  selectedPath?: string | null;
  /** Optional session-scoped expanded directory paths (overrides shared node.expanded). */
  expandedPaths?: ReadonlySet<string>;
  /** Called when the user clicks a file node */
  onNavigate?: (path: string) => void;
  /** Additional class name */
  className?: string;
  /** Whether to show the root nodes' parent path */
  showRoot?: boolean;
  /** Called when a collapsed directory is clicked */
  onExpand?: (path: string) => void;
  /** Called when an expanded directory is clicked */
  onCollapse?: (path: string) => void;
  /** Optional workspace cwd for computing relative @mention paths and upload root */
  workspaceCwd?: string | null;
  /** Optional inline substring filter */
  filterQuery?: string;
  /** Called when external OS files/folders are dropped onto a directory (or tree root) */
  onDropFiles?: (targetDir: string, entries: DroppedUploadFile[]) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sortNodesRecursive(nodes: FileTreeNode[]): FileTreeNode[] {
  return [...nodes]
    .sort((a, b) => {
      if (a.kind === 'directory' && b.kind !== 'directory') return -1;
      if (a.kind !== 'directory' && b.kind === 'directory') return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    })
    .map((node) =>
      node.children ? { ...node, children: sortNodesRecursive(node.children) } : node,
    );
}

function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    const nameMatch = node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q);
    const filteredChildren = node.children ? filterTreeNodes(node.children, q) : undefined;
    if (nameMatch || (filteredChildren && filteredChildren.length > 0)) {
      out.push(
        filteredChildren && filteredChildren.length > 0
          ? { ...node, expanded: true, children: filteredChildren }
          : node,
      );
    }
  }
  return out;
}

function getParentDirectory(filePath: string, fallbackRoot: string): string {
  const norm = filePath.replace(/[/\\]+$/, '');
  const slash = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  if (slash <= 0) return fallbackRoot;
  let parent = norm.slice(0, slash);
  if (/^[A-Za-z]:$/.test(parent)) {
    parent += norm[slash];
  }
  const canonRoot = canonicalFsPath(fallbackRoot);
  const canonParent = canonicalFsPath(parent);
  if (canonRoot && canonParent.length < canonRoot.length) {
    return fallbackRoot;
  }
  return parent;
}

function isExternalFileDrag(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types ?? []);
  return types.includes('Files') && !types.includes(FILE_DRAG_MIME);
}

interface WebkitEntryLike {
  isFile?: boolean;
  isDirectory?: boolean;
  name?: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebkitEntryLike[]) => void, err?: (e: unknown) => void) => void;
  };
}

async function collectEntryFiles(
  entry: WebkitEntryLike,
  prefixDir: string,
  out: DroppedUploadFile[],
): Promise<void> {
  if (entry.isFile && typeof entry.file === 'function') {
    const file = await new Promise<File | null>((resolve) => {
      entry.file!(
        (f) => resolve(f),
        () => resolve(null),
      );
    });
    if (file) {
      out.push(prefixDir ? { file, subDir: prefixDir } : { file });
    }
    return;
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    const nextDir = prefixDir ? `${prefixDir}/${entry.name ?? ''}` : (entry.name ?? '');
    const children: WebkitEntryLike[] = [];
    while (true) {
      const batch = await new Promise<WebkitEntryLike[]>((resolve) => {
        reader.readEntries(
          (entries) => resolve(entries),
          () => resolve([]),
        );
      });
      if (!batch || batch.length === 0) break;
      children.push(...batch);
    }
    for (const child of children) {
      await collectEntryFiles(child, nextDir, out);
    }
  }
}

async function extractDroppedFiles(dt: DataTransfer): Promise<DroppedUploadFile[]> {
  const items = dt.items ? Array.from(dt.items) : [];
  const entries: WebkitEntryLike[] = [];
  for (const item of items) {
    const withEntry = item as DataTransferItem & {
      webkitGetAsEntry?: () => WebkitEntryLike | null;
    };
    if (typeof withEntry.webkitGetAsEntry === 'function') {
      const entry = withEntry.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }
  if (entries.length > 0) {
    const collected: DroppedUploadFile[] = [];
    for (const entry of entries) {
      await collectEntryFiles(entry, '', collected);
    }
    if (collected.length > 0) return collected;
  }
  return Array.from(dt.files ?? []).map((file) => ({ file }));
}

// ---------------------------------------------------------------------------
// FileTreeRow — renders a single row in the tree
// ---------------------------------------------------------------------------

interface FileTreeRowProps {
  node: FileTreeNode;
  depth: number;
  selectedPath?: string | null;
  expandedPaths?: ReadonlySet<string>;
  forceExpand?: boolean;
  workspaceCwd?: string | null;
  dropTargetDir?: string | null;
  canDropFiles?: boolean;
  onDragOverTarget?: (dir: string) => void;
  onDropAtTarget?: (dir: string, dt: DataTransfer) => void;
  onNavigate?: (path: string) => void;
  onExpand?: (path: string) => void;
  onCollapse?: (path: string) => void;
}

const FileTreeRow = memo(function FileTreeRow({
  node,
  depth,
  selectedPath,
  expandedPaths,
  forceExpand,
  workspaceCwd,
  dropTargetDir,
  canDropFiles,
  onDragOverTarget,
  onDropAtTarget,
  onNavigate,
  onExpand,
  onCollapse,
}: FileTreeRowProps) {
  const platform = useContext(PlatformContext);
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const getFileRawUrl = platform?.fs?.getFileRawUrl;
  const expanded = forceExpand
    ? node.expanded === true
    : expandedPaths !== undefined
      ? expandedPaths.has(canonicalFsPath(node.path))
      : node.expanded === true;
  const hasChildren = node.children && node.children.length > 0;
  const isDirectory = node.kind === 'directory';
  const isSelected = !!selectedPath && isSameFsPath(node.path, selectedPath);
  const isDropTarget = Boolean(
    isDirectory && dropTargetDir && isSameFsPath(dropTargetDir, node.path),
  );

  const handleToggle = useCallback(() => {
    if (expanded) {
      onCollapse?.(node.path);
    } else {
      onExpand?.(node.path);
    }
  }, [expanded, onExpand, onCollapse, node.path]);

  const handleClick = useCallback(() => {
    if (isDirectory) {
      handleToggle();
    } else {
      onNavigate?.(node.path);
    }
  }, [isDirectory, handleToggle, onNavigate, node.path]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleClick();
      } else if (e.key === 'ArrowRight' && !expanded && isDirectory) {
        e.preventDefault();
        onExpand?.(node.path);
      } else if (e.key === 'ArrowLeft' && expanded && isDirectory) {
        e.preventDefault();
        onCollapse?.(node.path);
      }
    },
    [handleClick, expanded, isDirectory, onExpand, onCollapse, node.path],
  );

  const handleRowDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!canDropFiles || !workspaceCwd || !isExternalFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      const target = isDirectory ? node.path : getParentDirectory(node.path, workspaceCwd);
      onDragOverTarget?.(target);
    },
    [canDropFiles, workspaceCwd, isDirectory, node.path, onDragOverTarget],
  );

  const handleRowDrop = useCallback(
    (e: React.DragEvent) => {
      if (!canDropFiles || !workspaceCwd || !isExternalFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = isDirectory ? node.path : getParentDirectory(node.path, workspaceCwd);
      onDropAtTarget?.(target, e.dataTransfer);
    },
    [canDropFiles, workspaceCwd, isDirectory, node.path, onDropAtTarget],
  );

  const indentStyle: React.CSSProperties = {
    paddingLeft: `${8 + depth * 16}px`,
  };

  return (
    <>
      <div
        className={`${styles.acpFileTreeRow}${isSelected ? ` ${styles.acpFileTreeRowSelected}` : ''}${
          isDropTarget ? ` ${styles.acpFileTreeRowDropTarget}` : ''
        }`}
        style={indentStyle}
        data-path={node.path}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(FILE_DRAG_MIME, node.path);
          e.dataTransfer.setData('text/plain', node.path);
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onDragOver={handleRowDragOver}
        onDrop={handleRowDrop}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        role="treeitem"
        aria-expanded={isDirectory ? expanded : undefined}
        aria-selected={isSelected}
        tabIndex={0}
        title={node.path}
      >
        {isDirectory ? (
          <span
            className={`${styles.acpFileTreeChevron}${
              expanded ? ` ${styles.acpFileTreeChevronOpen}` : ''
            }`}
          >
            <RightOutlined />
          </span>
        ) : (
          <span className={styles.acpFileTreeSpacer} />
        )}
        <span className={styles.acpFileTreeIcon}>
          {isDirectory ? (
            expanded ? (
              <FolderOpenOutlined />
            ) : (
              <FolderOutlined />
            )
          ) : (
            <FileTextOutlined />
          )}
        </span>
        <span
          className={`${styles.acpFileTreeName}${
            !isDirectory ? ` ${styles.acpFileTreeNameFile}` : ''
          }`}
        >
          {node.name}
        </span>
        <span className={styles.acpFileTreeRowActions} onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={styles.acpFileTreeActionBtn}
            onClick={() => {
              const canonCwd = workspaceCwd ? canonicalFsPath(workspaceCwd) : '';
              const canonNode = canonicalFsPath(node.path);
              const rel =
                canonCwd && canonCwd.endsWith('/') && canonNode.startsWith(canonCwd)
                  ? canonNode.slice(canonCwd.length)
                  : canonCwd && canonNode.startsWith(`${canonCwd}/`)
                    ? canonNode.slice(canonCwd.length + 1)
                    : node.path;
              const activeSid = acpStore.getState().activeSessionId;
              workbenchUiStore.getState().insertToComposer(activeSid, `@${rel} `, 'append');
              showToast({
                kind: 'info',
                message: isZh ? `已插入 @${rel}` : `Inserted @${rel}`,
                durationMs: 2000,
              });
            }}
            title={isZh ? '插入 @路径 到输入框' : 'Insert @path into chat'}
            aria-label={isZh ? '插入路径到对话' : 'Insert path into chat'}
          >
            <MessageOutlined />
          </button>
          <button
            type="button"
            className={styles.acpFileTreeActionBtn}
            onClick={() => {
              const p = platform?.clipboard?.writeText
                ? platform.clipboard.writeText(node.path)
                : navigator.clipboard?.writeText(node.path);
              void Promise.resolve(p)
                .then(() => showToast({ kind: 'success', message: isZh ? '已复制路径' : 'Copied path', durationMs: 2000 }))
                .catch(() => showToast({ kind: 'error', message: isZh ? '复制失败' : 'Copy failed' }));
            }}
            title={isZh ? '复制绝对路径' : 'Copy path'}
            aria-label={isZh ? '复制路径' : 'Copy path'}
          >
            <CopyOutlined />
          </button>
          {!isDirectory && getFileRawUrl && (
            <a
              href={getFileRawUrl(node.path, true)}
              download={node.name}
              className={styles.acpFileTreeDownload}
              onClick={(e) => e.stopPropagation()}
              title={`Download ${node.name}`}
              aria-label={`Download ${node.name}`}
            >
              <DownloadOutlined />
            </a>
          )}
        </span>
      </div>
      {isDirectory && expanded && hasChildren && (
        <div role="group">
          {node.children!.map((child) => (
            <FileTreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              expandedPaths={expandedPaths}
              forceExpand={forceExpand}
              workspaceCwd={workspaceCwd}
              dropTargetDir={dropTargetDir}
              canDropFiles={canDropFiles}
              onDragOverTarget={onDragOverTarget}
              onDropAtTarget={onDropAtTarget}
              onNavigate={onNavigate}
              onExpand={onExpand}
              onCollapse={onCollapse}
            />
          ))}
        </div>
      )}
    </>
  );
});

// ---------------------------------------------------------------------------
// FileTree — top-level component
// ---------------------------------------------------------------------------

export function FileTree({
  files,
  selectedPath,
  expandedPaths,
  workspaceCwd,
  filterQuery,
  onNavigate,
  className,
  onExpand,
  onCollapse,
  onDropFiles,
}: FileTreeProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastScrolledPathRef = useRef<string | null>(null);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);

  const canDropFiles = Boolean(onDropFiles && workspaceCwd);

  const canonicalExpandedPaths = useMemo(() => {
    if (expandedPaths === undefined) return undefined;
    const next = new Set<string>();
    for (const p of expandedPaths) {
      next.add(canonicalFsPath(p));
    }
    return next;
  }, [expandedPaths]);

  const hierarchicalNodes = useMemo(() => {
    const sorted = sortNodesRecursive(files);
    return filterQuery?.trim() ? filterTreeNodes(sorted, filterQuery) : sorted;
  }, [files, filterQuery]);

  useEffect(() => {
    if (!selectedPath) {
      lastScrolledPathRef.current = null;
      return;
    }
    if (lastScrolledPathRef.current === selectedPath) return;
    const body = bodyRef.current;
    if (!body) return;
    const rows = body.querySelectorAll('[role="treeitem"]');
    for (const row of rows) {
      const rowPath = row.getAttribute('data-path');
      if (rowPath && isSameFsPath(rowPath, selectedPath)) {
        lastScrolledPathRef.current = selectedPath;
        (row as HTMLElement).scrollIntoView?.({ block: 'nearest' });
        break;
      }
    }
  }, [selectedPath, hierarchicalNodes]);

  const handleDragOverTarget = useCallback((dir: string) => {
    setDropTargetDir((prev) => (prev === dir ? prev : dir));
  }, []);

  const handleDropAtTarget = useCallback(
    (targetDir: string, dt: DataTransfer) => {
      setDropTargetDir(null);
      if (!onDropFiles) return;
      void extractDroppedFiles(dt).then((entries) => {
        if (entries.length > 0) {
          void onDropFiles(targetDir, entries);
        }
      });
    },
    [onDropFiles],
  );

  const handleBodyDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!canDropFiles || !workspaceCwd || !isExternalFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      handleDragOverTarget(workspaceCwd);
    },
    [canDropFiles, workspaceCwd, handleDragOverTarget],
  );

  const handleBodyDragLeave = useCallback((e: React.DragEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related === null || !e.currentTarget.contains(related)) {
      setDropTargetDir(null);
    }
  }, []);

  const handleBodyDrop = useCallback(
    (e: React.DragEvent) => {
      if (!canDropFiles || !workspaceCwd || !isExternalFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      handleDropAtTarget(workspaceCwd, e.dataTransfer);
    },
    [canDropFiles, workspaceCwd, handleDropAtTarget],
  );

  const isRootDropTarget = Boolean(
    dropTargetDir && workspaceCwd && isSameFsPath(dropTargetDir, workspaceCwd),
  );

  const dropLabel = useMemo(() => {
    if (!dropTargetDir || !workspaceCwd) return null;
    const canonRoot = canonicalFsPath(workspaceCwd);
    const canonTarget = canonicalFsPath(dropTargetDir);
    if (canonTarget === canonRoot) {
      return isZh ? '释放以上传到工作区根目录' : 'Drop to upload into workspace root';
    }
    const rel = canonRoot.endsWith('/')
      ? canonTarget.startsWith(canonRoot)
        ? canonTarget.slice(canonRoot.length)
        : canonTarget
      : canonTarget.startsWith(`${canonRoot}/`)
        ? canonTarget.slice(canonRoot.length + 1)
        : canonTarget;
    return isZh ? `释放以上传到 ${rel}/` : `Drop to upload into ${rel}/`;
  }, [dropTargetDir, workspaceCwd, isZh]);

  const hasFiles = hierarchicalNodes.length > 0;

  return (
    <div
      className={`${styles.acpFileTree}${
        className ? ` ${className}` : ''
      }`}
    >
      {dropLabel && (
        <div className={styles.acpFileTreeDropBanner} role="status">
          <UploadOutlined />
          <span>{dropLabel}</span>
        </div>
      )}
      <div
        ref={bodyRef}
        className={`${styles.acpFileTreeBody}${
          isRootDropTarget ? ` ${styles.acpFileTreeBodyDropRoot}` : ''
        }`}
        role="tree"
        aria-label={t('fileTree.title')}
        onDragOver={handleBodyDragOver}
        onDragLeave={handleBodyDragLeave}
        onDrop={handleBodyDrop}
      >
        {!hasFiles ? (
          <div className={styles.acpFileTreeEmpty}>
            {t('fileTree.empty')}
          </div>
        ) : (
          hierarchicalNodes.map((node) => (
            <FileTreeRow
              key={node.path}
              node={node}
              depth={0}
              selectedPath={selectedPath}
              expandedPaths={canonicalExpandedPaths}
              forceExpand={Boolean(filterQuery?.trim())}
              workspaceCwd={workspaceCwd}
              dropTargetDir={dropTargetDir}
              canDropFiles={canDropFiles}
              onDragOverTarget={handleDragOverTarget}
              onDropAtTarget={handleDropAtTarget}
              onNavigate={onNavigate}
              onExpand={onExpand}
              onCollapse={onCollapse}
            />
          ))
        )}
      </div>
    </div>
  );
}
