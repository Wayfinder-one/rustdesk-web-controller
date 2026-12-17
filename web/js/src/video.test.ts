import { VideoPipeline } from './video';
import { VideoPacket } from './types';

class FakeDecoder {
  configs: VideoDecoderConfig[] = [];
  chunks: EncodedVideoChunk[] = [];
  closed = 0;
  constructor(public init: VideoDecoderInit) {}
  configure(config: VideoDecoderConfig): void {
    this.configs.push(config);
  }
  decode(chunk: EncodedVideoChunk): void {
    this.chunks.push(chunk);
  }
  close(): void {
    this.closed++;
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  reset(): void {}
  emitOutput(frame: any): void {
    this.init.output(frame);
  }
  emitError(error: Error): void {
    this.init.error(error as any);
  }
}

function makePipeline(options: {
  decoders?: FakeDecoder[];
  requestKeyframe?: jest.Mock;
  reportError?: jest.Mock;
  onFrame?: jest.Mock;
  frameToRgba?: jest.Mock;
  onRgba?: jest.Mock;
  onDelivered?: jest.Mock;
} = {}): VideoPipeline {
  const decoders = options.decoders ?? [];
  return new VideoPipeline({
    requestKeyframe: options.requestKeyframe,
    reportError: options.reportError,
    onFrame: options.onFrame,
    onRgba: options.onRgba,
    onDelivered: options.onDelivered,
    frameToRgba: options.frameToRgba,
    decoderFactory: (init, config) => {
      const decoder = new FakeDecoder(init);
      decoders.push(decoder);
      // The first configure() call is made by the pipeline. Record the hint
      // so a failed first candidate can be verified through configs.
      (decoder as any).initialConfig = config;
      return decoder as unknown as VideoDecoder;
    },
  });
}

function packet(overrides: Partial<VideoPacket> = {}): VideoPacket {
  return {
    display: 0,
    codec: 'vp9',
    key: true,
    timestamp: 0,
    data: new Uint8Array([1, 2, 3]),
    ...overrides,
  };
}

test('unsupported codec fails before constructing a decoder', () => {
  const decoders: FakeDecoder[] = [];
  const pipeline = makePipeline({ decoders });
  expect(() =>
    pipeline.accept({ ...packet(), codec: 'h265' as never })
  ).toThrow('Unsupported codec');
  expect(decoders).toHaveLength(0);
  expect(() => pipeline.accept(packet({ display: -1 }))).toThrow('invalid display');
});

test('first delta requests a keyframe, then a key frame configures WebCodecs', () => {
  const decoders: FakeDecoder[] = [];
  const requestKeyframe = jest.fn();
  const onFrame = jest.fn();
  const pipeline = makePipeline({ decoders, requestKeyframe, onFrame });
  pipeline.accept(packet({ key: false, timestamp: 5 }));
  expect(requestKeyframe).toHaveBeenCalledWith(0);
  expect(decoders).toHaveLength(0);
  pipeline.accept(packet({ key: true, timestamp: 10 }));
  expect(decoders).toHaveLength(1);
  expect(decoders[0].configs[0]).toMatchObject({
    codec: 'vp09.00.10.08',
    optimizeForLatency: true,
  });
  expect(decoders[0].chunks[0].type).toBe('key');
  expect(decoders[0].chunks[0].timestamp).toBe(10);
  const frame = { close: jest.fn() };
  decoders[0].emitOutput(frame);
  expect(onFrame).toHaveBeenCalledWith(0, frame);
  expect(frame.close).not.toHaveBeenCalled();
});

test('stale display frames are closed after reset and switching codecs resets the decoder', () => {
  const decoders: FakeDecoder[] = [];
  const pipeline = makePipeline({ decoders });
  pipeline.accept(packet());
  pipeline.accept(packet({ display: 1 }));
  pipeline.reset(0);
  expect(decoders[0].closed).toBe(1);
  expect(decoders[1].closed).toBe(0);
  const late = { close: jest.fn() };
  decoders[0].emitOutput(late);
  expect(late.close).toHaveBeenCalled();
  pipeline.accept(packet({ display: 1, codec: 'vp8' }));
  expect(decoders[1].closed).toBe(1);
  expect(decoders[2].configs[0].codec).toBe('vp8');
  pipeline.close();
  expect(decoders[2].closed).toBe(1);
  expect(() => pipeline.accept(packet())).toThrow('Video pipeline is closed');
});

test('window.onVideoFrame failure unregisters the callback and falls back to RGBA', async () => {
  const decoders: FakeDecoder[] = [];
  const rgba = new Uint8Array([9, 8, 7, 6]);
  const frameToRgba = jest.fn().mockResolvedValue(rgba);
  const oldOnVideoFrame = (globalThis as any).onVideoFrame;
  const oldOnRgba = (globalThis as any).onRgba;
  const rgbaCallback = jest.fn();
  (globalThis as any).onVideoFrame = jest.fn(() => {
    throw new Error('gpu import failed');
  });
  (globalThis as any).onRgba = rgbaCallback;
  try {
    const pipeline = makePipeline({ decoders, frameToRgba });
    pipeline.accept(packet());
    const frame = { close: jest.fn() };
    decoders[0].emitOutput(frame);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((globalThis as any).onVideoFrame).toBeUndefined();
    expect(frameToRgba).toHaveBeenCalledWith(frame);
    expect(rgbaCallback).toHaveBeenCalledWith(0, rgba);
    expect(frame.close).toHaveBeenCalled();
  } finally {
    if (oldOnVideoFrame === undefined) delete (globalThis as any).onVideoFrame;
    else (globalThis as any).onVideoFrame = oldOnVideoFrame;
    if (oldOnRgba === undefined) delete (globalThis as any).onRgba;
    else (globalThis as any).onRgba = oldOnRgba;
  }
});

test('repeated decoder errors request keyframes and finally report an error', () => {
  const decoders: FakeDecoder[] = [];
  const requestKeyframe = jest.fn();
  const reportError = jest.fn();
  const pipeline = makePipeline({ decoders, requestKeyframe, reportError });
  pipeline.accept(packet());
  decoders[0].emitError(new Error('decode failed'));
  expect(decoders[0].closed).toBe(1);
  expect(requestKeyframe).toHaveBeenCalledWith(0);
  pipeline.accept(packet());
  decoders[1].emitError(new Error('decode failed'));
  pipeline.accept(packet());
  decoders[2].emitError(new Error('decode failed'));
  expect(reportError).toHaveBeenCalledWith(
    expect.stringContaining('Video decoding failed')
  );
});

test('only vp9 and vp8 codec configs are constructed', () => {
  const decoders: FakeDecoder[] = [];
  const pipeline = makePipeline({ decoders });
  pipeline.accept(packet({ codec: 'vp8' }));
  expect(decoders[0].configs[0].codec).toBe('vp8');
  expect(() =>
    pipeline.accept(packet({ codec: 'av1' as never }))
  ).toThrow('Unsupported codec');
});


test('decoded frames notify delivery counters once each', () => {
  const decoders: FakeDecoder[] = [];
  const onDelivered = jest.fn();
  const onFrame = jest.fn();
  const pipeline = makePipeline({ decoders, onDelivered, onFrame });
  pipeline.accept(packet());
  decoders[0].emitOutput({ close: jest.fn() });
  decoders[0].emitOutput({ close: jest.fn() });
  expect(onDelivered).toHaveBeenCalledTimes(2);
  expect(onDelivered).toHaveBeenCalledWith(0);
  expect(onFrame).toHaveBeenCalledTimes(2);
});
