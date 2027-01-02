import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserBridge } from '../dist/browserBridge.js';
import {
  createApiHandler,
  createWorkspaceWatchPool,
  isLoopbackDirect,
  serveNodeDiskFile,
} from '../dist/routes/index.js';
import {
  appendDispatcherSegment,
  clearDispatcherContext,
  deleteTaskSession,
  getDispatcherWorkspaceDir,
  getManagedWorktreesRoot,
  isManagedWorktreePath,
  loadDispatcherState,
  parseRelativeOrIsoTime,
  prepareTaskWorkspace,
  stageTaskSession,
  subscribeDispatcherEvents,
  updateTaskSession,
} from '../dist/dispatcher.js';
import { loadServerWorkspaces } from '../dist/workspaces.js';

function withIsolatedDispatcherEnv(fn) {
  const root = mkdtempSync(join(tmpdir(), 'agy-dispatcher-test-'));
  const keys = [
    'AGY_WEB_DISPATCHER_DIR',
    'AGY_WEB_DISPATCHER_FILE',
    'AGY_WEB_WORKTREES_DIR',
    'AGY_WEB_WORKSPACES_FILE',
    'AGY_WEB_SESSION_PREFS_FILE',
    'AGY_BRAIN_DIR',
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  process.env.AGY_WEB_DISPATCHER_DIR = join(root, 'dispatcher');
  process.env.AGY_WEB_DISPATCHER_FILE = join(root, 'dispatcher.json');
  process.env.AGY_WEB_WORKTREES_DIR = join(root, 'worktrees');
  process.env.AGY_WEB_WORKSPACES_FILE = join(root, 'workspaces.json');
  process.env.AGY_WEB_SESSION_PREFS_FILE = join(root, 'session-prefs.json');
  process.env.AGY_BRAIN_DIR = join(root, 'brain');

  const cleanup = () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmSync(root, { recursive: true, force: true });
  };

  return Promise.resolve()
    .then(() => fn(root))
    .finally(cleanup);
}

function initGitRepo(dir, { withEnvFile = false } = {}) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# Sample Repo\n', 'utf-8');
  if (withEnvFile) {
    writeFileSync(join(dir, '.env'), 'SECRET_KEY=demo\n', 'utf-8');
    writeFileSync(join(dir, '.gitignore'), '.env\n', 'utf-8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function writeFakeTranscript(brainDir, sessionId, entries) {
  const logsDir = join(brainDir, sessionId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf-8',
  );
}

function makeTestHandler(
  discoveredCwds = [],
  apiBaseUrl = 'http://127.0.0.1:31004',
  listedSessions = [],
) {
  const browserBridge = new BrowserBridge();
  const watchPool = createWorkspaceWatchPool();
  const handler = createApiHandler({
    serviceName: 'agy-web',
    mode: 'proxy',
    buildInfo: {
      version: '0.1.0',
      commit: 'abc1234',
      buildDate: '2027-01-02T00:00:00Z',
      compiled: true,
      runtime: 'bun',
      platform: 'linux/x64',
    },
    defaultCwd: tmpdir(),
    getApiBaseUrl: () => apiBaseUrl,
    getAgyBin: () => '/usr/local/bin/agy',
    setAgyBin: () => {},
    daemon: {
      async queryHealth() {
        return { reachable: true, agentPid: 1000, proxy: '', proxySource: 'none' };
      },
      async queryActiveSessionState() {
        return {
          agentPid: 1000,
          agentStartedAtMs: 1000,
          activePromptIds: ['sess-running'],
          pendingPermissionIds: [],
        };
      },
      async discoverSessionCwds() {
        return discoveredCwds;
      },
      async listSessions() {
        return listedSessions;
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
  });
  return {
    handler,
    cleanup() {
      watchPool.shutdown();
      browserBridge.shutdown();
    },
  };
}

test('loadDispatcherState seeds dedicated AGENTS.md + SKILL.md and manages segments idempotently', async () => {
  await withIsolatedDispatcherEnv(async () => {
    const dir = getDispatcherWorkspaceDir();
    const state = await loadDispatcherState('http://127.0.0.1:9527');
    assert.equal(state.cwd, dir);
    assert.deepEqual(state.segments, []);
    assert.equal(existsSync(join(dir, 'AGENTS.md')), true);
    assert.equal(existsSync(join(dir, '.agents', 'skills', 'agy-dispatcher', 'SKILL.md')), true);
    assert.match(
      readFileSync(join(dir, '.agents', 'skills', 'agy-dispatcher', 'SKILL.md'), 'utf-8'),
      /http:\/\/127\.0\.0\.1:9527\/api\/dispatcher\/tasks/,
    );

    const s1 = await appendDispatcherSegment('disp-seg-1');
    assert.equal(s1.segments.length, 1);
    assert.equal(s1.segments[0].sessionId, 'disp-seg-1');

    const s1Dup = await appendDispatcherSegment('disp-seg-1');
    assert.equal(s1Dup.segments.length, 1);

    const cleared = await clearDispatcherContext();
    assert.ok(cleared.segments[0].clearedAt);

    const s2 = await appendDispatcherSegment('disp-seg-2');
    assert.equal(s2.segments.length, 2);
    assert.equal(s2.segments[1].sessionId, 'disp-seg-2');
    assert.equal(s2.segments[1].clearedAt, undefined);
  });
});

test('prepareTaskWorkspace reuses clean repo directly, auto-creates isolated worktree when dirty or busy, and protects dirty worktree on delete', async () => {
  await withIsolatedDispatcherEnv(async (root) => {
    const repoDir = join(root, 'sample-app');
    initGitRepo(repoDir, { withEnvFile: true });

    // Clean repo with auto isolation -> direct
    const direct = await prepareTaskWorkspace({
      path: repoDir,
      isolation: 'auto',
      taskSlug: 'add-metrics',
    });
    assert.equal(direct.isGitRepo, true);
    assert.equal(direct.isWorktree, false);
    assert.equal(direct.cwd, repoDir);
    assert.equal(direct.branch, 'main');

    // Dirty repo with auto isolation -> creates isolated worktree and copies .env
    writeFileSync(join(repoDir, 'README.md'), '# Modified locally\n', 'utf-8');
    const events = [];
    const unsub = subscribeDispatcherEvents((ev) => events.push(ev));
    try {
      const wt = await prepareTaskWorkspace({
        path: repoDir,
        isolation: 'auto',
        taskSlug: 'fix-login',
      });
      assert.equal(wt.isWorktree, true);
      assert.ok(wt.worktree);
      assert.equal(isManagedWorktreePath(wt.cwd), true);
      assert.ok(wt.cwd.startsWith(getManagedWorktreesRoot()));
      assert.equal(existsSync(join(wt.cwd, '.env')), true);
      assert.equal(readFileSync(join(wt.cwd, '.env'), 'utf-8'), 'SECRET_KEY=demo\n');

      // Stage task in the worktree and verify event emission
      const { task } = await stageTaskSession({
        title: '修复登录流程',
        cwd: wt.cwd,
        initialPrompt: '请修复登录回调丢失 state 参数的问题',
        workspaceContext: wt.workspaceContext,
        recommendedTier: 'balanced',
        worktree: wt.worktree,
        projects: [
          {
            name: wt.project.name,
            rootPath: wt.repoRoot,
            branch: wt.branch,
            isWorktree: true,
            role: 'primary',
          },
        ],
      });
      assert.equal(task.status, 'staged');
      assert.equal(task.sessionId, null);
      assert.ok(events.some((e) => e.type === 'task_staged' && e.taskId === task.taskId));

      // Transition to active session
      const updated = await updateTaskSession(task.taskId, {
        status: 'active',
        sessionId: 'sess-real-1',
        startedAt: '2027-01-02T12:00:00.000Z',
      });
      assert.equal(updated.task.status, 'active');
      assert.equal(updated.task.sessionId, 'sess-real-1');

      // Active task worktree deletion is refused without force
      await assert.rejects(
        () => deleteTaskSession(task.taskId, { removeWorktree: true }),
        /active task/i,
      );

      // Archive task and make worktree dirty -> deleteTaskSession(removeWorktree: true) must still refuse without force
      await updateTaskSession(task.taskId, { status: 'archived' });
      writeFileSync(join(wt.cwd, 'uncommitted.txt'), 'wip\n', 'utf-8');
      await assert.rejects(
        () => deleteTaskSession(task.taskId, { removeWorktree: true }),
        /uncommitted changes/i,
      );
      assert.equal(existsSync(wt.cwd), true);

      // Force delete succeeds and cleans up worktree
      const deleted = await deleteTaskSession(task.taskId, {
        removeWorktree: true,
        force: true,
      });
      assert.equal(deleted.worktreeRemoved, true);
      assert.equal(deleted.state.tasks.length, 0);
      assert.equal(existsSync(wt.cwd), false);
    } finally {
      unsub();
    }

    // Invalid git URL is rejected
    await assert.rejects(
      () => prepareTaskWorkspace({ gitUrl: '-uext::sh -c evil' }),
      /invalid git\s*url/i,
    );

    // Invalid baseBranch starting with '-' is rejected (prevents git option injection)
    await assert.rejects(
      () => prepareTaskWorkspace({ path: repoDir, isolation: 'worktree', baseBranch: '--orphan' }),
      /invalid git ref/i,
    );

    // Path confinement: isManagedWorktreePath rejects '..' traversal and root self-match
    const wtRoot = getManagedWorktreesRoot();
    assert.equal(isManagedWorktreePath(wtRoot), false);
    assert.equal(isManagedWorktreePath(`${wtRoot}/../escaped`), false);
    assert.equal(isManagedWorktreePath(join(wtRoot, 'repo', '..', '..', 'outside')), false);

    // stageTaskSession rejects worktree metadata outside managed worktrees root
    await assert.rejects(
      () =>
        stageTaskSession({
          title: 'Malicious worktree',
          cwd: repoDir,
          initialPrompt: 'test',
          worktree: { repoRoot: repoDir, path: repoDir, branch: 'main' },
        }),
      /managed worktrees/i,
    );
  });
});

test('isLoopbackDirect rejects browser Fetch Metadata headers', () => {
  const cliReq = new Request('http://127.0.0.1:9527/api/dispatcher/sessions');
  assert.equal(isLoopbackDirect(cliReq, '127.0.0.1'), true);

  const browserFetchReq = new Request('http://127.0.0.1:9527/api/dispatcher/sessions', {
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' },
  });
  assert.equal(isLoopbackDirect(browserFetchReq, '127.0.0.1'), false);

  const browserNavReq = new Request('http://127.0.0.1:9527/api/dispatcher/sessions', {
    headers: { 'Sec-Fetch-Dest': 'document' },
  });
  assert.equal(isLoopbackDirect(browserNavReq, '127.0.0.1'), false);
});

test('parseRelativeOrIsoTime parses relative durations and ISO timestamps', () => {
  const before = Date.now();
  const h24 = parseRelativeOrIsoTime('24h');
  const d7 = parseRelativeOrIsoTime('7d');
  const m30 = parseRelativeOrIsoTime('30m');
  const after = Date.now();
  assert.ok(h24 !== null && h24 >= before - 24 * 3600 * 1000 && h24 <= after - 24 * 3600 * 1000);
  assert.ok(d7 !== null && d7 >= before - 7 * 86400 * 1000 && d7 <= after - 7 * 86400 * 1000);
  assert.ok(m30 !== null && m30 >= before - 30 * 60 * 1000 && m30 <= after - 30 * 60 * 1000);
  assert.equal(parseRelativeOrIsoTime('2027-01-01T00:00:00.000Z'), Date.parse('2027-01-01T00:00:00.000Z'));
  assert.equal(parseRelativeOrIsoTime('invalid-time'), null);
});

test('dispatcher HTTP routes stage/query/rename/focus tasks and exclude dispatcher & worktree cwds from /api/workspaces', async () => {
  await withIsolatedDispatcherEnv(async (root) => {
    const repoDir = join(root, 'web-app');
    initGitRepo(repoDir);

    const dispDir = getDispatcherWorkspaceDir();
    const recentIso = new Date().toISOString();
    const { handler, cleanup } = makeTestHandler(
      [dispDir, repoDir],
      'http://127.0.0.1:31004',
      [
        {
          sessionId: 'sess-regular-1',
          cwd: repoDir,
          title: '常规历史会话',
          updatedAt: recentIso,
        },
      ],
    );
    try {
      // Prepare worktree via HTTP
      const prepUrl = new URL('http://127.0.0.1:31004/api/dispatcher/projects/prepare');
      const prepRes = await handler(
        new Request(prepUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: repoDir, isolation: 'worktree', taskSlug: 'ws-fix' }),
        }),
        prepUrl,
        '127.0.0.1',
      );
      assert.equal(prepRes.status, 200);
      const prepBody = await prepRes.json();
      assert.equal(prepBody.isWorktree, true);

      // /api/workspaces hides both dispatcher dir and managed worktree dir
      const loadedWs = await loadServerWorkspaces([dispDir, prepBody.cwd, repoDir], dispDir);
      assert.deepEqual(loadedWs, [repoDir]);

      // Stage task via HTTP
      const tasksUrl = new URL('http://127.0.0.1:31004/api/dispatcher/tasks');
      const stageRes = await handler(
        new Request(tasksUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: '排查 WS 背压问题',
            cwd: prepBody.cwd,
            initialPrompt: '分析 WebSocket 发送背压并修复丢帧',
            workspaceContext: prepBody.workspaceContext,
            worktree: prepBody.worktree,
            projects: [
              {
                name: 'web-app',
                rootPath: repoDir,
                branch: prepBody.branch,
                isWorktree: true,
                role: 'primary',
              },
            ],
          }),
        }),
        tasksUrl,
        '127.0.0.1',
      );
      assert.equal(stageRes.status, 200);
      const stagedBody = await stageRes.json();
      const taskId = stagedBody.task.taskId;

      // Bind a real active sessionId and write a fake transcript for full-text query
      const patchUrl = new URL(`http://127.0.0.1:31004/api/dispatcher/tasks/${taskId}`);
      const patchRes = await handler(
        new Request(patchUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'active', sessionId: 'sess-running' }),
        }),
        patchUrl,
        '127.0.0.1',
      );
      assert.equal(patchRes.status, 200);

      writeFakeTranscript(process.env.AGY_BRAIN_DIR, 'sess-running', [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nWebSocket backpressure frame drop investigation\n</USER_REQUEST>',
        },
      ]);

      // Query sessions with project + status + full-text q
      const queryUrl = new URL(
        'http://127.0.0.1:31004/api/dispatcher/sessions?scope=managed&project=web-app&status=running&q=backpressure',
      );
      const queryRes = await handler(new Request(queryUrl), queryUrl, '127.0.0.1');
      assert.equal(queryRes.status, 200);
      const queryBody = await queryRes.json();
      assert.equal(queryBody.sessions.length, 1);
      assert.equal(queryBody.sessions[0].sessionId, 'sess-running');
      assert.equal(queryBody.sessions[0].running, true);
      assert.match(queryBody.sessions[0].snippet, /backpressure/i);

      // Query scope=all&since=7d includes regular sessions with real metadata & timestamps
      const allUrl = new URL(
        'http://127.0.0.1:31004/api/dispatcher/sessions?scope=all&since=7d&project=web-app',
      );
      const allRes = await handler(new Request(allUrl), allUrl, '127.0.0.1');
      assert.equal(allRes.status, 200);
      const allBody = await allRes.json();
      assert.ok(allBody.sessions.some((s) => s.sessionId === 'sess-regular-1' && !s.managed));
      assert.ok(allBody.sessions.some((s) => s.sessionId === 'sess-running' && s.managed));

      // Missing taskId PATCH returns 404 (not swallowed as 400)
      const missingUrl = new URL('http://127.0.0.1:31004/api/dispatcher/tasks/non-existent');
      const missingRes = await handler(
        new Request(missingUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'x' }),
        }),
        missingUrl,
        '127.0.0.1',
      );
      assert.equal(missingRes.status, 404);

      // Rename session updates managed task title
      const renameUrl = new URL('http://127.0.0.1:31004/api/dispatcher/sessions/rename');
      const renameRes = await handler(
        new Request(renameUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 'sess-running', title: 'WS 背压修复（已完成）' }),
        }),
        renameUrl,
        '127.0.0.1',
      );
      assert.equal(renameRes.status, 200);

      const stateUrl = new URL('http://127.0.0.1:31004/api/dispatcher/state');
      const stateRes = await handler(new Request(stateUrl), stateUrl, '127.0.0.1');
      const stateBody = await stateRes.json();
      assert.equal(stateBody.tasks[0].title, 'WS 背压修复（已完成）');

      // Focus emits focus_target event
      const focusEvents = [];
      const unsub = subscribeDispatcherEvents((ev) => focusEvents.push(ev));
      try {
        const focusUrl = new URL('http://127.0.0.1:31004/api/dispatcher/ui/focus');
        const focusRes = await handler(
          new Request(focusUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ taskId }),
          }),
          focusUrl,
          '127.0.0.1',
        );
        assert.equal(focusRes.status, 200);
        assert.ok(focusEvents.some((ev) => ev.type === 'focus_target' && ev.taskId === taskId));
      } finally {
        unsub();
      }
    } finally {
      cleanup();
    }
  });
});
