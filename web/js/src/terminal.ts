import { Message, TerminalResponse } from './message';
import { SessionEventSink } from './types';
import { decompressZstd } from './zstd';

export interface TerminalDeps {
  send(message: Message): Promise<void> | void;
  events: SessionEventSink;
}

export const TERMINAL_MAX_LINES = 10000;

function validateTerminalId(terminalId: number): void {
  if (!Number.isInteger(terminalId) || terminalId < 0) {
    throw new RangeError('invalid terminal id');
  }
}

function validateSize(rows: number, cols: number): void {
  if (
    !Number.isInteger(rows) ||
    !Number.isInteger(cols) ||
    rows <= 0 ||
    cols <= 0 ||
    rows > 65535 ||
    cols > 65535
  ) {
    throw new RangeError('invalid terminal size');
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const btoaFn = (globalThis as any).btoa;
  if (typeof btoaFn === 'function') {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoaFn(binary) as string;
  }
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    result += alphabet[a >> 2];
    result += alphabet[((a & 3) << 4) | (b >> 4)];
    result += i + 1 < bytes.length ? alphabet[((b & 15) << 2) | (c >> 6)] : '=';
    result += i + 2 < bytes.length ? alphabet[c & 63] : '=';
  }
  return result;
}

export class TerminalController {
  private active = new Set<number>();
  private dataQueue: Promise<void> = Promise.resolve();

  constructor(private deps: TerminalDeps) {}

  open(terminalId: number, rows: number, cols: number): void {
    validateTerminalId(terminalId);
    validateSize(rows, cols);
    this.active.add(terminalId);
    void this.deps.send({
      terminal_action: {
        open: { terminal_id: terminalId, rows, cols },
      },
    });
  }

  input(terminalId: number, data: string): void {
    validateTerminalId(terminalId);
    if (!this.active.has(terminalId)) return;
    void this.deps.send({
      terminal_action: {
        data: {
          terminal_id: terminalId,
          data: new TextEncoder().encode(data),
          compressed: false,
        },
      },
    });
  }

  resize(terminalId: number, rows: number, cols: number): void {
    validateTerminalId(terminalId);
    validateSize(rows, cols);
    if (!this.active.has(terminalId)) return;
    void this.deps.send({
      terminal_action: {
        resize: { terminal_id: terminalId, rows, cols },
      },
    });
  }

  close(terminalId: number): void {
    validateTerminalId(terminalId);
    if (!this.active.delete(terminalId)) return;
    void this.deps.send({
      terminal_action: { close: { terminal_id: terminalId } },
    });
  }

  receive(response: TerminalResponse): void {
    if (response.opened) {
      const opened = response.opened;
      if (!this.active.has(opened.terminal_id)) return;
      const payload: Record<string, unknown> = {
        type: 'opened',
        terminal_id: String(opened.terminal_id),
        success: String(opened.success),
        message: opened.message,
        pid: String(opened.pid),
        service_id: opened.service_id,
        // Keep the boolean so Dart's `== true` replay guard works; the bridge
        // preserves booleans as scalars.
        replay_terminal_output: opened.replay_terminal_output,
      };
      if (opened.persistent_sessions && opened.persistent_sessions.length > 0) {
        payload.persistent_sessions = opened.persistent_sessions;
      }
      this.deps.events.emit('terminal_response', payload);
      if (!opened.success) this.active.delete(opened.terminal_id);
      return;
    }
    if (response.data) {
      const data = response.data;
      if (!this.active.has(data.terminal_id)) return;
      // Keep output in wire order even when compressed chunks decompress
      // asynchronously.
      this.dataQueue = this.dataQueue.then(async () => {
        if (!this.active.has(data.terminal_id)) return;
        try {
          let bytes = data.data;
          if (data.compressed) bytes = await decompressZstd(bytes);
          if (!this.active.has(data.terminal_id)) return;
          this.deps.events.emit('terminal_response', {
            type: 'data',
            terminal_id: String(data.terminal_id),
            data: bytesToBase64(bytes),
          });
        } catch (error) {
          if (!this.active.has(data.terminal_id)) return;
          this.deps.events.emit('terminal_response', {
            type: 'error',
            terminal_id: String(data.terminal_id),
            message: error instanceof Error ? error.message : String(error),
            success: 'false',
          });
        }
      });
      return;
    }
    if (response.closed) {
      const closed = response.closed;
      if (!this.active.has(closed.terminal_id)) return;
      this.active.delete(closed.terminal_id);
      this.deps.events.emit('terminal_response', {
        type: 'closed',
        terminal_id: String(closed.terminal_id),
        exit_code: String(closed.exit_code),
      });
      return;
    }
    if (response.error) {
      const error = response.error;
      if (!this.active.has(error.terminal_id)) return;
      this.active.delete(error.terminal_id);
      this.deps.events.emit('terminal_response', {
        type: 'error',
        terminal_id: String(error.terminal_id),
        message: error.message,
        success: 'false',
      });
    }
  }

  isActive(terminalId: number): boolean {
    return this.active.has(terminalId);
  }

  /** Flush the active set without sending close messages (used while closing a session). */
  dispose(): void {
    this.active.clear();
  }

  async closeAll(): Promise<void> {
    for (const terminalId of [...this.active]) {
      this.close(terminalId);
    }
  }
}
