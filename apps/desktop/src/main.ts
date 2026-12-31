import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  ipcMain,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  createDefaultLocalServiceConfig,
  getDefaultDesktopConfigPath,
  loadDesktopConfig,
  normalizeServerUrl,
  updateDesktopConfig,
  type DesktopConfig,
  type RemoteProfile,
} from './configStore';
import {
  ensureLocalBackendRunning,
  probeOwnedLocalStatus,
  probeServerHealth,
  readLocalLogTail,
  resolveAgyWebLauncher,
  stopLocalBackend,
  type HealthProbeResult,
  type ResolveLauncherOptions,
} from './localBackend';

type LauncherView = 'onboarding' | 'connecting' | 'manage' | 'logs';
type BannerState = { kind: 'info' | 'error' | 'success'; text: string } | null;

const AUTH_COOKIE_NAME = 'agy_web_token';
const LAUNCHER_HTML_PATH = join(__dirname, 'launcher', 'index.html');
const LAUNCHER_FILE_URL = pathToFileURL(LAUNCHER_HTML_PATH).toString();
const ICON_PATH = join(__dirname, '..', 'assets', 'icon.png');

let configPath = '';
let configDir = '';
let config: DesktopConfig = {
  activeTarget: null,
  localService: null,
  remoteProfiles: [],
  closeToTray: true,
};
let localStatus: HealthProbeResult | null = null;
const remoteStatuses = new Map<string, HealthProbeResult>();
let currentView: LauncherView = 'onboarding';
let currentBanner: BannerState = null;
let currentOrigin: string | null = null;
let isQuitting = false;

let mainWindow: BrowserWindow | null = null;
let launcherWindow: BrowserWindow | null = null;
let tray: Tray | null = null;

function getResolveOpts(): ResolveLauncherOptions {
  const repoRoot = app.isPackaged ? undefined : resolve(__dirname, '..', '..', '..');
  return {
    resourcesPath: process.resourcesPath,
    repoRoot,
  };
}

function getAppIcon(): Electron.NativeImage {
  if (existsSync(ICON_PATH)) {
    return nativeImage.createFromPath(ICON_PATH);
  }
  return nativeImage.createEmpty();
}

function getActiveLabel(): string {
  if (!config.activeTarget) return '未选择连接';
  if (config.activeTarget.kind === 'local' && config.localService) {
    return '本地工作环境';
  }
  if (config.activeTarget.kind === 'remote') {
    const targetId = config.activeTarget.profileId;
    const profile = config.remoteProfiles.find((p) => p.id === targetId);
    return profile ? `远程 · ${profile.name}` : '远程服务';
  }
  return '未选择连接';
}

function buildStateSnapshot() {
  const detected = resolveAgyWebLauncher({
    ...getResolveOpts(),
    explicitBinaryPath: config.localService?.binaryPath,
  });
  return {
    config: {
      ...config,
      remoteProfiles: config.remoteProfiles.map((p) => ({
        id: p.id,
        name: p.name,
        url: p.url,
        ...(p.authToken ? { authToken: '••••••••' } : {}),
      })),
    },
    configPath,
    detectedLauncher: detected
      ? { source: detected.source, displayPath: detected.displayPath }
      : null,
    localStatus,
    remoteStatuses: Object.fromEntries(remoteStatuses.entries()),
    view: currentView,
    banner: currentBanner,
    hasMainWindow: Boolean(mainWindow && !mainWindow.isDestroyed()),
  };
}

function broadcastState(): void {
  refreshTrayMenu();
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('desktop:state-changed', buildStateSnapshot());
  }
}

function normalizeFileUrl(url: string): string {
  return process.platform === 'win32' ? url.toLowerCase() : url;
}

function assertLauncherSender(event: IpcMainInvokeEvent): void {
  const senderUrl = event.senderFrame?.url ?? '';
  if (
    !launcherWindow ||
    launcherWindow.isDestroyed() ||
    event.sender !== launcherWindow.webContents ||
    normalizeFileUrl(senderUrl) !== normalizeFileUrl(LAUNCHER_FILE_URL)
  ) {
    throw new Error('Unauthorized IPC caller');
  }
}

async function applyAuthCookie(targetUrl: string, token?: string): Promise<void> {
  if (!token?.trim()) return;
  try {
    const parsed = new URL(targetUrl);
    await session.defaultSession.cookies.set({
      url: parsed.origin,
      name: AUTH_COOKIE_NAME,
      value: token.trim(),
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: parsed.protocol === 'https:',
      expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    });
  } catch (err) {
    console.warn('[agy-desktop] failed to set auth cookie:', err);
  }
}

async function refreshAllStatuses(): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if (config.localService) {
    tasks.push(
      probeOwnedLocalStatus(configDir).then((res) => {
        localStatus = res;
      }),
    );
  } else {
    localStatus = null;
  }

  const validIds = new Set(config.remoteProfiles.map((p) => p.id));
  for (const id of remoteStatuses.keys()) {
    if (!validIds.has(id)) remoteStatuses.delete(id);
  }

  for (const profile of config.remoteProfiles) {
    tasks.push(
      probeServerHealth(profile.url, {
        authToken: profile.authToken,
        timeoutMs: 2000,
      }).then((res) => {
        remoteStatuses.set(profile.id, res);
      }),
    );
  }

  await Promise.allSettled(tasks);
}

function buildAppMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'AGY Web',
      submenu: [
        {
          label: '连接管理 / 切换服务器…',
          accelerator: 'CmdOrCtrl+Shift+K',
          click: () => {
            openLauncherWindow('manage', null);
          },
        },
        ...(config.localService
          ? [
              {
                label: '查看本地日志',
                click: () => openLauncherWindow('logs', null),
              },
              {
                label: '重启本地环境',
                click: () => {
                  void handleRestartLocal();
                },
              },
            ]
          : []),
        { type: 'separator' as const },
        {
          label: '重新加载页面',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.reload();
            }
          },
        },
        {
          label: '开发者工具',
          accelerator: 'CmdOrCtrl+Shift+I',
          click: () => {
            const target = BrowserWindow.getFocusedWindow();
            target?.webContents.toggleDevTools();
          },
        },
        { type: 'separator' as const },
        {
          label: '退出（保持后台运行）',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: `当前：${getActiveLabel()}`, enabled: false },
    { type: 'separator' },
    {
      label: '打开主窗口',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        } else {
          openLauncherWindow(config.activeTarget ? 'manage' : 'onboarding', null);
        }
      },
    },
    {
      label: '连接管理 / 切换服务器…',
      click: () => openLauncherWindow('manage', null),
    },
  ];

  if (config.localService) {
    items.push(
      { type: 'separator' },
      {
        label: '重启本地环境',
        click: () => void handleRestartLocal(),
      },
      {
        label: '停止本地环境',
        click: () => void handleStopLocal(),
      },
      {
        label: '查看本地日志',
        click: () => openLauncherWindow('logs', null),
      },
    );
  }

  items.push(
    { type: 'separator' },
    {
      label: '关闭窗口时最小化到托盘',
      type: 'checkbox',
      checked: config.closeToTray,
      click: (menuItem) => {
        void updateDesktopConfig(
          (cur) => ({ ...cur, closeToTray: menuItem.checked }),
          configPath,
        ).then((saved) => {
          config = saved;
          refreshTrayMenu();
        });
      },
    },
    {
      label: '退出（保持后台运行）',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  );

  if (config.localService) {
    items.push({
      label: '退出并停止本地环境',
      click: async () => {
        await stopLocalBackend(configDir, true);
        isQuitting = true;
        app.quit();
      },
    });
  }

  tray.setToolTip(`AGY Web — ${getActiveLabel()}`);
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function ensureTray(): void {
  if (tray) return;
  const icon = getAppIcon();
  const trayIcon =
    !icon.isEmpty() && process.platform === 'win32'
      ? icon.resize({ width: 16, height: 16 })
      : icon;
  try {
    tray = new Tray(trayIcon);
    tray.on('double-click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      } else {
        openLauncherWindow(config.activeTarget ? 'manage' : 'onboarding', null);
      }
    });
    refreshTrayMenu();
  } catch (err) {
    console.warn('[agy-desktop] tray unavailable:', err);
    tray = null;
  }
}

function openLauncherWindow(view: LauncherView, banner: BannerState): void {
  currentView = view;
  currentBanner = banner;
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.show();
    launcherWindow.focus();
    broadcastState();
    return;
  }

  launcherWindow = new BrowserWindow({
    width: 780,
    height: 620,
    minWidth: 640,
    minHeight: 500,
    title: 'AGY Web — 连接与服务',
    backgroundColor: '#0f1218',
    icon: getAppIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  launcherWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  launcherWindow.on('closed', () => {
    launcherWindow = null;
    if (!isQuitting && (!mainWindow || mainWindow.isDestroyed())) {
      app.quit();
    }
  });

  void launcherWindow.loadFile(LAUNCHER_HTML_PATH);
}

function openMainWindow(targetUrl: string): void {
  const normalizedTarget = targetUrl.replace(/\/+$/, '') + '/';
  let parsedOrigin: string | null = null;
  try {
    parsedOrigin = new URL(normalizedTarget).origin;
  } catch {
    parsedOrigin = null;
  }
  currentOrigin = parsedOrigin;

  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = new BrowserWindow({
      width: 1360,
      height: 880,
      minWidth: 880,
      minHeight: 600,
      title: 'AGY Web',
      backgroundColor: '#111318',
      icon: getAppIcon(),
      webPreferences: {
        // Never attach privileged preload scripts to remote or web origins.
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          if (currentOrigin && parsed.origin === currentOrigin) {
            return { action: 'allow' };
          }
          void shell.openExternal(url);
        }
      } catch {
        // Ignore malformed URLs
      }
      return { action: 'deny' };
    });

    mainWindow.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return;
        openLauncherWindow('manage', {
          kind: 'error',
          text: `无法加载页面 ${validatedURL}：${errorDescription} (${errorCode})`,
        });
      },
    );

    mainWindow.on('close', (event) => {
      if (!isQuitting && config.closeToTray && tray) {
        event.preventDefault();
        mainWindow?.hide();
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
      currentOrigin = null;
      if (!isQuitting && (!launcherWindow || launcherWindow.isDestroyed())) {
        app.quit();
      }
    });
  }

  void mainWindow.loadURL(normalizedTarget);
  mainWindow.show();
  mainWindow.focus();

  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.close();
  }
  buildAppMenu();
  refreshTrayMenu();
}

async function connectLocalFlow(): Promise<{ ok: boolean; error?: string }> {
  if (!config.localService) {
    openLauncherWindow('onboarding', { kind: 'error', text: '尚未启用本地工作环境。' });
    return { ok: false, error: '尚未启用本地工作环境。' };
  }
  const cfg = config.localService;
  currentView = 'connecting';
  currentBanner = { kind: 'info', text: '正在检查本地私有后台状态…' };
  broadcastState();

  const existing = await probeOwnedLocalStatus(configDir);
  localStatus = existing;

  if (!existing.reachable && !cfg.autoStart) {
    currentView = 'manage';
    currentBanner = { kind: 'error', text: '本地环境未运行，且已关闭自动拉起。' };
    broadcastState();
    return { ok: false, error: currentBanner.text };
  }

  if (!existing.reachable) {
    currentBanner = { kind: 'info', text: '正在自动分配空闲端口并启动本地私有后台…' };
    broadcastState();
  }

  const ensured = await ensureLocalBackendRunning(cfg, configDir, getResolveOpts());
  if (!ensured.ok || !ensured.record || !ensured.url) {
    currentView = 'manage';
    const errText = ensured.error ?? '启动本地工作环境失败';
    currentBanner = { kind: 'error', text: `启动本地工作环境失败：${errText}` };
    localStatus = { reachable: false, authRequired: false, error: errText };
    broadcastState();
    return { ok: false, error: errText };
  }

  localStatus = await probeOwnedLocalStatus(configDir);
  config = await updateDesktopConfig(
    (cur) => ({ ...cur, activeTarget: { kind: 'local' } }),
    configPath,
  );
  await applyAuthCookie(ensured.url, ensured.record.authToken);
  openMainWindow(ensured.url);
  return { ok: true };
}

async function connectRemoteFlow(profileId: string): Promise<{ ok: boolean; error?: string }> {
  const profile = config.remoteProfiles.find((p) => p.id === profileId);
  if (!profile) {
    const err = '未找到指定的远程服务器配置。';
    openLauncherWindow('manage', { kind: 'error', text: err });
    return { ok: false, error: err };
  }

  currentView = 'connecting';
  currentBanner = { kind: 'info', text: `正在连接远程服务器 ${profile.name} (${profile.url})…` };
  broadcastState();

  const health = await probeServerHealth(profile.url, {
    authToken: profile.authToken,
    timeoutMs: 4000,
  });
  remoteStatuses.set(profile.id, health);

  if (!health.reachable) {
    currentView = 'manage';
    const errText = `无法连接远程服务器 ${profile.name}：${health.error ?? '连接失败'}`;
    currentBanner = { kind: 'error', text: errText };
    broadcastState();
    return { ok: false, error: errText };
  }

  config = await updateDesktopConfig(
    (cur) => ({ ...cur, activeTarget: { kind: 'remote', profileId: profile.id } }),
    configPath,
  );
  await applyAuthCookie(profile.url, profile.authToken);
  openMainWindow(profile.url);
  return { ok: true };
}

async function handleStopLocal(): Promise<{ ok: boolean; error?: string }> {
  await stopLocalBackend(configDir, true);
  await refreshAllStatuses();
  currentBanner = { kind: 'success', text: '已停止本地私有后台。' };
  broadcastState();
  return { ok: true };
}

async function handleRestartLocal(): Promise<{ ok: boolean; error?: string }> {
  if (!config.localService) return { ok: false, error: '尚未启用本地工作环境。' };
  await stopLocalBackend(configDir, true);
  return connectLocalFlow();
}

function registerIpcHandlers(): void {
  ipcMain.handle('desktop:get-state', (event) => {
    assertLauncherSender(event);
    return buildStateSnapshot();
  });

  ipcMain.handle('desktop:refresh-statuses', async (event) => {
    assertLauncherSender(event);
    await refreshAllStatuses();
    return buildStateSnapshot();
  });

  ipcMain.handle(
    'desktop:save-local',
    async (
      event,
      input: {
        cwd?: string;
        binaryPath?: string;
        autoStart?: boolean;
        isolateSessions?: boolean;
        connectNow?: boolean;
      },
    ) => {
      assertLauncherSender(event);
      try {
        const localService = createDefaultLocalServiceConfig({
          cwd: input.cwd?.trim() || undefined,
          binaryPath: input.binaryPath?.trim() || undefined,
          autoStart: input.autoStart !== false,
          isolateSessions: input.isolateSessions !== false,
        });
        config = await updateDesktopConfig(
          (cur) => ({
            ...cur,
            localService,
            activeTarget: input.connectNow ? { kind: 'local' } : cur.activeTarget,
          }),
          configPath,
        );
        buildAppMenu();
        refreshTrayMenu();
        if (input.connectNow) {
          const res = await connectLocalFlow();
          return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
        }
        await refreshAllStatuses();
        currentBanner = { kind: 'success', text: '本地工作环境配置已保存。' };
        broadcastState();
        return { ok: true, state: buildStateSnapshot() };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        currentBanner = { kind: 'error', text: msg };
        broadcastState();
        return { ok: false, error: msg, state: buildStateSnapshot() };
      }
    },
  );

  ipcMain.handle('desktop:connect-local', async (event) => {
    assertLauncherSender(event);
    const res = await connectLocalFlow();
    return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
  });

  ipcMain.handle('desktop:stop-local', async (event) => {
    assertLauncherSender(event);
    const res = await handleStopLocal();
    return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
  });

  ipcMain.handle('desktop:restart-local', async (event) => {
    assertLauncherSender(event);
    const res = await handleRestartLocal();
    return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
  });

  ipcMain.handle('desktop:delete-local', async (event, stopFirst: boolean) => {
    assertLauncherSender(event);
    if (stopFirst) {
      await stopLocalBackend(configDir, true);
    }
    config = await updateDesktopConfig(
      (cur) => ({
        ...cur,
        localService: null,
        activeTarget: cur.activeTarget?.kind === 'local' ? null : cur.activeTarget,
      }),
      configPath,
    );
    localStatus = null;
    currentBanner = { kind: 'success', text: '已移除本地环境记录。' };
    buildAppMenu();
    refreshTrayMenu();
    broadcastState();
    return { ok: true, state: buildStateSnapshot() };
  });

  ipcMain.handle(
    'desktop:save-remote',
    async (
      event,
      input: {
        id?: string;
        name?: string;
        url?: string;
        authToken?: string;
        keepExistingToken?: boolean;
        connectNow?: boolean;
      },
    ) => {
      assertLauncherSender(event);
      try {
        const url = normalizeServerUrl(input.url ?? '');
        const id = input.id?.trim() || randomUUID();
        const existing = config.remoteProfiles.find((p) => p.id === id);
        const token = input.keepExistingToken
          ? existing?.authToken
          : input.authToken?.trim() || undefined;
        const profile: RemoteProfile = {
          id,
          name: input.name?.trim() || new URL(url).host,
          url,
          ...(token ? { authToken: token } : {}),
        };
        config = await updateDesktopConfig((cur) => {
          const others = cur.remoteProfiles.filter((p) => p.id !== id);
          return {
            ...cur,
            remoteProfiles: [...others, profile],
            activeTarget: input.connectNow ? { kind: 'remote', profileId: id } : cur.activeTarget,
          };
        }, configPath);
        refreshTrayMenu();
        if (input.connectNow) {
          const res = await connectRemoteFlow(id);
          return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
        }
        await refreshAllStatuses();
        currentBanner = { kind: 'success', text: `已保存远程服务器 ${profile.name}。` };
        broadcastState();
        return { ok: true, state: buildStateSnapshot() };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        currentBanner = { kind: 'error', text: msg };
        broadcastState();
        return { ok: false, error: msg, state: buildStateSnapshot() };
      }
    },
  );

  ipcMain.handle('desktop:connect-remote', async (event, profileId: string) => {
    assertLauncherSender(event);
    const res = await connectRemoteFlow(profileId);
    return { ok: res.ok, error: res.error, state: buildStateSnapshot() };
  });

  ipcMain.handle('desktop:delete-remote', async (event, profileId: string) => {
    assertLauncherSender(event);
    config = await updateDesktopConfig(
      (cur) => ({
        ...cur,
        remoteProfiles: cur.remoteProfiles.filter((p) => p.id !== profileId),
        activeTarget:
          cur.activeTarget?.kind === 'remote' && cur.activeTarget.profileId === profileId
            ? null
            : cur.activeTarget,
      }),
      configPath,
    );
    remoteStatuses.delete(profileId);
    currentBanner = { kind: 'success', text: '已删除远程服务器配置。' };
    refreshTrayMenu();
    broadcastState();
    return { ok: true, state: buildStateSnapshot() };
  });

  ipcMain.handle('desktop:set-close-to-tray', async (event, enabled: boolean) => {
    assertLauncherSender(event);
    config = await updateDesktopConfig(
      (cur) => ({ ...cur, closeToTray: Boolean(enabled) }),
      configPath,
    );
    refreshTrayMenu();
    return buildStateSnapshot();
  });

  ipcMain.handle('desktop:pick-directory', async (event, defaultPath?: string) => {
    assertLauncherSender(event);
    const res = await dialog.showOpenDialog(launcherWindow!, {
      properties: ['openDirectory'],
      ...(defaultPath ? { defaultPath } : {}),
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle('desktop:pick-binary', async (event) => {
    assertLauncherSender(event);
    const res = await dialog.showOpenDialog(launcherWindow!, {
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: 'AGY Web Executable', extensions: ['exe', 'cmd'] }]
          : [{ name: 'All Files', extensions: ['*'] }],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle('desktop:read-logs', async (event, kind: 'web' | 'daemon') => {
    assertLauncherSender(event);
    return readLocalLogTail(configDir, kind === 'daemon' ? 'daemon' : 'web', 150);
  });

  ipcMain.handle('desktop:open-external', async (event, url: string) => {
    assertLauncherSender(event);
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('desktop:close-launcher', (event) => {
    assertLauncherSender(event);
    launcherWindow?.close();
  });
}

async function boot(): Promise<void> {
  configPath = getDefaultDesktopConfigPath();
  configDir = dirname(configPath);
  config = await loadDesktopConfig(configPath);
  buildAppMenu();
  ensureTray();
  registerIpcHandlers();

  if (!config.activeTarget) {
    await refreshAllStatuses();
    openLauncherWindow(
      config.localService || config.remoteProfiles.length > 0 ? 'manage' : 'onboarding',
      null,
    );
    return;
  }

  openLauncherWindow('connecting', { kind: 'info', text: '正在初始化连接…' });
  if (config.activeTarget.kind === 'local') {
    await connectLocalFlow();
  } else {
    await connectRemoteFlow(config.activeTarget.profileId);
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win =
      mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : launcherWindow && !launcherWindow.isDestroyed()
          ? launcherWindow
          : null;
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('window-all-closed', () => {
    if (!isQuitting && config.closeToTray && tray) return;
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.whenReady().then(() => {
    void boot();
  });
}
