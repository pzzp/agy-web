import type * as acp from '@agentclientprotocol/sdk/unstable';
import { normalizeUpdate } from '../protocol/v1/normalize';
import type { ContentBlock, Message, ToolCallState, ToolCallUpdate } from '../types';

function appendBlockToPart(blocks: ContentBlock[], block: ContentBlock): ContentBlock[] {
  if (blocks.length > 0) {
    const last = blocks[blocks.length - 1];
    if (last.type === 'text' && block.type === 'text') {
      const hasAnnotations = 'annotations' in block && block.annotations != null;
      if (!hasAnnotations) {
        return [...blocks.slice(0, -1), { ...last, text: last.text + block.text }];
      }
    }
  }
  return [...blocks, block];
}

function toolCallPatch(update: ToolCallUpdate): Partial<ToolCallState> {
  const { title, kind, status, content, locations, canCancel, ...rest } = update;
  return {
    ...rest,
    ...(title !== undefined && { title: title ?? '' }),
    ...(kind !== undefined && { kind: kind ?? 'other' }),
    ...(status !== undefined && { status: status ?? 'pending' }),
    ...(content !== undefined && { content: content ?? [] }),
    ...(locations !== undefined && { locations: locations ?? [] }),
    ...(canCancel !== undefined && { canCancel: canCancel ?? false }),
  };
}

export function mergeToolCallPatch(
  base: Partial<ToolCallState>,
  patch: Partial<ToolCallState>,
): Partial<ToolCallState> {
  return {
    ...base,
    ...patch,
    ...('content' in patch ? { content: patch.content ?? [] } : {}),
    ...('locations' in patch ? { locations: patch.locations ?? [] } : {}),
  };
}

/**
 * Apply pending out-of-order `tool_call_update` patches onto any matching
 * `tool_calls` parts inside `messages`, consuming applied entries from `patches`.
 */
export function applyToolCallPatchesToMessages(
  messages: readonly Message[],
  patches: Map<string, Partial<ToolCallState>>,
): Message[] {
  if (patches.size === 0 || messages.length === 0) return messages as Message[];
  const applied = new Set<string>();
  let anyMsgChanged = false;
  const nextMessages = messages.map((msg) => {
    let msgChanged = false;
    const nextParts = msg.parts.map((part) => {
      if (part.type !== 'tool_calls') return part;
      let partChanged = false;
      const nextToolCalls = part.toolCalls.map((tc) => {
        const patch = patches.get(tc.toolCallId);
        if (!patch) return tc;
        partChanged = true;
        applied.add(tc.toolCallId);
        return {
          ...tc,
          ...patch,
          content: 'content' in patch ? (patch.content ?? []) : tc.content,
          locations: 'locations' in patch ? (patch.locations ?? []) : tc.locations,
          expanded: tc.expanded,
        };
      });
      if (!partChanged) return part;
      msgChanged = true;
      return { ...part, toolCalls: nextToolCalls };
    });
    if (!msgChanged) return msg;
    anyMsgChanged = true;
    return { ...msg, parts: nextParts };
  });
  for (const id of applied) {
    patches.delete(id);
  }
  return anyMsgChanged ? nextMessages : (messages as Message[]);
}

/**
 * Reconcile cross-round `tool_call_update` patches across a map of historical
 * rounds from newest to oldest, seeded with any already-known patches from
 * newer rounds (e.g. `sessionStore.orphanedToolCallUpdates`).
 *
 * Updates `roundsByIndex` in place when a round's messages are patched and
 * returns the remaining unresolved patches targeting rounds earlier than this
 * set (with newer updates always taking precedence over older ones).
 */
export function reconcileRoundToolCallPatches(
  roundsByIndex: Map<number, Message[]>,
  orphanUpdatesByRound: ReadonlyMap<
    number,
    ReadonlyArray<readonly [string, Partial<ToolCallState>]>
  >,
  newerOrphans?: ReadonlyMap<string, Partial<ToolCallState>>,
): Map<string, Partial<ToolCallState>> {
  const pending = new Map<string, Partial<ToolCallState>>();
  if (newerOrphans) {
    for (const [id, patch] of newerOrphans) {
      pending.set(id, { ...patch });
    }
  }
  const descIndices = Array.from(roundsByIndex.keys()).sort((a, b) => b - a);
  for (const idx of descIndices) {
    const msgs = roundsByIndex.get(idx);
    if (msgs && pending.size > 0) {
      const patched = applyToolCallPatchesToMessages(msgs, pending);
      if (patched !== msgs) {
        roundsByIndex.set(idx, patched);
      }
    }
    const roundOrphans = orphanUpdatesByRound.get(idx);
    if (roundOrphans) {
      for (const [id, olderPatch] of roundOrphans) {
        const newerPatch = pending.get(id);
        pending.set(
          id,
          newerPatch ? mergeToolCallPatch(olderPatch, newerPatch) : { ...olderPatch },
        );
      }
    }
  }
  return pending;
}

export interface MaterializeUpdatesOptions {
  /**
   * Optional collector for `tool_call_update` patches whose creating `tool_call`
   * occurred in an earlier round outside `rawUpdates` (e.g., background commands
   * that finish in a later round after a user steer/message).
   */
  orphanToolCallUpdates?: Map<string, Partial<ToolCallState>>;
}

/**
 * Materialize an ordered list of raw ACP v1 `session/update` payloads (for one
 * or more completed historical rounds) into frontend `Message[]`, reusing the
 * exact `normalizeUpdate` protocol normalizer without touching live stores.
 */
export function materializeUpdatesToMessages(
  rawUpdates: readonly unknown[],
  idPrefix: string,
  options?: MaterializeUpdatesOptions,
): Message[] {
  const messages: Message[] = [];
  const toolCalls = new Map<string, ToolCallState>();
  const lastMsgId: Partial<Record<'user' | 'agent' | 'thought', string>> = {};
  let msgSeq = 0;

  const nextId = (tag: string): string => `${idPrefix}-${tag}-${msgSeq++}`;

  const clearOtherRoles = (keep: 'user' | 'agent' | 'thought') => {
    for (const role of ['user', 'agent', 'thought'] as const) {
      if (role !== keep) delete lastMsgId[role];
    }
  };

  const findMessageIndex = (id: string): number => {
    if (messages.length > 0 && messages[messages.length - 1].id === id) {
      return messages.length - 1;
    }
    return messages.findIndex((m) => m.id === id);
  };

  for (const raw of rawUpdates) {
    if (!raw || typeof raw !== 'object') continue;
    const rawObj = raw as { sessionUpdate?: unknown };
    if (typeof rawObj.sessionUpdate !== 'string') continue;

    const update = normalizeUpdate(rawObj as acp.SessionUpdate);

    switch (update.type) {
      case 'message_chunk': {
        const { entity, messageId, content } = update;
        const role: Message['role'] = entity === 'user' ? 'user' : 'agent';
        const isThought = entity === 'thought';
        clearOtherRoles(entity);

        if (entity === 'user' && !messageId && lastMsgId.user) {
          const existingIdx = findMessageIndex(lastMsgId.user);
          const existingMsg = existingIdx >= 0 ? messages[existingIdx] : undefined;
          const hasText = Boolean(
            existingMsg?.parts.some(
              (p) => p.type === 'content' && p.content.some((b) => b.type === 'text'),
            ),
          );
          if (hasText) {
            delete lastMsgId.user;
          }
        }

        let targetId: string;
        if (messageId) {
          targetId = `${idPrefix}-${messageId}`;
          lastMsgId[entity] = targetId;
        } else if (lastMsgId[entity]) {
          targetId = lastMsgId[entity]!;
        } else {
          targetId = nextId(entity);
          lastMsgId[entity] = targetId;
        }

        const idx = findMessageIndex(targetId);
        if (idx < 0) {
          messages.push({
            id: targetId,
            role,
            parts: isThought
              ? [{ type: 'thought', thought: [content] }]
              : [{ type: 'content', content: [content] }],
            timestamp: 0,
            ...(messageId ? { protocolMessageId: messageId } : {}),
          });
        } else {
          const msg = messages[idx];
          const lastPart = msg.parts[msg.parts.length - 1];
          if (isThought && lastPart?.type === 'thought') {
            msg.parts = [
              ...msg.parts.slice(0, -1),
              { ...lastPart, thought: appendBlockToPart(lastPart.thought, content) },
            ];
          } else if (!isThought && lastPart?.type === 'content') {
            msg.parts = [
              ...msg.parts.slice(0, -1),
              { ...lastPart, content: appendBlockToPart(lastPart.content, content) },
            ];
          } else {
            msg.parts = [
              ...msg.parts,
              isThought
                ? { type: 'thought', thought: [content] }
                : { type: 'content', content: [content] },
            ];
          }
        }
        break;
      }

      case 'tool_call': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        const { toolCallId } = update.toolCall;
        const patch = toolCallPatch(update.toolCall);
        const existing = toolCalls.get(toolCallId);

        if (existing) {
          const updated: ToolCallState = {
            ...existing,
            ...patch,
            content: 'content' in patch ? (patch.content ?? []) : existing.content,
            locations: 'locations' in patch ? (patch.locations ?? []) : existing.locations,
          };
          toolCalls.set(toolCallId, updated);
          for (const m of messages) {
            for (let i = 0; i < m.parts.length; i++) {
              const part = m.parts[i];
              if (part.type === 'tool_calls' && part.toolCalls.some((t) => t.toolCallId === toolCallId)) {
                m.parts[i] = {
                  ...part,
                  toolCalls: part.toolCalls.map((t) => (t.toolCallId === toolCallId ? updated : t)),
                };
              }
            }
          }
        } else if (update.create) {
          const tc: ToolCallState = {
            title: 'Tool call',
            kind: 'other',
            status: 'pending',
            content: [],
            ...patch,
            toolCallId,
          };
          toolCalls.set(toolCallId, tc);
          const lastMsg = messages[messages.length - 1];
          if (lastMsg && lastMsg.role === 'agent') {
            const lastPart = lastMsg.parts[lastMsg.parts.length - 1];
            if (lastPart?.type === 'tool_calls') {
              lastPart.toolCalls = [...lastPart.toolCalls, tc];
            } else {
              lastMsg.parts = [...lastMsg.parts, { type: 'tool_calls', toolCalls: [tc] }];
            }
          } else {
            messages.push({
              id: nextId('tc'),
              role: 'agent',
              parts: [{ type: 'tool_calls', toolCalls: [tc] }],
              timestamp: 0,
            });
          }
        } else if (options?.orphanToolCallUpdates) {
          const prev = options.orphanToolCallUpdates.get(toolCallId);
          options.orphanToolCallUpdates.set(
            toolCallId,
            prev ? mergeToolCallPatch(prev, patch) : { ...patch },
          );
        }
        break;
      }

      case 'plan': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        const planPart = {
          type: 'plan' as const,
          ...(update.planId ? { planId: update.planId } : {}),
          plan: update.entries,
          ...(update.markdown !== undefined ? { markdown: update.markdown } : {}),
          ...(update.path !== undefined ? { path: update.path } : {}),
        };
        if (update.planId) {
          const existingIdx = messages.findIndex((m) =>
            m.parts.some((p) => p.type === 'plan' && p.planId === update.planId),
          );
          if (existingIdx >= 0) {
            messages[existingIdx] = { ...messages[existingIdx], parts: [planPart] };
            break;
          }
        }
        messages.push({
          id: nextId('plan'),
          role: 'agent',
          parts: [planPart],
          timestamp: 0,
        });
        break;
      }

      case 'plan_removed': {
        for (let i = messages.length - 1; i >= 0; i--) {
          const nextParts = messages[i].parts.filter(
            (p) => !(p.type === 'plan' && p.planId === update.planId),
          );
          if (nextParts.length !== messages[i].parts.length) {
            if (nextParts.length === 0) {
              messages.splice(i, 1);
            } else {
              messages[i] = { ...messages[i], parts: nextParts };
            }
          }
        }
        break;
      }

      case 'notice': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        messages.push({
          id: nextId('notice'),
          role: 'system',
          parts: [
            {
              type: 'notice',
              title: update.title,
              description: update.description ?? undefined,
              severity: update.severity,
            },
          ],
          timestamp: 0,
        });
        break;
      }

      default:
        break;
    }
  }

  return messages;
}
