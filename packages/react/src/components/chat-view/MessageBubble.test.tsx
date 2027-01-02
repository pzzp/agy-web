import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageBubble } from './MessageBubble';

describe('v2 timeline content', () => {
  it('renders Markdown plans and plain-text notices', () => {
    render(<MessageBubble sessionId="s1" messages={[{
      id: 'm1', role: 'agent', timestamp: 0, parts: [
        { type: 'plan', plan: [], planId: 'plan', markdown: '# Implementation plan\n\n- Run tests' },
        { type: 'notice', title: 'MCP connection failed', description: 'The server is unavailable.' },
      ],
    }]} />);
    expect(screen.getByRole('heading', { name: 'Implementation plan' })).toBeDefined();
    expect(screen.getByText('Run tests')).toBeDefined();
    expect(screen.getByText('MCP connection failed')).toBeDefined();
    expect(screen.getByText('The server is unavailable.')).toBeDefined();
  });

  it('groups consecutive tool calls across messages into a collapsible summary and expands on click', () => {
    render(
      <MessageBubble
        sessionId="s1"
        messages={[
          {
            id: 'm1',
            role: 'agent',
            timestamp: 1,
            parts: [
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc1', name: 'read_file', kind: 'read', title: 'Read foo.ts', status: 'completed', content: [] },
                ],
              },
            ],
          },
          {
            id: 'm2',
            role: 'agent',
            timestamp: 2,
            parts: [
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc2', name: 'edit_file', kind: 'edit', title: 'Edit foo.ts', status: 'completed', content: [] },
                ],
              },
            ],
          },
        ]}
      />,
    );

    const groupBtn = screen.getByRole('button', { name: /1\s*Read.*1\s*Edit/i });
    expect(groupBtn.querySelector('[data-tool-kind="read"]')).not.toBeNull();
    expect(groupBtn.querySelector('[data-tool-kind="edit"]')).not.toBeNull();
    expect(screen.queryByText('Read foo.ts')).toBeNull();
    fireEvent.click(groupBtn);
    expect(screen.getByText('Read foo.ts')).toBeDefined();
    expect(screen.getByText('Edit foo.ts')).toBeDefined();
  });

  it('renders resource URIs containing literal unescaped % and Windows backslashes without crashing', () => {
    render(
      <MessageBubble
        sessionId="s1"
        messages={[
          {
            id: 'm-res',
            role: 'agent',
            timestamp: 1,
            parts: [
              {
                type: 'content',
                content: [
                  {
                    type: 'resource',
                    resource: { uri: 'file:///tmp/100%_report.txt', text: 'ok' },
                  },
                  {
                    type: 'resource',
                    resource: { uri: 'C:\\work\\50%_summary.md', text: 'ok' },
                  },
                ],
              },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByText('100%_report.txt')).toBeDefined();
    expect(screen.getByText('50%_summary.md')).toBeDefined();
  });

  it('merges interleaved thoughts and tool calls into one collapsed process timeline and expands on click', () => {
    const { container } = render(
      <MessageBubble
        sessionId="s1"
        messages={[
          {
            id: 'm-collapse',
            role: 'agent',
            timestamp: 1,
            parts: [
              { type: 'thought', thought: [{ type: 'text', text: 'Hidden reasoning body' }] },
              {
                type: 'tool_calls',
                toolCalls: [
                  {
                    toolCallId: 'tc-single',
                    name: 'read_file',
                    kind: 'read',
                    title: 'Read README.md',
                    status: 'completed',
                    content: [],
                  },
                ],
              },
              { type: 'thought', thought: [{ type: 'text', text: 'Second thought' }] },
              {
                type: 'plan',
                plan: [{ content: 'Step 1', priority: 'high', status: 'in_progress' }],
              },
              {
                type: 'tool_calls',
                toolCalls: [
                  {
                    toolCallId: 'tc-exec',
                    name: 'run_command',
                    kind: 'execute',
                    title: 'pnpm test',
                    status: 'completed',
                    content: [],
                  },
                ],
              },
            ],
          },
        ]}
      />,
    );

    // Consecutive thoughts and tool calls collapse into a single process row by default
    expect(container.querySelectorAll('[data-process-group="true"]')).toHaveLength(1);
    expect(screen.queryByText('Hidden reasoning body')).toBeNull();
    expect(screen.queryByText('Read README.md')).toBeNull();
    expect(screen.queryByText('pnpm test')).toBeNull();

    // Clicking the single collapsed trigger reveals all chronological steps
    const trigger = container.querySelector('[data-process-group="true"] button')!;
    fireEvent.click(trigger);
    expect(screen.getByText('Read README.md')).toBeDefined();
    expect(screen.getByText('pnpm test')).toBeDefined();
  });

  it('renders a standalone single tool call directly without a redundant group wrapper', () => {
    const { container } = render(
      <MessageBubble
        sessionId="s1"
        messages={[
          {
            id: 'm-single',
            role: 'agent',
            timestamp: 1,
            parts: [
              {
                type: 'tool_calls',
                toolCalls: [
                  {
                    toolCallId: 'tc-solo',
                    name: 'edit_file',
                    kind: 'edit',
                    title: 'File src/main.ts',
                    status: 'completed',
                    content: [],
                  },
                ],
              },
            ],
          },
        ]}
      />,
    );

    expect(container.querySelector('[data-process-group="true"]')).toBeNull();
    expect(container.querySelector('[data-tool-kind="edit"]')).not.toBeNull();
    expect(screen.getByText('File src/main.ts')).toBeDefined();
  });

  it('synchronously reflects live initiation, parallel progress, failures, and final settled state on the process row', () => {
    const { container, rerender } = render(
      <MessageBubble
        sessionId="s1"
        isStreaming={true}
        messages={[
          {
            id: 'm-live',
            role: 'agent',
            timestamp: 1,
            parts: [
              { type: 'thought', thought: [{ type: 'text', text: 'Plan' }] },
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc-1', name: 'read_file', kind: 'read', title: 'File a.ts', status: 'pending', content: [] },
                ],
              },
            ],
          },
        ]}
      />,
    );

    // 1. Initiation: immediately shows pending state & target
    expect(container.querySelector('[data-process-state="running"]')).not.toBeNull();
    expect(screen.getByText('File a.ts')).toBeDefined();
    expect(screen.getByText('Pending')).toBeDefined();

    // 2. First fails while two new tools run in parallel: immediately shows live progress + failure
    rerender(
      <MessageBubble
        sessionId="s1"
        isStreaming={true}
        messages={[
          {
            id: 'm-live',
            role: 'agent',
            timestamp: 1,
            parts: [
              { type: 'thought', thought: [{ type: 'text', text: 'Plan' }] },
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc-1', name: 'read_file', kind: 'read', title: 'File a.ts', status: 'failed', content: [] },
                  { toolCallId: 'tc-2', name: 'edit_file', kind: 'edit', title: 'File b.ts', status: 'in_progress', content: [] },
                  { toolCallId: 'tc-3', name: 'run_command', kind: 'execute', title: 'pnpm test', status: 'in_progress', content: [] },
                ],
              },
            ],
          },
        ]}
      />,
    );
    expect(container.querySelector('[data-process-state="running"]')).not.toBeNull();
    expect(screen.getByText('pnpm test')).toBeDefined();
    expect(screen.getByText('Running +1')).toBeDefined();
    expect(screen.getByText('1/3')).toBeDefined();
    expect(screen.getByText('1 failed')).toBeDefined();

    // 3. All tools settle while turn is still streaming: stays running (Working…) without premature done flip
    rerender(
      <MessageBubble
        sessionId="s1"
        isStreaming={true}
        messages={[
          {
            id: 'm-live',
            role: 'agent',
            timestamp: 1,
            parts: [
              { type: 'thought', thought: [{ type: 'text', text: 'Plan' }] },
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc-1', name: 'read_file', kind: 'read', title: 'File a.ts', status: 'failed', content: [] },
                  { toolCallId: 'tc-2', name: 'edit_file', kind: 'edit', title: 'File b.ts', status: 'completed', content: [] },
                  { toolCallId: 'tc-3', name: 'run_command', kind: 'execute', title: 'pnpm test', status: 'completed', content: [] },
                ],
              },
            ],
          },
        ]}
      />,
    );
    expect(container.querySelector('[data-process-state="running"]')).not.toBeNull();
    expect(screen.getByText('Working…')).toBeDefined();
    expect(screen.getByText('1 failed')).toBeDefined();

    // 4. Turn completes: settles into quiet final outcome summarizing completed + failed counts
    rerender(
      <MessageBubble
        sessionId="s1"
        isStreaming={false}
        messages={[
          {
            id: 'm-live',
            role: 'agent',
            timestamp: 1,
            parts: [
              { type: 'thought', thought: [{ type: 'text', text: 'Plan' }] },
              {
                type: 'tool_calls',
                toolCalls: [
                  { toolCallId: 'tc-1', name: 'read_file', kind: 'read', title: 'File a.ts', status: 'failed', content: [] },
                  { toolCallId: 'tc-2', name: 'edit_file', kind: 'edit', title: 'File b.ts', status: 'completed', content: [] },
                  { toolCallId: 'tc-3', name: 'run_command', kind: 'execute', title: 'pnpm test', status: 'completed', content: [] },
                ],
              },
            ],
          },
        ]}
      />,
    );
    expect(container.querySelector('[data-process-state="failed"]')).not.toBeNull();
    expect(screen.getByText('1 failed')).toBeDefined();
    expect(screen.getByText('2/3 done')).toBeDefined();
  });
});
