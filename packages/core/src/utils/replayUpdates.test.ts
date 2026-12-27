import { describe, it, expect } from 'vitest';
import { materializeUpdatesToMessages } from './replayUpdates';

describe('materializeUpdatesToMessages', () => {
  it('reconstructs user image+text, thought, merged agent text, tool call updates, and notices', () => {
    const messages = materializeUpdatesToMessages(
      [
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'base64data', mimeType: 'image/png' },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Describe this screenshot' },
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'step-10',
          content: { type: 'text', text: 'Inspecting ' },
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'step-10',
          content: { type: 'text', text: 'image...' },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Read file',
          kind: 'read',
          status: 'in_progress',
          content: [],
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
        },
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-12',
          content: { type: 'text', text: 'Hello ' },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-12',
          content: { type: 'text', text: 'world!' },
        },
        {
          sessionUpdate: 'notice',
          title: 'Rate limit warning',
          description: 'Slowing down',
          severity: 'warning',
        },
      ],
      'hist-r3',
    );

    expect(messages).toHaveLength(4);

    // 1. User message kept image + text in a single content part
    expect(messages[0].role).toBe('user');
    expect(messages[0].parts).toEqual([
      {
        type: 'content',
        content: [
          { type: 'image', data: 'base64data', mimeType: 'image/png' },
          { type: 'text', text: 'Describe this screenshot' },
        ],
      },
    ]);

    // 2. Thought message merged text chunks, kept protocolMessageId, and attached updated tool call
    expect(messages[1].role).toBe('agent');
    expect(messages[1].protocolMessageId).toBe('step-10');
    expect(messages[1].parts[0]).toEqual({
      type: 'thought',
      thought: [{ type: 'text', text: 'Inspecting image...' }],
    });
    expect(messages[1].parts[1]).toMatchObject({
      type: 'tool_calls',
      toolCalls: [
        {
          toolCallId: 'tc-1',
          title: 'Read file',
          status: 'completed',
        },
      ],
    });

    // 3. Agent text reply merged cleanly
    expect(messages[2].role).toBe('agent');
    expect(messages[2].protocolMessageId).toBe('step-12');
    expect(messages[2].parts).toEqual([
      { type: 'content', content: [{ type: 'text', text: 'Hello world!' }] },
    ]);

    // 4. Notice materialized as system message
    expect(messages[3].role).toBe('system');
    expect(messages[3].parts[0]).toEqual({
      type: 'notice',
      title: 'Rate limit warning',
      description: 'Slowing down',
      severity: 'warning',
    });
  });

  it('splits back-to-back unkeyed user text prompts into distinct messages', () => {
    const messages = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First' } },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second' } },
      ],
      'hist-r0',
    );

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('user');
    expect(messages[0].id).not.toBe(messages[1].id);
  });
});
