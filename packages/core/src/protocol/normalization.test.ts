import { describe, expect, it } from 'vitest';
import type * as v1 from '@agentclientprotocol/sdk/unstable';
import { normalizeCapabilities as normalizeV1Capabilities, normalizeUpdate as normalizeV1Update, toContent, toMcpServers } from './v1/normalize';

describe('protocol-independent domain mapping', () => {
  it('preserves v1 child outcomes, errors, usage and snapshot metadata', () => {
    const state: v1.StateUpdate = { state: 'idle', stopReason: 'error',
      error: { code: -32603, message: 'Worker failed', data: { retryable: true } },
      usage: { totalTokens: 5, inputTokens: 3, outputTokens: 2, thoughtTokens: 1 }, _meta: { source: 'worker', nullable: null } };
    expect(normalizeV1Update({ sessionUpdate: 'subagent_update', sessionId: 'child', state }))
      .toMatchObject({ type: 'subagent', subagent: { sessionId: 'child', state } });
    const missing = normalizeV1Update({ sessionUpdate: 'subagent_update', sessionId: 'child' });
    expect(missing.type === 'subagent' && missing.subagent).not.toHaveProperty('state');
    expect(normalizeV1Update({ sessionUpdate: 'subagent_update', sessionId: 'child', state: null }))
      .toMatchObject({ subagent: { state: null } });
    expect(normalizeV1Update({ sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'requires_action', _meta: { waiting: true } } }))
      .toMatchObject({ subagent: { state: { state: 'requires_action', _meta: { waiting: true } } } });
    expect(normalizeV1Update({ sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'unknown', _meta: null } }))
      .toMatchObject({ subagent: { state: { state: 'unknown', _meta: null } } });
  });

  it('normalizes v1 capability booleans', () => {
    const v1Caps = normalizeV1Capabilities({ sessionCapabilities: { fork: {}, delete: {}, archive: {} }, promptCapabilities: { image: true }, providers: {} });
    expect(v1Caps).toMatchObject({ sessionCapabilities: { fork: true, delete: true, archive: true, status: false }, promptCapabilities: { image: true }, providers: true });
  });

  it('rejects unsupported content block variants when converting to v1 wire shape', () => {
    expect(() => toContent({ type: 'skill', name: 'review' })).toThrow(/v1/);
    expect(() => toContent({ type: 'text', text: 'private', annotations: { audience: ['_private'] } })).toThrow(/audience/);
  });

  it('normalizes markdown plan updates', () => {
    const plan = { type: 'markdown' as const, planId: 'p', content: '# Plan', path: '/plan.md' };
    expect(normalizeV1Update({ sessionUpdate: 'plan_update', plan })).toMatchObject({
      type: 'plan',
      planId: 'p',
      markdown: '# Plan',
      path: '/plan.md',
    });
  });

  it('keeps v1 message IDs for distinguishing sequential messages', () => {
    expect(normalizeV1Update({ sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'a' } }))
      .toMatchObject({ type: 'message_chunk', messageId: 'a' });
  });

  it('converts domain stdio MCP declarations back to the v1 wire shape', () => {
    expect(toMcpServers([{ type: 'stdio', name: 'local', command: '/bin/mcp', env: { TOKEN: 'value' } }])).toEqual([
      { name: 'local', command: '/bin/mcp', args: [], env: [{ name: 'TOKEN', value: 'value' }] },
    ]);
  });
});
