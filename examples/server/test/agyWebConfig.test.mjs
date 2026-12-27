import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildAgySubprocessEnv,
  getEffectiveProxySummary,
  loadAgyWebConfig,
  mergeNoProxyList,
  resolveDataFilePath,
  updateAgyWebConfig,
  validateProxyUrl,
} from '../dist/agyWebConfig.js';

test('validateProxyUrl accepts http, https, and socks5 proxy URLs and rejects invalid ones', () => {
  assert.equal(validateProxyUrl(''), '');
  assert.equal(validateProxyUrl('  http://127.0.0.1:7890  '), 'http://127.0.0.1:7890');
  assert.equal(validateProxyUrl('https://proxy.example.com:8443'), 'https://proxy.example.com:8443');
  assert.equal(validateProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(validateProxyUrl('socks5h://user:pass@127.0.0.1:1080'), 'socks5h://user:pass@127.0.0.1:1080');

  assert.throws(() => validateProxyUrl('not-a-url'), /Invalid proxy URL/);
  assert.throws(() => validateProxyUrl('ftp://127.0.0.1:21'), /Unsupported proxy scheme/);
});

test('mergeNoProxyList deduplicates entries and always preserves loopback hosts', () => {
  const merged = mergeNoProxyList('.corp.local, localhost, 10.0.0.0/8', '.CORP.LOCAL,127.0.0.1');
  const parts = merged.split(',');
  assert.deepEqual(parts, ['.corp.local', 'localhost', '10.0.0.0/8', '127.0.0.1', '::1']);
});

test('buildAgySubprocessEnv sets upper/lower proxy vars and loopback NO_PROXY', () => {
  const env = buildAgySubprocessEnv({
    proxy: 'http://127.0.0.1:7890',
    noProxy: '.internal',
    baseEnv: { PATH: '/usr/bin', NO_PROXY: '10.0.0.0/8' },
  });
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(env.all_proxy, 'http://127.0.0.1:7890');
  assert.ok(env.NO_PROXY.includes('127.0.0.1'));
  assert.ok(env.NO_PROXY.includes('localhost'));
  assert.ok(env.NO_PROXY.includes('::1'));
  assert.ok(env.NO_PROXY.includes('.internal'));
  assert.ok(env.NO_PROXY.includes('10.0.0.0/8'));
  assert.equal(env.no_proxy, env.NO_PROXY);
});

test('getEffectiveProxySummary applies precedence: cli > AGY_WEB_PROXY > config > standard env', () => {
  const prevAgy = process.env.AGY_WEB_PROXY;
  const prevHttps = process.env.HTTPS_PROXY;
  try {
    delete process.env.AGY_WEB_PROXY;
    process.env.HTTPS_PROXY = 'http://env-proxy:8080';

    const fromConfig = getEffectiveProxySummary({ proxy: 'http://cfg-proxy:7890' });
    assert.equal(fromConfig.effectiveProxy, 'http://cfg-proxy:7890');
    assert.equal(fromConfig.source, 'config');

    const fromCli = getEffectiveProxySummary(
      { proxy: 'http://cfg-proxy:7890' },
      'socks5://127.0.0.1:1080',
    );
    assert.equal(fromCli.effectiveProxy, 'socks5://127.0.0.1:1080');
    assert.equal(fromCli.source, 'cli');

    process.env.AGY_WEB_PROXY = 'http://agy-env:9000';
    const fromAgyEnv = getEffectiveProxySummary({ proxy: 'http://cfg-proxy:7890' });
    assert.equal(fromAgyEnv.effectiveProxy, 'http://agy-env:9000');
    assert.equal(fromAgyEnv.source, 'env');

    delete process.env.AGY_WEB_PROXY;
    const fromFallbackEnv = getEffectiveProxySummary({});
    assert.equal(fromFallbackEnv.effectiveProxy, 'http://env-proxy:8080');
    assert.equal(fromFallbackEnv.source, 'env');
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_WEB_PROXY;
    else process.env.AGY_WEB_PROXY = prevAgy;
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
  }
});

test('loadAgyWebConfig and updateAgyWebConfig persist and unset keys atomically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-web-cfg-test-'));
  const prevDir = process.env.AGY_WEB_CONFIG_DIR;
  const prevFile = process.env.AGY_WEB_CONFIG_FILE;
  try {
    process.env.AGY_WEB_CONFIG_DIR = dir;
    delete process.env.AGY_WEB_CONFIG_FILE;

    assert.deepEqual(await loadAgyWebConfig(), {});

    const saved = await updateAgyWebConfig({
      proxy: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      port: 31014,
    });
    assert.equal(saved.proxy, 'http://127.0.0.1:7890');
    assert.equal(saved.noProxy, '.internal');
    assert.equal(saved.port, 31014);

    const reloaded = await loadAgyWebConfig();
    assert.deepEqual(reloaded, saved);

    const cleared = await updateAgyWebConfig({ proxy: null });
    assert.equal(cleared.proxy, undefined);
    assert.equal(cleared.noProxy, '.internal');
    assert.equal(cleared.port, 31014);

    await assert.rejects(
      () => updateAgyWebConfig({ proxy: 'ftp://invalid:21' }),
      /Unsupported proxy scheme/,
    );
  } finally {
    if (prevDir === undefined) delete process.env.AGY_WEB_CONFIG_DIR;
    else process.env.AGY_WEB_CONFIG_DIR = prevDir;
    if (prevFile === undefined) delete process.env.AGY_WEB_CONFIG_FILE;
    else process.env.AGY_WEB_CONFIG_FILE = prevFile;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDataFilePath honors env overrides and primary AGY_WEB_CONFIG_DIR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-web-data-test-'));
  const prevDir = process.env.AGY_WEB_CONFIG_DIR;
  const prevCustom = process.env.TEST_CUSTOM_DATA_FILE;
  try {
    process.env.AGY_WEB_CONFIG_DIR = dir;
    const primary = join(dir, 'sample.json');
    writeFileSync(primary, '{}', 'utf-8');

    const resPrimary = resolveDataFilePath('sample.json', ['TEST_CUSTOM_DATA_FILE']);
    assert.equal(resPrimary.readPath, primary);
    assert.equal(resPrimary.writePath, primary);

    process.env.TEST_CUSTOM_DATA_FILE = '/tmp/override-sample.json';
    const resOverride = resolveDataFilePath('sample.json', ['TEST_CUSTOM_DATA_FILE']);
    assert.equal(resOverride.readPath, '/tmp/override-sample.json');
    assert.equal(resOverride.writePath, '/tmp/override-sample.json');
  } finally {
    if (prevDir === undefined) delete process.env.AGY_WEB_CONFIG_DIR;
    else process.env.AGY_WEB_CONFIG_DIR = prevDir;
    if (prevCustom === undefined) delete process.env.TEST_CUSTOM_DATA_FILE;
    else process.env.TEST_CUSTOM_DATA_FILE = prevCustom;
    rmSync(dir, { recursive: true, force: true });
  }
});
