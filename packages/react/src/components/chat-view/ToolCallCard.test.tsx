import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ToolCallState } from '@acp-components/core';
import { ToolCallCard } from './ToolCallCard';

const toolCall: ToolCallState = {
  toolCallId: 'read-1',
  title: 'Read source',
  kind: 'read',
  status: 'completed',
  locations: [{ path: '/workspace/src/main.ts', line: 12 }],
};

function renderCard(onNavigate?: (path: string, line?: number | null) => void) {
  return render(
    <ToolCallCard
      sessionId="session-1"
      toolCall={toolCall}
      onNavigate={onNavigate}
      expanded
      onExpandedChange={() => {}}
    />,
  );
}

describe('ToolCallCard file locations', () => {
  it('renders a non-interactive location when file navigation is unavailable', () => {
    renderCard();

    expect(screen.getByText('main.ts').closest('[role="button"]')).toBeNull();
  });

  it('navigates when the host supplies a file handler', () => {
    const onNavigate = vi.fn();
    renderCard(onNavigate);

    fireEvent.click(screen.getByRole('button', { name: /main\.ts/ }));
    expect(onNavigate).toHaveBeenCalledWith('/workspace/src/main.ts', 12);
  });

  it('renders rawInput/rawOutput fallback and strips ANSI escapes when content is empty', () => {
    const execTool: ToolCallState = {
      toolCallId: 'exec-1',
      title: 'Run tests',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'pnpm test' },
      rawOutput: '\x1b[32mPASS\x1b[0m all tests',
    };
    render(
      <ToolCallCard
        sessionId="session-1"
        toolCall={execTool}
        expanded
        onExpandedChange={() => {}}
      />,
    );
    expect(screen.getByText('$ pnpm test')).toBeDefined();
    expect(screen.getByText('PASS all tests')).toBeDefined();
  });

  it('renders real edit diff and exact stats for completed edit_file', () => {
    const oldText = 'const a = 1;\nconst width = 1280;\nconst b = 2;\n';
    const newText = 'const a = 1;\nconst width = 1120;\nconst b = 2;\n';
    const editTool: ToolCallState = {
      toolCallId: 'edit-ok-1',
      title: 'File src/config.ts',
      name: 'edit_file',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: '/repo/src/config.ts', Target: '1280', Replacement: '1120' },
      content: [{ type: 'diff', path: '/repo/src/config.ts', oldText, newText }],
    };

    render(
      <ToolCallCard
        sessionId="session-1"
        toolCall={editTool}
        expanded
        onExpandedChange={() => {}}
      />,
    );

    // Exact +1 -1 stats appear in header & diff bar; unchanged lines are not dumped
    expect(screen.getAllByText('+1').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('-1').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/const a = 1;/)).toBeNull();
    expect(screen.getByText('1280')).toBeDefined();
    expect(screen.getByText('1120')).toBeDefined();
  });

  it('does not render diff viewer or fake +/- stats when edit_file fails or is in progress', () => {
    const failedEdit: ToolCallState = {
      toolCallId: 'edit-fail-1',
      title: 'File src/config.ts',
      name: 'edit_file',
      kind: 'edit',
      status: 'failed',
      rawInput: { Path: '/repo/src/config.ts', Target: 'missing', Replacement: 'new' },
      rawOutput: 'target content not found in the file',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: 'target content not found in the file' },
        },
      ],
    };

    const { container } = render(
      <ToolCallCard
        sessionId="session-1"
        toolCall={failedEdit}
        expanded
        onExpandedChange={() => {}}
      />,
    );

    expect(screen.getByText('target content not found in the file')).toBeDefined();
    expect(screen.queryByText('+1')).toBeNull();
    expect(screen.queryByText('-1')).toBeNull();
    expect(container.querySelector('[data-diff-layout]')).toBeNull();
  });

  it('renders write_file as a plain file preview without diff viewer or +/- stats', () => {
    const writeTool: ToolCallState = {
      toolCallId: 'write-1',
      title: 'File src/new.ts',
      name: 'write_file',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: '/repo/src/new.ts', Content: 'export const x = 1;\nexport const y = 2;\n' },
      content: [
        {
          type: 'diff',
          path: '/repo/src/new.ts',
          newText: 'export const x = 1;\nexport const y = 2;\n',
        },
      ],
    };

    const { container } = render(
      <ToolCallCard
        sessionId="session-1"
        toolCall={writeTool}
        expanded
        onExpandedChange={() => {}}
      />,
    );

    expect(screen.getByText('2 lines')).toBeDefined();
    expect(screen.getByText(/export const x = 1;/)).toBeDefined();
    expect(screen.queryByText('+2')).toBeNull();
    expect(container.querySelector('[data-diff-layout]')).toBeNull();
    expect(container.querySelector('[data-tool-kind="write"]')).not.toBeNull();
    expect(screen.getByText('Write')).toBeDefined();
  });

  it('displays distinct kind badges for read, edit, execute, search, and subagent tool calls', () => {
    const cases: Array<{ tc: ToolCallState; expectedKind: string; expectedLabel: string }> = [
      {
        tc: { toolCallId: 'k-read', name: 'read_file', kind: 'read', title: 'File src/a.ts', status: 'completed' },
        expectedKind: 'read',
        expectedLabel: 'Read',
      },
      {
        tc: { toolCallId: 'k-edit', name: 'edit_file', kind: 'edit', title: 'File src/a.ts', status: 'completed' },
        expectedKind: 'edit',
        expectedLabel: 'Edit',
      },
      {
        tc: { toolCallId: 'k-exec', name: 'run_command', kind: 'execute', title: 'pnpm test', status: 'completed' },
        expectedKind: 'execute',
        expectedLabel: 'Run',
      },
      {
        tc: { toolCallId: 'k-search', name: 'search_web', kind: 'other', title: 'Search docs', status: 'completed' },
        expectedKind: 'search',
        expectedLabel: 'Search',
      },
      {
        tc: { toolCallId: 'k-sub', name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', status: 'completed' },
        expectedKind: 'subagent',
        expectedLabel: 'Subagent',
      },
    ];

    for (const { tc, expectedKind, expectedLabel } of cases) {
      const { container, unmount } = render(
        <ToolCallCard sessionId="session-1" toolCall={tc} expanded={false} onExpandedChange={() => {}} />,
      );
      expect(container.querySelector(`[data-tool-kind="${expectedKind}"]`)).not.toBeNull();
      expect(screen.getByText(expectedLabel)).toBeDefined();
      unmount();
    }
  });

  it('tracks live tool call status transitions from pending to in_progress, completed, and failed', () => {
    const base: ToolCallState = {
      toolCallId: 'life-1',
      name: 'run_command',
      kind: 'execute',
      title: 'pnpm test',
      status: 'pending',
    };

    const { container, rerender } = render(
      <ToolCallCard sessionId="session-1" toolCall={base} expanded={false} onExpandedChange={() => {}} />,
    );
    expect(container.querySelector('[data-tool-status="pending"]')).not.toBeNull();
    expect(screen.getByText('Pending')).toBeDefined();

    rerender(
      <ToolCallCard
        sessionId="session-1"
        toolCall={{ ...base, status: 'in_progress' }}
        expanded={false}
        onExpandedChange={() => {}}
      />,
    );
    expect(container.querySelector('[data-tool-status="in_progress"]')).not.toBeNull();
    expect(screen.getByText('Running')).toBeDefined();

    rerender(
      <ToolCallCard
        sessionId="session-1"
        toolCall={{ ...base, status: 'completed' }}
        expanded={false}
        onExpandedChange={() => {}}
      />,
    );
    expect(container.querySelector('[data-tool-status="completed"]')).not.toBeNull();
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.queryByText('Failed')).toBeNull();

    rerender(
      <ToolCallCard
        sessionId="session-1"
        toolCall={{ ...base, status: 'failed' }}
        expanded={false}
        onExpandedChange={() => {}}
      />,
    );
    expect(container.querySelector('[data-tool-status="failed"]')).not.toBeNull();
    expect(screen.getByText('Failed')).toBeDefined();
  });
});
