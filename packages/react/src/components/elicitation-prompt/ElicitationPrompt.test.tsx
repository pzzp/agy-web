import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostRequestContext } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import {
  completeElicitationById,
  elicitationStore,
  enqueueElicitationForm,
  enqueueElicitationUrl,
} from '../../hooks/useElicitation';
import { ElicitationPrompt } from './ElicitationPrompt';

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function makeContext(sessionId: string | null = 'sess-1', signal?: AbortSignal): HostRequestContext {
  return {
    agentId: 'agent-1',
    sessionId: sessionId ?? undefined,
    signal: signal ?? new AbortController().signal,
  };
}

beforeEach(() => {
  elicitationStore.getState().clear();
});

afterEach(() => {
  elicitationStore.getState().clear();
});

describe('ElicitationPrompt', () => {
  it('renders single-select titled options and resolves accept with selected value', async () => {
    const promise = enqueueElicitationForm(
      {
        message: 'Choose deployment target',
        toolCallId: 'tc-1',
        schema: {
          type: 'object',
          title: 'Deployment Target',
          required: ['target'],
          properties: {
            target: {
              type: 'string',
              title: 'Environment',
              oneOf: [
                { const: 'staging', title: 'Staging (Recommended)' },
                { const: 'prod', title: 'Production' },
              ],
            },
          },
        },
      },
      makeContext('sess-1'),
    );

    render(<ElicitationPrompt sessionId="sess-1" />);

    expect(screen.getByText('Deployment Target')).toBeDefined();
    expect(screen.getByText('Choose deployment target')).toBeDefined();

    // Submitting before selecting required option shows validation error and keeps prompt open.
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(screen.getByRole('alert').textContent).toContain('Environment');

    fireEvent.click(screen.getByRole('radio', { name: 'Staging (Recommended)' }));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await expect(promise).resolves.toEqual({
      action: 'accept',
      content: { target: 'staging' },
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('supports multi-select with maxItems enforcement and untitled enum fallback', async () => {
    const promise = enqueueElicitationForm(
      {
        message: 'Pick up to 2 features',
        schema: {
          type: 'object',
          required: ['features', 'mode'],
          properties: {
            features: {
              type: 'array',
              title: 'Features',
              maxItems: 2,
              items: {
                anyOf: [
                  { const: 'auth', title: 'Authentication' },
                  { const: 'metrics', title: 'Metrics' },
                  { const: 'tracing', title: 'Tracing' },
                ],
              },
            },
            mode: {
              type: 'string',
              title: 'Mode',
              enum: ['fast', 'safe'],
              enumNames: ['Fast mode', 'Safe mode'],
            },
          },
        },
      },
      makeContext('sess-1'),
    );

    render(<ElicitationPrompt sessionId="sess-1" />);

    const authBox = screen.getByRole('checkbox', { name: 'Authentication' });
    const metricsBox = screen.getByRole('checkbox', { name: 'Metrics' });
    const tracingBox = screen.getByRole('checkbox', { name: 'Tracing' }) as HTMLButtonElement;

    fireEvent.click(authBox);
    fireEvent.click(metricsBox);
    expect(tracingBox.disabled).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'Safe mode' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await expect(promise).resolves.toEqual({
      action: 'accept',
      content: {
        features: ['auth', 'metrics'],
        mode: 'safe',
      },
    });
  });

  it('validates and serializes string, integer, number, and boolean fields and supports Ctrl+Enter', async () => {
    const promise = enqueueElicitationForm(
      {
        message: 'Configure worker',
        schema: {
          type: 'object',
          required: ['name', 'retries'],
          properties: {
            name: { type: 'string', title: 'Worker Name', minLength: 3 },
            retries: { type: 'integer', title: 'Retries', minimum: 1, maximum: 5, default: 2 },
            ratio: { type: 'number', title: 'Ratio' },
            dryRun: { type: 'boolean', title: 'Dry Run', default: false },
          },
        },
      },
      makeContext('sess-1'),
    );

    render(<ElicitationPrompt sessionId="sess-1" />);

    const inputs = screen.getAllByRole('textbox');
    fireEvent.change(inputs[0], { target: { value: 'ab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(screen.getByRole('alert').textContent).toContain('3');

    fireEvent.change(inputs[0], { target: { value: 'worker-alpha' } });

    const numberInputs = screen.getAllByRole('spinbutton');
    fireEvent.change(numberInputs[0], { target: { value: '3' } });
    fireEvent.change(numberInputs[1], { target: { value: '0.75' } });

    const dryRunCheckbox = screen.getByRole('checkbox');
    fireEvent.click(dryRunCheckbox);

    fireEvent.keyDown(screen.getByRole('dialog').firstElementChild as HTMLElement, {
      key: 'Enter',
      ctrlKey: true,
    });

    await expect(promise).resolves.toEqual({
      action: 'accept',
      content: {
        name: 'worker-alpha',
        retries: 3,
        ratio: 0.75,
        dryRun: true,
      },
    });
  });

  it('resolves decline on Decline button and cancel on Escape key', async () => {
    const p1 = enqueueElicitationForm(
      {
        message: 'First prompt',
        schema: { type: 'object', properties: {} },
      },
      makeContext('sess-1'),
    );
    const p2 = enqueueElicitationForm(
      {
        message: 'Second prompt',
        schema: { type: 'object', properties: {} },
      },
      makeContext('sess-1'),
    );

    render(<ElicitationPrompt sessionId="sess-1" />);

    expect(screen.getByText('1 / 2')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await expect(p1).resolves.toEqual({ action: 'decline' });

    expect(screen.getByText('Second prompt')).toBeDefined();
    fireEvent.keyDown(screen.getByRole('dialog').firstElementChild as HTMLElement, {
      key: 'Escape',
    });
    await expect(p2).resolves.toEqual({ action: 'cancel' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('auto-cancels when request AbortSignal aborts and deduplicates re-delivered toolCallId', async () => {
    const ac = new AbortController();
    const p1 = enqueueElicitationForm(
      {
        message: 'Waiting question',
        toolCallId: 'tc-dup',
        schema: { type: 'object', properties: {} },
      },
      makeContext('sess-1', ac.signal),
    );

    // Simulate re-delivery on reconnect/reload for the same toolCallId
    const p2 = enqueueElicitationForm(
      {
        message: 'Waiting question',
        toolCallId: 'tc-dup',
        schema: { type: 'object', properties: {} },
      },
      makeContext('sess-1'),
    );

    render(<ElicitationPrompt sessionId="sess-1" />);
    expect(screen.queryByText('1 / 2')).toBeNull();

    act(() => {
      ac.abort();
    });
    await expect(p1).resolves.toEqual({ action: 'cancel' });

    // Second (active) prompt remains interactive
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await expect(p2).resolves.toEqual({ action: 'accept', content: {} });
  });

  it('supports URL elicitation mode, opens link via platform, and dismisses on completeElicitationById', async () => {
    const openLink = vi.fn();
    const promise = enqueueElicitationUrl(
      {
        message: 'Complete OAuth in browser',
        url: 'https://example.com/oauth',
        elicitationId: 'oauth-123',
      },
      makeContext('sess-1'),
    );

    render(
      <PlatformContext.Provider
        value={{
          platform: 'web',
          os: 'linux',
          storage: () => ({
            getItem: async () => null,
            setItem: async () => {},
            removeItem: async () => {},
          }),
          dialogs: {
            openLink,
            openFilePicker: async () => null,
            notify: async () => {},
          },
        }}
      >
        <ElicitationPrompt sessionId="sess-1" />
      </PlatformContext.Provider>,
    );

    expect(screen.getByText('https://example.com/oauth')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /Open link/i }));
    expect(openLink).toHaveBeenCalledWith('https://example.com/oauth');

    act(() => {
      completeElicitationById('oauth-123');
    });

    await expect(promise).resolves.toEqual({ action: 'accept' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('blocks non-http/https URL schemes in URL elicitation mode', async () => {
    const openLink = vi.fn();
    const promise = enqueueElicitationUrl(
      {
        message: 'Untrusted scheme test',
        url: 'javascript:alert(1)',
        elicitationId: 'bad-url-1',
      },
      makeContext('sess-1'),
    );

    render(
      <PlatformContext.Provider
        value={{
          platform: 'web',
          os: 'linux',
          storage: () => ({
            getItem: async () => null,
            setItem: async () => {},
            removeItem: async () => {},
          }),
          dialogs: {
            openLink,
            openFilePicker: async () => null,
            notify: async () => {},
          },
        }}
      >
        <ElicitationPrompt sessionId="sess-1" />
      </PlatformContext.Provider>,
    );

    const btn = screen.getByRole('button', { name: /Open link/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(openLink).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await expect(promise).resolves.toEqual({ action: 'decline' });
  });
});
