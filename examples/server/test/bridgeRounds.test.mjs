import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coalesceDeltaLinesForSync, partitionCachedUpdatesIntoRounds } from '../dist/bridge.js';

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
    agentPreview: 'First',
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
