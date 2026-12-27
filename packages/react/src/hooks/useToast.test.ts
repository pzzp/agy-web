import { afterEach, describe, expect, it, vi } from 'vitest';
import { dismissToast, showToast, toastStore } from './useToast';

describe('toastStore', () => {
  afterEach(() => {
    toastStore.getState().clear();
    vi.useRealTimers();
  });

  it('adds, caps at 5, and dismisses toasts', () => {
    for (let i = 1; i <= 7; i++) {
      showToast({ message: `Toast ${i}`, durationMs: 0 });
    }
    const items = toastStore.getState().toasts;
    expect(items.length).toBe(5);
    expect(items[0].message).toBe('Toast 3');
    dismissToast(items[0].id);
    expect(toastStore.getState().toasts.length).toBe(4);
  });

  it('auto-dismisses after durationMs', () => {
    vi.useFakeTimers();
    showToast({ message: 'Transient', durationMs: 1200 });
    expect(toastStore.getState().toasts.length).toBe(1);
    vi.advanceTimersByTime(1250);
    expect(toastStore.getState().toasts.length).toBe(0);
  });
});
