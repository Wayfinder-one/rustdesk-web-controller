const WEBRTC_PREFIX = 'webrtc://';
const FRAG_END = 0;
const FRAG_MORE = 1;
const WEBRTC_LOW_WATERMARK = 1024 * 1024;
const MAX_LOCAL_CANDIDATES = 64;
const DIRECT_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx']);
const UTF8_ENCODER = new TextEncoder();
const FINGERPRINT_PREFIX = 'a=fingerprint:';

export const MAX_WEBRTC_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MAX_WEBRTC_FRAGMENT_PAYLOAD = 60000;
export const MAX_WEBRTC_CANDIDATE_JSON_BYTES = 64 * 1024;
export const WEBRTC_OPEN_TIMEOUT_MS = 15000;

export interface WebRtcOffer {
  endpoint: string;
  sessionKey: string;
}

export interface WebRtcAnswer {
  description: RTCSessionDescriptionInit;
  fingerprint: string;
}

function encodeBase64Utf8(value: string): string {
  const bytes = UTF8_ENCODER.encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function decodeBase64Utf8(value: string): string {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function fingerprintFromLines(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!line.startsWith(FINGERPRINT_PREFIX)) continue;
    const value = line.slice(FINGERPRINT_PREFIX.length).trim();
    if (value) return value;
  }
  return undefined;
}

function fingerprintFromSdp(sdp: string): string {
  const lines = sdp.split(/\r?\n/);
  const firstMedia = lines.findIndex((line) => line.startsWith('m='));
  const session = fingerprintFromLines(firstMedia < 0 ? lines : lines.slice(0, firstMedia));
  if (session) return session;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('m=application')) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].startsWith('m=')) {
        end = j;
        break;
      }
    }
    const media = fingerprintFromLines(lines.slice(i, end));
    if (media) return media;
  }
  throw new Error('DTLS fingerprint unavailable');
}

function withoutCandidates(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('a=candidate:') && trimmed !== 'a=end-of-candidates';
    })
    .join('\r\n');
}

export function canonicalDtlsFingerprint(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error('DTLS fingerprint unavailable');
  const parts = trimmed.split(/\s+/);
  if (parts[0].toLowerCase() !== 'sha-256') {
    throw new Error('Unsupported DTLS fingerprint');
  }
  if (parts.length !== 2) throw new Error('Invalid DTLS fingerprint');
  const compact = parts[1].replace(/:/g, '');
  if (!/^[0-9A-Fa-f]{64}$/.test(compact)) throw new Error('Invalid DTLS fingerprint');
  const octets = compact.match(/.{2}/g) as string[];
  return `sha-256 ${octets.join(':').toUpperCase()}`;
}

export function createOfferEndpoint(offer: RTCSessionDescriptionInit): WebRtcOffer {
  if (!offer || offer.type !== 'offer' || typeof offer.sdp !== 'string' || !offer.sdp) {
    throw new Error('WebRTC offer required');
  }
  const sessionKey = fingerprintFromSdp(offer.sdp);
  canonicalDtlsFingerprint(sessionKey);
  const envelope = JSON.stringify({
    type: 'offer',
    sdp: withoutCandidates(offer.sdp),
    ice_policy: 'all',
  });
  return { endpoint: `${WEBRTC_PREFIX}${encodeBase64Utf8(envelope)}`, sessionKey };
}

export function parseAnswerEndpoint(endpoint: string): WebRtcAnswer {
  if (typeof endpoint !== 'string' || !endpoint.startsWith(WEBRTC_PREFIX)) {
    throw new Error('Invalid WebRTC endpoint');
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(decodeBase64Utf8(endpoint.slice(WEBRTC_PREFIX.length)));
  } catch (_) {
    throw new Error('Invalid WebRTC endpoint');
  }
  const value = envelope as { type?: unknown; sdp?: unknown } | null;
  if (
    !value ||
    typeof value !== 'object' ||
    value.type !== 'answer' ||
    typeof value.sdp !== 'string' ||
    !value.sdp
  ) {
    throw new Error('Invalid WebRTC answer');
  }
  const description: RTCSessionDescriptionInit = { type: 'answer', sdp: value.sdp };
  return { description, fingerprint: fingerprintFromSdp(value.sdp) };
}

export function encodeWebRtcMessage(bytes: Uint8Array): Uint8Array[] {
  if (bytes.byteLength > MAX_WEBRTC_MESSAGE_BYTES) throw new RangeError('frame too large');
  const frames: Uint8Array[] = [];
  let offset = 0;
  do {
    const end = Math.min(offset + MAX_WEBRTC_FRAGMENT_PAYLOAD, bytes.byteLength);
    const last = end === bytes.byteLength;
    const frame = new Uint8Array(1 + end - offset);
    frame[0] = last ? FRAG_END : FRAG_MORE;
    frame.set(bytes.subarray(offset, end), 1);
    frames.push(frame);
    offset = end;
  } while (offset < bytes.byteLength);
  return frames;
}

export class WebRtcReassembler {
  private chunks: Uint8Array[] = [];
  private size = 0;

  reset(): void {
    this.chunks = [];
    this.size = 0;
  }

  push(frame: Uint8Array): Uint8Array | null {
    try {
      if (frame.byteLength === 0) throw new Error('invalid fragment header');
      const flag = frame[0];
      if (flag !== FRAG_END && flag !== FRAG_MORE) throw new Error('invalid fragment header');
      if (flag === FRAG_MORE && frame.byteLength === 1) {
        throw new Error('empty continuation fragment');
      }
      const payloadLength = frame.byteLength - 1;
      if (this.size + payloadLength > MAX_WEBRTC_MESSAGE_BYTES) {
        throw new RangeError('frame too large');
      }
      if (flag === FRAG_MORE) {
        this.chunks.push(frame.slice(1));
        this.size += payloadLength;
        return null;
      }
      const output = new Uint8Array(this.size + payloadLength);
      let offset = 0;
      for (const chunk of this.chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
      }
      output.set(frame.subarray(1), offset);
      this.reset();
      return output;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
}

export type LocalCandidateHandler = (sessionKey: string, candidateJson: string) => void;

export interface WebRtcOffererOptions {
  peerConnection?: RTCPeerConnection;
  onLocalCandidate?: LocalCandidateHandler;
  openTimeoutMs?: number;
}

interface DrainWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface StatsReport {
  id?: string;
  type?: string;
  state?: string;
  nominated?: boolean;
  selected?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class WebRtcOfferer {
  onMessage: ((bytes: Uint8Array) => void) | null = null;
  onClose: (() => void) | null = null;
  private readonly reassembler = new WebRtcReassembler();
  private readonly drainWaiters = new Set<DrainWaiter>();
  private terminal?: Error;
  private opened = false;
  private openPromise?: Promise<void>;
  private resolveOpen?: () => void;
  private rejectOpen?: (error: Error) => void;
  private openTimer?: ReturnType<typeof setTimeout>;
  private outbound: Promise<void> = Promise.resolve();
  private answerFingerprint = '';
  private answerApplied = false;
  private localCandidateHandler?: LocalCandidateHandler;
  private localCandidateBacklog: string[] = [];
  private localCandidatesStarted = false;
  private localCandidatesFlushed = false;

  private constructor(
    private readonly peer: RTCPeerConnection,
    private readonly channel: RTCDataChannel,
    public readonly endpoint: string,
    public readonly sessionKey: string,
    onLocalCandidate: LocalCandidateHandler | undefined,
    private readonly openTimeoutMs: number
  ) {
    this.localCandidateHandler = onLocalCandidate;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = WEBRTC_LOW_WATERMARK;
    if (channel.readyState === 'open') this.opened = true;

    channel.onopen = () => this.handleOpen();
    channel.onclose = () => this.fail(new Error('WebRTC data channel closed'));
    channel.onmessage = (event: MessageEvent) => this.handleMessage(event);
    channel.onbufferedamountlow = () => this.flushDrainWaiters();

    peer.onicecandidate = (event: RTCPeerConnectionIceEvent) => this.handleLocalCandidate(event);
    peer.onconnectionstatechange = () => {
      const state = peer.connectionState;
      if (state === 'failed' || state === 'closed') this.fail(new Error(`WebRTC ${state}`));
    };
    peer.oniceconnectionstatechange = () => {
      const state = peer.iceConnectionState;
      if (state === 'failed' || state === 'closed') this.fail(new Error(`WebRTC ICE ${state}`));
    };
  }

  static async create(options: WebRtcOffererOptions = {}): Promise<WebRtcOfferer> {
    const peer = options.peerConnection ?? new RTCPeerConnection({ iceServers: [] });
    let channel: RTCDataChannel | undefined;
    let result: WebRtcOfferer | undefined;
    try {
      channel = peer.createDataChannel('bootstrap');
      const offer = await peer.createOffer();
      const encoded = createOfferEndpoint(offer);
      // Install channel and PeerConnection handlers before setLocalDescription starts gathering.
      result = new WebRtcOfferer(
        peer,
        channel,
        encoded.endpoint,
        encoded.sessionKey,
        options.onLocalCandidate,
        options.openTimeoutMs ?? WEBRTC_OPEN_TIMEOUT_MS
      );
      await peer.setLocalDescription(offer);
      return result;
    } catch (error) {
      if (result) {
        result.close();
      } else {
        if (channel) {
          try {
            channel.close();
          } catch (_) {
            // The channel may already be unusable.
          }
        }
        try {
          peer.close();
        } catch (_) {
          // The peer may already be unusable.
        }
      }
      throw error;
    }
  }

  get remoteFingerprint(): string {
    return this.answerFingerprint;
  }

  startLocalCandidates(): void {
    if (this.terminal || this.localCandidatesStarted || !this.localCandidateHandler) return;
    this.localCandidatesStarted = true;
    this.flushLocalCandidates();
  }

  async setAnswer(endpoint: string): Promise<void> {
    if (this.terminal) throw this.terminal;
    const answer = parseAnswerEndpoint(endpoint);
    await this.peer.setRemoteDescription(answer.description);
    if (this.terminal) throw this.terminal;
    this.answerFingerprint = answer.fingerprint;
    this.answerApplied = true;
    this.flushLocalCandidates();
  }

  async addRemoteCandidate(json: string): Promise<void> {
    if (this.terminal) throw this.terminal;
    if (typeof json !== 'string' || !json) throw new Error('Invalid ICE candidate');
    if (UTF8_ENCODER.encode(json).byteLength > MAX_WEBRTC_CANDIDATE_JSON_BYTES) {
      throw new RangeError('ICE candidate too large');
    }
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch (_) {
      throw new Error('Invalid ICE candidate');
    }
    const candidate = value as RTCIceCandidateInit | null;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      typeof candidate.candidate !== 'string' ||
      !candidate.candidate.trim()
    ) {
      throw new Error('Invalid ICE candidate');
    }
    await this.peer.addIceCandidate(candidate);
    if (this.terminal) throw this.terminal;
  }

  async open(): Promise<void> {
    if (this.terminal) throw this.terminal;
    if (this.opened) return;
    if (this.channel.readyState === 'open') {
      this.opened = true;
      this.clearOpenTimer();
      return;
    }
    if (this.openPromise) return this.openPromise;
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
      this.openTimer = setTimeout(() => {
        this.openTimer = undefined;
        this.fail(new Error('WebRTC open timeout'));
      }, this.openTimeoutMs);
    });
    return this.openPromise;
  }

  send(bytes: Uint8Array): Promise<void> {
    if (this.terminal) return Promise.reject(this.terminal);
    const task = this.outbound.then(() => this.sendInner(bytes));
    this.outbound = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  async isDirect(): Promise<boolean> {
    if (this.terminal) return false;
    try {
      const stats = await this.peer.getStats();
      if (this.terminal) return false;
      const reports: StatsReport[] = [];
      stats.forEach((report) => {
        reports.push(report as StatsReport);
      });
      const byId = new Map<string, StatsReport>();
      for (const report of reports) {
        if (typeof report.id === 'string') byId.set(report.id, report);
      }
      for (const pair of reports) {
        if (pair.type !== 'candidate-pair' || pair.state !== 'succeeded') continue;
        if (pair.nominated !== true && pair.selected !== true) continue;
        if (!pair.localCandidateId || !pair.remoteCandidateId) continue;
        const local = byId.get(pair.localCandidateId);
        const remote = byId.get(pair.remoteCandidateId);
        if (!local || !remote) continue;
        if (
          DIRECT_CANDIDATE_TYPES.has(local.candidateType ?? '') &&
          DIRECT_CANDIDATE_TYPES.has(remote.candidateType ?? '')
        ) {
          return true;
        }
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  close(): void {
    this.finish(new Error('closed'), false);
  }

  private handleOpen(): void {
    if (this.terminal || this.opened) return;
    this.opened = true;
    this.clearOpenTimer();
    const resolveOpen = this.resolveOpen;
    this.resolveOpen = undefined;
    this.rejectOpen = undefined;
    resolveOpen?.();
  }

  private handleMessage(event: MessageEvent): void {
    if (this.terminal) return;
    if (!(event.data instanceof ArrayBuffer)) return;
    let message: Uint8Array | null;
    try {
      message = this.reassembler.push(new Uint8Array(event.data));
    } catch (error) {
      this.fail(asError(error));
      return;
    }
    if (message !== null && !this.terminal) this.onMessage?.(message);
  }

  private handleLocalCandidate(event: RTCPeerConnectionIceEvent): void {
    if (this.terminal || !event.candidate || !this.localCandidateHandler) return;
    let json: string;
    try {
      const candidate = event.candidate.toJSON();
      if (!candidate || typeof candidate.candidate !== 'string' || !candidate.candidate.trim()) {
        return;
      }
      json = JSON.stringify(candidate) ?? '';
    } catch (_) {
      return;
    }
    if (!json) return;
    if (UTF8_ENCODER.encode(json).byteLength > MAX_WEBRTC_CANDIDATE_JSON_BYTES) return;
    if (this.localCandidatesStarted && this.answerApplied) {
      this.localCandidateHandler(this.sessionKey, json);
      return;
    }
    if (this.localCandidateBacklog.length >= MAX_LOCAL_CANDIDATES) {
      this.localCandidateBacklog.shift();
    }
    this.localCandidateBacklog.push(json);
  }

  private flushLocalCandidates(): void {
    if (
      this.terminal ||
      !this.localCandidateHandler ||
      !this.localCandidatesStarted ||
      !this.answerApplied ||
      this.localCandidatesFlushed
    ) {
      return;
    }
    this.localCandidatesFlushed = true;
    const handler = this.localCandidateHandler;
    const pending = this.localCandidateBacklog;
    this.localCandidateBacklog = [];
    for (const json of pending) handler(this.sessionKey, json);
  }

  private async sendInner(bytes: Uint8Array): Promise<void> {
    if (this.terminal) throw this.terminal;
    if (!this.opened || this.channel.readyState !== 'open') {
      throw new Error('WebRTC data channel is not open');
    }
    const frames = encodeWebRtcMessage(bytes);
    for (const frame of frames) {
      await this.drain();
      if (this.terminal) throw this.terminal;
      if (this.channel.readyState !== 'open') {
        throw new Error('WebRTC data channel is not open');
      }
      try {
        this.channel.send(frame);
      } catch (error) {
        const failure = asError(error);
        this.fail(failure);
        throw failure;
      }
    }
  }

  private async drain(): Promise<void> {
    while (this.channel.bufferedAmount > WEBRTC_LOW_WATERMARK) {
      if (this.terminal) throw this.terminal;
      await new Promise<void>((resolve, reject) => {
        const waiter: DrainWaiter = {
          resolve: () => {
            this.drainWaiters.delete(waiter);
            resolve();
          },
          reject: (error) => {
            this.drainWaiters.delete(waiter);
            reject(error);
          },
        };
        this.drainWaiters.add(waiter);
      });
    }
    if (this.terminal) throw this.terminal;
  }

  private flushDrainWaiters(): void {
    const error = this.terminal;
    for (const waiter of [...this.drainWaiters]) {
      if (error) waiter.reject(error);
      else if (this.channel.bufferedAmount <= WEBRTC_LOW_WATERMARK) waiter.resolve();
    }
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== undefined) {
      clearTimeout(this.openTimer);
      this.openTimer = undefined;
    }
  }

  private fail(error: Error): void {
    this.finish(error, true);
  }

  private finish(error: Error, notify: boolean): void {
    if (this.terminal) return;
    this.terminal = error;
    this.clearOpenTimer();
    const rejectOpen = this.rejectOpen;
    this.resolveOpen = undefined;
    this.rejectOpen = undefined;
    rejectOpen?.(error);
    this.flushDrainWaiters();
    this.reassembler.reset();
    this.localCandidateBacklog = [];
    this.localCandidateHandler = undefined;

    this.peer.onicecandidate = null;
    this.peer.onconnectionstatechange = null;
    this.peer.oniceconnectionstatechange = null;
    this.channel.onopen = null;
    this.channel.onclose = null;
    this.channel.onmessage = null;
    this.channel.onbufferedamountlow = null;

    try {
      this.channel.close();
    } catch (_) {
      // Closing an already closed channel is harmless.
    }
    try {
      this.peer.close();
    } catch (_) {
      // Closing an already closed peer is harmless.
    }
    this.onMessage = null;
    const onClose = this.onClose;
    this.onClose = null;
    if (notify) onClose?.();
  }
}
