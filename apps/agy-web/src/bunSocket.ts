import type { ServerWebSocket } from 'bun';
import { SOCKET_OPEN, type BridgeSocket, type SocketRawData } from '../../../packages/server/src/socketTypes.js';

type MessageListener = (data: SocketRawData) => void;
type CloseListener = () => void;
type ErrorListener = (err?: unknown) => void;

type OutboundPayload = string | Uint8Array;

interface QueuedFrame {
  data: OutboundPayload;
  bytes: number;
}

const BACKPRESSURE_HIGH_WATER = 2 * 1024 * 1024; // 2 MiB
const MAX_SEND_QUEUE_BYTES = 128 * 1024 * 1024; // 128 MiB cap against dead peers

function payloadByteLength(data: OutboundPayload): number {
  return typeof data === 'string' ? Buffer.byteLength(data, 'utf-8') : data.byteLength;
}

/**
 * Wraps a Bun `ServerWebSocket` behind the minimal `BridgeSocket` contract used
 * by `PersistentAcpBridge`, `terminalBridge`, and the `serve-web` WS proxy.
 *
 * Bun's `ws.send()` silently drops frames (returns `0`) once the socket's
 * backpressure buffer fills up. This wrapper preserves strict FIFO delivery by
 * queueing frames above the high-water mark and resuming inside `emitDrain()`,
 * which callers must invoke from Bun's `websocket.drain(ws)` handler.
 */
export class BunBridgeSocket implements BridgeSocket {
  private readonly raw: ServerWebSocket<unknown>;
  private readonly messageListeners = new Set<MessageListener>();
  private readonly closeListeners = new Set<CloseListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private sendQueue: Array<QueuedFrame | undefined> = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private closing = false;
  private closeEmitted = false;

  constructor(raw: ServerWebSocket<unknown>) {
    this.raw = raw;
  }

  get readyState(): number {
    if (this.closing || this.closeEmitted) return 3;
    return this.raw.readyState === 1 ? SOCKET_OPEN : this.raw.readyState;
  }

  private clearQueue(): void {
    this.sendQueue = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
  }

  private failAndClose(err: unknown, reason: string): void {
    if (this.closing || this.closeEmitted) return;
    this.closing = true;
    this.clearQueue();
    try {
      this.emitError(err);
    } finally {
      try {
        this.raw.close(1011, reason);
      } catch {
        this.emitClose();
      }
    }
  }

  private enqueue(data: OutboundPayload): void {
    const bytes = payloadByteLength(data);
    if (this.queuedBytes + bytes > MAX_SEND_QUEUE_BYTES) {
      this.failAndClose(
        new Error('WebSocket outbound send queue exceeded limit'),
        'Send queue overflow',
      );
      return;
    }
    this.sendQueue.push({ data, bytes });
    this.queuedBytes += bytes;
  }

  send(data: OutboundPayload): void {
    if (this.closing || this.closeEmitted || this.raw.readyState !== 1) return;

    if (
      this.queueHead < this.sendQueue.length ||
      this.raw.getBufferedAmount() >= BACKPRESSURE_HIGH_WATER
    ) {
      this.enqueue(data);
      return;
    }

    try {
      const sent = this.raw.send(data);
      if (sent === 0) {
        if (this.raw.readyState !== 1) return;
        if (this.raw.getBufferedAmount() > 0) {
          this.enqueue(data);
          return;
        }
        if ((typeof data === 'string' ? data.length : data.byteLength) > 0) {
          this.failAndClose(
            new Error('WebSocket frame exceeded backpressureLimit'),
            'Frame exceeds send buffer',
          );
        }
      }
    } catch (err) {
      this.failAndClose(err, 'WebSocket send error');
    }
  }

  emitDrain(): void {
    if (this.closing || this.closeEmitted) return;
    while (this.queueHead < this.sendQueue.length && this.raw.readyState === 1) {
      if (this.raw.getBufferedAmount() >= BACKPRESSURE_HIGH_WATER) break;
      const frame = this.sendQueue[this.queueHead]!;
      let sent: number;
      try {
        sent = this.raw.send(frame.data);
      } catch (err) {
        this.failAndClose(err, 'WebSocket send error');
        return;
      }
      if (sent === 0) {
        if (this.raw.readyState !== 1) {
          this.clearQueue();
          return;
        }
        if (this.raw.getBufferedAmount() > 0) {
          break;
        }
        if (frame.bytes > 0) {
          this.failAndClose(
            new Error('WebSocket frame exceeded backpressureLimit'),
            'Frame exceeds send buffer',
          );
          return;
        }
      }
      this.sendQueue[this.queueHead] = undefined;
      this.queueHead++;
      this.queuedBytes -= frame.bytes;
    }

    if (this.queueHead >= this.sendQueue.length) {
      this.clearQueue();
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.sendQueue.length) {
      this.sendQueue = this.sendQueue.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  close(code?: number, reason?: string): void {
    if (this.closing || this.closeEmitted) return;
    this.closing = true;
    this.clearQueue();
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
    this.clearQueue();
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
