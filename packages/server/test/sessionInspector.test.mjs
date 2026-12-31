import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  dismissSessionSubagent,
  extractAcpSystemPromptFromBlob,
  inspectSessionInternalEvents,
  inspectSessionRuntime,
  inspectSessionsActivity,
  isSubagentTranscriptEntryTerminal,
  parseAgyChildEnviron,
  selectWindowsKillTarget,
} from '../dist/sessionInspector.js';
import { PersistentAcpBridge } from '../dist/bridge.js';

function makeBrainFixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-inspector-test-'));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    writeSessionTranscript(sessionId, entries, mtimeMs) {
      const dir = join(root, sessionId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'transcript.jsonl');
      writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8');
      if (mtimeMs !== undefined) {
        const dt = new Date(mtimeMs);
        utimesSync(file, dt, dt);
      }
      return file;
    },
    writeTaskLog(sessionId, taskId, text = 'build running...\n') {
      const dir = join(root, sessionId, '.system_generated', 'tasks');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${taskId}.log`);
      writeFileSync(file, text, 'utf-8');
      return file;
    },
    writeSubagentMeta(parentId, childId, meta, mtimeMs) {
      const dir = join(root, parentId, '.system_generated', 'subagents');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${childId}.json`);
      writeFileSync(file, JSON.stringify({ conversationId: childId, ...meta }), 'utf-8');
      if (mtimeMs !== undefined) {
        const dt = new Date(mtimeMs);
        utimesSync(file, dt, dt);
      }
      return file;
    },
  };
}

test('parseAgyChildEnviron extracts sessionId, stepIndex taskId, toolCallId, commandLine, and background log status', () => {
  const fixture = makeBrainFixture();
  try {
    const sid = 'sess-12345678';
    const rootSid = 'root-87654321';
    const logPath = fixture.writeTaskLog(sid, 'task-5169', 'compiling...\n');

    const meta = JSON.stringify({
      tool: {
        conversationId: sid,
        stepIndex: 5169,
        toolCall: {
          id: 'call_abc123',
          name: 'run_command',
          argumentsJson: JSON.stringify({
            CommandLine: 'bun apps/agy-web/scripts/build-release.ts',
            toolSummary: 'Build standalone agy-web binary',
            IsDaemon: false,
          }),
        },
      },
    });
    const envBuf = Buffer.from(
      [
        'PATH=/usr/bin',
        `ANTIGRAVITY_CONVERSATION_ID=${sid}`,
        `ANTIGRAVITY_ROOT_CONVERSATION_ID=${rootSid}`,
        `ANTIGRAVITY_SOURCE_METADATA=${meta}`,
      ].join('\0'),
      'utf-8',
    );

    const parsed = parseAgyChildEnviron(
      envBuf,
      ['bash', '-c', 'bun apps/agy-web/scripts/build-release.ts'],
      4242,
      4242,
      { startedAtMs: 1700000000000, brainRoot: fixture.root },
    );

    assert.ok(parsed);
    assert.equal(parsed.pid, 4242);
    assert.equal(parsed.pgid, 4242);
    assert.equal(parsed.sessionId, sid);
    assert.equal(parsed.rootSessionId, rootSid);
    assert.equal(parsed.stepIndex, 5169);
    assert.equal(parsed.taskId, 'task-5169');
    assert.equal(parsed.toolCallId, 'call_abc123');
    assert.equal(parsed.summary, 'Build standalone agy-web binary');
    assert.equal(parsed.commandLine, 'bun apps/agy-web/scripts/build-release.ts');
    assert.equal(parsed.logPath, logPath);
    assert.equal(parsed.hasTaskLog, true);
    assert.equal(parsed.isDaemon, false);

    // Foreground command without tasks/task-5200.log has hasTaskLog === false
    const fgEnv = Buffer.from(
      `ANTIGRAVITY_CONVERSATION_ID=${sid}\0ANTIGRAVITY_SOURCE_METADATA=${JSON.stringify({
        tool: { conversationId: sid, stepIndex: 5200, toolCall: { id: 'call_fg', name: 'run_command' } },
      })}`,
    );
    const fg = parseAgyChildEnviron(fgEnv, ['bash', '-c', 'git status'], 4243, 4243, {
      brainRoot: fixture.root,
    });
    assert.ok(fg);
    assert.equal(fg.taskId, 'task-5200');
    assert.equal(fg.hasTaskLog, false);
    assert.equal(fg.commandLine, 'git status');

    // Unrelated child without ANTIGRAVITY_CONVERSATION_ID returns null
    assert.equal(parseAgyChildEnviron(Buffer.from('PATH=/usr/bin\0'), ['sleep', '10'], 99, 99), null);
  } finally {
    fixture.cleanup();
  }
});

test('isSubagentTranscriptEntryTerminal distinguishes settled turns from active execution steps', () => {
  assert.equal(
    isSubagentTranscriptEntryTerminal({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
    true,
  );
  assert.equal(
    isSubagentTranscriptEntryTerminal({ type: 'PLANNER_RESPONSE', status: 'CANCELED' }),
    true,
  );
  assert.equal(
    isSubagentTranscriptEntryTerminal({ type: 'PLANNER_RESPONSE', status: 'FAILED' }),
    true,
  );
  assert.equal(
    isSubagentTranscriptEntryTerminal({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command' }],
    }),
    false,
  );
  assert.equal(
    isSubagentTranscriptEntryTerminal({ type: 'GENERIC', status: 'DONE' }),
    false,
  );
  assert.equal(
    isSubagentTranscriptEntryTerminal({ type: 'USER_INPUT', status: 'DONE' }),
    false,
  );
});

test('inspectSessionRuntime resolves zombie shell tasks via liveTasks and enforces agentStartedAtMs boundary', async () => {
  const fixture = makeBrainFixture();
  const prevBrain = process.env.AGY_BRAIN_DIR;
  try {
    process.env.AGY_BRAIN_DIR = fixture.root;
    const now = Date.now();
    const agentStartedAtMs = now - 60_000;
    const sid = 'sess-runtime01';

    fixture.writeTaskLog(sid, 'task-101', 'stale output\n');
    fixture.writeTaskLog(sid, 'task-202', 'live output\n');

    // Transcript contains:
    // - task-101: started shell command with NO completion message (would be zombie under regex polling)
    // - task-102: old timer from BEFORE agentStartedAtMs (cannot survive restart)
    // - task-103: timer started AFTER agentStartedAtMs (still active)
    fixture.writeSessionTranscript(sid, [
      {
        step_index: 100,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Stale test' } }],
      },
      {
        step_index: 101,
        type: 'GENERIC',
        created_at: new Date(now - 30_000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-101\nTask Description: npm test\n`,
      },
      {
        step_index: 102,
        type: 'GENERIC',
        created_at: new Date(agentStartedAtMs - 120_000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-102\nTask Description: Timer: old reminder\n`,
      },
      {
        step_index: 103,
        type: 'GENERIC',
        created_at: new Date(agentStartedAtMs + 10_000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-103\nTask Description: Timer: active reminder\n`,
      },
    ]);

    // OS /proc authority reports ONLY task-202 alive (not even flushed to transcript yet!),
    // while task-101 is no longer in /proc.
    const liveTask202 = {
      pid: 7777,
      pgid: 7777,
      sessionId: sid,
      stepIndex: 202,
      taskId: 'task-202',
      toolCallId: 'call_202',
      summary: 'Live build',
      commandLine: 'bun build',
      logPath: join(fixture.root, sid, '.system_generated', 'tasks', 'task-202.log'),
      hasTaskLog: true,
      startedAt: new Date(now - 5_000).toISOString(),
    };

    const runtime = await inspectSessionRuntime(sid, false, {
      agentPid: 99999,
      agentStartedAtMs,
      liveTasks: [liveTask202],
    });

    const byId = new Map(runtime.tasks.map((t) => [t.taskId, t]));
    // task-202 is live directly from /proc even before transcript flush
    assert.equal(byId.get('task-202')?.status, 'running');
    assert.equal(byId.get('task-202')?.pid, 7777);
    assert.equal(byId.get('task-202')?.tail, 'live output');
    // task-101 was missing from /proc -> automatically completed (no zombie!)
    assert.equal(byId.get('task-101')?.status, 'completed');
    // task-102 predates agentStartedAtMs -> automatically completed
    assert.equal(byId.get('task-102')?.status, 'completed');
    // task-103 started after agentStartedAtMs -> still running
    assert.equal(byId.get('task-103')?.status, 'running');
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fixture.cleanup();
  }
});

test('subagent liveness uses structured descriptor, child transcript tail, live OS children, and agentStartedAtMs', async () => {
  const fixture = makeBrainFixture();
  const prevBrain = process.env.AGY_BRAIN_DIR;
  try {
    process.env.AGY_BRAIN_DIR = fixture.root;
    const now = Date.now();
    const agentStartedAtMs = now - 60_000;
    const parentId = 'parent-00000001';

    // 1. Killed subagent -> completed
    fixture.writeSubagentMeta(parentId, 'sub-killed-01', {
      subagentDescriptor: { role: 'Killed Worker', typeName: 'self' },
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 1,
    }, now - 5_000);

    // 2. Alive handle, finished cleanly (PLANNER_RESPONSE DONE, no tool_calls) -> completed
    fixture.writeSubagentMeta(parentId, 'sub-idle-0002', {
      subagentDescriptor: { role: 'Idle Worker', typeName: 'self' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 2,
    }, now - 5_000);
    fixture.writeSessionTranscript('sub-idle-0002', [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] },
    ], now - 4_000);

    // 3. Alive handle, interrupted/canceled -> completed
    fixture.writeSubagentMeta(parentId, 'sub-cancel-03', {
      subagentDescriptor: { role: 'Canceled Worker', typeName: 'self' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 3,
    }, now - 5_000);
    fixture.writeSessionTranscript('sub-cancel-03', [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'CANCELED' },
    ], now - 4_000);

    // 4. Alive handle, crashed mid-tool BEFORE agentStartedAtMs -> completed via lifetime boundary
    fixture.writeSubagentMeta(parentId, 'sub-stale-004', {
      subagentDescriptor: { role: 'Stale Crash', typeName: 'self' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 4,
    }, agentStartedAtMs - 120_000);
    fixture.writeSessionTranscript('sub-stale-004', [
      { step_index: 1, type: 'GENERIC', status: 'DONE' },
    ], agentStartedAtMs - 110_000);

    // 5. Alive handle actively mid-turn AFTER agentStartedAtMs -> running
    fixture.writeSubagentMeta(parentId, 'sub-active-05', {
      subagentDescriptor: { role: 'Active Worker', typeName: 'research' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 5,
    }, now - 5_000);
    fixture.writeSessionTranscript('sub-active-05', [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] },
    ], now - 2_000);

    const activity = await inspectSessionsActivity(
      [parentId, 'untouched-99999'],
      new Set(),
      new Set(),
      {
        agentPid: 99999,
        agentStartedAtMs,
        liveTasks: [],
        touchedSessionIds: new Set([parentId]),
      },
    );

    assert.deepEqual(activity[parentId], {
      runningTasks: 0,
      runningSubagents: 1,
      activePrompt: false,
    });
    assert.equal(activity['untouched-99999'], undefined);
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fixture.cleanup();
  }
});

test('bridge tracks ACP background tasks, schedules, and manage_task kills in memory without transcript.jsonl', async () => {
  const fixture = makeBrainFixture();
  const prevBrain = process.env.AGY_BRAIN_DIR;
  try {
    process.env.AGY_BRAIN_DIR = fixture.root;
    const bridge = new PersistentAcpBridge({ command: '/nonexistent-agy', args: ['acp'] });
    const sid = 'sess-memtrack1';
    const now = Date.now();

    // 1. Live ACP run_command tool_call + background task update (no transcript.jsonl on disk!)
    bridge.observeToolCallUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bg_1',
      name: 'run_command',
      rawInput: { CommandLine: 'npm run verify', toolSummary: 'Verify suite' },
    });
    bridge.observeToolCallUpdate(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_bg_1',
      status: 'completed',
      rawOutput: {
        output: `Tool is running as a background task with task id: ${sid}/task-404\nTask logs are available at: file://${fixture.root}/${sid}/.system_generated/tasks/task-404.log`,
      },
    });

    // 2. Live ACP schedule timer tool_call + background task update
    bridge.observeToolCallUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sched_1',
      name: 'schedule',
      rawInput: { DurationSeconds: 60, Prompt: 'Check build status' },
    });
    bridge.observeToolCallUpdate(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_sched_1',
      status: 'completed',
      rawOutput: {
        output: `Tool is running as a background task with task id: ${sid}/task-405\nTask Description: Timer: Check build status`,
      },
    });

    const tracked = bridge.getTrackedTasks();
    if (process.platform === 'win32') {
      assert.equal(tracked.length, 2);
      const bgTask = tracked.find((t) => t.taskId === 'task-404');
      assert.equal(bgTask?.summary, 'Verify suite');
      assert.equal(bgTask?.toolCallId, 'call_bg_1');
    } else {
      // On Linux, `/proc` `liveTasks` is authoritative for shell commands; only
      // in-process schedules are retained in `trackedTasksBySession`.
      assert.equal(tracked.length, 1);
    }
    const schedTask = tracked.find((t) => t.taskId === 'task-405');
    assert.equal(schedTask?.isSchedule, true);
    assert.ok(typeof schedTask?.expiresAtMs === 'number' && schedTask.expiresAtMs > now);

    // inspectSessionsActivity counts the in-memory schedule even with zero transcript.jsonl on disk
    const activity = await inspectSessionsActivity([], new Set(), new Set(), {
      agentPid: 99999,
      agentStartedAtMs: now - 10_000,
      liveTasks: [],
      trackedTasks: tracked,
    });
    assert.deepEqual(activity[sid], {
      runningTasks: 1,
      runningSubagents: 0,
      activePrompt: false,
    });

    // 3. manage_task kill removes the tracked task immediately
    bridge.observeToolCallUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_kill_1',
      name: 'manage_task',
      rawInput: { Action: 'kill', TaskId: `${sid}/task-405` },
    });
    assert.equal(bridge.getTrackedTasks().some((t) => t.taskId === 'task-405'), false);
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fixture.cleanup();
  }
});

test('concurrent transcript tail reads do not duplicate compaction events or double-count turns', async () => {
  const fixture = makeBrainFixture();
  const prevBrain = process.env.AGY_BRAIN_DIR;
  try {
    process.env.AGY_BRAIN_DIR = fixture.root;
    const sid = 'sess-race-0001';
    const transcriptFile = fixture.writeSessionTranscript(sid, [
      { step_index: 1, type: 'USER_INPUT', content: 'Turn 0' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE' },
    ]);

    // Prime incremental transcript cache
    await inspectSessionInternalEvents(sid);

    // Append a new user turn and a compaction checkpoint, then fire concurrent readers
    const appended = [
      { step_index: 10, type: 'USER_INPUT', content: 'Turn 1' },
      {
        step_index: 15,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-27T11:14:51Z',
        input_tokens: 6000,
        output_tokens: 9451,
        content: '# Resuming from a compaction',
      },
    ];
    appendFileSync(
      transcriptFile,
      appended.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8',
    );

    const [evA, evB, _rt] = await Promise.all([
      inspectSessionInternalEvents(sid),
      inspectSessionInternalEvents(sid),
      inspectSessionRuntime(sid, false, { agentPid: 99999, liveTasks: [] }),
    ]);

    assert.equal(evA.events.length, 1);
    assert.equal(evB.events.length, 1);
    assert.equal(evA.events[0].stepIndex, 15);
    assert.equal(evA.events[0].kind, 'compaction');
    assert.equal(evA.events[0].userTurnIndex, 1);
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fixture.cleanup();
  }
});

test('selectWindowsKillTarget allows unique unambiguous command match and refuses conflicts', () => {
  const children = [
    { pid: 101, cmdText: 'powershell.exe -Command "pnpm run dev-server-alpha"', liveTask: null },
    { pid: 102, cmdText: 'powershell.exe -Command "python train_model.py --epochs 50"', liveTask: null },
  ];

  // Unique match with no sibling conflict -> selects exact target
  const hit = selectWindowsKillTarget('sess-a', 'python train_model.py --epochs 50', children, [
    { sessionId: 'sess-b', taskId: 'task-1', summary: 'dev', commandLine: 'pnpm run dev-server-alpha', createdAtMs: Date.now() },
  ]);
  assert.equal(hit.ambiguous, false);
  assert.equal(hit.target?.pid, 102);

  // Zero matches -> already exited (not ambiguous)
  const gone = selectWindowsKillTarget('sess-a', 'cargo test --workspace', children);
  assert.equal(gone.ambiguous, false);
  assert.equal(gone.target, undefined);

  // Sibling session owns matching command -> ambiguous refusal
  const conflict = selectWindowsKillTarget('sess-a', 'python train_model.py --epochs 50', children, [
    { sessionId: 'sess-b', taskId: 'task-2', summary: 'train', commandLine: 'python train_model.py --epochs 50', createdAtMs: Date.now() },
  ]);
  assert.equal(conflict.ambiguous, true);
  assert.equal(conflict.target, undefined);

  // Duplicate child processes matching same command -> ambiguous refusal
  const dup = selectWindowsKillTarget('sess-a', 'python train_model.py --epochs 50', [
    children[1],
    { pid: 103, cmdText: 'powershell.exe -Command "python train_model.py --epochs 50"', liveTask: null },
  ]);
  assert.equal(dup.ambiguous, true);
  assert.equal(dup.target, undefined);
});

test('authority dismissedSchedules/dismissedSubagents and activePromptIds override stale status consistently', async () => {
  const fixture = makeBrainFixture();
  const prevBrain = process.env.AGY_BRAIN_DIR;
  try {
    process.env.AGY_BRAIN_DIR = fixture.root;
    const now = Date.now();
    const agentStartedAtMs = now - 60_000;
    const parentId = 'parent-auth-01';

    // Historical subagent older than agentStartedAtMs, now directly prompted
    fixture.writeSubagentMeta(
      parentId,
      'sub-hist-0001',
      { subagentDescriptor: { role: 'Historical Worker', typeName: 'self' }, state: 'SUBAGENT_STATE_ALIVE', spawnStepIndex: 1 },
      agentStartedAtMs - 120_000,
    );
    fixture.writeSessionTranscript(
      'sub-hist-0001',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }],
      agentStartedAtMs - 110_000,
    );

    // Active subagent dismissed via daemon authority
    fixture.writeSubagentMeta(
      parentId,
      'sub-dism-0002',
      { subagentDescriptor: { role: 'Dismissed Worker', typeName: 'self' }, state: 'SUBAGENT_STATE_ALIVE', spawnStepIndex: 2 },
      now - 5_000,
    );
    fixture.writeSessionTranscript(
      'sub-dism-0002',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] }],
      now - 2_000,
    );

    const rt = await inspectSessionRuntime(parentId, false, {
      agentPid: 99999,
      agentStartedAtMs,
      liveTasks: [],
      activePromptIds: new Set(['sub-hist-0001']),
      dismissedSubagents: new Set([`${parentId}:sub-dism-0002`]),
      dismissedSchedules: new Set([`${parentId}:task-999`]),
      trackedTasks: [
        { sessionId: parentId, taskId: 'task-999', summary: 'Timer: ping', isSchedule: true, createdAtMs: now - 1000 },
      ],
    });

    const subMap = new Map(rt.subagents.map((s) => [s.sessionId, s.status]));
    assert.equal(subMap.get('sub-hist-0001'), 'running');
    assert.equal(subMap.get('sub-dism-0002'), 'completed');
    assert.equal(rt.tasks.some((t) => t.taskId === 'task-999'), false);

    // Populate module-local dismissed state via public API, then verify explicit empty
    // daemon authority (e.g. after agent restart) remains sole source of truth.
    await dismissSessionSubagent(parentId, 'sub-dism-0002', 99999);
    const rtAfterRestart = await inspectSessionRuntime(parentId, false, {
      agentPid: 99999,
      agentStartedAtMs,
      liveTasks: [],
      dismissedSubagents: new Set(),
      dismissedSchedules: new Set(),
      trackedTasks: [
        { sessionId: parentId, taskId: 'task-999', summary: 'Timer: ping', isSchedule: true, createdAtMs: now - 1000 },
      ],
    });
    assert.equal(
      rtAfterRestart.subagents.find((s) => s.sessionId === 'sub-dism-0002')?.status,
      'running',
    );
    assert.equal(rtAfterRestart.tasks.some((t) => t.taskId === 'task-999'), true);
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    fixture.cleanup();
  }
});

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function makeTrajectoryBlobWithPrompt(promptText) {
  const key = Buffer.from('acp_system_prompt', 'utf-8');
  const val = Buffer.from(promptText, 'utf-8');
  const entry = Buffer.concat([
    Buffer.from([0x0a, key.length]),
    key,
    Buffer.from([0x12]),
    encodeVarint(val.length),
    val,
  ]);
  return Buffer.concat([Buffer.from('prefix-header'), entry, Buffer.from('suffix-tail')]);
}

test('extractAcpSystemPromptFromBlob and inspectSessionInternalEvents read persisted web prompts for main and subagent sessions', async () => {
  const longPrompt =
    'You are responding in AGY Web.\n' +
    '支持中文与 LaTeX 公式渲染。'.repeat(10);
  const blob = makeTrajectoryBlobWithPrompt(longPrompt);
  assert.equal(extractAcpSystemPromptFromBlob(blob), longPrompt);
  assert.equal(extractAcpSystemPromptFromBlob(Buffer.from('no-prompt-here')), null);

  const root = mkdtempSync(join(tmpdir(), 'agy-sysprompt-test-'));
  const brainDir = join(root, 'brain');
  const convDir = join(root, 'conversations');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });

  const prevBrain = process.env.AGY_BRAIN_DIR;
  const prevConv = process.env.AGY_CONVERSATIONS_DIR;
  process.env.AGY_BRAIN_DIR = brainDir;
  delete process.env.AGY_CONVERSATIONS_DIR;

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const writeConvDb = (sid, dataBlob) => {
      const db = new DatabaseSync(join(convDir, `${sid}.db`));
      db.exec('CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (1, ?)').run(dataBlob);
      db.close();
    };

    writeConvDb('subagent-with-web-prompt', blob);
    writeConvDb('legacy-cli-session', Buffer.from('no-acp-prompt-metadata'));

    const subRes = await inspectSessionInternalEvents('subagent-with-web-prompt');
    assert.equal(subRes.systemPromptAppend, longPrompt);

    const legacyRes = await inspectSessionInternalEvents('legacy-cli-session');
    assert.equal(legacyRes.systemPromptAppend, null);

    const missingRes = await inspectSessionInternalEvents('nonexistent-session-id');
    assert.equal(missingRes.systemPromptAppend, null);
  } finally {
    if (prevBrain === undefined) delete process.env.AGY_BRAIN_DIR;
    else process.env.AGY_BRAIN_DIR = prevBrain;
    if (prevConv === undefined) delete process.env.AGY_CONVERSATIONS_DIR;
    else process.env.AGY_CONVERSATIONS_DIR = prevConv;
    rmSync(root, { recursive: true, force: true });
  }
});
