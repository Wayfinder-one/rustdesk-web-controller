import * as zlib from 'node:zlib';
import { decompressZstd } from './zstd';

test('decompressZstd round-trips a real zstd frame', async () => {
  const compress = (zlib as any).zstdCompressSync;
  if (typeof compress !== 'function') return;
  const input = new TextEncoder().encode('远程剪贴板 text 123');
  const compressed = new Uint8Array(compress(input));
  await expect(decompressZstd(compressed)).resolves.toEqual(input);
});

test('decompressZstd rejects invalid input instead of allocating unbounded memory', async () => {
  await expect(decompressZstd(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
    /zstd decompression failed|invalid compressed payload/
  );
  await expect(decompressZstd(new Uint8Array())).rejects.toThrow(
    'invalid compressed payload'
  );
});
