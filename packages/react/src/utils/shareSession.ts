import { isUserVisibleContent } from '@acp-components/core';
import type { Message } from '@acp-components/core';
import type {
  HostSessionShareSnapshot,
  HostSharedImageAttachment,
  HostSharedMessage,
  HostSharedToolSummary,
} from '../context/PlatformContext';

export interface ShareCandidateItem {
  id: string;
  roundIndex: number;
  role: 'user' | 'assistant';
  preview: string;
  text: string;
  images: HostSharedImageAttachment[];
  attachments: string[];
  thought: string;
  toolSummaries: HostSharedToolSummary[];
  /** True when the item has user-facing text/images/attachments (excluding thought/tools). */
  hasPrimaryOutput: boolean;
}

export interface ShareRoundGroup {
  roundIndex: number;
  userItem: ShareCandidateItem | null;
  assistantItem: ShareCandidateItem | null;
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
  out = out.replace(
    /\bfile:\/\/\/[^\s<>)"'`]+/gi,
    (rawUrl) => {
      const base = extractBasename(rawUrl);
      const lines = extractLineSuffix(rawUrl);
      return `\`${base}${lines}\``;
    },
  );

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

function buildPreview(text: string, images: HostSharedImageAttachment[], attachments: string[]): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed) {
    return collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
  }
  if (images.length > 0) {
    return images.length === 1 ? '[Image]' : `[${images.length} Images]`;
  }
  if (attachments.length > 0) {
    return attachments.map((n) => `[${n}]`).join(' ');
  }
  return '';
}

function extractUserCandidate(msg: Message, roundIndex: number): ShareCandidateItem | null {
  const textParts: string[] = [];
  const images: HostSharedImageAttachment[] = [];
  const attachments: string[] = [];

  for (const part of msg.parts) {
    if (part.type !== 'content') continue;
    for (const block of part.content) {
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
  }

  const sanitizedText = sanitizeSharedMarkdown(textParts.join('\n\n').trim());
  const hasPrimaryOutput =
    sanitizedText.length > 0 || images.length > 0 || attachments.length > 0;
  if (!hasPrimaryOutput) return null;

  return {
    id: `r${roundIndex}-user`,
    roundIndex,
    role: 'user',
    preview: buildPreview(sanitizedText, images, attachments),
    text: sanitizedText,
    images,
    attachments,
    thought: '',
    toolSummaries: [],
    hasPrimaryOutput: true,
  };
}

function extractAssistantCandidate(
  agentMessages: readonly Message[],
  roundIndex: number,
): ShareCandidateItem | null {
  const textParts: string[] = [];
  const thoughtParts: string[] = [];
  const toolSummaries: HostSharedToolSummary[] = [];
  const images: HostSharedImageAttachment[] = [];

  for (const msg of agentMessages) {
    for (const part of msg.parts) {
      if (part.type === 'content') {
        for (const block of part.content) {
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
          }
        }
      } else if (part.type === 'thought') {
        const t = part.thought
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (t) thoughtParts.push(t);
      } else if (part.type === 'tool_calls') {
        for (const tc of part.toolCalls) {
          const title = (tc.title || tc.name || tc.toolCallId || '').trim();
          if (title) {
            toolSummaries.push({
              title: sanitizeSharedMarkdown(title),
              status: tc.status || 'completed',
            });
          }
        }
      }
    }
  }

  const sanitizedText = sanitizeSharedMarkdown(textParts.join('\n\n').trim());
  const sanitizedThought = sanitizeSharedMarkdown(thoughtParts.join('\n\n').trim());
  const hasPrimaryOutput = sanitizedText.length > 0 || images.length > 0;

  if (!hasPrimaryOutput && !sanitizedThought && toolSummaries.length === 0) {
    return null;
  }

  return {
    id: `r${roundIndex}-assistant`,
    roundIndex,
    role: 'assistant',
    preview:
      buildPreview(sanitizedText, images, []) ||
      (toolSummaries.length > 0
        ? `[${toolSummaries.length} tool calls]`
        : sanitizedThought
          ? '[Thinking only]'
          : ''),
    text: sanitizedText,
    images,
    attachments: [],
    thought: sanitizedThought,
    toolSummaries,
    hasPrimaryOutput,
  };
}

/**
 * Group session messages into selectable rounds (User Input + Model Output).
 */
export function extractShareRounds(messages: readonly Message[]): ShareRoundGroup[] {
  const rawRounds: Array<{ userMessage?: Message; agentMessages: Message[] }> = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      rawRounds.push({ userMessage: msg, agentMessages: [] });
    } else {
      const last = rawRounds[rawRounds.length - 1];
      if (!last) {
        rawRounds.push({ agentMessages: [msg] });
      } else {
        last.agentMessages.push(msg);
      }
    }
  }

  const groups: ShareRoundGroup[] = [];
  for (let i = 0; i < rawRounds.length; i++) {
    const raw = rawRounds[i];
    const userItem = raw.userMessage ? extractUserCandidate(raw.userMessage, i) : null;
    const assistantItem =
      raw.agentMessages.length > 0 ? extractAssistantCandidate(raw.agentMessages, i) : null;
    if (userItem || assistantItem) {
      groups.push({ roundIndex: i, userItem, assistantItem });
    }
  }
  return groups;
}

/**
 * Collect default selected item IDs ("Select All"): includes every user message
 * and every assistant message with primary output (ignoring thought/tool-only items).
 */
export function collectDefaultSelectedIds(
  rounds: readonly ShareRoundGroup[],
  options?: { includeThought?: boolean; includeTools?: boolean; assistantOnly?: boolean },
): Set<string> {
  const ids = new Set<string>();
  const includeThought = options?.includeThought === true;
  const includeTools = options?.includeTools === true;
  const assistantOnly = options?.assistantOnly === true;

  for (const round of rounds) {
    if (!assistantOnly && round.userItem) {
      ids.add(round.userItem.id);
    }
    if (round.assistantItem) {
      const hasSelectable =
        round.assistantItem.hasPrimaryOutput ||
        (includeThought && round.assistantItem.thought.length > 0) ||
        (includeTools && round.assistantItem.toolSummaries.length > 0);
      if (hasSelectable) {
        ids.add(round.assistantItem.id);
      }
    }
  }
  return ids;
}

/**
 * Build locked snapshot messages for POST /api/shares from the user's selection.
 * By default (`includeThought=false`, `includeTools=false`), thinking and tool calls
 * are completely excluded.
 */
export function buildSharedMessages(
  rounds: readonly ShareRoundGroup[],
  selectedIds: ReadonlySet<string>,
  options?: { includeThought?: boolean; includeTools?: boolean },
): HostSharedMessage[] {
  const includeThought = options?.includeThought === true;
  const includeTools = options?.includeTools === true;
  const out: HostSharedMessage[] = [];

  for (const round of rounds) {
    if (round.userItem && selectedIds.has(round.userItem.id)) {
      const u = round.userItem;
      out.push({
        id: u.id,
        role: 'user',
        text: u.text,
        ...(u.images.length > 0 ? { images: u.images } : {}),
        ...(u.attachments.length > 0 ? { attachments: u.attachments } : {}),
      });
    }
    if (round.assistantItem && selectedIds.has(round.assistantItem.id)) {
      const a = round.assistantItem;
      const thought = includeThought && a.thought ? a.thought : undefined;
      const toolSummaries =
        includeTools && a.toolSummaries.length > 0 ? a.toolSummaries : undefined;
      if (!a.text.trim() && a.images.length === 0 && !thought && !toolSummaries) {
        continue;
      }
      out.push({
        id: a.id,
        role: 'assistant',
        text: a.text,
        ...(a.images.length > 0 ? { images: a.images } : {}),
        ...(thought ? { thought } : {}),
        ...(toolSummaries ? { toolSummaries } : {}),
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
