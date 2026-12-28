import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { sessionStore } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import { ShareSessionModal } from './ShareSessionModal';
import { ShareViewer } from './ShareViewer';

describe('ShareSessionModal & ShareViewer', () => {
  beforeEach(() => {
    sessionStore.getState().removeSession('sess-share-ui');
  });

  it('defaults Select All to user input + assistant output (excluding thought/tools) and supports selective sharing', async () => {
    sessionStore.getState().ensureSession('sess-share-ui');
    sessionStore.getState().addMessage('sess-share-ui', {
      id: 'u1',
      role: 'user',
      parts: [
        {
          type: 'content',
          content: [{ type: 'text', text: 'Inspect [router.ts](file:///root/secret/router.ts#L5)' }],
        },
      ],
    });
    sessionStore.getState().addMessage('sess-share-ui', {
      id: 'a1',
      role: 'agent',
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'Hidden chain of thought' }] },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc-1', title: 'Read /root/secret/router.ts', status: 'completed' }],
        },
        {
          type: 'content',
          content: [
            {
              type: 'text',
              text: 'Summary: clean fix in [router.ts](file:///root/secret/router.ts#L5-L12).',
            },
          ],
        },
      ],
    });

    const create = vi.fn(async (input) => ({
      shareId: 'abcDEF1234567890_xyz',
      sessionId: input.sessionId,
      title: input.title,
      createdAt: '2026-12-28T02:30:00.000Z',
      messageCount: input.messages.length,
    }));
    const list = vi.fn(async () => []);
    const remove = vi.fn(async () => true);

    const { unmount } = render(
      <PlatformContext.Provider
        value={{
          shares: { create, list, remove },
          clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
        } as never}
      >
        <ShareSessionModal
          open
          sessionId="sess-share-ui"
          sessionTitle="Router Optimization"
          onClose={() => {}}
        />
      </PlatformContext.Provider>,
    );

    // Switch to Model Output Only and create share
    fireEvent.click(screen.getByRole('button', { name: /Model Output Only|仅模型输出/i }));
    fireEvent.click(screen.getByRole('button', { name: /Create Share Link|生成分享链接/i }));

    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    const payload = create.mock.calls[0][0];
    expect(payload.title).toBe('Router Optimization');
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0].role).toBe('assistant');
    expect(payload.messages[0].text).toBe('Summary: clean fix in `router.ts:5-12`.');
    expect(payload.messages[0].thought).toBeUndefined();
    expect(payload.messages[0].toolSummaries).toBeUndefined();
    unmount();
  });

  it('renders a locked read-only ShareViewer snapshot without requiring authentication', () => {
    const { unmount } = render(
      <ShareViewer
        shareId="abcDEF1234567890_xyz"
        initialSnapshot={{
          version: 1,
          shareId: 'abcDEF1234567890_xyz',
          title: 'Locked Benchmark Report',
          createdAt: '2026-12-28T02:30:00.000Z',
          messageCount: 2,
          messages: [
            { id: 'r0-user', role: 'user', text: 'Compare p99 latency' },
            { id: 'r0-assistant', role: 'assistant', text: '**p99** dropped from 6.4ms to 1.7ms.' },
          ],
        }}
      />,
    );

    expect(screen.getByText('Locked Benchmark Report')).toBeDefined();
    expect(screen.getByText('Compare p99 latency')).toBeDefined();
    expect(screen.getByText(/dropped from 6\.4ms to 1\.7ms/)).toBeDefined();
    unmount();
  });
});
