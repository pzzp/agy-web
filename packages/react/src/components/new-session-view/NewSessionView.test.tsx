import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore } from '@acp-components/core';
import type { AcpClient, AgentConnection } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import type { AcpContextValue } from '../../context/AcpContext';
import { NewSessionView } from './NewSessionView';

const platformMocks = vi.hoisted(() => ({
  openFilePicker: vi.fn(),
}));

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../../context/PlatformContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../context/PlatformContext')>();
  return {
    ...actual,
    usePlatform: () => ({
      dialogs: { openFilePicker: platformMocks.openFilePicker },
    }),
  };
});

const acpContext: AcpContextValue = {
  getClient: () => null,
  agents: [],
  addAgent: async () => {},
  removeAgent: async () => {},
  builtinAgentIds: new Set(),
  isReady: true,
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  platformMocks.openFilePicker.mockReset();
  acpStore.setState({
    agents: new Map(),
    workspaces: new Map(),
    activeSessionId: null,
    pendingAuth: null,
  });
});

function renderWithAgent(client: AcpClient, onSubmitted?: (sessionId: string) => void) {
  const agent: AgentConnection = {
    id: 'agent-1',
    name: 'Agent 1',
    status: 'connected',
    agentInfo: null,
    capabilities: null,
    authMethods: [],
  };
  acpStore.getState().addAgent(agent);

  return render(
    <AcpContext.Provider value={{ ...acpContext, getClient: () => client }}>
      <NewSessionView onSubmitted={onSubmitted} />
    </AcpContext.Provider>,
  );
}

describe('NewSessionView empty state', () => {
  it('offers agent setup instead of showing the composer', () => {
    const onAddAgent = vi.fn();

    render(
      <AcpContext.Provider value={acpContext}>
        <NewSessionView onAddAgent={onAddAgent} />
      </AcpContext.Provider>,
    );

    expect(screen.getByText('newSession.noAgents')).not.toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'newSession.addAgent' }));
    expect(onAddAgent).toHaveBeenCalledOnce();
  });
});

describe('NewSessionView workspace selection', () => {
  it('asks for a folder before creating and sending a session', async () => {
    platformMocks.openFilePicker.mockResolvedValue('C:\\work\\project');
    const newSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const onSubmitted = vi.fn();
    const client = { newSession, prompt } as unknown as AcpClient;
    renderWithAgent(client, onSubmitted);

    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'Help me' } });
    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await waitFor(() => {
      expect(platformMocks.openFilePicker).toHaveBeenCalledWith({ directory: true });
      expect(newSession).toHaveBeenCalledWith('C:\\work\\project');
      expect(prompt).toHaveBeenCalledWith('session-1', [
        expect.objectContaining({ type: 'text', text: 'Help me' }),
      ]);
      expect(onSubmitted).toHaveBeenCalledWith('session-1');
    });
    expect(acpStore.getState().workspaces.has('C:\\work\\project')).toBe(true);
    expect((textbox as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps the draft and does not create a session when folder selection is cancelled', async () => {
    platformMocks.openFilePicker.mockResolvedValue(null);
    const newSession = vi.fn();
    const prompt = vi.fn();
    const client = { newSession, prompt } as unknown as AcpClient;
    renderWithAgent(client);

    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await waitFor(() => expect(platformMocks.openFilePicker).toHaveBeenCalledOnce());
    expect(newSession).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect((textbox as HTMLTextAreaElement).value).toBe('Keep this draft');
  });
});

describe('NewSessionView model and thought_level selectors', () => {
  it('hides agent selector when only one agent exists and renders model + thought_level selectors', async () => {
    acpStore.getState().addWorkspace('/root');
    acpStore.getState().addAgent({
      id: 'agent-1',
      name: 'Agent 1',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });

    const newSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const setSessionConfigOption = vi.fn().mockResolvedValue({});
    const prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const client = { newSession, setSessionConfigOption, prompt } as unknown as AcpClient;

    render(
      <AcpContext.Provider value={{ ...acpContext, getClient: () => client }}>
        <NewSessionView />
      </AcpContext.Provider>,
    );

    expect(screen.queryByRole('combobox', { name: 'newSession.selectAgent' })).toBeNull();
    const modelBtn = screen.getByRole('combobox', { name: 'newSession.selectModel' });
    const thoughtBtn = screen.getByRole('combobox', { name: 'newSession.selectThoughtLevel' });
    expect(modelBtn).not.toBeNull();
    expect(thoughtBtn).not.toBeNull();

    // Change model and thinking level before submitting
    fireEvent.click(modelBtn);
    fireEvent.click(screen.getByRole('option', { name: 'Claude Opus 5.5' }));

    fireEvent.click(thoughtBtn);
    const thoughtOptions = screen.getAllByRole('option', { name: 'newSession.thoughtLabel' });
    fireEvent.click(thoughtOptions[0]);

    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await waitFor(() => {
      expect(newSession).toHaveBeenCalledWith('/root');
      expect(setSessionConfigOption).toHaveBeenCalledWith('session-1', 'model', 'claude-opus-5-5');
      expect(setSessionConfigOption).toHaveBeenCalledWith('session-1', 'thought_level', 'low');
      expect(prompt).toHaveBeenCalled();
    });
  });

  it('clears attached files and finishes submission immediately without waiting for the full agent turn', async () => {
    acpStore.getState().addWorkspace('/root');
    const newSession = vi.fn().mockResolvedValue({ sessionId: 'session-img' });
    // Keep prompt pending (simulating an active ACP v1 turn)
    const prompt = vi.fn(() => new Promise(() => {}));
    const onSubmitted = vi.fn();
    const client = { newSession, prompt } as unknown as AcpClient;

    const { container } = renderWithAgent(client, onSubmitted);

    const file = new File(['hello'], 'clip.txt', { type: 'text/plain' });
    const composerRoot = container.querySelector('[class*="acpChatComposer"]') as HTMLElement;
    fireEvent.drop(composerRoot, {
      dataTransfer: { files: [file], types: ['Files'] } as unknown as DataTransfer,
    });
    expect(screen.getByText('clip.txt')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'composer.sendAriaLabel' }));

    await waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(onSubmitted).toHaveBeenCalledWith('session-img');
      expect(screen.queryByText('clip.txt')).toBeNull();
    });
  });
});
