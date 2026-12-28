import type {
  AgentCapabilities,
  AcpHost,
  Implementation,
  InitializeResult,
  ContentBlock,
  SessionCreated,
  SessionPage,
  SessionSetup,
  WithMetadata,
  PermissionResponse,
  McpServer,
} from '../types';
import { WebSocketTransport } from '../transport';
import type { AcpTransport } from '../transport';
import type { ConnectionStatus, TransportConfig, PromptResult } from '../types';
import type { Skill } from '../store/skillStore';
import { ProtocolConnection } from '../protocol';
import type { AcpProtocolPreference, AcpProtocolVersion, NormalizedPermissionRequest } from '../protocol';
import type { SessionEventHandler } from '../protocol/types';

export type { McpServer } from '../types';

export type PermissionHandler = (request: NormalizedPermissionRequest, signal?: AbortSignal) => Promise<PermissionResponse>;

/**
 * A skill entry already normalized to the core `Skill` shape, paired with the
 * source workspace root it was reported for (when the agent returns a
 * per-cwd grouped response).
 */
interface NormalizedSkillEntry {
  cwd?: string;
  skill: Skill;
}

/**
 * Pull skills out of an arbitrary `_acp/skills/list` response, preserving the
 * source `cwd` when the agent returns a per-workspace grouped result.
 *
 * Supported response shapes (most-specific first):
 *  1. Per-cwd grouped array: `[{ cwd: "/a", skills: [...] }, ...]` — emitted
 *     when `listSkills(cwds)` is called with one or more workspaces. Each
 *     skill is tagged with its entry's `cwd`.
 *  2. Bare flat array: `[skill, skill, ...]` (no `cwd` context).
 *  3. Enveloped: `{ skills: [...] }` or `{ data: [...] }`.
 *
 * Elements that are not skill records are dropped. Unknown fields are
 * tolerated by `normalizeSkill`.
 */
function extractSkillEntries(res: unknown): NormalizedSkillEntry[] {
  const arr = Array.isArray(res)
    ? res
    : Array.isArray((res as Record<string, unknown> | null | undefined)?.skills)
      ? (res as Record<string, unknown>).skills as unknown[]
      : Array.isArray((res as Record<string, unknown> | null | undefined)?.data)
        ? (res as Record<string, unknown>).data as unknown[]
        : [];

  const entries: NormalizedSkillEntry[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    // Per-cwd grouped entry: `{ cwd, skills: [...] }`. Detect by a `skills`
    // array (and a stringish `cwd`); the inner array is the real skill list.
    const inner = Array.isArray(rec.skills) ? rec.skills as unknown[] : null;
    if (inner) {
      const cwd = typeof rec.cwd === 'string' ? rec.cwd : undefined;
      for (const s of inner) {
        if (!s || typeof s !== 'object') continue;
        entries.push({ cwd, skill: normalizeSkill(s as Record<string, unknown>) });
      }
    } else {
      entries.push({ cwd: undefined, skill: normalizeSkill(rec) });
    }
  }
  return entries;
}

/**
 * Map an agent-provided skill record onto the core `Skill` shape. Accepts a few
 * common field aliases (`name`/`title`, `description`/`desc`) and tolerates
 * missing fields — only `id`/`name` are required on the output.
 */
function normalizeSkill(raw: Record<string, unknown>): Skill {
  const id = String(raw.id ?? raw.skillId ?? raw.name ?? '');
  const name = String(raw.name ?? raw.title ?? id);
  const description =
    raw.description != null ? String(raw.description)
      : raw.desc != null ? String(raw.desc)
        : undefined;
  const group = raw.group != null ? String(raw.group) : raw.source != null ? String(raw.source) : undefined;
  const iconName = raw.iconName != null ? String(raw.iconName) : raw.icon != null ? String(raw.icon) : undefined;
  const disabled = typeof raw.disabled === 'boolean' ? raw.disabled : undefined;
  const skill: Skill = { id, name };
  if (description !== undefined) skill.description = description;
  if (group !== undefined) skill.group = group;
  if (iconName !== undefined) skill.iconName = iconName;
  if (disabled !== undefined) skill.disabled = disabled;
  return skill;
}

function createTransport(config: TransportConfig): AcpTransport {
  switch (config.type) {
    case 'websocket':
      return new WebSocketTransport({ url: config.url });
    case 'custom':
      return config.transport;
    default:
      throw new Error(`Unsupported transport type: ${(config as TransportConfig).type}`);
  }
}

export class AcpClient {
  private connection: ProtocolConnection | null = null;
  private transport: AcpTransport | null = null;
  private _status: ConnectionStatus = 'disconnected';
  private _agentInfo: Implementation | null = null;
  private _capabilities: AgentCapabilities | null = null;
  private _initialization: InitializeResult | null = null;
  private _hasSession = false;

  private sessionEventHandlers = new Set<SessionEventHandler>();
  private permissionHandler: PermissionHandler | null = null;
  private statusHandlers = new Set<(status: ConnectionStatus) => void>();
  private closeHandlers = new Set<() => void>();
  private closeNotified = false;
  private connectEpoch = 0;
  private inFlightConnect: Promise<void> | null = null;
  /**
   * Retained aborted controller once `disconnect()` (or close) has run so
   * `client.signal` returns an already-aborted `AbortSignal` instead of
   * `undefined` after `this.connection` is cleared.
   */
  private disconnectController: AbortController | null = null;

  constructor(private readonly host: AcpHost = {}, private readonly agentId = '') {}

  get status(): ConnectionStatus {
    return this._status;
  }

  get agentInfo(): Implementation | null {
    return this._agentInfo;
  }

  get capabilities(): AgentCapabilities | null {
    return this._capabilities;
  }

  /** Normalized initialization plus its unmodified, version-tagged source. */
  get initialization(): InitializeResult | null {
    return this._initialization;
  }

  get hasSession(): boolean {
    return this._hasSession;
  }

  get protocolVersion(): AcpProtocolVersion | null {
    return this.connection?.version ?? null;
  }

  get signal(): AbortSignal | undefined {
    return this.connection?.signal ?? this.disconnectController?.signal;
  }

  private setStatus(status: ConnectionStatus): void {
    this._status = status;
    for (const h of this.statusHandlers) h(status);
  }

  private notifyClosed(): void {
    if (!this.disconnectController) {
      this.disconnectController = new AbortController();
    }
    if (!this.disconnectController.signal.aborted) {
      this.disconnectController.abort();
    }
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.setStatus('disconnected');
    for (const h of this.closeHandlers) h();
  }

  onStatusChange(handler: (status: ConnectionStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Normalized session events for stores and host UI. */
  onSessionEvent(handler: SessionEventHandler): () => void {
    this.sessionEventHandlers.add(handler);
    return () => this.sessionEventHandlers.delete(handler);
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  async connect(config: TransportConfig, protocol: AcpProtocolPreference): Promise<void> {
    if (protocol !== 'v1') throw new TypeError('Agent protocol must be explicitly set to v1');
    if (this._status === 'connecting' && this.inFlightConnect) {
      return this.inFlightConnect;
    }
    if (this.transport || this.connection) {
      this.disconnect();
    }
    const epoch = ++this.connectEpoch;
    this.closeNotified = false;
    this.disconnectController = null;
    this.setStatus('connecting');
    this._agentInfo = null;
    this._capabilities = null;
    this._initialization = null;
    this._hasSession = false;

    const openTransport = async (): Promise<import('../protocol').AcpWireStream> => {
      if (this.connectEpoch !== epoch) {
        throw new Error('Connection aborted');
      }
      const previous = this.transport;
      this.transport = null;
      previous?.disconnect();
      const next = createTransport(config);
      this.transport = next;
      // The protocol connection drains queued notifications before signalling
      // close. Do not let a raw transport close race that final drain.
      next.onError?.((_err) => {
        if (this.transport === next && this.connectEpoch === epoch) this.setStatus('error');
      });
      const stream = await next.connect();
      if (this.connectEpoch !== epoch) {
        next.disconnect();
        if (this.transport === next) this.transport = null;
        throw new Error('Connection aborted');
      }
      return stream;
    };

    const conn = new ProtocolConnection({
      createStream: openTransport,
      onSessionEvent: (event) => {
        if (this.connectEpoch !== epoch) return;
        for (const h of this.sessionEventHandlers) h(event);
      },
      onPermission: (request, signal) => {
        if (this.connectEpoch !== epoch) {
          return Promise.resolve({ outcome: { outcome: 'cancelled' } });
        }
        return this.handlePermission(request, signal);
      },
      onClose: () => {
        if (this.connectEpoch === epoch) this.notifyClosed();
      },
      services: { host: this.host, agentId: this.agentId },
      protocol,
    });
    this.connection = conn;

    const connectPromise: Promise<void> = (async () => {
      try {
        await conn.connect();
        if (this.connectEpoch !== epoch) {
          conn.close();
          if (this.connection === conn) this.connection = null;
          throw new Error('Connection aborted');
        }
      } catch (err) {
        if (this.connectEpoch !== epoch) {
          conn.close();
          if (this.connection === conn) this.connection = null;
          throw err;
        }
        if (!this.disconnectController) {
          this.disconnectController = new AbortController();
        }
        if (!this.disconnectController.signal.aborted) {
          this.disconnectController.abort();
        }
        conn.close();
        this.transport?.disconnect();
        this.setStatus('error');
        this.transport = null;
        if (this.connection === conn) this.connection = null;
        throw err;
      } finally {
        if (this.connectEpoch === epoch) {
          this.inFlightConnect = null;
        }
      }
    })();

    this.inFlightConnect = connectPromise;
    return connectPromise;
  }

  /**
   * Resolve a `session/request_permission` request. Delegates to the
   * permission handler if set; otherwise decline the request.
   */
  private async handlePermission(params: NormalizedPermissionRequest, signal?: AbortSignal): Promise<PermissionResponse> {
    if (this.permissionHandler) {
      return this.permissionHandler(params, signal);
    }
    return {
      outcome: { outcome: 'cancelled' },
    };
  }

  async initialize(clientInfo?: Implementation): Promise<InitializeResult> {
    const conn = this.connection;
    if (!conn) throw new Error('Not connected');
    const epoch = this.connectEpoch;

    const res = await conn.initialize(clientInfo);
    if (this.connectEpoch !== epoch || this.connection !== conn) {
      throw new Error('Connection aborted');
    }
    this._initialization = res;
    this._agentInfo = res.agentInfo ?? null;
    this._capabilities = res.capabilities ?? null;
    this._hasSession = res.hasSession ?? !!res.capabilities?.sessionCapabilities?.list;
    this.setStatus('connected');
    return res;
  }

  async newSession(cwd: string, mcpServers: McpServer[] = [], meta?: Record<string, unknown>): Promise<SessionCreated> {
    return this.requireAdapter().newSession(cwd, mcpServers, meta);
  }

  async forkSession(sessionId: string, cwd: string, mcpServers: McpServer[] = []): Promise<SessionCreated> {
    return this.requireAdapter().forkSession(sessionId, cwd, mcpServers);
  }

  async prompt(sessionId: string, prompt: ContentBlock[], meta?: Record<string, unknown>): Promise<PromptResult> {
    return this.requireAdapter().prompt(sessionId, prompt, meta);
  }

  async cancel(sessionId: string): Promise<void> {
    await this.requireAdapter().cancel(sessionId);
  }

  async listSessions(cursor?: string, cwd?: string): Promise<SessionPage> {
    return this.requireAdapter().listSessions(cursor, cwd);
  }

  async loadSession(sessionId: string, cwd: string, mcpServers: McpServer[] = []): Promise<SessionSetup> {
    return this.requireAdapter().resumeSession(sessionId, cwd, mcpServers, true);
  }

  async setSessionConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<SessionSetup> {
    return this.requireAdapter().setSessionConfigOption(sessionId, configId, value);
  }

  async closeSession(sessionId: string): Promise<WithMetadata> {
    return this.requireAdapter().closeSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<WithMetadata> {
    return this.requireAdapter().deleteSession(sessionId);
  }

  async authenticate(methodId: string): Promise<WithMetadata> {
    return this.requireAdapter().login(methodId);
  }

  async logout(): Promise<void> {
    await this.requireAdapter().logout();
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requireAdapter().extMethod(method, params);
  }

  /**
   * Fetch the agent's skill catalog via the `_acp/skills/list` extension method.
   *
   * @param cwds Optional list of every workspace path the user currently has
   *   open. Forwarded to the agent so it can scope/filter the skills it reports
   *   (e.g. only return skills that apply to the open project roots). When
   *   provided, the agent is expected to return a per-cwd grouped array —
   *   `[{ cwd: "/a", skills: [...] }, ...]` — and each returned skill is
   *   stamped with the `cwd` of the entry it came from. Omit when the caller
   *   has no workspace context; the agent then returns a flat global catalog
   *   (no `cwd` on the skills). Unknown/optional fields are stripped before
   *   sending.
   */
  async listSkills(cwds?: string[]): Promise<Skill[]> {
    if (!this.connection) throw new Error('Not connected');
    const params: Record<string, unknown> = {};
    if (cwds && cwds.length > 0) params.cwds = cwds;
    const res = await this.extMethod('_acp/skills/list', params);
    const entries = extractSkillEntries(res);
    return entries.map(({ cwd, skill }) => {
      if (cwd !== undefined) skill.cwd = cwd;
      return skill;
    });
  }

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    await this.requireAdapter().extNotification(method, params);
  }

  disconnect(): void {
    this.connectEpoch++;
    this.inFlightConnect = null;
    if (!this.disconnectController) {
      this.disconnectController = new AbortController();
    }
    if (!this.disconnectController.signal.aborted) {
      this.disconnectController.abort();
    }
    const connection = this.connection;
    const transport = this.transport;
    this.connection = null;
    this.transport = null;
    connection?.close();
    transport?.disconnect();
    this.notifyClosed();
  }

  private requireAdapter() {
    if (!this.connection) throw new Error('Not connected');
    return this.connection.current;
  }
}
