import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
  createSessionShare,
  deleteSessionShare,
  getPublicSessionShare,
  hasSessionShare,
  listSessionShares,
  renderShareShellHtml,
} from '../dist/sessionShares.js';

function withTempSharesDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-shares-test-'));
  const prev = process.env.AGY_WEB_SHARES_DIR;
  process.env.AGY_WEB_SHARES_DIR = dir;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.AGY_WEB_SHARES_DIR;
      else process.env.AGY_WEB_SHARES_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    });
}

test('sessionShares supports 1-to-many snapshots, strips sessionId from public read, and revokes cleanly', async () => {
  await withTempSharesDir(async () => {
    const s1 = await createSessionShare({
      sessionId: 'sess-alpha',
      title: 'First snapshot',
      messages: [
        { id: 'r0-u', role: 'user', text: 'Hello' },
        { id: 'r0-a', role: 'assistant', text: 'World' },
      ],
    });
    const s2 = await createSessionShare({
      sessionId: 'sess-alpha',
      title: 'Second snapshot',
      messages: [{ id: 'r1-a', role: 'assistant', text: 'Only output' }],
    });
    await createSessionShare({
      sessionId: 'sess-beta',
      title: 'Other session',
      messages: [{ id: 'r0-u', role: 'user', text: 'Beta' }],
    });

    assert.notEqual(s1.shareId, s2.shareId);
    assert.equal(hasSessionShare(s1.shareId), true);
    assert.equal(hasSessionShare('../etc/passwd'), false);

    const alphaShares = await listSessionShares('sess-alpha');
    assert.equal(alphaShares.length, 2);
    assert.equal(alphaShares[0].shareId, s2.shareId);
    assert.equal(alphaShares[1].shareId, s1.shareId);

    const pub = await getPublicSessionShare(s1.shareId);
    assert.ok(pub);
    assert.equal(pub.title, 'First snapshot');
    assert.equal(pub.messages.length, 2);
    assert.equal('sessionId' in pub, false);

    const deleted = await deleteSessionShare(s1.shareId);
    assert.equal(deleted, true);
    assert.equal(hasSessionShare(s1.shareId), false);
    assert.equal(await getPublicSessionShare(s1.shareId), null);
    assert.equal((await listSessionShares('sess-alpha')).length, 1);

    const rewritten = renderShareShellHtml(
      '<html><head><meta name="description" content="AGY Web" /><title>AGY Web</title></head></html>',
      'Q&A <Report>',
    );
    assert.equal(rewritten.includes('<title>Q&amp;A &lt;Report&gt;</title>'), true);
    assert.equal(rewritten.includes('AGY Web'), false);
  });
});

test('shares HTTP routes serve CRUD under /api/shares and public snapshot under /share/<id>/snapshot.json', async () => {
  await withTempSharesDir(async () => {
    const browserBridge = new BrowserBridge();
    const watchPool = createWorkspaceWatchPool();
    const handler = createApiHandler({
      serviceName: 'agy-web',
      mode: 'embedded',
      buildInfo: {
        version: '0.1.0',
        commit: 'test',
        buildDate: '',
        compiled: false,
        runtime: 'node',
        platform: 'linux/x64',
      },
      defaultCwd: tmpdir(),
      getAgyBin: () => 'agy',
      setAgyBin: () => {},
      daemon: {
        async queryHealth() {
          return { reachable: true, agentPid: null };
        },
        async queryActiveSessionState() {
          return {
            agentPid: null,
            agentStartedAtMs: null,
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
        async reloadAgent() {},
      },
      browserBridge,
      watchPool,
      extensionZipPath: null,
      serveFile: serveNodeDiskFile,
    });

    try {
      const createUrl = new URL('http://127.0.0.1:31004/api/shares');
      const createRes = await handler(
        new Request(createUrl, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:31004',
            origin: 'http://127.0.0.1:31004',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId: 'sess-http',
            title: 'HTTP Snapshot',
            messages: [{ id: 'm1', role: 'assistant', text: 'Locked answer' }],
          }),
        }),
        createUrl,
        '127.0.0.1',
      );
      assert.equal(createRes?.status, 201);
      const { share } = await createRes.json();
      assert.ok(share.shareId);

      // List shares for session
      const listUrl = new URL('http://127.0.0.1:31004/api/shares?sessionId=sess-http');
      const listRes = await handler(new Request(listUrl), listUrl, '127.0.0.1');
      assert.equal(listRes?.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.shares.length, 1);

      // Public snapshot read
      const snapUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}/snapshot.json`);
      const snapRes = await handler(new Request(snapUrl), snapUrl, '127.0.0.1');
      assert.equal(snapRes?.status, 200);
      const snap = await snapRes.json();
      assert.equal(snap.title, 'HTTP Snapshot');
      assert.equal(snap.messages[0].text, 'Locked answer');
      assert.equal('sessionId' in snap, false);

      // Delete share -> public snapshot immediately 404s
      const delUrl = new URL(`http://127.0.0.1:31004/api/shares/${share.shareId}`);
      const delRes = await handler(
        new Request(delUrl, {
          method: 'DELETE',
          headers: {
            host: '127.0.0.1:31004',
            origin: 'http://127.0.0.1:31004',
            'content-type': 'application/json',
          },
        }),
        delUrl,
        '127.0.0.1',
      );
      assert.equal(delRes?.status, 200);
      const afterDel = await handler(new Request(snapUrl), snapUrl, '127.0.0.1');
      assert.equal(afterDel?.status, 404);
    } finally {
      watchPool.shutdown();
      browserBridge.shutdown();
    }
  });
});
