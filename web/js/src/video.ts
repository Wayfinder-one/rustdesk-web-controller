import { VideoPacket } from './types';

export interface VideoPipelineOptions {
  /** Ask the peer to encode the next frame for this display as a key frame. */
  requestKeyframe?: (display: number) => void;
  /** Report a codec/decode failure that could not be recovered. */
  reportError?: (message: string) => void;
  /** Test seam. The default constructs the browser's WebCodecs VideoDecoder. */
  decoderFactory?: (
    init: VideoDecoderInit,
    config: VideoDecoderConfig
  ) => VideoDecoder;
  /** Test seam: deliver a decoded VideoFrame without touching window callbacks. */
  onFrame?: (display: number, frame: any) => void;
  /** Test seam: receive RGBA bytes from the fallback path. */
  onRgba?: (display: number, rgba: Uint8Array) => void;
  /** Called once for every decoded frame handed to a renderer. */
  onDelivered?: (display: number) => void;
  /** Test seam: convert a VideoFrame to RGBA without OffscreenCanvas. */
  frameToRgba?: (frame: any) => Promise<Uint8Array>;
}

interface DisplayState {
  decoder: VideoDecoder;
  codec: 'vp9' | 'vp8';
  generation: number;
  keySeen: boolean;
  keyRequested: boolean;
  lastTimestamp: number;
  closed: boolean;
}

type Host = {
  onVideoFrame?: (display: number, frame: any) => void;
  onRgba?: (display: number, rgba: Uint8Array) => void;
};

function host(): Host {
  return globalThis as unknown as Host;
}

function codecConfig(codec: 'vp9' | 'vp8'): VideoDecoderConfig[] {
  if (codec === 'vp8') return [{ codec: 'vp8', optimizeForLatency: true }];
  return [
    { codec: 'vp09.00.10.08', optimizeForLatency: true },
    { codec: 'vp9', optimizeForLatency: true },
  ];
}

export function webCodecsCodecString(codec: 'vp9' | 'vp8'): string {
  return codec === 'vp8' ? 'vp8' : 'vp09.00.10.08';
}

async function defaultFrameToRgba(frame: any): Promise<Uint8Array> {
  const OffscreenCanvasCtor = (globalThis as any).OffscreenCanvas;
  let canvas: any;
  if (typeof OffscreenCanvasCtor === 'function') {
    canvas = new OffscreenCanvasCtor(
      frame.displayWidth || frame.codedWidth,
      frame.displayHeight || frame.codedHeight
    );
  } else {
    const documentObject = (globalThis as any).document;
    if (!documentObject) throw new Error('RGBA fallback is unavailable');
    canvas = documentObject.createElement('canvas');
    canvas.width = frame.displayWidth || frame.codedWidth;
    canvas.height = frame.displayHeight || frame.codedHeight;
  }
  const context = canvas.getContext('2d');
  if (!context) throw new Error('RGBA fallback is unavailable');
  context.drawImage(frame, 0, 0);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  return new Uint8Array(image.data.buffer.slice(0));
}

export class VideoPipeline {
  private states = new Map<number, DisplayState>();
  private generations = new Map<number, number>();
  private failures = new Map<number, number>();
  private requested = new Set<number>();
  private closed = false;

  constructor(private options: VideoPipelineOptions = {}) {}

  setOptions(options: Partial<VideoPipelineOptions>): void {
    this.options = { ...this.options, ...options };
  }

  accept(packet: VideoPacket): void {
    if (packet.codec !== 'vp9' && packet.codec !== 'vp8') {
      throw new Error('Unsupported codec');
    }
    if (!Number.isInteger(packet.display) || packet.display < 0) {
      throw new RangeError('invalid display');
    }
    if (!(packet.data instanceof Uint8Array) || packet.data.length === 0) {
      throw new RangeError('invalid video packet');
    }
    if (this.closed) throw new Error('Video pipeline is closed');

    const display = packet.display;
    let state = this.states.get(display);
    if (state && state.codec !== packet.codec) {
      this.reset(display);
      state = undefined;
    }
    if (!state) {
      if (!packet.key) {
        this.requestKeyframe(display);
        return;
      }
      state = this.createDecoder(display, packet.codec);
      this.states.set(display, state);
    }
    if (!state.keySeen && !packet.key) {
      this.requestKeyframe(display);
      return;
    }
    if (packet.key) {
      state.keySeen = true;
      state.keyRequested = false;
      this.requested.delete(display);
    }
    let timestamp: number;
    if (Number.isFinite(packet.timestamp) && packet.timestamp > state.lastTimestamp) {
      timestamp = Math.floor(packet.timestamp);
    } else {
      timestamp = state.lastTimestamp + 1;
    }
    state.lastTimestamp = timestamp;
    try {
      state.decoder.decode(
        new EncodedVideoChunk({
          type: packet.key ? 'key' : 'delta',
          timestamp,
          data: packet.data,
        })
      );
    } catch (error) {
      this.handleDecoderError(display, state, error);
    }
  }

  reset(display?: number): void {
    const displays = display === undefined ? [...this.states.keys()] : [display];
    for (const item of displays) {
      this.generations.set(item, (this.generations.get(item) ?? 0) + 1);
      const state = this.states.get(item);
      if (state) {
        state.closed = true;
        this.states.delete(item);
        try {
          state.decoder.close();
        } catch (_) {
          // Closing a decoder that the browser already closed is harmless.
        }
      }
      this.failures.delete(item);
      this.requested.delete(item);
    }
  }

  close(): void {
    this.reset();
    this.closed = true;
    this.options.onFrame = undefined;
    this.options.onRgba = undefined;
  }

  private requestKeyframe(display: number): void {
    if (this.requested.has(display)) return;
    this.requested.add(display);
    this.options.requestKeyframe?.(display);
  }

  private createDecoder(display: number, codec: 'vp9' | 'vp8'): DisplayState {
    const generation = (this.generations.get(display) ?? 0) + 1;
    this.generations.set(display, generation);
    const init: VideoDecoderInit = {
      output: (frame) => this.handleOutput(display, state, frame),
      error: (error) => this.handleDecoderError(display, state, error),
    };
    const config = codecConfig(codec)[0];
    let decoder: VideoDecoder;
    if (this.options.decoderFactory) {
      decoder = this.options.decoderFactory(init, config);
    } else {
      const DecoderCtor = (globalThis as any).VideoDecoder;
      if (typeof DecoderCtor !== 'function') {
        throw new Error('WebCodecs VideoDecoder is not supported');
      }
      decoder = new DecoderCtor(init) as VideoDecoder;
    }
    const state: DisplayState = {
      decoder,
      codec,
      generation,
      keySeen: false,
      keyRequested: false,
      lastTimestamp: -1,
      closed: false,
    };
    const configs = codecConfig(codec);
    let configured = false;
    let lastError: unknown;
    for (const candidate of configs) {
      try {
        decoder.configure(candidate);
        configured = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!configured) {
      state.closed = true;
      try {
        decoder.close();
      } catch (_) {
        // Ignore cleanup failure after a rejected configuration.
      }
      throw new Error(
        `Unsupported codec configuration: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`
      );
    }
    // Decoder callbacks may fire synchronously in tests before this assignment
    // finishes; capture the state through the closure above only after it exists.
    return state;
  }

  private handleOutput(display: number, state: DisplayState, frame: any): void {
    if (state.closed || this.states.get(display) !== state) {
      try {
        frame.close();
      } catch (_) {
        // Frame is already closed.
      }
      return;
    }
    this.failures.set(display, 0);
    try {
      this.options.onDelivered?.(display);
    } catch (_) {
      // Quality counters must never break frame delivery.
    }
    if (this.options.onFrame) {
      try {
        this.options.onFrame(display, frame);
        return;
      } catch (_) {
        try {
          frame.close();
        } catch (_) {
          // Ignore a double close.
        }
        return;
      }
    }
    const h = host();
    if (typeof h.onVideoFrame === 'function') {
      try {
        h.onVideoFrame(display, frame);
        return;
      } catch (error) {
        // The GPU import path can fail at runtime (for example when the
        // browser runs out of decoder textures). Unregister it and fall back
        // to RGBA readback for subsequent and current frames.
        h.onVideoFrame = undefined;
        console.warn('onVideoFrame failed; falling back to RGBA', error);
      }
    }
    void this.deliverRgba(display, state, frame);
  }

  private async deliverRgba(
    display: number,
    state: DisplayState,
    frame: any
  ): Promise<void> {
    let rgba: Uint8Array | undefined;
    try {
      rgba = this.options.frameToRgba
        ? await this.options.frameToRgba(frame)
        : await defaultFrameToRgba(frame);
    } catch (error) {
      this.options.reportError?.(
        `Video display fallback failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      try {
        frame.close();
      } catch (_) {
        // Ignore duplicate close.
      }
    }
    if (!rgba || state.closed || this.states.get(display) !== state) return;
    if (this.options.onRgba) {
      this.options.onRgba(display, rgba);
      return;
    }
    const callback = host().onRgba;
    if (typeof callback === 'function') callback(display, rgba);
  }

  private handleDecoderError(
    display: number,
    state: DisplayState,
    error: unknown
  ): void {
    if (state.closed) return;
    state.closed = true;
    if (this.states.get(display) === state) this.states.delete(display);
    try {
      state.decoder.close();
    } catch (_) {
      // The decoder may already have closed itself after a fatal error.
    }
    const count = (this.failures.get(display) ?? 0) + 1;
    this.failures.set(display, count);
    if (count >= 3) {
      this.failures.set(display, 0);
      this.options.reportError?.(
        `Video decoding failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } else {
      this.requested.delete(display);
      this.requestKeyframe(display);
    }
  }
}
