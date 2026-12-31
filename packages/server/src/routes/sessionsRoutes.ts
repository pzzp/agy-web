import { existsSync, watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';
import {
  dismissSessionSubagent,
  inspectSessionInternalEvents,
  inspectSessionRuntime,
  inspectSessionsActivity,
  killSessionTask,
  listSessionArtifacts,
  readSessionInternalEventFullContent,
  readTaskLogTail,
  resolveTaskLogPath,
  searchSessionsTranscripts,
} from '../sessionInspector.js';
import {
  appendQuickChatSegment,
  clearQuickChatContext,
  loadQuickChatState,
} from '../quickChat.js';
import {
  loadSessionPrefs,
  patchSessionPrefs,
  saveSessionPrefs,
  type SessionPrefPatch,
} from '../sessionPrefs.js';
import { listHostSkills } from '../skills.js';
import {
  addServerWorkspace,
  loadServerWorkspaces,
  removeServerWorkspace,
  reorderServerWorkspaces,
  saveServerWorkspaces,
} from '../workspaces.js';
import {
  decodeRouteParam,
  errorRes,
  jsonRes,
  readJsonBody,
  type ApiRouteContext,
} from './httpUtils.js';

export async function handleSessionsRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  ctx: ApiRouteContext,
): Promise<Response | null> {
  // ── Quick Chat (persistent scratch conversation) ──────────────────────────
  if (url.pathname === '/api/quick-chat' && req.method === 'GET') {
    try {
      return jsonRes(await loadQuickChatState(), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to load quick chat state');
    }
  }

  if (url.pathname === '/api/quick-chat/segments' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as { sessionId?: unknown };
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId || sessionId.startsWith('draft:')) {
        return jsonRes({ error: 'Expected non-empty sessionId' }, 400);
      }
      return jsonRes(await appendQuickChatSegment(sessionId), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to append quick chat segment');
    }
  }

  if (url.pathname === '/api/quick-chat/clear' && req.method === 'POST') {
    try {
      return jsonRes(await clearQuickChatContext(), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to clear quick chat context');
    }
  }

  // ── Session preferences ───────────────────────────────────────────────────
  if (url.pathname === '/api/session-prefs' && req.method === 'GET') {
    try {
      return jsonRes(await loadSessionPrefs(), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to load session prefs');
    }
  }

  if (url.pathname === '/api/session-prefs' && req.method === 'PUT') {
    try {
      const body = await readJsonBody(req, 512 * 1024);
      return jsonRes(await saveSessionPrefs(body));
    } catch (err) {
      return errorRes(err, 'Failed to save session prefs');
    }
  }

  if (url.pathname === '/api/session-prefs' && req.method === 'PATCH') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const op = body.op;
      let patch: SessionPrefPatch;
      if (op === 'reorderPinned' || op === 'reorderOrder') {
        if (!Array.isArray(body.order) || !body.order.every((v) => typeof v === 'string')) {
          return jsonRes({ error: `Expected { op: "${op}", order: string[] }` }, 400);
        }
        patch = { op, order: body.order };
      } else {
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) {
          return jsonRes({ error: 'Expected non-empty sessionId' }, 400);
        }
        if (
          op === 'pin' ||
          op === 'unpin' ||
          op === 'promote' ||
          op === 'archive' ||
          op === 'unarchive'
        ) {
          patch = { op, sessionId };
        } else if (op === 'rename' && typeof body.title === 'string') {
          patch = { op: 'rename', sessionId, title: body.title };
        } else {
          return jsonRes({ error: 'Invalid session preference patch' }, 400);
        }
      }
      return jsonRes(await patchSessionPrefs(patch));
    } catch (err) {
      return errorRes(err, 'Failed to patch session prefs');
    }
  }

  // ── Skills & Workspaces ───────────────────────────────────────────────────
  if (url.pathname === '/api/skills' && req.method === 'GET') {
    const repeated = url.searchParams.getAll('cwd').map((s) => s.trim()).filter(Boolean);
    const commaCwds = (url.searchParams.get('cwds') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const cwds = Array.from(new Set([...repeated, ...commaCwds]));
    try {
      return jsonRes({ skills: await listHostSkills(cwds) });
    } catch (err) {
      return errorRes(err, 'Failed to list skills');
    }
  }

  if (url.pathname === '/api/workspaces') {
    try {
      if (req.method === 'GET') {
        const discovered = await ctx.daemon.discoverSessionCwds();
        return jsonRes(
          { workspaces: await loadServerWorkspaces(discovered, ctx.defaultCwd) },
          200,
          true,
        );
      }
      if (req.method === 'PUT') {
        const body = (await readJsonBody(req)) as { workspaces?: unknown };
        if (!Array.isArray(body?.workspaces)) {
          return jsonRes({ error: 'Expected { workspaces: string[] }' }, 400);
        }
        const discovered = await ctx.daemon.discoverSessionCwds();
        return jsonRes({
          workspaces: await saveServerWorkspaces(
            body.workspaces.map(String),
            discovered,
            ctx.defaultCwd,
          ),
        });
      }
      if (req.method === 'POST') {
        const body = (await readJsonBody(req)) as { path?: unknown };
        if (typeof body?.path !== 'string' || !body.path.trim()) {
          return jsonRes({ error: 'Expected { path: string }' }, 400);
        }
        const discovered = await ctx.daemon.discoverSessionCwds();
        return jsonRes({
          workspaces: await addServerWorkspace(body.path, discovered, ctx.defaultCwd),
        });
      }
      if (req.method === 'DELETE') {
        const body = (await readJsonBody(req)) as { path?: unknown };
        if (typeof body?.path !== 'string' || !body.path.trim()) {
          return jsonRes({ error: 'Expected { path: string }' }, 400);
        }
        const discovered = await ctx.daemon.discoverSessionCwds();
        return jsonRes({
          workspaces: await removeServerWorkspace(body.path, discovered, ctx.defaultCwd),
        });
      }
      if (req.method === 'PATCH') {
        const body = (await readJsonBody(req)) as { order?: unknown };
        if (!Array.isArray(body?.order)) {
          return jsonRes({ error: 'Expected { order: string[] }' }, 400);
        }
        const discovered = await ctx.daemon.discoverSessionCwds();
        return jsonRes({
          workspaces: await reorderServerWorkspaces(
            body.order.map(String),
            discovered,
            ctx.defaultCwd,
          ),
        });
      }
    } catch (err) {
      return errorRes(err, 'Workspace operation failed');
    }
  }

  // ── Sessions inspector routes ─────────────────────────────────────────────
  if (url.pathname === '/api/sessions/activity' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      let ids: string[];
      if (req.method === 'GET') {
        ids = (url.searchParams.get('ids') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      } else {
        const body = ((await readJsonBody(req, 256 * 1024)) ?? {}) as { ids?: unknown };
        if (!Array.isArray(body.ids)) {
          return jsonRes({ error: 'Expected { ids: string[] }' }, 400);
        }
        ids = body.ids.map((s) => String(s).trim()).filter(Boolean);
      }
      const state = await ctx.daemon.queryActiveSessionState();
      const active = await inspectSessionsActivity(
        ids,
        new Set(state.activePromptIds),
        new Set(state.pendingPermissionIds),
        {
          agentPid: state.agentPid,
          agentStartedAtMs: state.agentStartedAtMs,
          ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
          ...(state.touchedSessionIds
            ? { touchedSessionIds: new Set(state.touchedSessionIds) }
            : {}),
          ...(state.dismissedSchedules
            ? { dismissedSchedules: new Set(state.dismissedSchedules) }
            : {}),
          ...(state.dismissedSubagents
            ? { dismissedSubagents: new Set(state.dismissedSubagents) }
            : {}),
        },
      );
      return jsonRes({ active }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to inspect sessions activity');
    }
  }

  if (url.pathname === '/api/sessions/search' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, 256 * 1024)) ?? {}) as {
        query?: unknown;
        sessionIds?: unknown;
        limit?: unknown;
      };
      const q = typeof body.query === 'string' ? body.query : '';
      const ids = Array.isArray(body.sessionIds) ? body.sessionIds.map(String) : [];
      const limit = typeof body.limit === 'number' ? body.limit : 20;
      return jsonRes({ hits: await searchSessionsTranscripts(q, ids, limit) }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to search sessions');
    }
  }

  const killTaskMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/kill$/);
  if (killTaskMatch && req.method === 'POST') {
    try {
      const sid = decodeRouteParam(killTaskMatch[1]);
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
      const commandLine = typeof body.commandLine === 'string' ? body.commandLine : undefined;
      if (!taskId && !commandLine) {
        return jsonRes({ ok: false, error: 'Missing taskId or commandLine' }, 400);
      }
      const state = await ctx.daemon.queryActiveSessionState();
      const result = await killSessionTask(sid, taskId || 'inline-command', {
        commandLine,
        preferredAgentPid: state.agentPid,
        trackedTasks: state.trackedTasks,
      });
      const resolvedTaskId = result.taskId || taskId;
      if (result.ok && result.isSchedule && resolvedTaskId) {
        await ctx.daemon.notifyDismissSchedule(sid, resolvedTaskId);
      } else {
        ctx.daemon.notifyActivityRefresh(
          result.ok && resolvedTaskId ? { sessionId: sid, taskId: resolvedTaskId } : undefined,
        );
      }
      return jsonRes(result, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to kill task');
    }
  }

  const dismissSubagentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/dismiss$/);
  if (dismissSubagentMatch && req.method === 'POST') {
    try {
      const sid = decodeRouteParam(dismissSubagentMatch[1]);
      const body = ((await readJsonBody(req)) ?? {}) as { subagentId?: unknown };
      const subagentId = typeof body.subagentId === 'string' ? body.subagentId.trim() : '';
      if (!subagentId) return jsonRes({ ok: false, error: 'Missing subagentId' }, 400);
      const health = await ctx.daemon.queryHealth();
      const result = await dismissSessionSubagent(sid, subagentId, health.agentPid);
      if (result.ok) {
        await ctx.daemon.notifyDismissSubagent(sid, subagentId);
      }
      return jsonRes(result, result.ok ? 200 : 400, true);
    } catch (err) {
      return errorRes(err, 'Failed to dismiss subagent');
    }
  }

  const artifactsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts$/);
  if (artifactsMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(artifactsMatch[1]);
      return jsonRes({ artifacts: await listSessionArtifacts(sid) }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to list session artifacts');
    }
  }

  const eventDetailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events\/(\d+)$/);
  if (eventDetailMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(eventDetailMatch[1]);
      const stepIndex = Number.parseInt(eventDetailMatch[2], 10);
      const content = await readSessionInternalEventFullContent(sid, stepIndex);
      return jsonRes({ stepIndex, content }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to load full event content');
    }
  }

  const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (eventsMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(eventsMatch[1]);
      const evCwd = url.searchParams.get('cwd') || undefined;
      return jsonRes(await inspectSessionInternalEvents(sid, evCwd), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to inspect session internal events');
    }
  }

  const taskTailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/tail$/);
  if (taskTailMatch && req.method === 'GET') {
    const sid = decodeRouteParam(taskTailMatch[1]);
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    const validIds = ids.filter((id) => resolveTaskLogPath(sid, id) !== null);
    if (validIds.length === 0) {
      return jsonRes({ error: 'Missing valid task ids' }, 400);
    }
    const firstPath = resolveTaskLogPath(sid, validIds[0])!;
    const tasksDir = dirname(firstPath);
    const encoder = new TextEncoder();
    let watcher: FSWatcher | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let lastJson = '';

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore already closed
        }
        watcher = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        req.signal.addEventListener('abort', cleanup, { once: true });

        const emit = async () => {
          if (closed) return;
          const tails: Record<string, string> = {};
          await Promise.all(
            validIds.map(async (tid) => {
              const text = await readTaskLogTail(sid, tid);
              if (text !== undefined) tails[tid] = text;
            }),
          );
          if (closed) return;
          const serialized = JSON.stringify({ tails });
          if (serialized === lastJson) return;
          lastJson = serialized;
          try {
            controller.enqueue(encoder.encode(`data: ${serialized}\n\n`));
          } catch {
            cleanup();
          }
        };
        const scheduleEmit = () => {
          if (closed || debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void emit();
          }, 120);
        };
        try {
          controller.enqueue(encoder.encode(': connected\n\n'));
        } catch {
          cleanup();
          return;
        }
        void emit();
        if (existsSync(tasksDir)) {
          try {
            watcher = watch(tasksDir, () => scheduleEmit());
            watcher.on('error', () => {
              watcher?.close();
              watcher = null;
            });
          } catch {
            watcher = null;
          }
        }
        pollTimer = setInterval(() => void emit(), 1500);
        hbTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            cleanup();
          }
        }, 25_000);
      },
      cancel: cleanup,
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  const runtimeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runtime$/);
  if (runtimeMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(runtimeMatch[1]);
      const state = await ctx.daemon.queryActiveSessionState();
      return jsonRes(
        await inspectSessionRuntime(sid, state.activePromptIds.includes(sid), {
          agentPid: state.agentPid,
          agentStartedAtMs: state.agentStartedAtMs,
          activePromptIds: new Set(state.activePromptIds),
          ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
          ...(state.dismissedSchedules
            ? { dismissedSchedules: new Set(state.dismissedSchedules) }
            : {}),
          ...(state.dismissedSubagents
            ? { dismissedSubagents: new Set(state.dismissedSubagents) }
            : {}),
        }),
        200,
        true,
      );
    } catch (err) {
      return errorRes(err, 'Failed to inspect session runtime');
    }
  }

  return null;
}
