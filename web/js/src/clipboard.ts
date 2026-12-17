import { ClipboardFormat } from './message';
import { decompressZstd } from './zstd';

export interface ClipboardItemLike {
  types: readonly string[];
  getType(type: string): Promise<Blob>;
}

export interface ClipboardLike {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  read?(): Promise<ClipboardItemLike[]>;
  write?(items: ClipboardItemLike[]): Promise<void>;
}

export interface ClipboardPayload {
  text?: string;
  imagePng?: Uint8Array;
}

export interface RemoteClipboard {
  format: ClipboardFormat;
  content: Uint8Array;
  compress: boolean;
  width?: number;
  height?: number;
}

export interface ClipboardState {
  pending: boolean;
  reason: string;
}

export interface ClipboardControllerDeps {
  sendClipboard(payload: ClipboardPayload): void | Promise<void>;
  clipboard?: ClipboardLike;
  onState?: (state: ClipboardState) => void;
  /** Whether this session is allowed to send local clipboard content. */
  isAllowed?: () => boolean;
  decompress?: (content: Uint8Array) => Promise<Uint8Array>;
  rgbaToPng?: (rgba: Uint8Array, width: number, height: number) => Promise<Uint8Array>;
  imageBlobToPng?: (blob: Blob) => Promise<Uint8Array>;
  createClipboardItem?: (data: Record<string, Blob>) => ClipboardItemLike;
}

export interface SendLocalOptions {
  onlyIfChanged?: boolean;
}

function isPermissionError(error: unknown): boolean {
  const name = (error as any)?.name;
  return (
    name === 'NotAllowedError' ||
    name === 'SecurityError' ||
    name === 'ReadPermissionDenied' ||
    name === 'WritePermissionDenied'
  );
}

function defaultClipboard(): ClipboardLike | undefined {
  const nav = (globalThis as any).navigator;
  return nav?.clipboard;
}

function hashBytes(bytes: Uint8Array): number {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function fingerprint(payload: ClipboardPayload): string {
  const text = payload.text ?? '';
  const textHash = hashBytes(new TextEncoder().encode(text));
  const image = payload.imagePng
    ? `${payload.imagePng.length}:${hashBytes(payload.imagePng)}`
    : '';
  return `${text.length}:${textHash}|${image}`;
}

function makeCanvas(width: number, height: number): { ctx: any; toPng: () => Promise<Blob> } {
  const OffscreenCanvasCtor = (globalThis as any).OffscreenCanvas;
  if (typeof OffscreenCanvasCtor === 'function') {
    const canvas = new OffscreenCanvasCtor(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is unavailable');
    return {
      ctx,
      toPng: () => canvas.convertToBlob({ type: 'image/png' }),
    };
  }
  const documentObject = (globalThis as any).document;
  if (!documentObject) throw new Error('PNG conversion is unavailable');
  const canvas = documentObject.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable');
  return {
    ctx,
    toPng: () =>
      new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (value: Blob | null) =>
            value ? resolve(value) : reject(new Error('PNG encoding failed')),
          'image/png'
        );
      }),
  };
}

async function defaultRgbaToPng(
  rgba: Uint8Array,
  width: number,
  height: number
): Promise<Uint8Array> {
  const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const imageData = new ImageData(pixels, width, height);
  const { ctx, toPng } = makeCanvas(width, height);
  ctx.putImageData(imageData, 0, 0);
  return new Uint8Array(await (await toPng()).arrayBuffer());
}

async function defaultImageBlobToPng(blob: Blob): Promise<Uint8Array> {
  if (blob.type === 'image/png' || !blob.type) {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const createBitmap = (globalThis as any).createImageBitmap;
  if (typeof createBitmap !== 'function') {
    throw new Error(`Unsupported clipboard image type: ${blob.type}`);
  }
  const bitmap = await createBitmap(blob);
  try {
    const width = Number(bitmap.width) || 0;
    const height = Number(bitmap.height) || 0;
    if (!width || !height) throw new Error('Clipboard image has no dimensions');
    const { ctx, toPng } = makeCanvas(width, height);
    ctx.drawImage(bitmap, 0, 0);
    return new Uint8Array(await (await toPng()).arrayBuffer());
  } finally {
    if (typeof bitmap.close === 'function') bitmap.close();
  }
}

export class ClipboardController {
  pendingText = '';
  pendingImagePng?: Uint8Array;
  private lastReason = '';
  private lastSynced = '';

  constructor(private deps: ClipboardControllerDeps) {}

  private get clipboard(): ClipboardLike {
    const clipboard = this.deps.clipboard ?? defaultClipboard();
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      throw new DOMException('Clipboard API is unavailable', 'NotAllowedError');
    }
    return clipboard;
  }

  private get hasPending(): boolean {
    return this.pendingText !== '' || this.pendingImagePng !== undefined;
  }

  private notify(pending: boolean, reason: string): void {
    this.lastReason = reason;
    this.deps.onState?.({ pending, reason });
  }

  private makeClipboardItem(data: Record<string, Blob>): ClipboardItemLike {
    if (this.deps.createClipboardItem) return this.deps.createClipboardItem(data);
    const ClipboardItemCtor = (globalThis as any).ClipboardItem;
    if (typeof ClipboardItemCtor !== 'function') {
      throw new DOMException('Image clipboard is unavailable', 'NotAllowedError');
    }
    return new ClipboardItemCtor(data) as ClipboardItemLike;
  }

  private async writePayload(payload: ClipboardPayload): Promise<void> {
    const clipboard = this.clipboard;
    if (payload.imagePng) {
      if (typeof clipboard.write !== 'function') {
        throw new DOMException('Image clipboard is unavailable', 'NotAllowedError');
      }
      const data: Record<string, Blob> = {
        'image/png': new Blob([payload.imagePng as unknown as BlobPart], {
          type: 'image/png',
        }),
      };
      if (payload.text) {
        data['text/plain'] = new Blob([payload.text], { type: 'text/plain' });
      }
      await clipboard.write([this.makeClipboardItem(data)]);
    } else {
      await clipboard.writeText(payload.text ?? '');
    }
  }

  private clearPending(): void {
    this.pendingText = '';
    this.pendingImagePng = undefined;
  }

  private async receiveText(text: string): Promise<void> {
    this.pendingText = text;
    this.pendingImagePng = undefined;
    this.lastSynced = fingerprint({ text });
    try {
      await this.clipboard.writeText(text);
      this.clearPending();
      this.notify(false, '');
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      this.notify(true, 'permission');
    }
  }

  private async receiveImage(imagePng: Uint8Array, text?: string): Promise<void> {
    this.pendingImagePng = imagePng;
    this.pendingText = text ?? '';
    this.lastSynced = fingerprint({ text: this.pendingText, imagePng });
    try {
      await this.writePayload({ imagePng, text: this.pendingText || undefined });
      this.clearPending();
      this.notify(false, '');
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      this.notify(true, 'permission');
    }
  }

  async receiveRemote(bytes: Uint8Array, compressed: boolean): Promise<void> {
    const decompress = this.deps.decompress ?? decompressZstd;
    const content = compressed ? await decompress(bytes) : bytes;
    await this.receiveText(new TextDecoder().decode(content));
  }

  /** Apply a remote clipboard message, including images or a text+image pair. */
  async receiveRemoteClipboards(clipboards: RemoteClipboard[]): Promise<void> {
    const decompress = this.deps.decompress ?? decompressZstd;
    const read = async (clip: RemoteClipboard): Promise<Uint8Array> =>
      clip.compress ? decompress(clip.content) : clip.content;

    const textClip = clipboards.find((clip) => clip.format === ClipboardFormat.Text);
    const pngClip = clipboards.find((clip) => clip.format === ClipboardFormat.ImagePng);
    const rgbaClip = clipboards.find((clip) => clip.format === ClipboardFormat.ImageRgba);

    let text: string | undefined;
    if (textClip) text = new TextDecoder().decode(await read(textClip));

    let imagePng: Uint8Array | undefined;
    if (pngClip) {
      imagePng = await read(pngClip);
    } else if (rgbaClip) {
      const rgba = await read(rgbaClip);
      const width = rgbaClip.width ?? 0;
      const height = rgbaClip.height ?? 0;
      if (width > 0 && height > 0 && rgba.length === width * height * 4) {
        imagePng = await (this.deps.rgbaToPng ?? defaultRgbaToPng)(
          rgba,
          width,
          height
        );
      }
    }

    if (imagePng && imagePng.length > 0) {
      await this.receiveImage(imagePng, text);
    } else if (text !== undefined) {
      await this.receiveText(text);
    }
  }

  async copyPendingToLocal(): Promise<boolean> {
    try {
      await this.writePayload({
        text: this.pendingText,
        imagePng: this.pendingImagePng,
      });
      this.clearPending();
      this.notify(false, '');
      return true;
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      this.notify(this.hasPending, 'permission');
      return false;
    }
  }

  private async readLocalPayload(): Promise<ClipboardPayload> {
    const clipboard = this.clipboard;
    if (typeof clipboard.read === 'function') {
      let items: ClipboardItemLike[] | undefined;
      try {
        items = await clipboard.read();
      } catch (error) {
        if (isPermissionError(error)) throw error;
        // Some browsers expose a partial Clipboard API. Fall back to plain text.
        items = undefined;
      }
      if (items) {
        let text: string | undefined;
        let imagePng: Uint8Array | undefined;
        let otherImageBlob: Blob | undefined;
        for (const item of items) {
          const types = Array.from(item.types ?? []);
          if (text === undefined && types.includes('text/plain')) {
            text = await (await item.getType('text/plain')).text();
          }
          if (!imagePng && !otherImageBlob) {
            const type = types.includes('image/png')
              ? 'image/png'
              : types.find((value) => value.startsWith('image/'));
            if (type) {
              const blob = await item.getType(type);
              if (type === 'image/png') {
                imagePng = new Uint8Array(await blob.arrayBuffer());
              } else {
                otherImageBlob = blob;
              }
            }
          }
        }
        if (otherImageBlob) {
          imagePng = await (this.deps.imageBlobToPng ?? defaultImageBlobToPng)(
            otherImageBlob
          );
        }
        if (text !== undefined || imagePng !== undefined) {
          return { text, imagePng };
        }
      }
    }
    const text = await clipboard.readText();
    return { text };
  }

  async sendLocal(options: SendLocalOptions = {}): Promise<boolean> {
    if (this.deps.isAllowed && !this.deps.isAllowed()) {
      this.notify(this.hasPending, 'permission');
      return false;
    }
    let payload: ClipboardPayload;
    try {
      payload = await this.readLocalPayload();
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      this.notify(this.hasPending, 'permission');
      return false;
    }
    const syncedFingerprint = fingerprint(payload);
    if (
      options.onlyIfChanged &&
      (syncedFingerprint === this.lastSynced ||
        (payload.text === undefined && payload.imagePng === undefined) ||
        (payload.text === '' && payload.imagePng === undefined))
    ) {
      return false;
    }
    try {
      await this.deps.sendClipboard(payload);
      this.lastSynced = syncedFingerprint;
      return true;
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      this.notify(this.hasPending, 'permission');
      return false;
    }
  }

  get state(): ClipboardState {
    return { pending: this.hasPending, reason: this.lastReason };
  }

  clear(): void {
    this.pendingText = '';
    this.pendingImagePng = undefined;
    this.lastReason = '';
    this.lastSynced = '';
  }
}
