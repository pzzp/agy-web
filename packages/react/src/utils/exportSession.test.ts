import { describe, expect, it, beforeEach } from 'vitest';
import { sessionStore } from '@acp-components/core';
import { buildSessionMarkdown } from './exportSession';

describe('buildSessionMarkdown', () => {
  beforeEach(() => {
    sessionStore.setState({ sessions: new Map() });
  });

  it('formats user, assistant, thoughts, tool calls, and notices cleanly', () => {
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().addMessage('s1', {
      id: 'u1',
      role: 'user',
      timestamp: 1,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Hello agent', _meta: null, annotations: null }] }],
    });
    sessionStore.getState().addMessage('s1', {
      id: 'a1',
      role: 'agent',
      timestamp: 2,
      parts: [
        {
          type: 'thought',
          thought: [{ type: 'text', text: 'Thinking through steps', _meta: null, annotations: null }],
        },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 't1', name: 'read_file', kind: 'read', title: 'Read index.ts', status: 'completed', content: [] }],
        },
        { type: 'content', content: [{ type: 'text', text: 'Done!', _meta: null, annotations: null }] },
      ],
    });

    const md = buildSessionMarkdown('s1', 'My Session');
    expect(md).toContain('# My Session');
    expect(md).toContain('## User');
    expect(md).toContain('Hello agent');
    expect(md).toContain('## Assistant');
    expect(md).toContain('<summary>Thinking</summary>');
    expect(md).toContain('Read index.ts');
    expect(md).toContain('Done!');
  });
});
