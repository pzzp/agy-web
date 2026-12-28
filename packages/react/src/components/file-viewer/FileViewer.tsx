import React, { useEffect, useRef, useState, useCallback, useMemo, useContext } from 'react';
import { useStore } from 'zustand/react';
import {
  CloseOutlined,
  EyeOutlined,
  CodeOutlined,
  CopyOutlined,
  CheckOutlined,
  ExpandOutlined,
  CompressOutlined,
  SaveOutlined,
  DownloadOutlined,
  DiffOutlined,
  FileTextOutlined,
  MessageOutlined,
  ReloadOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons';
import { acpStore, detectLanguage, fileViewerStore } from '@acp-components/core';
import { useFileViewer } from '../../hooks/useFileViewer';
import { gitDiffViewerStore } from '../../hooks/useGitDiffViewer';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { openImageLightbox } from '../../hooks/useImageLightbox';
import { showToast } from '../../hooks/useToast';
import { useCopy } from '../../hooks/useCopy';
import { PlatformContext } from '../../context/PlatformContext';
import { defineMonacoThemes, getMonacoTheme } from '../../utils/monacoTheme';
import { useI18n } from '../../i18n';
import { useSettings } from '../../context/SettingsContext';
import { Markdown } from '../markdown';
import { CsvTableView } from './CsvTableView';
import {
  isAudioPath,
  isCsvPath,
  isImagePath,
  isPdfPath,
  isTsvPath,
  isVideoPath,
} from '../../utils/viewableFile';
import { loadMonaco } from './loadMonaco';
import type { MonacoModule } from './loadMonaco';
import styles from './file-viewer.module.scss';

const EMPTY_DIRTY_CONTENTS: Record<string, string> = {};

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

const LANGUAGE_OPTIONS = [
  'plaintext',
  'c',
  'cpp',
  'python',
  'typescript',
  'javascript',
  'json',
  'yaml',
  'markdown',
  'shell',
  'ini',
  'rust',
  'go',
  'java',
  'cmake',
  'dockerfile',
  'makefile',
  'sql',
  'html',
  'css',
  'xml',
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FileViewerProps {
  /** Additional CSS class */
  className?: string;
  /** Whether the viewer pane is expanded to fill the workspace center */
  expanded?: boolean;
  /** Toggle expanded / split mode */
  onToggleExpand?: () => void;
}

// ---------------------------------------------------------------------------
// FileViewer component
// ---------------------------------------------------------------------------

export function FileViewer({ className, expanded, onToggleExpand }: FileViewerProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const canWrite = Boolean(platform?.fs?.writeFileContent);
  const getFileRawUrl = platform?.fs?.getFileRawUrl;

  const { openFiles, activeFile, openFile, closeFile, setActiveFile, revealLine, clearRevealLine } =
    useFileViewer();
  const dirtyContents = useStore(fileViewerStore, (s) => s.dirtyContents ?? EMPTY_DIRTY_CONTENTS);
  const activeDiff = gitDiffViewerStore((s) => s.activeDiff);
  const diffLoading = gitDiffViewerStore((s) => s.loading);
  const diffError = gitDiffViewerStore((s) => s.error);
  const closeDiff = gitDiffViewerStore((s) => s.closeDiff);

  const [viewingDiff, setViewingDiff] = useState(false);
  const [diffSideBySide, setDiffSideBySide] = useState(true);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const diffContainerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<import('monaco-editor').editor.IStandaloneCodeEditor | null>(null);
  const diffEditorRef = useRef<import('monaco-editor').editor.IStandaloneDiffEditor | null>(null);
  const modelsMapRef = useRef<Map<string, import('monaco-editor').editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, import('monaco-editor').editor.ICodeEditorViewState | null>>(new Map());
  const currentModelPathRef = useRef<string | null>(null);
  const emptyModelRef = useRef<import('monaco-editor').editor.ITextModel | null>(null);
  const fsReadSeqRef = useRef<Record<string, number>>({});
  const savingPathsRef = useRef<Set<string>>(new Set());
  const diffModelsRef = useRef<{
    original: import('monaco-editor').editor.ITextModel;
    modified: import('monaco-editor').editor.ITextModel;
  } | null>(null);
  const [monaco, setMonaco] = useState<MonacoModule | null>(null);
  const [monacoError, setMonacoError] = useState<string | null>(null);
  const [loadingMonaco, setLoadingMonaco] = useState(true);
  const [languageOverrides, setLanguageOverrides] = useState<Record<string, string>>({});
  const [markdownSourceMode, setMarkdownSourceMode] = useState<Record<string, boolean>>({});
  const [csvSourceMode, setCsvSourceMode] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const saveNoticeTimerRef = useRef<number | null>(null);
  const [imageZoom, setImageZoom] = useState<number>(1);
  const { copied: pathCopied, copy: copyPath } = useCopy();
  const activePathRef = useRef<string | null>(null);
  const isApplyingModelRef = useRef(false);
  const prevActiveFilePathRef = useRef<string | null>(activeFile?.path ?? null);

  useEffect(() => {
    return () => {
      if (saveNoticeTimerRef.current !== null) {
        window.clearTimeout(saveNoticeTimerRef.current);
        saveNoticeTimerRef.current = null;
      }
    };
  }, []);

  // Switch automatically into Diff tab whenever a new Git Diff is opened.
  useEffect(() => {
    if (activeDiff || diffLoading) {
      setViewingDiff(true);
    } else {
      setViewingDiff(false);
    }
  }, [activeDiff, diffLoading]);

  // Switch automatically out of Diff view whenever a regular file is opened/selected.
  useEffect(() => {
    const nextPath = activeFile?.path ?? null;
    if (nextPath && nextPath !== prevActiveFilePathRef.current) {
      setViewingDiff(false);
      setImageZoom(1);
    }
    prevActiveFilePathRef.current = nextPath;
  }, [activeFile?.path]);

  const showDiffView = Boolean(viewingDiff && (activeDiff || diffLoading || diffError));
  const effectiveLanguage = activeFile
    ? (languageOverrides[activeFile.path] ?? activeFile.language)
    : 'plaintext';
  const isImageFile = Boolean(!showDiffView && activeFile && isImagePath(activeFile.path) && getFileRawUrl);
  const isPdfFile = Boolean(!showDiffView && activeFile && isPdfPath(activeFile.path) && getFileRawUrl);
  const isVideoFile = Boolean(!showDiffView && activeFile && isVideoPath(activeFile.path) && getFileRawUrl);
  const isAudioFile = Boolean(!showDiffView && activeFile && isAudioPath(activeFile.path) && getFileRawUrl);
  const isRichBinary = isImageFile || isPdfFile || isVideoFile || isAudioFile;
  const isDelimitedFile = Boolean(
    !showDiffView && !isRichBinary && activeFile && (isCsvPath(activeFile.path) || isTsvPath(activeFile.path)),
  );
  const isMarkdownPreview = Boolean(
    !showDiffView &&
    !isRichBinary &&
    activeFile &&
    !activeFile.loading &&
    !activeFile.error &&
    effectiveLanguage === 'markdown' &&
    !markdownSourceMode[activeFile.path],
  );
  const isCsvPreview = Boolean(
    isDelimitedFile &&
    activeFile &&
    !activeFile.loading &&
    !activeFile.error &&
    !csvSourceMode[activeFile.path],
  );
  const activeDirtyContent = activeFile ? dirtyContents[activeFile.path] : undefined;
  const isActiveDirty = Boolean(activeFile && activeDirtyContent !== undefined);
  activePathRef.current = activeFile?.path ?? null;

  const handleReloadFile = useCallback(async (targetPath?: string) => {
    const path = targetPath ?? activePathRef.current;
    if (!path || !platform?.fs?.readFileContent) return;
    if (fileViewerStore.getState().dirtyContents?.[path] !== undefined) {
      const filename = path.replace(/\\/g, '/').split('/').pop() || path;
      const msg = isZh
        ? `文件 "${filename}" 有未保存的改动，重新加载将丢弃这些修改，确定继续吗？`
        : `Discard unsaved changes to "${filename}" and reload from disk?`;
      if (typeof window !== 'undefined' && !window.confirm(msg)) return;
    }
    const seq = (fsReadSeqRef.current[path] ?? 0) + 1;
    fsReadSeqRef.current[path] = seq;
    setReloading(true);
    try {
      const fresh = await platform.fs.readFileContent(path);
      if (fsReadSeqRef.current[path] !== seq) return;
      fileViewerStore.getState().setFileContent(path, fresh);
      fileViewerStore.getState().clearDirtyContent(path);
      const cachedModel = modelsMapRef.current.get(path);
      if (cachedModel && !cachedModel.isDisposed() && cachedModel.getValue() !== fresh) {
        const editor = editorRef.current;
        const savedViewState =
          editor && editor.getModel() === cachedModel ? editor.saveViewState() : null;
        isApplyingModelRef.current = true;
        try {
          cachedModel.pushStackElement();
          cachedModel.pushEditOperations(
            [],
            [{ range: cachedModel.getFullModelRange(), text: fresh }],
            () => null,
          );
          cachedModel.pushStackElement();
          if (savedViewState && editor) {
            editor.restoreViewState(savedViewState);
          }
        } finally {
          isApplyingModelRef.current = false;
        }
      }
    } catch (err) {
      setSaveNotice(err instanceof Error ? err.message : 'Reload failed');
    } finally {
      setReloading(false);
    }
  }, [platform?.fs, isZh]);

  // Auto-reload clean open files when the host SSE watcher reports disk edits
  // (for example when the agent edits a file currently visible in FileViewer).
  useEffect(() => {
    const readFile = platform?.fs?.readFileContent;
    if (!readFile) return;
    const onFsChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ filePath?: string; path?: string }>).detail;
      const changedFile = detail?.filePath;
      const storeState = fileViewerStore.getState();
      const openList = storeState.openFiles;
      for (const f of openList) {
        if (isImagePath(f.path) || isPdfPath(f.path) || isVideoPath(f.path) || isAudioPath(f.path)) continue;
        if (changedFile && normalizeSlashes(f.path) !== normalizeSlashes(changedFile)) continue;
        if (!changedFile && detail?.path) {
          const normDir = normalizeSlashes(detail.path);
          const normFile = normalizeSlashes(f.path);
          if (normFile !== normDir && !normFile.startsWith(normDir + '/')) continue;
        }
        if (savingPathsRef.current.has(f.path)) continue; // Ignore self-triggered SSE echo during save
        if (storeState.dirtyContents?.[f.path] !== undefined) continue; // Keep unsaved user edits
        const seq = (fsReadSeqRef.current[f.path] ?? 0) + 1;
        fsReadSeqRef.current[f.path] = seq;
        void readFile(f.path)
          .then((fresh) => {
            if (fsReadSeqRef.current[f.path] !== seq) return;
            if (savingPathsRef.current.has(f.path)) return;
            const latestState = fileViewerStore.getState();
            if (latestState.dirtyContents?.[f.path] !== undefined) return;
            const latestFile = latestState.openFiles.find((item) => item.path === f.path);
            if (!latestFile) return;
            if (fresh !== latestFile.content) {
              latestState.setFileContent(f.path, fresh);
            }
          })
          .catch(() => {});
      }
    };
    window.addEventListener('acp:fs-changed', onFsChanged);
    return () => window.removeEventListener('acp:fs-changed', onFsChanged);
  }, [platform?.fs?.readFileContent]);

  const handleSave = useCallback(async () => {
    const path = activePathRef.current;
    if (!path || !platform?.fs?.writeFileContent) return;
    if (savingPathsRef.current.has(path)) return;
    const cachedModelBefore = modelsMapRef.current.get(path);
    const contentToSave =
      (cachedModelBefore && !cachedModelBefore.isDisposed()
        ? cachedModelBefore.getValue()
        : undefined) ??
      (currentModelPathRef.current === path ? editorRef.current?.getValue() : undefined) ??
      fileViewerStore.getState().dirtyContents?.[path];
    if (contentToSave === undefined) return;
    savingPathsRef.current.add(path);
    fsReadSeqRef.current[path] = (fsReadSeqRef.current[path] ?? 0) + 1;
    setSaving(true);
    setSaveNotice(null);
    try {
      await platform.fs.writeFileContent(path, contentToSave);
      const latestStore = fileViewerStore.getState();
      latestStore.setFileContent(path, contentToSave);
      const isStillOpen = latestStore.openFiles.some((f) => f.path === path);
      const cachedModel = modelsMapRef.current.get(path);
      const currentLiveValue =
        cachedModel && !cachedModel.isDisposed()
          ? cachedModel.getValue()
          : latestStore.dirtyContents?.[path];
      if (!isStillOpen || currentLiveValue === undefined || currentLiveValue === contentToSave) {
        latestStore.clearDirtyContent(path);
      } else {
        latestStore.setDirtyContent(path, currentLiveValue);
      }
      setSaveNotice(isZh ? '已保存' : 'Saved');
      if (saveNoticeTimerRef.current !== null) {
        window.clearTimeout(saveNoticeTimerRef.current);
      }
      saveNoticeTimerRef.current = window.setTimeout(() => {
        saveNoticeTimerRef.current = null;
        setSaveNotice(null);
      }, 1800);
    } catch (err) {
      setSaveNotice(err instanceof Error ? err.message : 'Save failed');
    } finally {
      savingPathsRef.current.delete(path);
      if (savingPathsRef.current.size === 0) {
        setSaving(false);
      }
    }
  }, [platform?.fs, isZh]);

  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  const languageChoices = useMemo(() => {
    const base: string[] = [...LANGUAGE_OPTIONS];
    if (effectiveLanguage && !base.includes(effectiveLanguage)) {
      base.unshift(effectiveLanguage);
    }
    return base;
  }, [effectiveLanguage]);

  // Theme comes from SettingsContext so the editor follows live theme
  // switches. Reading `data-acp-theme` once on mount (as before) missed any
  // change made afterwards, leaving the Monaco theme stuck.
  const { theme } = useSettings();

  // Lazy load Monaco
  useEffect(() => {
    let cancelled = false;
    setLoadingMonaco(true);
    loadMonaco()
      .then((m) => {
        if (!cancelled) {
          setMonaco(m);
          setLoadingMonaco(false);
        }
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setMonacoError(err.message);
          setLoadingMonaco(false);
        }
      });
    return () => { cancelled = true; };
  }, []);

  const hasViewerBody = openFiles.length > 0 || Boolean(activeDiff || diffLoading || diffError);

  // Create Monaco editor instance whenever Monaco is loaded and the viewer body is mounted.
  useEffect(() => {
    if (!monaco || !hasViewerBody || !editorContainerRef.current) return;
    const modelsMap = modelsMapRef.current;
    const viewStates = viewStatesRef.current;

    // Register custom ACP themes so the editor canvas matches the panel
    // background before the editor instance is created.
    defineMonacoThemes(monaco);

    const monacoTheme = getMonacoTheme(theme);

    const editor = monaco.editor.create(editorContainerRef.current, {
      readOnly: !canWrite,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      automaticLayout: true,
      fontSize: 13.5,
      lineHeight: 22,
      letterSpacing: 0.35,
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
      lineNumbers: 'on',
      renderLineHighlight: 'line',
      theme: monacoTheme,
      padding: { top: 8 },
      scrollbar: {
        verticalScrollbarSize: 6,
        horizontalScrollbarSize: 6,
      },
      wordWrap: 'on',
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void handleSaveRef.current();
    });

    const changeSub = editor.onDidChangeModelContent(() => {
      if (isApplyingModelRef.current) return;
      const p = currentModelPathRef.current ?? activePathRef.current;
      if (!p) return;
      const val = editor.getValue();
      const store = fileViewerStore.getState();
      const stored = store.openFiles.find((f) => f.path === p)?.content;
      if (val === stored) {
        store.clearDirtyContent(p);
      } else {
        store.setDirtyContent(p, val);
      }
    });

    editorRef.current = editor;

    return () => {
      changeSub.dispose();
      editor.setModel(null);
      editor.dispose();
      editorRef.current = null;
      currentModelPathRef.current = null;
      for (const model of modelsMap.values()) {
        if (!model.isDisposed()) model.dispose();
      }
      modelsMap.clear();
      viewStates.clear();
      if (emptyModelRef.current && !emptyModelRef.current.isDisposed()) {
        emptyModelRef.current.dispose();
      }
      emptyModelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monaco, hasViewerBody]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: !canWrite });
  }, [canWrite]);

  // Dispose cached Monaco models, view states, and per-tab UI state when tabs close
  // (covers single close, Close All, and workspace/session switches).
  useEffect(() => {
    const openPaths = new Set(openFiles.map((f) => f.path));
    for (const [path, model] of modelsMapRef.current.entries()) {
      if (!openPaths.has(path)) {
        if (currentModelPathRef.current === path) {
          if (editorRef.current && editorRef.current.getModel() === model) {
            editorRef.current.setModel(null);
          }
          currentModelPathRef.current = null;
        }
        if (!model.isDisposed()) model.dispose();
        modelsMapRef.current.delete(path);
        viewStatesRef.current.delete(path);
      }
    }
    for (const key of Object.keys(fsReadSeqRef.current)) {
      if (!openPaths.has(key)) {
        delete fsReadSeqRef.current[key];
      }
    }
    setLanguageOverrides((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (openPaths.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setMarkdownSourceMode((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (openPaths.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setCsvSourceMode((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (openPaths.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [openFiles]);

  // Create/manage Monaco DiffEditor when viewing a Git Diff.
  // Theme and side-by-side changes update options in-place instead of tearing down.
  useEffect(() => {
    if (!monaco || !showDiffView || !activeDiff || activeDiff.isBinary || !diffContainerRef.current) return;
    defineMonacoThemes(monaco);
    const diffEditor = monaco.editor.createDiffEditor(diffContainerRef.current, {
      readOnly: true,
      renderSideBySide: diffSideBySide,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      automaticLayout: true,
      fontSize: 13.5,
      lineHeight: 22,
      letterSpacing: 0.35,
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
      theme: getMonacoTheme(theme),
      padding: { top: 8 },
    });
    const lang = detectLanguage(activeDiff.relPath);
    const originalModel = monaco.editor.createModel(activeDiff.original, lang);
    const modifiedModel = monaco.editor.createModel(activeDiff.modified, lang);
    diffEditor.setModel({ original: originalModel, modified: modifiedModel });
    diffEditorRef.current = diffEditor;
    diffModelsRef.current = { original: originalModel, modified: modifiedModel };

    return () => {
      diffEditor.dispose();
      diffEditorRef.current = null;
      originalModel.dispose();
      modifiedModel.dispose();
      diffModelsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monaco, showDiffView, activeDiff]);

  useEffect(() => {
    if (diffEditorRef.current) {
      diffEditorRef.current.updateOptions({ renderSideBySide: diffSideBySide });
    }
  }, [diffSideBySide]);

  // Update Monaco theme when theme changes
  useEffect(() => {
    if (monaco) {
      monaco.editor.setTheme(getMonacoTheme(theme));
    }
  }, [monaco, theme]);

  // Reuse cached ITextModel & ICodeEditorViewState per path across tab switches and saves.
  useEffect(() => {
    if (!monaco || !editorRef.current) return;
    const editor = editorRef.current;

    const prevPath = currentModelPathRef.current;
    if (prevPath && prevPath !== activeFile?.path) {
      viewStatesRef.current.set(prevPath, editor.saveViewState());
    }

    if (!activeFile || activeFile.loading || activeFile.error || isRichBinary) {
      isApplyingModelRef.current = true;
      try {
        if (!emptyModelRef.current || emptyModelRef.current.isDisposed()) {
          emptyModelRef.current = monaco.editor.createModel('', 'plaintext');
        }
        if (editor.getModel() !== emptyModelRef.current) {
          editor.setModel(emptyModelRef.current);
        }
        currentModelPathRef.current = null;
      } finally {
        isApplyingModelRef.current = false;
      }
      return;
    }

    const path = activeFile.path;
    const nextContent =
      fileViewerStore.getState().dirtyContents?.[path] ?? activeFile.content;
    const switchedFile = prevPath !== path;

    isApplyingModelRef.current = true;
    try {
      let model = modelsMapRef.current.get(path);
      let savedViewState: import('monaco-editor').editor.ICodeEditorViewState | null = null;
      if (!model || model.isDisposed()) {
        model = monaco.editor.createModel(nextContent, effectiveLanguage);
        modelsMapRef.current.set(path, model);
      } else if (model.getValue() !== nextContent) {
        if (!switchedFile && editor.getModel() === model) {
          savedViewState = editor.saveViewState();
        }
        model.pushStackElement();
        model.pushEditOperations(
          [],
          [{ range: model.getFullModelRange(), text: nextContent }],
          () => null,
        );
        model.pushStackElement();
      }

      if (editor.getModel() !== model) {
        editor.setModel(model);
      }
      currentModelPathRef.current = path;

      if (switchedFile) {
        const savedState = viewStatesRef.current.get(path);
        if (savedState) {
          editor.restoreViewState(savedState);
        }
      } else if (savedViewState) {
        editor.restoreViewState(savedViewState);
      }
    } finally {
      isApplyingModelRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    monaco,
    activeFile?.path,
    activeFile?.loading,
    activeFile?.error,
    activeFile?.content,
    activeDirtyContent,
    isRichBinary,
  ]);

  // Apply explicit language selection changes to the cached model
  useEffect(() => {
    if (!monaco || !activeFile || activeFile.loading || activeFile.error || isRichBinary) return;
    const model = modelsMapRef.current.get(activeFile.path);
    if (model && !model.isDisposed()) {
      monaco.editor.setModelLanguage(model, effectiveLanguage);
    }
  }, [monaco, activeFile, effectiveLanguage, isRichBinary]);

  // Reveal line once Monaco, the file content, and its text model are all ready.
  useEffect(() => {
    if (revealLine == null || !activeFile) return;
    if (viewingDiff) {
      setViewingDiff(false);
    }
    if (activeFile.loading || activeFile.error || isRichBinary) return;
    if (isMarkdownPreview) {
      setMarkdownSourceMode((prev) => ({ ...prev, [activeFile.path]: true }));
      return;
    }
    if (isCsvPreview) {
      setCsvSourceMode((prev) => ({ ...prev, [activeFile.path]: true }));
      return;
    }
    const editor = editorRef.current;
    if (!monaco || !editor || currentModelPathRef.current !== activeFile.path) return;

    const rafId = requestAnimationFrame(() => {
      const liveEditor = editorRef.current;
      if (!liveEditor || currentModelPathRef.current !== activeFile.path) return;
      const model = liveEditor.getModel();
      const maxLine = model?.getLineCount?.() ?? revealLine;
      const targetLine = Math.max(1, Math.min(revealLine, maxLine));
      liveEditor.layout?.();
      liveEditor.setPosition?.({ lineNumber: targetLine, column: 1 });
      liveEditor.revealLineInCenter(targetLine);
      liveEditor.focus();
      clearRevealLine();
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    revealLine,
    monaco,
    activeFile,
    viewingDiff,
    isRichBinary,
    isMarkdownPreview,
    isCsvPreview,
    clearRevealLine,
  ]);

  // Handle tab close (stop propagation & clean up unsaved dirty draft + cached per-path state)
  const closeTabClean = useCallback(
    (path: string) => {
      if (fileViewerStore.getState().dirtyContents?.[path] !== undefined) {
        const name = path.replace(/\\/g, '/').split('/').pop();
        const msg = isZh
          ? `文件 "${name}" 有未保存的改动，确定关闭并放弃修改吗？`
          : `Discard unsaved changes to "${name}"?`;
        if (typeof window !== 'undefined' && !window.confirm(msg)) return;
        fileViewerStore.getState().clearDirtyContent(path);
      }
      const model = modelsMapRef.current.get(path);
      if (model) {
        if (currentModelPathRef.current === path && editorRef.current) {
          if (emptyModelRef.current && !emptyModelRef.current.isDisposed()) {
            editorRef.current.setModel(emptyModelRef.current);
          }
          currentModelPathRef.current = null;
        }
        if (!model.isDisposed()) model.dispose();
        modelsMapRef.current.delete(path);
      }
      viewStatesRef.current.delete(path);
      delete fsReadSeqRef.current[path];
      setLanguageOverrides((prev) => {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
      setMarkdownSourceMode((prev) => {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
      setCsvSourceMode((prev) => {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
      closeFile(path);
    },
    [isZh, closeFile],
  );

  const handleTabClose = useCallback(
    (e: React.MouseEvent, path: string) => {
      e.stopPropagation();
      closeTabClean(path);
    },
    [closeTabClean],
  );

  // Get filename from path
  const getFilename = (path: string) => {
    const parts = path.replace(/\\/g, '/').split('/');
    return parts[parts.length - 1] || path;
  };

  // Get parent directory for disambiguation
  const getDirectory = (path: string) => {
    const normalized = path.replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash < 0) return '';
    if (lastSlash === 0) return '/';
    return normalized.slice(0, lastSlash);
  };

  if (openFiles.length === 0 && !activeDiff && !diffLoading && !diffError) return null;

  return (
    <div
      className={`${styles.acpFileViewer}${className ? ` ${className}` : ''}`}
    >
      {/* Tab bar */}
      <div className={styles.acpFileViewerTabBar}>
        <div className={styles.acpFileViewerTabs} role="tablist">
          {(activeDiff || diffLoading || diffError) && (
            <button
              type="button"
              className={`${styles.acpFileViewerTab}${showDiffView ? ` ${styles.acpFileViewerTabActive}` : ''}`}
              onClick={() => setViewingDiff(true)}
              role="tab"
              aria-selected={showDiffView}
              title={activeDiff ? `Diff: ${activeDiff.relPath}` : 'Git Diff'}
            >
              <DiffOutlined className={styles.acpFileViewerTabIcon} />
              <span className={styles.acpFileViewerTabName}>
                {activeDiff ? `${getFilename(activeDiff.relPath)} (Diff)` : 'Git Diff'}
              </span>
              <span
                className={styles.acpFileViewerTabClose}
                onClick={(e) => {
                  e.stopPropagation();
                  closeDiff();
                  setViewingDiff(false);
                }}
                role="button"
                tabIndex={0}
                aria-label="Close Diff"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeDiff();
                    setViewingDiff(false);
                  }
                }}
              >
                <CloseOutlined />
              </span>
            </button>
          )}
          {openFiles.map((file) => {
            const isTabActive = !showDiffView && file.path === activeFile?.path;
            const isTabDirty = dirtyContents[file.path] !== undefined;
            return (
              <button
                key={file.path}
                className={`${styles.acpFileViewerTab}${isTabActive ? ` ${styles.acpFileViewerTabActive}` : ''}`}
                onClick={() => {
                  setViewingDiff(false);
                  setActiveFile(file.path);
                }}
                role="tab"
                aria-selected={isTabActive}
                title={file.path}
              >
                {isTabDirty && <span className={styles.acpFileViewerDirtyDot} title="Unsaved changes" />}
                <span className={styles.acpFileViewerTabName}>
                  {getFilename(file.path)}
                </span>
                <span
                  className={styles.acpFileViewerTabClose}
                  onClick={(e) => handleTabClose(e, file.path)}
                  role="button"
                  tabIndex={0}
                  aria-label={`${t('fileViewer.close')} ${getFilename(file.path)}`}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      closeTabClean(file.path);
                    }
                  }}
                >
                  <CloseOutlined />
                </span>
              </button>
            );
          })}
        </div>
        <div className={styles.acpFileViewerTabActions}>
          {onToggleExpand && (
            <button
              type="button"
              className={styles.acpFileViewerActionBtn}
              onClick={onToggleExpand}
              aria-label={expanded ? 'Restore split' : 'Expand viewer'}
              title={expanded ? 'Restore split' : 'Expand viewer'}
            >
              {expanded ? <CompressOutlined /> : <ExpandOutlined />}
            </button>
          )}
          <button
            type="button"
            className={styles.acpFileViewerActionBtn}
            onClick={() => {
              const store = fileViewerStore.getState();
              const dirtyCount = Object.keys(store.dirtyContents ?? {}).length;
              if (dirtyCount > 0) {
                const msg = isZh
                  ? `有 ${dirtyCount} 个文件存在未保存的改动，确定关闭全部标签并放弃修改吗？`
                  : `Discard unsaved changes in ${dirtyCount} file${dirtyCount > 1 ? 's' : ''} and close all tabs?`;
                if (typeof window !== 'undefined' && !window.confirm(msg)) return;
              }
              closeDiff();
              for (const file of openFiles) {
                store.clearDirtyContent(file.path);
                closeFile(file.path);
              }
            }}
            aria-label={t('fileViewer.closeAll')}
            title={t('fileViewer.closeAll')}
          >
            <CloseOutlined />
          </button>
        </div>
      </div>

      {/* Diff breadcrumb */}
      {showDiffView && activeDiff && (
        <div className={styles.acpFileViewerBreadcrumb}>
          <span className={styles.acpFileViewerBreadcrumbFile}>
            Diff: {activeDiff.relPath}
          </span>
          <div className={styles.acpFileViewerBreadcrumbActions}>
            <button
              type="button"
              className={styles.acpFileViewerModeBtn}
              onClick={() => {
                const activeSid = acpStore.getState().activeSessionId;
                const diffEditor = diffEditorRef.current;
                const modEditor = diffEditor?.getModifiedEditor();
                const origEditor = diffEditor?.getOriginalEditor();
                const modSel = modEditor?.getSelection();
                const origSel = origEditor?.getSelection();
                const activeSel =
                  modSel && !modSel.isEmpty()
                    ? { sel: modSel, model: modEditor?.getModel(), side: 'modified' as const }
                    : origSel && !origSel.isEmpty()
                      ? { sel: origSel, model: origEditor?.getModel(), side: 'original' as const }
                      : null;

                let promptText: string;
                if (activeSel?.model) {
                  const { startLineNumber, endLineNumber } = activeSel.sel;
                  const lineRef =
                    startLineNumber === endLineNumber
                      ? `L${startLineNumber}`
                      : `L${startLineNumber}-L${endLineNumber}`;
                  const snippet = activeSel.model.getValueInRange(activeSel.sel).slice(0, 1200);
                  const lang = detectLanguage(activeDiff.relPath);
                  promptText = isZh
                    ? `关于 \`${activeDiff.relPath}:${lineRef}\` 的变更：\n\`\`\`${lang}\n${snippet}\n\`\`\`\n`
                    : `Regarding \`${activeDiff.relPath}:${lineRef}\`:\n\`\`\`${lang}\n${snippet}\n\`\`\`\n`;
                } else {
                  promptText = isZh
                    ? `关于 \`${activeDiff.relPath}\` 的变更：`
                    : `Regarding \`${activeDiff.relPath}\`: `;
                }
                workbenchUiStore.getState().insertToComposer(activeSid, promptText, 'quote');
                showToast({
                  kind: 'info',
                  message: activeSel
                    ? isZh ? '已把选中的 Diff 片段引用到对话' : 'Quoted selected diff lines in chat'
                    : isZh ? '已在输入框引用该变更文件' : 'Referenced diff file in chat composer',
                });
              }}
              title={isZh ? '把该文件（或选中的 Diff 行）引用到对话中进行评论或修改' : 'Comment on this diff (or selected lines) in chat'}
            >
              <MessageOutlined />
              <span>{isZh ? '评论到对话' : 'Comment'}</span>
            </button>
            <button
              type="button"
              className={styles.acpFileViewerModeBtn}
              onClick={() => setDiffSideBySide((v) => !v)}
            >
              {diffSideBySide ? (isZh ? '行内 Diff' : 'Inline') : (isZh ? '并排 Diff' : 'Side-by-side')}
            </button>
            <button
              type="button"
              className={styles.acpFileViewerModeBtn}
              onClick={() => {
                setViewingDiff(false);
                openFile(activeDiff.path);
              }}
            >
              <FileTextOutlined />
              <span>{isZh ? '打开文件' : 'Open file'}</span>
            </button>
          </div>
        </div>
      )}

      {/* File path breadcrumb */}
      {!showDiffView && activeFile && (() => {
        const dir = getDirectory(activeFile.path);
        const filename = getFilename(activeFile.path);
        return (
        <div className={styles.acpFileViewerBreadcrumb}>
          <div className={styles.acpFileViewerBreadcrumbTrail} title={activeFile.path}>
            {dir && (
              <>
                <span className={styles.acpFileViewerBreadcrumbPath}>
                  <bdi dir="ltr">{dir}</bdi>
                </span>
                {dir !== '/' && <span className={styles.acpFileViewerBreadcrumbSep}>/</span>}
              </>
            )}
            <span className={styles.acpFileViewerBreadcrumbFile}>
              {filename}
            </span>
          </div>
          <div className={styles.acpFileViewerBreadcrumbActions}>
            {saveNotice && (
              <span className={styles.acpFileViewerSaveNotice}>{saveNotice}</span>
            )}
            <button
              type="button"
              className={styles.acpFileViewerModeBtn}
              onClick={() => void copyPath(activeFile.path)}
              title={isZh ? '复制绝对路径' : 'Copy path'}
            >
              {pathCopied ? <CheckOutlined /> : <CopyOutlined />}
            </button>
            {!isRichBinary && platform?.fs?.readFileContent && (
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                disabled={reloading}
                onClick={() => void handleReloadFile(activeFile.path)}
                title={isZh ? '从磁盘重新加载' : 'Reload from disk'}
              >
                <ReloadOutlined spin={reloading} />
              </button>
            )}
            {canWrite && !isRichBinary && !isMarkdownPreview && !isCsvPreview && (
              <button
                type="button"
                className={`${styles.acpFileViewerModeBtn}${isActiveDirty ? ` ${styles.acpFileViewerModeBtnPrimary}` : ''}`}
                disabled={!isActiveDirty || saving}
                onClick={() => void handleSave()}
                title={isZh ? '保存文件 (Ctrl+S)' : 'Save file (Ctrl+S)'}
              >
                <SaveOutlined />
                <span>{saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存' : 'Save')}</span>
              </button>
            )}
            {getFileRawUrl && (
              <a
                className={styles.acpFileViewerModeBtn}
                href={getFileRawUrl(activeFile.path, true)}
                download={getFilename(activeFile.path)}
                title={isZh ? '下载文件' : 'Download file'}
              >
                <DownloadOutlined />
              </a>
            )}
            {effectiveLanguage === 'markdown' && !isRichBinary && (
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() =>
                  setMarkdownSourceMode((prev) => ({
                    ...prev,
                    [activeFile.path]: !prev[activeFile.path],
                  }))
                }
                title={isMarkdownPreview ? 'Show source' : 'Preview Markdown'}
              >
                {isMarkdownPreview ? <CodeOutlined /> : <EyeOutlined />}
                <span>{isMarkdownPreview ? 'Source' : 'Preview'}</span>
              </button>
            )}
            {isDelimitedFile && (
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() =>
                  setCsvSourceMode((prev) => ({
                    ...prev,
                    [activeFile.path]: !prev[activeFile.path],
                  }))
                }
                title={
                  isCsvPreview
                    ? (isZh ? '查看源码' : 'Show source')
                    : (isZh ? '表格预览' : 'Table preview')
                }
              >
                {isCsvPreview ? <CodeOutlined /> : <EyeOutlined />}
                <span>
                  {isCsvPreview
                    ? (isZh ? '源码' : 'Source')
                    : (isZh ? '表格' : 'Table')}
                </span>
              </button>
            )}
            {!isRichBinary && (
              <select
                className={styles.acpFileViewerLangSelect}
                value={effectiveLanguage}
                aria-label="Language"
                onChange={(e) => {
                  const nextLang = e.target.value;
                  setLanguageOverrides((prev) => ({ ...prev, [activeFile.path]: nextLang }));
                }}
              >
                {languageChoices.map((lang) => (
                  <option key={lang} value={lang}>
                    {lang}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
        );
      })()}

      {/* Editor / Diff / Media area — keep Monaco container ALWAYS mounted to prevent blank editor after viewing Diff */}
      <div className={styles.acpFileViewerEditor}>
        {showDiffView && (
          diffLoading ? (
            <div className={styles.acpFileViewerLoading}>
              <div className={styles.acpFileViewerSpinner} />
              <span>{isZh ? '正在加载 Diff…' : 'Loading diff…'}</span>
            </div>
          ) : diffError ? (
            <div className={styles.acpFileViewerError}>
              <span className={styles.acpFileViewerErrorIcon}>⚠</span>
              <span>{diffError}</span>
            </div>
          ) : activeDiff?.isBinary ? (
            <div className={styles.acpFileViewerError}>
              <span>{isZh ? '二进制文件不支持文本 Diff 对比' : 'Binary file diff preview is not available'}</span>
            </div>
          ) : (
            <div ref={diffContainerRef} className={styles.acpFileViewerMonaco} />
          )
        )}

        {!showDiffView && loadingMonaco && !isRichBinary && !isMarkdownPreview && !isCsvPreview && (
          <div className={styles.acpFileViewerLoading}>
            <div className={styles.acpFileViewerSpinner} />
            <span>{t('fileViewer.loadingMonaco')}</span>
          </div>
        )}

        {!showDiffView && monacoError && !isRichBinary && !isMarkdownPreview && !isCsvPreview && (
          <div className={styles.acpFileViewerError}>
            <span className={styles.acpFileViewerErrorIcon}>⚠</span>
            <span>{monacoError}</span>
          </div>
        )}

        {!showDiffView && activeFile?.loading && !loadingMonaco && !isRichBinary && (
          <div className={styles.acpFileViewerLoading}>
            <div className={styles.acpFileViewerSpinner} />
            <span>{t('fileViewer.loading')}</span>
          </div>
        )}

        {!showDiffView && activeFile?.error && !loadingMonaco && !isRichBinary && (
          <div className={styles.acpFileViewerError}>
            <span className={styles.acpFileViewerErrorIcon}>⚠</span>
            <span>{t('fileViewer.error')}: {activeFile.error}</span>
          </div>
        )}

        {isImageFile && activeFile && getFileRawUrl && (
          <div className={styles.acpFileViewerImageStage}>
            <div className={styles.acpFileViewerImageWrap}>
              <img
                src={getFileRawUrl(activeFile.path)}
                alt={getFilename(activeFile.path)}
                className={styles.acpFileViewerImage}
                style={
                  imageZoom !== 1
                    ? { maxWidth: 'none', maxHeight: 'none', width: `${Math.round(imageZoom * 100)}%` }
                    : undefined
                }
                onDoubleClick={() =>
                  openImageLightbox(getFileRawUrl(activeFile.path), getFilename(activeFile.path))
                }
              />
            </div>
            <div className={styles.acpFileViewerZoomBar}>
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                title={isZh ? '缩小' : 'Zoom out'}
              >
                <ZoomOutOutlined />
              </button>
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() => setImageZoom(1)}
                title={isZh ? '适配窗口' : 'Fit'}
              >
                {Math.round(imageZoom * 100)}%
              </button>
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                title={isZh ? '放大' : 'Zoom in'}
              >
                <ZoomInOutlined />
              </button>
              <button
                type="button"
                className={styles.acpFileViewerModeBtn}
                onClick={() =>
                  openImageLightbox(getFileRawUrl(activeFile.path), getFilename(activeFile.path))
                }
                title={isZh ? '全屏预览' : 'Fullscreen lightbox'}
              >
                <ExpandOutlined />
              </button>
            </div>
          </div>
        )}

        {isPdfFile && activeFile && getFileRawUrl && (
          <iframe
            className={styles.acpFileViewerPdf}
            src={getFileRawUrl(activeFile.path)}
            title={getFilename(activeFile.path)}
          />
        )}

        {isVideoFile && activeFile && getFileRawUrl && (
          <div className={styles.acpFileViewerImageWrap}>
            <video
              controls
              className={styles.acpFileViewerMedia}
              src={getFileRawUrl(activeFile.path)}
            />
          </div>
        )}

        {isAudioFile && activeFile && getFileRawUrl && (
          <div className={styles.acpFileViewerImageWrap}>
            <audio controls src={getFileRawUrl(activeFile.path)} />
          </div>
        )}

        {isMarkdownPreview && activeFile && (
          <div className={styles.acpFileViewerMarkdown}>
            <Markdown onNavigateFile={openFile} cwd={getDirectory(activeFile.path)}>
              {dirtyContents[activeFile.path] ?? activeFile.content}
            </Markdown>
          </div>
        )}

        {isCsvPreview && activeFile && (
          <CsvTableView
            key={activeFile.path}
            content={dirtyContents[activeFile.path] ?? activeFile.content}
            delimiter={isTsvPath(activeFile.path) ? '\t' : ','}
            isZh={isZh}
          />
        )}

        {/* Monaco editor container — ALWAYS mounted in DOM, visibility controlled solely by CSS */}
        <div
          ref={editorContainerRef}
          className={styles.acpFileViewerMonaco}
          style={{
            display:
              !showDiffView &&
              monaco &&
              activeFile &&
              !activeFile.loading &&
              !activeFile.error &&
              !loadingMonaco &&
              !monacoError &&
              !isMarkdownPreview &&
              !isCsvPreview &&
              !isRichBinary
                ? 'block'
                : 'none',
          }}
        />
      </div>
    </div>
  );
}
