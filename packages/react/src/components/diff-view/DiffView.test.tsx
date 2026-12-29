import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformContext, type Platform } from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { clearDiffCacheForTests } from './diffEngine';
import { DiffView } from './DiffView';

function makePlatform(): Platform {
  return {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      getItemSync: () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    clipboard: { writeText: vi.fn(async () => {}) },
    system: { getLocale: () => 'en-US' },
  };
}

let resizeCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = [];

class MockResizeObserver {
  private cb: (entries: ResizeObserverEntry[]) => void;
  constructor(cb: (entries: ResizeObserverEntry[]) => void) {
    this.cb = cb;
    resizeCallbacks.push(cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks = resizeCallbacks.filter((c) => c !== this.cb);
  }
}

function triggerResize(width: number) {
  act(() => {
    for (const cb of resizeCallbacks) {
      cb([{ contentRect: { width, height: 400 } } as ResizeObserverEntry]);
    }
  });
}

describe('DiffView', () => {
  const origRO = globalThis.ResizeObserver;

  beforeEach(() => {
    clearDiffCacheForTests();
    resizeCallbacks = [];
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    workbenchUiStore.setState({ diffViewMode: 'auto' });
  });

  afterEach(() => {
    globalThis.ResizeObserver = origRO;
  });

  const sampleOld = [
    'import a from "a";',
    'import b from "b";',
    'const width = 1280;',
    'const height = 800;',
    'export { width, height };',
  ].join('\n');

  const sampleNew = [
    'import a from "a";',
    'import b from "b";',
    'const width = 1120;',
    'const height = 800;',
    'export { width, height };',
  ].join('\n');

  it('auto-adapts between Split and Unified layouts based on container width and supports manual switching', () => {
    const { container } = render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <DiffView
            embedded
            diffs={[
              {
                path: '/repo/src/layout.ts',
                oldText: sampleOld,
                newText: sampleNew,
                edits: [{ target: '1280', replacement: '1120' }],
              },
            ]}
          />
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const root = container.querySelector('[data-diff-layout]')!;

    // Wide container -> Auto resolves to Split
    triggerResize(960);
    expect(root.getAttribute('data-diff-layout')).toBe('split');
    expect(screen.getByRole('button', { name: 'Auto' }).getAttribute('aria-pressed')).toBe('true');

    // Narrow container -> Auto resolves to Unified
    triggerResize(540);
    expect(root.getAttribute('data-diff-layout')).toBe('unified');

    // Manual override to Split persists even in narrow container
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(root.getAttribute('data-diff-layout')).toBe('split');
    expect(workbenchUiStore.getState().diffViewMode).toBe('split');

    // Manual override to Unified persists even in wide container
    triggerResize(1100);
    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    expect(root.getAttribute('data-diff-layout')).toBe('unified');
    expect(workbenchUiStore.getState().diffViewMode).toBe('unified');
  });

  it('renders only real changed lines with line numbers and navigates on filename/line click', () => {
    const onNavigate = vi.fn();
    render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <DiffView
            embedded
            onNavigate={onNavigate}
            diffs={[
              {
                path: '/repo/src/layout.ts',
                oldText: sampleOld,
                newText: sampleNew,
                edits: [{ target: '1280', replacement: '1120' }],
              },
            ]}
          />
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Unchanged lines outside the edit are NOT dumped
    expect(screen.queryByText(/import a from/)).toBeNull();
    // Exact stats shown (+1 -1)
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();

    // Clicking filename navigates to the file at the first edited line (line 3)
    fireEvent.click(screen.getByRole('button', { name: /layout\.ts/ }));
    expect(onNavigate).toHaveBeenCalledWith('/repo/src/layout.ts', 3);
  });
});
