import type { HostQuickChatSegment } from '../context/PlatformContext';

/**
 * Built-in system prompt appendix for sessions created from the Web Workbench.
 *
 * Injected via ACP `session/new` `_meta.antigravity.systemPrompt.append` ONLY
 * when the connected agent advertises support for it, so terminal CLI sessions
 * remain completely unaffected.
 */
export const DEFAULT_WEB_SYSTEM_PROMPT = [
  'You are responding in an interactive Web Workbench with full rich Markdown rendering (GFM, KaTeX math, syntax-highlighted fenced code blocks, Mermaid diagrams, and GitHub Alerts).',
  '- Write mathematical expressions using standard LaTeX (`$...$` inline and `$$...$$` display blocks) instead of Unicode math approximations (such as `α²`, `∑`, `→`, or plain-text fractions). Never wrap `$...$` LaTeX inside inline code backticks.',
  '- Present code, configs, diffs, and command output in fenced code blocks with explicit language tags (e.g. ```ts, ```python, ```bash, ```diff), and use GFM tables for structured comparisons. Inside GFM table cells, never write an unescaped `|` (even inside inline code or math, it splits columns and breaks the table—use `\\|` or `\\lvert x \\rvert`).',
  '- When using `**bold**` next to CJK text and punctuation (quotes, parentheses, etc.), put punctuation outside `**` (e.g. `表示“**内容**”`) or leave spaces around `**` (e.g. `表示 **“内容”**`) so CommonMark emphasis delimiters parse cleanly.',
  '- For flows, architectures, sequences, state machines, class/ER models, or simple charts, prefer ```mermaid diagrams (`flowchart`, `sequenceDiagram`, `stateDiagram-v2`, `classDiagram`, `erDiagram`, `xychart-beta`; quote node labels that contain parentheses or special characters) rather than hand-drawn ASCII or box-drawing diagrams.',
  '- Use GitHub Alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) for important callouts, and use clickable `file:///abs/path` Markdown links when referencing files.',
  '- The user is reading your replies in AGY Web (a browser workbench), NOT the `agy` terminal CLI. Never tell the user to run `/artifact` or other terminal-only CLI slash commands (such as `/config` or `/exit`)—those CLI instructions in `<cli_overrides>` do not apply here. To reference any report, plan, or artifact, link it directly with `[basename](file:///abs/path)` (which opens in the workbench viewer), and ask the user to reply directly when approval is needed.',
  '- Keep responses concise and natural—only use formulas or diagrams when they genuinely clarify the explanation.',
].join('\n');

export interface QuickChatPromptContext {
  indexFilePath?: string | null;
  segments: readonly HostQuickChatSegment[];
  currentSessionId?: string | null;
}

const MAX_INLINE_QUICK_CHAT_SEGMENTS = 10;

function formatUtcTimestamp(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso.trim());
  if (m) return `${m[1]} ${m[2]}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.trim();
  return `${d.toISOString().slice(0, 16).replace('T', ' ')}Z`;
}

/**
 * Build a concise, reverse-chronological history lookup guide injected only
 * into Quick Chat sessions so the agent can immediately locate prior cleared
 * Quick Chat segments without scanning all Antigravity conversations.
 */
export function buildQuickChatHistoryPrompt(
  context: QuickChatPromptContext | null | undefined,
): string | undefined {
  if (!context) return undefined;
  const indexPath = context.indexFilePath?.trim() || null;
  const prior = context.segments
    .filter((s) => s.sessionId && s.sessionId !== context.currentSessionId)
    .reverse();

  const lines: string[] = [
    'You are in AGY Web\'s **Quick Chat** — a continuous rolling window where the user periodically clears context into a fresh session while earlier Quick Chat segments stay scrollable above.',
    '- When the user refers to earlier Quick Chat discussions or prior records before a context clear, **do NOT scan all conversations under `<appDataDir>/brain/`**.',
    '- Search ONLY Quick Chat\'s own prior segments in **reverse chronological order** (newest first). For any segment `<sessionId>`, read `<appDataDir>/brain/<sessionId>/.system_generated/logs/transcript.jsonl` (compact first; read only specific truncated lines from `transcript_full.jsonl` when `truncated_fields` is present).',
  ];

  if (indexPath) {
    lines.push(
      `- Full authoritative Quick Chat segment index (JSON \`segments\` array ordered oldest-to-newest — iterate from the end backwards): \`${indexPath}\``,
    );
  }

  if (prior.length > 0) {
    lines.push('- Recent prior Quick Chat segments (newest first):');
    const visible = prior.slice(0, MAX_INLINE_QUICK_CHAT_SEGMENTS);
    for (const seg of visible) {
      const timeRange = seg.clearedAt
        ? `${formatUtcTimestamp(seg.createdAt)} ~ ${formatUtcTimestamp(seg.clearedAt)}`
        : formatUtcTimestamp(seg.createdAt);
      const parts = [timeRange, `\`${seg.sessionId}\``];
      if (seg.turnCount && seg.turnCount > 0) {
        parts.push(seg.turnCount === 1 ? '1 turn' : `${seg.turnCount} turns`);
      }
      if (seg.summary) {
        const cleanSummary = seg.summary.replace(/\s+/g, ' ').replace(/"/g, '\\"').trim();
        if (cleanSummary) {
          parts.push(`"${cleanSummary}"`);
        }
      }
      lines.push(`  - ${parts.join(' | ')}`);
    }
    if (prior.length > MAX_INLINE_QUICK_CHAT_SEGMENTS) {
      const remaining = prior.length - MAX_INLINE_QUICK_CHAT_SEGMENTS;
      lines.push(
        indexPath
          ? `  - ...and ${remaining} older segment(s) in \`${indexPath}\` (read \`segments\` in reverse order).`
          : `  - ...and ${remaining} older segment(s).`,
      );
    }
  } else {
    lines.push('- No prior cleared Quick Chat segments exist yet.');
  }

  return lines.join('\n');
}

/**
 * Combine the built-in web rich-rendering prompt (when enabled), any
 * user-defined custom appendix, and optional Quick Chat history guidance.
 * Returns `undefined` when all parts are empty/disabled.
 */
export function buildWebSystemPromptAppend(
  richPromptEnabled: boolean,
  customPrompt?: string | null,
  quickChatContext?: QuickChatPromptContext | null,
): string | undefined {
  const parts: string[] = [];
  if (richPromptEnabled) {
    parts.push(DEFAULT_WEB_SYSTEM_PROMPT);
  }
  const extra = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  if (extra) {
    parts.push(extra);
  }
  const quickChatPrompt = buildQuickChatHistoryPrompt(quickChatContext);
  if (quickChatPrompt) {
    parts.push(quickChatPrompt);
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
