import { isUserVisibleContent } from '@acp-components/core';
import type { ContentBlock, Message, MessagePart, ToolCallState } from '@acp-components/core';
import type {
  HostSessionShareSnapshot,
  HostSharedImageAttachment,
  HostSharedMessage,
  HostSharedToolSummary,
} from '../context/PlatformContext';

export type ShareBlockKind = 'user' | 'output' | 'thought' | 'tools';

export interface ShareSelectableBlock {
  id: string;
  kind: ShareBlockKind;
  role: 'user' | 'assistant';
  /** True for user messages and primary model outputs; false for thought & tool calls. */
  defaultSelected: boolean;
  text: string;
  images: HostSharedImageAttachment[];
  attachments: string[];
  thought?: string;
  toolSummaries?: HostSharedToolSummary[];
}

export type ShareConversationChunk =
  | { type: 'user'; message: Message }
  | { type: 'agent_chunk'; messages: readonly Message[] };

export type AgentBubbleSegment =
  | {
      kind: 'tool_group';
      key: string;
      shareBlockId: string;
      toolCalls: ToolCallState[];
    }
  | {
      kind: 'part';
      key: string;
      shareBlockId: string;
      messageId: string;
      partIndex: number;
      part: MessagePart;
      isStreamingThought: boolean;
    }
  | { kind: 'stop_reason'; key: string; stopReason: string };

export interface ShareSelectionController {
  selectableIds: ReadonlySet<string>;
  selectedIds: ReadonlySet<string>;
  onToggle: (blockId: string, shiftKey: boolean) => void;
}

export function getUserShareBlockId(messageId: string): string {
  return `user:${messageId}`;
}

export function getToolCallShareBlockId(
  groupShareBlockId: string,
  toolCallId: string,
  index: number,
): string {
  return `${groupShareBlockId}:${toolCallId || index}`;
}

/**
 * Build the exact rendered segment sequence for a MessageBubble chunk.
 * Shared between MessageBubble rendering and share-block extraction so every
 * rendered visual unit maps 1-to-1 to its shareable block ID.
 */
export function buildAgentBubbleSegments(
  messages: readonly Message[],
  isStreaming = false,
): AgentBubbleSegment[] {
  const out: AgentBubbleSegment[] = [];
  const lastMsgIdx = messages.length - 1;

  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi];
    const isLastMsg = mi === lastMsgIdx;
    const lastPartIdx = msg.parts.length - 1;
    const thoughtStillStreaming =
      isStreaming && isLastMsg && msg.parts[lastPartIdx]?.type === 'thought';

    for (let pi = 0; pi < msg.parts.length; pi++) {
      const part = msg.parts[pi];
      if (part.type === 'tool_calls') {
        const prev = out[out.length - 1];
        if (prev && prev.kind === 'tool_group') {
          prev.toolCalls.push(...part.toolCalls);
        } else {
          const id = `tg-${msg.id}-${pi}`;
          out.push({
            kind: 'tool_group',
            key: id,
            shareBlockId: id,
            toolCalls: [...part.toolCalls],
          });
        }
      } else {
        const id = `${msg.id}-${pi}`;
        out.push({
          kind: 'part',
          key: id,
          shareBlockId: `part:${id}`,
          messageId: msg.id,
          partIndex: pi,
          part,
          isStreamingThought: pi === lastPartIdx && thoughtStillStreaming,
        });
      }
    }

    if (msg.stopReason) {
      out.push({
        kind: 'stop_reason',
        key: `stop-${msg.id}`,
        stopReason: msg.stopReason,
      });
    }
  }
  return out;
}

function extractBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/^file:\/\//i, '').replace(/#.*$/, '').replace(/\?.*$/, '');
  const decoded = (() => {
    try {
      return decodeURIComponent(cleaned);
    } catch {
      return cleaned;
    }
  })();
  const parts = decoded.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || decoded;
}

function extractLineSuffix(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf('#');
  if (hashIdx === -1) return '';
  const frag = rawUrl.slice(hashIdx + 1);
  const m = frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (m) {
    return m[2] ? `:${m[1]}-${m[2]}` : `:${m[1]}`;
  }
  return '';
}

function isLocalFileHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^[a-zA-Z]:[/\\]/.test(trimmed)) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return false;
}

function formatSanitizedFileRef(label: string, href: string): string {
  const base = extractBasename(href);
  const lines = extractLineSuffix(href);
  const ref = `${base}${lines}`;
  const cleanLabel = label.trim().replace(/^`|`$/g, '');
  if (!cleanLabel) return `\`${ref}\``;
  // If label itself contains a directory path, replace it with the sanitized basename ref.
  if (/[\\/]/.test(cleanLabel) || /^file:\/\//i.test(cleanLabel)) {
    return `\`${ref}\``;
  }
  const normalizedLabel = cleanLabel.replace(/#L(\d+)(?:-L?(\d+))?$/i, (_, a, b) =>
    b ? `:${a}-${b}` : `:${a}`,
  );
  if (normalizedLabel === base) {
    return `\`${ref}\``;
  }
  if (normalizedLabel === ref || (lines && normalizedLabel.endsWith(lines))) {
    return `\`${normalizedLabel}\``;
  }
  return `${cleanLabel} (\`${ref}\`)`;
}

function sanitizeOutsideCodeFences(segment: string): string {
  // 1. Replace Markdown links pointing to local `file://` or absolute host paths.
  let out = segment.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (full, label: string, href: string) => {
      if (!isLocalFileHref(href)) return full;
      return formatSanitizedFileRef(label, href);
    },
  );

  // 2. Replace bare `file:///abs/path#L...` references.
  out = out.replace(/\bfile:\/\/\/[^\s<>)"'`]+/gi, (rawUrl) => {
    const base = extractBasename(rawUrl);
    const lines = extractLineSuffix(rawUrl);
    return `\`${base}${lines}\``;
  });

  return out;
}

/**
 * Strip local filesystem paths (`file:///...`, absolute local link targets) from
 * Markdown before locking it into a public read-only share snapshot, preserving
 * basenames and line numbers while leaving web URLs and fenced code intact.
 */
export function sanitizeSharedMarkdown(text: string): string {
  if (!text) return '';
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : sanitizeOutsideCodeFences(part)))
    .join('');
}

function extractContentBlocks(blocks: readonly ContentBlock[]): {
  text: string;
  images: HostSharedImageAttachment[];
  attachments: string[];
} {
  const textParts: string[] = [];
  const images: HostSharedImageAttachment[] = [];
  const attachments: string[] = [];

  for (const block of blocks) {
    if (!isUserVisibleContent(block)) continue;
    if (block.type === 'text') {
      const raw = (block as { text: string }).text;
      if (raw.trim()) textParts.push(raw);
    } else if (block.type === 'image') {
      const img = block as { data: string; mimeType: string; uri?: string | null };
      if (img.data && img.mimeType) {
        const dataUrl = img.data.startsWith('data:')
          ? img.data
          : `data:${img.mimeType};base64,${img.data}`;
        const name = img.uri ? extractBasename(img.uri) : undefined;
        images.push({ ...(name ? { name } : {}), mimeType: img.mimeType, dataUrl });
      }
    } else if (block.type === 'resource_link') {
      const link = block as { name?: string; uri: string };
      attachments.push(link.name?.trim() || extractBasename(link.uri));
    } else if (block.type === 'resource') {
      const res = (block as { resource?: { uri?: string; text?: string } }).resource;
      if (res?.uri) {
        attachments.push(extractBasename(res.uri));
      } else if (res?.text?.trim()) {
        textParts.push(res.text);
      }
    }
  }

  return {
    text: sanitizeSharedMarkdown(textParts.join('\n\n').trim()),
    images,
    attachments,
  };
}

function extractUserBlock(msg: Message): ShareSelectableBlock | null {
  const allBlocks: ContentBlock[] = [];
  for (const part of msg.parts) {
    if (part.type === 'content') {
      allBlocks.push(...part.content);
    }
  }
  const { text, images, attachments } = extractContentBlocks(allBlocks);
  if (!text && images.length === 0 && attachments.length === 0) return null;

  return {
    id: getUserShareBlockId(msg.id),
    kind: 'user',
    role: 'user',
    defaultSelected: true,
    text,
    images,
    attachments,
  };
}

function toToolSummary(tc: ToolCallState): HostSharedToolSummary | null {
  const title = (tc.title || tc.name || tc.toolCallId || '').trim();
  if (!title) return null;
  return {
    title: sanitizeSharedMarkdown(title),
    status: tc.status || 'completed',
  };
}

function extractPartBlock(
  shareBlockId: string,
  part: MessagePart,
): ShareSelectableBlock | null {
  switch (part.type) {
    case 'thought': {
      const raw = part.thought
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      const thought = sanitizeSharedMarkdown(raw);
      if (!thought) return null;
      return {
        id: shareBlockId,
        kind: 'thought',
        role: 'assistant',
        defaultSelected: false,
        text: '',
        images: [],
        attachments: [],
        thought,
      };
    }
    case 'content': {
      const { text, images, attachments } = extractContentBlocks(part.content);
      if (!text && images.length === 0 && attachments.length === 0) return null;
      return {
        id: shareBlockId,
        kind: 'output',
        role: 'assistant',
        defaultSelected: true,
        text,
        images,
        attachments,
      };
    }
    case 'plan': {
      let text = '';
      if (part.markdown !== undefined) {
        text = sanitizeSharedMarkdown(part.markdown.trim());
      } else if (part.plan.length > 0 && part.plan.every((e) => e.status === 'completed')) {
        text = sanitizeSharedMarkdown(
          part.plan.map((e) => `- [x] ${e.content}`).join('\n'),
        );
      }
      if (!text) return null;
      return {
        id: shareBlockId,
        kind: 'output',
        role: 'assistant',
        defaultSelected: true,
        text,
        images: [],
        attachments: [],
      };
    }
    case 'notice': {
      const text = sanitizeSharedMarkdown(
        [part.title ? `**${part.title}**` : '', part.description ?? '']
          .filter((s) => s.trim().length > 0)
          .join('\n\n'),
      );
      if (!text) return null;
      return {
        id: shareBlockId,
        kind: 'output',
        role: 'assistant',
        defaultSelected: true,
        text,
        images: [],
        attachments: [],
      };
    }
    default:
      return null;
  }
}

/**
 * Extract ordered per-block selectable items matching the rendered conversation
 * (one item per user message and per rendered assistant segment: thought,
 * tool call / tool call group, content output, plan, or notice).
 */
export function extractShareableBlocks(
  chunks: readonly ShareConversationChunk[],
  options?: { splitToolCalls?: boolean },
): ShareSelectableBlock[] {
  const splitToolCalls = options?.splitToolCalls === true;
  const blocks: ShareSelectableBlock[] = [];

  for (const chunk of chunks) {
    if (chunk.type === 'user') {
      const userBlock = extractUserBlock(chunk.message);
      if (userBlock) blocks.push(userBlock);
      continue;
    }

    const segments = buildAgentBubbleSegments(chunk.messages, false);
    for (const seg of segments) {
      if (seg.kind === 'stop_reason') continue;

      if (seg.kind === 'tool_group') {
        if (splitToolCalls) {
          for (let i = 0; i < seg.toolCalls.length; i++) {
            const tc = seg.toolCalls[i];
            const summary = toToolSummary(tc);
            if (!summary) continue;
            blocks.push({
              id: getToolCallShareBlockId(seg.shareBlockId, tc.toolCallId, i),
              kind: 'tools',
              role: 'assistant',
              defaultSelected: false,
              text: '',
              images: [],
              attachments: [],
              toolSummaries: [summary],
            });
          }
        } else {
          const summaries = seg.toolCalls
            .map(toToolSummary)
            .filter((s): s is HostSharedToolSummary => s !== null);
          if (summaries.length === 0) continue;
          blocks.push({
            id: seg.shareBlockId,
            kind: 'tools',
            role: 'assistant',
            defaultSelected: false,
            text: '',
            images: [],
            attachments: [],
            toolSummaries: summaries,
          });
        }
        continue;
      }

      const partBlock = extractPartBlock(seg.shareBlockId, seg.part);
      if (partBlock) blocks.push(partBlock);
    }
  }

  return blocks;
}

/** Convenience wrapper that groups flat session messages into user/agent chunks. */
export function extractShareableBlocksFromMessages(
  messages: readonly Message[],
  options?: { splitToolCalls?: boolean },
): ShareSelectableBlock[] {
  const chunks: ShareConversationChunk[] = [];
  let pendingAgent: Message[] = [];

  const flushAgent = () => {
    if (pendingAgent.length > 0) {
      chunks.push({ type: 'agent_chunk', messages: pendingAgent });
      pendingAgent = [];
    }
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      flushAgent();
      chunks.push({ type: 'user', message: msg });
    } else {
      pendingAgent.push(msg);
    }
  }
  flushAgent();

  return extractShareableBlocks(chunks, options);
}

/**
 * Collect default selected block IDs ("Select All"): selects every user message
 * and primary model output while ignoring thinking blocks and tool calls.
 */
export function collectDefaultSelectedBlockIds(
  blocks: readonly ShareSelectableBlock[],
  options?: { assistantOnly?: boolean },
): Set<string> {
  const assistantOnly = options?.assistantOnly === true;
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!block.defaultSelected) continue;
    if (assistantOnly && block.kind !== 'output') continue;
    ids.add(block.id);
  }
  return ids;
}

/**
 * Assemble locked snapshot messages for POST /api/shares from the user's
 * granular block selection, preserving exact chronological order.
 */
export function buildSharedMessagesFromBlocks(
  blocks: readonly ShareSelectableBlock[],
  selectedIds: ReadonlySet<string>,
): HostSharedMessage[] {
  const out: HostSharedMessage[] = [];

  for (const block of blocks) {
    if (!selectedIds.has(block.id)) continue;

    if (block.role === 'user') {
      out.push({
        id: block.id,
        role: 'user',
        text: block.text,
        ...(block.images.length > 0 ? { images: block.images } : {}),
        ...(block.attachments.length > 0 ? { attachments: block.attachments } : {}),
      });
      continue;
    }

    // Merge consecutive assistant blocks into the previous assistant card only when
    // doing so preserves ShareViewer's visual order (thought -> toolSummaries -> text/images).
    const prev = out[out.length - 1];
    const prevIsAssistant = prev && prev.role === 'assistant';

    if (block.kind === 'thought' && block.thought) {
      if (
        prevIsAssistant &&
        !prev.toolSummaries?.length &&
        !prev.text &&
        !prev.images?.length &&
        !prev.attachments?.length
      ) {
        prev.thought = prev.thought ? `${prev.thought}\n\n${block.thought}` : block.thought;
      } else {
        out.push({
          id: block.id,
          role: 'assistant',
          text: '',
          thought: block.thought,
        });
      }
      continue;
    }

    if (block.kind === 'tools' && block.toolSummaries && block.toolSummaries.length > 0) {
      if (
        prevIsAssistant &&
        !prev.text &&
        !prev.images?.length &&
        !prev.attachments?.length
      ) {
        prev.toolSummaries = [...(prev.toolSummaries ?? []), ...block.toolSummaries];
      } else {
        out.push({
          id: block.id,
          role: 'assistant',
          text: '',
          toolSummaries: [...block.toolSummaries],
        });
      }
      continue;
    }

    if (prevIsAssistant) {
      if (block.text) {
        prev.text = prev.text ? `${prev.text}\n\n${block.text}` : block.text;
      }
      if (block.images.length > 0) {
        prev.images = [...(prev.images ?? []), ...block.images];
      }
      if (block.attachments.length > 0) {
        prev.attachments = [...(prev.attachments ?? []), ...block.attachments];
      }
    } else {
      out.push({
        id: block.id,
        role: 'assistant',
        text: block.text,
        ...(block.images.length > 0 ? { images: [...block.images] } : {}),
        ...(block.attachments.length > 0 ? { attachments: [...block.attachments] } : {}),
      });
    }
  }

  return out;
}

/** Render a public share snapshot as plain Markdown (for Copy Markdown on the read-only page). */
export function buildSharedSnapshotMarkdown(snapshot: HostSessionShareSnapshot): string {
  const lines: string[] = [`# ${snapshot.title}`, ''];
  if (snapshot.createdAt) {
    lines.push(`- Shared At: ${snapshot.createdAt}`, '');
  }
  for (const msg of snapshot.messages) {
    lines.push('---', '', msg.role === 'user' ? '## User' : '## Assistant', '');
    if (msg.thought) {
      lines.push('<details>', '<summary>Thinking</summary>', '', msg.thought, '', '</details>', '');
    }
    if (msg.toolSummaries && msg.toolSummaries.length > 0) {
      for (const tc of msg.toolSummaries) {
        lines.push(`> Tool: **${tc.title}** (\`${tc.status}\`)`);
      }
      lines.push('');
    }
    if (msg.text) {
      lines.push(msg.text, '');
    }
    if (msg.attachments && msg.attachments.length > 0) {
      for (const name of msg.attachments) {
        lines.push(`- Attachment: \`${name}\``);
      }
      lines.push('');
    }
    if (msg.images && msg.images.length > 0) {
      for (const img of msg.images) {
        lines.push(`- [Image: ${img.name || img.mimeType}]`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').trim() + '\n';
}

/** Resolve the full public URL for a shareId relative to the current workbench URL. */
export function buildPublicShareUrl(shareId: string): string {
  if (typeof window === 'undefined') return `./share/${shareId}`;
  const baseHref = window.location.href.split('#')[0].split('?')[0];
  const normalizedBase = baseHref.endsWith('/') ? baseHref : `${baseHref}/`;
  return new URL(`share/${shareId}`, normalizedBase).toString();
}
