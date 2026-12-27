import { create } from 'zustand';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastOptions {
  message: string;
  kind?: ToastKind;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

export interface ToastItem {
  id: string;
  message: string;
  kind: ToastKind;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastState {
  toasts: ToastItem[];
  push: (opts: ToastOptions) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

let nextToastSeq = 1;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function clearToastTimer(id: string): void {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

export const toastStore = create<ToastState>((set, get) => ({
  toasts: [],
  push: (opts) => {
    const id = `toast-${nextToastSeq++}`;
    const item: ToastItem = {
      id,
      message: opts.message,
      kind: opts.kind ?? 'info',
      actionLabel: opts.actionLabel,
      onAction: opts.onAction,
    };
    set((state) => {
      if (state.toasts.length >= 5) {
        const evicted = state.toasts.slice(0, state.toasts.length - 4);
        for (const old of evicted) clearToastTimer(old.id);
      }
      return {
        toasts: [...state.toasts.slice(-4), item],
      };
    });
    const duration = opts.durationMs ?? (opts.onAction ? 5200 : 3200);
    if (duration > 0) {
      const timer = setTimeout(() => {
        timers.delete(id);
        get().dismiss(id);
      }, duration);
      timers.set(id, timer);
    }
    return id;
  },
  dismiss: (id) => {
    clearToastTimer(id);
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }));
  },
  clear: () => {
    for (const id of Array.from(timers.keys())) clearToastTimer(id);
    set({ toasts: [] });
  },
}));

export function showToast(opts: ToastOptions | string): string {
  return toastStore.getState().push(typeof opts === 'string' ? { message: opts } : opts);
}

export function dismissToast(id: string): void {
  toastStore.getState().dismiss(id);
}

export function useToasts(): ToastItem[] {
  return toastStore((s) => s.toasts);
}
