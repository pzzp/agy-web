import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore, sessionStore } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostQuotaData, Platform } from '../../context/PlatformContext';
import { QuotaBattery, formatDetailedResetTime, formatRoughCountdown, selectActiveQuotaGroup } from './QuotaBattery';

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));

const SAMPLE_QUOTA: HostQuotaData = {
  fetchedAt: '2026-12-21T10:00:00Z',
  groups: [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini Neon, Gemini Carbon',
      buckets: [
        {
          id: 'gemini-weekly',
          name: 'Weekly Limit Remaining',
          window: 'weekly',
          remainingFraction: 0.94,
          resetTime: '2026-12-28T02:35:27Z',
        },
        {
          id: 'gemini-5h',
          name: 'Five Hour Limit Remaining',
          window: '5h',
          remainingFraction: 0.95,
          resetTime: '2026-12-21T13:17:46Z',
        },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      buckets: [
        {
          id: '3p-weekly',
          name: 'Weekly Limit Remaining',
          window: 'weekly',
          remainingFraction: 0.82,
          resetTime: '2026-12-25T04:43:09Z',
        },
        {
          id: '3p-5h',
          name: 'Five Hour Limit Remaining',
          window: '5h',
          remainingFraction: 1,
        },
      ],
    },
  ],
};

function makePlatform(loadQuota: (opts?: { force?: boolean }) => Promise<HostQuotaData>): Platform {
  return {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    hostSettings: {
      loadSettings: async () => ({ path: '', settings: {} }),
      saveSettings: async () => ({ path: '', settings: {} }),
      loadStatus: async () => ({ usage: [], usageRaw: '', plugins: '', mcp: '' }),
      loadQuota,
    },
  };
}

describe('QuotaBattery', () => {
  beforeEach(() => {
    acpStore.setState({ agents: new Map(), workspaces: new Map(), activeSessionId: null, pendingAuth: null });
    sessionStore.setState({ sessions: new Map() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders compact 5h/1w batteries with rough countdown and opens detailed popover on hover', async () => {
    const loadQuota = vi.fn().mockResolvedValue(SAMPLE_QUOTA);
    render(
      <PlatformContext.Provider value={makePlatform(loadQuota)}>
        <QuotaBattery />
      </PlatformContext.Provider>,
    );

    await waitFor(() => expect(screen.getByText('5h')).toBeTruthy());
    expect(screen.getByText('1w')).toBeTruthy();
    expect(loadQuota).toHaveBeenCalledTimes(1);

    const trigger = screen.getByRole('button', { name: /AGY 额度/ });
    fireEvent.mouseEnter(trigger);

    expect(screen.getByRole('tooltip')).toBeTruthy();
    expect(screen.getByText('Gemini Models')).toBeTruthy();
    expect(screen.getByText('Claude and GPT models')).toBeTruthy();
    expect(screen.getByText('95%')).toBeTruthy();
    expect(screen.getByText('94%')).toBeTruthy();

    // Clicking refresh inside popover triggers a forced reload
    fireEvent.click(screen.getByRole('button', { name: '立即刷新额度' }));
    await waitFor(() => expect(loadQuota).toHaveBeenCalledWith({ force: true }));
  });

  it('selects the matching quota group for third-party models and formats reset times', () => {
    const claudeGroup = selectActiveQuotaGroup(SAMPLE_QUOTA.groups, 'claude-opus-5-5');
    expect(claudeGroup?.name).toBe('Claude and GPT models');
    const geminiGroup = selectActiveQuotaGroup(SAMPLE_QUOTA.groups, 'gemini-4-neon-high');
    expect(geminiGroup?.name).toBe('Gemini Models');

    const now = new Date('2026-12-21T10:00:00Z');
    expect(formatRoughCountdown(undefined, now)).toBe('');
    expect(formatRoughCountdown('2026-12-21T13:17:00Z', now)).toBe('3h');
    expect(formatRoughCountdown('2026-12-28T02:35:27Z', now)).toBe('6d');
    expect(formatRoughCountdown('2026-12-21T10:42:00Z', now)).toBe('42m');
    expect(formatDetailedResetTime(undefined, 1, true, now)).toContain('满额');
    expect(formatDetailedResetTime('2026-12-21T13:17:00Z', 0.95, true, now)).toContain('3小时17分后');
  });

  it('auto-refreshes after a session finishes streaming (debounced, throttled)', async () => {
    vi.useFakeTimers();
    const loadQuota = vi.fn().mockResolvedValue(SAMPLE_QUOTA);
    render(
      <PlatformContext.Provider value={makePlatform(loadQuota)}>
        <QuotaBattery />
      </PlatformContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadQuota).toHaveBeenCalledTimes(1);

    // Advance past 30s throttle window, then simulate a streaming turn finishing
    vi.advanceTimersByTime(31_000);
    act(() => {
      sessionStore.getState().ensureSession('s1');
      sessionStore.getState().setIsStreaming('s1', true);
    });
    act(() => {
      sessionStore.getState().setIsStreaming('s1', false);
    });

    await act(async () => {
      vi.advanceTimersByTime(1_600);
      await Promise.resolve();
    });

    expect(loadQuota).toHaveBeenCalledTimes(2);
    expect(loadQuota).toHaveBeenLastCalledWith({ force: true });
  });
});
