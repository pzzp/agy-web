import type { ServerWebSocket } from 'bun';
import { SOCKET_OPEN, type BridgeSocket, type SocketRawData } from '../../../packages/server/src/socketTypes.js';

type MessageListener = (data: SocketRawData) => void;
type CloseListener = () => void;
type ErrorListener = (err?: unknown) => void;

/**
 * Wraps a Bun `ServerWebSocket` behind the minimal `BridgeSocket` contract used
 * by `PersistentAcpBridge` and `terminalBridge`.
 */
export class BunBridgeSocket implements BridgeSocket {
  private readonly raw: ServerWebSocket<unknown>;
  private readonly messageListeners = new Set<MessageListener>();
  private readonly closeListeners = new Set<CloseListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private closing = false;
  private closeEmitted = false;

  constructor(raw: ServerWebSocket<unknown>) {
    this.raw = raw;
  }

  get readyState(): number {
    if (this.closing || this.closeEmitted) return 3;
    return this.raw.readyState === 1 ? SOCKET_OPEN : this.raw.readyState;
  }

  send(data: string): void {
    if (this.closing || this.closeEmitted || this.raw.readyState !== 1) return;
    try {
      this.raw.send(data);
    } catch (err) {
      this.emitError(err);
    }
  }

  close(code?: number, reason?: string): void {
    if (this.closing || this.closeEmitted) return;
    this.closing = true;
    try {
      this.raw.close(code, reason);
    } catch {
      this.emitClose();
    }
  }

  on(event: 'message', listener: MessageListener): this;
  on(event: 'close', listener: CloseListener): this;
  on(event: 'error', listener: ErrorListener): this;
  on(event: string, listener: MessageListener | CloseListener | ErrorListener): this {
    if (event === 'message') this.messageListeners.add(listener as MessageListener);
    else if (event === 'close') this.closeListeners.add(listener as CloseListener);
    else if (event === 'error') this.errorListeners.add(listener as ErrorListener);
    return this;
  }

  emitMessage(data: SocketRawData): void {
    for (const fn of this.messageListeners) {
      fn(data);
    }
  }

  emitClose(): void {
    if (this.closeEmitted) return;
    this.closing = true;
    this.closeEmitted = true;
    for (const fn of this.closeListeners) {
      fn();
    }
  }

  emitError(err?: unknown): void {
    for (const fn of this.errorListeners) {
      fn(err);
    }
  }
}
