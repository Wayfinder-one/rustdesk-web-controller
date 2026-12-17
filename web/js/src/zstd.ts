import { ZSTDDecoder } from 'zstddec';

const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MIN_DECOMPRESSED_BYTES = 1024 * 1024;

let decoderPromise: Promise<ZSTDDecoder> | undefined;

function getDecoder(): Promise<ZSTDDecoder> {
  if (!decoderPromise) {
    decoderPromise = (async () => {
      const decoder = new ZSTDDecoder();
      await decoder.init();
      return decoder;
    })().catch((error) => {
      decoderPromise = undefined;
      throw error;
    });
  }
  return decoderPromise;
}

export async function decompressZstd(data: Uint8Array): Promise<Uint8Array> {
  if (!(data instanceof Uint8Array) || data.length === 0) {
    throw new Error('invalid compressed payload');
  }
  const decoder = await getDecoder();
  let firstError: unknown;
  const guesses: Array<number | undefined> = [undefined];
  const estimate = Math.min(
    MAX_DECOMPRESSED_BYTES,
    Math.max(MIN_DECOMPRESSED_BYTES, data.length * 30)
  );
  guesses.push(estimate);
  if (estimate !== MAX_DECOMPRESSED_BYTES) guesses.push(MAX_DECOMPRESSED_BYTES);
  for (const guess of guesses) {
    try {
      const result =
        guess === undefined ? decoder.decode(data) : decoder.decode(data, guess);
      if (result && result.length > 0) return result;
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  const detail = firstError instanceof Error ? firstError.message : String(firstError);
  throw new Error(`zstd decompression failed: ${detail}`);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
