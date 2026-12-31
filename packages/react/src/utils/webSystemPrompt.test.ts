import { describe, expect, it } from 'vitest';
import {
  buildQuickChatHistoryPrompt,
  buildWebSystemPromptAppend,
  DEFAULT_WEB_SYSTEM_PROMPT,
} from './webSystemPrompt';

describe('buildWebSystemPromptAppend', () => {
  it('returns the default web rich-Markdown prompt when enabled with no custom text', () => {
    const out = buildWebSystemPromptAppend(true, '');
    expect(out).toBe(DEFAULT_WEB_SYSTEM_PROMPT);
    expect(out).toContain('LaTeX');
    expect(out).toContain('mermaid');
    expect(out).toContain('/artifact');
  });

  it('appends trimmed custom instructions after the default prompt when both are set', () => {
    const out = buildWebSystemPromptAppend(true, '  Always answer in Chinese.  ');
    expect(out).toBe(`${DEFAULT_WEB_SYSTEM_PROMPT}\n\nAlways answer in Chinese.`);
  });

  it('returns only custom instructions when the default toggle is off', () => {
    expect(buildWebSystemPromptAppend(false, 'Custom only')).toBe('Custom only');
  });

  it('returns undefined when disabled and custom text is blank', () => {
    expect(buildWebSystemPromptAppend(false, '   ')).toBeUndefined();
    expect(buildWebSystemPromptAppend(false, null)).toBeUndefined();
  });

  it('appends reverse-chronological Quick Chat history instructions even when rich prompt is disabled', () => {
    const out = buildWebSystemPromptAppend(false, '', {
      indexFilePath: '/root/.config/agy-web/quick-chat.json',
      segments: [
        {
          sessionId: 'seg-oldest',
          createdAt: '2026-12-29T09:36:24.160Z',
          clearedAt: '2026-12-29T13:49:48.050Z',
          summary: 'Token usage summary',
          turnCount: 1,
        },
        {
          sessionId: 'seg-newest',
          createdAt: '2026-12-30T15:11:51.594Z',
          clearedAt: '2026-12-31T08:45:20.721Z',
          summary: 'AGENTS.md repo setup',
          turnCount: 2,
        },
        {
          sessionId: 'seg-current',
          createdAt: '2026-12-31T08:45:26.887Z',
        },
      ],
      currentSessionId: 'seg-current',
    });

    expect(out).toBeDefined();
    expect(out).toContain('/root/.config/agy-web/quick-chat.json');
    expect(out).toContain('do NOT scan all conversations');
    expect(out).toContain('reverse chronological order');
    expect(out).not.toContain('seg-current');
    const newestIdx = out!.indexOf('seg-newest');
    const oldestIdx = out!.indexOf('seg-oldest');
    expect(newestIdx).toBeGreaterThan(-1);
    expect(oldestIdx).toBeGreaterThan(newestIdx);
    expect(out).toContain('2 turns | "AGENTS.md repo setup"');
    expect(out).toContain('1 turn | "Token usage summary"');
  });

  it('caps inline Quick Chat segments at 10 and points to indexFilePath for older ones', () => {
    const segments = Array.from({ length: 12 }, (_, i) => ({
      sessionId: `seg-${i + 1}`,
      createdAt: `2026-12-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
      clearedAt: `2026-12-${String(i + 1).padStart(2, '0')}T09:00:00Z`,
      summary: `Topic ${i + 1}`,
      turnCount: 1,
    }));

    const prompt = buildQuickChatHistoryPrompt({
      indexFilePath: '/tmp/quick-chat.json',
      segments,
    })!;

    expect(prompt).toContain('seg-12');
    expect(prompt).toContain('seg-3');
    expect(prompt).not.toContain('`seg-2`');
    expect(prompt).not.toContain('`seg-1`');
    expect(prompt).toContain('...and 2 older segment(s) in `/tmp/quick-chat.json`');
  });
});
