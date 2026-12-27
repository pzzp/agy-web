import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StickyScrollTable } from './StickyScrollTable';

describe('StickyScrollTable', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('omits the floating sticky scrollbar when the table does not overflow horizontally', () => {
    render(
      <StickyScrollTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>a</td>
            <td>1</td>
          </tr>
        </tbody>
      </StickyScrollTable>,
    );

    expect(screen.queryByTestId('sticky-table-scrollbar')).toBeNull();
  });

  it('renders a sticky horizontal scrollbar when overflowing and syncs scrollLeft bidirectionally', () => {
    let observerCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const { container } = render(
      <StickyScrollTable>
        <thead>
          <tr>
            <th>Col 1</th>
            <th>Col 2</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>wide</td>
            <td>content</td>
          </tr>
        </tbody>
      </StickyScrollTable>,
    );

    const table = container.querySelector('table')!;
    const scrollEl = table.parentElement as HTMLDivElement;

    Object.defineProperty(scrollEl, 'clientWidth', { configurable: true, value: 400 });
    Object.defineProperty(scrollEl, 'scrollWidth', { configurable: true, value: 1200 });

    act(() => {
      observerCallback?.([], {} as ResizeObserver);
    });

    const barEl = screen.getByTestId('sticky-table-scrollbar');
    const trackEl = barEl.firstElementChild as HTMLDivElement;
    expect(trackEl.style.width).toBe('1200px');

    // Scrolling the table updates the floating sticky scrollbar.
    scrollEl.scrollLeft = 260;
    fireEvent.scroll(scrollEl);
    expect(barEl.scrollLeft).toBe(260);

    // Dragging the floating sticky scrollbar updates the table scroll offset.
    barEl.scrollLeft = 510;
    fireEvent.scroll(barEl);
    expect(scrollEl.scrollLeft).toBe(510);
  });
});
