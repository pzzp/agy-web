import type { ContentBlock, Implementation, InitializeResult, McpServer, PermissionOption,
  PermissionResponse, PromptResult, SessionCreated, SessionEvent, SessionPage, SessionSetup,
  ToolCallUpdate, WithMetadata } from '../types';

export type AcpProtocolVersion = 1;
/** Explicit wire protocol selection (AGY Web targets ACP v1). */
export type AcpProtocolPreference = 'v1';

/** The JSON-RPC stream shared by all transports and protocol adapters. */
export interface AcpWireStream {
  writable: WritableStream<unknown>;
  readable: ReadableStream<unknown>;
}

export interface NormalizedInitializeResult extends InitializeResult {
  hasSession?: boolean;
}

export interface NormalizedPermissionRequest {
  sessionId: string;
  title: string;
  description?: string;
  toolCall: ToolCallUpdate;
  subject?: {
    type: string;
    command?: string;
    cwd?: string;
    toolCallId?: string | null;
    terminalId?: string | null;
  };
  options: PermissionOption[];
  _meta?: Record<string, unknown> | null;
}

export interface ProtocolAdapter {
  readonly version: AcpProtocolVersion;
  readonly signal: AbortSignal;

  initialize(
    clientInfo?: Implementation,
  ): Promise<NormalizedInitializeResult>;

  newSession(cwd: string, mcpServers?: McpServer[], meta?: Record<string, unknown>): Promise<SessionCreated>;
  forkSession(sessionId: string, cwd: string, mcpServers?: McpServer[]): Promise<SessionCreated>;
  prompt(sessionId: string, prompt: ContentBlock[], meta?: Record<string, unknown>): Promise<PromptResult>;
  cancel(sessionId: string): Promise<void>;
  listSessions(cursor?: string, cwd?: string): Promise<SessionPage>;
  resumeSession(sessionId: string, cwd: string, mcpServers?: McpServer[], replayFromStart?: boolean): Promise<SessionSetup>;
  setSessionConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<SessionSetup>;
  closeSession(sessionId: string): Promise<WithMetadata>;
  deleteSession(sessionId: string): Promise<WithMetadata>;
  login(methodId: string): Promise<WithMetadata>;
  logout(): Promise<unknown>;
  extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  extNotification(method: string, params: Record<string, unknown>): Promise<void>;
  close(): void;
}

export type SessionEventHandler = (event: SessionEvent) => void;

export type PermissionHandler = (
  request: NormalizedPermissionRequest,
  signal?: AbortSignal,
) => Promise<PermissionResponse>;
