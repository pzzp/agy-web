import { describe, expect, it } from 'vitest';
import { linkifyFileUrls, parseFileLink } from './fileLink';

describe('parseFileLink', () => {
  it('parses file:// URLs with line ranges and encoded characters', () => {
    expect(parseFileLink('file:///opt/acp-components/package.json#L10-L20')).toEqual({
      path: '/opt/acp-components/package.json',
      line: 10,
    });
    expect(parseFileLink('file:///root/my%20notes.md:42:3')).toEqual({
      path: '/root/my notes.md',
      line: 42,
    });
    expect(parseFileLink('file:///C:/work/app.ts#L5')).toEqual({
      path: 'C:/work/app.ts',
      line: 5,
    });
  });

  it('parses absolute and workspace-relative paths', () => {
    expect(parseFileLink('/opt/acp-components/README.md#L3')).toEqual({
      path: '/opt/acp-components/README.md',
      line: 3,
    });
    expect(parseFileLink('./src/index.ts#L15', '/opt/acp-components')).toEqual({
      path: '/opt/acp-components/src/index.ts',
      line: 15,
    });
    expect(parseFileLink('../other/file.txt', '/opt/acp-components/sub')).toEqual({
      path: '/opt/acp-components/other/file.txt',
      line: null,
    });
  });

  it('ignores external web URLs and hash-only anchors', () => {
    expect(parseFileLink('https://github.com/org/repo')).toBeNull();
    expect(parseFileLink('http://localhost:3000/foo')).toBeNull();
    expect(parseFileLink('mailto:test@example.com')).toBeNull();
    expect(parseFileLink('#section-1')).toBeNull();
  });
});

describe('linkifyFileUrls', () => {
  it('turns bare file:// URLs in prose into Markdown links while sparing code and existing links', () => {
    const input = [
      'See file:///opt/acp-components/package.json#L12, and [link](file:///a.ts).',
      'Inline `file:///ignored.ts` stays text.',
      '```bash',
      'echo file:///also-ignored.ts',
      '```',
    ].join('\n');

    const output = linkifyFileUrls(input);
    expect(output).toContain('[file:///opt/acp-components/package.json#L12](file:///opt/acp-components/package.json#L12),');
    expect(output).toContain('[link](file:///a.ts)');
    expect(output).toContain('`file:///ignored.ts`');
    expect(output).toContain('echo file:///also-ignored.ts');
  });
});
