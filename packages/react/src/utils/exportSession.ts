import {
  acpStore,
  fetchHistoricalRounds,
  findWorkspaceBySession,
  isUserVisibleContent,
  loadSession as coreLoadSession,
  reconcileRoundToolCallPatches,
  sessionStore,
} from '@acp-components/core';
import type { AcpClient, Message, SessionId, ToolCallState } from '@acp-components/core';
import { getCachedRounds, putCachedRounds } from './sessionCache';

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

export interface ExportFullSessionOptions {
  title?: string | null;
  cwd?: string | null;
  agentId?: string | null;
  getClient?: (agentId: string) => AcpClient | null;
  loadEarlierRounds?: () => Promise<boolean>;
}

/**
 * Ensure full transcript history is loaded for `sessionId` (handling both
 * unloaded sessions and windowed tail-only sessions) before exporting Markdown.
 * Returns `false` if the session still has no messages to export.
 */
export async function exportFullSessionToMarkdown(
  sessionId: SessionId,
  options: ExportFullSessionOptions = {},
): Promise<boolean> {
  const existing = sessionStore.getState().sessions.get(sessionId);
  const acpState = acpStore.getState();
  const wsCwd = options.cwd ?? findWorkspaceBySession(acpState.workspaces, sessionId);
  const meta = wsCwd ? acpState.workspaces.get(wsCwd)?.sessions.get(sessionId) : undefined;
  const resolvedAgentId = options.agentId ?? meta?.agentId ?? null;
  const client = resolvedAgentId && options.getClient ? options.getClient(resolvedAgentId) : null;

  if ((!existing || existing.messages.length === 0) && client && wsCwd) {
    await coreLoadSession(client, sessionId, wsCwd);
  }

  const afterLoad = sessionStore.getState().sessions.get(sessionId);
  if (afterLoad && afterLoad.loadedFromRound > 0) {
    if (options.loadEarlierRounds) {
      await options.loadEarlierRounds();
    } else if (client) {
      const currentFrom = afterLoad.loadedFromRound;
      const wanted: number[] = [];
      for (let i = 0; i < currentFrom; i++) wanted.push(i);
      const orphanUpdatesByRound = new Map<number, Array<[string, Partial<ToolCallState>]>>();
      const cached = await getCachedRounds(sessionId, wanted, { orphanUpdatesByRound });
      const missing = wanted.filter((idx) => !cached.has(idx));
      if (missing.length > 0) {
        const fetched = await fetchHistoricalRounds(client, sessionId, missing, {
          orphanUpdatesByRound,
        });
        for (const [idx, msgs] of fetched) cached.set(idx, msgs);
        const storeOrphans = sessionStore.getState().sessions.get(sessionId)?.orphanedToolCallUpdates;
        if (orphanUpdatesByRound.size > 0 || (storeOrphans && storeOrphans.size > 0)) {
          reconcileRoundToolCallPatches(cached, orphanUpdatesByRound, storeOrphans);
        }
        const toCache: Array<{
          index: number;
          messages: Message[];
          orphanToolCallUpdates?: Array<[string, Partial<ToolCallState>]>;
        }> = [];
        for (const idx of fetched.keys()) {
          const msgs = cached.get(idx);
          if (!msgs) continue;
          const orphans = orphanUpdatesByRound.get(idx);
          toCache.push({
            index: idx,
            messages: msgs,
            ...(orphans && orphans.length > 0 ? { orphanToolCallUpdates: orphans } : {}),
          });
        }
        if (toCache.length > 0) void putCachedRounds(sessionId, toCache);
      }
      let effectiveTarget = currentFrom;
      for (let i = currentFrom - 1; i >= 0; i--) {
        if (!cached.has(i)) break;
        effectiveTarget = i;
      }
      if (effectiveTarget < currentFrom) {
        const toPrepend: Message[] = [];
        for (let i = effectiveTarget; i < currentFrom; i++) {
          const msgs = cached.get(i);
          if (msgs) toPrepend.push(...msgs);
        }
        sessionStore
          .getState()
          .prependHistoricalMessages(sessionId, toPrepend, effectiveTarget);
      }
    }
  }

  const finalData = sessionStore.getState().sessions.get(sessionId);
  if (!finalData || finalData.messages.length === 0) {
    return false;
  }
  exportSessionToMarkdown(sessionId, options.title);
  return true;
}
