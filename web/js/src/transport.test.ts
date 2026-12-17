import { WssTransport } from './transport';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  binaryType = '';
  sent: Uint8Array[] = [];
  closed = 0;
  onopen: ((event: any) => void) | null = null;
  onmessage: ((event: any) => void) | null = null;
  onclose: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(bytes: Uint8Array): void {
    this.sent.push(new Uint8Array(bytes));
  }

  close(): void {
    this.closed++;
    this.readyState = 3;
  }

  openNow(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes.buffer });
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function fakeFactory(url: string): WebSocket {
  return new FakeWebSocket(url) as unknown as WebSocket;
}

function openTransport(): [WssTransport, FakeWebSocket] {
  const socket = new FakeWebSocket('wss://example.com/ws/relay');
  const transport = new WssTransport('wss://example.com/ws/relay', () => socket as unknown as WebSocket);
  const opening = transport.open();
  socket.openNow();
  return [transport, socket];
}

test('open resolves, decodes ArrayBuffer binary messages, and emits onClose once', async () => {
  const socket = new FakeWebSocket('wss://example.com/ws/relay');
  const transport = new WssTransport('wss://example.com/ws/relay', () => socket as unknown as WebSocket);
  const opening = transport.open();
  expect(socket.binaryType).toBe('arraybuffer');
  socket.openNow();
  await opening;
  const messages: Uint8Array[] = [];
  let closed = 0;
  transport.onMessage = (bytes) => messages.push(bytes);
  transport.onClose = () => closed++;
  socket.emitMessage(new Uint8Array([1, 2, 3]));
  expect(messages).toEqual([new Uint8Array([1, 2, 3])]);
  socket.emitClose();
  socket.emitClose();
  expect(closed).toBe(1);
});

test('send waits until bufferedAmount falls below the low watermark', async () => {
  jest.useFakeTimers();
  try {
    const [transport, socket] = await (async () => {
      const socket = new FakeWebSocket('wss://example.com/ws/relay');
      const transport = new WssTransport('wss://example.com/ws/relay', () => socket as unknown as WebSocket);
      const opening = transport.open();
      socket.openNow();
      await opening;
      return [transport, socket] as const;
    })();
    socket.bufferedAmount = 4 * 1024 * 1024;
    const sending = transport.send(new Uint8Array([1, 2, 3]));
    expect(socket.sent).toHaveLength(0);
    socket.bufferedAmount = 512 * 1024;
    await jest.advanceTimersByTimeAsync(25);
    await sending;
    expect(socket.sent).toEqual([new Uint8Array([1, 2, 3])]);
  } finally {
    jest.useRealTimers();
  }
});

test('close rejects a pending open and ignores late messages', async () => {
  const socket = new FakeWebSocket('wss://example.com/ws/id');
  const transport = new WssTransport('wss://example.com/ws/id', () => socket as unknown as WebSocket);
  const onMessage = jest.fn();
  transport.onMessage = onMessage;
  const opening = transport.open();
  transport.close();
  socket.emitMessage(new Uint8Array([9]));
  await expect(opening).rejects.toThrow('closed');
  expect(onMessage).not.toHaveBeenCalled();
  expect(socket.closed).toBe(1);
});

test('open timeout, oversized frames, and send on a closed socket are explicit errors', async () => {
  jest.useFakeTimers();
  try {
    const socket = new FakeWebSocket('wss://example.com/ws/id');
    const transport = new WssTransport('wss://example.com/ws/id', () => socket as unknown as WebSocket);
    const opening = transport.open();
    const assertion = expect(opening).rejects.toThrow('WSS open timeout');
    await jest.advanceTimersByTimeAsync(12000);
    await assertion;
    await expect(transport.send(new Uint8Array(16 * 1024 * 1024 + 1))).rejects.toThrow(
      'frame too large'
    );
    await expect(transport.send(new Uint8Array([1]))).rejects.toThrow(
      'socket is not open'
    );
  } finally {
    jest.useRealTimers();
  }
});

test('a socket closing while draining rejects the blocked send', async () => {
  jest.useFakeTimers();
  try {
    const socket = new FakeWebSocket('wss://example.com/ws/relay');
    const transport = new WssTransport('wss://example.com/ws/relay', () => socket as unknown as WebSocket);
    const opening = transport.open();
    socket.openNow();
    await opening;
    socket.bufferedAmount = 2 * 1024 * 1024;
    const sending = transport.send(new Uint8Array([4]));
    socket.emitClose();
    await expect(sending).rejects.toThrow('socket closed while draining');
    expect(socket.sent).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});
