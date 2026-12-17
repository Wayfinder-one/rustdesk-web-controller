import * as zlib from 'node:zlib';
import { ClipboardController, ClipboardItemLike } from './clipboard';
import { ClipboardFormat } from './message';

interface MockClipboard {
  writeText: jest.Mock<Promise<void>, [string]>;
  readText: jest.Mock<Promise<string>, []>;
  write: jest.Mock<Promise<void>, [ClipboardItemLike[]]>;
  read: jest.Mock<Promise<ClipboardItemLike[]>, []>;
}

function makeClipboard(): MockClipboard {
  return {
    writeText: jest.fn().mockResolvedValue(undefined),
    readText: jest.fn().mockResolvedValue(''),
    write: jest.fn().mockResolvedValue(undefined),
    read: jest.fn().mockResolvedValue([]),
  };
}

test('remote clipboard remains pending when browser write needs a gesture', async () => {
  const clipboard = makeClipboard();
  clipboard.writeText.mockRejectedValueOnce(
    new DOMException('gesture required', 'NotAllowedError')
  );
  const onState = jest.fn();
  const controller = new ClipboardController({
    clipboard,
    sendClipboard: jest.fn(),
    onState,
  });
  await controller.receiveRemote(new TextEncoder().encode('远程 text'), false);
  expect(controller.pendingText).toBe('远程 text');
  expect(onState).toHaveBeenCalledWith({ pending: true, reason: 'permission' });
  clipboard.writeText.mockResolvedValue(undefined);
  await expect(controller.copyPendingToLocal()).resolves.toBe(true);
  expect(controller.pendingText).toBe('');
  expect(onState).toHaveBeenLastCalledWith({ pending: false, reason: '' });
});

test('local clipboard permission failure is not sent to peer', async () => {
  const clipboard = makeClipboard();
  clipboard.readText.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
  const sendClipboard = jest.fn();
  const controller = new ClipboardController({ clipboard, sendClipboard });
  await expect(controller.sendLocal()).resolves.toBe(false);
  expect(sendClipboard).not.toHaveBeenCalled();
});

test('successful clipboard exchange sends raw UTF-8 text and clears pending state', async () => {
  const clipboard = makeClipboard();
  clipboard.readText.mockResolvedValue('中文 clipboard');
  const sendClipboard = jest.fn();
  const onState = jest.fn();
  const controller = new ClipboardController({
    clipboard,
    sendClipboard,
    onState,
  });
  await expect(controller.sendLocal()).resolves.toBe(true);
  expect(sendClipboard).toHaveBeenCalledWith({ text: '中文 clipboard' });
  await controller.receiveRemote(new TextEncoder().encode('new text'), false);
  expect(clipboard.writeText).toHaveBeenLastCalledWith('new text');
  expect(controller.pendingText).toBe('');
  expect(onState).toHaveBeenLastCalledWith({ pending: false, reason: '' });
});

test('compressed clipboard payloads are decompressed before UTF-8 decoding', async () => {
  const compress = (zlib as any).zstdCompressSync;
  if (typeof compress !== 'function') return;
  const clipboard = makeClipboard();
  const controller = new ClipboardController({ clipboard, sendClipboard: jest.fn() });
  const compressed = new Uint8Array(compress(new TextEncoder().encode('压缩 clipboard')));
  await controller.receiveRemote(compressed, true);
  expect(clipboard.writeText).toHaveBeenCalledWith('压缩 clipboard');
});

test('disabled clipboard does not read local text and no-history empty overwrite works', async () => {
  const clipboard = makeClipboard();
  const sendClipboard = jest.fn();
  const controller = new ClipboardController({
    clipboard,
    sendClipboard,
    isAllowed: () => false,
  });
  await expect(controller.sendLocal()).resolves.toBe(false);
  expect(clipboard.readText).not.toHaveBeenCalled();
  clipboard.writeText.mockRejectedValueOnce(
    new DOMException('gesture required', 'NotAllowedError')
  );
  await controller.receiveRemote(new TextEncoder().encode('first'), false);
  expect(controller.pendingText).toBe('first');
  await controller.receiveRemote(new TextEncoder().encode(''), false);
  expect(controller.pendingText).toBe('');
  controller.clear();
  expect(controller.pendingText).toBe('');
});

test('non-permission failures are surfaced instead of silently swallowed', async () => {
  const clipboard = makeClipboard();
  clipboard.writeText.mockRejectedValue(new Error('boom'));
  const controller = new ClipboardController({ clipboard, sendClipboard: jest.fn() });
  await expect(controller.receiveRemote(new TextEncoder().encode('x'), false)).rejects.toThrow(
    'boom'
  );
});


test('local image clipboard is read as PNG and sent with its text alternative', async () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const clipboard = makeClipboard();
  clipboard.read.mockResolvedValue([
    {
      types: ['image/png', 'text/plain'],
      getType: async (type: string) =>
        type === 'image/png'
          ? new Blob([png], { type: 'image/png' })
          : new Blob(['caption'], { type: 'text/plain' }),
    },
  ]);
  const sendClipboard = jest.fn();
  const controller = new ClipboardController({ clipboard, sendClipboard });
  await expect(controller.sendLocal()).resolves.toBe(true);
  expect(sendClipboard).toHaveBeenCalledWith({ text: 'caption', imagePng: png });
});

test('remote image is written as image/png and pending images can be copied by gesture', async () => {
  const png = new Uint8Array([137, 80, 78, 71, 9, 8, 7]);
  const clipboard = makeClipboard();
  const createClipboardItem = jest.fn((data: Record<string, Blob>) => ({
    types: Object.keys(data),
    getType: async (type: string) => data[type],
  }));
  const controller = new ClipboardController({
    clipboard,
    sendClipboard: jest.fn(),
    createClipboardItem,
  });
  clipboard.write.mockRejectedValueOnce(
    new DOMException('gesture required', 'NotAllowedError')
  );
  await controller.receiveRemoteClipboards([
    { format: ClipboardFormat.ImagePng, content: png, compress: false },
  ]);
  expect(controller.pendingImagePng).toEqual(png);
  expect(controller.state).toEqual({ pending: true, reason: 'permission' });
  await expect(controller.copyPendingToLocal()).resolves.toBe(true);
  expect(clipboard.write).toHaveBeenLastCalledWith([
    expect.objectContaining({ types: ['image/png'] }),
  ]);
  expect(controller.pendingImagePng).toBeUndefined();
});

test('remote RGBA clipboard is converted to PNG before writing', async () => {
  const rgba = new Uint8Array(4 * 3 * 4).fill(0x80);
  const png = new Uint8Array([137, 80, 78, 71, 4, 5, 6]);
  const clipboard = makeClipboard();
  clipboard.write.mockResolvedValue(undefined);
  const rgbaToPng = jest.fn(async () => png);
  const createClipboardItem = jest.fn((data: Record<string, Blob>) => ({
    types: Object.keys(data),
    getType: async (type: string) => data[type],
  }));
  const controller = new ClipboardController({
    clipboard,
    sendClipboard: jest.fn(),
    rgbaToPng,
    createClipboardItem,
  });
  await controller.receiveRemoteClipboards([
    {
      format: ClipboardFormat.ImageRgba,
      content: rgba,
      compress: false,
      width: 4,
      height: 3,
    },
  ]);
  expect(rgbaToPng).toHaveBeenCalledWith(rgba, 4, 3);
  expect(clipboard.write).toHaveBeenCalledWith([
    expect.objectContaining({ types: ['image/png'] }),
  ]);
});
