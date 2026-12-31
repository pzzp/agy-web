import { mkdir, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import {
  createDirectory,
  readDirectory,
  readFileContent,
  searchContent,
  searchFiles,
  writeFileContent,
} from '../fileSystem.js';
import {
  commitGitChanges,
  getGitCommitFileDiff,
  getGitCommitFiles,
  getGitDiff,
  getGitLog,
  getGitStatus,
  revertGitFile,
  stageAllGitFiles,
  stageGitFile,
  unstageAllGitFiles,
  unstageGitFile,
} from '../gitService.js';
import { killTerminalSession, listAvailableShells } from '../terminalBridge.js';
import {
  ACTIVE_CONTENT_EXTS,
  errorRes,
  jsonRes,
  MIME,
  readJsonBody,
  readRawBody,
  type ApiRouteContext,
} from './httpUtils.js';

export async function handleFilesAndGitRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  ctx: ApiRouteContext,
): Promise<Response | null> {
  // ── Filesystem routes ─────────────────────────────────────────────────────
  if (url.pathname === '/api/readdir' && req.method === 'GET') {
    const dirPath = url.searchParams.get('path');
    if (!dirPath) return jsonRes({ error: 'Missing path parameter' }, 400);
    try {
      const showHidden = url.searchParams.get('showHidden') === '1';
      return jsonRes(await readDirectory(dirPath, { showHidden }));
    } catch (err) {
      return errorRes(err, 'Failed to read directory');
    }
  }

  if (url.pathname === '/api/mkdir' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { path?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        return jsonRes({ error: 'Expected { path: string }' }, 400);
      }
      await createDirectory(body.path.trim());
      return jsonRes({ ok: true, path: body.path.trim() });
    } catch (err) {
      return errorRes(err, 'Failed to create directory');
    }
  }

  if (url.pathname === '/api/watch' && req.method === 'GET') {
    const watchCwd = url.searchParams.get('cwd');
    if (!watchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
    const encoder = new TextEncoder();
    let cleanupWatch: (() => void) | null = null;
    let hb: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    const teardown = () => {
      if (closed) return;
      closed = true;
      if (hb) {
        clearInterval(hb);
        hb = null;
      }
      if (cleanupWatch) {
        cleanupWatch();
        cleanupWatch = null;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        req.signal.addEventListener('abort', teardown, { once: true });
        const send = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            teardown();
          }
        };
        send(': connected\n\n');
        cleanupWatch = ctx.watchPool.subscribe(watchCwd, send);
        hb = setInterval(() => send(': ping\n\n'), 25_000);
      },
      cancel: teardown,
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  if (url.pathname === '/api/readfile' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) return jsonRes({ error: 'Missing path parameter' }, 400);
    try {
      const content = await readFileContent(filePath);
      return jsonRes({ content });
    } catch (err) {
      return errorRes(err, 'Failed to read file');
    }
  }

  if (url.pathname === '/api/writefile' && req.method === 'PUT') {
    try {
      const body = (await readJsonBody(req, 10 * 1024 * 1024)) as {
        path?: unknown;
        content?: unknown;
      };
      if (typeof body?.path !== 'string' || !body.path.trim() || typeof body?.content !== 'string') {
        return jsonRes({ error: 'Expected { path: string, content: string }' }, 400);
      }
      await writeFileContent(body.path, body.content);
      return jsonRes({ ok: true });
    } catch (err) {
      return errorRes(err, 'Failed to write file');
    }
  }

  if (url.pathname === '/api/download' && (req.method === 'GET' || req.method === 'HEAD')) {
    const filePath = url.searchParams.get('path');
    if (!filePath) return jsonRes({ error: 'Missing path parameter' }, 400);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return jsonRes({ error: 'Path is not a file' }, 400);
      const ext = extname(filePath).toLowerCase();
      const forceDownload =
        url.searchParams.get('download') === '1' || ACTIVE_CONTENT_EXTS.has(ext);
      const csp =
        ext === '.pdf'
          ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
          : "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
      const headers: Record<string, string> = {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Content-Length': String(info.size),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      };
      if (forceDownload) {
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(filePath))}`;
      }
      const res = await ctx.serveFile(filePath, headers, req.method === 'HEAD');
      if (!res) return jsonRes({ error: 'File or directory not found' }, 404);
      return res;
    } catch (err) {
      return errorRes(err, 'Failed to download file');
    }
  }

  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const dir = url.searchParams.get('dir');
    const name = url.searchParams.get('name');
    if (!dir || !name) return jsonRes({ error: 'Missing dir or name parameter' }, 400);
    try {
      const safeName = basename(name);
      if (!safeName || safeName === '.' || safeName === '..') {
        return jsonRes({ error: 'Invalid file name' }, 400);
      }
      const raw = await readRawBody(req, 25 * 1024 * 1024);
      await mkdir(dir, { recursive: true });
      const dest = join(dir, safeName);
      await writeFile(dest, raw);
      return jsonRes({ ok: true, path: dest, size: raw.byteLength });
    } catch (err) {
      return errorRes(err, 'Failed to upload file');
    }
  }

  if (url.pathname === '/api/search-files' && req.method === 'GET') {
    const searchCwd = url.searchParams.get('cwd');
    const q = url.searchParams.get('q') ?? '';
    const limit = Math.min(
      100,
      Math.max(1, parseInt(url.searchParams.get('limit') ?? '40', 10) || 40),
    );
    if (!searchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
    try {
      const entries = await searchFiles(searchCwd, q, limit);
      return jsonRes({ entries }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to search files');
    }
  }

  if (url.pathname === '/api/search-content' && req.method === 'GET') {
    const searchCwd = url.searchParams.get('cwd');
    const q = url.searchParams.get('q') ?? '';
    const caseSensitive = url.searchParams.get('caseSensitive') === '1';
    const regex = url.searchParams.get('regex') === '1';
    const glob = url.searchParams.get('glob') ?? undefined;
    const limit = Math.min(
      200,
      Math.max(1, parseInt(url.searchParams.get('limit') ?? '100', 10) || 100),
    );
    if (!searchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
    try {
      const result = await searchContent(searchCwd, q, { caseSensitive, regex, glob, limit });
      return jsonRes(result, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to search content');
    }
  }

  // ── Git routes ────────────────────────────────────────────────────────────
  if (url.pathname === '/api/git/status' && req.method === 'GET') {
    const gitCwd = url.searchParams.get('cwd');
    if (!gitCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
    try {
      return jsonRes(await getGitStatus(gitCwd), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to get git status');
    }
  }

  if (url.pathname === '/api/git/diff' && req.method === 'GET') {
    const gitCwd = url.searchParams.get('cwd');
    const filePath = url.searchParams.get('path');
    const rawScope = url.searchParams.get('scope');
    const scope = rawScope === 'staged' || rawScope === 'unstaged' ? rawScope : 'all';
    if (!gitCwd || !filePath) return jsonRes({ error: 'Missing cwd or path parameter' }, 400);
    try {
      return jsonRes(await getGitDiff(gitCwd, filePath, scope), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to get git diff');
    }
  }

  if (
    (url.pathname === '/api/git/stage' ||
      url.pathname === '/api/git/unstage' ||
      url.pathname === '/api/git/revert') &&
    req.method === 'POST'
  ) {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown; path?: unknown };
      if (typeof body?.cwd !== 'string' || typeof body?.path !== 'string') {
        return jsonRes({ error: 'Expected { cwd: string, path: string }' }, 400);
      }
      if (url.pathname === '/api/git/stage') await stageGitFile(body.cwd, body.path);
      else if (url.pathname === '/api/git/unstage') await unstageGitFile(body.cwd, body.path);
      else await revertGitFile(body.cwd, body.path);
      return jsonRes({ ok: true });
    } catch (err) {
      return errorRes(err, 'Git operation failed');
    }
  }

  if (
    (url.pathname === '/api/git/stage-all' || url.pathname === '/api/git/unstage-all') &&
    req.method === 'POST'
  ) {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown };
      if (typeof body?.cwd !== 'string') return jsonRes({ error: 'Expected { cwd: string }' }, 400);
      if (url.pathname === '/api/git/stage-all') await stageAllGitFiles(body.cwd);
      else await unstageAllGitFiles(body.cwd);
      return jsonRes({ ok: true });
    } catch (err) {
      return errorRes(err, 'Git operation failed');
    }
  }

  if (url.pathname === '/api/git/commit' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown; message?: unknown };
      if (typeof body?.cwd !== 'string' || typeof body?.message !== 'string') {
        return jsonRes({ error: 'Expected { cwd: string, message: string }' }, 400);
      }
      return jsonRes(await commitGitChanges(body.cwd, body.message));
    } catch (err) {
      return errorRes(err, 'Failed to commit changes');
    }
  }

  if (url.pathname === '/api/git/log' && req.method === 'GET') {
    const gitCwd = url.searchParams.get('cwd');
    const limit = Math.min(
      100,
      Math.max(1, parseInt(url.searchParams.get('limit') ?? '20', 10) || 20),
    );
    if (!gitCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
    try {
      return jsonRes({ commits: await getGitLog(gitCwd, limit) }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to get git log');
    }
  }

  if (url.pathname === '/api/git/commit-files' && req.method === 'GET') {
    const gitCwd = url.searchParams.get('cwd');
    const hash = url.searchParams.get('hash');
    if (!gitCwd || !hash) return jsonRes({ error: 'Missing cwd or hash parameter' }, 400);
    try {
      return jsonRes({ files: await getGitCommitFiles(gitCwd, hash) }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to get commit files');
    }
  }

  if (url.pathname === '/api/git/commit-diff' && req.method === 'GET') {
    const gitCwd = url.searchParams.get('cwd');
    const hash = url.searchParams.get('hash');
    const filePath = url.searchParams.get('path');
    if (!gitCwd || !hash || !filePath) {
      return jsonRes({ error: 'Missing cwd, hash, or path parameter' }, 400);
    }
    try {
      return jsonRes(await getGitCommitFileDiff(gitCwd, hash, filePath), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to get commit diff');
    }
  }

  // ── Terminal HTTP routes ──────────────────────────────────────────────────
  if (url.pathname === '/api/terminal/shells' && req.method === 'GET') {
    try {
      return jsonRes(await listAvailableShells(), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to list terminal shells');
    }
  }

  if (url.pathname === '/api/terminal/kill' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { id?: unknown };
      if (typeof body?.id !== 'string' || !body.id.trim()) {
        return jsonRes({ error: 'Expected { id: string }' }, 400);
      }
      return jsonRes({ ok: true, killed: killTerminalSession(body.id.trim()) });
    } catch (err) {
      return errorRes(err, 'Failed to kill terminal session');
    }
  }

  return null;
}
