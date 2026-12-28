import { describe, expect, it } from 'vitest';
import { buildWebSystemPromptAppend, DEFAULT_WEB_SYSTEM_PROMPT } from './webSystemPrompt';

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
});
