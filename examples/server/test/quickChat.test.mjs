import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  serveNodeDiskFile,
} from '../dist/routes/index.js';
import {
  appendQuickChatSegment,
  clearQuickChatContext,
  getQuickChatFilePath,
  getQuickChatWorkspaceDir,
  loadQuickChatState,
} from '../dist/quickChat.js';
import {
  addServerWorkspace,
  loadServerWorkspaces,
  saveServerWorkspaces,
} from '../dist/workspaces.js';

function withIsolatedQuickChatEnv(fn) {
  const root = mkdtempSync(join(tmpdir(), 'agy-quick-chat-test-'));
  const prevDir = process.env.AGY_WEB_QUICK_CHAT_DIR;
  const prevFile = process.env.AGY_WEB_QUICK_CHAT_FILE;
  const prevWsFile = process.env.AGY_WEB_WORKSPACES_FILE;
  const prevBrainDir = process.env.AGY_BRAIN_DIR;
  process.env.AGY_WEB_QUICK_CHAT_DIR = join(root, 'quick-chat');
  process.env.AGY_WEB_QUICK_CHAT_FILE = join(root, 'quick-chat.json');
  process.env.AGY_WEB_WORKSPACES_FILE = join(root, 'workspaces.json');
  process.env.AGY_BRAIN_DIR = join(root, 'brain');

  const cleanup = () => {
    if (prevDir === undefined) delete process.env.AGY_WEB_QUICK_CHAT_DIR;
    else process.env.AGY_WEB_QUICK_CHAT_DIR = prevDir;
    if (prevFile === undefined) delete process.env.AGY_WEB_QUICK_CHAT_FILE;
    else process.env.AGY_WEB_QUICK_CHAT_FILE = prevFile;
    if (prevWsFile === undefined) delete process.env.AGY_WEB_WORKSPACES_FILE;
    else process.env.AGY_WEB_WORKSPACES_FILE = prevWsFile;
    if (prevBrainDir === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrainDir;
    rmSync(root, { recursive: true, force: true });
  };

  return Promise.resolve()
    .then(() => fn(root))
    .finally(cleanup);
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

function makeTestHandler(discoveredCwds = []) {
  const browserBridge = new BrowserBridge();
  const watchPool = createWorkspaceWatchPool();
  const handler = createApiHandler({
    serviceName: 'agy-web',
    mode: 'proxy',
    buildInfo: {
      version: '0.1.0',
      commit: 'abc1234',
      buildDate: '2026-12-29T00:00:00Z',
      compiled: true,
      runtime: 'bun',
      platform: 'linux/x64',
    },
    defaultCwd: tmpdir(),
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
          activePromptIds: [],
          pendingPermissionIds: [],
        };
      },
      async discoverSessionCwds() {
        return discoveredCwds;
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

test('quickChat auto-creates dedicated directory and manages append/clear lifecycle idempotently', async () => {
  await withIsolatedQuickChatEnv(async () => {
    const expectedDir = getQuickChatWorkspaceDir();
    assert.equal(existsSync(expectedDir), false);

    const initial = await loadQuickChatState();
    assert.equal(initial.version, 1);
    assert.equal(initial.cwd, expectedDir);
    assert.deepEqual(initial.segments, []);
    assert.equal(existsSync(expectedDir), true);

    // Clearing empty state is a safe no-op
    const clearedEmpty = await clearQuickChatContext();
    assert.deepEqual(clearedEmpty.segments, []);

    // Append first segment (idempotent on duplicate)
    const afterFirst = await appendQuickChatSegment('seg-1');
    assert.equal(afterFirst.segments.length, 1);
    assert.equal(afterFirst.segments[0].sessionId, 'seg-1');
    assert.equal(afterFirst.segments[0].clearedAt, undefined);

    const afterDup = await appendQuickChatSegment('seg-1');
    assert.equal(afterDup.segments.length, 1);

    // Clear seals the active segment and is idempotent on repeat
    const afterClear = await clearQuickChatContext();
    assert.equal(afterClear.segments.length, 1);
    assert.ok(afterClear.segments[0].clearedAt);
    const firstClearedAt = afterClear.segments[0].clearedAt;

    const afterRepeatClear = await clearQuickChatContext();
    assert.equal(afterRepeatClear.segments[0].clearedAt, firstClearedAt);

    // Append second segment after clear
    const afterSecond = await appendQuickChatSegment('seg-2');
    assert.equal(afterSecond.segments.length, 2);
    assert.equal(afterSecond.segments[0].sessionId, 'seg-1');
    assert.equal(afterSecond.segments[0].clearedAt, firstClearedAt);
    assert.equal(afterSecond.segments[1].sessionId, 'seg-2');
    assert.equal(afterSecond.segments[1].clearedAt, undefined);

    // Appending a third segment without explicit clear seals segment 2 to maintain invariant
    const afterThird = await appendQuickChatSegment('seg-3');
    assert.equal(afterThird.segments.length, 3);
    assert.ok(afterThird.segments[1].clearedAt);
    assert.equal(afterThird.segments[2].clearedAt, undefined);
  });
});

test('quickChat HTTP routes validate input and hide quick-chat cwd from /api/workspaces', async () => {
  await withIsolatedQuickChatEnv(async (root) => {
    const qcDir = getQuickChatWorkspaceDir();
    const projectDir = join(root, 'project-a');
    const { handler, cleanup } = makeTestHandler([qcDir, projectDir]);
    try {
      // GET /api/quick-chat
      const getUrl = new URL('http://127.0.0.1:31004/api/quick-chat');
      const getRes = await handler(new Request(getUrl), getUrl, '127.0.0.1');
      assert.ok(getRes);
      assert.equal(getRes.status, 200);
      const getBody = await getRes.json();
      assert.equal(getBody.cwd, qcDir);
      assert.deepEqual(getBody.segments, []);

      // Reject draft or empty segment ids
      const badUrl = new URL('http://127.0.0.1:31004/api/quick-chat/segments');
      const badRes = await handler(
        new Request(badUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 'draft:quick-chat' }),
        }),
        badUrl,
        '127.0.0.1',
      );
      assert.ok(badRes);
      assert.equal(badRes.status, 400);

      // Append segment via route
      const postRes = await handler(
        new Request(badUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 'qc-session-1' }),
        }),
        badUrl,
        '127.0.0.1',
      );
      assert.ok(postRes);
      assert.equal(postRes.status, 200);
      const postBody = await postRes.json();
      assert.equal(postBody.segments.length, 1);
      assert.equal(postBody.segments[0].sessionId, 'qc-session-1');

      // Clear via route
      const clearUrl = new URL('http://127.0.0.1:31004/api/quick-chat/clear');
      const clearRes = await handler(
        new Request(clearUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
        clearUrl,
        '127.0.0.1',
      );
      assert.ok(clearRes);
      assert.equal(clearRes.status, 200);
      const clearBody = await clearRes.json();
      assert.ok(clearBody.segments[0].clearedAt);

      // /api/workspaces must exclude quick-chat directory even when discovered or added explicitly
      const wsUrl = new URL('http://127.0.0.1:31004/api/workspaces');
      const wsRes = await handler(new Request(wsUrl), wsUrl, '127.0.0.1');
      assert.ok(wsRes);
      const wsBody = await wsRes.json();
      assert.deepEqual(wsBody.workspaces, [projectDir]);

      const afterAdd = await addServerWorkspace(qcDir, [qcDir, projectDir], projectDir);
      assert.equal(afterAdd.includes(qcDir), false);

      const afterSave = await saveServerWorkspaces([projectDir, qcDir], [qcDir, projectDir], projectDir);
      assert.deepEqual(afterSave, [projectDir]);

      const loadedWs = await loadServerWorkspaces([qcDir, projectDir], qcDir);
      assert.equal(loadedWs.includes(qcDir), false);
    } finally {
      cleanup();
    }
  });
});

test('loadQuickChatState backs up corrupt quick-chat.json cleanly instead of crashing', async () => {
  await withIsolatedQuickChatEnv(async (root) => {
    const filePath = join(root, 'quick-chat.json');
    writeFileSync(filePath, '{not valid json', 'utf-8');

    const state = await loadQuickChatState();
    assert.deepEqual(state.segments, []);
    const files = readdirSync(root);
    assert.ok(
      files.some((name) => name.startsWith('quick-chat.json.corrupt.')),
      'expected corrupt file backup',
    );
  });
});

test('quickChat extracts summary and turnCount on clear and lazily backfills legacy sealed segments', async () => {
  await withIsolatedQuickChatEnv(async (root) => {
    const brainDir = join(root, 'brain');
    const filePath = getQuickChatFilePath();
    const qcDir = getQuickChatWorkspaceDir();

    // Seed an existing quick-chat.json with a legacy sealed segment lacking summary/turnCount
    // plus an active unsealed segment.
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        cwd: qcDir,
        segments: [
          {
            sessionId: 'seg-legacy',
            createdAt: '2026-12-29T09:00:00.000Z',
            clearedAt: '2026-12-29T10:00:00.000Z',
          },
          {
            sessionId: 'seg-active',
            createdAt: '2026-12-30T10:00:00.000Z',
          },
        ],
      }),
      'utf-8',
    );

    writeFakeTranscript(brainDir, 'seg-legacy', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>\n统计一下最近半个月的 token 消耗情况\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
      },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'ok' },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n按模型分组再画个表\n</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        content: 'internal system notification',
      },
    ]);

    writeFakeTranscript(brainDir, 'seg-active', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n排查 XPU5 调度器回归\n</USER_REQUEST>',
      },
    ]);

    // loadQuickChatState exposes indexFilePath and backfills sealed seg-legacy only
    const loaded = await loadQuickChatState();
    assert.equal(loaded.indexFilePath, filePath);
    assert.equal(loaded.segments[0].summary, '统计一下最近半个月的 token 消耗情况');
    assert.equal(loaded.segments[0].turnCount, 2);
    assert.equal(loaded.segments[1].summary, undefined);
    assert.equal(loaded.segments[1].turnCount, undefined);

    // Backfilled metadata is persisted to disk without writing redundant indexFilePath
    const onDiskAfterLoad = JSON.parse(readFileSync(filePath, 'utf-8'));
    assert.equal(onDiskAfterLoad.indexFilePath, undefined);
    assert.equal(onDiskAfterLoad.segments[0].summary, '统计一下最近半个月的 token 消耗情况');
    assert.equal(onDiskAfterLoad.segments[0].turnCount, 2);

    // Clearing context seals seg-active and extracts its summary & turnCount immediately
    const cleared = await clearQuickChatContext();
    assert.equal(cleared.indexFilePath, filePath);
    assert.ok(cleared.segments[1].clearedAt);
    assert.equal(cleared.segments[1].summary, '排查 XPU5 调度器回归');
    assert.equal(cleared.segments[1].turnCount, 1);
  });
});
