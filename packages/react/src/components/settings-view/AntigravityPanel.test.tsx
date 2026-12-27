import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PlatformContext } from '../../context/PlatformContext';
import type { Platform, PlatformHostSettings } from '../../context/PlatformContext';
import { AntigravityPanel } from './AntigravityPanel';

function renderPanel(hostSettings: PlatformHostSettings) {
  const platform: Platform = {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    hostSettings,
  };
  return render(
    <PlatformContext.Provider value={platform}>
      <AntigravityPanel />
    </PlatformContext.Provider>,
  );
}

describe('AntigravityPanel settings persistence safety', () => {
  it('disables form editing and Save on load failure and allows Retry to recover', async () => {
    let attempt = 0;
    const hostSettings: PlatformHostSettings = {
      loadSettings: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('502 Bad Gateway');
        }
        return {
          path: '/root/.gemini/antigravity-cli/settings.json',
          settings: { model: 'Gemini Neon', agentMode: 'auto' },
          revision: 'rev-1',
        };
      }),
      saveSettings: vi.fn(async (settings) => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings,
        revision: 'rev-2',
      })),
      loadStatus: vi.fn(async () => ({
        usage: [],
        usageRaw: '',
        plugins: '',
        mcp: '',
      })),
    };

    renderPanel(hostSettings);

    // Wait for failed initial load
    await waitFor(() => {
      expect(screen.getByText(/502 Bad Gateway/i)).toBeDefined();
    });

    const saveBtn = screen.getByRole('button', { name: /Save|保存配置/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    // Editable form inputs must not be exposed while loadSucceeded is false
    expect(screen.queryByDisplayValue('Gemini Neon')).toBeNull();

    // Retry succeeds and unlocks form + Save
    const retryBtn = screen.getByRole('button', { name: /Retry|重试/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByDisplayValue('Gemini Neon')).toBeDefined();
    });
    expect(saveBtn.disabled).toBe(false);
    expect(hostSettings.saveSettings).not.toHaveBeenCalled();
  });

  it('sends expectedRevision on save and displays a conflict banner with Reload on 409', async () => {
    let currentRev = 'rev-1';
    const hostSettings: PlatformHostSettings = {
      loadSettings: vi.fn(async () => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings: {
          model: currentRev === 'rev-1' ? 'Model A' : 'Model External',
          agentMode: 'default',
        },
        revision: currentRev,
      })),
      saveSettings: vi.fn(async () => {
        const err = Object.assign(new Error('HTTP 409 Conflict: settings modified externally'), {
          status: 409,
        });
        throw err;
      }),
      loadStatus: vi.fn(async () => ({
        usage: [],
        usageRaw: '',
        plugins: '',
        mcp: '',
      })),
    };

    renderPanel(hostSettings);

    await waitFor(() => {
      expect(screen.getByDisplayValue('Model A')).toBeDefined();
    });

    const saveBtn = screen.getByRole('button', { name: /Save|保存配置/i });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(hostSettings.saveSettings).toHaveBeenCalledWith(
        { model: 'Model A', agentMode: 'default' },
        'rev-1',
      );
    });

    // Conflict alert & Reload button appear
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(within(alert).getByRole('button', { name: /Reload|重新加载/i })).toBeDefined();
    });

    // Clicking Reload fetches the latest revision from host
    currentRev = 'rev-2';
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: /Reload|重新加载/i }));

    await waitFor(() => {
      expect(screen.getByDisplayValue('Model External')).toBeDefined();
    });
  });

  it('loads and saves AGY Web proxy config independently from agy settings.json', async () => {
    const saveAgyWebConfig = vi.fn(async (patch: { proxy?: string; noProxy?: string }) => ({
      path: '/root/.config/agy-web/config.json',
      config: { proxy: patch.proxy ?? '', noProxy: patch.noProxy ?? '' },
      effectiveProxy: patch.proxy ?? '',
      proxySource: (patch.proxy ? 'config' : 'none') as 'config' | 'none',
      effectiveNoProxy: '127.0.0.1,localhost,::1',
      daemonRestartRequired: true,
    }));
    const hostSettings: PlatformHostSettings = {
      loadSettings: vi.fn(async () => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings: { model: 'Gemini Neon' },
        revision: 'rev-1',
      })),
      saveSettings: vi.fn(async (settings) => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings,
        revision: 'rev-2',
      })),
      loadStatus: vi.fn(async () => ({
        usage: [],
        usageRaw: '',
        plugins: '',
        mcp: '',
      })),
      loadAgyWebConfig: vi.fn(async () => ({
        path: '/root/.config/agy-web/config.json',
        config: { proxy: '', noProxy: '' },
        effectiveProxy: '',
        proxySource: 'none' as const,
        effectiveNoProxy: '127.0.0.1,localhost,::1',
      })),
      saveAgyWebConfig,
    };

    renderPanel(hostSettings);

    const proxyInput = await screen.findByPlaceholderText(/http:\/\/127\.0\.0\.1:7890/i);
    fireEvent.change(proxyInput, { target: { value: 'http://127.0.0.1:7890' } });

    const saveProxyBtn = screen.getByRole('button', { name: /Save Proxy|保存代理/i });
    fireEvent.click(saveProxyBtn);

    await waitFor(() => {
      expect(saveAgyWebConfig).toHaveBeenCalledWith({
        proxy: 'http://127.0.0.1:7890',
        noProxy: '',
      });
    });
    expect(hostSettings.saveSettings).not.toHaveBeenCalled();
  });

  it('supports pure-web Google OAuth sign-in and sign-out via bootstrap APIs', async () => {
    let signedIn = false;
    const loadBootstrapStatus = vi.fn(async () => ({
      installed: true,
      agyBin: '/home/user/.local/bin/agy',
      version: '1.6.4',
      authenticated: signedIn,
      ...(signedIn ? { account: 'alice@example.com', method: 'Google OAuth' } : {}),
      platformKey: 'linux_amd64',
      defaultInstallPath: '/home/user/.local/bin/agy',
      install: { state: 'idle' as const, downloadedBytes: 0, totalBytes: 0, percent: 0 },
      pendingLogin: null,
    }));
    const startAgyLogin = vi.fn(async () => ({
      loginId: 'login-1',
      authUrl: 'https://accounts.google.com/o/oauth2/auth?state=test',
    }));
    const submitAgyLoginCode = vi.fn(async () => {
      signedIn = true;
      return { ok: true };
    });
    const logoutAgy = vi.fn(async () => {
      signedIn = false;
      return { ok: true };
    });

    const hostSettings: PlatformHostSettings = {
      loadSettings: vi.fn(async () => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings: {},
        revision: 'rev-1',
      })),
      saveSettings: vi.fn(async (settings) => ({
        path: '/root/.gemini/antigravity-cli/settings.json',
        settings,
        revision: 'rev-2',
      })),
      loadStatus: vi.fn(async () => ({
        usage: [],
        usageRaw: '',
        plugins: '',
        mcp: '',
      })),
      loadBootstrapStatus,
      startAgyLogin,
      submitAgyLoginCode,
      logoutAgy,
    };

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      renderPanel(hostSettings);

      const signInBtn = await screen.findByRole('button', {
        name: /Sign in with Google|登录 Google 账号/i,
      });
      fireEvent.click(signInBtn);

      await waitFor(() => {
        expect(startAgyLogin).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenCalledWith(
          'https://accounts.google.com/o/oauth2/auth?state=test',
          '_blank',
          'noopener,noreferrer',
        );
      });

      const codeInput = await screen.findByPlaceholderText(/authorization code|授权码/i);
      fireEvent.change(codeInput, { target: { value: '4/0AdTestAuthCode' } });

      const completeBtn = screen.getByRole('button', { name: /Complete Sign-In|完成登录/i });
      fireEvent.click(completeBtn);

      await waitFor(() => {
        expect(submitAgyLoginCode).toHaveBeenCalledWith('login-1', '4/0AdTestAuthCode');
        expect(screen.getByText('alice@example.com')).toBeDefined();
      });

      const signOutBtn = screen.getByRole('button', { name: /Sign Out|退出登录/i });
      fireEvent.click(signOutBtn);

      await waitFor(() => {
        expect(logoutAgy).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: /Sign in with Google|登录 Google 账号/i })).toBeDefined();
      });
    } finally {
      openSpy.mockRestore();
    }
  });
});
