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

    const groupBtn = screen.getByRole('button', { name: /2 tool calls|已执行 2 项工具调用/i });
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

  it('keeps thoughts and single tool calls collapsed by default and expands them on click', () => {
    render(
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
            ],
          },
        ]}
      />,
    );

    // Both thought content and individual tool call card start collapsed
    expect(screen.queryByText('Hidden reasoning body')).toBeNull();
    expect(screen.queryByText('Read README.md')).toBeNull();

    // Clicking the tool group summary expands the individual tool card
    fireEvent.click(screen.getByRole('button', { name: /1 tool call|已执行 1 项工具调用/i }));
    expect(screen.getByText('Read README.md')).toBeDefined();
  });
});
