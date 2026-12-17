export interface QualityStatusFields {
  speed?: string;
  fps?: string;
  delay?: string;
  target_bitrate?: string;
  codec_format?: string;
  chroma?: string;
}

export interface QualityStatsOptions {
  emit?: (fields: QualityStatusFields) => void;
  now?: () => number;
  intervalMs?: number;
}

/**
 * Collects the same quality indicators the native client shows in its
 * "Show quality monitor" overlay: receive speed, decoded FPS per display,
 * codec/chroma, and the delay/target bitrate reported by TestDelay pings.
 */
export class QualityStats {
  private receivedBytes = 0;
  private frameCounts = new Map<number, number>();
  private knownDisplays = new Set<number>();
  private codecFormat?: string;
  private chroma?: string;
  private delay?: number;
  private targetBitrate?: number;
  private lastTick: number;
  private timer: any;
  private readonly now: () => number;
  private readonly emit: (fields: QualityStatusFields) => void;
  private readonly intervalMs: number;

  constructor(options: QualityStatsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.emit = options.emit ?? (() => {});
    this.intervalMs = options.intervalMs ?? 1000;
    this.lastTick = this.now();
  }

  get running(): boolean {
    return this.timer !== undefined;
  }

  reset(): void {
    this.receivedBytes = 0;
    this.frameCounts.clear();
    this.knownDisplays.clear();
    this.codecFormat = undefined;
    this.chroma = undefined;
    this.delay = undefined;
    this.targetBitrate = undefined;
    this.lastTick = this.now();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.receivedBytes = 0;
    this.frameCounts.clear();
    this.lastTick = this.now();
    this.timer = setInterval(() => this.flush(), this.intervalMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  addBytes(count: number): void {
    if (Number.isFinite(count) && count > 0) this.receivedBytes += count;
  }

  addFrame(display: number): void {
    if (!Number.isInteger(display) || display < 0) return;
    this.knownDisplays.add(display);
    this.frameCounts.set(display, (this.frameCounts.get(display) ?? 0) + 1);
  }

  setCodec(codec: 'vp9' | 'vp8'): void {
    const format = codec === 'vp9' ? 'VP9' : 'VP8';
    if (this.codecFormat !== format) {
      this.codecFormat = format;
      this.chroma = '4:2:0';
    }
  }

  setTestDelay(delayMs: number, targetBitrate: number): void {
    if (Number.isFinite(delayMs)) this.delay = Math.max(0, Math.trunc(delayMs));
    if (Number.isFinite(targetBitrate)) {
      this.targetBitrate = Math.max(0, Math.trunc(targetBitrate));
    }
    if (!this.running) return;
    const fields: QualityStatusFields = {};
    if (this.delay !== undefined) fields.delay = String(this.delay);
    if (this.targetBitrate !== undefined) {
      fields.target_bitrate = String(this.targetBitrate);
    }
    if (fields.delay !== undefined || fields.target_bitrate !== undefined) {
      this.emit(fields);
    }
  }

  flush(): QualityStatusFields {
    const now = this.now();
    const elapsed = Math.max(1, now - this.lastTick);
    this.lastTick = now;
    const bytesPerSecond = (this.receivedBytes * 1000) / elapsed;
    this.receivedBytes = 0;
    const fps: Record<string, number> = {};
    for (const display of this.knownDisplays) {
      fps[String(display)] = Math.round(
        ((this.frameCounts.get(display) ?? 0) * 1000) / elapsed
      );
    }
    this.frameCounts.clear();
    const fields: QualityStatusFields = {
      speed: `${(bytesPerSecond / 1024).toFixed(2)}kB/s`,
      fps: JSON.stringify(fps),
    };
    if (this.codecFormat !== undefined) fields.codec_format = this.codecFormat;
    if (this.chroma !== undefined) fields.chroma = this.chroma;
    if (this.delay !== undefined) fields.delay = String(this.delay);
    if (this.targetBitrate !== undefined) {
      fields.target_bitrate = String(this.targetBitrate);
    }
    this.emit(fields);
    return fields;
  }
}
