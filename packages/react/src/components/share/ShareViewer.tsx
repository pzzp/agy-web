import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BulbOutlined, DownloadOutlined, FileTextOutlined, ToolOutlined } from '@ant-design/icons';
import {
  PlatformContext,
  type HostSessionShareSnapshot,
  type Platform,
} from '../../context/PlatformContext';
import { SettingsContext } from '../../context/SettingsContext';
import { I18nProvider } from '../../i18n';
import { openImageLightbox } from '../../hooks/useImageLightbox';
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

export function ShareViewer({ shareId, initialSnapshot = null }: ShareViewerProps) {
  const isZh = useMemo(() => detectIsZh(), []);
  const [theme, setThemeState] = useState<'dark' | 'light'>(() => detectInitialTheme());
  const [snapshot, setSnapshot] = useState<HostSessionShareSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [error, setError] = useState<string | null>(null);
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
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (e: MediaQueryListEvent) => setTheme(e.matches ? 'light' : 'dark');
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, [setTheme]);

  useEffect(() => {
    const fallbackDocTitle = isZh ? '分享内容' : 'Shared Content';
    if (initialSnapshot) {
      if (typeof document !== 'undefined') {
        document.title =
          initialSnapshot.showTitle !== false && initialSnapshot.title
            ? initialSnapshot.title
            : fallbackDocTitle;
      }
      return;
    }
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
        if (typeof document !== 'undefined') {
          document.title =
            data.showTitle !== false && data.title ? data.title : fallbackDocTitle;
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
  }, [shareId, initialSnapshot, isZh]);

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

  const markdownDownloadUrl = useMemo(() => {
    if (typeof window !== 'undefined') {
      const cleanPath = window.location.pathname.replace(/\/+$/, '');
      if (cleanPath.endsWith(`/share/${shareId}`)) {
        return `${cleanPath}.md?download=1`;
      }
    }
    return `./${encodeURIComponent(shareId)}.md?download=1`;
  }, [shareId]);

  const showTitle = snapshot?.showTitle !== false;

  const markdownDownloadFilename = useMemo(() => {
    const sourceTitle = showTitle ? snapshot?.title || '' : '';
    const raw = (sourceTitle || 'conversation')
      .replace(/[/\\?%*:|"<>]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
    return `${raw || 'conversation'}.md`;
  }, [showTitle, snapshot?.title]);

  return (
    <PlatformContext.Provider value={sharePlatform}>
      <I18nProvider defaultLocale={isZh ? 'zh-CN' : 'en-US'}>
        <SettingsContext.Provider value={settingsValue}>
          <div className={styles.acpSharePage}>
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
                  <header
                    className={`${styles.acpSharePageDocHead}${
                      showTitle ? '' : ` ${styles.acpSharePageDocHeadNoTitle}`
                    }`}
                  >
                    {showTitle && <h1 className={styles.acpSharePageDocTitle}>{snapshot.title}</h1>}
                    <a
                      href={markdownDownloadUrl}
                      download={markdownDownloadFilename}
                      className={styles.acpSharePageDownloadBtn}
                      title={isZh ? '下载为 Markdown 文件' : 'Download as Markdown'}
                    >
                      <DownloadOutlined />
                      <span>{isZh ? '下载 Markdown' : 'Download .md'}</span>
                    </a>
                  </header>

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
