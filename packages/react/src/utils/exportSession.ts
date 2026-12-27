import { sessionStore, isUserVisibleContent } from '@acp-components/core';
import type { SessionId } from '@acp-components/core';

export function buildSessionMarkdown(sessionId: SessionId, title?: string | null): string {
  const data = sessionStore.getState().sessions.get(sessionId);
  const messages = data?.messages ?? [];
  const lines: string[] = [];
  lines.push(`# ${title || sessionId}`);
  lines.push('');
  lines.push(`- Session ID: \`${sessionId}\``);
  lines.push(`- Exported At: ${new Date().toISOString()}`);
  lines.push('');

  for (const msg of messages) {
    lines.push('---');
    lines.push('');
    lines.push(msg.role === 'user' ? '## User' : '## Assistant');
    lines.push('');

    for (const part of msg.parts) {
      if (part.type === 'thought') {
        const thoughtText = part.thought
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (thoughtText) {
          lines.push('<details>');
          lines.push('<summary>Thinking</summary>');
          lines.push('');
          lines.push(thoughtText);
          lines.push('');
          lines.push('</details>');
          lines.push('');
        }
      } else if (part.type === 'content') {
        for (const block of part.content) {
          if (!isUserVisibleContent(block)) continue;
          if (block.type === 'text') {
            lines.push((block as { text: string }).text);
            lines.push('');
          } else if (block.type === 'resource_link') {
            const link = block as { name?: string; uri: string };
            lines.push(`- Attachment: [${link.name || link.uri}](${link.uri})`);
            lines.push('');
          } else if (block.type === 'image') {
            lines.push('- [Image attachment]');
            lines.push('');
          }
        }
      } else if (part.type === 'tool_calls') {
        for (const tc of part.toolCalls) {
          lines.push(`> Tool: **${tc.title || tc.name || tc.toolCallId}** (\`${tc.status}\`)`);
        }
        lines.push('');
      } else if (part.type === 'notice') {
        lines.push(`> **${part.title}**${part.description ? `: ${part.description}` : ''}`);
        lines.push('');
      }
    }
  }

  return lines.join('\n').trim() + '\n';
}

export function exportSessionToMarkdown(sessionId: SessionId, title?: string | null): void {
  const md = buildSessionMarkdown(sessionId, title);
  const safeName = (title || sessionId)
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, '_')
    .slice(0, 64);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName || 'session'}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
