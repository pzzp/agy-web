import {
  enqueueElicitationForm,
  enqueueElicitationUrl,
  completeElicitationById,
} from '@acp-components/react';
import type {
  Platform,
  PlatformStorage,
  FileTreeNode,
  FileTreeWatchCallbacks,
  FileTreeWatcher,
  HostGitDiffScope,
  Skill,
} from '@acp-components/react';

// ---------------------------------------------------------------------------
// Web Platform - browser capabilities backed by the local AGY Web HTTP/WS server.
// ---------------------------------------------------------------------------

async function serverReadDirectory(
  path: string,
  options?: { showHidden?: boolean },
): Promise<FileTreeNode[]> {
  const qs = new URLSearchParams({ path });
  if (options?.showHidden) qs.set('showHidden', '1');
  const res = await fetch(`./api/readdir?${qs.toString()}`, { cache: 'no-store' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

async function serverCreateDirectory(path: string): Promise<void> {
  const res = await fetch('./api/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
}

async function serverReadFileContent(path: string): Promise<string> {
  const res = await fetch(`./api/readfile?path=${encodeURIComponent(path)}`, { cache: 'no-store' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  const data = (await res.json()) as { content: string };
  return data.content;
}

async function serverWriteFileContent(path: string, content: string): Promise<void> {
  const res = await fetch('./api/writefile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
}

async function serverSearchFiles(cwd: string, query: string, limit = 40) {
  const res = await fetch(
    `./api/search-files?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}&limit=${limit}`,
    { cache: 'no-store' },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as {
    entries?: Array<{ path: string; relPath: string; name: string; kind: 'file' | 'directory' }>;
  };
  return Array.isArray(data.entries) ? data.entries : [];
}

async function serverSearchContent(
  cwd: string,
  query: string,
  options?: { caseSensitive?: boolean; regex?: boolean; glob?: string; limit?: number },
) {
  const qs = new URLSearchParams({ cwd, q: query });
  if (options?.caseSensitive) qs.set('caseSensitive', '1');
  if (options?.regex) qs.set('regex', '1');
  if (options?.glob) qs.set('glob', options.glob);
  if (options?.limit) qs.set('limit', String(options.limit));
  const res = await fetch(`./api/search-content?${qs.toString()}`, { cache: 'no-store' });
  if (!res.ok) return { matches: [], truncated: false };
  return res.json();
}

function serverGetFileRawUrl(path: string, download = false): string {
  return `./api/download?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`;
}

async function serverUploadFile(dir: string, file: File): Promise<{ path: string; size: number }> {
  const res = await fetch(
    `./api/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: await file.arrayBuffer(),
    },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

function createServerFileWatcher(callbacks: FileTreeWatchCallbacks): FileTreeWatcher {
  const eventSources = new Map<string, EventSource>();
  const retryTimers = new Map<string, number>();
  let disposed = false;

  const connectCwd = (cwd: string, attempt = 0) => {
    if (disposed || eventSources.has(cwd)) return;
    const es = new EventSource(`./api/watch?cwd=${encodeURIComponent(cwd)}`);
    eventSources.set(cwd, es);

    es.onopen = () => {
      attempt = 0;
    };

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          type: string;
          cwd: string;
          path: string;
          filePath?: string;
        };
        if (data.type === 'directory') {
          callbacks.onDirectoryChanged(data.cwd, data.path);
        } else {
          callbacks.onWorkspaceChanged(data.cwd);
        }
        window.dispatchEvent(
          new CustomEvent('acp:fs-changed', {
            detail: { cwd: data.cwd, path: data.path, filePath: data.filePath },
          }),
        );
      } catch {
        // Ignore malformed server events.
      }
    };

    es.onerror = () => {
      // Only manually reconnect with exponential backoff if EventSource gave up (CLOSED).
      if (es.readyState === EventSource.CLOSED) {
        eventSources.delete(cwd);
        if (!disposed) {
          const delay = Math.min(30_000, 1500 * Math.pow(2, Math.min(attempt, 4)));
          const timer = window.setTimeout(() => {
            retryTimers.delete(cwd);
            connectCwd(cwd, attempt + 1);
          }, delay);
          retryTimers.set(cwd, timer);
        }
      }
    };
  };

  const subscribe = (cwd: string) => {
    connectCwd(cwd, 0);
  };

  const unsubscribe = (cwd: string) => {
    const timer = retryTimers.get(cwd);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      retryTimers.delete(cwd);
    }
    eventSources.get(cwd)?.close();
    eventSources.delete(cwd);
  };

  const dispose = () => {
    disposed = true;
    for (const timer of retryTimers.values()) window.clearTimeout(timer);
    retryTimers.clear();
    for (const es of eventSources.values()) es.close();
    eventSources.clear();
  };

  return { subscribe, unsubscribe, dispose };
}

async function serverListSkills(cwds?: string[]): Promise<Skill[]> {
  const qs = new URLSearchParams();
  for (const cwd of cwds ?? []) {
    if (cwd) qs.append('cwd', cwd);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetch(`./api/skills${suffix}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { skills?: Skill[] };
  return Array.isArray(data.skills) ? data.skills : [];
}

function createTimeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

const serverHostSettings: NonNullable<Platform['hostSettings']> = {
  async loadSettings() {
    const res = await fetch('./api/agy/settings', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async saveSettings(settings: Record<string, unknown>, expectedRevision?: string) {
    const res = await fetch('./api/agy/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }),
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        revision?: string;
      };
      const err = new Error(body?.error ?? `HTTP ${res.status}`) as Error & {
        status?: number;
        code?: string;
        revision?: string;
      };
      err.status = res.status;
      if (res.status === 409) {
        err.code = 'CONFLICT';
        if (typeof body?.revision === 'string') err.revision = body.revision;
      } else if (typeof body?.code === 'string') {
        err.code = body.code;
      }
      throw err;
    }
    return res.json();
  },
  async loadStatus() {
    const res = await fetch('./api/agy/status', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async loadQuota(options?: { force?: boolean }) {
    const qs = options?.force ? '?refresh=1' : '';
    const res = await fetch(`./api/agy/quota${qs}`, {
      cache: 'no-store',
      signal: createTimeoutSignal(12_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async loadAgyWebConfig() {
    const res = await fetch('./api/agy-web/config', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async saveAgyWebConfig(patch: {
    proxy?: string;
    noProxy?: string;
    agyBin?: string;
    reloadDaemon?: boolean;
  }) {
    const res = await fetch('./api/agy-web/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: createTimeoutSignal(15_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async loadBootstrapStatus() {
    const res = await fetch('./api/agy/bootstrap/status', {
      cache: 'no-store',
      signal: createTimeoutSignal(15_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async installAgy(options?: { force?: boolean; wait?: boolean }) {
    const res = await fetch('./api/agy/bootstrap/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        force: options?.force === true,
        wait: options?.wait === true,
      }),
      signal: createTimeoutSignal(options?.wait ? 180_000 : 15_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      started?: boolean;
      progress?: unknown;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return body as never;
  },
  subscribeInstallProgress(onProgress) {
    const es = new EventSource('./api/agy/bootstrap/install/events');
    es.onmessage = (event) => {
      try {
        onProgress(JSON.parse(event.data));
      } catch {
        // Ignore malformed SSE event
      }
    };
    return () => {
      es.close();
    };
  },
  async startAgyLogin() {
    const res = await fetch('./api/agy/auth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      loginId?: string;
      authUrl?: string;
      error?: string;
    };
    if (!res.ok || !body.loginId || !body.authUrl) {
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return { loginId: body.loginId, authUrl: body.authUrl };
  },
  async submitAgyLoginCode(loginId: string, code: string) {
    const res = await fetch('./api/agy/auth/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId, code }),
      signal: createTimeoutSignal(50_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    return {
      ok: Boolean(res.ok && body.ok),
      ...(body.error ? { error: body.error } : !res.ok ? { error: `HTTP ${res.status}` } : {}),
    };
  },
  async cancelAgyLogin() {
    await fetch('./api/agy/auth/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(5_000),
    }).catch(() => {});
  },
  async logoutAgy() {
    const res = await fetch('./api/agy/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      message?: string;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return { ok: Boolean(body.ok), message: body.message };
  },
};

const serverSessionInspector: NonNullable<Platform['sessionInspector']> = {
  async getRuntime(sessionId: string) {
    const res = await fetch(`./api/sessions/${encodeURIComponent(sessionId)}/runtime`, {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  async getSessionsActivity(sessionIds: string[]) {
    if (sessionIds.length === 0) return {};
    const res = await fetch('./api/sessions/activity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: sessionIds }),
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      active?: Record<
        string,
        { runningTasks: number; runningSubagents: number; activePrompt: boolean; pendingPermission?: boolean }
      >;
    };
    return data.active ?? {};
  },
  subscribeTaskTails(
    sessionId: string,
    taskIds: string[],
    onTails: (tails: Record<string, string>) => void,
  ) {
    const cleanIds = taskIds.map((s) => s.trim()).filter(Boolean);
    if (cleanIds.length === 0) return () => {};
    const url = `./api/sessions/${encodeURIComponent(sessionId)}/tasks/tail?ids=${encodeURIComponent(cleanIds.join(','))}`;
    const es = new EventSource(url);
    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { tails?: Record<string, string> };
        if (data?.tails && typeof data.tails === 'object') {
          onTails(data.tails);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };
    return () => {
      es.close();
    };
  },
  async killTask(sessionId: string, taskId: string, commandLine?: string) {
    const res = await fetch(`./api/sessions/${encodeURIComponent(sessionId)}/tasks/kill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId, ...(commandLine ? { commandLine } : {}) }),
      signal: createTimeoutSignal(12_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      killedPids?: number[];
      status?: 'completed' | 'cancelled';
      alreadyExited?: boolean;
      message?: string;
      error?: string;
    };
    return {
      ok: Boolean(res.ok && data.ok),
      killedPids: data.killedPids,
      status: data.status,
      alreadyExited: data.alreadyExited,
      message: data.message ?? data.error,
    };
  },
  async dismissSubagent(sessionId: string, subagentId: string) {
    const res = await fetch(`./api/sessions/${encodeURIComponent(sessionId)}/subagents/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subagentId }),
      signal: createTimeoutSignal(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      message?: string;
      error?: string;
    };
    return {
      ok: Boolean(res.ok && data.ok !== false),
      message: data.message ?? data.error ?? (res.ok ? undefined : `HTTP ${res.status}`),
    };
  },
  async getArtifacts(sessionId: string) {
    const res = await fetch(`./api/sessions/${encodeURIComponent(sessionId)}/artifacts`, {
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { artifacts?: unknown[] };
    return Array.isArray(data.artifacts) ? (data.artifacts as never[]) : [];
  },
  async searchTranscripts(query: string, sessionIds: string[], limit = 20) {
    if (!query.trim() || sessionIds.length === 0) return [];
    const res = await fetch('./api/sessions/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, sessionIds, limit }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { hits?: unknown[] };
    return Array.isArray(data.hits) ? (data.hits as never[]) : [];
  },
  async getInternalEvents(sessionId: string, cwd?: string | null) {
    const params = new URLSearchParams();
    if (cwd) params.set('cwd', cwd);
    const qs = params.toString();
    const res = await fetch(
      `./api/sessions/${encodeURIComponent(sessionId)}/events${qs ? `?${qs}` : ''}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return { events: [], rules: [] };
    return res.json();
  },
  async getInternalEventFullContent(sessionId: string, stepIndex: number) {
    const res = await fetch(
      `./api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(String(stepIndex))}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { content?: string | null };
    return typeof data.content === 'string' ? data.content : null;
  },
};

const serverGit: NonNullable<Platform['git']> = {
  async getStatus(cwd: string) {
    const res = await fetch(`./api/git/status?cwd=${encodeURIComponent(cwd)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return { isGitRepo: false, root: null, branch: null, files: [] };
    return res.json();
  },
  async getDiff(cwd: string, relPath: string, scope: HostGitDiffScope = 'all') {
    const qs = new URLSearchParams({ cwd, path: relPath, scope });
    const res = await fetch(`./api/git/diff?${qs.toString()}`, { cache: 'no-store' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async revertFile(cwd: string, relPath: string) {
    const res = await fetch('./api/git/revert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, path: relPath }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
  },
  async stageFile(cwd: string, relPath: string) {
    const res = await fetch('./api/git/stage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, path: relPath }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
  },
  async unstageFile(cwd: string, relPath: string) {
    const res = await fetch('./api/git/unstage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, path: relPath }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
  },
  async stageAll(cwd: string) {
    const res = await fetch('./api/git/stage-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
  },
  async unstageAll(cwd: string) {
    const res = await fetch('./api/git/unstage-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
  },
  async commit(cwd: string, message: string) {
    const res = await fetch('./api/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, message }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async getLog(cwd: string, limit = 20) {
    const res = await fetch(
      `./api/git/log?cwd=${encodeURIComponent(cwd)}&limit=${limit}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { commits?: unknown[] };
    return Array.isArray(data.commits) ? (data.commits as never[]) : [];
  },
  async getCommitFiles(cwd: string, hash: string) {
    const res = await fetch(
      `./api/git/commit-files?cwd=${encodeURIComponent(cwd)}&hash=${encodeURIComponent(hash)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { files?: unknown[] };
    return Array.isArray(data.files) ? (data.files as never[]) : [];
  },
  async getCommitDiff(cwd: string, hash: string, relPath: string) {
    const qs = new URLSearchParams({ cwd, hash, path: relPath });
    const res = await fetch(`./api/git/commit-diff?${qs.toString()}`, { cache: 'no-store' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
};

const serverSessionPrefs: NonNullable<Platform['sessionPrefs']> = {
  async load() {
    const res = await fetch('./api/session-prefs', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async save(prefs) {
    const res = await fetch('./api/session-prefs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
  async patch(patch: unknown) {
    const res = await fetch('./api/session-prefs', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: createTimeoutSignal(10_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  },
};

const serverQuickChat: NonNullable<Platform['quickChat']> = {
  async load() {
    const res = await fetch('./api/quick-chat', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async appendSegment(sessionId: string) {
    const res = await fetch('./api/quick-chat/segments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async clear() {
    const res = await fetch('./api/quick-chat/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
};

const serverDispatcher: NonNullable<Platform['dispatcher']> = {
  async load() {
    const res = await fetch('./api/dispatcher/state', {
      cache: 'no-store',
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async appendSegment(sessionId: string) {
    const res = await fetch('./api/dispatcher/segments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async clear() {
    const res = await fetch('./api/dispatcher/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async updateTask(taskId, patch) {
    const res = await fetch(`./api/dispatcher/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: createTimeoutSignal(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  async deleteTask(taskId, options) {
    const qs = new URLSearchParams();
    if (options?.removeWorktree) qs.set('removeWorktree', '1');
    if (options?.force) qs.set('force', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await fetch(`./api/dispatcher/tasks/${encodeURIComponent(taskId)}${suffix}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: createTimeoutSignal(15_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body;
  },
  subscribeEvents(onEvent) {
    if (typeof EventSource === 'undefined') return () => {};
    let closed = false;
    let hadDisconnect = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      es = new EventSource('./api/dispatcher/events');
      es.onopen = () => {
        if (closed) return;
        if (hadDisconnect) {
          hadDisconnect = false;
          // Force full re-sync after any disconnect window so staged tasks are never missed.
          onEvent({ type: 'state_changed', revision: 0 });
        }
      };
      es.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed && typeof parsed.type === 'string') {
            onEvent(parsed);
          }
        } catch {
          // Ignore keepalive or malformed frame
        }
      };
      es.onerror = () => {
        if (closed) return;
        hadDisconnect = true;
        es?.close();
        es = null;
        if (retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            connect();
          }, 3000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      es?.close();
      es = null;
    };
  },
};

const serverShares: NonNullable<Platform['shares']> = {
  async create(input) {
    const res = await fetch('./api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body.share;
  },
  async get(shareId: string) {
    const res = await fetch(`./api/shares/${encodeURIComponent(shareId)}`, { cache: 'no-store' });
    if (res.status === 404) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body.share ?? null;
  },
  async update(shareId: string, input) {
    const res = await fetch(`./api/shares/${encodeURIComponent(shareId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return body.share;
  },
  async list(sessionId?: string) {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const res = await fetch(`./api/shares${qs}`, { cache: 'no-store' });
    if (!res.ok) return [];
    const body = (await res.json().catch(() => ({}))) as { shares?: unknown[] };
    return Array.isArray(body.shares) ? (body.shares as never[]) : [];
  },
  async remove(shareId: string) {
    const res = await fetch(`./api/shares/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    const body = (await res.json().catch(() => ({}))) as { deleted?: boolean };
    return Boolean(body.deleted);
  },
};

const serverWebTerminal: NonNullable<Platform['webTerminal']> = {
  getWsUrl(cwd: string, options?: { termId?: string; reset?: boolean; shell?: string }) {
    const target = new URL('./ws/terminal', window.location.href);
    target.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    target.searchParams.set('cwd', cwd);
    if (options?.termId) target.searchParams.set('id', options.termId);
    if (options?.reset) target.searchParams.set('reset', '1');
    if (options?.shell) target.searchParams.set('shell', options.shell);
    return target.toString();
  },
  async killSession(termId: string) {
    await fetch('./api/terminal/kill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: termId }),
    }).catch(() => {});
  },
  async listShells() {
    const res = await fetch('./api/terminal/shells', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  },
};

function detectBrowserLocale(): string | undefined {
  try {
    return typeof navigator !== 'undefined' && navigator.language
      ? navigator.language
      : undefined;
  } catch {
    return undefined;
  }
}

function createLocalStorageStorage(name: string): PlatformStorage {
  const prefix = name ? `acp:${name}:` : 'acp:';
  return {
    getItem: async (key) => {
      try {
        return localStorage.getItem(prefix + key);
      } catch {
        return null;
      }
    },
    setItem: async (key, value) => {
      try {
        localStorage.setItem(prefix + key, value);
      } catch {
        /* storage unavailable / full */
      }
    },
    removeItem: async (key) => {
      try {
        localStorage.removeItem(prefix + key);
      } catch {
        /* noop */
      }
    },
    getItemSync: (key) => {
      try {
        return localStorage.getItem(prefix + key);
      } catch {
        return null;
      }
    },
  };
}

export function normalizeWorkspacePath(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  if (/^[A-Za-z]:[/\\]*$/.test(trimmed)) {
    return `${trimmed.slice(0, 2).toUpperCase()}/`;
  }
  const withoutTrailing = trimmed.replace(/[/\\]+$/, '');
  if (!withoutTrailing) return '/';
  return /^[a-z]:/.test(withoutTrailing)
    ? `${withoutTrailing[0].toUpperCase()}${withoutTrailing.slice(1)}`
    : withoutTrailing;
}

function normalizeWorkspacePathList(paths: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeWorkspacePath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function parseStringArray(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

function createServerWorkspacesStorage(): PlatformStorage {
  const local = createLocalStorageStorage('workspaces');
  let serverHydrated = false;
  // Track ONLY this tab's own normalized workspace order & set from the last
  // getItem / setItem — never overwrite them with global server responses from
  // other tabs or discovered workspaces, so Tab 1's mutations never DELETE Tab 2's paths.
  let prevLocalOrder: string[] = normalizeWorkspacePathList(
    parseStringArray(local.getItemSync?.('workspaces') ?? null) ?? [],
  );
  let prevLocalSet = new Set<string>(prevLocalOrder);
  let syncQueue: Promise<void> = Promise.resolve();

  const enqueueSync = (task: () => Promise<void>): Promise<void> => {
    syncQueue = syncQueue.then(task).catch(() => {
      // Best-effort sync — keep queue healthy for subsequent mutations
    });
    return syncQueue;
  };

  return {
    getItem: async (key) => {
      if (key !== 'workspaces') return local.getItem(key);
      try {
        const res = await fetch('./api/workspaces', {
          cache: 'no-store',
          signal: createTimeoutSignal(10_000),
        });
        if (res.ok) {
          const data = (await res.json()) as { workspaces?: unknown };
          if (Array.isArray(data.workspaces)) {
            const paths = normalizeWorkspacePathList(data.workspaces.map(String));
            serverHydrated = true;
            prevLocalOrder = paths;
            prevLocalSet = new Set(paths);
            const raw = JSON.stringify(paths);
            await local.setItem(key, raw);
            return raw;
          }
        }
      } catch {
        // Fall back to local cache when API is unreachable
      }
      serverHydrated = false;
      const cached = await local.getItem(key);
      const cachedPaths = parseStringArray(cached);
      if (cachedPaths) {
        prevLocalOrder = normalizeWorkspacePathList(cachedPaths);
        prevLocalSet = new Set(prevLocalOrder);
      }
      return cached;
    },
    setItem: async (key, value) => {
      if (key !== 'workspaces') {
        await local.setItem(key, value);
        return;
      }
      const rawPaths = parseStringArray(value);
      const nextPaths = rawPaths ? normalizeWorkspacePathList(rawPaths) : null;
      let added: string[] = [];
      let removed: string[] = [];
      let reordered = false;
      if (nextPaths) {
        const nextSet = new Set(nextPaths);
        added = nextPaths.filter((p) => !prevLocalSet.has(p));
        removed = Array.from(prevLocalSet).filter((p) => !nextSet.has(p));
        // Detect relative order change among retained workspaces (e.g. drag-and-drop reorder).
        const prevRetained = prevLocalOrder.filter((p) => nextSet.has(p));
        const nextRetained = nextPaths.filter((p) => prevLocalSet.has(p));
        reordered =
          nextPaths.length > 1 &&
          (prevRetained.length !== nextRetained.length ||
            prevRetained.some((p, i) => p !== nextRetained[i]));
        prevLocalOrder = nextPaths;
        prevLocalSet = nextSet;
      }

      await local.setItem(key, value);
      if (!nextPaths) return;

      await enqueueSync(async () => {
        for (const path of added) {
          try {
            await fetch('./api/workspaces', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path }),
              signal: createTimeoutSignal(10_000),
            });
          } catch {
            // Best-effort sync
          }
        }

        // Only send DELETE for explicit local removals once hydrated from server
        // (never delete server workspaces while unhydrated after a transient 502).
        if (serverHydrated) {
          for (const path of removed) {
            try {
              await fetch('./api/workspaces', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path }),
                signal: createTimeoutSignal(10_000),
              });
            } catch {
              // Best-effort sync
            }
          }
        }

        if (reordered) {
          try {
            await fetch('./api/workspaces', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ order: nextPaths }),
              signal: createTimeoutSignal(10_000),
            });
          } catch {
            // Best-effort sync
          }
        }
      });
    },
    removeItem: async (key) => {
      if (key === 'workspaces') {
        prevLocalOrder = [];
        prevLocalSet = new Set();
      }
      await local.removeItem(key);
    },
    getItemSync: (key) => local.getItemSync?.(key) ?? null,
  };
}

function legacyCopyFallback(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

export interface WebPlatformOptions {
  enableFs?: boolean;
}

function detectBrowserOs(): Platform['os'] {
  if (typeof navigator === 'undefined') return undefined;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = (
    nav.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    ''
  ).toLowerCase();
  if (raw.includes('mac') || raw.includes('iphone') || raw.includes('ipad')) return 'macos';
  if (raw.includes('win')) return 'windows';
  if (raw.includes('linux')) return 'linux';
  return undefined;
}

export function createWebPlatform({ enableFs = false }: WebPlatformOptions = {}): Platform {
  const workspacesStorage = enableFs ? createServerWorkspacesStorage() : null;

  return {
    platform: 'web',
    os: detectBrowserOs(),

    ...(enableFs
      ? {
          fs: {
            readDirectory: serverReadDirectory,
            createDirectory: serverCreateDirectory,
            readFileContent: serverReadFileContent,
            writeFileContent: serverWriteFileContent,
            watchFileTree: (callbacks: FileTreeWatchCallbacks) => createServerFileWatcher(callbacks),
            searchFiles: serverSearchFiles,
            searchContent: serverSearchContent,
            getFileRawUrl: serverGetFileRawUrl,
            uploadFile: serverUploadFile,
          },
        }
      : {}),

    dialogs: {
      openLink: (url: string) => {
        window.open(url, '_blank', 'noopener,noreferrer');
      },
      openFilePicker: async (opts?: { directory?: boolean; title?: string }) => {
        void opts;
        const path = window.prompt('Enter project directory path:', '');
        return path?.trim() || null;
      },
      notify: async (title: string, description?: string) => {
        try {
          if (typeof Notification === 'undefined') return;
          if (Notification.permission === 'granted') {
            new Notification(title, { body: description });
          } else if (Notification.permission === 'default') {
            const perm = await Notification.requestPermission();
            if (perm === 'granted') new Notification(title, { body: description });
          }
        } catch {
          /* noop */
        }
      },
      elicitForm: enqueueElicitationForm,
      elicitUrl: enqueueElicitationUrl,
      completeElicitation: async (elicitationId: string) => {
        completeElicitationById(elicitationId);
      },
    },

    storage: (name?: string) =>
      name === 'workspaces' && workspacesStorage
        ? workspacesStorage
        : createLocalStorageStorage(name ?? ''),
    listSkills: serverListSkills,
    ...(enableFs
      ? {
          hostSettings: serverHostSettings,
          sessionInspector: serverSessionInspector,
          git: serverGit,
          sessionPrefs: serverSessionPrefs,
          webTerminal: serverWebTerminal,
          shares: serverShares,
          quickChat: serverQuickChat,
          dispatcher: serverDispatcher,
        }
      : {}),

    clipboard: {
      writeText: async (text: string) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            return;
          } catch {
            // Fall through to execCommand fallback (e.g. non-HTTPS LAN origins)
          }
        }
        if (!legacyCopyFallback(text)) {
          throw new Error('Clipboard write unavailable');
        }
      },
      readText: async () => {
        try {
          return await navigator.clipboard.readText();
        } catch {
          return '';
        }
      },
    },

    system: {
      getLocale: detectBrowserLocale,
      onLocaleChanged: (handler: (locale: string | undefined) => void) => {
        const onChange = () => handler(detectBrowserLocale());
        window.addEventListener('languagechange', onChange);
        return () => window.removeEventListener('languagechange', onChange);
      },
    },
  };
}
