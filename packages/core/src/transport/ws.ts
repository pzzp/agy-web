import type { AcpTransport, AcpWireStream } from './types';

interface WsTransportOptions {
  url: string;
}

export class WebSocketTransport implements AcpTransport {
  private ws: WebSocket | null = null;
  private closeHandlers: Array<() => void> = [];
  private errorHandlers: Array<(err: Error) => void> = [];

  constructor(private options: WsTransportOptions) {}

  async connect(): Promise<AcpWireStream> {
    const ws = new WebSocket(this.options.url);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        reject(new Error('WebSocket connection failed'));
      };
      ws.onclose = () => {
        if (settled) return;
        settled = true;
        reject(new Error('WebSocket closed before open'));
      };
    });

    const writable = new WritableStream<unknown>({
      write: (msg) => {
        if (ws.readyState !== WebSocket.OPEN) {
          throw new Error('WebSocket is not open');
        }
        ws.send(JSON.stringify(msg));
      },
    });

    const readable = new ReadableStream<unknown>({
      start: (controller) => {
        let streamClosed = false;
        ws.onmessage = (event) => {
          if (streamClosed) return;
          try {
            const msg = JSON.parse(event.data as string) as unknown;
            controller.enqueue(msg);
          } catch (err) {
            streamClosed = true;
            try {
              controller.error(err);
            } catch {
              // Ignore if stream was already closed
            }
          }
        };
        ws.onerror = () => {
          for (const h of this.errorHandlers) h(new Error('WebSocket error'));
        };
        ws.onclose = () => {
          if (!streamClosed) {
            streamClosed = true;
            try {
              controller.close();
            } catch {
              // Ignore if stream was already cancelled/errored
            }
          }
          for (const h of this.closeHandlers) h();
        };
      },
      cancel: () => {
        ws.close();
      },
    });

    return { writable, readable };
  }

  disconnect(): void {
    this.ws?.close();
    this.ws = null;
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.push(handler);
    return () => {
      this.closeHandlers = this.closeHandlers.filter((h) => h !== handler);
    };
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.push(handler);
    return () => {
      this.errorHandlers = this.errorHandlers.filter((h) => h !== handler);
    };
  }
}
