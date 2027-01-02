import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  appendDispatcherSegment,
  clearDispatcherContext,
  deleteTaskSession,
  emitDispatcherEvent,
  listProjectsWithDiscovery,
  loadDispatcherState,
  parseRelativeOrIsoTime,
  prepareTaskWorkspace,
  renameManagedTaskBySessionId,
  stageTaskSession,
  subscribeDispatcherEvents,
  updateTaskSession,
  type ManagedTaskStatus,
  type PrepareWorkspaceInput,
  type StageTaskInput,
  type UpdateTaskPatch,
} from '../dispatcher.js';
import { loadQuickChatState } from '../quickChat.js';
import {
  getBrainRoot,
  inspectSessionsActivity,
  isSafeSessionId,
  searchSessionsTranscripts,
  type SessionActivitySummary,
} from '../sessionInspector.js';
import { loadSessionPrefs, patchSessionPrefs } from '../sessionPrefs.js';
import { loadServerWorkspaces } from '../workspaces.js';
import {
  decodeRouteParam,
  errorRes,
  jsonRes,
  readJsonBody,
  type ApiRouteContext,
} from './httpUtils.js';

function resolveApiBaseUrl(url: URL, ctx: ApiRouteContext): string {
  const fromCtx = ctx.getApiBaseUrl?.();
  if (fromCtx) return fromCtx;
  return `${url.protocol}//${url.host}`;
}

export async function handleDispatcherRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  ctx: ApiRouteContext,
): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/dispatcher')) return null;

  const apiBaseUrl = resolveApiBaseUrl(url, ctx);

  // ── State & Dispatcher Console Segments ──────────────────────────────────
  if (url.pathname === '/api/dispatcher/state' && req.method === 'GET') {
    try {
      const state = await loadDispatcherState(apiBaseUrl);
      return jsonRes(state, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to load dispatcher state');
    }
  }

  if (url.pathname === '/api/dispatcher/segments' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as { sessionId?: unknown };
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId || sessionId.startsWith('draft:')) {
        return jsonRes({ error: 'Expected non-empty sessionId' }, 400);
      }
      return jsonRes(await appendDispatcherSegment(sessionId, apiBaseUrl), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to append dispatcher segment');
    }
  }

  if (url.pathname === '/api/dispatcher/clear' && req.method === 'POST') {
    try {
      return jsonRes(await clearDispatcherContext(apiBaseUrl), 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to clear dispatcher context');
    }
  }

  // ── SSE real-time events stream ──────────────────────────────────────────
  if (url.pathname === '/api/dispatcher/events' && req.method === 'GET') {
    const encoder = new TextEncoder();
    let unsub: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      req.signal?.removeEventListener('abort', cleanup);
      if (ctrl) {
        const c = ctrl;
        ctrl = null;
        try {
          c.close();
        } catch {}
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctrl = controller;
        if (req.signal?.aborted) {
          cleanup();
          return;
        }
        req.signal?.addEventListener('abort', cleanup, { once: true });
        const sendChunk = (payload: string) => {
          if (closed || !ctrl) return;
          try {
            ctrl.enqueue(encoder.encode(payload));
          } catch {
            cleanup();
          }
        };
        sendChunk(': connected\n\n');
        if (closed) return;
        unsub = subscribeDispatcherEvents((ev) => {
          sendChunk(`data: ${JSON.stringify(ev)}\n\n`);
        });
        keepalive = setInterval(() => sendChunk(': keepalive\n\n'), 25_000);
      },
      cancel: cleanup,
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  // ── Projects discovery & preparation ─────────────────────────────────────
  if (url.pathname === '/api/dispatcher/projects' && req.method === 'GET') {
    try {
      const discoveredCwds = await ctx.daemon.discoverSessionCwds();
      const workspaces = await loadServerWorkspaces(discoveredCwds, ctx.defaultCwd);
      const projects = await listProjectsWithDiscovery(workspaces, ctx.defaultCwd, apiBaseUrl);
      return jsonRes({ projects }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to list projects');
    }
  }

  if (url.pathname === '/api/dispatcher/projects/prepare' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as PrepareWorkspaceInput;
      const result = await prepareTaskWorkspace(body, ctx.defaultCwd, apiBaseUrl);
      return jsonRes(result, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to prepare project workspace');
    }
  }

  // ── Managed Task Sessions CRUD ───────────────────────────────────────────
  if (url.pathname === '/api/dispatcher/tasks' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as StageTaskInput;
      const { task, state } = await stageTaskSession(body, apiBaseUrl);
      return jsonRes({ task, revision: state.revision }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to stage task session');
    }
  }

  const taskMatch = /^\/api\/dispatcher\/tasks\/([^/]+)$/.exec(url.pathname);
  if (taskMatch) {
    const taskId = decodeRouteParam(taskMatch[1]);
    if (!taskId) return jsonRes({ error: 'Invalid taskId' }, 400);

    if (req.method === 'PATCH') {
      try {
        const body = ((await readJsonBody(req)) ?? {}) as UpdateTaskPatch;
        const { task, state } = await updateTaskSession(taskId, body, apiBaseUrl);
        if (task.sessionId && body.title) {
          await patchSessionPrefs({ op: 'rename', sessionId: task.sessionId, title: task.title }).catch(
            () => {},
          );
        }
        return jsonRes({ task, revision: state.revision }, 200, true);
      } catch (err) {
        return errorRes(err, 'Failed to update task session');
      }
    }

    if (req.method === 'DELETE') {
      try {
        const removeWorktree = url.searchParams.get('removeWorktree') === '1';
        const force = url.searchParams.get('force') === '1';
        const res = await deleteTaskSession(taskId, { removeWorktree, force }, apiBaseUrl);
        return jsonRes(
          { ok: true, worktreeRemoved: res.worktreeRemoved, revision: res.state.revision },
          200,
          true,
        );
      } catch (err) {
        return errorRes(err, 'Failed to delete task session');
      }
    }
  }

  // ── Session Query / Search / Filter / Monitor / Rename / UI Focus ────────
  if (url.pathname === '/api/dispatcher/sessions' && req.method === 'GET') {
    try {
      const state = await loadDispatcherState(apiBaseUrl);
      const prefs = await loadSessionPrefs();
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'managed';
      const projectFilter = (url.searchParams.get('project') ?? '').trim().toLowerCase();
      const statusFilter = (url.searchParams.get('status') ?? '').trim().toLowerCase();
      const query = (url.searchParams.get('q') ?? '').trim();
      const sinceMs = parseRelativeOrIsoTime(url.searchParams.get('since'));
      const untilMs = parseRelativeOrIsoTime(url.searchParams.get('until'));

      const [activeState, listedSessions, quickChatState] = await Promise.all([
        ctx.daemon.queryActiveSessionState(),
        scope === 'all' && ctx.daemon.listSessions
          ? ctx.daemon.listSessions().catch(() => [])
          : Promise.resolve([]),
        scope === 'all' ? loadQuickChatState().catch(() => null) : Promise.resolve(null),
      ]);
      const listedById = new Map(listedSessions.map((s) => [s.sessionId, s]));
      const quickChatSegIds = new Set(quickChatState?.segments.map((s) => s.sessionId) ?? []);
      const dispatcherSegIds = new Set(state.segments.map((s) => s.sessionId));

      const realSessionIds = new Set<string>();
      for (const task of state.tasks) {
        if (task.sessionId) realSessionIds.add(task.sessionId);
      }
      const diskUpdatedAtById = new Map<string, string>();
      if (scope === 'all') {
        for (const s of listedSessions) realSessionIds.add(s.sessionId);
        for (const sid of activeState.touchedSessionIds ?? []) realSessionIds.add(sid);
        for (const sid of activeState.activePromptIds ?? []) realSessionIds.add(sid);
        for (const sid of Object.keys(prefs.titles)) realSessionIds.add(sid);
        for (const sid of prefs.pinned) realSessionIds.add(sid);

        // Include on-disk brain sessions & gather fallback updatedAt timestamps when
        // ACP session/list did not return metadata (e.g., older daemon or disk-only history).
        try {
          const brainRoot = getBrainRoot();
          const entries = await readdir(brainRoot, { withFileTypes: true });
          const candidateDirs = entries
            .filter((e) => e.isDirectory() && isSafeSessionId(e.name))
            .map((e) => e.name)
            .slice(0, 400);
          await Promise.all(
            candidateDirs.map(async (sid) => {
              if (quickChatSegIds.has(sid) || dispatcherSegIds.has(sid)) return;
              realSessionIds.add(sid);
              if (!listedById.get(sid)?.updatedAt) {
                const logPath = join(brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl');
                const st =
                  (await stat(logPath).catch(() => null)) ??
                  (await stat(join(brainRoot, sid)).catch(() => null));
                if (st) {
                  diskUpdatedAtById.set(sid, new Date(st.mtimeMs).toISOString());
                }
              }
            }),
          );
        } catch {
          // Non-fatal if brain directory does not exist yet
        }
      }

      const idList = Array.from(realSessionIds);
      const [activityMap, transcriptHits] = await Promise.all([
        idList.length > 0
          ? inspectSessionsActivity(
              idList,
              new Set(activeState.activePromptIds),
              new Set(activeState.pendingPermissionIds),
              {
                agentPid: activeState.agentPid,
                agentStartedAtMs: activeState.agentStartedAtMs,
                ...(activeState.trackedTasks ? { trackedTasks: activeState.trackedTasks } : {}),
                ...(activeState.touchedSessionIds
                  ? { touchedSessionIds: new Set(activeState.touchedSessionIds) }
                  : {}),
                ...(activeState.dismissedSchedules
                  ? { dismissedSchedules: new Set(activeState.dismissedSchedules) }
                  : {}),
                ...(activeState.dismissedSubagents
                  ? { dismissedSubagents: new Set(activeState.dismissedSubagents) }
                  : {}),
              },
            )
          : Promise.resolve({} as Record<string, SessionActivitySummary>),
        query && idList.length > 0
          ? searchSessionsTranscripts(query, idList, 40)
          : Promise.resolve([]),
      ]);

      const hitBySession = new Map(transcriptHits.map((h) => [h.sessionId, h]));
      const queryLower = query.toLowerCase();
      const managedBySessionId = new Map(
        state.tasks.filter((t) => t.sessionId).map((t) => [t.sessionId!, t]),
      );

      interface SessionQueryItem {
        managed: boolean;
        taskId?: string;
        sessionId: string | null;
        status: ManagedTaskStatus | 'regular';
        title: string;
        cwd?: string;
        projects: typeof state.tasks[number]['projects'];
        worktree?: typeof state.tasks[number]['worktree'];
        createdAt?: string;
        updatedAt?: string;
        running: boolean;
        pendingPermission: boolean;
        runningTasks: number;
        runningSubagents: number;
        snippet?: string;
      }

      const items: SessionQueryItem[] = [];

      for (const task of state.tasks) {
        const act = task.sessionId ? activityMap[task.sessionId] : undefined;
        const running = Boolean(
          act && (act.activePrompt || act.runningTasks > 0 || act.runningSubagents > 0),
        );
        const title = (task.sessionId && prefs.titles[task.sessionId]) || task.title;
        items.push({
          managed: true,
          taskId: task.taskId,
          sessionId: task.sessionId,
          status: task.status,
          title,
          cwd: task.cwd,
          projects: task.projects,
          ...(task.worktree ? { worktree: task.worktree } : {}),
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          running,
          pendingPermission: Boolean(act?.pendingPermission),
          runningTasks: act?.runningTasks ?? 0,
          runningSubagents: act?.runningSubagents ?? 0,
          ...(task.sessionId && hitBySession.has(task.sessionId)
            ? { snippet: hitBySession.get(task.sessionId)!.snippet }
            : {}),
        });
      }

      if (scope === 'all') {
        for (const sid of idList) {
          if (managedBySessionId.has(sid) || dispatcherSegIds.has(sid) || quickChatSegIds.has(sid)) {
            continue;
          }
          const act = activityMap[sid];
          const running = Boolean(
            act && (act.activePrompt || act.runningTasks > 0 || act.runningSubagents > 0),
          );
          const listed = listedById.get(sid);
          const updatedAt = listed?.updatedAt ?? diskUpdatedAtById.get(sid);
          items.push({
            managed: false,
            sessionId: sid,
            status: 'regular',
            title: prefs.titles[sid] || listed?.title || sid,
            ...(listed?.cwd ? { cwd: listed.cwd } : {}),
            projects: [],
            ...(updatedAt ? { updatedAt } : {}),
            running,
            pendingPermission: Boolean(act?.pendingPermission),
            runningTasks: act?.runningTasks ?? 0,
            runningSubagents: act?.runningSubagents ?? 0,
            ...(hitBySession.has(sid) ? { snippet: hitBySession.get(sid)!.snippet } : {}),
          });
        }
      }

      const filtered = items.filter((item) => {
        if (projectFilter) {
          const hay = [
            item.cwd ?? '',
            ...item.projects.flatMap((p) => [p.name, p.rootPath, p.branch ?? '']),
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(projectFilter)) return false;
        }
        if (statusFilter) {
          if (statusFilter === 'running') {
            if (!item.running) return false;
          } else if (item.status !== statusFilter) {
            return false;
          }
        }
        const tsMs = item.updatedAt
          ? Date.parse(item.updatedAt)
          : item.createdAt
            ? Date.parse(item.createdAt)
            : NaN;
        if (sinceMs !== null && (!Number.isFinite(tsMs) || tsMs < sinceMs)) return false;
        if (untilMs !== null && (!Number.isFinite(tsMs) || tsMs > untilMs)) return false;
        if (queryLower) {
          const metaMatch = [
            item.title,
            item.cwd ?? '',
            item.sessionId ?? '',
            ...item.projects.flatMap((p) => [p.name, p.rootPath, p.branch ?? '']),
          ]
            .join(' ')
            .toLowerCase()
            .includes(queryLower);
          const transcriptMatch = Boolean(item.snippet);
          if (!metaMatch && !transcriptMatch) return false;
        }
        return true;
      });

      return jsonRes({ sessions: filtered, total: filtered.length }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to query dispatcher sessions');
    }
  }

  if (url.pathname === '/api/dispatcher/sessions/rename' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as {
        taskId?: unknown;
        sessionId?: unknown;
        title?: unknown;
      };
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!title || (!taskId && !sessionId)) {
        return jsonRes({ error: 'Expected title and taskId or sessionId' }, 400);
      }
      let updatedTask = null;
      if (taskId) {
        const res = await updateTaskSession(taskId, { title }, apiBaseUrl);
        updatedTask = res.task;
      } else if (sessionId) {
        updatedTask = await renameManagedTaskBySessionId(sessionId, title, apiBaseUrl);
      }
      const targetSid = sessionId || updatedTask?.sessionId || '';
      if (targetSid) {
        await patchSessionPrefs({ op: 'rename', sessionId: targetSid, title });
      }
      return jsonRes({ ok: true, task: updatedTask, sessionId: targetSid || null, title }, 200, true);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to rename session' },
        400,
      );
    }
  }

  if (url.pathname === '/api/dispatcher/ui/focus' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as { taskId?: unknown; sessionId?: unknown };
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : undefined;
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined;
      if (!taskId && !sessionId) {
        return jsonRes({ error: 'Expected taskId or sessionId' }, 400);
      }
      const state = await loadDispatcherState(apiBaseUrl);
      emitDispatcherEvent({
        type: 'focus_target',
        revision: state.revision,
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      return jsonRes({ ok: true }, 200, true);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to focus target' },
        400,
      );
    }
  }

  return null;
}
