import sodium from 'libsodium-wrappers';
import type { KeyPair } from 'libsodium-wrappers';
import { ConfigStore } from './config';
import {
  SessionCipher,
  passwordForChallenge,
  passwordForHash,
} from './crypto';
import { ClipboardFormat, Message, PeerInfo } from './message';
import { ClipboardController } from './clipboard';
import {
  ConnType,
  IdPk,
  PunchHoleResponse_Failure,
  RendezvousMessage,
} from './rendezvous';
import { RustDeskSession, SessionTransport } from './session';
import { LocalCandidateHandler, WebRtcOfferer } from './webrtc_transport';
import {
  ANSWER_FINGERPRINT,
  FakePeerConnection,
  setFakeStats,
  testAnswerEndpoint,
} from './test_webrtc';
import { MemoryStorage } from './test_storage';
import { SessionRequest } from './types';

interface RecordedEvent {
  name: string;
  [key: string]: unknown;
}

class FakeTransport implements SessionTransport {
  onMessage: ((bytes: Uint8Array) => void) | null = null;
  onClose: (() => void) | null = null;
  sent: Uint8Array[] = [];
  opened = false;
  closed = false;
  constructor(public url: string) {}
  async open(): Promise<void> {
    this.opened = true;
  }
  async send(bytes: Uint8Array): Promise<void> {
    this.sent.push(new Uint8Array(bytes));
  }
  close(): void {
    this.closed = true;
  }
  emit(bytes: Uint8Array): void {
    this.onMessage?.(bytes);
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

class PeerReader {
  index = 0;
  constructor(private relay: FakeTransport, private cipher: SessionCipher) {}
  async next(): Promise<Message> {
    await waitUntil(() => this.relay.sent.length > this.index);
    const bytes = this.relay.sent[this.index++];
    return Message.decode(this.cipher.open(bytes));
  }
}

const encoder = new TextEncoder();
const peerId = '123456789';
const uuid = 'test-uuid-1';

interface Fixture {
  store: ConfigStore;
  events: RecordedEvent[];
  session: RustDeskSession;
  transports: FakeTransport[];
  serverKeys: KeyPair;
  peerSign: KeyPair;
  peerBox: KeyPair;
  keyBase64: string;
  relayResponse: RendezvousMessage;
  signedId: Message;
}

async function createFixture(
  configureStore?: (store: ConfigStore) => void,
  webRtcFactory?: (onLocalCandidate: LocalCandidateHandler) => Promise<WebRtcOfferer>
): Promise<Fixture> {
  await sodium.ready;
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  configureStore?.(store);
  const serverKeys = sodium.crypto_sign_keypair();
  const peerSign = sodium.crypto_sign_keypair();
  const peerBox = sodium.crypto_box_keypair();
  // The server compares `licence_key` byte-for-byte with its configured key,
  // which is canonical padded standard base64.
  const keyBase64 = Buffer.from(serverKeys.publicKey).toString('base64');
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'rd.example.com' })
  );
  store.set('option:local', JSON.stringify({ name: 'key', value: keyBase64 }));

  const registered = IdPk.encode(
    IdPk.fromPartial({ id: peerId, pk: peerSign.publicKey, kx_version: 0 })
  ).finish();
  const registeredSigned = sodium.crypto_sign(registered, serverKeys.privateKey);
  const relayResponse = RendezvousMessage.fromPartial({
    relay_response: {
      uuid,
      pk: registeredSigned,
      relay_server: 'rd.example.com:21117',
      version: '1.4.0',
    },
  });
  const signedContent = IdPk.encode(
    IdPk.fromPartial({ id: peerId, pk: peerBox.publicKey, kx_version: 1 })
  ).finish();
  const signedId = Message.fromPartial({
    signed_id: { id: sodium.crypto_sign(signedContent, peerSign.privateKey) },
  });

  const transports: FakeTransport[] = [];
  const events: RecordedEvent[] = [];
  const session = new RustDeskSession({
    store,
    events: {
      emit(name, payload) {
        events.push({ ...payload, name });
      },
    },
    transportFactory: (url) => {
      const transport = new FakeTransport(url);
      transports.push(transport);
      return transport;
    },
    webRtcFactory,
  });
  return {
    store,
    events,
    session,
    transports,
    serverKeys,
    peerSign,
    peerBox,
    keyBase64,
    relayResponse,
    signedId,
  };
}

interface Connected {
  reader: PeerReader;
  relay: FakeTransport;
  cipher: SessionCipher;
  idTransport: FakeTransport;
}

async function connect(
  fixture: Fixture,
  request: Omit<SessionRequest, 'peerId'>,
  options: { expectedKx?: number } = {}
): Promise<Connected> {
  const start = fixture.session.start({ ...request, peerId });
  await waitUntil(
    () => fixture.transports.length >= 1 && fixture.transports[0].sent.length >= 1
  );
  const idTransport = fixture.transports[0];
  const punch = RendezvousMessage.decode(idTransport.sent[0]);
  expect(punch.punch_hole_request).toMatchObject({
    id: peerId,
    force_relay: true,
    licence_key: fixture.keyBase64,
    conn_type:
      request.kind === 'file'
        ? ConnType.FILE_TRANSFER
        : request.kind === 'terminal'
        ? ConnType.TERMINAL
        : ConnType.DEFAULT_CONN,
  });
  idTransport.emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(
    () => fixture.transports.length >= 2 && fixture.transports[1].sent.length >= 1
  );
  const relay = fixture.transports[1];
  const requestRelay = RendezvousMessage.decode(relay.sent[0]);
  expect(requestRelay.request_relay).toMatchObject({
    uuid,
    licence_key: fixture.keyBase64,
  });
  relay.emit(Message.encode(fixture.signedId).finish());
  await waitUntil(() => relay.sent.length >= 2);
  const publicKeyMessage = Message.decode(relay.sent[1]);
  const publicKey = publicKeyMessage.public_key;
  expect(publicKey).toBeTruthy();
  const key = sodium.crypto_box_open_easy(
    publicKey!.symmetric_value,
    new Uint8Array(24),
    publicKey!.asymmetric_value,
    fixture.peerBox.privateKey
  );
  let cipher: SessionCipher;
  if ((publicKey!.kx_version ?? 0) === 0) {
    cipher = await SessionCipher.create(key);
  } else {
    cipher = await SessionCipher.createSplit(key, false, {
      initiatorPk: publicKey!.asymmetric_value,
      responderPk: fixture.peerBox.publicKey,
      advertised: options.expectedKx ?? 1,
      picked: publicKey!.kx_version,
    });
  }
  await start;
  expect(fixture.session.state).toBe('authenticating');
  const reader = new PeerReader(relay, cipher);
  reader.index = relay.sent.length;
  return { reader, relay, cipher, idTransport };
}

async function peerSend(connected: Connected, message: any): Promise<void> {
  connected.relay.emit(
    connected.cipher.seal(Message.encode(Message.fromPartial(message)).finish())
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function twoDisplays(): PeerInfo {
  return PeerInfo.fromPartial({
    username: 'alice',
    hostname: 'workstation',
    platform: 'Windows',
    current_display: 0,
    version: '1.4.0',
    displays: [
      { x: 0, y: 0, width: 1920, height: 1080, name: 'Display 1', scale: 1 },
      { x: 1920, y: 0, width: 2560, height: 1440, name: 'Display 2', scale: 1.25 },
    ],
    features: { privacy_mode: false },
    resolutions: { resolutions: [{ width: 1920, height: 1080 }] },
  });
}

test('web session always requests relay and never attempts punch-hole transport', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  expect(fixture.transports).toHaveLength(2);
  expect(fixture.transports[0].url).toBe('wss://rd.example.com/ws/id');
  expect(fixture.transports[1].url).toBe('wss://rd.example.com/ws/relay');
  const punch = RendezvousMessage.decode(fixture.transports[0].sent[0]);
  expect(punch.punch_hole_request?.force_relay).toBe(true);
  expect(punch.punch_hole_request?.nat_type).toBe(2);
  expect(punch.punch_hole_request?.version).toBe('1.4.0');
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(connected.relay.sent).toHaveLength(2);
  expect(fixture.session.state).toBe('authenticating');
});

test('offline peer and close-while-connecting are explicit errors', async () => {
  const offline = await createFixture();
  const starting = offline.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(() => offline.transports.length === 1 && offline.transports[0].sent.length === 1);
  offline.transports[0].emit(
    RendezvousMessage.encode(
      RendezvousMessage.fromPartial({
        punch_hole_response: { failure: PunchHoleResponse_Failure.OFFLINE },
      })
    ).finish()
  );
  await expect(starting).rejects.toThrow('Remote desktop is offline');
  expect(offline.session.state).toBe('error');
  expect(offline.events[offline.events.length - 1]).toMatchObject({
    name: 'msgbox',
    type: 'error',
    title: 'Connection Error',
    text: 'Remote desktop is offline',
  });

  const closing = await createFixture();
  const pending = closing.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(() => closing.transports.length === 1 && closing.transports[0].sent.length === 1);
  closing.session.close();
  await expect(pending).rejects.toThrow('stale session');
  expect(closing.session.state).toBe('closed');
});

test('hash triggers salted password login request with only VP9/VP8 declared', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: 'correct horse',
    loginMethod: '',
  });
  await peerSend(connected, { hash: { salt: 'salt', challenge: 'challenge' } });
  const login = await connected.reader.next();
  const expected = passwordForChallenge(
    passwordForHash('correct horse', encoder.encode('salt')),
    encoder.encode('challenge')
  );
  expect(login.login_request?.password).toEqual(expected);
  expect(login.login_request?.username).toBe(peerId);
  expect(login.login_request?.video_ack_required).toBe(false);
  expect(login.login_request?.option?.supported_decoding).toMatchObject({
    ability_vp9: 1,
    ability_vp8: 1,
    ability_h264: 0,
    ability_h265: 0,
    ability_av1: 0,
  });
  await peerSend(connected, { login_response: { error: 'Wrong Password' } });
  await waitUntil(() =>
    fixture.events.some((event) => event.name === 'msgbox' && event.type === 're-input-password')
  );
  expect(fixture.store.get('option:peer', 'password')).toBe('');
  fixture.session.login('another password');
  const retry = await connected.reader.next();
  expect(retry.login_request?.password).toEqual(
    passwordForChallenge(
      passwordForHash('another password', encoder.encode('salt')),
      encoder.encode('challenge')
    )
  );
  expect(retry.login_request?.password).not.toEqual(expected);
});

test('peer_info is emitted only after successful login and exposes display metadata', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.events.some((event) => event.name === 'peer_info'));
  expect(fixture.session.state).toBe('ready');
  const peerInfoEvent = fixture.events.find((event) => event.name === 'peer_info')!;
  expect(peerInfoEvent.username).toBe('alice');
  expect(peerInfoEvent.platform).toBe('Windows');
  expect(peerInfoEvent.features).toBe(
    JSON.stringify({ privacy_mode: false, terminal: false })
  );
  const displays = JSON.parse(String(peerInfoEvent.displays));
  expect(displays).toHaveLength(2);
  expect(displays[0]).toMatchObject({ width: 1920, height: 1080, cursor_embedded: 0 });
  expect(displays[1]).toMatchObject({ width: 2560, height: 1440, scaled_width: 2048 });
  expect(peerInfoEvent.current_display).toBe('0');
  expect(fixture.session.handle('platform')).toBe('Windows');
});

test('display switching resets old video/input generation and sends capture messages', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');
  const input = (fixture.session as any).input;
  const video = (fixture.session as any).video;
  const oldLayout = input.getLayout();
  const resetSpy = jest.spyOn(video, 'reset');
  fixture.session.handle('switch_display', JSON.stringify({ value: [1], isDesktop: true }));
  expect(resetSpy).toHaveBeenCalled();
  const switched = await connected.reader.next();
  expect(switched.misc?.switch_display).toMatchObject({ display: 1, width: 0, height: 0 });
  const captured = await connected.reader.next();
  expect(captured.misc?.capture_displays?.set).toEqual([1]);
  const layout = input.getLayout();
  expect(layout).toMatchObject({ display: 1, width: 2560, height: 1440 });
  expect(layout.generation).toBeGreaterThan(oldLayout.generation);
  expect(() =>
    input.mapClientPoint({ x: 1, y: 1, generation: oldLayout.generation })
  ).toThrow('stale display');
  expect(() => fixture.session.switchDisplay(new Int32Array([0, 1]))).toThrow(
    'invalid display'
  );
});

test('old kx peers use the single-key cipher path', async () => {
  const fixture = await createFixture();
  const oldPeerSign = sodium.crypto_sign_keypair();
  const oldPeerBox = sodium.crypto_box_keypair();
  const registered = IdPk.encode(
    IdPk.fromPartial({ id: peerId, pk: oldPeerSign.publicKey, kx_version: 0 })
  ).finish();
  fixture.relayResponse = RendezvousMessage.fromPartial({
    relay_response: {
      uuid,
      pk: sodium.crypto_sign(registered, fixture.serverKeys.privateKey),
      relay_server: 'rd.example.com:21117',
      version: '1.2.3',
    },
  });
  const content = IdPk.encode(
    IdPk.fromPartial({ id: peerId, pk: oldPeerBox.publicKey, kx_version: 0 })
  ).finish();
  fixture.signedId = Message.fromPartial({
    signed_id: { id: sodium.crypto_sign(content, oldPeerSign.privateKey) },
  });
  // The helper creates peerBox with kx 1; recreate the transport using oldPeerBox.
  await sodium.ready;
  const start = fixture.session.start({
    peerId,
    kind: 'desktop',
    password: 'pw',
    loginMethod: '',
  });
  await waitUntil(() => fixture.transports.length === 1 && fixture.transports[0].sent.length === 1);
  fixture.transports[0].emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(() => fixture.transports.length === 2 && fixture.transports[1].sent.length === 1);
  fixture.transports[1].emit(Message.encode(fixture.signedId).finish());
  await waitUntil(() => fixture.transports[1].sent.length >= 2);
  const publicKey = Message.decode(fixture.transports[1].sent[1]).public_key!;
  expect(publicKey.kx_version).toBe(0);
  const key = sodium.crypto_box_open_easy(
    publicKey.symmetric_value,
    new Uint8Array(24),
    publicKey.asymmetric_value,
    oldPeerBox.privateKey
  );
  await start;
  const cipher = await SessionCipher.create(key);
  fixture.transports[1].emit(cipher.seal(Message.encode(Message.fromPartial({ hash: { salt: 's', challenge: 'c' } })).finish()));
  await waitUntil(() => fixture.transports[1].sent.length >= 3);
  const login = Message.decode(cipher.open(fixture.transports[1].sent[2]));
  expect(login.login_request).toBeTruthy();
});

test('in-memory conn token is reused locally and never sent to the rendezvous server', async () => {
  const fixture = await createFixture();
  const tokenPassword = new Uint8Array(32).fill(5);
  const token = JSON.stringify({
    password: Array.from(tokenPassword),
    password_source: 'Undefined',
    session_id: 4242,
  });
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
    connToken: token,
  });
  const punch = RendezvousMessage.decode(fixture.transports[0].sent[0]);
  expect(punch.punch_hole_request?.token).toBe('');
  await peerSend(connected, { hash: { salt: 'salt', challenge: 'challenge' } });
  const login = await connected.reader.next();
  expect(login.login_request?.session_id).toBe(4242);
  expect(login.login_request?.password).toEqual(
    passwordForChallenge(tokenPassword, encoder.encode('challenge'))
  );
  const minted = JSON.parse(fixture.session.getCommon('conn_token'));
  expect(minted.session_id).toBe(4242);
  expect(new Uint8Array(minted.password)).toEqual(tokenPassword);

  await peerSend(connected, { login_response: { error: 'Wrong Password' } });
  await waitUntil(() =>
    fixture.events.some(
      (event) => event.name === 'msgbox' && event.type === 're-input-password'
    )
  );
  expect(fixture.session.getCommon('conn_token')).toBe('');
});


test('multi_clipboards accepts text and image entries through the clipboard controller', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  const writeText = jest.fn(async (_text: string) => {});
  const write = jest.fn(async (_items: unknown[]) => {});
  const controller = new ClipboardController({
    clipboard: { writeText, readText: jest.fn(async () => ''), write },
    createClipboardItem: (data) => ({
      types: Object.keys(data),
      getType: async (type: string) => data[type],
    }),
    sendClipboard: jest.fn(),
  });
  (fixture.session as any).clipboard = controller;
  await peerSend(connected, {
    multi_clipboards: {
      clipboards: [
        { format: ClipboardFormat.Html, content: encoder.encode('<b>ignored</b>'), compress: false },
        { format: ClipboardFormat.Text, content: encoder.encode('远程剪贴板'), compress: false },
      ],
    },
  });
  await waitUntil(() => writeText.mock.calls.length === 1);
  expect(writeText).toHaveBeenCalledWith('远程剪贴板');
  expect(controller.pendingText).toBe('');
  await peerSend(connected, {
    multi_clipboards: {
      clipboards: [
        { format: ClipboardFormat.ImagePng, content: new Uint8Array([1, 2, 3]), compress: false },
      ],
    },
  });
  await waitUntil(() => write.mock.calls.length === 1);
  expect(write.mock.calls[0][0][0]).toMatchObject({ types: ['image/png'] });
  expect(controller.pendingImagePng).toBeUndefined();
});

test('web paste shortcut syncs the local clipboard before replaying the held modifiers', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  fixture.store.set(
    'option:session',
    JSON.stringify({ name: 'keyboard_mode', value: 'map' })
  );
  const sendLocal = jest.fn(async () => true);
  (fixture.session as any).clipboard = {
    sendLocal,
    state: { pending: false, reason: '' },
  };
  fixture.session.handle(
    'clipboard_paste_local',
    JSON.stringify({ ctrl: 'true', shift: 'false', command: 'false' })
  );
  const events = [];
  for (let i = 0; i < 4; i++) events.push((await connected.reader.next()).key_event);
  expect(sendLocal).toHaveBeenCalledTimes(1);
  expect(events.map((event) => [event?.down, event?.chr, event?.mode])).toEqual([
    [true, 0x1d, 1],
    [true, 0x2f, 1],
    [false, 0x2f, 1],
    [false, 0x1d, 1],
  ]);
});

test('leaving view-only sends BoolOption.No and restores remembered toggles', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');

  fixture.session.handle('option:toggle', 'view-only');
  let message = await connected.reader.next();
  expect(message.misc?.option).toMatchObject({
    disable_keyboard: 2,
    disable_clipboard: 2,
    show_remote_cursor: 2,
    enable_file_transfer: 1,
    lock_after_session_end: 1,
  });

  for (const name of [
    'disable-clipboard',
    'show-remote-cursor',
    'enable-file-copy-paste',
    'lock-after-session-end',
  ]) {
    fixture.session.handle('option:toggle', name);
    await connected.reader.next();
  }

  fixture.session.handle('option:toggle', 'view-only');
  message = await connected.reader.next();
  expect(message.misc?.option).toMatchObject({
    disable_keyboard: 1,
    disable_clipboard: 2,
    show_remote_cursor: 2,
    enable_file_transfer: 2,
    lock_after_session_end: 2,
  });
});

test('terminal sessions reject peers without terminal support instead of sending open actions', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'terminal',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, {
    login_response: {
      peer_info: {
        ...twoDisplays(),
        version: '1.2.3',
        features: { privacy_mode: false, terminal: false },
      },
    },
  });
  await waitUntil(() => fixture.events.some((event) => event.name === 'msgbox'));
  expect(fixture.events.find((event) => event.name === 'msgbox')).toMatchObject({
    name: 'msgbox',
    type: 'error',
    title: 'Remote terminal not supported',
    text: 'Remote terminal is not supported by the remote side. Please upgrade to version 1.4.1 or higher.',
  });
  expect(fixture.session.state).toBe('closed');
  expect((fixture.session as any).terminal.active.size).toBe(0);
});

test('newer peers that omit terminal support report a capability error', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'terminal',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, {
    login_response: {
      peer_info: {
        ...twoDisplays(),
        version: '1.4.5',
        features: { privacy_mode: false, terminal: false },
      },
    },
  });
  await waitUntil(() => fixture.events.some((event) => event.name === 'msgbox'));
  expect(fixture.events.find((event) => event.name === 'msgbox')).toMatchObject({
    name: 'msgbox',
    type: 'error',
    title: 'Remote terminal not supported',
    text: 'Remote terminal is not supported by the remote side.',
  });
  expect(fixture.session.state).toBe('closed');
});


test('terminal peer login errors stay visible instead of becoming Connection closed', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: 'pw',
    loginMethod: '',
  });
  await peerSend(connected, { hash: { salt: 'salt', challenge: 'challenge' } });
  await connected.reader.next();
  await peerSend(connected, {
    login_response: { error: 'Someone turns on privacy mode, exit' },
  });
  connected.relay.onClose?.();
  await waitUntil(() =>
    fixture.events.some(
      (event) =>
        event.name === 'msgbox' &&
        event.type === 'error' &&
        event.text === 'Someone turns on privacy mode, exit'
    )
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fixture.session.state).toBe('error');
  const errors = fixture.events.filter(
    (event) => event.name === 'msgbox' && event.type === 'error'
  );
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({
    title: 'Login Error',
    text: 'Someone turns on privacy mode, exit',
  });
  expect(
    fixture.events.some(
      (event) => event.name === 'msgbox' && event.text === 'Connection closed'
    )
  ).toBe(false);
});


test('flutter key events carry explicit key-up so releases are not repeated key-downs', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  fixture.session.handle(
    'flutter_key_event',
    JSON.stringify({ name: 'a', usb_hid: 0x04, lock_modes: 0, down: 'true' })
  );
  const down = await connected.reader.next();
  expect(down.key_event).toMatchObject({ down: true, chr: 0x1e, mode: 1 });
  // Older Dart bridges omitted `down` for the release; it must still be an up.
  fixture.session.handle(
    'flutter_key_event',
    JSON.stringify({ name: 'a', usb_hid: 0x04, lock_modes: 0 })
  );
  const up = await connected.reader.next();
  expect(!!up.key_event?.down).toBe(false);
  expect(up.key_event?.chr).toBe(0x1e);
});


test('remembered login stores peer info and the salted password hash locally', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, { hash: { salt: 'salt', challenge: 'challenge' } });
  await waitUntil(() => fixture.events.some((event) => event.type === 'input-password'));
  expect(fixture.session.handle('remember')).toBe(false);
  fixture.session.handle(
    'login',
    JSON.stringify({ password: 'secret', os_username: '', os_password: '', remember: true })
  );
  const login = await connected.reader.next();
  const expectedHash = passwordForHash('secret', encoder.encode('salt'));
  expect(login.login_request?.password).toEqual(
    passwordForChallenge(expectedHash, encoder.encode('challenge'))
  );
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');

  const stored = fixture.store.peers.get(peerId)!;
  expect(stored).toMatchObject({
    username: 'alice',
    hostname: 'workstation',
    platform: 'Windows',
  });
  expect(fixture.store.peers.hasPassword(peerId)).toBe(true);
  expect(fixture.store.peers.getPasswordHash(peerId)).toEqual(expectedHash);
  expect(fixture.store.peers.recentPeers()).toEqual([
    expect.objectContaining({
      id: peerId,
      username: 'alice',
      hostname: 'workstation',
      platform: 'Windows',
      hash: Buffer.from(expectedHash).toString('base64'),
    }),
  ]);
});

test('a saved password logs in automatically without a password prompt', async () => {
  const fixture = await createFixture();
  const savedHash = passwordForHash('saved', encoder.encode('salt'));
  fixture.store.peers.setPasswordHash(peerId, savedHash);
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  expect(fixture.session.handle('remember')).toBe(true);
  await peerSend(connected, { hash: { salt: 'salt', challenge: 'challenge' } });
  const login = await connected.reader.next();
  expect(login.login_request?.password).toEqual(
    passwordForChallenge(savedHash, encoder.encode('challenge'))
  );
  expect(fixture.events.some((event) => event.type === 'input-password')).toBe(false);
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');
  expect(fixture.store.peers.get(peerId)).toMatchObject({
    username: 'alice',
    hostname: 'workstation',
    platform: 'Windows',
  });
  expect(fixture.store.peers.getPasswordHash(peerId)).toEqual(savedHash);
});


test('Web quality monitor reports connection transport, latency and live stats', async () => {
  const fixture = await createFixture();
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');
  expect(fixture.events.find((event) => event.name === 'connection_ready')).toMatchObject({
    secure: 'true',
    direct: 'false',
    stream_type: 'WebSocket',
  });
  expect(
    fixture.session.handle('option:toggle', 'show-quality-monitor')
  ).toBe(true);
  await peerSend(connected, {
    test_delay: { from_client: false, last_delay: 23, target_bitrate: 1500 },
  });
  await waitUntil(() =>
    fixture.events.some(
      (event) => event.name === 'update_quality_status' && event.delay === '23'
    )
  );
  expect(
    fixture.events.find(
      (event) => event.name === 'update_quality_status' && event.delay === '23'
    )
  ).toMatchObject({ delay: '23', target_bitrate: '1500' });

  let echo: any;
  for (let i = 0; i < 8 && !echo?.test_delay; i++) {
    echo = await connected.reader.next();
  }
  expect(echo?.test_delay).toMatchObject({
    from_client: false,
    last_delay: 23,
    target_bitrate: 1500,
  });

  await waitUntil(
    () =>
      fixture.events.some(
        (event) =>
          event.name === 'update_quality_status' &&
          typeof event.speed === 'string'
      ),
    2500
  );
  const live = fixture.events
    .filter(
      (event) =>
        event.name === 'update_quality_status' &&
        typeof event.speed === 'string'
    )
    .at(-1)!;
  expect(live.speed).toMatch(/^\d+\.\d{2}kB\/s$/);
  expect(() => JSON.parse(String(live.fps))).not.toThrow();
  fixture.session.handle('option:toggle', 'show-quality-monitor');
  fixture.session.close();
});


test('saved Show quality monitor default enables monitoring for a new Web session', async () => {
  const fixture = await createFixture((store) => {
    store.set(
      'option:user:default',
      JSON.stringify({ name: 'show_quality_monitor', value: 'Y' })
    );
  });
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  expect(fixture.session.handle('get_option_toggle', 'show-quality-monitor')).toBe(
    true
  );
  await peerSend(connected, { login_response: { peer_info: twoDisplays() } });
  await waitUntil(() => fixture.session.state === 'ready');
  await peerSend(connected, {
    test_delay: { from_client: false, last_delay: 12, target_bitrate: 1800 },
  });
  await waitUntil(() =>
    fixture.events.some(
      (event) => event.name === 'update_quality_status' && event.delay === '12'
    )
  );
  expect(
    fixture.events.find(
      (event) => event.name === 'update_quality_status' && event.delay === '12'
    )
  ).toMatchObject({ delay: '12', target_bitrate: '1800' });
  fixture.session.close();
});

function signedPeerMessage(fixture: Fixture, fingerprint: string): Message {
  const content = IdPk.encode(
    IdPk.fromPartial({
      id: peerId,
      pk: fixture.peerBox.publicKey,
      kx_version: 0,
      dtls_fingerprint: fingerprint,
    })
  ).finish();
  return Message.fromPartial({
    signed_id: { id: sodium.crypto_sign(content, fixture.peerSign.privateKey) },
  });
}

async function startDirect(
  fixture: Fixture,
  peer: FakePeerConnection,
  kind: SessionRequest['kind'] = 'desktop',
  fingerprint = ANSWER_FINGERPRINT
): Promise<void> {
  fixture.relayResponse.relay_response!.webrtc_sdp_answer =
    testAnswerEndpoint(fingerprint);
  setFakeStats(peer, 'host');
  const starting = fixture.session.start({
    peerId,
    kind,
    password: 'correct horse',
    loginMethod: '',
  });
  await waitUntil(
    () => fixture.transports.length === 1 && fixture.transports[0].sent.length === 1
  );
  fixture.transports[0].emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(
    () =>
      peer.remoteDescription !== undefined &&
      fixture.transports.length >= 2 &&
      fixture.transports[1].sent.length >= 1
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  peer.channel.openNow();
  peer.channel.emitRustDeskMessage(
    Message.encode(signedPeerMessage(fixture, fingerprint)).finish()
  );
  await starting;
}

test('empty WebRTC answer preserves the existing WSS handshake', async () => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  const connected = await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  const punch = RendezvousMessage.decode(fixture.transports[0].sent[0]);
  expect(punch.punch_hole_request?.force_relay).toBe(true);
  expect(punch.punch_hole_request?.webrtc_sdp_offer).toContain('webrtc://');
  expect(connected.relay.url).toBe('wss://rd.example.com/ws/relay');
  expect(
    fixture.events.find((event) => event.name === 'connection_ready')
  ).toMatchObject({ direct: 'false', stream_type: 'WebSocket' });
  expect(peer.closeCount).toBe(1);
});

test('explicit forceRelay sends no offer and creates no peer connection', async () => {
  const factory = jest.fn();
  const fixture = await createFixture(undefined, factory);
  await connect(fixture, {
    kind: 'desktop',
    password: '',
    loginMethod: '',
    forceRelay: true,
  });
  const punch = RendezvousMessage.decode(fixture.transports[0].sent[0]);
  expect(punch.punch_hole_request?.webrtc_sdp_offer).toBe('');
  expect(factory).not.toHaveBeenCalled();
});

test('direct WebRTC reports its pair and sends subsequent login messages without secretbox', async () => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  await startDirect(fixture, peer);
  expect(
    fixture.events.find((event) => event.name === 'connection_ready')
  ).toMatchObject({ secure: 'true', direct: 'true', stream_type: 'WebRTC' });
  expect(fixture.transports[1].closed).toBe(true);
  expect(peer.channel.sent).toHaveLength(1);
  const publicKeyFrame = peer.channel.sent[0];
  const publicKey = Message.decode(publicKeyFrame.slice(1));
  expect(publicKey.public_key?.kx_version).toBe(0);
  peer.channel.emitRustDeskMessage(
    Message.encode(Message.fromPartial({ hash: { salt: 'salt', challenge: 'challenge' } })).finish()
  );
  await waitUntil(() => peer.channel.sent.length >= 2);
  const login = Message.decode(peer.channel.sent[1].slice(1));
  expect(login.login_request).toBeTruthy();
});

test('candidates before the answer are filtered by session key and capped at 64', async () => {
  const peer = new FakePeerConnection();
  let offerer: WebRtcOfferer | undefined;
  const fixture = await createFixture(undefined, async (onLocalCandidate) => {
    offerer = await WebRtcOfferer.create({
      peerConnection: peer as unknown as RTCPeerConnection,
      onLocalCandidate,
    });
    return offerer;
  });
  fixture.relayResponse.relay_response!.webrtc_sdp_answer = testAnswerEndpoint();
  const starting = fixture.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(
    () =>
      fixture.transports.length === 1 &&
      fixture.transports[0].sent.length === 1 &&
      offerer !== undefined
  );
  const idTransport = fixture.transports[0];
  idTransport.emit(
    RendezvousMessage.encode(
      RendezvousMessage.fromPartial({
        ice_candidate: { id: peerId, session_key: 'wrong-key', candidate: 'not-json' },
      })
    ).finish()
  );
  for (let i = 0; i < 65; i++) {
    idTransport.emit(
      RendezvousMessage.encode(
        RendezvousMessage.fromPartial({
          ice_candidate: {
            id: peerId,
            session_key: offerer!.sessionKey,
            candidate: JSON.stringify({
              candidate: `candidate:${i}`,
              sdpMid: '0',
              sdpMLineIndex: 0,
            }),
          },
        })
      ).finish()
    );
  }
  idTransport.emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(() => peer.candidates.length === 64);
  expect(peer.candidates[0].candidate).toBe('candidate:1');
  expect(peer.candidates[63].candidate).toBe('candidate:64');
  const stale = expect(starting).rejects.toThrow('stale session');
  fixture.session.close();
  await stale;
});

test.each([
  ['desktop', ConnType.DEFAULT_CONN],
  ['file', ConnType.FILE_TRANSFER],
  ['terminal', ConnType.TERMINAL],
] as const)('%s sessions carry their connection type over WebRTC', async (kind, expected) => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  await startDirect(fixture, peer, kind);
  const punch = RendezvousMessage.decode(fixture.transports[0].sent[0]);
  expect(punch.punch_hole_request?.conn_type).toBe(expected);
  expect(punch.punch_hole_request?.webrtc_sdp_offer).toContain('webrtc://');
});

test('fingerprint failure starts one fresh relay-only rendezvous', async () => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  fixture.relayResponse.relay_response!.webrtc_sdp_answer = testAnswerEndpoint();
  setFakeStats(peer, 'host');
  const starting = fixture.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(
    () => fixture.transports.length === 1 && fixture.transports[0].sent.length === 1
  );
  fixture.transports[0].emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(
    () =>
      peer.remoteDescription !== undefined &&
      fixture.transports.length >= 2 &&
      fixture.transports[1].sent.length >= 1
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  peer.channel.openNow();
  const wrong =
    'sha-256 AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA';
  peer.channel.emitRustDeskMessage(
    Message.encode(signedPeerMessage(fixture, wrong)).finish()
  );
  await waitUntil(
    () => fixture.transports.length >= 3 && fixture.transports[2].sent.length >= 1
  );
  const retryPunch = RendezvousMessage.decode(fixture.transports[2].sent[0]);
  expect(retryPunch.punch_hole_request?.webrtc_sdp_offer).toBe('');
  fixture.transports[2].emit(
    RendezvousMessage.encode(
      RendezvousMessage.fromPartial({
        relay_response: {
          ...fixture.relayResponse.relay_response!,
          uuid: 'fresh-relay-uuid',
          webrtc_sdp_answer: '',
        },
      })
    ).finish()
  );
  await waitUntil(
    () => fixture.transports.length >= 4 && fixture.transports[3].sent.length >= 1
  );
  const relay = fixture.transports[3];
  relay.emit(Message.encode(fixture.signedId).finish());
  await starting;
  expect(
    fixture.events.filter((event) => event.name === 'connection_ready')
  ).toHaveLength(1);
  expect(
    fixture.events.find((event) => event.name === 'connection_ready')
  ).toMatchObject({ direct: 'false', stream_type: 'WebSocket' });
});

test('TURN WebRTC does not displace a ready WSS transport', async () => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  fixture.relayResponse.relay_response!.webrtc_sdp_answer = testAnswerEndpoint();
  setFakeStats(peer, 'relay');
  const starting = fixture.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(
    () => fixture.transports.length === 1 && fixture.transports[0].sent.length === 1
  );
  fixture.transports[0].emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(
    () =>
      peer.remoteDescription !== undefined &&
      fixture.transports.length >= 2 &&
      fixture.transports[1].sent.length >= 1
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.transports[1].emit(Message.encode(fixture.signedId).finish());
  peer.channel.openNow();
  await starting;
  expect(
    fixture.events.find((event) => event.name === 'connection_ready')
  ).toMatchObject({ direct: 'false', stream_type: 'WebSocket' });
  expect(peer.closeCount).toBe(1);
});

test('TURN WebRTC is reported as relayed when WSS is unavailable', async () => {
  const peer = new FakePeerConnection();
  const fixture = await createFixture(undefined, () =>
    WebRtcOfferer.create({ peerConnection: peer as unknown as RTCPeerConnection })
  );
  fixture.relayResponse.relay_response!.webrtc_sdp_answer = testAnswerEndpoint();
  setFakeStats(peer, 'relay');
  const starting = fixture.session.start({
    peerId,
    kind: 'desktop',
    password: '',
    loginMethod: '',
  });
  await waitUntil(
    () => fixture.transports.length === 1 && fixture.transports[0].sent.length === 1
  );
  fixture.transports[0].emit(RendezvousMessage.encode(fixture.relayResponse).finish());
  await waitUntil(
    () =>
      peer.remoteDescription !== undefined &&
      fixture.transports.length >= 2 &&
      fixture.transports[1].sent.length >= 1
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.transports[1].onClose?.();
  peer.channel.openNow();
  peer.channel.emitRustDeskMessage(
    Message.encode(signedPeerMessage(fixture, ANSWER_FINGERPRINT)).finish()
  );
  await starting;
  expect(
    fixture.events.find((event) => event.name === 'connection_ready')
  ).toMatchObject({ direct: 'false', stream_type: 'WebRTC' });
  expect(
    fixture.events.filter((event) => event.name === 'msgbox' && event.type === 'error')
  ).toHaveLength(0);
});
