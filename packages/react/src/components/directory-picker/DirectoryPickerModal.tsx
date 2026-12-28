import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpOutlined,
  CheckOutlined,
  CloseOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type { FileTreeNode } from '@acp-components/core';
import { useI18n } from '../../i18n';
import styles from './directory-picker.module.scss';

export interface DirectoryPickerModalProps {
  open: boolean;
  initialPath?: string;
  readDirectory: (path: string) => Promise<FileTreeNode[]>;
  createDirectory?: (path: string) => Promise<void>;
  onSelect: (path: string) => void;
  onClose: () => void;
}

function normalizePath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed || trimmed === '/') return '/';
  if (/^[A-Za-z]:[/\\]*$/.test(trimmed)) {
    const sep = trimmed.includes('/') && !trimmed.includes('\\') ? '/' : '\\';
    return `${trimmed.slice(0, 2).toUpperCase()}${sep}`;
  }
  return trimmed.replace(/[/\\]+$/, '') || '/';
}

function parentDir(p: string): string {
  const norm = normalizePath(p);
  if (norm === '/') return '/';
  if (/^[A-Za-z]:[/\\]$/.test(norm)) return '/';
  const idx = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  if (idx <= 0) return '/';
  const parent = norm.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) {
    return `${parent}${norm[idx]}`;
  }
  return parent;
}

export function DirectoryPickerModal({
  open,
  initialPath = '/root',
  readDirectory,
  createDirectory,
  onSelect,
  onClose,
}: DirectoryPickerModalProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const [currentPath, setCurrentPath] = useState(() => normalizePath(initialPath));
  const [pathInput, setPathInput] = useState(() => normalizePath(initialPath));
  const [filter, setFilter] = useState('');
  const [entries, setEntries] = useState<FileTreeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const loadSeqRef = useRef(0);

  const loadDir = useCallback(
    async (target: string) => {
      const norm = normalizePath(target);
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const nodes = await readDirectory(norm);
        if (seq !== loadSeqRef.current) return;
        const dirs = nodes.filter((n) => n.kind === 'directory');
        setEntries(dirs);
        setCurrentPath(norm);
        setPathInput(norm);
        setFilter('');
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [readDirectory],
  );

  useEffect(() => {
    if (!open) return;
    void loadDir(initialPath);
  }, [open, initialPath, loadDir]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (creatingFolder) {
          setCreatingFolder(false);
          setNewFolderName('');
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, creatingFolder, onClose]);

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filter]);

  const segments = useMemo(() => {
    if (currentPath === '/') return [{ label: '/', path: '/' }];
    if (/^[A-Za-z]:/.test(currentPath)) {
      const sep = currentPath.includes('\\') || !currentPath.includes('/') ? '\\' : '/';
      const driveRoot = `${currentPath.slice(0, 2)}${sep}`;
      const list = [
        { label: '/', path: '/' },
        { label: driveRoot, path: driveRoot },
      ];
      const parts = currentPath.slice(2).split(/[/\\]+/).filter(Boolean);
      let acc = driveRoot;
      for (const part of parts) {
        acc = acc.endsWith(sep) ? `${acc}${part}` : `${acc}${sep}${part}`;
        list.push({ label: part, path: acc });
      }
      return list;
    }
    const parts = currentPath.split('/').filter(Boolean);
    const list = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      list.push({ label: part, path: acc });
    }
    return list;
  }, [currentPath]);

  if (!open) return null;

  const modal = (
    <div className={styles.acpDirModalOverlay} onClick={onClose} role="presentation">
      <div
        className={styles.acpDirModal}
        role="dialog"
        aria-modal="true"
        aria-label={isZh ? '选择工作区目录' : 'Select workspace directory'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.acpDirModalHeader}>
          <span className={styles.acpDirModalTitle}>
            <FolderOpenOutlined />
            <span>{isZh ? '选择工作区目录' : 'Select Workspace Directory'}</span>
          </span>
          <button
            type="button"
            className={styles.acpDirModalClose}
            onClick={onClose}
            aria-label={isZh ? '关闭' : 'Close'}
          >
            <CloseOutlined />
          </button>
        </div>

        <form
          className={styles.acpDirModalPathBar}
          onSubmit={(e) => {
            e.preventDefault();
            void loadDir(pathInput);
          }}
        >
          <button
            type="button"
            className={styles.acpDirModalUpBtn}
            onClick={() => void loadDir(parentDir(currentPath))}
            disabled={currentPath === '/'}
            title={isZh ? '上一级目录' : 'Parent directory'}
          >
            <ArrowUpOutlined />
          </button>
          <input
            type="text"
            className={styles.acpDirModalInput}
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/to/project"
          />
          <button type="submit" className={styles.acpDirModalGoBtn}>
            {isZh ? '进入' : 'Go'}
          </button>
        </form>

        <div className={styles.acpDirModalBreadcrumbs}>
          {segments.map((seg, idx) => (
            <React.Fragment key={seg.path}>
              {idx > 0 && <span className={styles.acpDirModalSep}>/</span>}
              <button
                type="button"
                className={styles.acpDirModalCrumb}
                onClick={() => void loadDir(seg.path)}
              >
                {seg.label}
              </button>
            </React.Fragment>
          ))}
        </div>

        <div className={styles.acpDirModalFilter}>
          <SearchOutlined className={styles.acpDirModalFilterIcon} />
          <input
            type="text"
            className={styles.acpDirModalFilterInput}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={isZh ? '过滤当前子目录…' : 'Filter subfolders…'}
          />
          {createDirectory && (
            <button
              type="button"
              className={styles.acpDirModalGoBtn}
              onClick={() => {
                setCreatingFolder((v) => !v);
                setNewFolderName('');
              }}
              title={isZh ? '新建文件夹' : 'New folder'}
            >
              <FolderAddOutlined />
            </button>
          )}
        </div>
        {creatingFolder && createDirectory && (
          <form
            className={styles.acpDirModalPathBar}
            onSubmit={async (e) => {
              e.preventDefault();
              const clean = newFolderName.trim().replace(/^[/\\]+|[/\\]+$/g, '');
              if (!clean) return;
              const sep = currentPath.includes('\\') ? '\\' : '/';
              const target =
                currentPath === '/'
                  ? `/${clean}`
                  : currentPath.endsWith('/') || currentPath.endsWith('\\')
                    ? `${currentPath}${clean}`
                    : `${currentPath}${sep}${clean}`;
              try {
                await createDirectory(target);
                setCreatingFolder(false);
                setNewFolderName('');
                await loadDir(target);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            <input
              type="text"
              className={styles.acpDirModalInput}
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={isZh ? '输入新文件夹名称…' : 'New folder name…'}
              autoFocus
            />
            <button type="submit" className={styles.acpDirModalGoBtn}>
              {isZh ? '创建' : 'Create'}
            </button>
          </form>
        )}

        <div className={styles.acpDirModalBody}>
          {loading ? (
            <div className={styles.acpDirModalState}>{isZh ? '加载中…' : 'Loading…'}</div>
          ) : error ? (
            <div className={styles.acpDirModalError}>{error}</div>
          ) : filteredEntries.length === 0 ? (
            <div className={styles.acpDirModalState}>
              {isZh ? '当前目录下没有子文件夹' : 'No subdirectories'}
            </div>
          ) : (
            filteredEntries.map((dir) => (
              <button
                key={dir.path}
                type="button"
                className={styles.acpDirModalRow}
                onClick={() => void loadDir(dir.path)}
              >
                <FolderOutlined className={styles.acpDirModalRowIcon} />
                <span className={styles.acpDirModalRowName}>{dir.name}</span>
              </button>
            ))
          )}
        </div>

        <div className={styles.acpDirModalFooter}>
          <span className={styles.acpDirModalCurrent} title={currentPath}>
            {currentPath}
          </span>
          <div className={styles.acpDirModalFooterBtns}>
            <button type="button" className={styles.acpDirModalCancelBtn} onClick={onClose}>
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className={styles.acpDirModalSelectBtn}
              onClick={async () => {
                const candidate = normalizePath(pathInput || currentPath);
                if (candidate !== currentPath) {
                  try {
                    await readDirectory(candidate);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                    return;
                  }
                }
                onSelect(candidate);
                onClose();
              }}
            >
              <CheckOutlined />
              <span>{isZh ? '选择此目录' : 'Select Folder'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modal, document.body);
  }
  return modal;
}
