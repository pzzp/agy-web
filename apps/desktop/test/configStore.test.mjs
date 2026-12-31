import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createDefaultLocalServiceConfig,
  createEmptyConfig,
  loadDesktopConfig,
  normalizeServerUrl,
  sanitizeDesktopConfig,
  updateDesktopConfig,
} from '../dist/configStore.js';

test('normalizeServerUrl normalizes http/https URLs and rejects invalid schemes', () => {
  assert.equal(normalizeServerUrl('http://127.0.0.1:9527/'), 'http://127.0.0.1:9527');
  assert.equal(
    normalizeServerUrl('  https://agy.example.com/app/?x=1#top  '),
    'https://agy.example.com/app',
  );
  assert.throws(() => normalizeServerUrl(''), /required/i);
  assert.throws(() => normalizeServerUrl('not-a-url'), /Invalid server URL/);
  assert.throws(() => normalizeServerUrl('ftp://example.com'), /Unsupported URL scheme/);
});

test('sanitizeDesktopConfig strips legacy port/host fields and drops dangling activeTarget', () => {
  const cleaned = sanitizeDesktopConfig({
    activeTarget: { kind: 'remote', profileId: 'missing' },
    localService: {
      host: '0.0.0.0',
      port: 31004,
      daemonHost: '127.0.0.1',
      daemonPort: 31006,
      noAuth: true,
      cwd: ' /work ',
      autoStart: true,
    },
    remoteProfiles: [
      { id: 'r1', name: 'Office', url: 'https://office.example.com/', authToken: ' tok ' },
      { id: 'r1', name: 'Dup', url: 'https://dup.example.com' },
      { id: 'r2', name: 'Bad', url: 'ftp://invalid.example.com' },
    ],
    closeToTray: false,
  });

  assert.equal(cleaned.activeTarget, null);
  assert.equal(cleaned.closeToTray, false);
  assert.deepEqual(cleaned.localService, {
    cwd: '/work',
    autoStart: true,
    isolateSessions: true,
  });
  assert.deepEqual(cleaned.remoteProfiles, [
    { id: 'r1', name: 'Office', url: 'https://office.example.com', authToken: 'tok' },
  ]);

  const localCleaned = sanitizeDesktopConfig({
    activeTarget: { kind: 'local' },
    localService: null,
  });
  assert.equal(localCleaned.activeTarget, null);
});

test('loadDesktopConfig and updateDesktopConfig persist atomically with 0600 permissions and protect corrupt JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-desktop-cfg-test-'));
  const cfgPath = join(dir, 'desktop-config.json');
  try {
    assert.deepEqual(await loadDesktopConfig(cfgPath), createEmptyConfig());

    const saved = await updateDesktopConfig(
      () => ({
        activeTarget: { kind: 'local' },
        localService: createDefaultLocalServiceConfig({ cwd: '/tmp/work' }),
        remoteProfiles: [
          { id: 'srv-1', name: 'Home', url: 'http://192.168.1.20:9527/', authToken: 'secret' },
        ],
        closeToTray: true,
      }),
      cfgPath,
    );

    assert.deepEqual(saved.activeTarget, { kind: 'local' });
    assert.deepEqual(saved.localService, {
      cwd: '/tmp/work',
      autoStart: true,
      isolateSessions: true,
    });
    assert.equal(saved.remoteProfiles[0]?.url, 'http://192.168.1.20:9527');
    if (process.platform !== 'win32') {
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    }

    const reloaded = await loadDesktopConfig(cfgPath);
    assert.deepEqual(reloaded, saved);

    const corrupt = '{ "activeTarget": broken';
    writeFileSync(cfgPath, corrupt, 'utf-8');
    await assert.rejects(() => updateDesktopConfig((cur) => cur, cfgPath));
    assert.equal(readFileSync(cfgPath, 'utf-8'), corrupt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
