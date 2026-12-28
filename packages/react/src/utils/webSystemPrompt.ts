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

/**
 * Combine the built-in web rich-rendering prompt (when enabled) with any
 * user-defined custom appendix. Returns `undefined` when both are empty/disabled.
 */
export function buildWebSystemPromptAppend(
  richPromptEnabled: boolean,
  customPrompt?: string | null,
): string | undefined {
  const parts: string[] = [];
  if (richPromptEnabled) {
    parts.push(DEFAULT_WEB_SYSTEM_PROMPT);
  }
  const extra = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  if (extra) {
    parts.push(extra);
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}
