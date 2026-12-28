import { useCallback, useMemo } from 'react';
import { create } from 'zustand';
import type {
  HostElicitationResult,
  HostFormRequest,
  HostRequestContext,
  HostUrlRequest,
  SessionId,
} from '@acp-components/core';

export interface PendingElicitationForm {
  id: string;
  mode: 'form';
  sessionId: string | null;
  agentId: string;
  toolCallId?: string | null;
  message: string;
  schema: Record<string, unknown>;
  resolve: (result: HostElicitationResult) => void;
}

export interface PendingElicitationUrl {
  id: string;
  mode: 'url';
  sessionId: string | null;
  agentId: string;
  toolCallId?: string | null;
  elicitationId: string;
  message: string;
  url: string;
  resolve: (result: HostElicitationResult) => void;
}

export type PendingElicitation = PendingElicitationForm | PendingElicitationUrl;

interface ElicitationStoreState {
  pending: PendingElicitation[];
  add: (entry: PendingElicitation) => void;
  remove: (id: string) => void;
  clear: () => void;
}

let elicitationSeq = 0;

export const elicitationStore = create<ElicitationStoreState>((set) => ({
  pending: [],
  add: (entry) =>
    set((state) => ({
      pending: [...state.pending, entry],
    })),
  remove: (id) =>
    set((state) => {
      const next = state.pending.filter((item) => item.id !== id);
      return next.length === state.pending.length ? state : { pending: next };
    }),
  clear: () => set({ pending: [] }),
}));

export function enqueueElicitationForm(
  request: HostFormRequest,
  context: HostRequestContext,
): Promise<HostElicitationResult> {
  if (context.signal.aborted) {
    return Promise.resolve({ action: 'cancel' });
  }
  const id = `elicit_form_${++elicitationSeq}`;
  return new Promise<HostElicitationResult>((resolve) => {
    let settled = false;
    const finish = (result: HostElicitationResult) => {
      if (settled) return;
      settled = true;
      context.signal.removeEventListener('abort', onAbort);
      elicitationStore.getState().remove(id);
      resolve(result);
    };
    const onAbort = () => finish({ action: 'cancel' });
    context.signal.addEventListener('abort', onAbort, { once: true });

    const sid = context.sessionId ?? null;
    if (request.toolCallId) {
      for (const existing of elicitationStore.getState().pending) {
        if (
          existing.mode === 'form' &&
          existing.sessionId === sid &&
          existing.toolCallId === request.toolCallId &&
          existing.message === request.message
        ) {
          // Resolve superseded request cleanly so its promise and abort listener do not leak.
          existing.resolve({ action: 'cancel' });
        }
      }
    }

    elicitationStore.getState().add({
      id,
      mode: 'form',
      sessionId: sid,
      agentId: context.agentId,
      toolCallId: request.toolCallId ?? null,
      message: request.message,
      schema: request.schema,
      resolve: finish,
    });
  });
}

export function enqueueElicitationUrl(
  request: HostUrlRequest,
  context: HostRequestContext,
): Promise<HostElicitationResult> {
  if (context.signal.aborted) {
    return Promise.resolve({ action: 'cancel' });
  }
  const id = `elicit_url_${++elicitationSeq}`;
  return new Promise<HostElicitationResult>((resolve) => {
    let settled = false;
    const finish = (result: HostElicitationResult) => {
      if (settled) return;
      settled = true;
      context.signal.removeEventListener('abort', onAbort);
      elicitationStore.getState().remove(id);
      resolve(result);
    };
    const onAbort = () => finish({ action: 'cancel' });
    context.signal.addEventListener('abort', onAbort, { once: true });

    const sid = context.sessionId ?? null;
    for (const existing of elicitationStore.getState().pending) {
      if (existing.mode === 'url' && existing.elicitationId === request.elicitationId) {
        existing.resolve({ action: 'cancel' });
      }
    }

    elicitationStore.getState().add({
      id,
      mode: 'url',
      sessionId: sid,
      agentId: context.agentId,
      toolCallId: request.toolCallId ?? null,
      elicitationId: request.elicitationId,
      message: request.message,
      url: request.url,
      resolve: finish,
    });
  });
}

export function completeElicitationById(elicitationId: string): void {
  const matches = elicitationStore
    .getState()
    .pending.filter((item) => item.mode === 'url' && item.elicitationId === elicitationId);
  for (const item of matches) {
    item.resolve({ action: 'accept' });
  }
}

export function useElicitation(sessionId: SessionId | null) {
  const allPending = elicitationStore((s) => s.pending);

  const pendingElicitations = useMemo(() => {
    if (!sessionId) return [];
    return allPending.filter((item) => item.sessionId === sessionId || item.sessionId === null);
  }, [allPending, sessionId]);

  const currentRequest = pendingElicitations[0] ?? null;

  const accept = useCallback(
    (id: string, content?: Record<string, string | number | boolean | string[]>) => {
      const target = elicitationStore.getState().pending.find((item) => item.id === id);
      if (!target) return;
      target.resolve(content !== undefined ? { action: 'accept', content } : { action: 'accept' });
    },
    [],
  );

  const decline = useCallback((id: string) => {
    const target = elicitationStore.getState().pending.find((item) => item.id === id);
    if (!target) return;
    target.resolve({ action: 'decline' });
  }, []);

  const cancel = useCallback((id: string) => {
    const target = elicitationStore.getState().pending.find((item) => item.id === id);
    if (!target) return;
    target.resolve({ action: 'cancel' });
  }, []);

  return {
    pendingElicitations,
    currentRequest,
    accept,
    decline,
    cancel,
  };
}
