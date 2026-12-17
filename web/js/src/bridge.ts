import { WebRuntime } from './runtime';
import { SessionEventSink, dartEventPayload } from './types';

function hostWindow(): any {
  return typeof window !== 'undefined' ? window : (globalThis as any);
}

export class DartEventDispatcher implements SessionEventSink {
  private queue: Record<string, unknown>[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dropped = 0;

  constructor(private maxQueued = 256) {}

  emit(name: string, payload: Record<string, unknown>): void {
    this.queue.push({ ...dartEventPayload(payload), name });
    if (this.queue.length > this.maxQueued) {
      this.queue.splice(0, this.queue.length - this.maxQueued);
      this.dropped++;
    }
    this.flush();
  }

  flush(): void {
    const callback = hostWindow().onGlobalEvent;
    if (typeof callback !== 'function') {
      this.schedule();
      return;
    }
    while (this.queue.length > 0) {
      const event = this.queue.shift()!;
      try {
        callback(JSON.stringify(event));
      } catch (error) {
        console.error('Web event handler failed', error);
      }
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (this.timer !== undefined || typeof setTimeout !== 'function') return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 25);
  }
}

export function installBridge(runtime: WebRuntime, dispatcher?: DartEventDispatcher): void {
  const win = hostWindow();
  win.getByName = (name: string, arg = '') => runtime.get(name, arg);
  win.setByName = (name: string, value?: unknown, userInitiated = false) =>
    runtime.set(name, value, userInitiated);
  win.isMobile = () => false;
  win.init = () => {
    const callback = win.onInitFinished;
    if (typeof callback === 'function') callback();
    dispatcher?.flush();
  };
}
