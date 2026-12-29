import { describe, expect, it } from 'vitest';
import type { Message } from '@acp-components/core';
import {
  applyShareBlockSplits,
  buildSharedMessagesFromBlocks,
  collectDefaultSelectedBlockIds,
  extractShareableBlocksFromMessages,
  extractSplitsFromSelectedIds,
  makeSplitBlockId,
  sanitizeSharedMarkdown,
  splitMarkdownUnits,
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

describe('extractShareableBlocksFromMessages & buildSharedMessagesFromBlocks', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      timestamp: 1000,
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
      timestamp: 2000,
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'internal thinking' }] },
        {
          type: 'tool_calls',
          toolCalls: [
            { toolCallId: 'tc1', title: 'Read /root/app/router.ts', status: 'completed' },
            { toolCallId: 'tc2', title: 'Run tests', status: 'completed' },
          ],
        },
        {
          type: 'content',
          content: [{ type: 'text', text: 'Step 1 done in [router.ts](file:///root/app/router.ts#L12-L20).' }],
        },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc3', title: 'Verify build', status: 'completed' }],
        },
        {
          type: 'content',
          content: [{ type: 'text', text: 'All green.' }],
        },
      ],
    },
    {
      id: 'u2',
      role: 'user',
      timestamp: 3000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Run checks' }] }],
    },
    {
      id: 'a2',
      role: 'agent',
      timestamp: 4000,
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'tool-only turn' }] },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc4', title: 'pnpm test', status: 'completed' }],
        },
      ],
    },
  ];

  it('defaults Select All to user inputs and model outputs while skipping thinking and tool calls', () => {
    const blocks = extractShareableBlocksFromMessages(messages);
    // u1, a1.thought, a1.tg1, a1.out1, a1.tg2, a1.out2, u2, a2.thought, a2.tg
    expect(blocks.map((b) => b.kind)).toEqual([
      'user',
      'thought',
      'tools',
      'output',
      'tools',
      'output',
      'user',
      'thought',
      'tools',
    ]);

    const selected = collectDefaultSelectedBlockIds(blocks);
    expect(selected.size).toBe(4); // u1, a1.out1, a1.out2, u2
    for (const block of blocks) {
      expect(selected.has(block.id)).toBe(block.kind === 'user' || block.kind === 'output');
    }

    const locked = buildSharedMessagesFromBlocks(blocks, selected);
    expect(locked).toHaveLength(3);
    expect(locked[0].role).toBe('user');
    expect(locked[0].text).toBe('Inspect `router.ts:12`');
    expect(locked[0].images?.[0].dataUrl).toBe('data:image/png;base64,aW1n');
    expect(locked[0].images?.[0].name).toBe('shot.png');

    expect(locked[1].role).toBe('assistant');
    expect(locked[1].text).toBe('Step 1 done in `router.ts:12-20`.\n\nAll green.');
    expect(locked[1].thought).toBeUndefined();
    expect(locked[1].toolSummaries).toBeUndefined();

    expect(locked[2].role).toBe('user');
    expect(locked[2].text).toBe('Run checks');
  });

  it('preserves exact order when individual thinking and tool call blocks are selected', () => {
    const blocks = extractShareableBlocksFromMessages(messages);
    const thought1 = blocks.find((b) => b.kind === 'thought')!;
    const toolGroups = blocks.filter((b) => b.kind === 'tools');
    const outputs = blocks.filter((b) => b.kind === 'output');

    // Select: thought1 -> output1 -> toolGroup2 -> output2 (interleaved!)
    const selected = new Set([thought1.id, outputs[0].id, toolGroups[1].id, outputs[1].id]);
    const locked = buildSharedMessagesFromBlocks(blocks, selected);

    // thought1 + output1 merge cleanly; toolGroup2 after output1 starts a second assistant card with output2
    expect(locked).toHaveLength(2);
    expect(locked[0].thought).toBe('internal thinking');
    expect(locked[0].text).toBe('Step 1 done in `router.ts:12-20`.');
    expect(locked[0].toolSummaries).toBeUndefined();

    expect(locked[1].toolSummaries).toEqual([{ title: 'Verify build', status: 'completed' }]);
    expect(locked[1].text).toBe('All green.');
  });

  it('splits consecutive tool calls into individual selectable blocks in verbose mode', () => {
    const blocks = extractShareableBlocksFromMessages(messages, { splitToolCalls: true });
    const toolBlocks = blocks.filter((b) => b.kind === 'tools');
    expect(toolBlocks).toHaveLength(4);
    expect(toolBlocks.map((b) => b.toolSummaries?.[0]?.title)).toEqual([
      'Read /root/app/router.ts',
      'Run tests',
      'Verify build',
      'pnpm test',
    ]);
  });
});

describe('markdown share block splitting', () => {
  it('splits on paragraph breaks and element transitions while keeping fenced code, math, and tables atomic', () => {
    const md = [
      'Internal explanation for the user.',
      '',
      '---',
      '',
      'Below is the clean report:',
      '# Report Title',
      'Paragraph body.',
      '- item one',
      '  continuation line',
      '- item two',
      '```cpp',
      'struct A {',
      '',
      '  int x;',
      '};',
      '```',
      '| Key | Value |',
      '| --- | --- |',
      '| a | 1 |',
      '| b | 2 |',
      '$$',
      'x = 1',
      '',
      'y = 2',
      '$$',
    ].join('\n');

    const units = splitMarkdownUnits(md);
    expect(units.map((u) => u.text)).toEqual([
      'Internal explanation for the user.',
      '---',
      'Below is the clean report:',
      '# Report Title',
      'Paragraph body.',
      '- item one\n  continuation line',
      '- item two',
      '```cpp\nstruct A {\n\n  int x;\n};\n```',
      '| Key | Value |\n| --- | --- |\n| a | 1 |\n| b | 2 |',
      '$$\nx = 1\n\ny = 2\n$$',
    ]);
    for (const u of units) {
      expect(md.slice(u.start, u.end)).toBe(u.text);
    }
  });

  it('slices a block at cut offsets, sanitizes local file paths per slice, and restores cuts from selectedBlockIds', () => {
    const rawReport = [
      'Here is why [Driver.cpp](file:///root/l19x/Driver.cpp#L42) failed.',
      '',
      '---',
      '',
      '下面是可直接发给维护者的版本：',
      '',
      '# DeepGEMM Adaptation Guide',
      '',
      'See [usage.md](file:///opt/xcuda/share/doc/usage.md) for setup.',
    ].join('\n');

    const baseBlocks = extractShareableBlocksFromMessages([
      {
        id: 'a1',
        role: 'agent',
        timestamp: 1000,
        parts: [{ type: 'content', content: [{ type: 'text', text: rawReport }] }],
      },
    ]);
    expect(baseBlocks).toHaveLength(1);
    const base = baseBlocks[0];
    const units = splitMarkdownUnits(base.rawText!);
    const reportUnit = units.find((u) => u.text.startsWith('# DeepGEMM'))!;
    expect(reportUnit).toBeTruthy();

    const splitBlocks = applyShareBlockSplits(baseBlocks, { [base.id]: [reportUnit.start] });
    expect(splitBlocks).toHaveLength(2);
    expect(splitBlocks[0].id).toBe(makeSplitBlockId(base.id, 0, reportUnit.start));
    expect(splitBlocks[1].id).toBe(makeSplitBlockId(base.id, reportUnit.start, base.rawText!.length));

    // Select only the lower report slice
    const selectedIds = new Set([splitBlocks[1].id]);
    const locked = buildSharedMessagesFromBlocks(splitBlocks, selectedIds);
    expect(locked).toHaveLength(1);
    expect(locked[0].text).toBe('# DeepGEMM Adaptation Guide\n\nSee `usage.md` for setup.');
    expect(locked[0].text).not.toContain('Driver.cpp');
    expect(locked[0].text).not.toContain('下面是');

    // Recover cut offsets when updating the existing share later
    const recovered = extractSplitsFromSelectedIds([splitBlocks[1].id], baseBlocks);
    expect(recovered).toEqual({ [base.id]: [reportUnit.start] });
  });
});
