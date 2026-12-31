import { execFile } from 'node:child_process';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { mkdir, open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Local type definition — server should not depend on @acp-components/core
export interface FileTreeNode {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  meta?: Record<string, unknown>;
}

const DEFAULT_IGNORE = [
  '.git',
  'node_modules',
  '.next',
  'dist',
  '__pycache__',
  '.DS_Store',
];

const WATCH_IGNORE_DIRS = [
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  '.cache',
  'ccache',
  '.DS_Store',
];

const MAX_TEXT_READ_BYTES = 5 * 1024 * 1024; // 5 MB

function shouldIgnore(name: string, ignore: string[], showHidden = false): boolean {
  if (ignore.includes(name)) return true;
  if (!showHidden && name.startsWith('.')) return true;
  return false;
}

export async function readDirectory(
  dirPath: string,
  options?: { ignore?: string[]; showHidden?: boolean },
): Promise<FileTreeNode[]> {
  if (process.platform === 'win32' && (dirPath === '/' || dirPath === '\\')) {
    const drives: FileTreeNode[] = [];
    for (let code = 65; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        const s = await stat(root);
        if (s.isDirectory()) {
          drives.push({ name: root, path: root, kind: 'directory' });
        }
      } catch {
        // Drive letter not mounted
      }
    }
    return drives;
  }

  const ignore = options?.ignore ?? DEFAULT_IGNORE;
  const showHidden = options?.showHidden ?? false;
  const entries = await readdir(dirPath, { withFileTypes: true });
  const nodes: FileTreeNode[] = [];

  for (const entry of entries) {
    if (shouldIgnore(entry.name, ignore, showHidden)) continue;

    const fullPath = join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    let size: number | undefined;
    let modifiedAt: string | undefined;
    try {
      const s = await stat(fullPath);
      // Follow symlinks so symlinked directories appear expandable
      isDir = s.isDirectory();
      size = s.size;
      modifiedAt = s.mtime.toISOString();
    } catch {
      // Broken symlink or permission-restricted entry: keep dirent type
    }

    nodes.push({
      name: entry.name,
      path: fullPath,
      kind: isDir ? 'directory' : 'file',
      meta: {
        ...(size !== undefined ? { size } : {}),
        ...(modifiedAt ? { modifiedAt } : {}),
      },
    });
  }

  // Sort: directories first, then alphabetical
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return nodes;
}

export interface WatchOptions {
  cwd: string;
  ignore?: string[];
  onChange: (dirPath: string, filePath?: string) => void;
}

function isIgnoredWatchSegment(seg: string, ignoreSet: ReadonlySet<string>): boolean {
  return (
    seg.startsWith('.') ||
    ignoreSet.has(seg) ||
    seg === 'CMakeFiles' ||
    /^build(?:[-_.]|$)/i.test(seg)
  );
}

/**
 * Lightweight zero-dependency depth-1 workspace watcher built on `node:fs.watch`.
 * Watches `cwd` and its immediate non-ignored subdirectories (without following
 * symlinks) so compiled single-binary builds need no external watcher package
 * and large monorepos never exhaust inotify limits.
 */
export function watchWorkspace(options: WatchOptions): () => void {
  const { cwd, ignore = WATCH_IGNORE_DIRS, onChange } = options;
  const ignoreSet = new Set(ignore);
  const watchers = new Map<string, FSWatcher>();
  let closed = false;

  const watchDir = (dirPath: string, isRoot: boolean) => {
    if (closed || watchers.has(dirPath)) return;
    try {
      const watcher = fsWatch(dirPath, { persistent: false }, (_eventType, rawName) => {
        if (closed) return;
        const name = typeof rawName === 'string' ? rawName : '';
        if (name && isIgnoredWatchSegment(name, ignoreSet)) return;
        const fullPath = name ? join(dirPath, name) : undefined;
        onChange(dirPath, fullPath);
        if (isRoot && fullPath && !watchers.has(fullPath)) {
          void stat(fullPath)
            .then((s) => {
              if (!closed && s.isDirectory()) watchDir(fullPath, false);
            })
            .catch(() => {});
        }
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {}
        watchers.delete(dirPath);
      });
      watchers.set(dirPath, watcher);
    } catch {
      // Ignore permission/watch-limit errors
    }
  };

  watchDir(cwd, true);
  void readdir(cwd, { withFileTypes: true })
    .then((entries) => {
      if (closed) return;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (isIgnoredWatchSegment(entry.name, ignoreSet)) continue;
        watchDir(join(cwd, entry.name), false);
      }
    })
    .catch(() => {});

  return () => {
    closed = true;
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    watchers.clear();
  };
}

export async function readFileContent(filePath: string): Promise<string> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error('Path is not a regular file');
  }
  if (info.size > MAX_TEXT_READ_BYTES) {
    throw new Error(
      `File is too large for text editor (${(info.size / (1024 * 1024)).toFixed(1)} MB; limit is 5 MB). Use Download instead.`,
    );
  }
  const handle = await open(filePath, 'r');
  try {
    const sampleLen = Math.min(info.size, 8192);
    if (sampleLen > 0) {
      const sample = Buffer.alloc(sampleLen);
      const { bytesRead } = await handle.read(sample, 0, sampleLen, 0);
      for (let i = 0; i < bytesRead; i++) {
        if (sample[i] === 0) {
          throw new Error('Binary file cannot be opened as plain text. Use Preview or Download instead.');
        }
      }
    }
  } finally {
    await handle.close();
  }
  return readFile(filePath, 'utf-8');
}

export async function writeFileContent(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf-8');
}

export async function createDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

export interface SearchFileEntry {
  path: string;
  relPath: string;
  name: string;
  kind: 'file' | 'directory';
}

const SEARCH_IGNORE = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  '.cache',
  'ccache',
  '.DS_Store',
]);

function scoreFuzzyMatch(relPath: string, name: string, queryLower: string): number {
  if (!queryLower) return 1;
  const relLower = relPath.toLowerCase();
  const nameLower = name.toLowerCase();
  if (nameLower === queryLower) return 1000;
  if (nameLower.startsWith(queryLower)) return 800 - nameLower.length;
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx >= 0) return 600 - nameIdx * 2 - nameLower.length;
  const relIdx = relLower.indexOf(queryLower);
  if (relIdx >= 0) return 400 - relIdx - relLower.length;

  // Subsequence match on relPath
  let qi = 0;
  let gapPenalty = 0;
  let lastIdx = -1;
  for (let i = 0; i < relLower.length && qi < queryLower.length; i++) {
    if (relLower[i] === queryLower[qi]) {
      if (lastIdx >= 0) gapPenalty += i - lastIdx - 1;
      lastIdx = i;
      qi++;
    }
  }
  if (qi === queryLower.length) {
    return Math.max(10, 200 - gapPenalty - relLower.length);
  }
  return 0;
}

export async function searchFiles(
  cwd: string,
  query: string,
  limit = 40,
): Promise<SearchFileEntry[]> {
  const queryLower = query.trim().toLowerCase();
  const scored: Array<{ entry: SearchFileEntry; score: number }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(await realpath(cwd));
  } catch {
    visitedRealDirs.add(cwd);
  }
  let visited = 0;
  const MAX_VISITED = 4000;
  const MAX_DEPTH = 6;

  while (queue.length > 0 && visited < MAX_VISITED) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visited >= MAX_VISITED) break;
      const name = entry.name;
      if (SEARCH_IGNORE.has(name)) continue;
      if (name.startsWith('.') && !queryLower.startsWith('.')) continue;

      const fullPath = join(current.dir, name);
      const relPath = relative(cwd, fullPath);
      let isDir = entry.isDirectory();
      const isSymlink = entry.isSymbolicLink();
      if (!isDir && isSymlink) {
        try {
          isDir = (await stat(fullPath)).isDirectory();
        } catch {
          isDir = false;
        }
      }
      visited++;

      const score = scoreFuzzyMatch(relPath, name, queryLower);
      if (score > 0) {
        scored.push({
          entry: {
            path: fullPath,
            relPath,
            name,
            kind: isDir ? 'directory' : 'file',
          },
          score: score + (isDir ? -5 : 5),
        });
      }

      if (isDir && current.depth < MAX_DEPTH) {
        try {
          const real = await realpath(fullPath);
          if (visitedRealDirs.has(real)) continue;
          visitedRealDirs.add(real);
        } catch {
          if (isSymlink) continue;
        }
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.entry.relPath.localeCompare(b.entry.relPath);
  });

  return scored.slice(0, limit).map((s) => s.entry);
}

export interface ContentSearchMatch {
  path: string;
  relPath: string;
  line: number;
  column: number;
  text: string;
}

export interface ContentSearchResult {
  matches: ContentSearchMatch[];
  truncated: boolean;
}

export async function searchContent(
  cwd: string,
  query: string,
  options?: { caseSensitive?: boolean; regex?: boolean; glob?: string; limit?: number },
): Promise<ContentSearchResult> {
  const q = query.trim();
  if (!q) return { matches: [], truncated: false };
  const limit = Math.min(200, Math.max(1, options?.limit ?? 100));

  const args = [
    '--json',
    '--max-count',
    '20',
    '--max-filesize',
    '1M',
    '--no-heading',
    '--color',
    'never',
    '--glob',
    '!.git/**',
    '--glob',
    '!node_modules/**',
    '--glob',
    '!dist/**',
    '--glob',
    '!build/**',
    '--glob',
    '!target/**',
    '--glob',
    '!ccache/**',
  ];

  if (!options?.caseSensitive) args.push('--ignore-case');
  if (!options?.regex) args.push('--fixed-strings');
  if (options?.glob?.trim()) {
    for (const g of splitGlobs(options.glob)) {
      args.push('--glob', g);
    }
  }
  args.push('--', q, '.');

  let stdout = '';
  try {
    const res = await execFileAsync('rg', args, {
      cwd,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    stdout = res.stdout;
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string };
    // rg exits 1 when no matches found
    if (e.code === 1) return { matches: [], truncated: false };
    if (typeof e.stdout === 'string' && e.stdout.length > 0) {
      stdout = e.stdout;
    } else if (e.code === 'ENOENT') {
      return fallbackSearchContent(cwd, q, { ...options, limit });
    } else {
      return { matches: [], truncated: false };
    }
  }

  const matches: ContentSearchMatch[] = [];
  let truncated = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let ev: {
      type?: string;
      data?: {
        path?: { text?: string };
        lines?: { text?: string };
        line_number?: number;
        submatches?: Array<{ start?: number }>;
      };
    };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== 'match' || !ev.data?.path?.text) continue;
    const rawRel = ev.data.path.text.replace(/^\.[/\\]/, '');
    const fullPath = join(cwd, rawRel);
    const lineNum = ev.data.line_number ?? 1;
    const col = (ev.data.submatches?.[0]?.start ?? 0) + 1;
    const text = (ev.data.lines?.text ?? '').replace(/\r?\n$/, '').slice(0, 300);
    matches.push({ path: fullPath, relPath: rawRel, line: lineNum, column: col, text });
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
  }

  return { matches, truncated };
}

/** Split comma-separated globs while preserving commas inside `{a,b}` braces. */
export function splitGlobs(raw: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '{') {
      braceDepth++;
      buf += ch;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      buf += ch;
    } else if (ch === ',' && braceDepth === 0) {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

function globSegmentToRegexSource(glob: string): string {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // Consume any extra consecutive asterisks
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if (ch === '{') {
      // Find matching closing brace at same depth
      let depth = 1;
      let j = i + 1;
      while (j < glob.length && depth > 0) {
        if (glob[j] === '{') depth++;
        else if (glob[j] === '}') depth--;
        j++;
      }
      if (depth === 0) {
        const inner = glob.slice(i + 1, j - 1);
        const alts = splitGlobs(inner).map((alt) => globSegmentToRegexSource(alt));
        out += `(?:${alts.join('|')})`;
        i = j;
      } else {
        out += '\\{';
        i += 1;
      }
    } else if (ch === '[') {
      const closeIdx = glob.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        let body = glob.slice(i + 1, closeIdx);
        if (body.startsWith('!')) body = '^' + body.slice(1);
        out += `[${body.replace(/\\/g, '\\\\')}]`;
        i = closeIdx + 1;
      } else {
        out += '\\[';
        i += 1;
      }
    } else if (/[.+^$()|\\[\]{}]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

export function globToRegExp(rawGlob: string): RegExp {
  const normalized = rawGlob.trim().replace(/^!/, '').replace(/^\.\//, '');
  const body = globSegmentToRegexSource(normalized);
  try {
    return normalized.includes('/')
      ? new RegExp(`^${body}$`, 'i')
      : new RegExp(`(?:^|/)${body}$`, 'i');
  } catch {
    // Malformed character class (e.g. [z-a]): fall back to literal escape
    const lit = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return normalized.includes('/')
      ? new RegExp(`^${lit}$`, 'i')
      : new RegExp(`(?:^|/)${lit}$`, 'i');
  }
}

export function compileGlobMatcher(raw: string | undefined): ((relPath: string) => boolean) | null {
  if (!raw?.trim()) return null;
  const patterns = splitGlobs(raw);
  if (patterns.length === 0) return null;
  const includes: RegExp[] = [];
  const excludes: RegExp[] = [];
  for (const p of patterns) {
    if (p.startsWith('!')) {
      const body = p.slice(1).trim();
      if (body) excludes.push(globToRegExp(body));
    } else {
      includes.push(globToRegExp(p));
    }
  }
  return (relPath: string) => {
    const normalized = relPath.replace(/\\/g, '/');
    if (includes.length > 0 && !includes.some((re) => re.test(normalized))) {
      return false;
    }
    if (excludes.some((re) => re.test(normalized))) {
      return false;
    }
    return true;
  };
}

async function fallbackSearchContent(
  cwd: string,
  query: string,
  options: { caseSensitive?: boolean; regex?: boolean; glob?: string; limit: number },
): Promise<ContentSearchResult> {
  const matches: ContentSearchMatch[] = [];
  let truncated = false;
  let re: RegExp | null = null;
  if (options.regex) {
    try {
      re = new RegExp(query, options.caseSensitive ? '' : 'i');
    } catch {
      return { matches: [], truncated: false };
    }
  }
  const needle = options.caseSensitive ? query : query.toLowerCase();
  const globMatch = compileGlobMatcher(options.glob);

  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(await realpath(cwd));
  } catch {
    visitedRealDirs.add(cwd);
  }
  let filesScanned = 0;
  const MAX_FILES = 2500;
  const MAX_DEPTH = 10;

  while (queue.length > 0 && filesScanned < MAX_FILES) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (filesScanned >= MAX_FILES) break;
      const name = entry.name;
      if (SEARCH_IGNORE.has(name) || name.startsWith('.')) continue;

      const fullPath = join(current.dir, name);
      if (entry.isDirectory()) {
        if (current.depth < MAX_DEPTH) {
          try {
            const real = await realpath(fullPath);
            if (visitedRealDirs.has(real)) continue;
            visitedRealDirs.add(real);
          } catch {
            // Proceed for normal directory
          }
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        try {
          const s = await stat(fullPath);
          if (s.isDirectory() && current.depth < MAX_DEPTH) {
            const real = await realpath(fullPath);
            if (!visitedRealDirs.has(real)) {
              visitedRealDirs.add(real);
              queue.push({ dir: fullPath, depth: current.depth + 1 });
            }
          }
        } catch {
          // Ignore broken symlink
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const relPath = relative(cwd, fullPath);
      if (globMatch && !globMatch(relPath)) {
        continue;
      }

      filesScanned++;
      let content: string;
      try {
        const info = await stat(fullPath);
        if (info.size > 512 * 1024) continue;
        content = await readFile(fullPath, 'utf-8');
        if (content.includes('\0')) continue;
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);
      let fileMatches = 0;
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        let col = -1;
        if (re) {
          const m = re.exec(lineText);
          if (m) col = m.index + 1;
        } else {
          const hay = options.caseSensitive ? lineText : lineText.toLowerCase();
          const idx = hay.indexOf(needle);
          if (idx >= 0) col = idx + 1;
        }
        if (col > 0) {
          matches.push({
            path: fullPath,
            relPath,
            line: i + 1,
            column: col,
            text: lineText.slice(0, 300),
          });
          fileMatches++;
          if (matches.length >= options.limit) {
            truncated = true;
            return { matches, truncated };
          }
          if (fileMatches >= 20) break;
        }
      }
    }
  }

  return { matches, truncated };
}
