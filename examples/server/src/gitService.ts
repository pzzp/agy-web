import { execFile } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface GitChangedFile {
  path: string;
  relPath: string;
  oldPath?: string;
  status: GitFileStatus;
  stagedStatus?: GitFileStatus;
  unstagedStatus?: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

export interface GitStatusResult {
  isGitRepo: boolean;
  root: string | null;
  branch: string | null;
  files: GitChangedFile[];
}

export interface GitDiffResult {
  path: string;
  relPath: string;
  original: string;
  modified: string;
  unified: string;
  status: GitFileStatus;
  scope?: string;
  isBinary?: boolean;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
  filesCount?: number;
}

async function runGit(cwd: string, args: string[], allowNonZero = false): Promise<string> {
  const fullArgs = ['-c', 'core.quotepath=false', ...args];
  try {
    const { stdout } = await execFileAsync('git', fullArgs, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 8000,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    if (allowNonZero && err && typeof err === 'object' && 'stdout' in err) {
      return String((err as { stdout?: unknown }).stdout ?? '');
    }
    throw err;
  }
}

async function runGitBuffer(cwd: string, args: string[], allowNonZero = false): Promise<Buffer> {
  const fullArgs = ['-c', 'core.quotepath=false', ...args];
  try {
    const { stdout } = await execFileAsync('git', fullArgs, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 8000,
      encoding: 'buffer',
      windowsHide: true,
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch (err) {
    if (allowNonZero && err && typeof err === 'object' && 'stdout' in err) {
      const out = (err as { stdout?: unknown }).stdout;
      return Buffer.isBuffer(out) ? out : Buffer.from(String(out ?? ''));
    }
    throw err;
  }
}

async function getRepoRoot(cwd: string): Promise<string | null> {
  try {
    const root = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim();
    return root || null;
  } catch {
    return null;
  }
}

async function readGitBlobText(
  root: string,
  spec: string,
): Promise<{ text: string; isBinary: boolean; exists: boolean }> {
  try {
    const buf = await runGitBuffer(root, ['show', spec]);
    if (looksBinary(buf)) {
      return { text: '', isBinary: true, exists: true };
    }
    return { text: buf.toString('utf-8'), isBinary: false, exists: true };
  } catch {
    return { text: '', isBinary: false, exists: false };
  }
}

function codeToStatus(code: string): GitFileStatus | undefined {
  if (code === '?') return 'untracked';
  if (code === 'A') return 'added';
  if (code === 'D') return 'deleted';
  if (code === 'R' || code === 'C') return 'renamed';
  if (code === 'M' || code === 'T' || code === 'U') return 'modified';
  return undefined;
}
function normalizeNumstatPath(rawPath: string): string {
  // Handle rename formats like "dir/{old.ts => new.ts}" or "old.ts => new.ts"
  const braceMatch = rawPath.match(/^(.*)\{.* => (.*)\}(.*)$/);
  if (braceMatch) {
    return `${braceMatch[1]}${braceMatch[2]}${braceMatch[3]}`.replace(/\/+/g, '/').trim();
  }
  if (rawPath.includes(' => ')) {
    return rawPath.split(' => ').pop()!.trim();
  }
  return rawPath.trim();
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
    const file = normalizeNumstatPath(parts.slice(2).join('\t'));
    const prev = map.get(file);
    map.set(file, {
      additions: (prev?.additions ?? 0) + add,
      deletions: (prev?.deletions ?? 0) + del,
    });
  }
  return map;
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function getGitStatus(cwd: string): Promise<GitStatusResult> {
  const root = await getRepoRoot(cwd);
  if (!root) {
    return { isGitRepo: false, root: null, branch: null, files: [] };
  }

  let branch: string | null = null;
  try {
    branch = (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || null;
  } catch {
    branch = null;
  }

  const [porcelain, unstagedNumstat, stagedNumstat] = await Promise.all([
    runGit(root, ['status', '--porcelain=v1', '-z', '-uall'], true),
    runGit(root, ['diff', '--numstat'], true),
    runGit(root, ['diff', '--cached', '--numstat'], true),
  ]);

  const stats = parseNumstat(`${unstagedNumstat}\n${stagedNumstat}`);
  const files: GitChangedFile[] = [];

  // Parse NUL-delimited `--porcelain=v1 -z` entries safely (preserves spaces, quotes, and renames).
  const tokens = porcelain.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const relPath = token.slice(3);
    if (!relPath) continue;

    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const nextTok = tokens[i + 1];
      if (nextTok) {
        oldPath = nextTok;
        i++;
      }
    }

    const stagedStatus = x !== ' ' && x !== '?' ? codeToStatus(x) : undefined;
    const unstagedStatus = y !== ' ' ? codeToStatus(y) : undefined;
    let status: GitFileStatus = 'modified';
    if (x === '?' && y === '?') status = 'untracked';
    else if (stagedStatus === 'renamed' || unstagedStatus === 'renamed') status = 'renamed';
    else if (stagedStatus === 'added' || unstagedStatus === 'added') status = 'added';
    else if (stagedStatus === 'deleted' || unstagedStatus === 'deleted') status = 'deleted';

    const staged = x !== ' ' && x !== '?';
    const unstaged = y !== ' ';
    const stat = stats.get(relPath);
    files.push({
      path: join(root, relPath),
      relPath,
      ...(oldPath ? { oldPath } : {}),
      status,
      ...(stagedStatus ? { stagedStatus } : {}),
      ...(unstagedStatus ? { unstagedStatus } : {}),
      staged,
      unstaged,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
    });
  }

  return { isGitRepo: true, root, branch, files };
}

export function assertSafeRepoPath(root: string, relPath: string): string {
  const normRoot = resolve(root);
  const full = resolve(normRoot, normalize(relPath));
  const rel = relative(normRoot, full);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Path escapes git repository root');
  }
  return full;
}

export async function getGitDiff(
  cwd: string,
  relPath: string,
  scope: 'all' | 'staged' | 'unstaged' = 'all',
): Promise<GitDiffResult> {
  const statusInfo = await getGitStatus(cwd);
  if (!statusInfo.isGitRepo || !statusInfo.root) {
    throw new Error('Not inside a git repository');
  }
  const root = statusInfo.root;
  const fullPath = assertSafeRepoPath(root, relPath);
  const entry = statusInfo.files.find((f) => f.relPath === relPath || f.path === fullPath);
  const effectiveStatus: GitFileStatus =
    scope === 'staged'
      ? (entry?.stagedStatus ?? entry?.status ?? 'modified')
      : scope === 'unstaged'
        ? (entry?.unstagedStatus ?? entry?.status ?? 'modified')
        : (entry?.status ?? 'modified');
  const headPath = entry?.oldPath ?? relPath;

  let original = '';
  let modified = '';
  let isBinary = false;

  if (scope === 'staged') {
    if (effectiveStatus !== 'untracked' && effectiveStatus !== 'added') {
      const orig = await readGitBlobText(root, `HEAD:${headPath}`);
      if (orig.isBinary) isBinary = true;
      else original = orig.text;
    }
    if (effectiveStatus !== 'deleted' && !isBinary) {
      const mod = await readGitBlobText(root, `:${relPath}`);
      if (mod.isBinary) isBinary = true;
      else modified = mod.text;
    }
  } else if (scope === 'unstaged') {
    if (effectiveStatus !== 'untracked') {
      const idx = await readGitBlobText(root, `:${relPath}`);
      if (idx.exists) {
        if (idx.isBinary) isBinary = true;
        else original = idx.text;
      } else {
        const head = await readGitBlobText(root, `HEAD:${headPath}`);
        if (head.isBinary) isBinary = true;
        else original = head.text;
      }
    }
    if (effectiveStatus !== 'deleted' && !isBinary) {
      try {
        const buf = await readFile(fullPath);
        if (looksBinary(buf)) {
          isBinary = true;
        } else {
          modified = buf.toString('utf-8');
        }
      } catch {
        modified = '';
      }
    }
  } else {
    if (effectiveStatus !== 'untracked' && effectiveStatus !== 'added') {
      const orig = await readGitBlobText(root, `HEAD:${headPath}`);
      if (orig.isBinary) isBinary = true;
      else original = orig.text;
    }
    if (effectiveStatus !== 'deleted' && !isBinary) {
      try {
        const buf = await readFile(fullPath);
        if (looksBinary(buf)) {
          isBinary = true;
        } else {
          modified = buf.toString('utf-8');
        }
      } catch {
        modified = '';
      }
    }
  }

  let unified = '';
  if (!isBinary) {
    try {
      const paths = entry?.oldPath ? [entry.oldPath, relPath] : [relPath];
      const diffArgs =
        scope === 'staged'
          ? ['diff', '--cached', '--', ...paths]
          : scope === 'unstaged'
            ? ['diff', '--', ...paths]
            : ['diff', 'HEAD', '--', ...paths];
      unified = await runGit(root, diffArgs, true);
    } catch {
      unified = '';
    }
  }

  return {
    path: fullPath,
    relPath,
    original: isBinary ? '' : original,
    modified: isBinary ? '' : modified,
    unified,
    status: effectiveStatus,
    scope,
    ...(isBinary ? { isBinary: true } : {}),
  };
}

export async function revertGitFile(cwd: string, relPath: string): Promise<void> {
  const statusInfo = await getGitStatus(cwd);
  if (!statusInfo.isGitRepo || !statusInfo.root) {
    throw new Error('Not inside a git repository');
  }
  const root = statusInfo.root;
  const fullPath = assertSafeRepoPath(root, relPath);
  const entry = statusInfo.files.find((f) => f.relPath === relPath || f.path === fullPath);

  if (entry?.status === 'untracked') {
    await unlink(fullPath);
    return;
  }

  // Renamed files: restore original path from HEAD and remove the renamed target.
  if (entry?.oldPath) {
    assertSafeRepoPath(root, entry.oldPath);
    try {
      await runGit(root, ['rm', '-f', '--cached', '--', relPath], true);
      await runGit(root, ['restore', '--staged', '--worktree', '--', entry.oldPath]);
    } catch {
      await runGit(root, ['checkout', 'HEAD', '--', entry.oldPath]);
    }
    try {
      await unlink(fullPath);
    } catch {
      // May already be removed
    }
    return;
  }

  // Newly added staged files do not exist in HEAD — unstage and delete.
  if (entry?.status === 'added') {
    try {
      await runGit(root, ['rm', '-f', '--cached', '--', relPath]);
    } catch {
      await runGit(root, ['reset', 'HEAD', '--', relPath], true);
    }
    try {
      await unlink(fullPath);
    } catch {
      // File may already be removed
    }
    return;
  }

  // Unstage if staged, then restore working tree to HEAD.
  try {
    await runGit(root, ['restore', '--staged', '--worktree', '--', relPath]);
  } catch {
    await runGit(root, ['checkout', 'HEAD', '--', relPath]);
  }
}

export async function stageGitFile(cwd: string, relPath: string): Promise<void> {
  const root = await getRepoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository');
  assertSafeRepoPath(root, relPath);
  await runGit(root, ['add', '-A', '--', relPath]);
}

export async function unstageGitFile(cwd: string, relPath: string): Promise<void> {
  const root = await getRepoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository');
  assertSafeRepoPath(root, relPath);
  try {
    await runGit(root, ['restore', '--staged', '--', relPath]);
  } catch {
    try {
      await runGit(root, ['reset', 'HEAD', '--', relPath]);
    } catch {
      // Unborn HEAD (repository with 0 commits)
      await runGit(root, ['rm', '-f', '--cached', '--', relPath]);
    }
  }
}

export async function stageAllGitFiles(cwd: string): Promise<void> {
  const root = await getRepoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository');
  await runGit(root, ['add', '-A']);
}

export async function unstageAllGitFiles(cwd: string): Promise<void> {
  const root = await getRepoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository');
  try {
    await runGit(root, ['restore', '--staged', '.']);
  } catch {
    try {
      await runGit(root, ['reset', 'HEAD']);
    } catch {
      // Unborn HEAD (repository with 0 commits)
      await runGit(root, ['rm', '-r', '-f', '--cached', '.']);
    }
  }
}

export async function commitGitChanges(
  cwd: string,
  message: string,
): Promise<{ ok: boolean; output: string }> {
  const trimmed = message.trim();
  if (!trimmed) throw new Error('Commit message cannot be empty');
  const root = await getRepoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository');
  const output = await runGit(root, ['commit', '-m', trimmed]);
  return { ok: true, output: output.trim() };
}

export async function getGitLog(cwd: string, limit = 20): Promise<GitCommitEntry[]> {
  let root: string;
  try {
    root = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return [];
  }
  const safeLimit = Math.min(50, Math.max(1, limit));
  let raw = '';
  try {
    raw = await runGit(root, [
      'log',
      `-n`,
      String(safeLimit),
      '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%aI',
    ]);
  } catch {
    return [];
  }
  const commits: GitCommitEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, shortHash, subject, author, date] = line.split('\x1f');
    if (hash && shortHash) {
      commits.push({
        hash,
        shortHash,
        subject: subject ?? '',
        author: author ?? '',
        date: date ?? '',
      });
    }
  }
  return commits;
}

export async function getGitCommitFiles(
  cwd: string,
  commitHash: string,
): Promise<GitChangedFile[]> {
  if (!/^[0-9a-fA-F]{6,40}$/.test(commitHash)) {
    throw new Error('Invalid commit hash');
  }
  const root = await getRepoRoot(cwd);
  if (!root) return [];
  const [nameStatus, numstat] = await Promise.all([
    runGit(root, ['show', '--pretty=format:', '--name-status', commitHash], true),
    runGit(root, ['show', '--pretty=format:', '--numstat', commitHash], true),
  ]);
  const stats = parseNumstat(numstat);
  const files: GitChangedFile[] = [];
  for (const line of nameStatus.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0][0];
    const relPath = parts[parts.length - 1].trim();
    let status: GitFileStatus = 'modified';
    if (code === 'A') status = 'added';
    else if (code === 'D') status = 'deleted';
    else if (code === 'R') status = 'renamed';
    const stat = stats.get(relPath);
    files.push({
      path: join(root, relPath),
      relPath,
      status,
      staged: true,
      unstaged: false,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
    });
  }
  return files;
}

export async function getGitCommitFileDiff(
  cwd: string,
  commitHash: string,
  relPath: string,
): Promise<GitDiffResult> {
  if (!/^[0-9a-fA-F]{6,40}$/.test(commitHash)) {
    throw new Error('Invalid commit hash');
  }
  const root = await getRepoRoot(cwd);
  if (!root) {
    throw new Error('Not inside a git repository');
  }
  const fullPath = assertSafeRepoPath(root, relPath);

  const orig = await readGitBlobText(root, `${commitHash}^:${relPath}`);
  const mod = await readGitBlobText(root, `${commitHash}:${relPath}`);
  const isBinary = orig.isBinary || mod.isBinary;
  let unified = '';
  if (!isBinary) {
    try {
      unified = await runGit(root, ['show', '--pretty=format:', commitHash, '--', relPath], true);
    } catch {
      unified = '';
    }
  }
  return {
    path: fullPath,
    relPath,
    original: isBinary ? '' : orig.text,
    modified: isBinary ? '' : mod.text,
    unified,
    status: !orig.exists ? 'added' : !mod.exists ? 'deleted' : 'modified',
    scope: `commit:${commitHash}`,
    ...(isBinary ? { isBinary: true } : {}),
  };
}
