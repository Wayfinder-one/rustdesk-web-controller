import { QualityStats } from './quality_stats';

test('quality stats emit speed, per-display fps and codec once per second', () => {
  jest.useFakeTimers();
  let stats: QualityStats | undefined;
  try {
    let now = 0;
    const emitted: any[] = [];
    stats = new QualityStats({
      emit: (fields) => emitted.push(fields),
      now: () => now,
      intervalMs: 1000,
    });
    stats.start();
    stats.addBytes(2048);
    stats.addFrame(0);
    stats.addFrame(0);
    stats.addFrame(1);
    stats.setCodec('vp9');
    now = 1000;
    jest.advanceTimersByTime(1000);
    expect(emitted.at(-1)).toEqual({
      speed: '2.00kB/s',
      fps: '{"0":2,"1":1}',
      codec_format: 'VP9',
      chroma: '4:2:0',
    });

    now = 2000;
    stats.addBytes(512);
    jest.advanceTimersByTime(1000);
    expect(emitted.at(-1)).toMatchObject({
      speed: '0.50kB/s',
      fps: '{"0":0,"1":0}',
    });

    stats.setTestDelay(23, 1500);
    expect(emitted.at(-1)).toEqual({ delay: '23', target_bitrate: '1500' });
    stats.stop();
    const count = emitted.length;
    now = 4000;
    jest.advanceTimersByTime(1000);
    expect(emitted).toHaveLength(count);
  } finally {
    stats?.stop();
    jest.useRealTimers();
  }
});
