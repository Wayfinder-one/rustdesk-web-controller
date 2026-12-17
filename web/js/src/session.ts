import { ConfigStore, serverEndpoints } from './config';
import {
  SessionCipher,
  createSymmetricKeyMsg,
  passwordForChallenge,
  passwordForHash,
  serverPublicKeyFromBase64,
  verifySignedId,
  VerifiedIdPk,
} from './crypto';
import {
  ClipboardFormat,
  ControlKey,
  ImageQuality,
  KeyboardMode,
  LoginRequest,
  Message,
  OptionMessage,
  PeerInfo,
  TerminalResponse,
} from './message';
import type { DeepPartial } from './message';
import {
  ConnType,
  NatType,
  PunchHoleResponse_Failure,
  RendezvousMessage,
} from './rendezvous';
import { WssTransport } from './transport';
import { WEB_CLIENT_VERSION } from './runtime';
import { ClipboardController, ClipboardPayload } from './clipboard';
import { BrowserFilePicker, BrowserFileSink } from './browser_files';
import { FileTransferSession, UploadSource } from './file_transfer';
import { InputController } from './input';
import { TerminalController } from './terminal';
import { QualityStats } from './quality_stats';
import {
  LocalCandidateHandler,
  WebRtcOfferer,
  canonicalDtlsFingerprint,
} from './webrtc_transport';
import { VideoPipeline } from './video';
import {
  SessionEventSink,
  SessionRequest,
  SessionState,
  TransferRequest,
  WebKeyEvent,
  versionToNumber,
} from './types';

const CONNECT_TIMEOUT_MS = 15000;
const MAX_DISPLAYS = 64;

export interface SessionTransport {
  onMessage: ((bytes: Uint8Array) => void) | null;
  onClose: (() => void) | null;
  open(): Promise<void>;
  send(bytes: Uint8Array): Promise<void>;
  close(): void;
}

export interface SessionDeps {
  store: ConfigStore;
  events: SessionEventSink;
  transportFactory?: (url: string) => SessionTransport;
  webRtcFactory?: (onLocalCandidate: LocalCandidateHandler) => Promise<WebRtcOfferer>;
  video?: VideoPipeline;
  input?: InputController;
  clipboard?: ClipboardController;
  files?: FileTransferSession;
  terminal?: TerminalController;
  picker?: BrowserFilePicker;
  browserSink?: BrowserFileSink;
}

class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<{
    resolve: (value: T) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];
  private closedError?: Error;

  push(item: T): void {
    if (this.closedError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(item);
    } else {
      if (this.items.length > 1024) this.items.splice(0, this.items.length - 1024);
      this.items.push(item);
    }
  }

  next(timeoutMs?: number): Promise<T> {
    if (this.items.length > 0) return Promise.resolve(this.items.shift() as T);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise<T>((resolve, reject) => {
      const waiter: {
        resolve: (value: T) => void;
        reject: (error: Error) => void;
        timer?: ReturnType<typeof setTimeout>;
      } = { resolve, reject };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error('timeout'));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  close(error: Error = new Error('closed')): void {
    if (this.closedError) return;
    this.closedError = error;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

function parseJson(value: unknown): any {
  if (typeof value !== 'string') return value ?? {};
  try {
    return JSON.parse(value);
  } catch (_) {
    return {};
  }
}

function boolValue(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function intValue(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connTypeFor(kind: SessionRequest['kind']): ConnType {
  if (kind === 'file') return ConnType.FILE_TRANSFER;
  if (kind === 'terminal') return ConnType.TERMINAL;
  return ConnType.DEFAULT_CONN;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function outcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true, value }) as Outcome<T>,
    (error) => ({ ok: false, error }) as Outcome<T>
  );
}

async function within<T>(
  promise: Promise<Outcome<T>>,
  ms: number
): Promise<Outcome<T> | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  const result = await Promise.race([promise, expired]);
  if (timer) clearTimeout(timer);
  return result;
}

interface TransportSelection {
  transport: SessionTransport;
  queue: AsyncQueue<Uint8Array>;
  first?: Uint8Array;
  webRtc?: WebRtcOfferer;
  direct: boolean;
}

function displayEntryJson(display: PeerInfo['displays'][number]): Record<string, unknown> {
  const original = display.original_resolution;
  const entry: Record<string, unknown> = {
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    name: display.name,
    online: display.online,
    cursor_embedded: display.cursor_embedded ? 1 : 0,
    original_width: original?.width ?? display.width,
    original_height: original?.height ?? display.height,
  };
  if (display.scale > 0) {
    entry.scaled_width = Math.round(display.width / display.scale);
  }
  return entry;
}

interface ParsedConnToken {
  passwordHash?: Uint8Array;
  sessionId?: string;
}

/**
 * An in-memory connection token carries the salted password hash and session
 * id between tabs of the same page lifetime (matching the native `ConnToken`).
 * It is never persisted or sent to the rendezvous/relay servers.
 */
function parseConnToken(raw: string | undefined): ParsedConnToken {
  if (!raw) return {};
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    return {};
  }
  if (!data || typeof data !== 'object') return {};
  const result: ParsedConnToken = {};
  if (Array.isArray(data.password) && data.password.length > 0) {
    const bytes = new Uint8Array(data.password.length);
    let valid = true;
    for (let i = 0; i < data.password.length; i++) {
      const byte = data.password[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
        valid = false;
        break;
      }
      bytes[i] = byte;
    }
    if (valid && bytes.length > 0) result.passwordHash = bytes;
  }
  const sid = data.session_id;
  if (
    (typeof sid === 'number' && Number.isFinite(sid) && sid > 0) ||
    (typeof sid === 'string' && /^[0-9]+$/.test(sid) && sid !== '0')
  ) {
    result.sessionId = String(sid);
  }
  return result;
}

export class RustDeskSession {
  state: SessionState = 'idle';
  private generation = 0;
  private displayGeneration = 0;
  private request?: SessionRequest;
  private peerInfo?: PeerInfo;
  private displays = new Map<number, PeerInfo['displays'][number]>();
  private currentDisplay = 0;
  private relay?: SessionTransport;
  private idTransport?: SessionTransport;
  private queue?: AsyncQueue<Uint8Array>;
  private cipher?: SessionCipher;
  private hash?: { salt: Uint8Array; challenge: Uint8Array };
  private passwordHash?: Uint8Array;
  private verifiedPeer?: VerifiedIdPk;
  private toggles = new Map<string, boolean>();
  private permissions = new Map<string, boolean>();
  private common = new Map<string, string>();
  private connectionSessionId = '';
  private video: VideoPipeline;
  private input: InputController;
  private clipboard: ClipboardController;
  private files: FileTransferSession;
  private terminal: TerminalController;
  private picker: BrowserFilePicker;
  private outbound: Promise<void> = Promise.resolve();
  private videoFailureReported = false;
  private overrides = new Map<string, unknown>();
  private lastImageQuality = 'balanced';
  private lastCustomQuality = 50;
  private remember = false;
  private savedPasswordTried = false;
  private lastCustomFps = 30;
  private readonly quality: QualityStats;
  private webRtc?: WebRtcOfferer;
  private webRtcSelected = false;
  private readonly candidateResends = new Set<ReturnType<typeof setTimeout>>();

  constructor(private deps: SessionDeps) {
    if (deps.store.get('option:user:default', 'show_quality_monitor') === 'Y') {
      this.toggles.set('show-quality-monitor', true);
    }
    this.quality = new QualityStats({
      emit: (fields) => this.emit('update_quality_status', { ...fields }),
    });
    this.video =
      deps.video ??
      new VideoPipeline({
        requestKeyframe: (display) => {
          void this.send({
            misc: { refresh_video_display: display },
          });
        },
        reportError: (message) => {
          this.reportFeatureError('Video Error', message);
        },
        onDelivered: (display) => this.quality.addFrame(display),
      });
    this.input =
      deps.input ?? new InputController({ send: (message) => void this.send(message) });
    this.picker = deps.picker ?? new BrowserFilePicker();
    this.clipboard =
      deps.clipboard ??
      new ClipboardController({
        clipboard: undefined,
        sendClipboard: (payload) => this.sendClipboard(payload),
        onState: (state) => {
          const callback = (globalThis as any).onClipboardState;
          if (typeof callback === 'function') {
            callback({ pending: state.pending, reason: state.reason });
          }
          this.emit('clipboard_state', {
            pending: String(state.pending),
            reason: state.reason,
          });
          if (state.pending && state.reason === 'permission') {
            this.emit('toast', {
              type: 'info',
              text: 'Clipboard permission is needed. Use the toolbar "Update client clipboard" action to copy the received clipboard content.',
              dur_msec: 5000,
            });
          }
        },
        isAllowed: () => this.clipboardAllowed(),
      });
    this.files =
      deps.files ??
      new FileTransferSession({
        send: (message) => this.send(message),
        events: this.deps.events,
        sink: deps.browserSink ?? new BrowserFileSink(),
        resolveUpload: (request) => this.resolveUpload(request),
      });
    this.terminal =
      deps.terminal ??
      new TerminalController({
        send: (message) => this.send(message),
        events: this.deps.events,
      });
    this.lastImageQuality =
      this.deps.store.get('option:session', 'image-quality') || 'balanced';
    this.lastCustomQuality =
      intValue(this.deps.store.get('option:session', 'custom_image_quality'), 50) || 50;
    this.lastCustomFps =
      intValue(this.deps.store.get('option:session', 'custom-fps'), 30) || 30;
  }

  async start(request: SessionRequest): Promise<void> {
    const generation = ++this.generation;
    this.webRtcSelected = false;
    this.quality.stop();
    this.quality.reset();
    this.request = { ...request };
    this.hash = undefined;
    this.remember = this.deps.store.peers.hasPassword(request.peerId);
    this.savedPasswordTried = false;
    const token = parseConnToken(request.connToken);
    this.passwordHash = token.passwordHash;
    this.peerInfo = undefined;
    this.displays.clear();
    this.currentDisplay = 0;
    this.permissions.clear();
    this.videoFailureReported = false;
    this.state = 'resolving';
    this.connectionSessionId =
      token.sessionId ??
      String(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    this.closeTransports();
    try {
      const endpoints = serverEndpoints(this.deps.store);
      this.assertGeneration(generation);

      const idTransport = this.createTransport(endpoints.idWs);
      this.idTransport = idTransport;
      const idQueue = new AsyncQueue<Uint8Array>();
      this.queue = idQueue;
      idTransport.onMessage = (bytes) => idQueue.push(bytes);
      idTransport.onClose = () => idQueue.close(new Error('Connection closed'));
      await idTransport.open();
      this.assertGeneration(generation);

      const webRtc = await this.createWebRtcOfferer(request, generation);
      this.assertGeneration(generation);

      const punch = RendezvousMessage.fromPartial({
        punch_hole_request: {
          id: request.peerId,
          licence_key: endpoints.key,
          conn_type: connTypeFor(request.kind),
          nat_type: NatType.SYMMETRIC,
          version: WEB_CLIENT_VERSION,
          force_relay: true,
          // A ConnToken is a local, in-memory credential handoff; it must
          // never be sent to the rendezvous server as `PunchHoleRequest.token`.
          token: '',
          switch_code: request.switchUuid ?? '',
          webrtc_sdp_offer: webRtc?.endpoint ?? '',
        },
      });
      await idTransport.send(RendezvousMessage.encode(punch).finish());
      const initial = await this.readRendezvousWithIce(idQueue, webRtc);
      this.assertGeneration(generation);
      const relayInfo = await this.resolveRelay(
        initial.message,
        endpoints.key,
        request,
        generation
      );
      let webRtcReady = false;
      if (webRtc && relayInfo.webRtcAnswer) {
        try {
          await webRtc.setAnswer(relayInfo.webRtcAnswer);
          for (const candidate of initial.candidates) {
            try {
              await webRtc.addRemoteCandidate(candidate);
            } catch (_) {
              // A single bad candidate must not sink the whole attempt.
            }
          }
          webRtc.startLocalCandidates();
          webRtcReady = true;
          this.startWebRtcIceLoop(generation, idQueue, webRtc);
        } catch (_) {
          webRtc.close();
          this.webRtc = undefined;
        }
      }
      if (!webRtcReady) {
        webRtc?.close();
        this.webRtc = undefined;
        idQueue.close();
        idTransport.close();
        this.idTransport = undefined;
      }

      this.state = 'relaying';
      const relay = this.createTransport(endpoints.relayWs);
      this.relay = relay;
      let queue = new AsyncQueue<Uint8Array>();
      this.queue = queue;
      relay.onMessage = (bytes) => queue.push(bytes);
      // During the transport race a relay close only drains the queue; the
      // final error is reported once by selectTransport or the chosen transport.
      relay.onClose = () => queue.close(new Error('Connection closed'));
      await relay.open();
      this.assertGeneration(generation);
      await relay.send(
        RendezvousMessage.encode(
          RendezvousMessage.fromPartial({
            request_relay: {
              id: request.peerId,
              uuid: relayInfo.uuid,
              licence_key: endpoints.key,
              conn_type: connTypeFor(request.kind),
            },
          })
        ).finish()
      );

      const selection = await this.selectTransport(
        relay,
        queue,
        webRtcReady ? webRtc : undefined
      );
      this.assertGeneration(generation);
      this.webRtcSelected = selection.webRtc !== undefined;
      this.relay = selection.transport;
      this.relay.onClose = () => {
        selection.queue.close(new Error('Connection closed'));
        if (generation === this.generation) this.handleTransportClosed(generation);
      };
      if (this.webRtcSelected) {
        relay.close();
        queue = selection.queue;
        this.queue = queue;
      } else {
        webRtc?.close();
        this.webRtc = undefined;
        this.queue = queue;
      }
      idQueue.close();
      idTransport.close();
      this.idTransport = undefined;

      this.state = 'securing';
      const first = selection.first ?? (await queue.next(CONNECT_TIMEOUT_MS));
      this.assertGeneration(generation);
      let signedMessage: Message;
      try {
        signedMessage = Message.decode(first);
      } catch (_) {
        throw new Error('Handshake failed: invalid message format');
      }
      if (!signedMessage.signed_id) {
        throw new Error('Handshake failed: invalid message type');
      }
      const peer = await verifySignedId(signedMessage.signed_id.id, relayInfo.peerSigningKey);
      if (peer.id !== request.peerId) throw new Error('Handshake failed: sign failure');
      if (peer.pk.length !== 32) {
        throw new Error('Handshake failed: invalid peer box public key');
      }
      this.verifiedPeer = peer;
      if (selection.webRtc) {
        const signed = canonicalDtlsFingerprint(peer.dtlsFingerprint);
        const actual = canonicalDtlsFingerprint(selection.webRtc.remoteFingerprint);
        if (signed !== actual) {
          throw new Error('WebRTC DTLS fingerprint not bound to peer identity');
        }
      }
      const exchange = await createSymmetricKeyMsg(peer.pk);
      const advertised = peer.kxVersion;
      const picked = selection.webRtc ? 0 : Math.min(advertised, 1);
      await this.relay.send(
        Message.encode(
          Message.fromPartial({
            public_key: {
              asymmetric_value: exchange.asymmetricValue,
              symmetric_value: exchange.symmetricValue,
              kx_version: picked,
            },
          })
        ).finish()
      );
      if (selection.webRtc) {
        // WebRTC business data is encrypted by DTLS; no SessionCipher layer.
        this.cipher = undefined;
      } else if (picked === 0) {
        this.cipher = await SessionCipher.create(exchange.key);
      } else {
        this.cipher = await SessionCipher.createSplit(exchange.key, true, {
          initiatorPk: exchange.asymmetricValue,
          responderPk: peer.pk,
          advertised,
          picked,
        });
      }
      this.assertGeneration(generation);
      this.state = 'authenticating';
      this.emit('connection_ready', {
        secure: 'true',
        direct: String(selection.direct),
        stream_type: selection.webRtc ? 'WebRTC' : 'WebSocket',
      });
      this.startReceiveLoop(generation, queue);
    } catch (error) {
      if (generation !== this.generation) throw new Error('stale session');
      if (this.webRtcSelected) {
        // The WebRTC identity/security binding failed. Retry once with a
        // brand-new relay-only rendezvous so the consumed uuid is never reused.
        this.webRtcSelected = false;
        this.closeTransports();
        return this.start({ ...request, forceRelay: true });
      }
      this.state = 'error';
      this.reportConnectionError(errorText(error));
      this.closeTransports();
      throw error;
    }
  }

  async reconnect(): Promise<void> {
    if (!this.request) throw new Error('No session to reconnect');
    const request = { ...this.request };
    this.generation++;
    this.closeTransports();
    this.video.reset();
    this.input.releaseAll();
    this.state = 'idle';
    await this.start(request);
  }

  close(): void {
    if (this.state === 'closed') return;
    this.generation++;
    this.state = 'closed';
    this.closeTransports();
    this.quality.stop();
    this.quality.reset();
    this.video.close();
    this.input.releaseAll();
    this.input.setLayout(undefined);
    this.clipboard.clear();
    this.files.close();
    this.terminal.dispose();
    this.request = undefined;
    this.hash = undefined;
    this.passwordHash = undefined;
    this.remember = false;
    this.savedPasswordTried = false;
    this.verifiedPeer = undefined;
    this.common.clear();
    this.toggles.clear();
    this.permissions.clear();
  }

  login(
    password: string,
    osUsername = '',
    osPassword = '',
    remember?: boolean
  ): void {
    if (!this.hash) throw new Error('login hash has not arrived');
    if (remember !== undefined) this.remember = remember;
    this.passwordHash = passwordForHash(password, this.hash.salt);
    if (this.request) this.request.password = password;
    this.sendLoginRequest(
      passwordForChallenge(this.passwordHash, this.hash.challenge),
      osUsername,
      osPassword
    );
  }

  send2Fa(code: string, trustThisDevice: boolean): void {
    void this.send(
      Message.fromPartial({
        auth_2fa: { code, trust_this_device: trustThisDevice },
      })
    );
  }

  getCommon(key: 'login_method' | 'conn_token' | string): string {
    if (key === 'login_method') return this.request?.loginMethod ?? '';
    if (key === 'conn_token') {
      if (!this.passwordHash || this.passwordHash.length === 0) return '';
      // Same shape as the native ConnToken: only the salted password hash
      // and the connection's session id, kept in memory for this page.
      return JSON.stringify({
        password: Array.from(this.passwordHash),
        password_source: 'Undefined',
        session_id: Number(this.connectionSessionId) || 0,
      });
    }
    return this.common.get(key) ?? '';
  }

  receive(message: Message): void {
    if (message.hash) {
      this.handleHash(message.hash);
      return;
    }
    if (message.login_response) {
      this.handleLoginResponse(message.login_response);
      return;
    }
    if (message.peer_info) {
      this.handlePeerInfo(message.peer_info);
      return;
    }
    if (message.test_delay) {
      if (!message.test_delay.from_client) {
        this.quality.setTestDelay(
          intValue(message.test_delay.last_delay),
          intValue(message.test_delay.target_bitrate)
        );
        void this.send(message);
      }
      return;
    }
    if (message.video_frame) {
      this.handleVideoFrame(message.video_frame);
      return;
    }
    if (message.multi_clipboards) {
      this.handleMultiClipboards(message.multi_clipboards);
      return;
    }
    if (message.clipboard) {
      this.handleClipboard(message.clipboard);
      return;
    }
    if (message.cursor_data) {
      this.handleCursorData(message.cursor_data);
      return;
    }
    if (message.cursor_id !== undefined) {
      this.emit('cursor_id', { id: String(message.cursor_id) });
      return;
    }
    if (message.cursor_position) {
      this.emit('cursor_position', {
        x: String(message.cursor_position.x),
        y: String(message.cursor_position.y),
      });
      return;
    }
    if (message.misc) {
      this.handleMisc(message.misc);
      return;
    }
    if (message.file_response || message.file_action) {
      this.files.handleMessage(message);
      return;
    }
    if (message.terminal_response) {
      this.terminal.receive(message.terminal_response);
      return;
    }
    if (message.message_box) {
      this.emit('msgbox', {
        type: message.message_box.msgtype,
        title: message.message_box.title,
        text: message.message_box.text,
        link: message.message_box.link,
        hasRetry: '',
      });
    }
  }

  receivePeerInfo(peerInfo: PeerInfo): void {
    this.handlePeerInfo(peerInfo);
  }

  handle(command: string, value?: unknown): unknown {
    switch (command) {
      case 'login': {
        const data = parseJson(value);
        this.login(
          String(data.password ?? ''),
          String(data.os_username ?? ''),
          String(data.os_password ?? ''),
          boolValue(data.remember)
        );
        return '';
      }
      case 'send_2fa': {
        const data = parseJson(value);
        this.send2Fa(String(data.code ?? ''), boolValue(data.trust_this_device));
        return '';
      }
      case 'remember':
        return this.remember;
      case 'platform':
        return this.getPlatform();
      case 'login_method':
        return this.getLoginMethod();
      case 'conn_session_id':
        return this.getConnSessionId();
      case 'enable_trusted_devices':
        return false;
      case 'get_option_toggle':
        return this.toggles.get(String(value ?? '')) === true;
      case 'common_get':
        return this.getCommon(String(value ?? ''));
      case 'refresh':
        void this.send({ misc: { refresh_video: true } });
        return '';
      case 'reconnect':
        return this.reconnect();
      case 'option:toggle':
        return this.toggleOption(String(value ?? ''));
      case 'toggle_privacy_mode': {
        const data = parseJson(value);
        void this.send({
          misc: {
            toggle_privacy_mode: {
              impl_key: String(data.impl_key ?? ''),
              on: boolValue(data.on),
            },
          },
        });
        return '';
      }
      case 'switch_display': {
        const data = parseJson(value);
        const raw = data.value ?? data;
        const values = Array.isArray(raw)
          ? raw.map((item: unknown) => intValue(item))
          : raw && typeof raw === 'object'
          ? Object.values(raw).map((item) => intValue(item))
          : [intValue(raw)];
        this.switchDisplay(new Int32Array(values));
        return '';
      }
      case 'flutter_key_event': {
        const data = parseJson(value);
        const event: WebKeyEvent = {
          name: String(data.name ?? ''),
          usbHid: intValue(data.usb_hid, 0),
          lockModes: intValue(data.lock_modes, 0),
          // The Flutter bridge used to omit `down` for key-up events; absence
          // must mean up, otherwise every release becomes a repeated key-down.
          down: data.down === undefined ? false : boolValue(data.down),
        };
        this.input.sendFlutterKey(event);
        return '';
      }
      case 'enter_or_leave':
        if (!boolValue(value)) this.input.releaseAll();
        return '';
      case 'input_key':
        this.input.sendInputKey(value);
        return '';
      case 'input_string':
        this.input.inputString(String(value ?? ''));
        return '';
      case 'send_chat':
        void this.send({ misc: { chat_message: { text: String(value ?? '') } } });
        return '';
      case 'input_os_password':
        return this.input.inputOsPassword(String(value ?? ''));
      case 'clipboard_send_local':
        void this.sendLocalClipboardWithFeedback('menu');
        return '';
      case 'clipboard_copy_pending':
        void this.clipboard.copyPendingToLocal().catch((error) => {
          this.reportFeatureError('Clipboard Error', errorText(error));
        });
        return '';
      case 'clipboard_paste_local': {
        const data = parseJson(value) as Record<string, unknown>;
        void this.pasteLocalClipboard({
          ctrl: boolValue(data?.ctrl),
          shift: boolValue(data?.shift),
          command: boolValue(data?.command),
        });
        return '';
      }
      case 'clipboard_sync_local':
        void this.syncLocalClipboard();
        return '';
      case 'clipboard_state':
        return JSON.stringify(this.clipboard.state);
      case 'read_remote_dir': {
        const data = parseJson(value);
        this.files.readRemoteDir(String(data.path ?? ''), boolValue(data.include_hidden));
        return '';
      }
      case 'read_remote_empty_dirs_recursive_sync': {
        const data = parseJson(value);
        this.files.readRemoteEmptyDirsRecursive(
          String(data.path ?? ''),
          boolValue(data.include_hidden)
        );
        return '';
      }
      case 'send_files': {
        const data = parseJson(value);
        const request: TransferRequest = {
          id: intValue(data.id),
          to: String(data.to ?? ''),
          path: String(data.path ?? ''),
          fileNum: intValue(data.file_num, 0),
          includeHidden: boolValue(data.include_hidden),
          isRemote: boolValue(data.is_remote),
          isDir: boolValue(data.is_dir),
        };
        return this.files.sendFiles(request).catch((error) => {
          this.reportFeatureError('File Transfer', errorText(error));
        });
      }
      case 'send_local_files': {
        const data = parseJson(value);
        const request: TransferRequest = {
          id: intValue(data.id),
          to: String(data.to ?? ''),
          path: String(data.path ?? ''),
          fileNum: intValue(data.file_num, 0),
          includeHidden: boolValue(data.include_hidden),
          isRemote: false,
          handleIndex: intValue(data.handle_index, -1),
        };
        return this.files.sendFiles(request).catch((error) => {
          this.reportFeatureError('File Transfer', errorText(error));
        });
      }
      case 'confirm_override_file': {
        const data = parseJson(value);
        return this.files.confirmOverrideFile(
          intValue(data.id),
          intValue(data.file_num),
          boolValue(data.need_override),
          boolValue(data.remember),
          boolValue(data.is_upload)
        );
      }
      case 'remove_file': {
        const data = parseJson(value);
        if (boolValue(data.is_remote)) {
          this.files.removeFile(
            intValue(data.id),
            String(data.path ?? ''),
            intValue(data.file_num)
          );
        }
        return '';
      }
      case 'read_dir_to_remove_recursive': {
        const data = parseJson(value);
        if (boolValue(data.is_remote)) {
          this.files.readDirToRemoveRecursive(
            intValue(data.id),
            String(data.path ?? ''),
            boolValue(data.show_hidden)
          );
        }
        return '';
      }
      case 'remove_all_empty_dirs': {
        const data = parseJson(value);
        if (boolValue(data.is_remote)) {
          this.files.removeAllEmptyDirs(intValue(data.id), String(data.path ?? ''));
        }
        return '';
      }
      case 'cancel_job':
        return this.files.cancelJob(intValue(value));
      case 'create_dir': {
        const data = parseJson(value);
        if (boolValue(data.is_remote)) {
          this.files.createDir(intValue(data.id), String(data.path ?? ''));
        }
        return '';
      }
      case 'rename_file': {
        const data = parseJson(value);
        if (boolValue(data.is_remote)) {
          this.files.renameFile(
            intValue(data.id),
            String(data.path ?? ''),
            String(data.new_name ?? '')
          );
        }
        return '';
      }
      case 'elevate_direct':
        void this.send({ misc: { elevation_request: { direct: true } } });
        return '';
      case 'elevate_with_logon': {
        const data = parseJson(value);
        void this.send({
          misc: {
            elevation_request: {
              logon: {
                username: String(data.username ?? ''),
                password: String(data.password ?? ''),
              },
            },
          },
        });
        return '';
      }
      case 'selected_sid':
        void this.send({ misc: { selected_sid: intValue(value) } });
        return '';
      case 'common': {
        const data = parseJson(value);
        this.common.set(String(data.name ?? ''), String(data.value ?? ''));
        return '';
      }
      case 'image_quality':
        this.setImageQuality(String(value ?? 'balanced'));
        return '';
      case 'get_image_quality':
        return this.lastImageQuality;
      case 'custom_image_quality': {
        const quality = Math.max(0, Math.min(100, intValue(value, 50)));
        this.lastCustomQuality = quality;
        this.writeSessionOption('custom_image_quality', String(quality));
        void this.send({
          misc: { option: { custom_image_quality: quality << 8 } },
        });
        return '';
      }
      case 'custom-fps': {
        const fps = Math.max(5, Math.min(120, intValue(value, 30)));
        this.lastCustomFps = fps;
        this.writeSessionOption('custom-fps', String(fps));
        void this.send({ misc: { option: { custom_fps: fps } } });
        return '';
      }
      case 'lock_screen':
        this.input.lockScreen();
        return '';
      case 'ctrl_alt_del':
        this.input.ctrlAltDel();
        return '';
      case 'send_mouse':
        this.input.sendMouse(String(value ?? '{}'));
        return '';
      case 'restart':
        void this.send({ misc: { restart_remote_device: true } });
        return '';
      case 'option:session': {
        const data = typeof value === 'object' && value ? (value as any) : parseJson(value);
        this.handleSessionOption(String(data.name ?? ''), data.value);
        return '';
      }
      case 'select_files':
        return this.selectFiles(boolValue(value));
      case 'open_terminal': {
        const data = parseJson(value);
        this.terminal.open(
          intValue(data.terminal_id),
          intValue(data.rows),
          intValue(data.cols)
        );
        return '';
      }
      case 'send_terminal_input': {
        const data = parseJson(value);
        this.terminal.input(intValue(data.terminal_id), String(data.data ?? ''));
        return '';
      }
      case 'resize_terminal': {
        const data = parseJson(value);
        this.terminal.resize(
          intValue(data.terminal_id),
          intValue(data.rows),
          intValue(data.cols)
        );
        return '';
      }
      case 'close_terminal': {
        const data = parseJson(value);
        this.terminal.close(intValue(data.terminal_id));
        return '';
      }
      case 'release_all':
        this.input.releaseAll();
        return '';
      case 'change_prefer_codec':
        void this.send({
          misc: {
            option: {
              supported_decoding: {
                ability_vp8: 1,
                ability_vp9: 1,
                ability_h264: 0,
                ability_h265: 0,
                ability_av1: 0,
                prefer: 1,
              },
            },
          },
        });
        return '';
      case 'send_note':
      case 'change_resolution':
      case 'toggle_virtual_display':
      case 'elevate_direct_without_value':
        return '';
      case 'get_conn_status':
        return JSON.stringify({ status_num: 10 });
      default:
        return '';
    }
  }

  // Getters used by the runtime's command dispatch.
  getRemember(): boolean {
    return false;
  }

  getPlatform(): string {
    return this.peerInfo?.platform ?? '';
  }

  getLoginMethod(): string {
    return this.request?.loginMethod ?? '';
  }

  getConnSessionId(): string {
    return this.connectionSessionId;
  }

  getEnableTrustedDevices(): boolean {
    return false;
  }

  /** In-memory credentials used only for a same-origin terminal child tab. */
  getTerminalLaunchCredentials(): { password: string; loginMethod: string } {
    return {
      password: this.request?.password ?? '',
      loginMethod: this.request?.loginMethod ?? '',
    };
  }

  toggleOption(name: string): boolean {
    const value = !this.toggles.get(name);
    this.toggles.set(name, value);
    if (name === 'show-quality-monitor') {
      if (value) this.quality.start();
      else this.quality.stop();
    }
    if (name === 'view-only') {
      if (value) {
        this.sendOptionMessage({
          disable_keyboard: 2,
          disable_clipboard: 2,
          show_remote_cursor: 2,
          enable_file_transfer: 1,
          lock_after_session_end: 1,
        });
      } else {
        const disableClipboard =
          this.toggles.get('disable-clipboard') === true ||
          this.storeFlag('disable-clipboard');
        this.sendOptionMessage({
          disable_keyboard: 1,
          disable_clipboard: disableClipboard ? 2 : 1,
          show_remote_cursor: this.toggles.get('show-remote-cursor') ? 2 : 1,
          enable_file_transfer: this.toggles.get('enable-file-copy-paste') ? 2 : 1,
          lock_after_session_end: this.toggles.get('lock-after-session-end') ? 2 : 1,
        });
        if (this.toggles.get('show-my-cursor') === true) {
          this.toggles.set('show-my-cursor', false);
          this.sendOptionMessage({ show_my_cursor: 1 });
        }
      }
      return value;
    }
    if (name === 'block-input') {
      this.sendOptionMessage({ block_input: 2 });
    } else if (name === 'unblock-input') {
      this.sendOptionMessage({ block_input: 1 });
    } else if (name === 'show-remote-cursor') {
      this.sendOptionMessage({ show_remote_cursor: value ? 2 : 1 });
    } else if (name === 'disable-audio') {
      this.sendOptionMessage({ disable_audio: value ? 2 : 1 });
    } else if (name === 'disable-clipboard') {
      this.sendOptionMessage({ disable_clipboard: value ? 2 : 1 });
    } else if (name === 'lock-after-session-end') {
      this.sendOptionMessage({ lock_after_session_end: value ? 2 : 1 });
    } else if (name === 'privacy-mode') {
      this.sendOptionMessage({ privacy_mode: value ? 2 : 1 });
    } else if (name === 'enable-file-copy-paste') {
      this.sendOptionMessage({ enable_file_transfer: value ? 2 : 1 });
    } else if (name === 'show-my-cursor') {
      this.sendOptionMessage({ show_my_cursor: value ? 2 : 1 });
    }
    return value;
  }

  switchDisplay(displays: Int32Array): void {
    if (!this.peerInfo) throw new Error('peer info has not arrived');
    if (displays.length !== 1) throw new RangeError('invalid display');
    const display = displays[0];
    if (!this.displays.has(display)) throw new RangeError('invalid display');
    if (this.displays.size <= 1) return;
    if (display === this.currentDisplay) return;
    this.beginDisplaySwitch(display);
    void this.send({
      misc: { switch_display: { display, width: 0, height: 0 } },
    });
    void this.send({
      misc: { capture_displays: { set: [display] } },
    });
  }

  private async createWebRtcOfferer(
    request: SessionRequest,
    generation: number
  ): Promise<WebRtcOfferer | undefined> {
    if (request.forceRelay) return undefined;
    const onLocalCandidate: LocalCandidateHandler = (sessionKey, candidate) => {
      this.sendWebRtcCandidate(request.peerId, sessionKey, candidate, generation);
    };
    try {
      const offerer = this.deps.webRtcFactory
        ? await this.deps.webRtcFactory(onLocalCandidate)
        : await WebRtcOfferer.create({ onLocalCandidate });
      this.webRtc = offerer;
      return offerer;
    } catch (_) {
      return undefined;
    }
  }

  private sendWebRtcCandidate(
    peerId: string,
    sessionKey: string,
    candidate: string,
    generation: number
  ): void {
    const bytes = RendezvousMessage.encode(
      RendezvousMessage.fromPartial({
        ice_candidate: { id: peerId, session_key: sessionKey, candidate },
      })
    ).finish();
    const send = (): void => {
      if (generation !== this.generation) return;
      const transport = this.idTransport;
      if (!transport) return;
      void transport.send(bytes).catch(() => this.webRtc?.close());
    };
    send();
    // The rendezvous hop to the peer can be lossy; one re-send covers it,
    // mirroring the native controller's single candidate re-send.
    const timer = setTimeout(() => {
      this.candidateResends.delete(timer);
      send();
    }, 400);
    this.candidateResends.add(timer);
  }

  private async readRendezvousWithIce(
    queue: AsyncQueue<Uint8Array>,
    offerer: WebRtcOfferer | undefined
  ): Promise<{ message: RendezvousMessage; candidates: string[] }> {
    const candidates: string[] = [];
    for (;;) {
      const message = RendezvousMessage.decode(await queue.next(CONNECT_TIMEOUT_MS));
      const ice = message.ice_candidate;
      if (ice) {
        if (
          offerer &&
          ice.session_key === offerer.sessionKey &&
          new TextEncoder().encode(ice.candidate).byteLength <= 64 * 1024
        ) {
          if (candidates.length === 64) candidates.shift();
          candidates.push(ice.candidate);
        }
        continue;
      }
      return { message, candidates };
    }
  }

  private startWebRtcIceLoop(
    generation: number,
    queue: AsyncQueue<Uint8Array>,
    offerer: WebRtcOfferer
  ): void {
    void (async () => {
      while (generation === this.generation && this.webRtc === offerer) {
        let message: RendezvousMessage;
        try {
          message = RendezvousMessage.decode(await queue.next());
        } catch (_) {
          return;
        }
        const ice = message.ice_candidate;
        if (!ice || ice.session_key !== offerer.sessionKey) continue;
        try {
          await offerer.addRemoteCandidate(ice.candidate);
        } catch (_) {
          // A single bad candidate must not sink the whole attempt.
        }
      }
    })();
  }

  private async selectTransport(
    relay: SessionTransport,
    relayQueue: AsyncQueue<Uint8Array>,
    offerer?: WebRtcOfferer
  ): Promise<TransportSelection> {
    const relayResult = outcome(relayQueue.next(CONNECT_TIMEOUT_MS));
    if (!offerer) {
      const result = await relayResult;
      if (!result.ok) throw result.error;
      return { transport: relay, queue: relayQueue, first: result.value, direct: false };
    }

    const webQueue = new AsyncQueue<Uint8Array>();
    offerer.onMessage = (bytes) => webQueue.push(bytes);
    offerer.onClose = () => webQueue.close(new Error('WebRTC closed'));
    const webResult = outcome(
      offerer.open().then(async () => ({ direct: await offerer.isDirect() }))
    );
    const first = await Promise.race([
      relayResult.then((result) => ({ source: 'relay' as const, result })),
      webResult.then((result) => ({ source: 'webrtc' as const, result })),
    ]);

    if (first.source === 'webrtc') {
      if (!first.result.ok) {
        const relayed = await relayResult;
        if (!relayed.ok) throw first.result.error;
        return { transport: relay, queue: relayQueue, first: relayed.value, direct: false };
      }
      if (first.result.value.direct) {
        relayQueue.close(new Error('relay abandoned'));
        return { transport: offerer, queue: webQueue, webRtc: offerer, direct: true };
      }
      const relayed = await relayResult;
      if (relayed.ok) {
        return { transport: relay, queue: relayQueue, first: relayed.value, direct: false };
      }
      relayQueue.close(new Error('relay abandoned'));
      return { transport: offerer, queue: webQueue, webRtc: offerer, direct: false };
    }

    if (!first.result.ok) {
      const web = await webResult;
      if (web.ok) {
        relayQueue.close(new Error('relay abandoned'));
        return { transport: offerer, queue: webQueue, webRtc: offerer, direct: web.value.direct };
      }
      throw first.result.error;
    }

    const web = await within(webResult, 2500);
    if (web?.ok && web.value.direct) {
      relayQueue.close(new Error('relay abandoned'));
      return { transport: offerer, queue: webQueue, webRtc: offerer, direct: true };
    }
    return { transport: relay, queue: relayQueue, first: first.result.value, direct: false };
  }

  private createTransport(url: string): SessionTransport {
    if (this.deps.transportFactory) return this.deps.transportFactory(url);
    return new WssTransport(url);
  }

  private closeTransports(): void {
    for (const timer of this.candidateResends) clearTimeout(timer);
    this.candidateResends.clear();
    this.webRtc?.close();
    this.webRtc = undefined;
    this.queue?.close(new Error('Connection closed'));
    this.queue = undefined;
    try {
      this.relay?.close();
    } catch (_) {
      // Ignore close failures while tearing down a stale transport.
    }
    this.relay = undefined;
    try {
      this.idTransport?.close();
    } catch (_) {
      // Ignore close failures while tearing down a stale transport.
    }
    this.idTransport = undefined;
    this.cipher = undefined;
  }

  private assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('stale session');
  }

  private async resolveRelay(
    rendezvous: RendezvousMessage,
    serverKeyBase64: string,
    request: SessionRequest,
    generation: number
  ): Promise<{ uuid: string; peerSigningKey: Uint8Array; webRtcAnswer: string }> {
    const relayResponse = rendezvous.relay_response;
    if (relayResponse) {
      if (relayResponse.refuse_reason) {
        throw new Error(relayResponse.refuse_reason);
      }
      this.assertGeneration(generation);
      if (!relayResponse.uuid) throw new Error('Rendezvous server did not return a relay');
      if (!relayResponse.pk || relayResponse.pk.length === 0) {
        throw new Error('Rendezvous server did not provide the peer identity');
      }
      const serverKey = serverPublicKeyFromBase64(serverKeyBase64);
      const idpk = await verifySignedId(relayResponse.pk, serverKey);
      if (idpk.id !== request.peerId) throw new Error('Peer identity mismatch');
      return {
        uuid: relayResponse.uuid,
        peerSigningKey: idpk.pk,
        webRtcAnswer: relayResponse.webrtc_sdp_answer,
      };
    }
    const punch = rendezvous.punch_hole_response;
    if (punch) {
      if (punch.other_failure) throw new Error(punch.other_failure);
      if (punch.socket_addr && punch.socket_addr.length > 0) {
        throw new Error('Direct connections are not supported by the web client');
      }
      if (punch.failure === PunchHoleResponse_Failure.ID_NOT_EXIST) {
        throw new Error('ID does not exist');
      }
      if (punch.failure === PunchHoleResponse_Failure.OFFLINE) {
        throw new Error('Remote desktop is offline');
      }
      if (punch.failure === PunchHoleResponse_Failure.LICENSE_MISMATCH) {
        throw new Error('Key mismatch');
      }
      if (punch.failure === PunchHoleResponse_Failure.LICENSE_OVERUSE) {
        throw new Error('Key overuse');
      }
      throw new Error('Rendezvous server refused the connection');
    }
    throw new Error('Unexpected rendezvous response');
  }

  private startReceiveLoop(generation: number, queue: AsyncQueue<Uint8Array>): void {
    void (async () => {
      try {
        while (generation === this.generation) {
          const bytes = await queue.next();
          if (generation !== this.generation) return;
          let plaintext: Uint8Array;
          try {
            plaintext = this.cipher ? this.cipher.open(bytes) : bytes;
          } catch (_) {
            if (generation !== this.generation) return;
            this.state = 'error';
            this.reportConnectionError('Session decryption failed');
            this.closeTransports();
            return;
          }
          this.quality.addBytes(plaintext.length);
          let message: Message;
          try {
            message = Message.decode(plaintext);
          } catch (_) {
            continue;
          }
          try {
            this.receive(message);
          } catch (error) {
            console.warn('Web session message failed', error);
          }
        }
      } catch (error) {
        if (generation !== this.generation) return;
        if (this.state === 'closed' || this.state === 'error') return;
        this.state = 'error';
        const text = errorText(error);
        this.reportConnectionError(
          text === 'timeout' ? 'Connection timeout' : text || 'Connection closed'
        );
      }
    })();
  }

  private handleTransportClosed(generation: number): void {
    if (generation !== this.generation) return;
    if (this.state === 'closed' || this.state === 'error') return;
    this.state = 'error';
    this.reportConnectionError('Connection closed');
  }

  private handleHash(hash: { salt: string; challenge: string }): void {
    const encoder = new TextEncoder();
    this.hash = {
      salt: encoder.encode(hash.salt),
      challenge: encoder.encode(hash.challenge),
    };
    const password = this.request?.password ?? '';
    if (password) {
      this.login(password);
      return;
    }
    if (this.passwordHash && this.passwordHash.length > 0) {
      // Continuing a session handed over through an in-memory ConnToken: the
      // password was already salted for this peer when the token was minted.
      this.sendLoginRequest(
        passwordForChallenge(this.passwordHash, this.hash.challenge),
        '',
        ''
      );
      return;
    }
    if (!this.savedPasswordTried) {
      const saved = this.deps.store.peers.getPasswordHash(
        this.request?.peerId ?? ''
      );
      if (saved) {
        this.savedPasswordTried = true;
        this.remember = true;
        this.passwordHash = saved;
        this.sendLoginRequest(
          passwordForChallenge(saved, this.hash.challenge),
          '',
          ''
        );
        return;
      }
    }
    this.emit('msgbox', {
      type: 'input-password',
      title: 'Password Required',
      text: '',
      link: '',
      hasRetry: '',
    });
  }

  private handleLoginResponse(response: {
    error?: string;
    peer_info?: PeerInfo;
  }): void {
    const error = response.error;
    if (error) {
      if (error === 'Empty Password' || error === 'Wrong Password') {
        this.passwordHash = undefined;
        if (this.request) {
          this.request.password = '';
          this.request.connToken = undefined;
        }
      }
      this.emit('msgbox', this.loginErrorMsgbox(error));
      if (error === 'No Password Access') {
        this.state = 'waiting_approval';
      } else if (!this.isInteractiveLoginError(error)) {
        // The peer closes the connection after terminal login errors such as
        // "Someone turns on privacy mode, exit". Mark the session failed first
        // so the following transport close does not replace the actionable
        // Login Error with a generic "Connection closed".
        this.state = 'error';
        this.closeTransports();
      }
      return;
    }
    if (response.peer_info) this.handlePeerInfo(response.peer_info);
  }

  private isInteractiveLoginError(error: string): boolean {
    return [
      'Empty Password',
      'Wrong Password',
      'Wrong 2FA Code',
      '2FA Required',
      'No Password Access',
      'Wayland login screen is not supported',
      'Desktop session not ready',
      'Desktop xsession failed',
      'Desktop session another user login',
      'Desktop xorg not found',
      'Desktop none',
      'Desktop session not ready, password empty',
      'Desktop session not ready, password wrong',
    ].includes(error);
  }

  private loginErrorMsgbox(error: string): Record<string, unknown> {
    const base = {
      link: '',
      hasRetry: '',
    };
    switch (error) {
      case 'Empty Password':
        return { ...base, type: 'input-password', title: 'Password Required', text: '' };
      case 'Wrong Password':
        return {
          ...base,
          type: 're-input-password',
          title: error,
          text: 'Do you want to enter again?',
        };
      case 'Wrong 2FA Code':
      case '2FA Required':
        return { ...base, type: 'input-2fa', title: error, text: '' };
      case 'No Password Access':
        return {
          ...base,
          type: 'wait-remote-accept-nook',
          title: 'Prompt',
          text: 'Please wait for the remote side to accept your session request...',
        };
      case 'Wayland login screen is not supported':
        return {
          ...base,
          type: 'error',
          title: 'Login Error',
          text: 'Login screen using Wayland is not supported',
          link: 'https://rustdesk.com/docs/en/manual/linux/#login-screen',
        };
      case 'Desktop session not ready':
        return { ...base, type: 'session-login', title: '', text: '' };
      case 'Desktop xsession failed':
        return { ...base, type: 'session-re-login', title: '', text: '' };
      case 'Desktop session another user login':
        return {
          ...base,
          type: 'info-nocancel',
          title: 'another_user_login_title_tip',
          text: 'another_user_login_text_tip',
        };
      case 'Desktop xorg not found':
        return {
          ...base,
          type: 'info-nocancel',
          title: 'xorg_not_found_title_tip',
          text: 'xorg_not_found_text_tip',
          link: 'https://rustdesk.com/docs/en/manual/linux/#login-screen',
        };
      case 'Desktop none':
        return {
          ...base,
          type: 'info-nocancel',
          title: 'no_desktop_title_tip',
          text: 'no_desktop_text_tip',
          link: 'https://rustdesk.com/docs/en/manual/linux/#login-screen',
        };
      case 'Desktop session not ready, password empty':
        return { ...base, type: 'session-login-password', title: '', text: '' };
      case 'Desktop session not ready, password wrong':
        return { ...base, type: 'session-login-re-password', title: '', text: '' };
      default:
        if (error.includes('x11 expected')) {
          return {
            ...base,
            type: 'error',
            title: 'Login Error',
            text: error,
            link: 'https://rustdesk.com/docs/en/manual/linux/#x11-required',
          };
        }
        return { ...base, type: 'error', title: 'Login Error', text: error };
    }
  }

  private rememberPeerLogin(peerInfo: PeerInfo): void {
    const id = this.request?.peerId ?? '';
    if (!id) return;
    try {
      const peers = this.deps.store.peers;
      peers.recordLogin(id, {
        username: peerInfo.username,
        hostname: peerInfo.hostname,
        platform: peerInfo.platform,
      });
      if (this.remember) {
        if (
          !this.request?.isSharedPassword &&
          this.passwordHash &&
          this.passwordHash.length > 0
        ) {
          peers.setPasswordHash(id, this.passwordHash);
        }
      } else {
        peers.clearPassword(id);
      }
    } catch (error) {
      console.warn('Failed to persist peer login info', error);
    }
  }

  private handlePeerInfo(peerInfo: PeerInfo): void {
    if (this.request?.kind === 'terminal' && peerInfo.features?.terminal !== true) {
      if (versionToNumber(peerInfo.version || '') < versionToNumber('1.4.1')) {
        this.reportFeatureError(
          'Remote terminal not supported',
          'Remote terminal is not supported by the remote side. Please upgrade to version 1.4.1 or higher.'
        );
      } else {
        this.reportFeatureError(
          'Remote terminal not supported',
          'Remote terminal is not supported by the remote side.'
        );
      }
      this.close();
      return;
    }
    this.rememberPeerLogin(peerInfo);
    this.peerInfo = peerInfo;
    this.state = 'ready';
    if (this.toggles.get('show-quality-monitor') === true) {
      this.quality.start();
    }
    this.input.setPeerPlatform(peerInfo.platform || '');
    this.displays.clear();
    peerInfo.displays.forEach((display, index) => {
      if (index < MAX_DISPLAYS) this.displays.set(index, display);
    });
    const candidate = peerInfo.current_display;
    this.currentDisplay =
      Number.isInteger(candidate) && this.displays.has(candidate) ? candidate : 0;
    this.beginDisplaySwitch(this.currentDisplay, false);

    const displays = peerInfo.displays.map(displayEntryJson);
    const resolutions = (peerInfo.resolutions?.resolutions ?? []).map((resolution) => ({
      width: resolution.width,
      height: resolution.height,
    }));
    this.emit('peer_info', {
      username: peerInfo.username,
      hostname: peerInfo.hostname,
      platform: peerInfo.platform,
      sas_enabled: String(peerInfo.sas_enabled),
      displays: JSON.stringify(displays),
      version: peerInfo.version,
      features: JSON.stringify({
        privacy_mode: peerInfo.features?.privacy_mode ?? false,
        terminal: peerInfo.features?.terminal ?? false,
      }),
      current_display: String(this.currentDisplay),
      resolutions: JSON.stringify(resolutions),
      platform_additions: peerInfo.platform_additions ?? '',
    });
    this.emit('update_privacy_mode', {});
    const hasDisplay = this.displays.size > 0;
    if (hasDisplay) {
      this.emit('msgbox', {
        type: 'success',
        title: 'Successful',
        text: 'Connected, waiting for image...',
        link: '',
        hasRetry: '',
      });
    } else if (this.request?.kind === 'desktop') {
      this.emit('msgbox', {
        type: 'error',
        title: 'Remote Error',
        text: 'No Display',
        link: '',
        hasRetry: '',
      });
    }
  }

  private beginDisplaySwitch(display: number, resetVideo = true): void {
    this.currentDisplay = display;
    const displayInfo = this.displays.get(display);
    this.displayGeneration++;
    if (resetVideo) this.video.reset();
    this.input.releaseAll();
    if (displayInfo) {
      this.input.setLayout({
        display,
        x: displayInfo.x,
        y: displayInfo.y,
        width: displayInfo.width,
        height: displayInfo.height,
        cursorDisplay: display,
        generation: this.displayGeneration,
      });
    } else {
      this.input.setLayout(undefined);
    }
  }

  private handleMisc(misc: NonNullable<Message['misc']>): void {
    if (misc.permission_info) {
      const info = misc.permission_info;
      const name = this.permissionName(info.permission);
      if (name) {
        this.permissions.set(name, info.enabled);
        this.emit('permission', { [name]: String(info.enabled) });
      }
      return;
    }
    if (misc.switch_display) {
      const switched = misc.switch_display;
      const display = switched.display;
      if (this.displays.has(display)) {
        const existing = this.displays.get(display)!;
        if (switched.width > 0 && switched.height > 0) {
          this.displays.set(display, {
            ...existing,
            x: switched.x,
            y: switched.y,
            width: switched.width,
            height: switched.height,
            cursor_embedded: switched.cursor_embedded,
          });
        }
        this.beginDisplaySwitch(display, true);
      }
      const resolutions = switched.resolutions?.resolutions ?? [];
      this.emit('switch_display', {
        display: String(display),
        x: String(switched.x),
        y: String(switched.y),
        width: String(switched.width),
        height: String(switched.height),
        cursor_embedded: switched.cursor_embedded ? '1' : '0',
        resolutions: JSON.stringify(resolutions),
        original_width: String(switched.original_resolution?.width ?? switched.width),
        original_height: String(switched.original_resolution?.height ?? switched.height),
      });
      return;
    }
    if (misc.close_reason) {
      this.emit('msgbox', {
        type: 'error',
        title: 'Connection Error',
        text: misc.close_reason,
        link: '',
        hasRetry: '',
      });
      this.close();
      return;
    }
    if (misc.option) {
      // Remote-side option changes such as preferred codec are not needed by
      // the web surface; image quality and codec remain controller preferences.
      return;
    }
    if (misc.chat_message) {
      this.emit('chat_client_mode', { text: misc.chat_message.text });
      return;
    }
    if (misc.back_notification) {
      const notification = misc.back_notification;
      if (notification.block_input_state !== undefined) {
        const on =
          notification.block_input_state === 2 || notification.block_input_state === 4;
        this.emit('update_block_input_state', { input_state: on ? 'on' : 'off' });
      }
      return;
    }
    if (misc.uac !== undefined) {
      if (misc.uac) {
        this.emit('msgbox', {
          type: 'on-uac',
          title: 'Prompt',
          text: '',
          link: '',
          hasRetry: '',
        });
      }
      return;
    }
    if (misc.foreground_window_elevated) {
      this.emit('msgbox', {
        type: 'on-foreground-elevated',
        title: 'Prompt',
        text: '',
        link: '',
        hasRetry: '',
      });
    }
  }

  private permissionName(permission: number): string | undefined {
    switch (permission) {
      case 0:
        return 'keyboard';
      case 2:
        return 'clipboard';
      case 3:
        return 'audio';
      case 4:
        return 'file';
      case 5:
        return 'restart';
      case 6:
        return 'recording';
      case 7:
        return 'block_input';
      case 8:
        return 'privacy_mode';
      default:
        return undefined;
    }
  }

  private clipboardAllowed(): boolean {
    return (
      this.permissions.get('clipboard') !== false &&
      !this.storeFlag('disable-clipboard') &&
      this.toggles.get('view-only') !== true
    );
  }

  private peerSupportsMultiClipboard(): boolean {
    const version = this.peerInfo?.version ?? '';
    const platform = this.peerInfo?.platform ?? '';
    if (versionToNumber(version) < versionToNumber('1.3.0')) return false;
    if (platform === '' || platform === 'iOS') return false;
    if (
      platform === 'Android' &&
      versionToNumber(version) < versionToNumber('1.3.3')
    ) {
      return false;
    }
    return true;
  }

  private async sendClipboard(payload: ClipboardPayload): Promise<void> {
    const text = payload.text ?? '';
    if (payload.imagePng && payload.imagePng.length > 0) {
      const image = {
        content: payload.imagePng,
        compress: false,
        format: ClipboardFormat.ImagePng,
      };
      if (text && this.peerSupportsMultiClipboard()) {
        await this.send({
          multi_clipboards: {
            clipboards: [
              {
                content: new TextEncoder().encode(text),
                compress: false,
                format: ClipboardFormat.Text,
              },
              image,
            ],
          },
        });
      } else {
        await this.send({ clipboard: image });
      }
      return;
    }
    await this.send({
      clipboard: {
        content: new TextEncoder().encode(text),
        compress: false,
        format: ClipboardFormat.Text,
      },
    });
  }

  private async sendLocalClipboardWithFeedback(
    source: 'menu' | 'paste'
  ): Promise<boolean> {
    try {
      const sent = await this.clipboard.sendLocal();
      if (!sent && this.clipboardAllowed()) {
        this.emit('toast', {
          type: 'info',
          text: 'Clipboard access was not granted. Allow clipboard access in your browser and try again.',
          dur_msec: 5000,
        });
      }
      return sent;
    } catch (error) {
      if (source === 'menu' || source === 'paste') {
        this.reportFeatureError('Clipboard Error', errorText(error));
      }
      return false;
    }
  }

  private async pasteLocalClipboard(modifiers: {
    ctrl: boolean;
    shift: boolean;
    command: boolean;
  }): Promise<void> {
    await this.sendLocalClipboardWithFeedback('paste');
    this.sendPasteShortcut(modifiers);
  }

  private sendPasteShortcut(modifiers: {
    ctrl: boolean;
    shift: boolean;
    command: boolean;
  }): void {
    const mode = this.deps.store.get('option:session', 'keyboard_mode');
    if (mode === 'map') {
      const send = (usbHid: number, down: boolean, name = '') =>
        this.input.sendFlutterKey({ name, usbHid, lockModes: 0, down });
      if (modifiers.ctrl) send(0xe0, true);
      if (modifiers.shift) send(0xe1, true);
      if (modifiers.command) send(0xe3, true);
      send(0x19, true, 'v');
      send(0x19, false, 'v');
      if (modifiers.command) send(0xe3, false);
      if (modifiers.shift) send(0xe1, false);
      if (modifiers.ctrl) send(0xe0, false);
      return;
    }
    const modifiersPayload = {
      ctrl: modifiers.ctrl,
      shift: modifiers.shift,
      command: modifiers.command,
    };
    const codes: string[] = [];
    if (modifiers.ctrl) codes.push('VK_CONTROL');
    if (modifiers.shift) codes.push('VK_SHIFT');
    if (modifiers.command) codes.push('Meta');
    for (const name of codes) {
      this.input.sendInputKey(JSON.stringify({ name, down: 'true', ...modifiersPayload }));
    }
    this.input.sendInputKey(
      JSON.stringify({ name: 'VK_V', down: 'true', ...modifiersPayload })
    );
    this.input.sendInputKey(
      JSON.stringify({ name: 'VK_V', down: 'false', ...modifiersPayload })
    );
    for (const name of codes.slice().reverse()) {
      this.input.sendInputKey(JSON.stringify({ name, down: 'false', ...modifiersPayload }));
    }
  }

  private async syncLocalClipboard(): Promise<void> {
    if (this.state !== 'ready' || !this.clipboardAllowed()) return;
    if (this.clipboard.state.pending) return;
    const permissions = (globalThis as any).navigator?.permissions;
    if (typeof permissions?.query !== 'function') return;
    try {
      const status = await permissions.query({ name: 'clipboard-read' });
      if (!status || status.state !== 'granted') return;
    } catch (_) {
      return;
    }
    try {
      await this.clipboard.sendLocal({ onlyIfChanged: true });
    } catch (error) {
      console.warn('Clipboard sync failed', error);
    }
  }

  private handleMultiClipboards(multi: {
    clipboards?: Array<{
      compress: boolean;
      content: Uint8Array;
      format: ClipboardFormat;
      width?: number;
      height?: number;
    }>;
  }): void {
    this.handleClipboards(multi.clipboards ?? []);
  }

  private handleClipboard(clip: {
    compress: boolean;
    content: Uint8Array;
    format: ClipboardFormat;
    width?: number;
    height?: number;
  }): void {
    this.handleClipboards([clip]);
  }

  private handleClipboards(
    clipboards: Array<{
      compress: boolean;
      content: Uint8Array;
      format: ClipboardFormat;
      width?: number;
      height?: number;
    }>
  ): void {
    if (
      !clipboards.some(
        (clip) =>
          clip.format === ClipboardFormat.Text ||
          clip.format === ClipboardFormat.ImagePng ||
          clip.format === ClipboardFormat.ImageRgba
      )
    ) {
      return;
    }
    if (!this.clipboardAllowed()) return;
    void this.clipboard.receiveRemoteClipboards(clipboards).catch((error) => {
      console.warn('Clipboard write failed', error);
    });
  }

  private handleCursorData(cursor: {
    id: number;
    hotx: number;
    hoty: number;
    width: number;
    height: number;
    colors: Uint8Array;
  }): void {
    const generation = this.generation;
    void (async () => {
      try {
        let colors = cursor.colors;
        if (colors.length > 0) {
          const { decompressZstd } = await import('./zstd');
          colors = await decompressZstd(colors);
        }
        if (generation !== this.generation) return;
        const callback = (globalThis as any).onCursorData;
        if (typeof callback === 'function') {
          callback(
            String(cursor.id),
            cursor.hotx,
            cursor.hoty,
            cursor.width,
            cursor.height,
            colors
          );
        }
      } catch (error) {
        console.warn('Cursor data decode failed', error);
      }
    })();
  }

  private handleVideoFrame(frame: any): void {
    const display = intValue(frame.display, 0);
    const processFrames = (container: any, codec: 'vp9' | 'vp8'): void => {
      if (!container) return;
      this.quality.setCodec(codec);
      for (const encoded of container.frames ?? []) {
        this.video.accept({
          display,
          codec,
          key: !!encoded.key,
          timestamp: Number(encoded.pts) || 0,
          data: encoded.data,
        });
      }
    };
    try {
      if (frame.vp9s) processFrames(frame.vp9s, 'vp9');
      else if (frame.vp8s) processFrames(frame.vp8s, 'vp8');
      else if (frame.h264s || frame.h265s || frame.av1s || frame.rgb || frame.yuv) {
        if (!this.videoFailureReported) {
          this.videoFailureReported = true;
          this.reportFeatureError(
            'Video Error',
            'Unsupported video codec from the remote peer; only VP9 and VP8 are supported.'
          );
        }
      }
    } catch (error) {
      console.warn('Video pipeline failed', error);
      if (!this.videoFailureReported) {
        this.videoFailureReported = true;
        this.reportFeatureError('Video Error', errorText(error));
      }
    }
  }

  private sendLoginRequest(
    password: Uint8Array,
    osUsername: string,
    osPassword: string
  ): void {
    const option = this.buildOptionMessage();
    const supportedDecoding = {
      ability_vp9: 1,
      ability_vp8: 1,
      ability_h264: 0,
      ability_h265: 0,
      ability_av1: 0,
      prefer: 0,
    } as any;
    const login: any = {
      username: this.request?.peerId ?? '',
      password,
      my_id: this.deps.store.rawGet('my-id') || 'WebClient',
      my_name: this.deps.store.rawGet('my-name') || 'Web Client',
      my_platform: 'Web',
      option: { ...option, supported_decoding: supportedDecoding },
      video_ack_required: false,
      session_id: Number(this.connectionSessionId) || Date.now(),
      version: WEB_CLIENT_VERSION,
      os_login:
        osUsername || osPassword ? { username: osUsername, password: osPassword } : undefined,
    };
    if (this.request?.kind === 'file') {
      login.file_transfer = { dir: '', show_hidden: true };
    } else if (this.request?.kind === 'terminal') {
      login.terminal = { service_id: this.common.get('terminal_service_id') ?? '' };
    }
    void this.send({ login_request: login });
  }

  private buildOptionMessage(): OptionMessage {
    const option: Partial<OptionMessage> = {};
    if (this.lastImageQuality === 'low') option.image_quality = ImageQuality.Low;
    else if (this.lastImageQuality === 'best') option.image_quality = ImageQuality.Best;
    else if (this.lastImageQuality === 'balanced') option.image_quality = ImageQuality.Balanced;
    else if (this.lastImageQuality === 'custom') {
      option.custom_image_quality = this.lastCustomQuality << 8;
      option.custom_fps = this.lastCustomFps;
    }
    if (this.toggles.get('disable-clipboard') || this.storeFlag('disable-clipboard')) {
      option.disable_clipboard = 2;
    }
    if (this.toggles.get('disable-audio')) option.disable_audio = 2;
    if (this.toggles.get('show-remote-cursor')) option.show_remote_cursor = 2;
    if (this.toggles.get('privacy-mode')) option.privacy_mode = 2;
    if (this.toggles.get('enable-file-copy-paste')) option.enable_file_transfer = 2;
    if (this.toggles.get('lock-after-session-end')) option.lock_after_session_end = 2;
    if (this.toggles.get('show-my-cursor')) option.show_my_cursor = 2;
    return OptionMessage.fromPartial(option);
  }

  private storeFlag(name: string): boolean {
    return this.deps.store.get('option:session', name) === 'Y' ||
      this.deps.store.get('option:local', name) === 'Y';
  }

  private handleSessionOption(name: string, value: unknown): void {
    if (!name) return;
    if (name === 'image-quality' || name === 'image_quality') {
      this.setImageQuality(String(value ?? 'balanced'));
    } else if (name === 'custom_image_quality') {
      this.lastCustomQuality = Math.max(0, Math.min(100, intValue(value, 50)));
    } else if (name === 'custom-fps') {
      this.lastCustomFps = Math.max(5, Math.min(120, intValue(value, 30)));
    } else if (name === 'keyboard_mode') {
      // Keyboard mode is enforced by the Flutter UI; the wire format is fixed.
    }
  }

  private setImageQuality(value: string): void {
    this.lastImageQuality = value || 'balanced';
    this.writeSessionOption('image-quality', this.lastImageQuality);
    let imageQuality = ImageQuality.NotSet;
    if (this.lastImageQuality === 'low') imageQuality = ImageQuality.Low;
    else if (this.lastImageQuality === 'best') imageQuality = ImageQuality.Best;
    else if (this.lastImageQuality === 'balanced') imageQuality = ImageQuality.Balanced;
    if (this.lastImageQuality === 'custom') {
      void this.send({
        misc: {
          option: {
            custom_image_quality: this.lastCustomQuality << 8,
            custom_fps: this.lastCustomFps,
          },
        },
      });
    } else {
      void this.send({ misc: { option: { image_quality: imageQuality } } });
    }
  }

  private sendOptionMessage(option: Partial<OptionMessage>): void {
    void this.send({ misc: { option } });
  }

  private writeSessionOption(name: string, value: string): void {
    try {
      this.deps.store.set(
        'option:session',
        JSON.stringify({ name, value })
      );
    } catch (_) {
      // A storage quota failure must not break an active session.
    }
  }

  private async selectFiles(isFolder: boolean): Promise<void> {
    try {
      const entries = await this.picker.select(isFolder);
      for (const entry of entries) {
        this.emit('selected_files', {
          handleIndex: String(entry.handleIndex),
          file: JSON.stringify(entry.entry),
        });
      }
    } catch (error) {
      this.reportFeatureError('File Selection', errorText(error));
    }
  }

  private async resolveUpload(request: TransferRequest): Promise<UploadSource> {
    if (request.handleIndex === undefined || request.handleIndex < 0) {
      throw new Error('No local file selection was provided');
    }
    const source = await this.picker.sourceFor(request.handleIndex);
    return {
      files: source.files,
      isDirectory: source.isDirectory,
      emptyDirs: source.emptyDirs,
    };
  }

  private reportConnectionError(text: string): void {
    this.quality.stop();
    this.emit('msgbox', {
      type: 'error',
      title: 'Connection Error',
      text,
      link: '',
      hasRetry: '',
    });
  }

  private reportFeatureError(title: string, text: string): void {
    this.emit('msgbox', {
      type: 'error',
      title,
      text,
      link: '',
      hasRetry: '',
    });
  }

  private emit(name: string, payload: Record<string, unknown>): void {
    this.deps.events.emit(name, payload);
  }

  private send(message: DeepPartial<Message>): Promise<void> {
    const generation = this.generation;
    const task = this.outbound
      .catch(() => {})
      .then(async () => {
        if (generation !== this.generation) return;
        const relay = this.relay;
        if (!relay) return;
        const bytes = Message.encode(Message.fromPartial(message)).finish();
        const payload = this.cipher ? this.cipher.seal(bytes) : bytes;
        await relay.send(payload);
      })
      .catch((error) => {
        if (generation !== this.generation) return;
        if (this.state === 'closed' || this.state === 'error') return;
        this.state = 'error';
        this.reportConnectionError(errorText(error));
      });
    this.outbound = task;
    return task;
  }
}
