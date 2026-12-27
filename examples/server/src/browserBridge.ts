import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface BrowserBridgeAuditEntry {
  ts: string;
  action: 'read-page' | 'fetch' | 'page-actions';
  method: string;
  url: string;
  status: string;
  durationMs: number;
}

export interface BrowserBridgeClientState {
  clientId: string;
  version: string;
  userAgent: string;
  enabled: boolean;
  allowedHosts: string[];
  allowWrite: boolean;
  recentAudit: BrowserBridgeAuditEntry[];
}

export interface BrowserBridgePollBody {
  clientId?: unknown;
  version?: unknown;
  userAgent?: unknown;
  enabled?: unknown;
  allowedHosts?: unknown;
  allowWrite?: unknown;
  recentAudit?: unknown;
  immediate?: unknown;
}

export interface BrowserBridgeReplyBody {
  clientId?: unknown;
  id?: unknown;
  ok?: unknown;
  result?: unknown;
  error?: unknown;
  code?: unknown;
  recentAudit?: unknown;
}

export interface BrowserBridgeRequestEnvelope {
  id: string;
  action: 'read-page' | 'fetch' | 'page-actions';
  params: Record<string, unknown>;
}

export interface BrowserBridgeStatus {
  connected: boolean;
  connectedAt: string | null;
  lastSeenAt: string | null;
  clientId: string | null;
  version: string | null;
  userAgent: string | null;
  enabled: boolean;
  allowedHosts: string[];
  allowWrite: boolean;
  pendingCount: number;
  recentAudit: BrowserBridgeAuditEntry[];
}

export class BrowserBridgeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BrowserBridgeError';
    this.status = status;
    this.code = code;
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActivePoll {
  clientId: string;
  token: object;
  timer: ReturnType<typeof setTimeout>;
  finish: (payload: { requests: BrowserBridgeRequestEnvelope[]; replaced?: boolean; ack?: boolean }) => void;
}

const DEFAULT_POLL_HOLD_MS = 25_000;
const CONNECTED_GRACE_MS = 12_000;
const MAX_PENDING_REQUESTS = 32;
const MAX_AUDIT_ENTRIES = 30;

export function isLoopbackDirectRequest(req: IncomingMessage): boolean {
  if (
    req.headers['x-forwarded-for'] ||
    req.headers['x-real-ip'] ||
    req.headers['forwarded']
  ) {
    return false;
  }
  const remote = req.socket?.remoteAddress ?? '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

export function isBrowserExtensionOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  return (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://') ||
    origin.startsWith('extension://')
  );
}

function sanitizeAuditEntries(raw: unknown): BrowserBridgeAuditEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BrowserBridgeAuditEntry[] = [];
  for (const item of raw.slice(0, MAX_AUDIT_ENTRIES)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const action =
      obj.action === 'fetch'
        ? 'fetch'
        : obj.action === 'page-actions'
          ? 'page-actions'
          : 'read-page';
    out.push({
      ts: typeof obj.ts === 'string' ? obj.ts : '',
      action,
      method: typeof obj.method === 'string' ? obj.method : 'GET',
      url: typeof obj.url === 'string' ? obj.url.slice(0, 500) : '',
      status: typeof obj.status === 'string' ? obj.status.slice(0, 120) : '',
      durationMs: typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? obj.durationMs : 0,
    });
  }
  return out;
}

export class BrowserBridge {
  private readonly pollHoldMs: number;
  private readonly graceMs: number;
  private activePoll: ActivePoll | null = null;
  private client: BrowserBridgeClientState | null = null;
  private connectedAt: number | null = null;
  private lastSeenAt: number | null = null;
  private readonly queue: BrowserBridgeRequestEnvelope[] = [];
  private readonly pending = new Map<string, PendingRpc>();

  constructor(opts?: { pollHoldMs?: number; graceMs?: number }) {
    this.pollHoldMs = opts?.pollHoldMs ?? DEFAULT_POLL_HOLD_MS;
    this.graceMs = opts?.graceMs ?? CONNECTED_GRACE_MS;
  }

  private isConnectedNow(): boolean {
    if (this.activePoll) return true;
    if (this.lastSeenAt === null) return false;
    return Date.now() - this.lastSeenAt <= this.graceMs;
  }

  private updateClientFromPoll(body: BrowserBridgePollBody): {
    clientId: string;
    shouldAckImmediately: boolean;
  } {
    const now = Date.now();
    const clientId =
      typeof body.clientId === 'string' && body.clientId.trim()
        ? body.clientId.trim().slice(0, 80)
        : 'default';

    const prevClient = this.client;
    const wasConnected = this.isConnectedNow();
    if (!wasConnected || !prevClient || prevClient.clientId !== clientId) {
      this.connectedAt = now;
    }
    this.lastSeenAt = now;

    const allowedHosts = Array.isArray(body.allowedHosts)
      ? body.allowedHosts
          .filter((h): h is string => typeof h === 'string')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 100)
      : (prevClient?.allowedHosts ?? []);

    const enabled = typeof body.enabled === 'boolean' ? body.enabled : (prevClient?.enabled ?? true);
    const allowWrite =
      typeof body.allowWrite === 'boolean' ? body.allowWrite : (prevClient?.allowWrite ?? false);

    const settingsChanged =
      !prevClient ||
      prevClient.clientId !== clientId ||
      prevClient.enabled !== enabled ||
      prevClient.allowWrite !== allowWrite ||
      prevClient.allowedHosts.length !== allowedHosts.length ||
      prevClient.allowedHosts.some((h, i) => h !== allowedHosts[i]);

    const audit = sanitizeAuditEntries(body.recentAudit);

    this.client = {
      clientId,
      version: typeof body.version === 'string' ? body.version.slice(0, 40) : (prevClient?.version ?? 'unknown'),
      userAgent: typeof body.userAgent === 'string' ? body.userAgent.slice(0, 200) : (prevClient?.userAgent ?? ''),
      enabled,
      allowedHosts,
      allowWrite,
      recentAudit: audit ?? prevClient?.recentAudit ?? [],
    };

    return {
      clientId,
      shouldAckImmediately: body.immediate === true || !wasConnected || settingsChanged,
    };
  }

  /**
   * Runtime-agnostic async long-poll (used by Bun.serve and HTTP adapters).
   */
  pollAsync(
    body: BrowserBridgePollBody,
    signal?: AbortSignal,
  ): Promise<{ requests: BrowserBridgeRequestEnvelope[]; replaced?: boolean; ack?: boolean }> {
    const { clientId, shouldAckImmediately } = this.updateClientFromPoll(body);

    // Replace any superseded long-poll immediately so only one poll waits at a time.
    if (this.activePoll) {
      this.activePoll.finish({ requests: [], replaced: true });
    }

    if (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.queue.length);
      return Promise.resolve({ requests: batch });
    }

    // Acknowledge initial connect or settings updates immediately so the extension
    // popup flips from "Connecting" to "Connected" right away instead of waiting
    // for the 25s long-poll timeout.
    if (shouldAckImmediately) {
      return Promise.resolve({ requests: [], ack: true });
    }

    return new Promise((resolve) => {
      const token = {};
      let done = false;
      const finish = (payload: {
        requests: BrowserBridgeRequestEnvelope[];
        replaced?: boolean;
        ack?: boolean;
      }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.activePoll?.token === token) {
          this.activePoll = null;
        }
        this.lastSeenAt = Date.now();
        resolve(payload);
      };

      const timer = setTimeout(() => {
        finish({ requests: [] });
      }, this.pollHoldMs);
      timer.unref?.();

      this.activePoll = { clientId, token, timer, finish };

      if (signal) {
        const onAbort = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this.activePoll?.token === token) {
            this.activePoll = null;
          }
          resolve({ requests: [] });
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
  }

  handlePoll(req: IncomingMessage, res: ServerResponse, body: BrowserBridgePollBody): void {
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    void this.pollAsync(body, ac.signal).then((payload) => {
      if (!ac.signal.aborted && !res.destroyed && !res.writableEnded) {
        this.sendJson(res, 200, payload);
      }
    });
  }

  handleReply(body: BrowserBridgeReplyBody): { matched: boolean } {
    this.lastSeenAt = Date.now();
    const audit = sanitizeAuditEntries(body.recentAudit);
    if (audit && this.client) {
      this.client.recentAudit = audit;
    }

    const id = typeof body.id === 'string' ? body.id : '';
    if (!id) return { matched: false };

    const entry = this.pending.get(id);
    if (!entry) return { matched: false };

    this.pending.delete(id);
    clearTimeout(entry.timer);

    if (body.ok === true) {
      entry.resolve(body.result ?? {});
    } else {
      const code = typeof body.code === 'string' && body.code ? body.code : 'BRIDGE_ERROR';
      const message =
        typeof body.error === 'string' && body.error
          ? body.error
          : 'Browser extension rejected request';
      const status =
        code === 'HOST_NOT_ALLOWED' || code === 'WRITE_DISABLED' || code === 'BRIDGE_PAUSED'
          ? 403
          : code === 'AUTH_REQUIRED'
            ? 401
            : 502;
      entry.reject(new BrowserBridgeError(status, code, message));
    }

    return { matched: true };
  }

  async request(
    action: 'read-page' | 'fetch' | 'page-actions',
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!this.isConnectedNow() || !this.client) {
      throw new BrowserBridgeError(
        503,
        'BRIDGE_OFFLINE',
        'Local browser bridge extension is not connected. Open Chrome/Edge with the ACP Browser Bridge extension enabled.',
      );
    }
    if (!this.client.enabled) {
      throw new BrowserBridgeError(
        403,
        'BRIDGE_PAUSED',
        'Local browser bridge is paused in the browser extension popup.',
      );
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new BrowserBridgeError(
        429,
        'BRIDGE_BUSY',
        'Too many concurrent browser bridge requests in flight.',
      );
    }

    const id = randomUUID();
    const envelope: BrowserBridgeRequestEnvelope = { id, action, params };
    const effectiveTimeout = Math.max(2_000, Math.min(timeoutMs, 120_000));

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const idx = this.queue.findIndex((item) => item.id === id);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(
          new BrowserBridgeError(
            504,
            'BRIDGE_TIMEOUT',
            `Browser bridge request timed out after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });

      if (this.activePoll) {
        this.activePoll.finish({ requests: [envelope] });
      } else {
        this.queue.push(envelope);
      }
    });
  }

  getStatus(): BrowserBridgeStatus {
    const connected = this.isConnectedNow();
    return {
      connected,
      connectedAt: connected && this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      lastSeenAt: this.lastSeenAt ? new Date(this.lastSeenAt).toISOString() : null,
      clientId: this.client?.clientId ?? null,
      version: this.client?.version ?? null,
      userAgent: this.client?.userAgent ?? null,
      enabled: this.client?.enabled ?? false,
      allowedHosts: this.client?.allowedHosts ?? [],
      allowWrite: this.client?.allowWrite ?? false,
      pendingCount: this.pending.size,
      recentAudit: this.client?.recentAudit ?? [],
    };
  }

  shutdown(): void {
    if (this.activePoll) {
      this.activePoll.finish({ requests: [] });
    }
    this.queue.length = 0;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new BrowserBridgeError(503, 'BRIDGE_SHUTDOWN', 'ACP server shutting down'));
      this.pending.delete(id);
    }
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  }
}
