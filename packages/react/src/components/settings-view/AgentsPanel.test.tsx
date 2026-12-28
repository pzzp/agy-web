import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentsPanel } from './AgentsPanel';

const mocks = vi.hoisted(() => ({ addAgent: vi.fn(async () => {}) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../context/AcpContext', () => ({ useAcpContext: () => ({
  agents: [], addAgent: mocks.addAgent, removeAgent: vi.fn(), builtinAgentIds: new Set(),
}) }));

const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
beforeEach(() => { Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() }); });
afterEach(() => {
  if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

describe('AgentsPanel', () => {
  it('adds a WebSocket ACP v1 agent configuration', async () => {
    mocks.addAgent.mockClear();
    render(<AgentsPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: 'agentsView.name' }), { target: { value: 'My Agent' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'agentsView.transportUrl' }), { target: { value: 'ws://localhost:3100' } });
    fireEvent.click(screen.getByRole('button', { name: /agentsView\.add$/ }));
    await waitFor(() => expect(mocks.addAgent).toHaveBeenCalledWith(expect.objectContaining({
      name: 'My Agent', protocol: 'v1', transport: { type: 'websocket', url: 'ws://localhost:3100' },
    })));
  });
});
