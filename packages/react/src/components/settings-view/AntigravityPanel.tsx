import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  CheckOutlined,
  CloseOutlined,
  CloudDownloadOutlined,
  CodeOutlined,
  CopyOutlined,
  LinkOutlined,
  LoginOutlined,
  LogoutOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import { useI18n } from '../../i18n';
import { AcpContext } from '../../context/AcpContext';
import { usePlatform } from '../../context/PlatformContext';
import type {
  HostAgyBootstrapStatus,
  HostAgyInstallProgress,
  HostAgyWebConfigData,
  HostStatusData,
} from '../../context/PlatformContext';
import styles from './antigravity-panel.module.scss';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function parsePercent(val: string): number {
  const n = Number.parseFloat(val.replace('%', '').trim());
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function formatResetTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function getStringArray(val: unknown): string[] {
  return Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
}

function getAllowRules(settings: Record<string, unknown>): string[] {
  const perms = settings.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return [];
  return getStringArray((perms as Record<string, unknown>).allow);
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; code?: unknown; message?: unknown };
  if (rec.status === 409 || rec.code === 'CONFLICT' || rec.code === 'SETTINGS_CONFLICT') {
    return true;
  }
  const msg = typeof rec.message === 'string' ? rec.message : '';
  return /\b409\b|conflict|revision mismatch|modified externally/i.test(msg);
}

export function AntigravityPanel() {
  const { i18n } = useI18n();
  const isZh = i18n.language?.startsWith('zh');
  const { hostSettings, dialogs, clipboard } = usePlatform();
  const acpCtx = useContext(AcpContext);

  const [bootstrap, setBootstrap] = useState<HostAgyBootstrapStatus | null>(null);
  const [installProgress, setInstallProgress] = useState<HostAgyInstallProgress | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [pendingLogin, setPendingLogin] = useState<{ loginId: string; authUrl: string } | null>(null);
  const [authCodeInput, setAuthCodeInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false);
  const installUnsubRef = useRef<(() => void) | null>(null);

  const [settingsPath, setSettingsPath] = useState('');
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState('{}');
  const [showRawJson, setShowRawJson] = useState(false);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadSucceeded, setLoadSucceeded] = useState(false);
  const [revision, setRevision] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);

  const [status, setStatus] = useState<HostStatusData | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);

  const [newWorkspace, setNewWorkspace] = useState('');
  const [newAllowRule, setNewAllowRule] = useState('');

  const [agyWebCfg, setAgyWebCfg] = useState<HostAgyWebConfigData | null>(null);
  const [proxyInput, setProxyInput] = useState('');
  const [noProxyInput, setNoProxyInput] = useState('');
  const [savingProxy, setSavingProxy] = useState(false);
  const [proxyMessage, setProxyMessage] = useState<string | null>(null);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [proxyNeedsRestart, setProxyNeedsRestart] = useState(false);

  const loadSettingsOnly = useCallback(async () => {
    if (!hostSettings) return;
    setLoadingSettings(true);
    setError(null);
    setConflictError(null);
    setSaveMessage(null);
    try {
      const data = await hostSettings.loadSettings();
      setSettingsPath(data.path);
      setSettings(data.settings);
      setRawJson(JSON.stringify(data.settings, null, 2));
      setRevision(data.revision);
      setLoadSucceeded(true);
    } catch (err) {
      setLoadSucceeded(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSettings(false);
    }
  }, [hostSettings]);

  const loadAll = useCallback(async () => {
    if (!hostSettings) return;
    setLoadingStatus(true);
    const tasks: Promise<unknown>[] = [
      loadSettingsOnly(),
      hostSettings
        .loadStatus()
        .then((st) => setStatus(st))
        .catch(() => {
          // Non-fatal status check
        })
        .finally(() => setLoadingStatus(false)),
    ];
    if (hostSettings.loadBootstrapStatus) {
      tasks.push(
        hostSettings
          .loadBootstrapStatus()
          .then((st) => {
            if (!st) return;
            setBootstrap(st);
            if (st.install && st.install.state !== 'idle') {
              setInstallProgress(st.install);
            }
            if (st.pendingLogin) {
              setPendingLogin({
                loginId: st.pendingLogin.loginId,
                authUrl: st.pendingLogin.authUrl,
              });
            }
          })
          .catch(() => {
            // Non-fatal when running against older servers
          }),
      );
    }
    if (hostSettings.loadAgyWebConfig) {
      tasks.push(
        hostSettings
          .loadAgyWebConfig()
          .then((cfg) => {
            if (!cfg) return;
            setAgyWebCfg(cfg);
            setProxyInput(cfg.config.proxy ?? '');
            setNoProxyInput(cfg.config.noProxy ?? '');
          })
          .catch(() => {
            // Non-fatal when running against a server without /api/agy-web/config
          }),
      );
    }
    await Promise.all(tasks);
  }, [hostSettings, loadSettingsOnly]);

  useEffect(() => {
    return () => {
      installUnsubRef.current?.();
      installUnsubRef.current = null;
    };
  }, []);

  const refreshBootstrap = useCallback(async () => {
    if (!hostSettings?.loadBootstrapStatus) return null;
    try {
      const st = await hostSettings.loadBootstrapStatus();
      if (st) setBootstrap(st);
      return st;
    } catch (err) {
      setBootstrapError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [hostSettings]);

  const handleInstallAgy = useCallback(
    async (force = false) => {
      if (!hostSettings?.installAgy) return;
      setBootstrapError(null);
      installUnsubRef.current?.();
      if (hostSettings.subscribeInstallProgress) {
        installUnsubRef.current = hostSettings.subscribeInstallProgress((p) => {
          setInstallProgress(p);
          if (p.state === 'installed') {
            installUnsubRef.current?.();
            installUnsubRef.current = null;
            void refreshBootstrap().then(() => {
              void acpCtx?.reconnectAgent?.('agy').catch(() => {});
            });
          } else if (p.state === 'error') {
            setBootstrapError(p.error ?? (isZh ? '安装失败' : 'Installation failed'));
            installUnsubRef.current?.();
            installUnsubRef.current = null;
          }
        });
      }
      try {
        const res = await hostSettings.installAgy({ force, wait: false });
        if (res.progress) setInstallProgress(res.progress);
        if (res.progress?.state === 'installed') {
          installUnsubRef.current?.();
          installUnsubRef.current = null;
          await refreshBootstrap();
          await acpCtx?.reconnectAgent?.('agy').catch(() => {});
        }
      } catch (err) {
        setBootstrapError(err instanceof Error ? err.message : String(err));
        installUnsubRef.current?.();
        installUnsubRef.current = null;
      }
    },
    [hostSettings, isZh, refreshBootstrap, acpCtx],
  );

  const handleStartLogin = useCallback(async () => {
    if (!hostSettings?.startAgyLogin) return;
    setAuthBusy(true);
    setBootstrapError(null);
    try {
      const started = await hostSettings.startAgyLogin();
      setPendingLogin(started);
      setAuthCodeInput('');
      if (dialogs?.openLink) {
        dialogs.openLink(started.authUrl);
      } else {
        window.open(started.authUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setBootstrapError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }, [hostSettings, dialogs]);

  const handleSubmitLoginCode = useCallback(async () => {
    if (!hostSettings?.submitAgyLoginCode || !pendingLogin) return;
    const trimmed = authCodeInput.trim();
    if (!trimmed) return;
    setAuthBusy(true);
    setBootstrapError(null);
    try {
      const res = await hostSettings.submitAgyLoginCode(pendingLogin.loginId, trimmed);
      if (!res.ok) {
        setBootstrapError(res.error ?? (isZh ? '登录失败' : 'Sign-in failed'));
        return;
      }
      setPendingLogin(null);
      setAuthCodeInput('');
      await refreshBootstrap();
      await acpCtx?.reconnectAgent?.('agy').catch(() => {});
      void loadAll();
    } catch (err) {
      setBootstrapError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }, [hostSettings, pendingLogin, authCodeInput, isZh, refreshBootstrap, acpCtx, loadAll]);

  const handleCancelLogin = useCallback(async () => {
    await hostSettings?.cancelAgyLogin?.();
    setPendingLogin(null);
    setAuthCodeInput('');
    setBootstrapError(null);
  }, [hostSettings]);

  const handleLogout = useCallback(async () => {
    if (!hostSettings?.logoutAgy) return;
    setAuthBusy(true);
    setBootstrapError(null);
    try {
      await hostSettings.logoutAgy();
      setPendingLogin(null);
      await refreshBootstrap();
    } catch (err) {
      setBootstrapError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  }, [hostSettings, refreshBootstrap]);

  const handleCopyAuthUrl = useCallback(async () => {
    if (!pendingLogin?.authUrl) return;
    try {
      if (clipboard?.writeText) await clipboard.writeText(pendingLogin.authUrl);
      else await navigator.clipboard.writeText(pendingLogin.authUrl);
      setCopiedAuthUrl(true);
      window.setTimeout(() => setCopiedAuthUrl(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }, [pendingLogin, clipboard]);

  const handleSaveProxy = useCallback(
    async (reloadDaemon = false) => {
      if (!hostSettings?.saveAgyWebConfig) return;
      setSavingProxy(true);
      setProxyError(null);
      setProxyMessage(null);
      try {
        const patch = reloadDaemon
          ? { proxy: proxyInput.trim(), noProxy: noProxyInput.trim(), reloadDaemon: true }
          : { proxy: proxyInput.trim(), noProxy: noProxyInput.trim() };
        const saved = await hostSettings.saveAgyWebConfig(patch);
        setAgyWebCfg((prev) => ({
          ...(prev ?? saved),
          ...saved,
        }));
        setProxyInput(saved.config.proxy ?? '');
        setNoProxyInput(saved.config.noProxy ?? '');
        setProxyNeedsRestart(Boolean(saved.daemonRestartRequired));
        setProxyMessage(reloadDaemon ? (isZh ? '已生效' : 'Applied') : (isZh ? '已保存' : 'Saved'));
        if (reloadDaemon) {
          await acpCtx?.reconnectAgent?.('agy').catch(() => {});
        }
      } catch (err) {
        setProxyError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingProxy(false);
      }
    },
    [hostSettings, proxyInput, noProxyInput, isZh, acpCtx],
  );

  const refreshStatus = useCallback(async () => {
    if (!hostSettings) return;
    setLoadingStatus(true);
    setError(null);
    try {
      setStatus(await hostSettings.loadStatus());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingStatus(false);
    }
  }, [hostSettings]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const updateField = useCallback((patch: Record<string, unknown>) => {
    if (!loadSucceeded) return;
    setSaveMessage(null);
    setError(null);
    setConflictError(null);
    setSettings((prev) => ({ ...prev, ...patch }));
  }, [loadSucceeded]);

  useEffect(() => {
    if (!showRawJson) {
      setRawJson(JSON.stringify(settings, null, 2));
    }
  }, [settings, showRawJson]);

  const toggleRawJsonView = useCallback(() => {
    if (!loadSucceeded) return;
    setError(null);
    if (showRawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(isZh ? 'JSON 根节点必须是对象' : 'Root JSON value must be an object');
        }
        setSettings(parsed as Record<string, unknown>);
        setShowRawJson(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else {
      setRawJson(JSON.stringify(settings, null, 2));
      setShowRawJson(true);
    }
  }, [loadSucceeded, showRawJson, rawJson, settings, isZh]);

  const handleSave = useCallback(async () => {
    if (!hostSettings || !loadSucceeded) return;
    setSaving(true);
    setError(null);
    setConflictError(null);
    setSaveMessage(null);
    try {
      let payload = settings;
      if (showRawJson) {
        const parsed = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(isZh ? 'JSON 根节点必须是对象' : 'Root JSON value must be an object');
        }
        payload = parsed as Record<string, unknown>;
      }
      const saved = await hostSettings.saveSettings(payload, revision);
      setSettings(saved.settings);
      setRawJson(JSON.stringify(saved.settings, null, 2));
      setRevision(saved.revision);
      setSaveMessage(isZh ? '已保存' : 'Saved');
    } catch (err) {
      if (isConflictError(err)) {
        setConflictError(
          isZh
            ? '配置文件已被外部（如 agy CLI 或其他标签页）修改，保存已中止以避免覆盖。请重新加载最新配置后再编辑。'
            : 'Settings were modified externally (e.g. by agy CLI or another tab). Save was cancelled to prevent overwriting changes. Reload the latest settings to continue.',
        );
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }, [hostSettings, loadSucceeded, settings, showRawJson, rawJson, revision, isZh]);

  if (!hostSettings) return null;

  const agentMode = typeof settings.agentMode === 'string' ? settings.agentMode : 'default';
  const toolPermission = typeof settings.toolPermission === 'string' ? settings.toolPermission : 'ask';
  const allowNonWorkspaceAccess = settings.allowNonWorkspaceAccess === true;
  const queuedMessages = typeof settings.queuedMessages === 'string' ? settings.queuedMessages : 'queue';
  const model = typeof settings.model === 'string' ? settings.model : '';
  const trustedWorkspaces = getStringArray(settings.trustedWorkspaces);
  const allowRules = getAllowRules(settings);

  const addTrustedWorkspace = () => {
    const trimmed = newWorkspace.trim();
    if (!trimmed || trustedWorkspaces.includes(trimmed)) return;
    updateField({ trustedWorkspaces: [...trustedWorkspaces, trimmed] });
    setNewWorkspace('');
  };

  const removeTrustedWorkspace = (path: string) => {
    updateField({ trustedWorkspaces: trustedWorkspaces.filter((w) => w !== path) });
  };

  const addAllowRule = () => {
    const trimmed = newAllowRule.trim();
    if (!trimmed || allowRules.includes(trimmed)) return;
    const prevPerms =
      settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
        ? (settings.permissions as Record<string, unknown>)
        : {};
    updateField({ permissions: { ...prevPerms, allow: [...allowRules, trimmed] } });
    setNewAllowRule('');
  };

  const removeAllowRule = (rule: string) => {
    const prevPerms =
      settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
        ? (settings.permissions as Record<string, unknown>)
        : {};
    updateField({ permissions: { ...prevPerms, allow: allowRules.filter((r) => r !== rule) } });
  };

  const installingAgy =
    installProgress?.state === 'fetching_manifest' ||
    installProgress?.state === 'downloading' ||
    installProgress?.state === 'verifying';

  return (
    <div className={styles.acpAgyPanel}>
      {/* Account & Client (Zero-CLI Bootstrap + Pure-Web OAuth) */}
      {bootstrap && (
        <section className={styles.acpAgyCard}>
          <div className={styles.acpAgyCardHeader}>
            <div>
              <h3 className={styles.acpAgyCardTitle}>
                {isZh ? 'Antigravity 账号与客户端 (agy)' : 'Antigravity Account & Client (agy)'}
              </h3>
              <div className={styles.acpAgySubtitle}>
                {bootstrap.installed ? bootstrap.agyBin : bootstrap.defaultInstallPath}
              </div>
            </div>
            <div className={styles.acpAgyHeaderActions}>
              <button
                type="button"
                className={styles.acpAgyIconBtn}
                onClick={() => void refreshBootstrap()}
                disabled={authBusy || installingAgy}
              >
                <ReloadOutlined />
                <span>{isZh ? '检测' : 'Check'}</span>
              </button>
              {hostSettings.installAgy && (
                <button
                  type="button"
                  className={bootstrap.installed ? styles.acpAgyIconBtn : styles.acpAgyPrimaryBtn}
                  onClick={() => void handleInstallAgy(bootstrap.installed)}
                  disabled={installingAgy || !bootstrap.platformKey}
                >
                  <CloudDownloadOutlined />
                  <span>
                    {installingAgy
                      ? isZh
                        ? '下载中…'
                        : 'Installing…'
                      : bootstrap.installed
                        ? isZh
                          ? '重新安装'
                          : 'Reinstall'
                        : isZh
                          ? '下载安装 agy'
                          : 'Install agy'}
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className={styles.acpAgyStatusGrid}>
            <div className={styles.acpAgyStatusItem}>
              <span className={styles.acpAgyFieldLabel}>
                {isZh ? '客户端状态' : 'Client Status'}
              </span>
              <div className={styles.acpAgyStatusValue}>
                <span
                  className={`${styles.acpAgyBadge} ${
                    bootstrap.installed ? styles.acpAgyBadgeOk : styles.acpAgyBadgeWarn
                  }`}
                >
                  {bootstrap.installed
                    ? isZh
                      ? '已安装'
                      : 'Installed'
                    : isZh
                      ? '未安装'
                      : 'Not Installed'}
                </span>
                {bootstrap.version && <span>{bootstrap.version}</span>}
              </div>
            </div>

            <div className={styles.acpAgyStatusItem}>
              <span className={styles.acpAgyFieldLabel}>
                {isZh ? 'Google 账号认证' : 'Google Account'}
              </span>
              <div className={styles.acpAgyStatusValue}>
                <span
                  className={`${styles.acpAgyBadge} ${
                    bootstrap.authenticated ? styles.acpAgyBadgeOk : styles.acpAgyBadgeWarn
                  }`}
                >
                  {bootstrap.authenticated
                    ? isZh
                      ? '已登录'
                      : 'Signed In'
                    : isZh
                      ? '未登录'
                      : 'Signed Out'}
                </span>
                {bootstrap.account && <span>{bootstrap.account}</span>}
              </div>
            </div>
          </div>

          {installProgress && installProgress.state !== 'idle' && installProgress.state !== 'installed' && (
            <div className={styles.acpAgyUsageRow}>
              <div className={styles.acpAgyUsageMeta}>
                <span>{installProgress.message || installProgress.state}</span>
                <span className={styles.acpAgyUsagePct}>
                  {installProgress.totalBytes > 0
                    ? `${formatBytes(installProgress.downloadedBytes)} / ${formatBytes(installProgress.totalBytes)} (${installProgress.percent}%)`
                    : `${installProgress.percent}%`}
                </span>
              </div>
              <div className={styles.acpAgyProgressTrack}>
                <div
                  className={styles.acpAgyProgressFill}
                  style={{ width: `${Math.max(4, installProgress.percent)}%` }}
                />
              </div>
            </div>
          )}

          {bootstrapError && (
            <div className={styles.acpAgyError} role="alert">
              <span>{bootstrapError}</span>
            </div>
          )}

          {bootstrap.installed && !pendingLogin && (
            <div className={styles.acpAgyHeaderActions}>
              {!bootstrap.authenticated && hostSettings.startAgyLogin && (
                <button
                  type="button"
                  className={styles.acpAgyPrimaryBtn}
                  onClick={() => void handleStartLogin()}
                  disabled={authBusy}
                >
                  <LoginOutlined />
                  <span>
                    {authBusy
                      ? isZh
                        ? '正在启动登录…'
                        : 'Starting sign-in…'
                      : isZh
                        ? '登录 Google 账号'
                        : 'Sign in with Google'}
                  </span>
                </button>
              )}
              {bootstrap.authenticated && hostSettings.startAgyLogin && (
                <button
                  type="button"
                  className={styles.acpAgyIconBtn}
                  onClick={() => void handleStartLogin()}
                  disabled={authBusy}
                >
                  <LoginOutlined />
                  <span>{isZh ? '切换账号' : 'Switch Account'}</span>
                </button>
              )}
              {bootstrap.authenticated && hostSettings.logoutAgy && (
                <button
                  type="button"
                  className={styles.acpAgyIconBtn}
                  onClick={() => void handleLogout()}
                  disabled={authBusy}
                >
                  <LogoutOutlined />
                  <span>{isZh ? '退出登录' : 'Sign Out'}</span>
                </button>
              )}
            </div>
          )}

          {pendingLogin && (
            <div className={styles.acpAgyAuthBox}>
              <div className={styles.acpAgyMuted}>
                {isZh
                  ? '在浏览器中完成 Google 授权后，粘贴页面给出的授权码或回调 URL：'
                  : 'Complete Google sign-in in the opened tab, then paste the authorization code or callback URL below:'}
              </div>
              <div className={styles.acpAgyHeaderActions}>
                <a
                  href={pendingLogin.authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.acpAgyAuthLink}
                >
                  <LinkOutlined /> {isZh ? '打开 Google 授权页 ↗' : 'Open Google Sign-In ↗'}
                </a>
                <button
                  type="button"
                  className={styles.acpAgyIconBtn}
                  onClick={() => void handleCopyAuthUrl()}
                >
                  <CopyOutlined />
                  <span>{copiedAuthUrl ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制链接' : 'Copy Link')}</span>
                </button>
              </div>
              <div className={styles.acpAgyAddRow}>
                <input
                  type="text"
                  className={styles.acpAgyInput}
                  value={authCodeInput}
                  onChange={(e) => {
                    setAuthCodeInput(e.target.value);
                    setBootstrapError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && authCodeInput.trim() && !authBusy) {
                      e.preventDefault();
                      void handleSubmitLoginCode();
                    }
                  }}
                  placeholder={
                    isZh
                      ? '粘贴授权码或回调 URL (https://antigravity.google/oauth-callback?code=...)'
                      : 'Paste authorization code or callback URL'
                  }
                />
                <button
                  type="button"
                  className={styles.acpAgyPrimaryBtn}
                  onClick={() => void handleSubmitLoginCode()}
                  disabled={authBusy || !authCodeInput.trim()}
                >
                  <CheckOutlined />
                  <span>{authBusy ? (isZh ? '提交中…' : 'Submitting…') : (isZh ? '完成登录' : 'Complete Sign-In')}</span>
                </button>
                <button
                  type="button"
                  className={styles.acpAgyIconBtn}
                  onClick={() => void handleCancelLogin()}
                  disabled={authBusy}
                >
                  <CloseOutlined />
                  <span>{isZh ? '取消' : 'Cancel'}</span>
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Quota & Usage */}
      <section className={styles.acpAgyCard}>
        <div className={styles.acpAgyCardHeader}>
          <div>
            <h3 className={styles.acpAgyCardTitle}>
              {isZh ? '配额与用量 (agy usage)' : 'Quota & Usage (agy usage)'}
            </h3>
          </div>
          <button
            type="button"
            className={styles.acpAgyIconBtn}
            onClick={() => void refreshStatus()}
            disabled={loadingStatus}
            title={isZh ? '刷新状态' : 'Refresh status'}
          >
            <ReloadOutlined spin={loadingStatus} />
            <span>{isZh ? '刷新' : 'Refresh'}</span>
          </button>
        </div>

        {loadingStatus && !status ? (
          <div className={styles.acpAgyMuted}>{isZh ? '加载中…' : 'Loading…'}</div>
        ) : status && status.usage.length > 0 ? (
          <div className={styles.acpAgyUsageList}>
            {status.usage.map((row, idx) => {
              const pct = parsePercent(row.percent);
              return (
                <div key={`${row.model}-${row.metric}-${idx}`} className={styles.acpAgyUsageRow}>
                  <div className={styles.acpAgyUsageMeta}>
                    <span className={styles.acpAgyUsageModel}>{row.model}</span>
                    <span className={styles.acpAgyUsageMetric}>{row.metric}</span>
                    <span className={styles.acpAgyUsagePct}>{row.percent}</span>
                  </div>
                  <div className={styles.acpAgyProgressTrack}>
                    <div className={styles.acpAgyProgressFill} style={{ width: `${pct}%` }} />
                  </div>
                  {row.resetAt && (
                    <div className={styles.acpAgyUsageReset}>
                      {isZh ? '重置时间：' : 'Resets: '}
                      {formatResetTime(row.resetAt)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <pre className={styles.acpAgyPre}>{status?.usageRaw || (isZh ? '暂无配额数据' : 'No usage data')}</pre>
        )}
      </section>

      {/* Core CLI Settings */}
      <section className={styles.acpAgyCard}>
        <div className={styles.acpAgyCardHeader}>
          <div>
            <h3 className={styles.acpAgyCardTitle}>
              {isZh ? 'CLI 核心配置' : 'CLI Settings'}
            </h3>
            {settingsPath && <div className={styles.acpAgySubtitle}>{settingsPath}</div>}
          </div>
          <div className={styles.acpAgyHeaderActions}>
            <button
              type="button"
              className={styles.acpAgyIconBtn}
              onClick={toggleRawJsonView}
              disabled={!loadSucceeded || loadingSettings}
            >
              <CodeOutlined />
              <span>{showRawJson ? (isZh ? '表单视图' : 'Form View') : 'JSON'}</span>
            </button>
            <button
              type="button"
              className={styles.acpAgyPrimaryBtn}
              onClick={() => void handleSave()}
              disabled={saving || loadingSettings || !loadSucceeded}
            >
              {saveMessage ? <CheckOutlined /> : <SaveOutlined />}
              <span>{saving ? (isZh ? '保存中…' : 'Saving…') : (saveMessage || (isZh ? '保存配置' : 'Save'))}</span>
            </button>
          </div>
        </div>

        {conflictError && (
          <div className={styles.acpAgyWarning} role="alert">
            <span>{conflictError}</span>
            <button
              type="button"
              className={styles.acpAgyIconBtn}
              onClick={() => void loadSettingsOnly()}
              disabled={loadingSettings}
            >
              <ReloadOutlined spin={loadingSettings} />
              <span>{isZh ? '重新加载' : 'Reload'}</span>
            </button>
          </div>
        )}

        {error && (
          <div className={styles.acpAgyError} role="alert">
            <span>{error}</span>
            {!loadSucceeded && !loadingSettings && (
              <button
                type="button"
                className={styles.acpAgyIconBtn}
                onClick={() => void loadSettingsOnly()}
              >
                <ReloadOutlined />
                <span>{isZh ? '重试' : 'Retry'}</span>
              </button>
            )}
          </div>
        )}

        {loadingSettings ? (
          <div className={styles.acpAgyMuted}>{isZh ? '读取配置中…' : 'Loading settings…'}</div>
        ) : !loadSucceeded ? (
          <div className={styles.acpAgyMuted}>
            {isZh
              ? '未能加载配置文件，编辑与保存已禁用以防覆盖现有配置。'
              : 'Failed to load settings. Editing and saving are disabled to protect settings.json.'}
          </div>
        ) : showRawJson ? (
          <textarea
            className={styles.acpAgyJsonEditor}
            value={rawJson}
            onChange={(e) => {
              setRawJson(e.target.value);
              setSaveMessage(null);
            }}
            spellCheck={false}
          />
        ) : (
          <div className={styles.acpAgyForm}>
            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>{isZh ? '默认模型 (model)' : 'Default Model'}</span>
              {status?.models && status.models.length > 0 ? (() => {
                const matched = status.models.find((m) => m.name === model || m.id === model);
                const selectVal = matched ? matched.name : model;
                return (
                <select
                  className={styles.acpAgySelect}
                  value={selectVal}
                  onChange={(e) => updateField({ model: e.target.value })}
                >
                  {model && !matched && (
                    <option value={model}>{model}</option>
                  )}
                  {status.models.map((m) => (
                    <option key={m.id} value={m.name}>
                      {m.name} ({m.id})
                    </option>
                  ))}
                </select>
                );
              })() : (
                <input
                  type="text"
                  className={styles.acpAgyInput}
                  value={model}
                  onChange={(e) => updateField({ model: e.target.value })}
                  placeholder="Gemini 4 Neon (High)"
                />
              )}
            </label>

            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>{isZh ? '默认执行模式 (agentMode)' : 'Agent Mode'}</span>
              <select
                className={styles.acpAgySelect}
                value={agentMode}
                onChange={(e) => updateField({ agentMode: e.target.value })}
              >
                <option value="default">default</option>
                <option value="accept-edits">accept-edits</option>
                <option value="auto">auto</option>
                <option value="plan">plan</option>
              </select>
            </label>

            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>{isZh ? '工具权限策略 (toolPermission)' : 'Tool Permission'}</span>
              <select
                className={styles.acpAgySelect}
                value={toolPermission}
                onChange={(e) => updateField({ toolPermission: e.target.value })}
              >
                <option value="ask">ask</option>
                <option value="always-proceed">always-proceed</option>
              </select>
            </label>

            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>{isZh ? '排队消息策略 (queuedMessages)' : 'Queued Messages'}</span>
              <select
                className={styles.acpAgySelect}
                value={queuedMessages}
                onChange={(e) => updateField({ queuedMessages: e.target.value })}
              >
                <option value="queue">queue</option>
                <option value="send-immediately">send-immediately</option>
              </select>
            </label>

            <label className={styles.acpAgyCheckboxRow}>
              <input
                type="checkbox"
                checked={allowNonWorkspaceAccess}
                onChange={(e) => updateField({ allowNonWorkspaceAccess: e.target.checked })}
              />
              <span>{isZh ? '允许访问工作区外文件 (allowNonWorkspaceAccess)' : 'Allow non-workspace access'}</span>
            </label>

            {/* Trusted Workspaces */}
            <div className={styles.acpAgyListBlock}>
              <div className={styles.acpAgyFieldLabel}>
                {isZh ? '受信任工作区 (trustedWorkspaces)' : 'Trusted Workspaces'}
              </div>
              <div className={styles.acpAgyChips}>
                {trustedWorkspaces.map((dir) => (
                  <span key={dir} className={styles.acpAgyChip}>
                    <span>{dir}</span>
                    <button
                      type="button"
                      className={styles.acpAgyChipRemove}
                      onClick={() => removeTrustedWorkspace(dir)}
                      aria-label={`Remove ${dir}`}
                    >
                      <CloseOutlined />
                    </button>
                  </span>
                ))}
              </div>
              <div className={styles.acpAgyAddRow}>
                <input
                  type="text"
                  className={styles.acpAgyInput}
                  value={newWorkspace}
                  onChange={(e) => setNewWorkspace(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addTrustedWorkspace();
                    }
                  }}
                  placeholder={isZh ? '输入目录路径，如 /path/to/workspace' : '/path/to/workspace'}
                />
                <button type="button" className={styles.acpAgyIconBtn} onClick={addTrustedWorkspace}>
                  <PlusOutlined />
                  <span>{isZh ? '添加' : 'Add'}</span>
                </button>
              </div>
            </div>

            {/* Permission Allow Rules */}
            <div className={styles.acpAgyListBlock}>
              <div className={styles.acpAgyFieldLabel}>
                {isZh ? '权限放行规则 (permissions.allow)' : 'Allowed Permission Rules'}
              </div>
              <div className={styles.acpAgyChips}>
                {allowRules.map((rule) => (
                  <span key={rule} className={styles.acpAgyChip}>
                    <span>{rule}</span>
                    <button
                      type="button"
                      className={styles.acpAgyChipRemove}
                      onClick={() => removeAllowRule(rule)}
                      aria-label={`Remove ${rule}`}
                    >
                      <CloseOutlined />
                    </button>
                  </span>
                ))}
              </div>
              <div className={styles.acpAgyAddRow}>
                <input
                  type="text"
                  className={styles.acpAgyInput}
                  value={newAllowRule}
                  onChange={(e) => setNewAllowRule(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addAllowRule();
                    }
                  }}
                  placeholder="command(git status)"
                />
                <button type="button" className={styles.acpAgyIconBtn} onClick={addAllowRule}>
                  <PlusOutlined />
                  <span>{isZh ? '添加' : 'Add'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* AGY Web Outbound Proxy Config (independent from agy settings.json) */}
      {agyWebCfg && (
        <section className={styles.acpAgyCard}>
          <div className={styles.acpAgyCardHeader}>
            <div>
              <h3 className={styles.acpAgyCardTitle}>
                {isZh ? 'AGY Web 代理配置' : 'AGY Web Outbound Proxy'}
              </h3>
              {agyWebCfg.path && <div className={styles.acpAgySubtitle}>{agyWebCfg.path}</div>}
            </div>
            <div className={styles.acpAgyHeaderActions}>
              <button
                type="button"
                className={styles.acpAgyIconBtn}
                onClick={() => void handleSaveProxy(false)}
                disabled={savingProxy || !hostSettings.saveAgyWebConfig}
              >
                {proxyMessage && proxyNeedsRestart ? <CheckOutlined /> : <SaveOutlined />}
                <span>
                  {savingProxy
                    ? isZh
                      ? '保存中…'
                      : 'Saving…'
                    : isZh
                      ? '保存代理'
                      : 'Save Proxy'}
                </span>
              </button>
              <button
                type="button"
                className={styles.acpAgyPrimaryBtn}
                onClick={() => void handleSaveProxy(true)}
                disabled={savingProxy || !hostSettings.saveAgyWebConfig}
              >
                {proxyMessage && !proxyNeedsRestart ? <CheckOutlined /> : <ReloadOutlined />}
                <span>
                  {savingProxy
                    ? isZh
                      ? '应用中…'
                      : 'Applying…'
                    : proxyMessage && !proxyNeedsRestart
                      ? proxyMessage
                      : isZh
                        ? '保存并生效'
                        : 'Apply Now'}
                </span>
              </button>
            </div>
          </div>

          {proxyError && (
            <div className={styles.acpAgyError} role="alert">
              <span>{proxyError}</span>
            </div>
          )}

          {proxyNeedsRestart && (
            <div className={styles.acpAgyWarning} role="status">
              <span>
                {isZh
                  ? '代理配置已写入配置文件。agy usage / status 将立即使用新代理；已在运行的 agy acp 会话需执行 agy-web restart --all 重启守护进程后生效。'
                  : 'Proxy saved. agy usage/status will use it immediately; restart the daemon (agy-web restart --all) to apply to running agy acp sessions.'}
              </span>
            </div>
          )}

          <div className={styles.acpAgyForm}>
            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>
                {isZh ? '代理地址 (proxy)' : 'Proxy URL'}
              </span>
              <input
                type="text"
                className={styles.acpAgyInput}
                value={proxyInput}
                onChange={(e) => {
                  setProxyInput(e.target.value);
                  setProxyMessage(null);
                  setProxyError(null);
                }}
                placeholder="http://127.0.0.1:7890  |  socks5://127.0.0.1:1080"
              />
            </label>

            <label className={styles.acpAgyField}>
              <span className={styles.acpAgyFieldLabel}>
                {isZh ? '直连列表 (noProxy)' : 'No Proxy'}
              </span>
              <input
                type="text"
                className={styles.acpAgyInput}
                value={noProxyInput}
                onChange={(e) => {
                  setNoProxyInput(e.target.value);
                  setProxyMessage(null);
                  setProxyError(null);
                }}
                placeholder="127.0.0.1,localhost,::1,.internal"
              />
            </label>

            <div className={styles.acpAgyMuted}>
              {isZh ? '当前生效代理：' : 'Effective proxy: '}
              <code>{agyWebCfg.effectiveProxy || (isZh ? '无（直连）' : 'none (direct)')}</code>
              {agyWebCfg.proxySource && agyWebCfg.proxySource !== 'none'
                ? ` (${agyWebCfg.proxySource})`
                : ''}
              {agyWebCfg.daemonProxy && agyWebCfg.daemonProxy !== agyWebCfg.effectiveProxy
                ? isZh
                  ? ` · 当前守护进程使用：${agyWebCfg.daemonProxy}`
                  : ` · daemon active: ${agyWebCfg.daemonProxy}`
                : ''}
              {isZh
                ? '。本地回环地址（127.0.0.1 / localhost / ::1）始终自动直连。'
                : '. Loopback addresses (127.0.0.1, localhost, ::1) are always bypassed automatically.'}
            </div>

            {agyWebCfg.build && (
              <div className={styles.acpAgyMuted}>
                {isZh ? 'AGY Web 构建版本：' : 'AGY Web build: '}
                <code>
                  v{agyWebCfg.build.version} ({agyWebCfg.build.commit}
                  {agyWebCfg.build.buildDate
                    ? ` · ${agyWebCfg.build.buildDate.slice(0, 10)}`
                    : agyWebCfg.build.compiled === false
                      ? ' · source'
                      : ''}
                  )
                </code>
                {agyWebCfg.build.platform ? ` · ${agyWebCfg.build.platform}` : ''}
                {agyWebCfg.daemonMode ? ` · ${agyWebCfg.daemonMode}` : ''}
                {agyWebCfg.daemonBuild?.commit &&
                agyWebCfg.daemonBuild.commit !== agyWebCfg.build.commit
                  ? isZh
                    ? ` · daemon: v${agyWebCfg.daemonBuild.version ?? '?'} (${agyWebCfg.daemonBuild.commit})`
                    : ` · daemon: v${agyWebCfg.daemonBuild.version ?? '?'} (${agyWebCfg.daemonBuild.commit})`
                  : ''}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Plugins & MCP */}
      <section className={styles.acpAgyCard}>
        <div className={styles.acpAgyCardHeader}>
          <h3 className={styles.acpAgyCardTitle}>
            {isZh ? '插件与 MCP 状态' : 'Plugins & MCP'}
          </h3>
        </div>
        <div className={styles.acpAgySubBlock}>
          <div className={styles.acpAgyFieldLabel}>Plugins (agy plugin list)</div>
          <pre className={styles.acpAgyPre}>{status?.plugins || (isZh ? '无数据' : 'No data')}</pre>
        </div>
        <div className={styles.acpAgySubBlock}>
          <div className={styles.acpAgyFieldLabel}>MCP Servers (agy mcp list)</div>
          <pre className={styles.acpAgyPre}>{status?.mcp || (isZh ? '无数据' : 'No data')}</pre>
        </div>
      </section>
    </div>
  );
}
