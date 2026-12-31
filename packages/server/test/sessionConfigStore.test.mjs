import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  collectOptionSpec,
  deleteSavedSessionConfig,
  extractPersistedConfigFromOptions,
  getSavedSessionConfig,
  inferSessionConfigFromTranscriptTail,
  parseTranscriptModelIntoConfig,
  resetSessionConfigStoreCacheForTests,
  saveSessionConfig,
} from '../dist/sessionConfigStore.js';

const SAMPLE_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Neon' },
      { value: 'gemini-4-carbon', name: 'Carbon' },
      { value: 'gemini-4-hydrogen', name: 'Hydrogen' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'mode',
    name: 'Mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  },
  {
    id: 'sandbox_network',
    name: 'Allow Network',
    type: 'boolean',
    currentValue: true,
  },
];

test('persists and isolates all session config options (select and boolean) across reloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-session-cfg-'));
  const prevEnv = process.env.ACP_SESSION_CONFIG_FILE;
  process.env.ACP_SESSION_CONFIG_FILE = join(dir, 'session-config.json');
  resetSessionConfigStoreCacheForTests();

  try {
    await saveSessionConfig('sess-a', {
      model: 'gemini-4-carbon',
      thought_level: 'medium',
      mode: 'auto',
      sandbox_network: false,
    });
    await saveSessionConfig('sess-b', {
      model: 'gemini-4-neon',
      thought_level: 'high',
      mode: 'default',
    });

    // Force disk reload to verify atomic persistence
    resetSessionConfigStoreCacheForTests();

    const a = await getSavedSessionConfig('sess-a');
    const b = await getSavedSessionConfig('sess-b');
    assert.deepEqual(a?.options, {
      model: 'gemini-4-carbon',
      thought_level: 'medium',
      mode: 'auto',
      sandbox_network: false,
    });
    assert.deepEqual(b?.options, {
      model: 'gemini-4-neon',
      thought_level: 'high',
      mode: 'default',
    });

    // Deleting sess-a leaves sess-b intact
    await deleteSavedSessionConfig('sess-a');
    resetSessionConfigStoreCacheForTests();
    assert.equal(await getSavedSessionConfig('sess-a'), undefined);
    assert.equal((await getSavedSessionConfig('sess-b'))?.options.model, 'gemini-4-neon');
  } finally {
    if (prevEnv === undefined) delete process.env.ACP_SESSION_CONFIG_FILE;
    else process.env.ACP_SESSION_CONFIG_FILE = prevEnv;
    resetSessionConfigStoreCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test('extracts all config options, validates select/boolean specs, and infers from transcript tail', async () => {
  assert.deepEqual(extractPersistedConfigFromOptions(SAMPLE_OPTIONS), {
    model: 'gemini-4-neon',
    thought_level: 'high',
    mode: 'default',
    sandbox_network: true,
  });

  const modeSpec = collectOptionSpec(SAMPLE_OPTIONS, 'mode');
  assert.equal(modeSpec?.type, 'select');
  assert.equal(modeSpec?.currentValue, 'default');
  assert.ok(modeSpec?.values?.has('auto'));

  const boolSpec = collectOptionSpec(SAMPLE_OPTIONS, 'sandbox_network');
  assert.equal(boolSpec?.type, 'boolean');
  assert.equal(boolSpec?.currentValue, true);

  assert.deepEqual(parseTranscriptModelIntoConfig('gemini-4-carbon-medium', SAMPLE_OPTIONS), {
    model: 'gemini-4-carbon',
    thought_level: 'medium',
  });
  assert.equal(parseTranscriptModelIntoConfig('unknown-model-high', SAMPLE_OPTIONS), null);

  const brainDir = await mkdtemp(join(tmpdir(), 'acp-brain-'));
  try {
    const sid = 'sess-legacy-1';
    const logsDir = join(brainDir, sid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high' }),
        JSON.stringify({ type: 'USER_INPUT', text: 'switch to carbon' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low' }),
        JSON.stringify({ type: 'GENERIC' }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const inferred = await inferSessionConfigFromTranscriptTail(sid, SAMPLE_OPTIONS, brainDir);
    assert.deepEqual(inferred, {
      model: 'gemini-4-carbon',
      thought_level: 'low',
    });
  } finally {
    await rm(brainDir, { recursive: true, force: true });
  }
});

test('refuses to overwrite existing session-config.json on non-ENOENT read/parse failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-session-cfg-corrupt-'));
  const filePath = join(dir, 'session-config.json');
  const prevEnv = process.env.ACP_SESSION_CONFIG_FILE;
  process.env.ACP_SESSION_CONFIG_FILE = filePath;
  resetSessionConfigStoreCacheForTests();

  try {
    const corruptPayload = '{not valid json';
    await writeFile(filePath, corruptPayload, 'utf-8');

    await assert.rejects(() => saveSessionConfig('sess-new', { model: 'gemini-4-carbon' }));
    // Corrupt file must NOT have been wiped/overwritten with a single-session store
    const { readFile } = await import('node:fs/promises');
    assert.equal(await readFile(filePath, 'utf-8'), corruptPayload);
  } finally {
    if (prevEnv === undefined) delete process.env.ACP_SESSION_CONFIG_FILE;
    else process.env.ACP_SESSION_CONFIG_FILE = prevEnv;
    resetSessionConfigStoreCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});
