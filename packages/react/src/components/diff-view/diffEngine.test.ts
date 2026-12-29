import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildSplitRows,
  clearDiffCacheForTests,
  extractEditActionsFromRawInput,
  getComputedDiff,
  isWriteOnlyTool,
} from './diffEngine';

describe('diffEngine', () => {
  beforeEach(() => {
    clearDiffCacheForTests();
  });

  it('extracts edit actions from single, multi-edit, and alias rawInput shapes and detects write-only tools', () => {
    expect(
      extractEditActionsFromRawInput({
        Path: '/a.ts',
        Target: 'const x = 1;',
        Replacement: 'const x = 2;',
      }),
    ).toEqual([{ target: 'const x = 1;', replacement: 'const x = 2;' }]);

    expect(
      extractEditActionsFromRawInput({
        Path: '/a.ts',
        Edits: [
          { Target: 'a', Replacement: 'b' },
          { Target: 'c', Replacement: '' },
        ],
      }),
    ).toEqual([
      { target: 'a', replacement: 'b' },
      { target: 'c', replacement: '' },
    ]);

    expect(
      extractEditActionsFromRawInput({
        file_path: '/a.ts',
        old_string: 'foo',
        new_string: 'bar',
      }),
    ).toEqual([{ target: 'foo', replacement: 'bar' }]);

    expect(isWriteOnlyTool('write_file', { Path: '/x.ts', Content: 'hello' })).toBe(true);
    expect(isWriteOnlyTool('write_to_file', { Path: '/x.ts', Content: 'hello' })).toBe(true);
    expect(isWriteOnlyTool('edit_file', { Path: '/x.ts', Target: 'a', Replacement: 'b' })).toBe(
      false,
    );
  });

  it('computes real line-numbered hunks with inline word highlights from edit actions and oldText', () => {
    const oldText = [
      'line 1',
      'line 2',
      'const maxWidth = 1280;',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'function greet(name: string) {',
      '  return `hello ${name}`;',
      '}',
      'line 12',
    ].join('\n');

    const diff = getComputedDiff({
      oldText,
      edits: [
        // Deliberately pass edits out of file order to verify sorting + cumulative new-line tracking
        {
          target: 'function greet(name: string) {\n  return `hello ${name}`;\n}',
          replacement:
            'function greet(name: string) {\n  const trimmed = name.trim();\n  return `hi ${trimmed}`;\n}',
        },
        { target: '1280', replacement: '1120' },
      ],
    });

    expect(diff.stats).toEqual({ added: 3, removed: 2 });
    expect(diff.hunks).toHaveLength(2);

    // First hunk: mid-line edit expanded to full line 3 with inline highlight on 1280 -> 1120
    const h0 = diff.hunks[0];
    expect(h0.oldStart).toBe(3);
    expect(h0.newStart).toBe(3);
    expect(h0.lines.map((l) => [l.type, l.oldLine, l.newLine, l.text])).toEqual([
      ['remove', 3, null, 'const maxWidth = 1280;'],
      ['add', null, 3, 'const maxWidth = 1120;'],
    ]);
    expect(h0.lines[0].spans?.some((s) => s.changed && s.text === '1280')).toBe(true);
    expect(h0.lines[1].spans?.some((s) => s.changed && s.text === '1120')).toBe(true);

    // Second hunk: lines 9..11 (unchanged line 9 and 11 stay context, line 10 replaced by 2 lines)
    const h1 = diff.hunks[1];
    expect(h1.oldStart).toBe(9);
    expect(h1.newStart).toBe(9);
    expect(h1.lines.filter((l) => l.type === 'remove')).toHaveLength(1);
    expect(h1.lines.filter((l) => l.type === 'add')).toHaveLength(2);
    expect(h1.lines.some((l) => l.type === 'context' && l.text === 'function greet(name: string) {')).toBe(
      true,
    );
  });

  it('tracks multi-occurrence global replacements cleanly with occurrence line numbers', () => {
    const oldText = [
      'header',
      'max-width: var(--w, 1280px);',
      'middle',
      'width: var(--w, 1280px);',
      'footer',
      'min-width: var(--w, 1280px);',
    ].join('\n');

    const diff = getComputedDiff({
      oldText,
      edits: [{ target: 'var(--w, 1280px)', replacement: 'var(--w, 1120px)' }],
    });

    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0].occurrences).toEqual({ count: 3, lines: [2, 4, 6] });
    expect(diff.stats).toEqual({ added: 1, removed: 1 });
  });

  it('parses unified patches and projects paired side-by-side split rows', () => {
    const patch = [
      '--- a/app.ts',
      '+++ b/app.ts',
      '@@ -10,4 +10,5 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 20;',
      '+const c = 30;',
      ' export { a, b };',
    ].join('\n');

    const diff = getComputedDiff({ patchText: patch });
    expect(diff.stats).toEqual({ added: 2, removed: 1 });
    expect(diff.hunks).toHaveLength(1);

    const rows = buildSplitRows(diff.hunks[0].lines);
    expect(rows).toHaveLength(4);
    expect(rows[0].left?.type).toBe('context');
    expect(rows[0].right?.type).toBe('context');
    expect(rows[1].left?.text).toBe('const b = 2;');
    expect(rows[1].right?.text).toBe('const b = 20;');
    expect(rows[2].left).toBeNull();
    expect(rows[2].right?.text).toBe('const c = 30;');
    expect(rows[3].left?.text).toBe('export { a, b };');
    expect(rows[3].right?.text).toBe('export { a, b };');
  });

  it('falls back to full-text Myers diff when neither edits nor patch are provided and reuses L1 LRU cache', () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const newLines = oldLines.slice();
    newLines[20] = 'line 21 updated';

    const owner = {};
    const first = getComputedDiff(
      { oldText: oldLines.join('\n'), newText: newLines.join('\n') },
      owner,
    );
    expect(first.stats).toEqual({ added: 1, removed: 1 });
    expect(first.hunks).toHaveLength(1);
    // 3 lines of context before + 1 remove + 1 add + 3 lines of context after = 8 lines
    expect(first.hunks[0].lines).toHaveLength(8);
    expect(first.hunks[0].oldStart).toBe(18);

    // Same cacheOwner hits WeakMap O(1)
    const second = getComputedDiff(
      { oldText: oldLines.join('\n'), newText: newLines.join('\n') },
      owner,
    );
    expect(second).toBe(first);

    // Different owner with identical content hits content-fingerprint LRU cache
    const third = getComputedDiff(
      { oldText: oldLines.join('\n'), newText: newLines.join('\n') },
      {},
    );
    expect(third).toBe(first);
  });
});
