import { describe, it, expect } from 'vitest';
import { sessionStore } from '../store/sessionStore';
import { fetchHistoricalRounds } from '../actions/sessions';
import type { AcpClient } from '../client/AcpClient';
import {
  applyToolCallPatchesToMessages,
  materializeUpdatesToMessages,
  reconcileRoundToolCallPatches,
} from './replayUpdates';

describe('materializeUpdatesToMessages', () => {
  it('reconstructs user image+text, thought, merged agent text, tool call updates, and notices', () => {
    const messages = materializeUpdatesToMessages(
      [
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'base64data', mimeType: 'image/png' },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Describe this screenshot' },
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'step-10',
          content: { type: 'text', text: 'Inspecting ' },
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'step-10',
          content: { type: 'text', text: 'image...' },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Read file',
          kind: 'read',
          status: 'in_progress',
          content: [],
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
        },
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-12',
          content: { type: 'text', text: 'Hello ' },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-12',
          content: { type: 'text', text: 'world!' },
        },
        {
          sessionUpdate: 'notice',
          title: 'Rate limit warning',
          description: 'Slowing down',
          severity: 'warning',
        },
      ],
      'hist-r3',
    );

    expect(messages).toHaveLength(4);

    // 1. User message kept image + text in a single content part
    expect(messages[0].role).toBe('user');
    expect(messages[0].parts).toEqual([
      {
        type: 'content',
        content: [
          { type: 'image', data: 'base64data', mimeType: 'image/png' },
          { type: 'text', text: 'Describe this screenshot' },
        ],
      },
    ]);

    // 2. Thought message merged text chunks, kept protocolMessageId, and attached updated tool call
    expect(messages[1].role).toBe('agent');
    expect(messages[1].protocolMessageId).toBe('step-10');
    expect(messages[1].parts[0]).toEqual({
      type: 'thought',
      thought: [{ type: 'text', text: 'Inspecting image...' }],
    });
    expect(messages[1].parts[1]).toMatchObject({
      type: 'tool_calls',
      toolCalls: [
        {
          toolCallId: 'tc-1',
          title: 'Read file',
          status: 'completed',
        },
      ],
    });

    // 3. Agent text reply merged cleanly
    expect(messages[2].role).toBe('agent');
    expect(messages[2].protocolMessageId).toBe('step-12');
    expect(messages[2].parts).toEqual([
      { type: 'content', content: [{ type: 'text', text: 'Hello world!' }] },
    ]);

    // 4. Notice materialized as system message
    expect(messages[3].role).toBe('system');
    expect(messages[3].parts[0]).toEqual({
      type: 'notice',
      title: 'Rate limit warning',
      description: 'Slowing down',
      severity: 'warning',
    });
  });

  it('splits back-to-back unkeyed user text prompts into distinct messages', () => {
    const messages = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First' } },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second' } },
      ],
      'hist-r0',
    );

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('user');
    expect(messages[0].id).not.toBe(messages[1].id);
  });

  it('reconciles cross-round tool_call_update completions across tail loads and historical round batches', async () => {
    const sid = 'sess-cross-round-tc';
    sessionStore.getState().resetSessionForReload(sid);
    sessionStore.getState().setWindowedHistoryMeta(sid, { turnIndex: [], loadedFromRound: 508 });

    // Simulate tail round 508 arriving FIRST with a `tool_call_update` completing a command
    // that was launched in round 507 (not yet loaded).
    sessionStore.getState().updateToolCall(sid, 'call_507', { status: 'completed' });

    const mockClient = {
      initialization: { _meta: { acpBridge: { windowedHistory: true } } },
      extMethod: async (_method: string, params: { indices: number[] }) => ({
        ok: true,
        totalRounds: 512,
        rounds: params.indices.map((index) => {
          if (index === 502) {
            return {
              index: 502,
              updates: [
                { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Build 1' } },
                {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call_502',
                  kind: 'execute',
                  name: 'run_command',
                  title: 'ninja build',
                  status: 'in_progress',
                },
              ],
            };
          }
          if (index === 503) {
            return {
              index: 503,
              updates: [
                { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Follow up' } },
                {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call_502',
                  status: 'completed',
                },
              ],
            };
          }
          if (index === 507) {
            return {
              index: 507,
              updates: [
                { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Build 2' } },
                {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call_507',
                  kind: 'execute',
                  name: 'run_command',
                  title: 'ninja rebuild',
                  status: 'in_progress',
                },
              ],
            };
          }
          return { index, updates: [] };
        }),
      }),
    } as unknown as AcpClient;

    const fetched = await fetchHistoricalRounds(mockClient, sid, [502, 503, 507]);
    const r502Tool = fetched.get(502)?.[1]?.parts[0];
    const r507Tool = fetched.get(507)?.[1]?.parts[0];
    expect(r502Tool?.type === 'tool_calls' && r502Tool.toolCalls[0].status).toBe('completed');
    expect(r507Tool?.type === 'tool_calls' && r507Tool.toolCalls[0].status).toBe('completed');

    // Also verify `prependHistoricalMessages` heals an unpatched round 507 using `orphanedToolCallUpdates`
    const unpatched507 = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Build 2' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_507',
          kind: 'execute',
          name: 'run_command',
          title: 'ninja rebuild',
          status: 'in_progress',
        },
      ],
      'hist-r507-raw',
    );
    const r502Msgs = fetched.get(502) ?? [];
    sessionStore.getState().prependHistoricalMessages(sid, [...r502Msgs, ...unpatched507], 502);
    const data = sessionStore.getState().sessions.get(sid)!;
    expect(data.pendingToolCalls.get('call_502')?.status).toBe('completed');
    expect(data.pendingToolCalls.get('call_507')?.status).toBe('completed');
    expect(data.orphanedToolCallUpdates.size).toBe(0);

    // Sanity check helper export directly
    const patches = new Map([['call_x', { status: 'failed' as const }]]);
    const patched = applyToolCallPatchesToMessages(
      [
        {
          id: 'm1',
          role: 'agent',
          timestamp: 0,
          parts: [
            {
              type: 'tool_calls',
              toolCalls: [{ toolCallId: 'call_x', title: 'cmd', kind: 'execute', status: 'in_progress', content: [] }],
            },
          ],
        },
      ],
      patches,
    );
    expect(patched[0].parts[0].type === 'tool_calls' && patched[0].parts[0].toolCalls[0].status).toBe('failed');
    expect(patches.size).toBe(0);
  });

  it('preserves newest status precedence and propagates cross-batch orphan patches to earlier rounds', () => {
    const sid = 'sess-cross-batch-tc';
    sessionStore.getState().resetSessionForReload(sid);
    sessionStore.getState().setWindowedHistoryMeta(sid, { turnIndex: [], loadedFromRound: 508 });

    // Tail round 508 already finalized `call_501` as `completed`.
    sessionStore.getState().updateToolCall(sid, 'call_501', { status: 'completed' });

    // Batch [502..503] contains an older intermediate `in_progress` update for `call_501`
    // in round 502 plus a `failed` update for `call_500` in round 503.
    const r502Orphans = new Map<string, Partial<import('../types').ToolCallState>>();
    const r502Msgs = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'R502' } },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_501',
          status: 'in_progress',
          title: 'Intermediate title',
        },
      ],
      'hist-r502',
      { orphanToolCallUpdates: r502Orphans },
    );
    const r503Orphans = new Map<string, Partial<import('../types').ToolCallState>>();
    const r503Msgs = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'R503' } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'call_500', status: 'failed' },
      ],
      'hist-r503',
      { orphanToolCallUpdates: r503Orphans },
    );

    const batchRounds = new Map([
      [502, r502Msgs],
      [503, r503Msgs],
    ]);
    const orphanByRound = new Map([
      [502, Array.from(r502Orphans.entries())],
      [503, Array.from(r503Orphans.entries())],
    ]);
    const storeOrphans = sessionStore.getState().sessions.get(sid)!.orphanedToolCallUpdates;
    const unresolved = reconcileRoundToolCallPatches(batchRounds, orphanByRound, storeOrphans);

    // Newer `completed` status from tail wins over older `in_progress` intermediate update,
    // while retaining non-conflicting fields like `title`.
    expect(unresolved.get('call_501')).toMatchObject({
      status: 'completed',
      title: 'Intermediate title',
    });
    expect(unresolved.get('call_500')).toMatchObject({ status: 'failed' });

    sessionStore.getState().prependHistoricalMessages(sid, [...r502Msgs, ...r503Msgs], 502, unresolved);

    // Next scroll batch loads rounds 500 and 501; both must heal cleanly.
    const earlierMsgs = materializeUpdatesToMessages(
      [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'R500' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_500',
          kind: 'execute',
          title: 'Cmd 500',
          status: 'in_progress',
        },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'R501' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_501',
          kind: 'execute',
          title: 'Cmd 501',
          status: 'in_progress',
        },
      ],
      'hist-r500-501',
    );
    sessionStore.getState().prependHistoricalMessages(sid, earlierMsgs, 500);
    const data = sessionStore.getState().sessions.get(sid)!;
    expect(data.pendingToolCalls.get('call_500')?.status).toBe('failed');
    expect(data.pendingToolCalls.get('call_501')?.status).toBe('completed');
    expect(data.orphanedToolCallUpdates.size).toBe(0);
  });

  it('materializes plan_update and plan_removed using the same shared reducer semantics as sessionStore', () => {
    const messages = materializeUpdatesToMessages(
      [
        {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'plan-1',
            entries: [{ content: 'Step 1', priority: 'medium', status: 'in_progress' }],
          },
        },
        {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'plan-1',
            entries: [{ content: 'Step 1', priority: 'medium', status: 'completed' }],
          },
        },
        {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'plan-2',
            entries: [{ content: 'Step 2', priority: 'low', status: 'pending' }],
          },
        },
        {
          sessionUpdate: 'plan_removed',
          planId: 'plan-1',
        },
      ],
      'hist-plan',
    );

    expect(messages).toHaveLength(1);
    expect(messages[0].parts).toEqual([
      {
        type: 'plan',
        planId: 'plan-2',
        plan: [{ content: 'Step 2', priority: 'low', status: 'pending' }],
      },
    ]);
  });

  it('extracts update_steps tool_call plans during offline round materialization', () => {
    const messages = materializeUpdatesToMessages(
      [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-steps-1',
          title: 'Run update_steps',
          status: 'completed',
          rawInput: {
            steps: [
              { title: 'Inspect contracts', status: 'done' },
              { title: 'Implement fix', status: 'in_progress' },
            ],
          },
        },
      ],
      'hist-steps',
    );

    const planParts = messages.flatMap((m) => m.parts).filter((p) => p.type === 'plan');
    expect(planParts).toHaveLength(1);
    expect(planParts[0].plan).toEqual([
      { content: 'Inspect contracts', priority: 'medium', status: 'completed' },
      { content: 'Implement fix', priority: 'medium', status: 'in_progress' },
    ]);
  });

  it('deduplicates identical update_steps plans across tool_call + tool_call_update and merges partial patches', () => {
    const messages = materializeUpdatesToMessages(
      [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-steps-2',
          title: 'Run update_steps',
          status: 'in_progress',
          rawInput: {
            steps: [
              { title: 'Step A', status: 'in_progress' },
            ],
          },
        },
        // Completion update repeats identical steps -> must NOT create a duplicate plan card
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-steps-2',
          status: 'completed',
          rawInput: {
            steps: [
              { title: 'Step A', status: 'in_progress' },
            ],
          },
        },
        // Partial update changes step status without repeating title -> must still extract via merged ToolCallState
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-steps-2',
          status: 'completed',
          rawInput: {
            steps: [
              { title: 'Step A', status: 'done' },
            ],
          },
        },
      ],
      'hist-steps-dedup',
    );

    const planParts = messages.flatMap((m) => m.parts).filter((p) => p.type === 'plan');
    expect(planParts).toHaveLength(2);
    expect(planParts[0].plan).toEqual([{ content: 'Step A', priority: 'medium', status: 'in_progress' }]);
    expect(planParts[1].plan).toEqual([{ content: 'Step A', priority: 'medium', status: 'completed' }]);
  });
});
