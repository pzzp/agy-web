import type * as acp from '@agentclientprotocol/sdk/unstable';
import { normalizeUpdate } from '../protocol/v1/normalize';
import type { ContentBlock, Message, PlanEntry, ToolCallState, ToolCallUpdate } from '../types';

type PlanMessagePart = Extract<Message['parts'][number], { type: 'plan' }>;

function appendBlockToBlocks(blocks: ContentBlock[], block: ContentBlock): ContentBlock[] {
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

/** Whether a message already contains a committed text block in any content part. */
export function messageHasTextBlock(msg: Message | undefined): boolean {
  return Boolean(
    msg?.parts.some((p) => p.type === 'content' && p.content.some((b) => b.type === 'text')),
  );
}

/** Append a content or thought block onto a message, coalescing adjacent plain text blocks. */
export function appendBlockToMessagePart(
  msg: Message,
  partType: 'content' | 'thought',
  block: ContentBlock,
): Message {
  const parts = msg.parts;
  const last = parts[parts.length - 1];
  if (partType === 'content' && last?.type === 'content') {
    return {
      ...msg,
      parts: [...parts.slice(0, -1), { ...last, content: appendBlockToBlocks(last.content, block) }],
    };
  }
  if (partType === 'thought' && last?.type === 'thought') {
    return {
      ...msg,
      parts: [...parts.slice(0, -1), { ...last, thought: appendBlockToBlocks(last.thought, block) }],
    };
  }
  return {
    ...msg,
    parts: [
      ...parts,
      partType === 'thought'
        ? { type: 'thought' as const, thought: [block] }
        : { type: 'content' as const, content: [block] },
    ],
  };
}

/**
 * Append a content or thought block onto the target message in `messages`
 * (O(1) fast path when the target is the trailing message), creating the
 * message when absent.
 */
export function appendPartBlockToMessages(
  messages: readonly Message[],
  messageId: string,
  role: Message['role'],
  partType: 'content' | 'thought',
  block: ContentBlock,
  timestamp: number,
  protocolMessageId?: string,
): Message[] {
  const lastIdx = messages.length - 1;
  if (lastIdx >= 0 && messages[lastIdx].id === messageId) {
    return [
      ...messages.slice(0, lastIdx),
      appendBlockToMessagePart(messages[lastIdx], partType, block),
    ];
  }
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx >= 0) {
    return [
      ...messages.slice(0, idx),
      appendBlockToMessagePart(messages[idx], partType, block),
      ...messages.slice(idx + 1),
    ];
  }
  return [
    ...messages,
    {
      id: messageId,
      role,
      parts: [
        partType === 'thought'
          ? { type: 'thought' as const, thought: [block] }
          : { type: 'content' as const, content: [block] },
      ],
      timestamp,
      ...(protocolMessageId ? { protocolMessageId } : {}),
    },
  ];
}

export function extractStepsPlan(
  toolCall: ToolCallUpdate,
): Array<{ content: string; priority: string; status: string }> | null {
  const name = toolCall.name ?? '';
  const title = toolCall.title ?? '';
  if (name !== 'update_steps' && title !== 'Run update_steps') return null;
  const input = (toolCall.rawInput ?? (toolCall as Record<string, unknown>).args) as
    | { steps?: Array<{ title?: unknown; status?: unknown }> }
    | undefined;
  if (!input || !Array.isArray(input.steps)) return null;
  const entries: Array<{ content: string; priority: string; status: string }> = [];
  for (const step of input.steps) {
    if (!step || typeof step.title !== 'string') continue;
    const rawStatus = typeof step.status === 'string' ? step.status : 'pending';
    const status = rawStatus === 'done' ? 'completed' : rawStatus;
    entries.push({ content: step.title, priority: 'medium', status });
  }
  return entries.length > 0 ? entries : null;
}

export function toolCallPatch(update: ToolCallUpdate): Partial<ToolCallState> {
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

export function mergeToolCallState(
  existing: ToolCallState,
  patch: Partial<ToolCallState>,
): ToolCallState {
  return {
    ...existing,
    ...patch,
    content: 'content' in patch ? (patch.content ?? []) : existing.content,
    locations: 'locations' in patch ? (patch.locations ?? []) : existing.locations,
    expanded: existing.expanded,
  };
}

/** Attach or update a tool call on the trailing agent message (creating one when needed). */
export function attachToolCallToMessages(
  messages: readonly Message[],
  tc: ToolCallState,
  makeMessageId: () => string,
  timestamp: number,
): Message[] {
  const lastMsg = messages[messages.length - 1];
  if (lastMsg && lastMsg.role === 'agent') {
    const parts = lastMsg.parts;
    const last = parts[parts.length - 1];
    if (last?.type === 'tool_calls') {
      const idx = last.toolCalls.findIndex((t) => t.toolCallId === tc.toolCallId);
      const nextToolCalls =
        idx >= 0
          ? last.toolCalls.map((t, i) =>
              i === idx ? { ...t, ...tc, expanded: t.expanded } : t,
            )
          : [...last.toolCalls, tc];
      return [
        ...messages.slice(0, -1),
        { ...lastMsg, parts: [...parts.slice(0, -1), { ...last, toolCalls: nextToolCalls }] },
      ];
    }
    return [
      ...messages.slice(0, -1),
      { ...lastMsg, parts: [...parts, { type: 'tool_calls' as const, toolCalls: [tc] }] },
    ];
  }
  return [
    ...messages,
    {
      id: makeMessageId(),
      role: 'agent',
      parts: [{ type: 'tool_calls' as const, toolCalls: [tc] }],
      timestamp,
    },
  ];
}

/** Replace every embedded copy of `toolCallId` in `messages` with `updated`. */
export function replaceToolCallInMessages(
  messages: readonly Message[],
  toolCallId: string,
  updated: ToolCallState,
): Message[] {
  let changed = false;
  const next = messages.map((m) => {
    let msgChanged = false;
    const updatedParts = m.parts.map((part) => {
      if (part.type !== 'tool_calls' || !part.toolCalls.some((t) => t.toolCallId === toolCallId)) {
        return part;
      }
      msgChanged = true;
      return {
        ...part,
        toolCalls: part.toolCalls.map((t) => (t.toolCallId === toolCallId ? updated : t)),
      };
    });
    if (!msgChanged) return m;
    changed = true;
    return { ...m, parts: updatedParts };
  });
  return changed ? next : (messages as Message[]);
}

/** Upsert a keyed or unkeyed plan part in `messages`, preserving sibling parts when updating in place. */
export function upsertPlanInMessages(
  messages: readonly Message[],
  planPart: PlanMessagePart,
  makeMessageId: () => string,
  timestamp: number,
): Message[] {
  if (planPart.planId !== undefined) {
    const existingIdx = messages.findIndex((m) =>
      m.parts.some((p) => p.type === 'plan' && p.planId === planPart.planId),
    );
    if (existingIdx >= 0) {
      const target = messages[existingIdx];
      const next = [...messages];
      next[existingIdx] = {
        ...target,
        parts: target.parts.map((p) =>
          p.type === 'plan' && p.planId === planPart.planId ? planPart : p,
        ),
      };
      return next;
    }
  }
  return [
    ...messages,
    {
      id: makeMessageId(),
      role: 'agent',
      parts: [planPart],
      timestamp,
    },
  ];
}

/** Remove all plan parts matching `planId`, dropping messages that become empty. */
export function removePlanFromMessages(
  messages: readonly Message[],
  planId: string,
): Message[] {
  return messages.flatMap((message) => {
    const parts = message.parts.filter(
      (part) => !(part.type === 'plan' && part.planId === planId),
    );
    if (parts.length === message.parts.length) return [message];
    return parts.length ? [{ ...message, parts }] : [];
  });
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
        return mergeToolCallState(tc, patch);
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
   * occurred in an earlier round outside `rawUpdates` (compatibility path for
   * bridges that do not advertise `acpBridge.selfContainedRounds`).
   */
  orphanToolCallUpdates?: Map<string, Partial<ToolCallState>>;
}

export function plansEqual(
  a: readonly PlanEntry[],
  b: readonly PlanEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (p, idx) =>
        p.content === b[idx].content &&
        p.status === b[idx].status &&
        p.priority === b[idx].priority,
    )
  );
}

/**
 * Materialize an ordered list of raw ACP v1 `session/update` payloads (for one
 * or more completed historical rounds) into frontend `Message[]`, sharing the
 * exact same transcript reduction primitives used by live `sessionStore` updates.
 */
export function materializeUpdatesToMessages(
  rawUpdates: readonly unknown[],
  idPrefix: string,
  options?: MaterializeUpdatesOptions,
): Message[] {
  let messages: Message[] = [];
  const toolCalls = new Map<string, ToolCallState>();
  const lastMsgId: Partial<Record<'user' | 'agent' | 'thought', string>> = {};
  let lastPlan: PlanEntry[] = [];
  let msgSeq = 0;

  const nextId = (tag: string): string => `${idPrefix}-${tag}-${msgSeq++}`;

  const clearOtherRoles = (keep: 'user' | 'agent' | 'thought') => {
    for (const role of ['user', 'agent', 'thought'] as const) {
      if (role !== keep) delete lastMsgId[role];
    }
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
        const partType = entity === 'thought' ? 'thought' : 'content';
        clearOtherRoles(entity);

        if (entity === 'user' && !messageId && lastMsgId.user) {
          const existingMsg = messages.find((m) => m.id === lastMsgId.user);
          if (messageHasTextBlock(existingMsg)) {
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

        messages = appendPartBlockToMessages(
          messages,
          targetId,
          role,
          partType,
          content,
          0,
          messageId,
        );
        break;
      }

      case 'tool_call': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        const { toolCallId } = update.toolCall;
        const patch = toolCallPatch(update.toolCall);
        const existing = toolCalls.get(toolCallId);

        let mergedToolCall: ToolCallState | undefined;
        if (existing) {
          const updated = mergeToolCallState(existing, patch);
          toolCalls.set(toolCallId, updated);
          mergedToolCall = updated;
          messages = replaceToolCallInMessages(messages, toolCallId, updated);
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
          mergedToolCall = tc;
          messages = attachToolCallToMessages(messages, tc, () => nextId('tc'), 0);
        } else if (options?.orphanToolCallUpdates) {
          const prev = options.orphanToolCallUpdates.get(toolCallId);
          options.orphanToolCallUpdates.set(
            toolCallId,
            prev ? mergeToolCallPatch(prev, patch) : { ...patch },
          );
        }
        const shouldExtractPlan =
          update.create ||
          update.toolCall.rawInput !== undefined ||
          !existing ||
          !extractStepsPlan(existing);
        if (shouldExtractPlan) {
          const stepPlan = extractStepsPlan(mergedToolCall ?? update.toolCall);
          if (stepPlan && !plansEqual(lastPlan, stepPlan)) {
            lastPlan = stepPlan;
            messages = upsertPlanInMessages(
              messages,
              { type: 'plan', plan: stepPlan },
              () => nextId('plan'),
              0,
            );
          }
        }
        break;
      }

      case 'tool_content': {
        let existing = toolCalls.get(update.toolCallId);
        if (!existing) {
          existing = {
            toolCallId: update.toolCallId,
            title: 'Tool call',
            kind: 'other',
            status: 'in_progress',
            content: [],
          };
          toolCalls.set(update.toolCallId, existing);
          messages = attachToolCallToMessages(messages, existing, () => nextId('tc'), 0);
        }
        const updated: ToolCallState = {
          ...existing,
          content: [...(existing.content ?? []), update.content],
        };
        toolCalls.set(update.toolCallId, updated);
        messages = replaceToolCallInMessages(messages, update.toolCallId, updated);
        break;
      }

      case 'plan': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        const planPart: PlanMessagePart = {
          type: 'plan',
          ...(update.planId ? { planId: update.planId } : {}),
          plan: update.entries,
          ...(update.markdown !== undefined ? { markdown: update.markdown } : {}),
          ...(update.path !== undefined ? { path: update.path } : {}),
        };
        lastPlan = update.entries;
        messages = upsertPlanInMessages(messages, planPart, () => nextId('plan'), 0);
        break;
      }

      case 'plan_removed': {
        messages = removePlanFromMessages(messages, update.planId);
        const remainingPlans = messages.flatMap((m) =>
          m.parts
            .filter((part): part is PlanMessagePart => part.type === 'plan')
            .map((part) => part.plan),
        );
        lastPlan = remainingPlans.at(-1) ?? [];
        break;
      }

      case 'notice': {
        delete lastMsgId.user;
        delete lastMsgId.agent;
        delete lastMsgId.thought;
        messages = [
          ...messages,
          {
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
          },
        ];
        break;
      }

      default:
        break;
    }
  }

  return messages;
}
