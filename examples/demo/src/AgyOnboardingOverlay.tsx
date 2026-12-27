import { useCallback, useEffect, useRef, useState } from 'react';
import { useAcpContext, useI18n, usePlatform } from '@acp-components/react';
import type { HostAgyBootstrapStatus, HostAgyInstallProgress } from '@acp-components/react';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export interface AgyOnboardingOverlayProps {
  status: HostAgyBootstrapStatus;
  onStatusChange: (next: HostAgyBootstrapStatus) => void;
  onComplete: () => void;
  onDismiss: () => void;
}

export function AgyOnboardingOverlay({
  status,
  onStatusChange,
  onComplete,
  onDismiss,
}: AgyOnboardingOverlayProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const { hostSettings, dialogs, clipboard } = usePlatform();
  const { reconnectAgent } = useAcpContext();

  const [proxyInput, setProxyInput] = useState('');
  const [noProxyInput, setNoProxyInput] = useState('');
  const [proxySaved, setProxySaved] = useState<string | null>(null);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyError, setProxyError] = useState<string | null>(null);

  const [installProgress, setInstallProgress] = useState<HostAgyInstallProgress | null>(
    status.install?.state && status.install.state !== 'idle' ? status.install : null,
  );
  const [installError, setInstallError] = useState<string | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  const [pendingLogin, setPendingLogin] = useState<{ loginId: string; authUrl: string } | null>(
    status.pendingLogin
      ? { loginId: status.pendingLogin.loginId, authUrl: status.pendingLogin.authUrl }
      : null,
  );
  const [authCode, setAuthCode] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    hostSettings
      ?.loadAgyWebConfig?.()
      .then((cfg) => {
        if (!cfg) return;
        setProxyInput(cfg.config.proxy ?? '');
        setNoProxyInput(cfg.config.noProxy ?? '');
      })
      .catch(() => {});
  }, [hostSettings]);

  useEffect(() => {
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
    };
  }, []);

  const refreshBootstrap = useCallback(async () => {
    if (!hostSettings?.loadBootstrapStatus) return null;
    const next = await hostSettings.loadBootstrapStatus();
    if (next) {
      onStatusChange(next);
      if (next.installed && next.authenticated) {
        await reconnectAgent?.('agy').catch(() => {});
        onComplete();
      }
    }
    return next;
  }, [hostSettings, onStatusChange, reconnectAgent, onComplete]);

  const handleSaveProxy = useCallback(async () => {
    if (!hostSettings?.saveAgyWebConfig) return;
    setProxySaving(true);
    setProxyError(null);
    setProxySaved(null);
    try {
      const saved = await hostSettings.saveAgyWebConfig({
        proxy: proxyInput.trim(),
        noProxy: noProxyInput.trim(),
        reloadDaemon: true,
      });
      setProxyInput(saved.config.proxy ?? '');
      setNoProxyInput(saved.config.noProxy ?? '');
      setProxySaved(
        saved.effectiveProxy
          ? isZh
            ? `已生效：${saved.effectiveProxy}`
            : `Active: ${saved.effectiveProxy}`
          : isZh
            ? '已切换为直连'
            : 'Saved (direct connection)',
      );
    } catch (err) {
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxySaving(false);
    }
  }, [hostSettings, proxyInput, noProxyInput, isZh]);

  const handleInstall = useCallback(async () => {
    if (!hostSettings?.installAgy) return;
    setInstallError(null);
    unsubRef.current?.();
    if (hostSettings.subscribeInstallProgress) {
      unsubRef.current = hostSettings.subscribeInstallProgress((p) => {
        setInstallProgress(p);
        if (p.state === 'installed') {
          unsubRef.current?.();
          unsubRef.current = null;
          void refreshBootstrap();
        } else if (p.state === 'error') {
          setInstallError(p.error ?? (isZh ? '安装失败' : 'Installation failed'));
          unsubRef.current?.();
          unsubRef.current = null;
        }
      });
    }
    try {
      const res = await hostSettings.installAgy({ force: false, wait: false });
      if (res.progress) setInstallProgress(res.progress);
      if (res.progress?.state === 'installed') {
        unsubRef.current?.();
        unsubRef.current = null;
        await refreshBootstrap();
      }
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
      unsubRef.current?.();
      unsubRef.current = null;
    }
  }, [hostSettings, isZh, refreshBootstrap]);

  const handleStartLogin = useCallback(async () => {
    if (!hostSettings?.startAgyLogin) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const started = await hostSettings.startAgyLogin();
      setPendingLogin(started);
      setAuthCode('');
      if (dialogs?.openLink) {
        dialogs.openLink(started.authUrl);
      } else {
        window.open(started.authUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }, [hostSettings, dialogs]);

  const handleSubmitCode = useCallback(async () => {
    if (!hostSettings?.submitAgyLoginCode || !pendingLogin) return;
    const trimmed = authCode.trim();
    if (!trimmed) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const res = await hostSettings.submitAgyLoginCode(pendingLogin.loginId, trimmed);
      if (!res.ok) {
        setAuthError(res.error ?? (isZh ? '登录失败，请检查授权码或代理配置' : 'Sign-in failed'));
        return;
      }
      setPendingLogin(null);
      setAuthCode('');
      await refreshBootstrap();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }, [hostSettings, pendingLogin, authCode, isZh, refreshBootstrap]);

  const handleCancelLogin = useCallback(async () => {
    await hostSettings?.cancelAgyLogin?.();
    setPendingLogin(null);
    setAuthCode('');
    setAuthError(null);
  }, [hostSettings]);

  const handleCopyAuthUrl = useCallback(async () => {
    if (!pendingLogin?.authUrl) return;
    try {
      if (clipboard?.writeText) await clipboard.writeText(pendingLogin.authUrl);
      else await navigator.clipboard.writeText(pendingLogin.authUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }, [pendingLogin, clipboard]);

  const installing =
    installProgress?.state === 'fetching_manifest' ||
    installProgress?.state === 'downloading' ||
    installProgress?.state === 'verifying';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? 'AGY Web 初始化向导' : 'AGY Web Setup'}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        background: 'rgba(10, 12, 16, 0.78)',
        backdropFilter: 'blur(6px)',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 620,
          maxHeight: '90vh',
          overflowY: 'auto',
          borderRadius: 12,
          border: '1px solid var(--acp-color-border-subtle, #2c313c)',
          background: 'var(--acp-color-bg-secondary, #181b22)',
          color: 'var(--acp-color-text-primary, #e6e8ee)',
          boxShadow: '0 20px 56px rgba(0, 0, 0, 0.55)',
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 19, fontWeight: 700 }}>
              {isZh ? '欢迎使用 AGY Web' : 'Welcome to AGY Web'}
            </h2>
            <p
              style={{
                margin: '4px 0 0',
                fontSize: 13,
                color: 'var(--acp-color-text-muted, #9aa3b2)',
              }}
            >
              {isZh
                ? '无需命令行操作：直接在网页中配置代理、一键下载安装 Antigravity 客户端并登录 Google 账号。'
                : 'No CLI required: optionally set a proxy, download the official Antigravity client, and sign in with Google right here.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            style={{
              padding: '4px 10px',
              borderRadius: 6,
              border: '1px solid var(--acp-color-border-subtle, #2c313c)',
              background: 'transparent',
              color: 'var(--acp-color-text-muted, #9aa3b2)',
              fontSize: 12,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {isZh ? '稍后设置' : 'Skip'}
          </button>
        </div>

        {/* Step 1: Optional Outbound Proxy */}
        <section
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid var(--acp-color-border-subtle, #2c313c)',
            background: 'var(--acp-color-bg-primary, #11141a)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 13.5 }}>
              {isZh ? '1. 出站代理（如访问 Google 需要代理）' : '1. Outbound Proxy (Optional)'}
            </strong>
            <span style={{ fontSize: 11.5, color: 'var(--acp-color-text-muted, #9aa3b2)' }}>
              {isZh ? '可选' : 'Optional'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              value={proxyInput}
              onChange={(e) => {
                setProxyInput(e.target.value);
                setProxySaved(null);
                setProxyError(null);
              }}
              placeholder="http://127.0.0.1:7890  |  socks5://127.0.0.1:1080"
              style={{
                flex: '1 1 260px',
                height: 32,
                padding: '0 10px',
                borderRadius: 6,
                border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                background: 'var(--acp-color-bg-secondary, #181b22)',
                color: 'var(--acp-color-text-primary, #e6e8ee)',
                fontSize: 12.5,
                fontFamily: 'var(--acp-font-mono, monospace)',
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveProxy()}
              disabled={proxySaving}
              style={{
                height: 32,
                padding: '0 14px',
                borderRadius: 6,
                border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                background: 'var(--acp-color-bg-tertiary, #232834)',
                color: 'var(--acp-color-text-primary, #e6e8ee)',
                fontSize: 12.5,
                cursor: 'pointer',
              }}
            >
              {proxySaving
                ? isZh
                  ? '保存中…'
                  : 'Saving…'
                : isZh
                  ? '保存并生效'
                  : 'Save & Apply'}
            </button>
          </div>
          {proxySaved && (
            <div style={{ fontSize: 12, color: '#4ade80' }}>{proxySaved}</div>
          )}
          {proxyError && (
            <div style={{ fontSize: 12, color: '#f87171' }}>{proxyError}</div>
          )}
        </section>

        {/* Step 2: Install agy binary */}
        <section
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid var(--acp-color-border-subtle, #2c313c)',
            background: 'var(--acp-color-bg-primary, #11141a)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <strong style={{ fontSize: 13.5 }}>
              {isZh ? '2. 安装 Antigravity 客户端 (agy)' : '2. Install Antigravity Client (agy)'}
            </strong>
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                padding: '2px 8px',
                borderRadius: 999,
                background: status.installed
                  ? 'rgba(34, 197, 94, 0.16)'
                  : 'rgba(245, 158, 11, 0.16)',
                color: status.installed ? '#4ade80' : '#fbbf24',
              }}
            >
              {status.installed
                ? isZh
                  ? `已安装${status.version ? ` (${status.version})` : ''}`
                  : `Installed${status.version ? ` (${status.version})` : ''}`
                : isZh
                  ? '未安装'
                  : 'Not installed'}
            </span>
          </div>

          <div
            style={{
              fontSize: 12,
              fontFamily: 'var(--acp-font-mono, monospace)',
              color: 'var(--acp-color-text-muted, #9aa3b2)',
              wordBreak: 'break-all',
            }}
          >
            {status.installed
              ? status.agyBin
              : `${status.platformKey ?? 'unknown'} → ${status.defaultInstallPath}`}
          </div>

          {!status.installed && (
            <>
              <div>
                <button
                  type="button"
                  onClick={() => void handleInstall()}
                  disabled={installing || !status.platformKey}
                  style={{
                    height: 34,
                    padding: '0 16px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--acp-color-accent, #3b82f6)',
                    color: '#fff',
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: installing ? 'default' : 'pointer',
                    opacity: installing ? 0.7 : 1,
                  }}
                >
                  {installing
                    ? isZh
                      ? '正在下载安装…'
                      : 'Downloading & Installing…'
                    : isZh
                      ? '一键下载并安装官方 agy'
                      : 'Download & Install Official agy'}
                </button>
              </div>

              {installProgress && installProgress.state !== 'idle' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 12,
                      color: 'var(--acp-color-text-secondary, #c6ccd8)',
                    }}
                  >
                    <span>{installProgress.message || installProgress.state}</span>
                    <span>
                      {installProgress.totalBytes > 0
                        ? `${formatBytes(installProgress.downloadedBytes)} / ${formatBytes(installProgress.totalBytes)} (${installProgress.percent}%)`
                        : installProgress.downloadedBytes > 0
                          ? formatBytes(installProgress.downloadedBytes)
                          : `${installProgress.percent}%`}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 6,
                      borderRadius: 999,
                      background: 'var(--acp-color-bg-tertiary, #232834)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        height: '100%',
                        width: `${Math.max(4, installProgress.percent)}%`,
                        background: 'var(--acp-color-accent, #3b82f6)',
                        transition: 'width 0.15s ease',
                      }}
                    />
                  </div>
                </div>
              )}

              {installError && (
                <div style={{ fontSize: 12, color: '#f87171' }}>{installError}</div>
              )}
            </>
          )}
        </section>

        {/* Step 3: Sign in with Google */}
        <section
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid var(--acp-color-border-subtle, #2c313c)',
            background: 'var(--acp-color-bg-primary, #11141a)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            opacity: status.installed ? 1 : 0.55,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <strong style={{ fontSize: 13.5 }}>
              {isZh ? '3. 登录 Google Antigravity 账号' : '3. Sign in to Google Antigravity'}
            </strong>
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                padding: '2px 8px',
                borderRadius: 999,
                background: status.authenticated
                  ? 'rgba(34, 197, 94, 0.16)'
                  : 'rgba(245, 158, 11, 0.16)',
                color: status.authenticated ? '#4ade80' : '#fbbf24',
              }}
            >
              {status.authenticated
                ? status.account || (isZh ? '已登录' : 'Signed in')
                : isZh
                  ? '未登录'
                  : 'Not signed in'}
            </span>
          </div>

          {!status.installed ? (
            <div style={{ fontSize: 12, color: 'var(--acp-color-text-muted, #9aa3b2)' }}>
              {isZh ? '请先完成第 2 步安装 agy 客户端。' : 'Complete Step 2 to install agy first.'}
            </div>
          ) : !pendingLogin ? (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => void handleStartLogin()}
                disabled={authBusy}
                style={{
                  height: 34,
                  padding: '0 16px',
                  borderRadius: 6,
                  border: 'none',
                  background: 'var(--acp-color-accent, #3b82f6)',
                  color: '#fff',
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: authBusy ? 'default' : 'pointer',
                }}
              >
                {authBusy
                  ? isZh
                    ? '正在生成登录链接…'
                    : 'Generating login link…'
                  : isZh
                    ? '使用 Google 账号登录'
                    : 'Sign in with Google'}
              </button>
              <button
                type="button"
                onClick={() => void refreshBootstrap()}
                disabled={authBusy}
                style={{
                  height: 34,
                  padding: '0 12px',
                  borderRadius: 6,
                  border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                  background: 'transparent',
                  color: 'var(--acp-color-text-secondary, #c6ccd8)',
                  fontSize: 12.5,
                  cursor: 'pointer',
                }}
              >
                {isZh ? '重新检测状态' : 'Re-check Status'}
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 12.5, color: 'var(--acp-color-text-secondary, #c6ccd8)' }}>
                {isZh
                  ? '① 在新打开的页面中完成 Google 授权（如浏览器拦截弹窗，请点击下方链接）；② 复制页面显示的授权码或完整回调地址，粘贴到下方输入框并提交：'
                  : '1. Complete Google authorization in the opened tab (or click the link below). 2. Paste the authorization code or callback URL here and submit:'}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <a
                  href={pendingLogin.authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    fontSize: 12,
                    color: 'var(--acp-color-accent, #60a5fa)',
                    textDecoration: 'underline',
                  }}
                >
                  {isZh ? '打开 Google 授权页面 ↗' : 'Open Google Sign-In Page ↗'}
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopyAuthUrl()}
                  style={{
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 5,
                    border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                    background: 'var(--acp-color-bg-tertiary, #232834)',
                    color: 'var(--acp-color-text-secondary, #c6ccd8)',
                    fontSize: 11.5,
                    cursor: 'pointer',
                  }}
                >
                  {copiedUrl
                    ? isZh
                      ? '已复制链接'
                      : 'Copied'
                    : isZh
                      ? '复制授权链接'
                      : 'Copy URL'}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={authCode}
                  onChange={(e) => {
                    setAuthCode(e.target.value);
                    setAuthError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && authCode.trim() && !authBusy) {
                      e.preventDefault();
                      void handleSubmitCode();
                    }
                  }}
                  placeholder={
                    isZh
                      ? '粘贴授权码或 https://antigravity.google/oauth-callback?code=...'
                      : 'Paste authorization code or callback URL'
                  }
                  autoFocus
                  style={{
                    flex: 1,
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 6,
                    border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                    background: 'var(--acp-color-bg-secondary, #181b22)',
                    color: 'var(--acp-color-text-primary, #e6e8ee)',
                    fontSize: 12.5,
                    fontFamily: 'var(--acp-font-mono, monospace)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => void handleSubmitCode()}
                  disabled={authBusy || !authCode.trim()}
                  style={{
                    height: 34,
                    padding: '0 14px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--acp-color-accent, #3b82f6)',
                    color: '#fff',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: authBusy || !authCode.trim() ? 'default' : 'pointer',
                    opacity: authBusy || !authCode.trim() ? 0.6 : 1,
                  }}
                >
                  {authBusy
                    ? isZh
                      ? '验证中…'
                      : 'Signing in…'
                    : isZh
                      ? '完成登录'
                      : 'Complete Sign-In'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCancelLogin()}
                  disabled={authBusy}
                  style={{
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 6,
                    border: '1px solid var(--acp-color-border-subtle, #2c313c)',
                    background: 'transparent',
                    color: 'var(--acp-color-text-muted, #9aa3b2)',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  {isZh ? '取消' : 'Cancel'}
                </button>
              </div>
            </div>
          )}

          {authError && (
            <div style={{ fontSize: 12, color: '#f87171' }}>{authError}</div>
          )}
        </section>
      </div>
    </div>
  );
}
