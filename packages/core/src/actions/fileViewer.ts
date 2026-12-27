import { fileViewerStore } from '../store/fileViewerStore';

// ---------------------------------------------------------------------------
// Language detection from file extension
// ---------------------------------------------------------------------------

const EXTENSION_MAP: Record<string, string> = {
  // JavaScript / TypeScript
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',

  // Web
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.sass': 'scss',
  '.less': 'less',
  '.vue': 'html',
  '.svelte': 'html',

  // Data / Config
  '.json': 'json',
  '.jsonl': 'json',
  '.ndjson': 'json',
  '.jsonc': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.conf': 'ini',
  '.cfg': 'ini',
  '.service': 'ini',
  '.properties': 'ini',
  '.env': 'ini',
  '.xml': 'xml',
  '.svg': 'xml',
  '.diff': 'diff',
  '.patch': 'diff',

  // Markdown / Docs
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.txt': 'plaintext',
  '.log': 'plaintext',
  '.csv': 'plaintext',

  // Shell
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.fish': 'shell',
  '.bat': 'bat',
  '.cmd': 'bat',
  '.ps1': 'powershell',

  // Languages
  '.py': 'python',
  '.pyw': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.cu': 'cpp',
  '.cuh': 'cpp',
  '.xpu': 'cpp',
  '.houyi': 'cpp',
  '.hip': 'cpp',
  '.cmake': 'cmake',
  '.mk': 'makefile',
  '.cs': 'csharp',
  '.php': 'php',
  '.dart': 'dart',
  '.lua': 'lua',
  '.r': 'r',
  '.R': 'r',
  '.scala': 'scala',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.erl': 'erlang',
  '.hs': 'haskell',
  '.clj': 'clojure',
  '.cljs': 'clojure',
  '.ml': 'ocaml',
  '.mli': 'ocaml',
  '.zig': 'zig',
  '.nim': 'nim',
  '.v': 'verilog',
  '.sv': 'verilog',

  // SQL
  '.sql': 'sql',

  // Docker / CI
  '.dockerfile': 'dockerfile',

  // GraphQL
  '.graphql': 'graphql',
  '.gql': 'graphql',

  // Protobuf
  '.proto': 'protobuf',
};

// Filenames that map to a language regardless of extension
const FILENAME_MAP: Record<string, string> = {
  Dockerfile: 'dockerfile',
  Makefile: 'makefile',
  'CMakeLists.txt': 'cmake',
  '.gitignore': 'ini',
  '.gitattributes': 'ini',
  '.editorconfig': 'ini',
  '.bashrc': 'shell',
  '.zshrc': 'shell',
  '.profile': 'shell',
  Jenkinsfile: 'groovy',
};

export function detectLanguage(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/');
  const filename = parts[parts.length - 1] || '';

  if (FILENAME_MAP[filename]) return FILENAME_MAP[filename];

  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex >= 0) {
    const ext = filename.slice(dotIndex).toLowerCase();
    if (EXTENSION_MAP[ext]) return EXTENSION_MAP[ext];
  }

  return 'plaintext';
}

// ---------------------------------------------------------------------------
// Concurrency guard — avoid duplicate fetches for the same path
// ---------------------------------------------------------------------------

const _pendingReads = new Set<string>();

function fetchFileForSession(path: string, targetSessionId: string): void {
  const pendingKey = `${targetSessionId}::${path}`;
  if (_pendingReads.has(pendingKey)) return;

  const { fileContentReader } = fileViewerStore.getState();
  if (!fileContentReader) {
    fileViewerStore.getState().setFileError(path, 'File reading not configured', targetSessionId);
    return;
  }

  _pendingReads.add(pendingKey);
  fileContentReader(path)
    .then((content) => {
      fileViewerStore.getState().setFileContent(path, content, targetSessionId);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      fileViewerStore.getState().setFileError(path, msg, targetSessionId);
    })
    .finally(() => {
      _pendingReads.delete(pendingKey);
    });
}

// ---------------------------------------------------------------------------
// Public Actions (orchestration layer — store only holds pure data)
// ---------------------------------------------------------------------------

/**
 * Open a file — adds/activates the tab and fetches its content.
 *
 * If a host `fileOpenDelegate` is registered (e.g. `Platform.onOpenFile`),
 * opening is delegated entirely and no tab is created.
 *
 * For an already-open tab, merely activates it (no re-fetch) and updates the
 * reveal line. Content fetch is skipped when the tab is already loaded or
 * already in-flight.
 */
export function openFile(path: string, line?: number | null): void {
  const state = fileViewerStore.getState();

  // Delegate to host when configured (built-in viewer bypassed)
  if (state.fileOpenDelegate) {
    state.fileOpenDelegate(path, line);
    return;
  }

  if (line != null) {
    state.setRevealLine(line);
  }

  const existing = state.openFiles.find((f) => f.path === path);
  if (existing) {
    // Already open — just activate. Reuse cached content; no re-fetch.
    state.setActiveFilePath(path);
    return;
  }

  // New tab: create + activate + fetch
  const targetSessionId = state.activeSessionId;
  const language = detectLanguage(path);
  state.addTab(path, language);
  state.setActiveFilePath(path);
  fetchFileForSession(path, targetSessionId);
}

/**
 * Restore a persisted list of open file tabs for the currently active session.
 * No-ops if the active session already has tabs open or if host delegation is active.
 */
export function restoreSessionFiles(
  paths: readonly string[],
  activeFilePath: string | null,
): void {
  const state = fileViewerStore.getState();
  if (state.fileOpenDelegate || !state.fileContentReader) return;
  if (state.openFiles.length > 0 || paths.length === 0) return;

  const uniquePaths = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  if (uniquePaths.length === 0) return;

  const targetSessionId = state.activeSessionId;
  for (const path of uniquePaths) {
    state.addTab(path, detectLanguage(path));
  }
  const resolvedActive =
    activeFilePath && uniquePaths.includes(activeFilePath)
      ? activeFilePath
      : uniquePaths[0];
  state.setActiveFilePath(resolvedActive);

  for (const path of uniquePaths) {
    fetchFileForSession(path, targetSessionId);
  }
}

/** Close a file tab. */
export function closeFile(path: string): void {
  fileViewerStore.getState().closeTab(path);
}

/** Switch the active tab. */
export function setActiveFile(path: string): void {
  fileViewerStore.getState().setActiveFilePath(path);
}

/** Clear the reveal line after it has been consumed by the editor. */
export function clearRevealLine(): void {
  fileViewerStore.getState().clearRevealLine();
}
