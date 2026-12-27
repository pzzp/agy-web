import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@acp-components/core';
import {
  InternalEventBlock,
  SystemRulesHeaderBar,
  groupInternalEventsByRound,
  interleaveRoundItems,
} from './InternalEventBlock';

describe('InternalEventBlock', () => {
  it('renders compaction collapsed by default and lazy-loads full content when truncated', async () => {
    const onLoadFullContent = vi.fn(async () => '# Full Summary\n\nAll details preserved.');
    render(
      <InternalEventBlock
        event={{
          stepIndex: 226,
          kind: 'compaction',
          userTurnIndex: 5,
          createdAt: '2026-12-23T10:00:00.000Z',
          content: '# Truncated preview…',
          truncated: true,
          tokens: { input: 12000, output: 1800 },
        }}
        isZh={true}
        onLoadFullContent={onLoadFullContent}
      />,
    );

    const toggle = screen.getByRole('button', { name: /上下文压缩/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/Full Summary/)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(onLoadFullContent).toHaveBeenCalledTimes(1);
    expect(onLoadFullContent).toHaveBeenCalledWith(226);

    await waitFor(() => {
      expect(screen.getByText('Full Summary')).toBeDefined();
      expect(screen.getByText('All details preserved.')).toBeDefined();
    });

    // Collapsing and re-expanding reuses the already-fetched full content.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(onLoadFullContent).toHaveBeenCalledTimes(1);
  });

  it('renders agent_message with sender label and expands to reveal body', () => {
    render(
      <InternalEventBlock
        event={{
          stepIndex: 42,
          kind: 'agent_message',
          userTurnIndex: 2,
          sender: '2f5880c3-184b-41e3-bca8-276d51d718e1',
          senderLabel: 'Research Rule Check',
          content: 'Subagent finished checking **all rules**.',
        }}
        isZh={false}
      />,
    );

    const toggle = screen.getByRole('button', { name: /Agent message · Research Rule Check/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText(/Subagent finished checking/)).toBeDefined();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('all rules')).toBeDefined();
  });

  it('renders system_notice collapsed and expands on click', () => {
    render(
      <InternalEventBlock
        event={{
          stepIndex: 88,
          kind: 'system_notice',
          userTurnIndex: 3,
          content: 'All subagents were stopped due to user cancellation.',
        }}
        isZh={true}
      />,
    );

    const toggle = screen.getByRole('button', { name: /系统通知/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('SystemRulesHeaderBar', () => {
  it('renders nothing when no rules or web prompt appendix are active', () => {
    const { container } = render(
      <SystemRulesHeaderBar rules={[]} isZh={true} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('expands to show active rules, inline preview, file open action, and web prompt appendix', () => {
    const onNavigateFile = vi.fn();
    render(
      <SystemRulesHeaderBar
        rules={[
          {
            path: '/home/user/.gemini/config/plugins/engineering-principles/rules/AGENTS.md',
            label: 'engineering-principles/AGENTS.md',
            scope: 'global',
            content: '## Principles\nKeep diffs minimal.',
          },
        ]}
        webPromptAppend="Use Mermaid diagrams when helpful."
        isZh={true}
        cwd="/workspace/demo-project"
        onNavigateFile={onNavigateFile}
      />,
    );

    const headerBtn = screen.getByRole('button', { name: /系统规则与提示词 \(2\)/ });
    expect(headerBtn.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(headerBtn);
    expect(headerBtn.getAttribute('aria-expanded')).toBe('true');

    // Expand rule content inline
    const ruleBtn = screen.getByRole('button', { name: /engineering-principles\/AGENTS\.md/ });
    fireEvent.click(ruleBtn);
    expect(screen.getByText('Keep diffs minimal.')).toBeDefined();

    // Click Open file button
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }));
    expect(onNavigateFile).toHaveBeenCalledWith(
      '/home/user/.gemini/config/plugins/engineering-principles/rules/AGENTS.md',
    );

    // Expand web prompt appendix
    const webBtn = screen.getByRole('button', { name: /网页端附加系统提示词/ });
    fireEvent.click(webBtn);
    expect(screen.getByText('Use Mermaid diagrams when helpful.')).toBeDefined();
  });
});

function makeAgentMsg(id: string, timestamp = 0, protocolMessageId?: string): Message {
  return {
    id,
    role: 'agent',
    timestamp,
    parts: [{ type: 'content', content: [{ type: 'text', text: id } as never] }],
    ...(protocolMessageId ? { protocolMessageId } : {}),
  };
}

describe('internal event timeline ordering', () => {
  it('interleaves subagent messages and agent replies chronologically using ACP v1 step-N message IDs', () => {
    const agentMessages = [
      makeAgentMsg('step-2116', 1000),
      makeAgentMsg('step-2118', 1000),
      makeAgentMsg('step-2120', 1000),
      makeAgentMsg('step-2137', 1000),
    ];
    const events = [
      {
        stepIndex: 2117,
        kind: 'agent_message' as const,
        userTurnIndex: 57,
        senderLabel: 'Cold R9 Stage 2/3',
        content: 'Part 2 LGTM',
      },
      {
        stepIndex: 2119,
        kind: 'agent_message' as const,
        userTurnIndex: 57,
        senderLabel: 'Cold R9 Core',
        content: 'Part 1 LGTM',
      },
    ];

    const segments = interleaveRoundItems(agentMessages, events);
    expect(
      segments.map((s) =>
        s.type === 'event' ? `ev:${s.event.stepIndex}` : `msgs:${s.messages.map((m) => m.id).join(',')}`,
      ),
    ).toEqual([
      'msgs:step-2116',
      'ev:2117',
      'msgs:step-2118',
      'ev:2119',
      'msgs:step-2120,step-2137',
    ]);
  });

  it('orders trailing live agent messages against event timestamps without disturbing replayed messages', () => {
    const t1 = Date.parse('2026-12-24T01:00:10Z');
    const t2 = Date.parse('2026-12-24T01:00:30Z');
    const agentMessages = [
      makeAgentMsg('step-10', Date.parse('2026-12-24T01:05:00Z')), // replay timestamp is later than event
      makeAgentMsg('live-uuid-1', t1),
      makeAgentMsg('live-uuid-2', t2),
    ];
    const events = [
      {
        stepIndex: 12,
        kind: 'agent_message' as const,
        userTurnIndex: 0,
        createdAt: '2026-12-24T01:00:20Z',
        content: 'Subagent finished',
      },
    ];

    const segments = interleaveRoundItems(agentMessages, events);
    expect(
      segments.map((s) =>
        s.type === 'event' ? `ev:${s.event.stepIndex}` : `msgs:${s.messages.map((m) => m.id).join(',')}`,
      ),
    ).toEqual(['msgs:step-10,live-uuid-1', 'ev:12', 'msgs:live-uuid-2']);
  });

  it('groups events into the matching round using step ranges and userTurnIndex fallback', () => {
    const rounds = [
      { userMessage: makeAgentMsg('u0', 0), agentMessages: [makeAgentMsg('step-10'), makeAgentMsg('step-20')] },
      { userMessage: makeAgentMsg('u1', 0), agentMessages: [makeAgentMsg('step-30'), makeAgentMsg('step-50')] },
    ];
    const grouped = groupInternalEventsByRound(rounds, [
      { stepIndex: 15, kind: 'compaction', userTurnIndex: 0, content: 'c1' },
      { stepIndex: 25, kind: 'compaction', userTurnIndex: 1, content: 'c-before-first-agent' },
      { stepIndex: 40, kind: 'agent_message', userTurnIndex: 1, content: 'sub' },
    ]);
    expect(grouped.get(0)?.map((e) => e.stepIndex)).toEqual([15]);
    expect(grouped.get(1)?.map((e) => e.stepIndex)).toEqual([25, 40]);
  });

  it('places pre-planner system_notice events by stepIndex/turnStartStepIndex without stacking them in the last round when userTurnIndex drifts', () => {
    // Mirrors e03044f6 tail window: global rounds 450..453 while transcript userTurnIndex drifted by +2.
    const rounds = [
      { userMessage: makeAgentMsg('u450'), agentMessages: [makeAgentMsg('step-13372'), makeAgentMsg('step-13693')] },
      { userMessage: makeAgentMsg('u451'), agentMessages: [makeAgentMsg('step-13696'), makeAgentMsg('step-13702')] },
      { userMessage: makeAgentMsg('u452'), agentMessages: [makeAgentMsg('step-13705'), makeAgentMsg('step-13707')] },
      { userMessage: makeAgentMsg('u453'), agentMessages: [makeAgentMsg('step-13709'), makeAgentMsg('step-13713')] },
    ];
    const grouped = groupInternalEventsByRound(
      rounds,
      [
        // Unloaded earlier round event (must not leak into loaded window)
        { stepIndex: 13179, turnStartStepIndex: 13170, kind: 'compaction', userTurnIndex: 451, content: 'old' },
        // Restart notice right between round 450 (max 13693) and round 451 (min 13696)
        { stepIndex: 13695, turnStartStepIndex: 13694, kind: 'system_notice', userTurnIndex: 453, content: 'restart 1' },
        // Restart notice right between round 451 (max 13702) and round 452 (min 13705)
        { stepIndex: 13704, turnStartStepIndex: 13703, kind: 'system_notice', userTurnIndex: 454, content: 'restart 2' },
      ],
      450,
    );

    expect(grouped.get(450)).toBeUndefined();
    expect(grouped.get(451)?.map((e) => e.stepIndex)).toEqual([13695]);
    expect(grouped.get(452)?.map((e) => e.stepIndex)).toEqual([13704]);
    expect(grouped.get(453)).toBeUndefined();
  });
});
