import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopStateSnapshot {
  config: {
    activeTarget: { kind: 'local' } | { kind: 'remote'; profileId: string } | null;
    localService: {
      cwd?: string;
      binaryPath?: string;
      autoStart: boolean;
      isolateSessions: boolean;
    } | null;
    remoteProfiles: Array<{
      id: string;
      name: string;
      url: string;
      authToken?: string;
    }>;
    closeToTray: boolean;
  };
  configPath: string;
  detectedLauncher: {
    source: string;
    displayPath: string;
  } | null;
  localStatus: {
    reachable: boolean;
    authRequired: boolean;
    version?: string;
    commit?: string;
    error?: string;
  } | null;
  remoteStatuses: Record<
    string,
    {
      reachable: boolean;
      authRequired: boolean;
      version?: string;
      commit?: string;
      error?: string;
    }
  >;
  view: 'onboarding' | 'connecting' | 'manage' | 'logs';
  banner: {
    kind: 'info' | 'error' | 'success';
    text: string;
  } | null;
  hasMainWindow: boolean;
}

const api = {
  getState: (): Promise<DesktopStateSnapshot> => ipcRenderer.invoke('desktop:get-state'),
  refreshStatuses: (): Promise<DesktopStateSnapshot> =>
    ipcRenderer.invoke('desktop:refresh-statuses'),
  createOrSaveLocal: (input: {
    cwd?: string;
    binaryPath?: string;
    autoStart: boolean;
    isolateSessions?: boolean;
    connectNow?: boolean;
  }): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:save-local', input),
  connectLocal: (): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:connect-local'),
  stopLocal: (): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:stop-local'),
  restartLocal: (): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:restart-local'),
  deleteLocalConfig: (
    stopFirst: boolean,
  ): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:delete-local', stopFirst),
  saveRemoteProfile: (input: {
    id?: string;
    name: string;
    url: string;
    authToken?: string;
    keepExistingToken?: boolean;
    connectNow?: boolean;
  }): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:save-remote', input),
  connectRemote: (
    profileId: string,
  ): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:connect-remote', profileId),
  deleteRemoteProfile: (
    profileId: string,
  ): Promise<{ ok: boolean; error?: string; state: DesktopStateSnapshot }> =>
    ipcRenderer.invoke('desktop:delete-remote', profileId),
  setCloseToTray: (enabled: boolean): Promise<DesktopStateSnapshot> =>
    ipcRenderer.invoke('desktop:set-close-to-tray', enabled),
  pickDirectory: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('desktop:pick-directory', defaultPath),
  pickBinary: (): Promise<string | null> => ipcRenderer.invoke('desktop:pick-binary'),
  readLogs: (kind: 'web' | 'daemon'): Promise<{ path: string; exists: boolean; content: string }> =>
    ipcRenderer.invoke('desktop:read-logs', kind),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('desktop:open-external', url),
  closeLauncher: (): Promise<void> => ipcRenderer.invoke('desktop:close-launcher'),
  onStateChange: (listener: (state: DesktopStateSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, next: DesktopStateSnapshot) => {
      listener(next);
    };
    ipcRenderer.on('desktop:state-changed', handler);
    return () => {
      ipcRenderer.removeListener('desktop:state-changed', handler);
    };
  },
};

contextBridge.exposeInMainWorld('agyDesktop', api);
