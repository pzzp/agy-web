import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserBridge } from '../dist/browserBridge.js';
import { formatBuildVersion } from '../dist/buildInfo.js';
import {
  createApiHandler,
  createWorkspaceWatchPool,
  isLoopbackDirect,
  serveNodeDiskFile,
} from '../dist/routes/index.js';
import {
  addServerWorkspace,
  loadServerWorkspaces,
  normalizeWorkspacePath,
} from '../dist/workspaces.js';
import { assertSafeRepoPath } from '../dist/gitService.js';

function makeTestHandler(overrides = {}) {
  const browserBridge = new BrowserBridge();
  const watchPool = createWorkspaceWatchPool();
  const buildInfo = {
    version: '0.1.0',
    commit: 'abc1234',
    buildDate: '2026-12-28T01:00:00Z',
    compiled: true,
    runtime: 'bun 1.3.14',
    platform: 'linux/x64',
  };
  let agyBin = '/usr/local/bin/agy';
  const handler = createApiHandler({
    serviceName: 'agy-web',
    mode: 'proxy',
    buildInfo,
    defaultCwd: tmpdir(),
    getAgyBin: () => agyBin,
    setAgyBin: (next) => {
      agyBin = next;
    },
    daemon: {
      async queryHealth() {
        return {
          reachable: true,
          agentPid: 4242,
          proxy: '',
          proxySource: 'none',
          version: '0.1.0',
          commit: 'def5678',
          buildDate: '2026-12-27T12:00:00Z',
        };
      },
      async queryActiveSessionState() {
        return {
          agentPid: 4242,
          agentStartedAtMs: 1000,
          activePromptIds: [],
          pendingPermissionIds: [],
        };
      },
      async discoverSessionCwds() {
        return [];
      },
      triggerBackgroundCwdsRefresh() {},
      notifyActivityRefresh() {},
      notifyDismissSubagent() {},
      async reloadAgent() {
        return true;
      },
    },
    browserBridge,
    watchPool,
    extensionZipPath: null,
    serveFile: serveNodeDiskFile,
    ...overrides,
  });
  return {
    handler,
    cleanup() {
      watchPool.shutdown();
      browserBridge.shutdown();
    },
  };
}

test('GET /api/health and /api/agy-web/config expose build metadata', async () => {
  const { handler, cleanup } = makeTestHandler();
  try {
    const healthUrl = new URL('http://127.0.0.1:31004/api/health');
    const healthRes = await handler(new Request(healthUrl), healthUrl, '127.0.0.1');
    assert.ok(healthRes);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, '0.1.0');
    assert.equal(health.commit, 'abc1234');
    assert.equal(health.buildDate, '2026-12-28T01:00:00Z');
    assert.equal(health.agentPid, 4242);

    const cfgUrl = new URL('http://127.0.0.1:31004/api/agy-web/config');
    const cfgRes = await handler(new Request(cfgUrl), cfgUrl, '127.0.0.1');
    assert.ok(cfgRes);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.build.version, '0.1.0');
    assert.equal(cfg.build.commit, 'abc1234');
    assert.equal(cfg.daemonBuild.commit, 'def5678');
  } finally {
    cleanup();
  }
});

test('GET /api/readdir returns FileTreeNode[] array and git commit routes accept hash param', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-routes-test-'));
  const { handler, cleanup } = makeTestHandler({ defaultCwd: dir });
  try {
    writeFileSync(join(dir, 'hello.txt'), 'line 1\n', 'utf-8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['add', 'hello.txt'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    const commitHash = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf-8',
    }).trim();
    writeFileSync(join(dir, 'hello.txt'), 'line 1\nline 2\n', 'utf-8');

    // /api/readdir must return an array directly (matching webPlatform.ts)
    const readdirUrl = new URL(
      `http://127.0.0.1:31004/api/readdir?path=${encodeURIComponent(dir)}`,
    );
    const readdirRes = await handler(new Request(readdirUrl), readdirUrl, '127.0.0.1');
    assert.ok(readdirRes);
    assert.equal(readdirRes.status, 200);
    const nodes = await readdirRes.json();
    assert.ok(Array.isArray(nodes), 'expected /api/readdir to return an array');
    assert.ok(nodes.some((n) => n.name === 'hello.txt'));

    // /api/git/diff must support scope=all|staged|unstaged
    const diffUrl = new URL(
      `http://127.0.0.1:31004/api/git/diff?cwd=${encodeURIComponent(dir)}&path=hello.txt&scope=unstaged`,
    );
    const diffRes = await handler(new Request(diffUrl), diffUrl, '127.0.0.1');
    assert.ok(diffRes);
    assert.equal(diffRes.status, 200);
    const diffBody = await diffRes.json();
    assert.match(diffBody.modified, /line 2/);

    // /api/git/commit-files & /api/git/commit-diff must accept `hash`
    const cfUrl = new URL(
      `http://127.0.0.1:31004/api/git/commit-files?cwd=${encodeURIComponent(dir)}&hash=${commitHash}`,
    );
    const cfRes = await handler(new Request(cfUrl), cfUrl, '127.0.0.1');
    assert.ok(cfRes);
    assert.equal(cfRes.status, 200);
    const cfBody = await cfRes.json();
    assert.ok(cfBody.files.some((f) => f.relPath === 'hello.txt'));

    const cdUrl = new URL(
      `http://127.0.0.1:31004/api/git/commit-diff?cwd=${encodeURIComponent(dir)}&hash=${commitHash}&path=hello.txt`,
    );
    const cdRes = await handler(new Request(cdUrl), cdUrl, '127.0.0.1');
    assert.ok(cdRes);
    assert.equal(cdRes.status, 200);
    const cdBody = await cdRes.json();
    assert.match(cdBody.modified, /line 1/);
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CSRF guard enforces origin and content-type on mutating API routes', async () => {
  const { handler, cleanup } = makeTestHandler();
  try {
    const mkdirUrl = new URL('http://127.0.0.1:31004/api/mkdir');

    const badOriginRes = await handler(
      new Request(mkdirUrl, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:31004',
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path: '/tmp/nope' }),
      }),
      mkdirUrl,
      '127.0.0.1',
    );
    assert.equal(badOriginRes?.status, 403);

    const badCtRes = await handler(
      new Request(mkdirUrl, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:31004',
          origin: 'http://127.0.0.1:31004',
          'content-type': 'text/plain',
        },
        body: 'nope',
      }),
      mkdirUrl,
      '127.0.0.1',
    );
    assert.equal(badCtRes?.status, 415);

    // Chrome extension origin is permitted on /api/browser-bridge/poll
    const pollUrl = new URL('http://127.0.0.1:31004/api/browser-bridge/poll');
    const pollRes = await handler(
      new Request(pollUrl, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:31004',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ clientId: 'test-ext', immediate: true }),
      }),
      pollUrl,
      '127.0.0.1',
    );
    assert.equal(pollRes?.status, 200);
    const pollJson = await pollRes.json();
    assert.equal(pollJson.ack, true);
  } finally {
    cleanup();
  }
});

test('formatBuildVersion renders compiled and source versions clearly', () => {
  assert.equal(
    formatBuildVersion({
      version: '0.1.0',
      commit: '7d65b11',
      buildDate: '2026-12-28T01:20:00Z',
      compiled: true,
      runtime: 'bun 1.3.14',
      platform: 'linux/x64',
    }),
    '0.1.0 (7d65b11, 2026-12-28)',
  );
  assert.equal(
    formatBuildVersion({
      version: '0.1.0',
      commit: '7d65b11-dirty',
      buildDate: '',
      compiled: false,
      runtime: 'node 25.9.0',
      platform: 'linux/x64',
    }),
    '0.1.0 (7d65b11-dirty, source)',
  );
});

test('isLoopbackDirect rejects RFC 7239 Forwarded, X-Forwarded-For, and Origin headers', () => {
  const baseUrl = 'http://127.0.0.1:31004/api/health';
  assert.equal(isLoopbackDirect(new Request(baseUrl), '127.0.0.1'), true);
  assert.equal(isLoopbackDirect(new Request(baseUrl), '::1'), true);
  assert.equal(isLoopbackDirect(new Request(baseUrl), '10.0.0.5'), false);
  assert.equal(
    isLoopbackDirect(new Request(baseUrl, { headers: { forwarded: 'for=203.0.113.10' } }), '127.0.0.1'),
    false,
  );
  assert.equal(
    isLoopbackDirect(new Request(baseUrl, { headers: { 'x-forwarded-for': '203.0.113.10' } }), '127.0.0.1'),
    false,
  );
  assert.equal(
    isLoopbackDirect(new Request(baseUrl, { headers: { origin: 'http://127.0.0.1:31004' } }), '127.0.0.1'),
    false,
  );
});

test('workspaces mutators preserve legacy migrated workspaces and dismissed paths on first write', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-ws-migrate-'));
  const prevHome = process.env.HOME;
  const prevCfg = process.env.AGY_WEB_CONFIG_DIR;
  const prevFile = process.env.ACP_WORKSPACES_FILE;
  try {
    const legacyDir = join(tmpHome, '.config', 'acp-workbench');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, 'workspaces.json'),
      JSON.stringify({
        workspaces: ['/legacy/ws-a'],
        dismissed: ['/legacy/dismissed-b'],
      }),
      'utf-8',
    );
    process.env.HOME = tmpHome;
    delete process.env.AGY_WEB_CONFIG_DIR;
    delete process.env.ACP_WORKSPACES_FILE;

    const afterAdd = await addServerWorkspace('/new/ws-c', ['/legacy/dismissed-b'], '/default');
    assert.deepEqual(afterAdd, ['/legacy/ws-a', '/new/ws-c']);

    const reloaded = await loadServerWorkspaces(['/legacy/dismissed-b'], '/default');
    assert.deepEqual(reloaded, ['/legacy/ws-a', '/new/ws-c']);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCfg === undefined) delete process.env.AGY_WEB_CONFIG_DIR;
    else process.env.AGY_WEB_CONFIG_DIR = prevCfg;
    if (prevFile === undefined) delete process.env.ACP_WORKSPACES_FILE;
    else process.env.ACP_WORKSPACES_FILE = prevFile;
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('assertSafeRepoPath allows nested files and rejects parent directory traversal', () => {
  const root = join(tmpdir(), 'agy-repo-root');
  assert.equal(assertSafeRepoPath(root, 'src/app.ts'), join(root, 'src', 'app.ts'));
  assert.throws(() => assertSafeRepoPath(root, '../outside.txt'), /escapes git repository root/i);
  assert.throws(() => assertSafeRepoPath(root, '../../etc/passwd'), /escapes git repository root/i);
});

test('normalizeWorkspacePath maps Windows drive root variants to one canonical uppercase root', () => {
  assert.equal(normalizeWorkspacePath('c:'), 'C:/');
  assert.equal(normalizeWorkspacePath('C:/'), 'C:/');
  assert.equal(normalizeWorkspacePath('c:\\'), 'C:/');
  assert.equal(normalizeWorkspacePath('C:\\\\'), 'C:/');
  assert.equal(normalizeWorkspacePath('c:\\Users\\alice\\'), 'C:\\Users\\alice');
  assert.equal(normalizeWorkspacePath('/'), '/');
  assert.equal(normalizeWorkspacePath('/workspace/repo///'), '/workspace/repo');
});
