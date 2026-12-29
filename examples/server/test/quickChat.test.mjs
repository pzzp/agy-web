import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  process.env.AGY_WEB_QUICK_CHAT_DIR = join(root, 'quick-chat');
  process.env.AGY_WEB_QUICK_CHAT_FILE = join(root, 'quick-chat.json');
  process.env.AGY_WEB_WORKSPACES_FILE = join(root, 'workspaces.json');

  const cleanup = () => {
    if (prevDir === undefined) delete process.env.AGY_WEB_QUICK_CHAT_DIR;
    else process.env.AGY_WEB_QUICK_CHAT_DIR = prevDir;
    if (prevFile === undefined) delete process.env.AGY_WEB_QUICK_CHAT_FILE;
    else process.env.AGY_WEB_QUICK_CHAT_FILE = prevFile;
    if (prevWsFile === undefined) delete process.env.AGY_WEB_WORKSPACES_FILE;
    else process.env.AGY_WEB_WORKSPACES_FILE = prevWsFile;
    rmSync(root, { recursive: true, force: true });
  };

  return Promise.resolve()
    .then(() => fn(root))
    .finally(cleanup);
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
