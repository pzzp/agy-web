/**
 * Minimal runtime-agnostic WebSocket contract shared by `PersistentAcpBridge`
 * and `terminalBridge` so both Node `ws` and Bun's native `ServerWebSocket`
 * work identically without duplicating bridge logic.
 */
export const SOCKET_OPEN = 1;

export type SocketRawData = string | Buffer | ArrayBuffer | Uint8Array | Buffer[];

export interface BridgeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: SocketRawData) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err?: unknown) => void): unknown;
}
