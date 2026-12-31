import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildServeDaemonArgs,
  buildServeWebArgs,
  ensureLocalBackendRunning,
  findFreeLoopbackPort,
  isOwnedDaemonHealthy,
  isOwnedWebHealthy,
  probeOwnedLocalStatus,
  probeServerHealth,
  readLocalBackendRecord,
  resolveAgyWebLauncher,
  stopLocalBackend,
} from '../dist/localBackend.js';

test('buildServeDaemonArgs and buildServeWebArgs bind strictly to 127.0.0.1 and honor session isolation', () => {
  assert.deepEqual(
    buildServeDaemonArgs(41001, { cwd: '/work', autoStart: true, isolateSessions: true }),
    [
      'serve-daemon',
      '--daemon-host',
      '127.0.0.1',
      '--daemon-port',
      '41001',
      '--app-data-dir',
      'agy-web-desktop',
      '--cwd',
      '/work',
    ],
  );
  assert.deepEqual(
    buildServeWebArgs(41002, 41001, { cwd: '/work', autoStart: true, isolateSessions: false }),
    [
      'serve-web',
      '--host',
      '127.0.0.1',
      '--port',
      '41002',
      '--daemon-url',
      'http://127.0.0.1:41001',
      '--cwd',
      '/work',
    ],
  );
});

test('findFreeLoopbackPort allocates distinct free ephemeral ports', async () => {
  const p1 = await findFreeLoopbackPort();
  const p2 = await findFreeLoopbackPort(new Set([p1]));
  assert.ok(p1 > 0 && p1 <= 65535);
  assert.ok(p2 > 0 && p2 <= 65535);
  assert.notEqual(p1, p2);
});

test('ownership checks strictly reject mismatched instanceId, service, or platform', () => {
  const platform = `${process.platform}/${process.arch}`;
  assert.equal(
    isOwnedDaemonHealthy(
      { reachable: true, authRequired: false, service: 'agy-web-daemon', instanceId: 'id-1', platform },
      'id-1',
    ),
    true,
  );
  assert.equal(
    isOwnedDaemonHealthy(
      { reachable: true, authRequired: false, service: 'agy-web-daemon', instanceId: 'id-2', platform },
      'id-1',
    ),
    false,
  );
  assert.equal(
    isOwnedDaemonHealthy(
      { reachable: true, authRequired: false, service: 'agy-web-daemon', platform },
      'id-1',
    ),
    false,
  );
  assert.equal(
    isOwnedDaemonHealthy(
      { reachable: true, authRequired: false, service: 'agy-web-daemon', instanceId: 'id-1', platform: 'win32/x64' },
      'id-1',
      'linux/x64',
    ),
    false,
  );
  assert.equal(
    isOwnedWebHealthy(
      { reachable: true, authRequired: false, service: 'agy-web', instanceId: 'id-1', platform },
      'id-1',
    ),
    true,
  );
  assert.equal(
    isOwnedWebHealthy(
      { reachable: true, authRequired: false, service: 'agy-web-daemon', instanceId: 'id-1', platform },
      'id-1',
    ),
    false,
  );
});

test('resolveAgyWebLauncher honors explicit path without falling back and prefers bundled binary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-desktop-bin-test-'));
  try {
    const exeName = process.platform === 'win32' ? 'agy-web.exe' : 'agy-web';
    const binDir = join(dir, 'resources', 'bin');
    const distDir = join(dir, 'repo', 'dist');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    const bundled = join(binDir, exeName);
    const repoDist = join(distDir, exeName);
    writeFileSync(bundled, '#!/bin/sh\n', 'utf-8');
    writeFileSync(repoDist, '#!/bin/sh\n', 'utf-8');
    if (process.platform !== 'win32') {
      chmodSync(bundled, 0o755);
      chmodSync(repoDist, 0o755);
    }

    assert.equal(
      resolveAgyWebLauncher({
        explicitBinaryPath: join(dir, 'missing-agy-web'),
        resourcesPath: join(dir, 'resources'),
        repoRoot: join(dir, 'repo'),
      }),
      null,
    );

    const fromBundled = resolveAgyWebLauncher({
      resourcesPath: join(dir, 'resources'),
      repoRoot: join(dir, 'repo'),
    });
    assert.equal(fromBundled?.source, 'bundled');
    assert.equal(fromBundled?.command, bundled);

    const fromRepo = resolveAgyWebLauncher({
      repoRoot: join(dir, 'repo'),
    });
    assert.equal(fromRepo?.source, 'repo-dist');
    assert.equal(fromRepo?.command, repoDist);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probeServerHealth distinguishes healthy, authRequired, and unreachable endpoints', async () => {
  let mode = 'ok';
  const server = createServer((req, res) => {
    if (mode === 'auth' && req.headers.authorization !== 'Bearer good-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'auth required' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'agy-web', version: '0.1.0', commit: 'abc1234' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const okRes = await probeServerHealth(baseUrl);
    assert.equal(okRes.reachable, true);
    assert.equal(okRes.authRequired, false);
    assert.equal(okRes.version, '0.1.0');

    mode = 'auth';
    const authRes = await probeServerHealth(baseUrl);
    assert.equal(authRes.reachable, true);
    assert.equal(authRes.authRequired, true);

    const authedRes = await probeServerHealth(baseUrl, { authToken: 'good-token' });
    assert.equal(authedRes.reachable, true);
    assert.equal(authedRes.authRequired, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const downRes = await probeServerHealth(baseUrl, { timeoutMs: 500 });
  assert.equal(downRes.reachable, false);
  assert.equal(downRes.authRequired, false);
});

test('ensureLocalBackendRunning owns private processes, reuses only matching instanceId, and stops cleanly', async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'agy-desktop-own-test-'));
  const fakeBin = join(dir, 'fake-agy-web.mjs');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import { createServer } from 'node:http';
const args = process.argv.slice(2);
const mode = args[0];
const portFlag = mode === 'serve-daemon' ? '--daemon-port' : '--port';
const port = Number(args[args.indexOf(portFlag) + 1]);
const instanceId = process.env.AGY_WEB_INSTANCE_ID || '';
const platform = process.platform + '/' + process.arch;
const srv = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/internal/shutdown') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => { srv.close(); process.exit(0); }, 20);
    return;
  }
  const body = mode === 'serve-daemon'
    ? { ok: true, service: 'agy-web-daemon', platform, instanceId }
    : { ok: true, service: 'agy-web', platform, instanceId };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
});
srv.listen(port, '127.0.0.1');
`,
    'utf-8',
  );
  chmodSync(fakeBin, 0o755);

  const configDir = join(dir, 'cfg');
  try {
    const first = await ensureLocalBackendRunning(
      { binaryPath: fakeBin, autoStart: true, isolateSessions: true },
      configDir,
    );
    assert.equal(first.ok, true, first.error);
    assert.equal(first.reusedDaemon, false);
    assert.equal(first.reusedWeb, false);
    assert.ok(first.record);
    assert.equal(first.record.appDataDir, 'agy-web-desktop');
    assert.notEqual(first.record.daemonPort, first.record.webPort);

    const status = await probeOwnedLocalStatus(configDir);
    assert.equal(status.reachable, true);
    assert.equal(status.instanceId, first.record.instanceId);

    const second = await ensureLocalBackendRunning(
      { binaryPath: fakeBin, autoStart: true, isolateSessions: true },
      configDir,
    );
    assert.equal(second.ok, true);
    assert.equal(second.reusedDaemon, true);
    assert.equal(second.reusedWeb, true);
    assert.equal(second.record.instanceId, first.record.instanceId);

    const switched = await ensureLocalBackendRunning(
      { binaryPath: fakeBin, autoStart: true, isolateSessions: false },
      configDir,
    );
    assert.equal(switched.ok, true);
    assert.equal(switched.reusedDaemon, false);
    assert.equal(switched.record.appDataDir, '');
    assert.notEqual(switched.record.instanceId, first.record.instanceId);

    await stopLocalBackend(configDir, true);
    assert.equal(await readLocalBackendRecord(configDir), null);
  } finally {
    await stopLocalBackend(configDir, true).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
