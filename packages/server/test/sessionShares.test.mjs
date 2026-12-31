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
  getSessionShareDetail,
  listSessionShares,
  prefersShareMarkdown,
  renderShareMarkdown,
  renderShareShellHtml,
  updateSessionShare,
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
        { id: 'user:u1', role: 'user', text: 'Hello' },
        { id: 'part:a1-0', role: 'assistant', text: 'World' },
      ],
      selectedBlockIds: ['user:u1', 'part:a1-0'],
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
    assert.equal(await getPublicSessionShare('../etc/passwd'), null);

    const alphaShares = await listSessionShares('sess-alpha');
    assert.equal(alphaShares.length, 2);
    assert.equal(alphaShares[0].shareId, s2.shareId);
    assert.equal(alphaShares[1].shareId, s1.shareId);

    const pub = await getPublicSessionShare(s1.shareId);
    assert.ok(pub);
    assert.equal(pub.title, 'First snapshot');
    assert.equal(pub.messages.length, 2);
    assert.equal('sessionId' in pub, false);
    assert.equal('selectedBlockIds' in pub, false);

    const detail = await getSessionShareDetail(s1.shareId);
    assert.ok(detail);
    assert.deepEqual(detail.selectedBlockIds, ['user:u1', 'part:a1-0']);

    const updated = await updateSessionShare(s1.shareId, {
      title: 'First snapshot (clarified)',
      messages: [
        { id: 'user:u1', role: 'user', text: 'Hello' },
        { id: 'part:a1-0', role: 'assistant', text: 'World' },
        { id: 'part:a2-0', role: 'assistant', text: 'Extra clarification' },
      ],
      selectedBlockIds: ['user:u1', 'part:a1-0', 'part:a2-0'],
    });
    assert.ok(updated);
    assert.equal(updated.shareId, s1.shareId);
    assert.equal(updated.title, 'First snapshot (clarified)');
    assert.equal(updated.messageCount, 3);
    assert.ok(updated.updatedAt);

    const pubAfterUpdate = await getPublicSessionShare(s1.shareId);
    assert.equal(pubAfterUpdate?.messages.length, 3);
    assert.equal(pubAfterUpdate?.title, 'First snapshot (clarified)');

    const deleted = await deleteSessionShare(s1.shareId);
    assert.equal(deleted, true);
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

      // Authenticated detail read + in-place PUT update keeps same shareId and updates public snapshot
      const itemUrl = new URL(`http://127.0.0.1:31004/api/shares/${share.shareId}`);
      const detailRes = await handler(new Request(itemUrl), itemUrl, '127.0.0.1');
      assert.equal(detailRes?.status, 200);
      const detailBody = await detailRes.json();
      assert.equal(detailBody.share.shareId, share.shareId);

      const updateRes = await handler(
        new Request(itemUrl, {
          method: 'PUT',
          headers: {
            host: '127.0.0.1:31004',
            origin: 'http://127.0.0.1:31004',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            title: 'HTTP Snapshot v2',
            messages: [
              { id: 'm1', role: 'assistant', text: 'Locked answer' },
              { id: 'm2', role: 'assistant', text: 'Clarification' },
            ],
            selectedBlockIds: ['m1', 'm2'],
          }),
        }),
        itemUrl,
        '127.0.0.1',
      );
      assert.equal(updateRes?.status, 200);
      const updateBody = await updateRes.json();
      assert.equal(updateBody.share.shareId, share.shareId);
      assert.equal(updateBody.share.title, 'HTTP Snapshot v2');
      assert.equal(updateBody.share.messageCount, 2);

      const snapAfterUpdate = await (await handler(new Request(snapUrl), snapUrl, '127.0.0.1')).json();
      assert.equal(snapAfterUpdate.title, 'HTTP Snapshot v2');
      assert.equal(snapAfterUpdate.messages.length, 2);
      assert.equal('selectedBlockIds' in snapAfterUpdate, false);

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

test('renderShareShellHtml escapes $ replacement sequences and serializes concurrent update/delete', async () => {
  await withTempSharesDir(async () => {
    const rawHtml =
      '<!doctype html><html><head><title>AGY Web</title><meta name="description" content="desc"></head><body></body></html>';
    const rendered = renderShareShellHtml(rawHtml, 'Cost $& $` $\' <script>');
    assert.equal(
      rendered.includes('<title>Cost $&amp; $` $\' &lt;script&gt;</title>'),
      true,
    );
    assert.equal(rendered.includes('<meta name="description"'), false);

    // Concurrent update + delete must leave index and snapshot consistent (never resurrect deleted share)
    const created = await createSessionShare({
      sessionId: 'sess-race',
      title: 'Initial',
      messages: [{ id: 'm1', role: 'assistant', text: 'v1' }],
    });
    const [delOk, updated] = await Promise.all([
      deleteSessionShare(created.shareId),
      updateSessionShare(created.shareId, {
        title: 'After Delete',
        messages: [{ id: 'm1', role: 'assistant', text: 'v2' }],
      }),
    ]);
    assert.equal(delOk, true);
    assert.equal(updated, null);
    assert.equal(await getPublicSessionShare(created.shareId), null);
  });
});

test('sessionShares rejects SVG images, refuses to wipe corrupt index.json, and returns 400 on malformed URI params', async () => {
  await withTempSharesDir(async (dir) => {
    // 1. SVG data URLs are stripped while raster PNG images are preserved
    const share = await createSessionShare({
      sessionId: 'sess-img',
      title: 'Images',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          text: 'Check image',
          images: [
            { mimeType: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
            { mimeType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          ],
        },
      ],
    });
    const pub = await getPublicSessionShare(share.shareId);
    assert.equal(pub?.messages[0].images?.length, 1);
    assert.equal(pub?.messages[0].images?.[0].mimeType, 'image/png');

    // 2. Corrupt index.json must NOT be silently overwritten on next create
    const { writeFileSync, readFileSync } = await import('node:fs');
    const indexPath = join(dir, 'index.json');
    writeFileSync(indexPath, '{corrupt', 'utf-8');
    await assert.rejects(() =>
      createSessionShare({
        sessionId: 'sess-img2',
        title: 'Should fail',
        messages: [{ id: 'm2', role: 'user', text: 'Hi' }],
      }),
    );
    assert.equal(readFileSync(indexPath, 'utf-8'), '{corrupt');

    // 3. Malformed %ZZ route param yields HTTP 400 (not 500)
    const browserBridge = new BrowserBridge();
    const watchPool = createWorkspaceWatchPool();
    try {
      const handler = createApiHandler({
        serviceName: 'agy-web',
        mode: 'embedded',
        buildInfo: { version: '0.1.0', commit: 'test', buildDate: '', compiled: false, runtime: 'node', platform: 'linux-x64' },
        defaultCwd: dir,
        getAgyBin: () => 'agy',
        setAgyBin: () => {},
        daemon: {
          queryHealth: async () => ({ reachable: true, agentPid: null }),
          queryActiveSessionState: async () => ({
            agentPid: null,
            agentStartedAtMs: null,
            activePromptIds: [],
            pendingPermissionIds: [],
          }),
          discoverSessionCwds: async () => [],
          triggerBackgroundCwdsRefresh: () => {},
          notifyActivityRefresh: () => {},
          notifyDismissSubagent: async () => {},
          notifyDismissSchedule: async () => {},
          reloadAgent: async () => true,
        },
        browserBridge,
        watchPool,
        extensionZipPath: join(dir, 'none.zip'),
        serveFile: serveNodeDiskFile,
      });
      const badUrl = new URL('http://127.0.0.1:31004/api/shares/%ZZ');
      const res = await handler(new Request(badUrl), badUrl, '127.0.0.1');
      assert.equal(res?.status, 400);
    } finally {
      watchPool.shutdown();
      browserBridge.shutdown();
    }
  });
});

test('share Markdown export, image endpoints, hidden shell hint, and Accept negotiation work end-to-end', async () => {
  await withTempSharesDir(async (dir) => {
    const rawHtml =
      '<!doctype html><html><head><meta name="description" content="AGY Web" /><title>AGY Web</title></head><body><div id="root"></div><script type="module" src="./assets/index.js"></script></body></html>';
    const sampleId = 'AbCdEfGh1234567890';
    const shell = renderShareShellHtml(rawHtml, '调度器性能分析', sampleId);

    // Shell hides the agent hint via <head> CSS so slow browsers never flash it,
    // while keeping standard <link rel="alternate"> and plain <main> text for non-JS fetchers.
    assert.equal(shell.includes('<title>调度器性能分析</title>'), true);
    assert.equal(shell.includes('AGY Web'), false);
    assert.equal(
      shell.includes(`<link rel="alternate" type="text/markdown" href="./${sampleId}.md" />`),
      true,
    );
    assert.equal(shell.includes('<style>.share-md-hint{display:none}</style>'), true);
    assert.equal(shell.includes('<main class="share-md-hint">'), true);
    assert.equal(shell.includes(`<a href="./${sampleId}.md">./${sampleId}.md</a>`), true);
    assert.equal(shell.includes('style="display:none"'), false);

    // Explicit Accept negotiation only triggers when text/markdown is requested without text/html
    assert.equal(prefersShareMarkdown(null), false);
    assert.equal(prefersShareMarkdown('*/*'), false);
    assert.equal(prefersShareMarkdown('text/html,application/xhtml+xml,*/*;q=0.8'), false);
    assert.equal(prefersShareMarkdown('text/html, text/markdown'), false);
    assert.equal(prefersShareMarkdown('text/markdown'), true);
    assert.equal(prefersShareMarkdown('text/markdown, text/plain;q=0.8'), true);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

    const share = await createSessionShare({
      sessionId: 'sess-md',
      title: '调度器/性能报告',
      messages: [
        {
          id: 'user:u1',
          role: 'user',
          text: '对比两个版本的延迟',
          images: [{ name: 'chart.png', mimeType: 'image/png', dataUrl: pngDataUrl }],
          attachments: ['bench.log'],
        },
        {
          id: 'part:a1-0',
          role: 'assistant',
          thought: 'Check benchmark output',
          toolSummaries: [{ title: 'Run pytest', status: 'completed' }],
          text: '结论：延迟下降 18%。',
        },
      ],
    });

    // Single-role share omits redundant ## Assistant heading
    const singleRoleShare = await createSessionShare({
      sessionId: 'sess-md-single',
      title: 'Summary Only',
      messages: [{ id: 'part:s1', role: 'assistant', text: 'Standalone summary text.' }],
    });
    const singleRolePub = await getPublicSessionShare(singleRoleShare.shareId);
    assert.ok(singleRolePub);
    const singleRoleMd = renderShareMarkdown(singleRolePub);
    assert.equal(singleRoleMd.includes('# Summary Only'), true);
    assert.equal(singleRoleMd.includes('## Assistant'), false);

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
      defaultCwd: dir,
      getAgyBin: () => 'agy',
      setAgyBin: () => {},
      daemon: {
        queryHealth: async () => ({ reachable: true, agentPid: null }),
        queryActiveSessionState: async () => ({
          agentPid: null,
          agentStartedAtMs: null,
          activePromptIds: [],
          pendingPermissionIds: [],
        }),
        discoverSessionCwds: async () => [],
        triggerBackgroundCwdsRefresh: () => {},
        notifyActivityRefresh: () => {},
        notifyDismissSubagent: async () => {},
        notifyDismissSchedule: async () => {},
        reloadAgent: async () => true,
      },
      browserBridge,
      watchPool,
      extensionZipPath: null,
      serveFile: serveNodeDiskFile,
    });

    try {
      // 1. Plain Markdown endpoint uses relative image link and never leaks base64
      const mdUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}.md`);
      const mdRes = await handler(new Request(mdUrl), mdUrl, '127.0.0.1');
      assert.equal(mdRes?.status, 200);
      assert.equal(mdRes?.headers.get('content-type'), 'text/markdown; charset=utf-8');
      assert.equal(mdRes?.headers.get('content-disposition'), null);
      const mdText = await mdRes.text();
      assert.equal(mdText.includes('# 调度器/性能报告'), true);
      assert.equal(mdText.includes('## User'), true);
      assert.equal(mdText.includes('## Assistant'), true);
      assert.equal(mdText.includes(`![chart.png](./${share.shareId}/images/0.png)`), true);
      assert.equal(mdText.includes('data:image/png;base64'), false);
      assert.equal(mdText.includes('Attachment: `bench.log`'), true);
      assert.equal(mdText.includes('<summary>Thinking</summary>'), true);
      assert.equal(mdText.includes('<summary>Tool Calls (1)</summary>'), true);

      // 2. Download mode sets Content-Disposition and resolves verified same-host Referer image URL
      const dlUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}.md?download=1`);
      const dlRes = await handler(
        new Request(dlUrl, {
          headers: {
            host: '127.0.0.1:31004',
            'x-forwarded-host': '172.19.53.12:9527',
            referer: `https://172.19.53.12:9527/agy-web/share/${share.shareId}`,
          },
        }),
        dlUrl,
        '127.0.0.1',
      );
      assert.equal(dlRes?.status, 200);
      const disp = dlRes?.headers.get('content-disposition') ?? '';
      assert.equal(disp.startsWith('attachment; filename="'), true);
      assert.equal(disp.includes("filename*=UTF-8''"), true);
      const dlText = await dlRes.text();
      assert.equal(
        dlText.includes(
          `![chart.png](https://172.19.53.12:9527/agy-web/share/${share.shareId}/images/0.png)`,
        ),
        true,
      );

      // Cross-origin Referer is ignored (falls back to safe relative path)
      const forgedRes = await handler(
        new Request(dlUrl, {
          headers: {
            host: '127.0.0.1:31004',
            referer: `https://evil.example/share/${share.shareId}`,
          },
        }),
        dlUrl,
        '127.0.0.1',
      );
      const forgedText = await forgedRes.text();
      assert.equal(forgedText.includes('evil.example'), false);
      assert.equal(forgedText.includes(`![chart.png](./${share.shareId}/images/0.png)`), true);

      // 3. Public image endpoint serves exact PNG bytes and rejects wrong ext / out-of-range index
      const imgUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}/images/0.png`);
      const imgRes = await handler(new Request(imgUrl), imgUrl, '127.0.0.1');
      assert.equal(imgRes?.status, 200);
      assert.equal(imgRes?.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

      const wrongExtUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}/images/0.jpg`);
      assert.equal((await handler(new Request(wrongExtUrl), wrongExtUrl, '127.0.0.1'))?.status, 404);

      const missingImgUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}/images/1.png`);
      assert.equal((await handler(new Request(missingImgUrl), missingImgUrl, '127.0.0.1'))?.status, 404);

      // 4. HEAD requests succeed with empty body
      const headMd = await handler(new Request(mdUrl, { method: 'HEAD' }), mdUrl, '127.0.0.1');
      assert.equal(headMd?.status, 200);
      assert.equal(await headMd.text(), '');

      // 5. Revoking share immediately 404s both .md and image routes
      await deleteSessionShare(share.shareId);
      assert.equal((await handler(new Request(mdUrl), mdUrl, '127.0.0.1'))?.status, 404);
      assert.equal((await handler(new Request(imgUrl), imgUrl, '127.0.0.1'))?.status, 404);
    } finally {
      watchPool.shutdown();
      browserBridge.shutdown();
    }
  });
});

test('sessionShares showTitle: false omits title from public snapshot, Markdown, download filename, and HTML shell, and toggles cleanly on update', async () => {
  await withTempSharesDir(async (dir) => {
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
      defaultCwd: dir,
      getAgyBin: () => 'agy',
      setAgyBin: () => {},
      daemon: {
        queryHealth: async () => ({ reachable: true, agentPid: null }),
        queryActiveSessionState: async () => ({
          agentPid: null,
          agentStartedAtMs: null,
          activePromptIds: [],
          pendingPermissionIds: [],
        }),
        discoverSessionCwds: async () => [],
        triggerBackgroundCwdsRefresh: () => {},
        notifyActivityRefresh: () => {},
        notifyDismissSubagent: async () => {},
        notifyDismissSchedule: async () => {},
        reloadAgent: async () => true,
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
            sessionId: 'sess-notitle',
            title: 'Unrelated Session Heading',
            showTitle: false,
            messages: [{ id: 'm1', role: 'assistant', text: '## DeepGEMM Notes\n\nStandalone content.' }],
          }),
        }),
        createUrl,
        '127.0.0.1',
      );
      assert.equal(createRes?.status, 201);
      const { share } = await createRes.json();
      assert.equal(share.title, 'Unrelated Session Heading');
      assert.equal(share.showTitle, false);

      // Authenticated list & detail preserve owner title + showTitle: false
      const listUrl = new URL('http://127.0.0.1:31004/api/shares?sessionId=sess-notitle');
      const listBody = await (await handler(new Request(listUrl), listUrl, '127.0.0.1')).json();
      assert.equal(listBody.shares[0].showTitle, false);
      assert.equal(listBody.shares[0].title, 'Unrelated Session Heading');

      const detailUrl = new URL(`http://127.0.0.1:31004/api/shares/${share.shareId}`);
      const detailBody = await (await handler(new Request(detailUrl), detailUrl, '127.0.0.1')).json();
      assert.equal(detailBody.share.showTitle, false);
      assert.equal(detailBody.share.title, 'Unrelated Session Heading');

      // Public snapshot strips the hidden session title
      const snapUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}/snapshot.json`);
      const snap = await (await handler(new Request(snapUrl), snapUrl, '127.0.0.1')).json();
      assert.equal(snap.showTitle, false);
      assert.equal(snap.title, '');

      // Public Markdown starts directly with message content, with no # title heading
      const mdUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}.md`);
      const mdText = await (await handler(new Request(mdUrl), mdUrl, '127.0.0.1')).text();
      assert.equal(mdText.startsWith('## DeepGEMM Notes'), true);
      assert.equal(mdText.includes('Unrelated Session Heading'), false);
      assert.equal(mdText.includes('# Shared Conversation'), false);

      // Download filename falls back to conversation.md instead of leaking hidden title
      const dlUrl = new URL(`http://127.0.0.1:31004/share/${share.shareId}.md?download=1`);
      const dlRes = await handler(new Request(dlUrl), dlUrl, '127.0.0.1');
      assert.equal(
        dlRes?.headers.get('content-disposition'),
        'attachment; filename="conversation.md"; filename*=UTF-8\'\'conversation.md',
      );

      // HTML shell uses neutral <title> and omits <h1> in hidden hint
      const rawHtml =
        '<!doctype html><html><head><title>AGY Web</title></head><body><div id="root"></div></body></html>';
      const shell = renderShareShellHtml(rawHtml, 'Unrelated Session Heading', share.shareId, {
        showTitle: false,
      });
      assert.equal(shell.includes('<title>Shared Conversation</title>'), true);
      assert.equal(shell.includes('<h1>'), false);
      assert.equal(shell.includes('Unrelated Session Heading'), false);

      // Updating without specifying showTitle preserves showTitle: false
      const keepHiddenRes = await handler(
        new Request(detailUrl, {
          method: 'PUT',
          headers: {
            host: '127.0.0.1:31004',
            origin: 'http://127.0.0.1:31004',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            messages: [{ id: 'm1', role: 'assistant', text: 'Updated standalone content.' }],
          }),
        }),
        detailUrl,
        '127.0.0.1',
      );
      assert.equal(keepHiddenRes?.status, 200);
      assert.equal((await keepHiddenRes.json()).share.showTitle, false);

      // Updating with showTitle: true restores title display across snapshot and Markdown
      const restoreTitleRes = await handler(
        new Request(detailUrl, {
          method: 'PUT',
          headers: {
            host: '127.0.0.1:31004',
            origin: 'http://127.0.0.1:31004',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            title: 'DeepGEMM Notes',
            showTitle: true,
            messages: [{ id: 'm1', role: 'assistant', text: 'Updated standalone content.' }],
          }),
        }),
        detailUrl,
        '127.0.0.1',
      );
      assert.equal(restoreTitleRes?.status, 200);
      const restoredShare = (await restoreTitleRes.json()).share;
      assert.equal('showTitle' in restoredShare, false);
      const restoredSnap = await (await handler(new Request(snapUrl), snapUrl, '127.0.0.1')).json();
      assert.equal(restoredSnap.title, 'DeepGEMM Notes');
      assert.equal('showTitle' in restoredSnap, false);
      const restoredMd = await (await handler(new Request(mdUrl), mdUrl, '127.0.0.1')).text();
      assert.equal(restoredMd.startsWith('# DeepGEMM Notes\n\nUpdated standalone content.'), true);
    } finally {
      watchPool.shutdown();
      browserBridge.shutdown();
    }
  });
});
