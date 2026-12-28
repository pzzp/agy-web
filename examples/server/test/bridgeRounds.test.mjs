import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  coalesceDeltaLinesForSync,
  partitionCachedUpdatesIntoRounds,
  PersistentAcpBridge,
} from '../dist/bridge.js';

function makeLineEntry(sessionId, update) {
  return {
    line: JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    }),
  };
}

test('partitionCachedUpdatesIntoRounds splits rounds, preserves image+text grouping, and extracts latest metadata', () => {
  const sid = 's-test';
  const entries = [
    makeLineEntry(sid, { sessionUpdate: 'usage_update', used: 100, size: 1000 }),
    // Round 0: [image, text] user prompt + coalesced agent reply
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'image', data: 'abc', mimeType: 'image/png' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'First question with image' },
    }),
    {
      line: null,
      coalesce: {
        sessionId: sid,
        sessionUpdate: 'agent_thought_chunk',
        parts: ['thinking...'],
        totalLength: 11,
      },
    },
    {
      line: null,
      coalesce: {
        sessionId: sid,
        sessionUpdate: 'agent_message_chunk',
        parts: ['First ', 'answer'],
        totalLength: 12,
      },
    },
    makeLineEntry(sid, { sessionUpdate: 'usage_update', used: 500, size: 1000 }),
    // Round 1: user prompt + failed tool call
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Run failing build' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Run build',
      status: 'in_progress',
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'failed',
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'help', description: 'Help' }],
    }),
    // Round 2 & 3: back-to-back unkeyed user text prompts without agent reply in between
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Typo prompt' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Corrected prompt' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Got it!' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
    }),
    // Round 4: abnormally ended round (stopReason !== 'end_turn')
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Interrupted turn' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Partial output' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'cancelled',
    }),
  ];

  const { rounds, turnIndex, tailMetaEntries } = partitionCachedUpdatesIntoRounds(entries);

  assert.equal(rounds.length, 5);
  assert.equal(turnIndex.length, 5);

  assert.deepEqual(turnIndex[0], {
    index: 0,
    userPreview: 'First question with image',
    agentPreview: 'First answer',
  });
  // Failed tool call alone must NOT mark the round as hasError
  assert.deepEqual(turnIndex[1], {
    index: 1,
    userPreview: 'Run failing build',
    agentPreview: 'Run build',
  });
  assert.deepEqual(turnIndex[2], {
    index: 2,
    userPreview: 'Typo prompt',
    agentPreview: '',
  });
  assert.deepEqual(turnIndex[3], {
    index: 3,
    userPreview: 'Corrected prompt',
    agentPreview: 'Got it!',
  });
  assert.deepEqual(turnIndex[4], {
    index: 4,
    userPreview: 'Interrupted turn',
    agentPreview: 'Partial output',
    hasError: true,
  });

  // Latest usage_update, available_commands_update, and state_update should be in tailMetaEntries
  assert.equal(tailMetaEntries.length, 3);
  const parsedMeta = tailMetaEntries.map((e) => JSON.parse(e.line).params.update);
  assert.equal(parsedMeta.find((u) => u.sessionUpdate === 'usage_update').used, 500);
  assert.ok(parsedMeta.some((u) => u.sessionUpdate === 'available_commands_update'));
});

test('partitionCachedUpdatesIntoRounds handles leading agent message without prior user message', () => {
  const sid = 's-lead';
  const { rounds, turnIndex } = partitionCachedUpdatesIntoRounds([
    makeLineEntry(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Welcome!' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Hello' },
    }),
  ]);

  assert.equal(rounds.length, 2);
  assert.equal(turnIndex[0].userPreview, '');
  assert.equal(turnIndex[0].agentPreview, 'Welcome!');
  assert.equal(turnIndex[1].userPreview, 'Hello');
});

test('partitionCachedUpdatesIntoRounds folds cross-round tool_call_update onto the originating round', () => {
  const sid = 's-cross-round';
  const { rounds, turnIndex } = partitionCachedUpdatesIntoRounds([
    // Round 0: starts a background command
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Start long build' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bg_0',
      kind: 'execute',
      title: 'ninja build',
      status: 'in_progress',
    }),
    // Round 1: user follows up while build finishes
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Any progress?' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_bg_0',
      title: 'ninja build',
      status: 'completed',
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Build succeeded.' },
    }),
    // Round 2: another turn after round 1
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Next step' },
    }),
  ]);

  assert.equal(rounds.length, 3);
  const r0Updates = rounds[0].entries.map((e) => JSON.parse(e.line).params.update);
  const r1Updates = rounds[1].entries.map((e) => JSON.parse(e.line).params.update);

  // Round 0 must contain both the creating tool_call and its closing tool_call_update
  assert.equal(
    r0Updates.some((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call_bg_0'),
    true,
  );
  assert.equal(
    r0Updates.some(
      (u) =>
        u.sessionUpdate === 'tool_call_update' &&
        u.toolCallId === 'call_bg_0' &&
        u.status === 'completed',
    ),
    true,
  );
  // Round 1 must NOT carry a dangling orphan update for Round 0's tool call
  assert.equal(
    r1Updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call_bg_0'),
    false,
  );
  // Round boundaries and previews stay intact
  assert.equal(turnIndex[1].userPreview, 'Any progress?');
  assert.equal(turnIndex[1].agentPreview, 'Build succeeded.');
  assert.equal(turnIndex[2].userPreview, 'Next step');
});

test('coalesceDeltaLinesForSync merges consecutive text/thought chunks and keeps highest sync seq', () => {
  const mk = (update, seq) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update,
        _meta: { acpSync: { epoch: 'ep1', generation: 1, seq } },
      },
    });

  const merged = coalesceDeltaLinesForSync([
    mk({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan ' } }, 1),
    mk({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'step 1' } }, 2),
    mk({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read', status: 'completed' }, 3),
    mk({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello ' } }, 4),
    mk({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'world' } }, 5),
    mk({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '!' } }, 6),
  ]);

  assert.equal(merged.length, 4);
  const p = merged.map((l) => JSON.parse(l).params);
  assert.equal(p[0].update.content.text, 'Plan step 1');
  assert.equal(p[0]._meta.acpSync.seq, 2);
  assert.equal(p[1].update.sessionUpdate, 'tool_call');
  assert.equal(p[1]._meta.acpSync.seq, 3);
  assert.equal(p[2].update.content.text, 'Hello world');
  assert.equal(p[2]._meta.acpSync.seq, 5);
  assert.equal(p[3].update.content.text, '!');
  assert.equal(p[3]._meta.acpSync.seq, 6);
});

test('partitionCachedUpdatesIntoRounds splits unkeyed user-only round followed by keyed user_message_chunk', () => {
  const sid = 's-keyed-split';
  const { rounds, turnIndex } = partitionCachedUpdatesIntoRounds([
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Cancelled unkeyed prompt' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'user_message_chunk',
      messageId: 'u-keyed-2',
      content: { type: 'text', text: 'Follow-up keyed prompt' },
    }),
    makeLineEntry(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Answer to follow-up' },
    }),
  ]);

  assert.equal(rounds.length, 2);
  assert.equal(turnIndex[0].userPreview, 'Cancelled unkeyed prompt');
  assert.equal(turnIndex[1].userPreview, 'Follow-up keyed prompt');
  assert.equal(turnIndex[1].agentPreview, 'Answer to follow-up');
});

test('coalesceDeltaLinesForSync preserves chunks carrying extra non-acpSync _meta keys', () => {
  const l1 = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
      _meta: { acpSync: { epoch: 'ep1', generation: 1, seq: 1 }, customTag: 'keep-me' },
    },
  });
  const l2 = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } },
      _meta: { acpSync: { epoch: 'ep1', generation: 1, seq: 2 } },
    },
  });
  const out = coalesceDeltaLinesForSync([l1, l2]);
  assert.equal(out.length, 2);
  assert.equal(JSON.parse(out[0]).params._meta.customTag, 'keep-me');
});

test('PersistentAcpBridge.reloadAgent closes attached sockets with 1012 and <=123-byte reason without leaking clients', () => {
  const bridge = new PersistentAcpBridge({
    command: '/nonexistent/agy-bin-for-test',
    args: ['acp'],
    cwd: '/tmp',
  });
  const closedEvents = [];
  const closeListeners = [];
  const fakeSocket = {
    readyState: 1,
    send() {},
    close(code, reason) {
      closedEvents.push({ code, reason });
      this.readyState = 3;
      for (const fn of closeListeners) fn();
    },
    on(event, fn) {
      if (event === 'close') closeListeners.push(fn);
      return this;
    },
  };

  bridge.attach(fakeSocket);
  bridge.reloadAgent({ proxy: 'http://127.0.0.1:7890' });

  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].code, 1012);
  assert.ok(Buffer.byteLength(closedEvents[0].reason, 'utf-8') <= 123);

  // Calling reloadAgent again must not re-close already-detached sockets
  bridge.reloadAgent({ proxy: '' });
  assert.equal(closedEvents.length, 1);
  bridge.shutdown();
});
