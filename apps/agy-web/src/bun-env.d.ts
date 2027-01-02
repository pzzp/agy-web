// Minimal Bun runtime type declarations for `tsc --noEmit` without requiring `@types/bun`.
declare module 'bun' {
  export interface ServerWebSocket<T = undefined> {
    readonly data: T;
    readonly readyState: number;
    getBufferedAmount(): number;
    send(data: string | ArrayBuffer | ArrayBufferView, compress?: boolean): number;
    close(code?: number, reason?: string): void;
  }
}

interface BunBlob extends Blob {
  readonly type: string;
  exists(): Promise<boolean>;
}

interface BunSocketAddress {
  address: string;
  port: number;
  family: 'IPv4' | 'IPv6';
}

interface BunServer<T = undefined> {
  readonly hostname: string;
  readonly port: number;
  stop(closeActiveConnections?: boolean): void;
  requestIP(req: Request): BunSocketAddress | null;
  upgrade(req: Request, options?: { data?: T; headers?: HeadersInit }): boolean;
}

interface BunWebSocketHandler<T = undefined> {
  maxPayloadLength?: number;
  backpressureLimit?: number;
  perMessageDeflate?: boolean;
  idleTimeout?: number;
  sendPings?: boolean;
  open?(ws: import('bun').ServerWebSocket<T>): void | Promise<void>;
  message?(ws: import('bun').ServerWebSocket<T>, message: string | Buffer): void | Promise<void>;
  drain?(ws: import('bun').ServerWebSocket<T>): void | Promise<void>;
  close?(ws: import('bun').ServerWebSocket<T>, code: number, reason: string): void | Promise<void>;
  error?(ws: import('bun').ServerWebSocket<T>, error: Error): void | Promise<void>;
}

interface BunServeOptions<T = undefined> {
  hostname?: string;
  port?: number;
  idleTimeout?: number;
  fetch(
    req: Request,
    server: BunServer<T>,
  ): Response | Promise<Response | undefined> | undefined;
  websocket?: BunWebSocketHandler<T>;
}

declare namespace Bun {
  function sleep(ms: number): Promise<void>;
  function file(path: string): BunBlob;
  function serve<T = undefined>(options: BunServeOptions<T>): BunServer<T>;
}
