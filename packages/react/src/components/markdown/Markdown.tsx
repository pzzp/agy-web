import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CopyOutlined,
  CheckOutlined,
  CodeOutlined,
  ColumnWidthOutlined,
  DownOutlined,
  EyeOutlined,
  FullscreenOutlined,
  UpOutlined,
} from '@ant-design/icons';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkEmoji from 'remark-emoji';
import { remarkDefinitionList, defListHastHandlers } from 'remark-definition-list';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeSlug from 'rehype-slug';
import { rehypeGithubAlerts } from 'rehype-github-alerts';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import { useOptionalFileNavigation } from '../../context/FileNavigationContext';
import { SettingsContext } from '../../context/SettingsContext';
import { useCopy } from '../../hooks/useCopy';
import { openImageLightbox } from '../../hooks/useImageLightbox';
import { useI18n } from '../../i18n';
import { parseFileLink } from '../../utils/fileLink';
import {
  remarkLatexMath,
  remarkCjkFriendlyEmphasis,
  remarkFixCurrencyMath,
  remarkLinkifyFileUrls,
  remarkHighlightMark,
} from './markdownPlugins';
import { MermaidViewerModal } from './MermaidViewerModal';
import { StickyScrollTable } from './StickyScrollTable';
import styles from './markdown.module.scss';

// ---------------------------------------------------------------------------
// Hast helpers - extract raw text from a code block for the copy button.
// react-markdown passes the source hast `node` to custom components; we walk
// it to recover the code text without relying on DOM textContent (more robust
// against re-render timing and streaming updates).
// ---------------------------------------------------------------------------

function hastText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; value?: string; children?: unknown[] };
  if (n.type === 'text' && typeof n.value === 'string') return n.value;
  if (Array.isArray(n.children)) return n.children.map(hastText).join('');
  return '';
}

/** Copy button rendered inside a fenced code-block header. */
function CodeCopyButton({ text }: { text: string }) {
  const { copied, copy } = useCopy();
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={styles.acpMarkdownCodeCopyBtn}
      onClick={() => void copy(text)}
      aria-label={t('markdown.copyCode')}
      title={t('markdown.copyCode')}
    >
      {copied ? <CheckOutlined /> : <CopyOutlined />}
    </button>
  );
}

function markdownUrlTransform(url: string, key?: string): string {
  const trimmed = url.trim();
  if (
    /^file:\/\//i.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^[a-zA-Z]:[/\\]/.test(trimmed)
  ) {
    return url;
  }
  if (
    key === 'src' &&
    /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i.test(
      trimmed,
    )
  ) {
    if (/^data:image\/svg\+xml/i.test(trimmed)) {
      let decoded = trimmed;
      try {
        decoded = decodeURIComponent(trimmed);
      } catch {
        // Inspect raw string if URI decoding fails
      }
      if (/<script\b|javascript:|on[a-z]+\s*=/i.test(decoded)) {
        return '';
      }
    }
    return trimmed;
  }
  return defaultUrlTransform(url);
}

let mermaidModulePromise: Promise<typeof import('mermaid')['default']> | null = null;
let lastMermaidTheme: string | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderSeq = 0;

function isDynamicImportChunkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk/i.test(
    msg,
  );
}

async function getMermaid(theme: 'light' | 'dark') {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid')
      .then((mod) => mod.default)
      .catch((err) => {
        mermaidModulePromise = null;
        throw err;
      });
  }
  const m = await mermaidModulePromise;
  const targetTheme = theme === 'light' ? 'default' : 'dark';
  if (lastMermaidTheme !== targetTheme) {
    m.initialize({
      startOnLoad: false,
      theme: targetTheme,
      securityLevel: 'strict',
    });
    lastMermaidTheme = targetTheme;
  }
  return m;
}

function enqueueMermaidRender(
  theme: 'light' | 'dark',
  renderId: string,
  code: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    mermaidRenderQueue = mermaidRenderQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          const m = await getMermaid(theme);
          const result = await m.render(renderId, code);
          resolve(result.svg);
        } catch (err) {
          // Clean up any temporary error SVG Mermaid may have injected into document.body
          if (typeof document !== 'undefined') {
            document.getElementById(`d${renderId}`)?.remove();
            document.getElementById(renderId)?.remove();
          }
          reject(err);
        }
      });
  });
}

function MermaidCodeBlock({ code }: { code: string }) {
  const reactId = useId();
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const settings = React.useContext(SettingsContext);
  const theme: 'light' | 'dark' =
    settings?.theme ??
    (typeof document !== 'undefined' && document.body.getAttribute('data-acp-theme') === 'light'
      ? 'light'
      : 'dark');
  const [svg, setSvg] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);
  const [chunkStale, setChunkStale] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const inlineWrapRef = useRef<HTMLDivElement>(null);
  const [placeholderHeight, setPlaceholderHeight] = useState<number | null>(null);

  const openViewer = () => {
    if (!svg || renderFailed) return;
    const h = inlineWrapRef.current?.getBoundingClientRect().height;
    setPlaceholderHeight(h && h > 0 ? Math.round(h) : null);
    setViewerOpen(true);
  };

  useEffect(() => {
    if (showSource || !code.trim()) return;
    let cancelled = false;
    const renderId = `acp-mmd-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}-${++mermaidRenderSeq}`;
    const timer = window.setTimeout(() => {
      void enqueueMermaidRender(theme, renderId, code.trim())
        .then((renderedSvg) => {
          if (!cancelled) {
            setSvg(renderedSvg);
            setRenderFailed(false);
            setChunkStale(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setRenderFailed(true);
            setChunkStale(isDynamicImportChunkError(err));
          }
        });
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, showSource, reactId, theme]);

  const canPreview = !showSource && Boolean(svg) && !renderFailed;

  return (
    <div className={styles.acpMarkdownCodeBlock}>
      <div className={styles.acpMarkdownCodeHeader}>
        <span className={styles.acpMarkdownCodeLang}>mermaid</span>
        <div className={styles.acpMarkdownCodeActions}>
          {chunkStale && (
            <button
              type="button"
              className={styles.acpMarkdownCodeCopyBtn}
              onClick={() => window.location.reload()}
              title={isZh ? '前端已更新，刷新页面以加载 Mermaid 渲染模块' : 'App updated — reload page to load Mermaid renderer'}
            >
              {isZh ? '刷新页面' : 'Reload'}
            </button>
          )}
          {canPreview && (
            <button
              type="button"
              className={styles.acpMarkdownCodeCopyBtn}
              onClick={openViewer}
              title={isZh ? '全屏自由缩放与拖拽查看' : 'Open interactive zoom/pan viewer'}
              aria-label={isZh ? '全屏查看图表' : 'Expand diagram'}
            >
              <FullscreenOutlined />
            </button>
          )}
          <button
            type="button"
            className={styles.acpMarkdownCodeCopyBtn}
            onClick={() => setShowSource((v) => !v)}
            title={showSource ? (isZh ? '预览图表' : 'Preview diagram') : (isZh ? '查看源码' : 'View source')}
          >
            {showSource ? <EyeOutlined /> : <CodeOutlined />}
          </button>
          <CodeCopyButton text={code} />
        </div>
      </div>
      {canPreview ? (
        <div
          ref={inlineWrapRef}
          className={styles.acpMarkdownMermaid}
          role="button"
          tabIndex={0}
          onClick={openViewer}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openViewer();
            }
          }}
          title={isZh ? '点击放大自由缩放与拖拽查看' : 'Click to inspect with zoom and pan'}
          style={viewerOpen && placeholderHeight ? { minHeight: placeholderHeight } : undefined}
        >
          {!viewerOpen && (
            <>
              <div
                className={styles.acpMarkdownMermaidSvg}
                dangerouslySetInnerHTML={{ __html: svg! }}
              />
              <span className={styles.acpMarkdownMermaidZoomHint} aria-hidden="true">
                <FullscreenOutlined />
                <span>{isZh ? '点击放大查看' : 'Click to expand'}</span>
              </span>
            </>
          )}
        </div>
      ) : (
        <pre><code>{code}</code></pre>
      )}
      {svg && (
        <MermaidViewerModal
          open={viewerOpen}
          svg={svg}
          theme={theme}
          onClose={() => setViewerOpen(false)}
        />
      )}
    </div>
  );
}

const COLLAPSE_LINE_THRESHOLD = 40;

function FencedCodeBlock({
  language,
  codeText,
  preProps,
  children,
}: {
  language?: string;
  codeText: string;
  preProps: React.HTMLAttributes<HTMLPreElement>;
  children: React.ReactNode;
}) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const lineCount = useMemo(() => {
    if (!codeText) return 0;
    return codeText.replace(/\n$/, '').split('\n').length;
  }, [codeText]);
  const isLong = lineCount > COLLAPSE_LINE_THRESHOLD;
  const [wrapped, setWrapped] = useState(false);
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const effectiveCollapsed = isLong && (manualCollapsed ?? true);

  return (
    <div className={styles.acpMarkdownCodeBlock}>
      <div className={styles.acpMarkdownCodeHeader}>
        <span className={styles.acpMarkdownCodeLang}>
          {language ?? ''}
          {lineCount > 1 && <span className={styles.acpMarkdownCodeLines}>{lineCount}L</span>}
        </span>
        <div className={styles.acpMarkdownCodeActions}>
          <button
            type="button"
            className={`${styles.acpMarkdownCodeCopyBtn}${wrapped ? ` ${styles.acpMarkdownCodeCopyBtnActive}` : ''}`}
            onClick={() => setWrapped((v) => !v)}
            title={wrapped ? (isZh ? '取消自动换行' : 'Disable word wrap') : (isZh ? '自动换行' : 'Toggle word wrap')}
            aria-pressed={wrapped}
          >
            <ColumnWidthOutlined />
          </button>
          {isLong && (
            <button
              type="button"
              className={styles.acpMarkdownCodeCopyBtn}
              onClick={() => setManualCollapsed(!effectiveCollapsed)}
              title={effectiveCollapsed ? (isZh ? '展开全部代码' : 'Expand code') : (isZh ? '折叠代码' : 'Collapse code')}
              aria-expanded={!effectiveCollapsed}
            >
              {effectiveCollapsed ? <DownOutlined /> : <UpOutlined />}
            </button>
          )}
          <CodeCopyButton text={codeText} />
        </div>
      </div>
      <div
        className={`${styles.acpMarkdownCodeBody}${wrapped ? ` ${styles.acpMarkdownCodeBodyWrapped}` : ''}${effectiveCollapsed ? ` ${styles.acpMarkdownCodeBodyCollapsed}` : ''}`}
      >
        <pre {...preProps}>{children}</pre>
      </div>
      {effectiveCollapsed && (
        <button
          type="button"
          className={styles.acpMarkdownCodeExpandBar}
          onClick={() => setManualCollapsed(false)}
        >
          {isZh ? `展开全部 ${lineCount} 行` : `Show all ${lineCount} lines`}
        </button>
      )}
    </div>
  );
}

const baseComponents: Omit<Components, 'a'> = {
  pre({ children, node, ...props }) {
    const codeNode = (node as Record<string, unknown> | undefined)?.children as
      | Array<{ properties?: { className?: string[] } }>
      | undefined;
    const cls = codeNode?.[0]?.properties?.className;
    const langClass = Array.isArray(cls) ? cls.find((c: string) => c.startsWith('language-')) : undefined;
    const language = langClass?.replace('language-', '');

    const codeText = hastText(node);
    if (language === 'mermaid') {
      return <MermaidCodeBlock code={codeText} />;
    }
    return (
      <FencedCodeBlock language={language} codeText={codeText} preProps={props}>
        {children}
      </FencedCodeBlock>
    );
  },
  code({ className, children, ...props }) {
    return <code className={className} {...props}>{children}</code>;
  },
  img({ src, alt, ...props }) {
    if (!src) return null;
    return (
      <img
        src={src}
        alt={alt}
        {...props}
        className={styles.acpMarkdownImgClickable}
        onClick={(e) => {
          props.onClick?.(e);
          openImageLightbox(src, alt);
        }}
      />
    );
  },
  table({ children }) {
    return <StickyScrollTable>{children}</StickyScrollTable>;
  },
};

export interface MarkdownProps {
  children: string;
  className?: string;
  /** Optional handler for local file:// or path links. */
  onNavigateFile?: (path: string, line?: number | null) => void;
  /** Workspace root used to resolve relative file links. */
  cwd?: string | null;
}

const SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'u', 'mark'],
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ['className', /^language-/, 'math-inline', 'math-display'],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ['className', 'math-inline', 'math-display'],
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ['className', 'math-display'],
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), 'file'],
    src: [...(defaultSchema.protocols?.src ?? []), 'data'],
  },
};

const REMARK_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['remarkPlugins']> = [
  [remarkGfm, { singleTilde: false }],
  remarkMath,
  remarkLatexMath,
  remarkCjkFriendlyEmphasis,
  remarkFixCurrencyMath,
  remarkLinkifyFileUrls,
  remarkEmoji,
  remarkDefinitionList,
  remarkHighlightMark,
];

const REMARK_REHYPE_OPTIONS = {
  clobberPrefix: '',
  handlers: { ...defListHastHandlers },
};

const REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeRaw,
  [rehypeSanitize, SANITIZE_SCHEMA],
  rehypeSlug,
  rehypeGithubAlerts,
  rehypeKatex,
  [rehypeHighlight, { detect: false, ignoreMissing: true, plainText: ['mermaid', 'txt', 'text', 'plaintext'] }],
];

export const Markdown = React.memo(function Markdown({
  children,
  className,
  onNavigateFile,
  cwd,
}: MarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const navCtx = useOptionalFileNavigation();
  const resolvedNavigateFile = onNavigateFile ?? navCtx?.onNavigateFile;
  const resolvedCwd = cwd ?? navCtx?.cwd;

  const components = useMemo<Components>(
    () => ({
      ...baseComponents,
      a({ href, children: linkChildren, onClick, ...props }) {
        if (href && href.startsWith('#')) {
          return (
            <a
              href={href}
              onClick={(e) => {
                onClick?.(e);
                if (e.defaultPrevented) return;
                e.preventDefault();
                let targetId = href.slice(1);
                try {
                  targetId = decodeURIComponent(targetId);
                } catch {
                  // Keep raw fragment if malformed percent-encoding
                }
                if (!targetId) return;
                let targetEl: Element | null = null;
                const fallbackId = targetId.startsWith('user-content-')
                  ? targetId.slice('user-content-'.length)
                  : `user-content-${targetId}`;
                const root = rootRef.current;
                if (root) {
                  for (const el of root.querySelectorAll('[id]')) {
                    if (el.id === targetId || el.id === fallbackId) {
                      targetEl = el;
                      break;
                    }
                  }
                }
                if (!targetEl && typeof document !== 'undefined') {
                  targetEl =
                    document.getElementById(targetId) ?? document.getElementById(fallbackId);
                }
                targetEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
              }}
              {...props}
            >
              {linkChildren}
            </a>
          );
        }
        const fileTarget =
          href && resolvedNavigateFile ? parseFileLink(href, resolvedCwd) : null;
        if (fileTarget) {
          const locationTitle = fileTarget.line
            ? `${fileTarget.path}:${fileTarget.line}`
            : fileTarget.path;
          return (
            <a
              href={href}
              title={locationTitle}
              onClick={(e) => {
                e.preventDefault();
                onClick?.(e);
                resolvedNavigateFile!(fileTarget.path, fileTarget.line);
              }}
              {...props}
            >
              {linkChildren}
            </a>
          );
        }
        return (
          <a href={href} target="_blank" rel="noopener noreferrer" onClick={onClick} {...props}>
            {linkChildren}
          </a>
        );
      },
    }),
    [resolvedNavigateFile, resolvedCwd],
  );

  return (
    <div ref={rootRef} className={`${styles.acpMarkdown}${className ? ` ${className}` : ''}`}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={markdownUrlTransform}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
