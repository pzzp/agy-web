import { describe, expect, it } from 'vitest';
import type { Message } from '@acp-components/core';
import {
  buildSharedMessages,
  collectDefaultSelectedIds,
  extractShareRounds,
  sanitizeSharedMarkdown,
} from './shareSession';

describe('sanitizeSharedMarkdown', () => {
  it('strips local file:// and absolute host paths while keeping basenames, line numbers, web URLs, and code blocks', () => {
    const input = [
      'Check [bridge.ts](file:///root/project/src/bridge.ts#L10-L25) and [report](file:///home/dev/docs/perf.md#L42).',
      'Also see bare file:///root/secret/notes.txt#L5 and [external](https://example.com/docs).',
      'Local link [cfg.json](/etc/secret/cfg.json) should not leak paths.',
      '```ts',
      'const p = "file:///inside/code/block.ts";',
      '```',
    ].join('\n');

    const out = sanitizeSharedMarkdown(input);
    expect(out).toContain('`bridge.ts:10-25`');
    expect(out).toContain('report (`perf.md:42`)');
    expect(out).toContain('`notes.txt:5`');
    expect(out).toContain('[external](https://example.com/docs)');
    expect(out).toContain('`cfg.json`');
    expect(out).not.toContain('/root/project');
    expect(out).not.toContain('/home/dev');
    expect(out).not.toContain('/etc/secret');
    expect(out).toContain('const p = "file:///inside/code/block.ts";');
  });
});

describe('extractShareRounds & buildSharedMessages', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      parts: [
        {
          type: 'content',
          content: [
            { type: 'image', data: 'aW1n', mimeType: 'image/png', uri: 'file:///tmp/shot.png' },
            { type: 'text', text: 'Inspect [router.ts](file:///root/app/router.ts#L12)' },
          ],
        },
      ],
    },
    {
      id: 'a1',
      role: 'agent',
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'internal thinking' }] },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc1', title: 'Read /root/app/router.ts', status: 'completed' }],
        },
        {
          type: 'content',
          content: [{ type: 'text', text: 'Fixed [router.ts](file:///root/app/router.ts#L12-L20).' }],
        },
      ],
    },
    {
      id: 'u2',
      role: 'user',
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Run checks' }] }],
    },
    {
      id: 'a2',
      role: 'agent',
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'tool-only turn' }] },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc2', title: 'pnpm test', status: 'completed' }],
        },
      ],
    },
  ];

  it('defaults Select All to user input + assistant output while excluding thought and tool calls', () => {
    const rounds = extractShareRounds(messages);
    expect(rounds).toHaveLength(2);

    const selected = collectDefaultSelectedIds(rounds);
    // Round 0 user + assistant are selected; Round 1 user is selected, Round 1 tool-only assistant is skipped
    expect(selected.has('r0-user')).toBe(true);
    expect(selected.has('r0-assistant')).toBe(true);
    expect(selected.has('r1-user')).toBe(true);
    expect(selected.has('r1-assistant')).toBe(false);

    const locked = buildSharedMessages(rounds, selected);
    expect(locked).toHaveLength(3);
    expect(locked[0].text).toBe('Inspect `router.ts:12`');
    expect(locked[0].images?.[0].dataUrl).toBe('data:image/png;base64,aW1n');
    expect(locked[0].images?.[0].name).toBe('shot.png');

    expect(locked[1].role).toBe('assistant');
    expect(locked[1].text).toBe('Fixed `router.ts:12-20`.');
    expect(locked[1].thought).toBeUndefined();
    expect(locked[1].toolSummaries).toBeUndefined();
  });

  it('supports selective message picking and optional thought/tool inclusion', () => {
    const rounds = extractShareRounds(messages);
    const onlyAssistant0 = new Set(['r0-assistant']);
    const locked = buildSharedMessages(rounds, onlyAssistant0, {
      includeThought: true,
      includeTools: true,
    });
    expect(locked).toHaveLength(1);
    expect(locked[0].thought).toBe('internal thinking');
    expect(locked[0].toolSummaries).toEqual([{ title: 'Read /root/app/router.ts', status: 'completed' }]);
  });
});
