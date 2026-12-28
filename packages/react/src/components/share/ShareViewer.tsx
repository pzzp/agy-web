import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BulbOutlined,
  CheckOutlined,
  CopyOutlined,
  FileTextOutlined,
  MoonOutlined,
  SunOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import {
  PlatformContext,
  type HostSessionShareSnapshot,
  type Platform,
} from '../../context/PlatformContext';
import { SettingsContext } from '../../context/SettingsContext';
import { I18nProvider } from '../../i18n';
import { openImageLightbox } from '../../hooks/useImageLightbox';
import { buildSharedSnapshotMarkdown } from '../../utils/shareSession';
import { TurnNavigator, type TurnNavigatorEntry } from '../chat-view/TurnNavigator';
import { ImageLightbox } from '../image-lightbox/ImageLightbox';
import { Markdown } from '../markdown';
import styles from './share-viewer.module.scss';

export interface ShareViewerProps {
  shareId: string;
  /** Optional preloaded snapshot (used in tests or SSR). */
  initialSnapshot?: HostSessionShareSnapshot | null;
}

function detectInitialTheme(): 'dark' | 'light' {
  if (typeof document !== 'undefined') {
    const attr = document.body.getAttribute('data-acp-theme');
    if (attr === 'dark' || attr === 'light') return attr;
  }
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

function detectIsZh(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (navigator.language || '').toLowerCase().startsWith('zh');
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function ShareViewer({ shareId, initialSnapshot = null }: ShareViewerProps) {
  const isZh = useMemo(() => detectIsZh(), []);
  const [theme, setThemeState] = useState<'dark' | 'light'>(() => detectInitialTheme());
  const [snapshot, setSnapshot] = useState<HostSessionShareSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [activeNavIdx, setActiveNavIdx] = useState<number | null>(null);
  const msgRefs = useRef<Map<number, HTMLElement>>(new Map());
  const scrollRef = useRef<HTMLDivElement>(null);

  const setTheme = useCallback((next: 'dark' | 'light') => {
    setThemeState(next);
    if (typeof document !== 'undefined') {
      document.body.setAttribute('data-acp-theme', next);
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.setAttribute('data-acp-theme', theme);
    }
  }, [theme]);

  useEffect(() => {
    if (initialSnapshot) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const snapUrl = `${window.location.pathname.replace(/\/+$/, '')}/snapshot.json`;
    void fetch(snapUrl, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(res.status === 404 ? 'NOT_FOUND' : `HTTP ${res.status}`);
        }
        return (await res.json()) as HostSessionShareSnapshot;
      })
      .then((data) => {
        if (cancelled) return;
        setSnapshot(data);
        if (data.title && typeof document !== 'undefined') {
          document.title = `${data.title} — AGY Web`;
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'LOAD_FAILED');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [shareId, initialSnapshot]);

  const navGroups = useMemo(() => {
    if (!snapshot || snapshot.messages.length < 2) return [];
    const groups: Array<{ msgIdx: number; userPreview: string; agentPreview: string }> = [];
    for (let i = 0; i < snapshot.messages.length; i++) {
      const m = snapshot.messages[i];
      const snippet = (
        m.text ||
        (m.toolSummaries?.length ? `[${m.toolSummaries.length} tools]` : '') ||
        (m.thought ? m.thought : '')
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      if (m.role === 'user') {
        groups.push({
          msgIdx: i,
          userPreview: snippet || (m.images?.length ? '[Image]' : '[Attachment]'),
          agentPreview: '',
        });
      } else {
        const last = groups[groups.length - 1];
        if (last && last.userPreview) {
          if (!last.agentPreview && snippet) {
            last.agentPreview = snippet;
          }
        } else {
          groups.push({ msgIdx: i, userPreview: '', agentPreview: snippet });
        }
      }
    }
    return groups;
  }, [snapshot]);

  const navEntries = useMemo<TurnNavigatorEntry[]>(() => {
    if (navGroups.length < 2) return [];
    return navGroups.map((g, idx) => ({
      index: idx,
      userPreview: g.userPreview,
      agentPreview: g.agentPreview,
    }));
  }, [navGroups]);

  const handleJump = useCallback(
    (navIdx: number) => {
      const msgIdx = navGroups[navIdx]?.msgIdx ?? navIdx;
      const el = msgRefs.current.get(msgIdx);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActiveNavIdx(navIdx);
      }
    },
    [navGroups],
  );

  const handleCopyMarkdown = useCallback(async () => {
    if (!snapshot) return;
    const md = buildSharedSnapshotMarkdown(snapshot);
    try {
      await navigator.clipboard.writeText(md);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures on non-secure origins
    }
  }, [snapshot]);

  const settingsValue = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);
  const sharePlatform = useMemo<Platform>(
    () => ({
      platform: 'web',
      os: undefined,
      storage: () => ({
        getItem: async () => null,
        getItemSync: () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      clipboard: {
        writeText: async (text: string) => {
          await navigator.clipboard?.writeText?.(text);
        },
      },
      system: {
        getLocale: () => (isZh ? 'zh-CN' : 'en-US'),
      },
    }),
    [isZh],
  );

  const hasBothRoles = useMemo(() => {
    if (!snapshot) return false;
    let hasUser = false;
    let hasAssistant = false;
    for (const m of snapshot.messages) {
      if (m.role === 'user') hasUser = true;
      else hasAssistant = true;
      if (hasUser && hasAssistant) return true;
    }
    return false;
  }, [snapshot]);

  return (
    <PlatformContext.Provider value={sharePlatform}>
      <I18nProvider defaultLocale={isZh ? 'zh-CN' : 'en-US'}>
        <SettingsContext.Provider value={settingsValue}>
        <div className={styles.acpSharePage}>
          <header className={styles.acpSharePageHeader}>
            <div className={styles.acpSharePageHeaderInner}>
              <div className={styles.acpSharePageIdentity}>
                <span className={styles.acpSharePageBrand}>AGY Web</span>
              </div>
              <div className={styles.acpSharePageActions}>
                {snapshot && (
                  <button
                    type="button"
                    className={styles.acpSharePageBtn}
                    onClick={() => void handleCopyMarkdown()}
                  >
                    {copied ? <CheckOutlined /> : <CopyOutlined />}
                    <span>
                      {copied
                        ? isZh
                          ? '已复制'
                          : 'Copied'
                        : isZh
                          ? '复制 Markdown'
                          : 'Copy Markdown'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={styles.acpSharePageIconBtn}
                  onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                  title={isZh ? '切换主题' : 'Toggle theme'}
                  aria-label={isZh ? '切换主题' : 'Toggle theme'}
                >
                  {theme === 'dark' ? <SunOutlined /> : <MoonOutlined />}
                </button>
              </div>
            </div>
          </header>

          <div ref={scrollRef} className={styles.acpSharePageBody}>
            {loading ? (
              <div className={styles.acpSharePageState}>
                {isZh ? '正在加载…' : 'Loading…'}
              </div>
            ) : error || !snapshot ? (
              <div className={styles.acpSharePageState}>
                <h2>{isZh ? '页面不存在' : 'Page Not Found'}</h2>
                <p>
                  {error === 'NOT_FOUND'
                    ? isZh
                      ? '该分享链接不存在或已失效。'
                      : 'This shared link does not exist or is no longer available.'
                    : isZh
                      ? `加载失败：${error ?? '未知错误'}`
                      : `Failed to load: ${error ?? 'Unknown error'}`}
                </p>
              </div>
            ) : (
              <main className={styles.acpSharePageArticle}>
                <div className={styles.acpSharePageDocHead}>
                  <h1 className={styles.acpSharePageDocTitle}>{snapshot.title}</h1>
                  {snapshot.createdAt && (
                    <div className={styles.acpSharePageDocMeta}>
                      <time dateTime={snapshot.createdAt}>
                        {formatDateTime(snapshot.createdAt)}
                      </time>
                    </div>
                  )}
                </div>

                <div className={styles.acpSharePageMessages}>
                  {snapshot.messages.map((msg, idx) => (
                    <article
                      key={`${msg.id}-${idx}`}
                      ref={(node) => {
                        if (node) msgRefs.current.set(idx, node);
                        else msgRefs.current.delete(idx);
                      }}
                      className={
                        msg.role === 'user'
                          ? styles.acpSharePageUserCard
                          : styles.acpSharePageAssistantCard
                      }
                    >
                      {hasBothRoles && (
                        <div className={styles.acpSharePageRoleLabel}>
                          {msg.role === 'user'
                            ? isZh
                              ? '用户'
                              : 'User'
                            : isZh
                              ? 'AI'
                              : 'Assistant'}
                        </div>
                      )}

                      {msg.thought && (
                        <details className={styles.acpSharePageDetails}>
                          <summary>
                            <BulbOutlined />
                            <span>{isZh ? '思考过程' : 'Thinking'}</span>
                          </summary>
                          <div className={styles.acpSharePageDetailsBody}>
                            <Markdown>{msg.thought}</Markdown>
                          </div>
                        </details>
                      )}

                      {msg.toolSummaries && msg.toolSummaries.length > 0 && (
                        <details className={styles.acpSharePageDetails}>
                          <summary>
                            <ToolOutlined />
                            <span>
                              {isZh
                                ? `已执行 ${msg.toolSummaries.length} 项工具调用`
                                : `${msg.toolSummaries.length} tool call(s)`}
                            </span>
                          </summary>
                          <ul className={styles.acpSharePageToolList}>
                            {msg.toolSummaries.map((tc, tIdx) => (
                              <li key={tIdx}>
                                <span className={styles.acpSharePageToolTitle}>{tc.title}</span>
                                <span className={styles.acpSharePageToolStatus}>{tc.status}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}

                      {msg.text && (
                        <div className={styles.acpSharePageMarkdown}>
                          <Markdown>{msg.text}</Markdown>
                        </div>
                      )}

                      {msg.images && msg.images.length > 0 && (
                        <div className={styles.acpSharePageImages}>
                          {msg.images.map((img, iIdx) => (
                            <button
                              key={iIdx}
                              type="button"
                              className={styles.acpSharePageImageBtn}
                              onClick={() =>
                                openImageLightbox(img.dataUrl, img.name || `image-${iIdx + 1}`)
                              }
                            >
                              <img
                                src={img.dataUrl}
                                alt={img.name || `image-${iIdx + 1}`}
                                className={styles.acpSharePageImage}
                              />
                            </button>
                          ))}
                        </div>
                      )}

                      {msg.attachments && msg.attachments.length > 0 && (
                        <div className={styles.acpSharePageAttachments}>
                          {msg.attachments.map((name, aIdx) => (
                            <span key={aIdx} className={styles.acpSharePageAttachmentChip}>
                              <FileTextOutlined />
                              <span>{name}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              </main>
            )}

            {navEntries.length >= 2 && (
              <TurnNavigator
                entries={navEntries}
                activeIndex={activeNavIdx}
                onJump={handleJump}
              />
            )}
          </div>
          <ImageLightbox />
        </div>
      </SettingsContext.Provider>
    </I18nProvider>
    </PlatformContext.Provider>
  );
}
