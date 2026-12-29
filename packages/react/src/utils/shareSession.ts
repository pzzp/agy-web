import { isUserVisibleContent } from '@acp-components/core';
import type { ContentBlock, Message, MessagePart, ToolCallState } from '@acp-components/core';
import { parseFileLink, safeDecode } from './fileLink';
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
  /** Unsanitized joined Markdown source used as the shared coordinate space for block splitting. */
  rawText?: string;
  images: HostSharedImageAttachment[];
  attachments: string[];
  thought?: string;
  toolSummaries?: HostSharedToolSummary[];
}

export interface MarkdownSplitUnit {
  start: number;
  end: number;
  text: string;
}

export interface MarkdownSplitSlice {
  id: string;
  start: number;
  end: number;
  units: MarkdownSplitUnit[];
  /** Cut offset separating this slice from the next slice when split. */
  cutAfter?: number;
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
  /** Map from base share blockId -> sorted unique character cut offsets in rawText. */
  blockSplits?: Readonly<Record<string, readonly number[]>>;
  onSplitBlock?: (baseBlockId: string, cutOffset: number) => void;
  onMergeSplit?: (baseBlockId: string, cutOffset: number) => void;
}

const SPLIT_BLOCK_ID_RE = /^(.+)@(\d+)-(\d+)$/;

export function makeSplitBlockId(baseId: string, start: number, end: number): string {
  return `${baseId}@${start}-${end}`;
}

export function parseSplitBlockId(
  blockId: string,
): { baseId: string; start: number; end: number } | null {
  const m = blockId.match(SPLIT_BLOCK_ID_RE);
  if (!m) return null;
  const start = Number(m[2]);
  const end = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return null;
  }
  return { baseId: m[1], start, end };
}

export function sliceBlockOffsets(
  baseId: string,
  textLength: number,
  cuts: readonly number[],
): Array<{ id: string; start: number; end: number }> {
  const validCuts = Array.from(
    new Set(cuts.filter((c) => Number.isInteger(c) && c > 0 && c < textLength)),
  ).sort((a, b) => a - b);
  if (validCuts.length === 0) {
    return [{ id: baseId, start: 0, end: textLength }];
  }
  const bounds = [0, ...validCuts, textLength];
  const out: Array<{ id: string; start: number; end: number }> = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    out.push({
      id: makeSplitBlockId(baseId, bounds[i], bounds[i + 1]),
      start: bounds[i],
      end: bounds[i + 1],
    });
  }
  return out;
}

const CODE_FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
const MATH_FENCE_RE = /^[ \t]*\$\$[ \t]*$/;
const HEADING_LINE_RE = /^[ \t]*#{1,6}(?:[ \t]|$)/;
const HR_LINE_RE = /^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/;
const TOP_LIST_ITEM_RE = /^(?:[ \t]{0,1})(?:[-*+]|\d+[.)])[ \t]+/;
const QUOTE_LINE_RE = /^[ \t]*>/;
const TABLE_SEP_RE = /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/;

function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return false;
  return trimmed.startsWith('|') || trimmed.endsWith('|') || /[^\\]\|/.test(trimmed);
}

/**
 * Split raw Markdown text into contiguous logical paragraph/element units using
 * exact UTF-16 character offsets, never splitting inside fenced code blocks,
 * display math (`$$`), or contiguous tables.
 */
export function splitMarkdownUnits(rawText: string): MarkdownSplitUnit[] {
  if (!rawText) return [];

  const lines: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0;
  while (cursor < rawText.length) {
    const nl = rawText.indexOf('\n', cursor);
    if (nl === -1) {
      const end = rawText.endsWith('\r') ? rawText.length - 1 : rawText.length;
      lines.push({ start: cursor, end, text: rawText.slice(cursor, end) });
      break;
    }
    const end = nl > cursor && rawText.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push({ start: cursor, end, text: rawText.slice(cursor, end) });
    cursor = nl + 1;
  }

  type LineKind = 'heading' | 'hr' | 'list' | 'quote' | 'table' | 'fence' | 'text';
  const units: MarkdownSplitUnit[] = [];

  let curStart = -1;
  let curEnd = -1;
  let curKind: LineKind | null = null;
  let codeFenceChar = '';
  let codeFenceLen = 0;
  let inMathFence = false;

  const flushUnit = () => {
    if (curStart !== -1 && curEnd >= curStart) {
      const slice = rawText.slice(curStart, curEnd);
      if (slice.trim().length > 0) {
        units.push({ start: curStart, end: curEnd, text: slice });
      }
    }
    curStart = -1;
    curEnd = -1;
    curKind = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const { start, end, text } = lines[i];

    // Inside fenced code block: stay atomic until matching closing fence.
    if (codeFenceChar) {
      curEnd = end;
      const trimmed = text.trim();
      if (
        trimmed.length >= codeFenceLen &&
        trimmed.startsWith(codeFenceChar.repeat(codeFenceLen)) &&
        new Set(trimmed).size === 1
      ) {
        codeFenceChar = '';
        codeFenceLen = 0;
        flushUnit();
      }
      continue;
    }

    // Inside multi-line $$ math block: stay atomic until closing $$.
    if (inMathFence) {
      curEnd = end;
      if (MATH_FENCE_RE.test(text)) {
        inMathFence = false;
        flushUnit();
      }
      continue;
    }

    // Blank line always terminates the current logical unit.
    if (text.trim().length === 0) {
      flushUnit();
      continue;
    }

    // Check opening fenced code block.
    const fenceMatch = text.match(CODE_FENCE_OPEN_RE);
    if (fenceMatch) {
      flushUnit();
      codeFenceChar = fenceMatch[1][0];
      codeFenceLen = fenceMatch[1].length;
      curStart = start;
      curEnd = end;
      curKind = 'fence';
      continue;
    }

    // Check opening multi-line $$ display math block.
    if (MATH_FENCE_RE.test(text)) {
      flushUnit();
      inMathFence = true;
      curStart = start;
      curEnd = end;
      curKind = 'fence';
      continue;
    }

    // Determine line-level kind.
    let kind: LineKind;
    if (HEADING_LINE_RE.test(text)) {
      kind = 'heading';
    } else if (HR_LINE_RE.test(text)) {
      kind = 'hr';
    } else if (TOP_LIST_ITEM_RE.test(text)) {
      kind = 'list';
    } else if (QUOTE_LINE_RE.test(text)) {
      kind = 'quote';
    } else if (
      looksLikeTableRow(text) &&
      (curKind === 'table' || (i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1].text)))
    ) {
      kind = 'table';
    } else {
      kind = 'text';
    }

    // Indented continuation or nested sub-items stay attached to the active list item.
    if (curKind === 'list' && kind === 'text' && /^[ \t]{2,}\S/.test(text)) {
      curEnd = end;
      continue;
    }

    const startsNewUnit =
      curStart === -1 ||
      kind === 'heading' ||
      kind === 'hr' ||
      kind === 'list' ||
      curKind === 'heading' ||
      curKind === 'hr' ||
      curKind !== kind;

    if (startsNewUnit) {
      flushUnit();
      curStart = start;
      curEnd = end;
      curKind = kind;
    } else {
      curEnd = end;
    }
  }

  flushUnit();
  return units;
}

export function sliceMarkdownUnits(
  baseId: string,
  rawText: string,
  units: readonly MarkdownSplitUnit[],
  cuts: readonly number[],
): MarkdownSplitSlice[] {
  const ranges = sliceBlockOffsets(baseId, rawText.length, cuts);
  const slices: MarkdownSplitSlice[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    const sliceUnits = units.filter((u) => u.start >= r.start && u.start < r.end);
    if (sliceUnits.length === 0) continue;
    slices.push({
      id: r.id,
      start: r.start,
      end: r.end,
      units: sliceUnits,
      ...(i < ranges.length - 1 ? { cutAfter: r.end } : {}),
    });
  }
  return slices;
}

/**
 * Expand base shareable blocks using active per-block cut offsets, sanitizing
 * each resulting slice independently so share payloads never leak local paths.
 */
export function applyShareBlockSplits(
  blocks: readonly ShareSelectableBlock[],
  blockSplits: Readonly<Record<string, readonly number[]>>,
): ShareSelectableBlock[] {
  const out: ShareSelectableBlock[] = [];
  for (const block of blocks) {
    const cuts = blockSplits[block.id];
    const raw = block.rawText;
    if (!cuts || cuts.length === 0 || !raw) {
      out.push(block);
      continue;
    }
    const ranges = sliceBlockOffsets(block.id, raw.length, cuts);
    if (ranges.length <= 1) {
      out.push(block);
      continue;
    }
    const built: ShareSelectableBlock[] = [];
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      const sliceRaw = raw.slice(r.start, r.end).trim();
      const sliceText = sanitizeSharedMarkdown(sliceRaw);
      const isLast = i === ranges.length - 1;
      const images = isLast ? block.images : [];
      const attachments = isLast ? block.attachments : [];
      if (!sliceText && images.length === 0 && attachments.length === 0) continue;
      built.push({
        ...block,
        id: r.id,
        text: sliceText,
        rawText: sliceRaw,
        images,
        attachments,
      });
    }
    if (built.length === 0) {
      out.push(block);
    } else {
      out.push(...built);
    }
  }
  return out;
}

/**
 * Recover per-block cut offsets from persisted `selectedBlockIds` (e.g. when
 * updating an existing share in place).
 */
export function extractSplitsFromSelectedIds(
  selectedIds: readonly string[],
  baseBlocks: readonly ShareSelectableBlock[],
): Record<string, number[]> {
  const rawLenById = new Map<string, number>();
  for (const b of baseBlocks) {
    if (b.rawText) rawLenById.set(b.id, b.rawText.length);
  }
  const cutsByBase: Record<string, Set<number>> = {};
  for (const id of selectedIds) {
    const parsed = parseSplitBlockId(id);
    if (!parsed) continue;
    const totalLen = rawLenById.get(parsed.baseId);
    if (totalLen === undefined) continue;
    if (parsed.start > 0 && parsed.start < totalLen) {
      (cutsByBase[parsed.baseId] ??= new Set()).add(parsed.start);
    }
    if (parsed.end > 0 && parsed.end < totalLen) {
      (cutsByBase[parsed.baseId] ??= new Set()).add(parsed.end);
    }
  }
  const out: Record<string, number[]> = {};
  for (const [baseId, set] of Object.entries(cutsByBase)) {
    if (set.size > 0) {
      out[baseId] = Array.from(set).sort((a, b) => a - b);
    }
  }
  return out;
}

/**
 * Extract the exact unsanitized Markdown text of a splittable assistant MessagePart
 * so `MessageBubble` and `shareSession` share one identical character-offset space.
 */
export function extractPartRawMarkdown(part: MessagePart): string | null {
  if (part.type === 'content') {
    const textParts: string[] = [];
    for (const block of part.content) {
      if (!isUserVisibleContent(block)) continue;
      if (block.type === 'text') {
        const raw = (block as { text: string }).text;
        if (raw.trim()) textParts.push(raw);
      } else if (block.type === 'resource') {
        const res = (block as { resource?: { uri?: string; text?: string } }).resource;
        if (!res?.uri && res?.text?.trim()) {
          textParts.push(res.text);
        }
      }
    }
    const joined = textParts.join('\n\n').trim();
    return joined || null;
  }
  if (part.type === 'plan' && part.markdown !== undefined) {
    const trimmed = part.markdown.trim();
    return trimmed || null;
  }
  return null;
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
  const parsed = parseFileLink(rawPath);
  const raw = (parsed?.path ?? rawPath).replace(/#.*$/, '').replace(/\?.*$/, '');
  const decoded = parsed ? raw : safeDecode(raw);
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
      if (!parseFileLink(href)) return full;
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
  rawText: string;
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

  const rawText = textParts.join('\n\n').trim();
  return {
    rawText,
    text: sanitizeSharedMarkdown(rawText),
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
      const { rawText, text, images, attachments } = extractContentBlocks(part.content);
      if (!text && images.length === 0 && attachments.length === 0) return null;
      return {
        id: shareBlockId,
        kind: 'output',
        role: 'assistant',
        defaultSelected: true,
        text,
        ...(rawText ? { rawText } : {}),
        images,
        attachments,
      };
    }
    case 'plan': {
      let rawText = '';
      let text = '';
      if (part.markdown !== undefined) {
        rawText = part.markdown.trim();
        text = sanitizeSharedMarkdown(rawText);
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
        ...(rawText ? { rawText } : {}),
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
  const lines: string[] = [];
  if (snapshot.showTitle !== false && snapshot.title) {
    lines.push(`# ${snapshot.title}`, '');
  }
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
