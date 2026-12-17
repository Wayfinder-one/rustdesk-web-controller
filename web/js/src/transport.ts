const LOW_WATERMARK = 1024 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 12000;
const WS_OPEN = 1;

type SocketFactory = (url: string) => WebSocket;

export class WssTransport {
  onMessage: ((bytes: Uint8Array) => void) | null = null;
  onClose: (() => void) | null = null;
  private socket?: WebSocket;
  private generation = 0;
  private cancelOpen?: (error: Error) => void;
  private drainWaiters = new Set<(error: Error) => void>();

  constructor(
    private url: string,
    private factory: SocketFactory = (url) => new WebSocket(url)
  ) {}

  async open(): Promise<void> {
    const generation = ++this.generation;
    if (this.socket) {
      this.detach(this.socket);
      try {
        this.socket.close();
      } catch (_) {
        // The stale socket is already unusable.
      }
    }
    let socket: WebSocket;
    try {
      socket = this.factory(this.url);
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    this.socket = socket;
    try {
      socket.binaryType = 'arraybuffer';
    } catch (_) {
      // Some test doubles expose a read-only binaryType.
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let opened = false;
      const timer = setTimeout(() => {
        fail(new Error('WSS open timeout'));
        try {
          socket.close();
        } catch (_) {
          // Ignore cleanup failures for a socket that never opened.
        }
      }, OPEN_TIMEOUT_MS);
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelOpen = undefined;
        fn();
      };
      const fail = (error: Error): void => {
        settle(() => reject(error));
      };
      this.cancelOpen = (error) => fail(error);

      socket.onopen = () => {
        if (generation !== this.generation) {
          fail(new Error('closed'));
          return;
        }
        opened = true;
        settle(resolve);
      };
      socket.onerror = () => {
        if (!opened) fail(new Error('WSS open failed'));
      };
      socket.onclose = () => {
        if (!opened) {
          fail(new Error('closed'));
          return;
        }
        if (generation !== this.generation) return;
        this.socket = undefined;
        this.onMessage = null;
        for (const waiter of this.drainWaiters) {
          waiter(new Error('socket closed while draining'));
        }
        this.drainWaiters.clear();
        this.detach(socket);
        this.onClose?.();
      };
      socket.onmessage = (event: MessageEvent) => {
        if (generation !== this.generation) return;
        const data = event.data;
        if (data instanceof ArrayBuffer) {
          this.onMessage?.(new Uint8Array(data));
        }
      };
    });
  }

  async drain(): Promise<void> {
    const socket = this.socket;
    const generation = this.generation;
    while (socket && socket.bufferedAmount > LOW_WATERMARK) {
      await new Promise<void>((resolve, reject) => {
        const waiter = (error: Error): void => {
          clearTimeout(timer);
          this.drainWaiters.delete(waiter);
          reject(error);
        };
        const timer = setTimeout(() => {
          this.drainWaiters.delete(waiter);
          resolve();
        }, 25);
        this.drainWaiters.add(waiter);
      });
      if (generation !== this.generation || socket.readyState !== WS_OPEN) {
        throw new Error('socket closed while draining');
      }
    }
    if (generation !== this.generation) {
      throw new Error('socket closed while draining');
    }
  }

  async send(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > MAX_FRAME_BYTES) throw new RangeError('frame too large');
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) {
      throw new Error('socket is not open');
    }
    const generation = this.generation;
    await this.drain();
    if (
      generation !== this.generation ||
      this.socket !== socket ||
      socket.readyState !== WS_OPEN
    ) {
      throw new Error('socket closed while draining');
    }
    socket.send(bytes);
  }

  close(): void {
    this.generation++;
    const socket = this.socket;
    this.socket = undefined;
    this.onMessage = null;
    for (const waiter of this.drainWaiters) waiter(new Error('closed'));
    this.drainWaiters.clear();
    this.cancelOpen?.(new Error('closed'));
    if (socket) {
      this.detach(socket);
      try {
        socket.close();
      } catch (_) {
        // Closing an already closed socket is harmless.
      }
    }
  }

  private detach(socket: WebSocket): void {
    socket.onopen = null;
    socket.onerror = null;
    socket.onclose = null;
    socket.onmessage = null;
  }
}
