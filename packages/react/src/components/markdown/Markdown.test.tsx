import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { Markdown } from './Markdown';

describe('Markdown code-block copy', () => {
  let originalClipboard: Clipboard | undefined;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalClipboard = navigator.clipboard;
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: originalClipboard,
      configurable: true,
      writable: true,
    });
  });

  it('renders a copy button for a fenced code block with a language', () => {
    render(<Markdown>{'```python\nprint("hi")\n```'}</Markdown>);
    const btn = screen.getByRole('button', { name: 'markdown.copyCode' });
    expect(btn).toBeDefined();
  });

  it('renders a copy button for a fenced code block without a language', () => {
    render(<Markdown>{'```\nplain code\n```'}</Markdown>);
    const btn = screen.getByRole('button', { name: 'markdown.copyCode' });
    expect(btn).toBeDefined();
  });

  it('copies the code text when the button is clicked', () => {
    render(<Markdown>{'```python\nprint("hi")\n```'}</Markdown>);
    const btn = screen.getByRole('button', { name: 'markdown.copyCode' });
    fireEvent.click(btn);
    expect(writeTextMock).toHaveBeenCalledWith('print("hi")\n');
  });

  it('renders syntax-highlighted tokens for fenced code blocks', () => {
    const { container } = render(<Markdown>{'```python\ndef hello():\n  return 1\n```'}</Markdown>);
    expect(container.querySelector('.hljs-keyword')).not.toBeNull();
  });

  it('renders inline $...$ and block $$...$$ math formulas with KaTeX', () => {
    const { container } = render(
      <Markdown>{'Inline $a^2 + b^2 = c^2$ and $x_i$ and block:\n\n$$E = mc^2$$'}</Markdown>,
    );
    expect(container.querySelectorAll('.katex').length).toBe(3);
    expect(container.querySelector('.katex-display')).not.toBeNull();
  });

  it('keeps CommonMark escaped \\[...\\]\\(...\\) punctuation as literal text without KaTeX errors', () => {
    const { container } = render(
      <Markdown>
        {
          '以下取自 R1 的\\[实际 JIT 设备码\\]\\(\\.\\./\\.\\./testing/tilelang\\_mhc/experiments/261215\\-convert\\-kv\\-index\\-deepinfer\\-baseline/r3/evidence/k256\\-t128/r1/ca\\-wave\\_off/launch\\_device\\.disasm\\#L35\\)，省略无关指令。'
        }
      </Markdown>,
    );
    expect(container.querySelectorAll('.katex').length).toBe(0);
    expect(container.querySelectorAll('.katex-error').length).toBe(0);
    expect(container.textContent).toContain(
      '[实际 JIT 设备码](../../testing/tilelang_mhc/experiments/261215-convert-kv-index-deepinfer-baseline/r3/evidence/k256-t128/r1/ca-wave_off/launch_device.disasm#L35)',
    );
  });

  it('opens file:// links and bare file:// URLs via onNavigateFile instead of a new tab', () => {
    const onNavigateFile = vi.fn();
    render(
      <Markdown onNavigateFile={onNavigateFile} cwd="/repo">
        {'Open [SessionView.tsx](file:///repo/src/SessionView.tsx#L12-L20), relative [App](./App.tsx:7), bare file:///repo/README.md, and [Docs](https://example.com).'}
      </Markdown>,
    );

    const fileLink = screen.getByRole('link', { name: 'SessionView.tsx' });
    expect(fileLink.getAttribute('target')).toBeNull();
    fireEvent.click(fileLink);
    expect(onNavigateFile).toHaveBeenCalledWith('/repo/src/SessionView.tsx', 12);

    const relLink = screen.getByRole('link', { name: 'App' });
    fireEvent.click(relLink);
    expect(onNavigateFile).toHaveBeenCalledWith('/repo/App.tsx', 7);

    const bareLink = screen.getByRole('link', { name: 'file:///repo/README.md' });
    fireEvent.click(bareLink);
    expect(onNavigateFile).toHaveBeenCalledWith('/repo/README.md', null);

    const webLink = screen.getByRole('link', { name: 'Docs' });
    expect(webLink.getAttribute('target')).toBe('_blank');
  });

  it('preserves escaped \\[brackets\\], ignores currency $5/$10, and renders single-line $$ as display math', () => {
    const { container } = render(
      <Markdown>
        {[
          '- Escaped: \\[方括号\\] and \\$100',
          '- Currency: The book costs $5 and the pen costs $10.',
          '- Real math: $E = mc^2$',
          '',
          '$$a^2 + b^2 = c^2$$',
        ].join('\n')}
      </Markdown>,
    );
    expect(container.textContent).toContain('[方括号]');
    expect(container.textContent).toContain('The book costs $5 and the pen costs $10.');
    // Only E = mc^2 and a^2 + b^2 = c^2 should be rendered by KaTeX (2 formulas total, 1 display)
    expect(container.querySelectorAll('.katex').length).toBe(2);
    expect(container.querySelectorAll('.katex-display').length).toBe(1);
  });

  it('renders safe inline/block HTML tags while keeping raw script tags harmless', () => {
    const { container } = render(
      <Markdown>
        {[
          'Keys: <kbd>Ctrl</kbd> + <kbd>P</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <u>under</u>, <b>bold</b>, ==marked==, :rocket:',
          '',
          '<details>',
          '<summary>Expand me</summary>',
          '',
          'Inside **markdown** and `code`.',
          '',
          '</details>',
          '',
          'Raw <script>alert(1)</script> stays safe.',
        ].join('\n')}
      </Markdown>,
    );
    expect(container.querySelectorAll('kbd').length).toBe(2);
    expect(container.querySelector('sub')?.textContent).toBe('2');
    expect(container.querySelector('sup')?.textContent).toBe('2');
    expect(container.querySelector('u')?.textContent).toBe('under');
    expect(container.querySelector('b')?.textContent).toBe('bold');
    expect(container.querySelector('mark')?.textContent).toBe('marked');
    expect(container.textContent).toContain('🚀');
    expect(container.querySelector('details summary')?.textContent).toBe('Expand me');
    expect(container.querySelector('details strong')?.textContent).toBe('markdown');
    expect(container.querySelector('script')).toBeNull();
  });

  it('renders GitHub Alerts, definition lists, safe raster data URIs (blocking SVG data URIs), and in-page heading anchors', () => {
    const pngUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const utf8SvgUri =
      'data:image/svg+xml;utf8,%3Csvg%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E%3C%2Fsvg%3E';
    const base64SvgUri =
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+';
    const { container } = render(
      <Markdown>
        {[
          '- [跳转](#8-数学公式latex)',
          '',
          '## 8. 数学公式（LaTeX）',
          '',
          '> [!NOTE]',
          '> Important note body.',
          '',
          'Markdown',
          ': A lightweight markup language.',
          '',
          `![ok](${pngUri})`,
          `![bad-utf8](${utf8SvgUri})`,
          `![bad-b64](${base64SvgUri})`,
          '',
          '```',
          'plain text block without language',
          '```',
          '',
          'Footnote ref[^1].',
          '',
          '[^1]: Footnote body.',
          '',
          '| L | C | R |',
          '| :--- | :---: | ---: |',
          '| a | b | c |',
        ].join('\n')}
      </Markdown>,
    );

    const heading = container.querySelector('h2');
    expect(heading?.id).toBe('8-数学公式latex');
    const anchor = screen.getByRole('link', { name: '跳转' });
    expect(anchor.getAttribute('target')).toBeNull();

    const alert = container.querySelector('.markdown-alert.markdown-alert-note');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Important note body.');

    expect(container.querySelector('dl dt')?.textContent?.trim()).toBe('Markdown');
    expect(container.querySelector('dl dd')?.textContent?.trim()).toBe('A lightweight markup language.');

    const imgs = container.querySelectorAll('img');
    expect(imgs.length).toBe(1);
    expect(imgs[0].getAttribute('src')).toBe(pngUri);

    // Plain fenced code block must not be mislabeled as CSS
    expect(container.querySelector('.language-css')).toBeNull();

    // Footnote id is not double-prefixed by rehype-sanitize
    expect(container.querySelector('#user-content-fn-1')).not.toBeNull();
    expect(container.querySelector('#user-content-user-content-fn-1')).toBeNull();

    // Table alignment is preserved through rehype-sanitize
    const ths = Array.from(container.querySelectorAll('th'));
    expect(ths[1]?.style.textAlign).toBe('center');
    expect(ths[2]?.style.textAlign).toBe('right');
  });

  it('keeps deeply nested list indentation intact across single-line and multiline $$...$$ math blocks', () => {
    const md = [
      '2. **两阶段执行**：',
      '   - **Pass B**：',
      '     - 当某个分量的最小割解需要**额外花费硬寄存器**时：',
      '       $$I_{\\text{stretch}}(C) = [A..B]$$',
      '       $$\\text{StretchPeak}(C) = \\max_{p} \\text{Live}(p)$$',
      '       仅当 $\\text{StretchPeak}_S + \\Delta_{\\text{hard},S} \\le \\text{SafeSGPRCeiling}$ 且 $\\text{StretchPeak}_V + \\Delta_{\\text{hard},V} \\le \\text{SafeVGPRCeiling}$ 时放行，并**仅对该拉伸区间**累加更新 `PointS`/`PointV`；否则整分量回滚保持原位。',
      '     - 嵌套块级公式：',
      '       $$',
      '       x_1 + x_2 = y',
      '       $$',
      '       后续段落含行内公式 $a + b$ 与**粗体**。',
    ].join('\n');

    const { container } = render(<Markdown>{md}</Markdown>);
    // Following paragraphs must NOT become indented <pre> code blocks
    expect(container.querySelectorAll('pre').length).toBe(0);
    // 3 display math blocks (two single-line $$...$$ + one multiline $$...$$)
    expect(container.querySelectorAll('.katex-display').length).toBe(3);
    // Total 6 KaTeX formulas (3 display + 3 single-$ inline)
    expect(container.querySelectorAll('.katex').length).toBe(6);
    // Bold and inline code inside the continuation paragraph render normally
    const strongTexts = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongTexts).toContain('仅对该拉伸区间');
    expect(strongTexts).toContain('粗体');
    const codeTexts = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codeTexts).toContain('PointS');
    expect(codeTexts).toContain('PointV');
  });

  it('never parses math delimiters inside fenced code blocks, indented code blocks, or inline code', () => {
    const md = [
      'Inline code: `$not_math$` and `$$not_block$$`.',
      '',
      '    $$indented_code_block$$',
      '',
      '```tex',
      '$$fenced_math$$',
      '$fenced_inline$',
      '```',
      '',
      '> Quoted block:',
      '> $$q_1 = q_2$$',
      '> and $q_3$ inside quote.',
    ].join('\n');

    const { container } = render(<Markdown>{md}</Markdown>);
    // Only the 2 formulas inside the blockquote should render with KaTeX
    expect(container.querySelectorAll('.katex').length).toBe(2);
    expect(container.querySelectorAll('.katex-display').length).toBe(1);
    // Indented and fenced code blocks remain <pre><code>
    expect(container.querySelectorAll('pre').length).toBe(2);
  });

  it('requires double tildes for strikethrough so numeric ranges with single tildes stay intact', () => {
    const md = [
      '白白多出 +2~+4 个同时活跃的 SGPR 与 +2~+7 条冗余 `s_cselect`，转成了 ~20 条 SALU，多占 9~11 个 SGPR。',
      '',
      '这里才是 ~~真正删除的文字~~。',
    ].join('\n');

    const { container } = render(<Markdown>{md}</Markdown>);
    const dels = Array.from(container.querySelectorAll('del')).map((el) => el.textContent);
    expect(dels).toEqual(['真正删除的文字']);
    expect(container.textContent).toContain('+2~+4 个同时活跃的 SGPR 与 +2~+7');
    expect(container.textContent).toContain('~20 条 SALU，多占 9~11');
  });

  it('renders CJK-adjacent **bold** spans cleanly around quotes, parens, and inline code without breaking ASCII math or underscores', () => {
    const md = [
      '合在一起表示**“当前没有现成降压候选时，先任选一个其它分支做延迟掩盖”的两阶段最坏水位上界**。',
      '',
      '表示**“对 `MaxRem.V()` 做延迟掩盖”**的说明，以及**`DropV`**的含义和**（注：foo）**的边界。',
      '',
      '还支持表示**"ASCII引号"**和**foo(bar)**的作用，但保留 2*(x+1)*3 与 foo_bar_baz 以及 \\*\\*转义\\*\\*。',
    ].join('\n');

    const { container } = render(<Markdown>{md}</Markdown>);
    const strongTexts = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongTexts).toEqual([
      '“当前没有现成降压候选时，先任选一个其它分支做延迟掩盖”的两阶段最坏水位上界',
      '“对 MaxRem.V() 做延迟掩盖”',
      'DropV',
      '（注：foo）',
      '"ASCII引号"',
      'foo(bar)',
    ]);
    // Inline code nested inside CJK bold must survive intact
    const codeTexts = Array.from(container.querySelectorAll('strong code')).map((el) => el.textContent);
    expect(codeTexts).toEqual(['MaxRem.V()', 'DropV']);
    // ASCII multiplication, snake_case underscores, and escaped asterisks remain untouched
    expect(container.querySelectorAll('em').length).toBe(0);
    expect(container.textContent).toContain('2*(x+1)*3');
    expect(container.textContent).toContain('foo_bar_baz');
    expect(container.textContent).toContain('**转义**');
  });
});
