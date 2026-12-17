import { encodeWebRtcMessage } from './webrtc_transport';

export const OFFER_FINGERPRINT =
  'sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';
export const ANSWER_FINGERPRINT =
  'sha-256 00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11';

export const DEFAULT_HOST_CANDIDATE = 'candidate:1 1 udp 2113937151 192.168.1.2 50000 typ host';

export function testOfferSdp(): string {
  return [
    'v=0',
    'a=ice-ufrag:localufrag',
    'a=ice-pwd:localpassword1234567890',
    `a=fingerprint:${OFFER_FINGERPRINT}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=sctp-port:5000',
    '',
  ].join('\r\n');
}

export function testAnswerSdp(fingerprint = ANSWER_FINGERPRINT): string {
  return [
    'v=0',
    `a=fingerprint:${fingerprint}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=sctp-port:5000',
    '',
  ].join('\r\n');
}

export function testAnswerEndpoint(fingerprint = ANSWER_FINGERPRINT): string {
  const json = JSON.stringify({ type: 'answer', sdp: testAnswerSdp(fingerprint), ice_policy: 'all' });
  return `webrtc://${Buffer.from(json).toString('base64')}`;
}

export class FakeDataChannel {
  label = 'bootstrap';
  binaryType = '';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  ordered = true;
  maxRetransmits: number | null = null;
  maxPacketLifeTime: number | null = null;
  readyState = 'connecting';
  sent: Uint8Array[] = [];
  closeCount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;

  send(bytes: Uint8Array): void {
    this.sent.push(new Uint8Array(bytes));
  }

  close(): void {
    this.closeCount++;
    this.readyState = 'closed';
  }

  openNow(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  emitClose(): void {
    this.readyState = 'closed';
    this.onclose?.();
  }

  emitMessage(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes);
    this.onmessage?.({ data: copy.buffer });
  }

  emitRaw(data: unknown): void {
    this.onmessage?.({ data } as unknown as { data: ArrayBuffer });
  }

  emitRustDeskMessage(bytes: Uint8Array): void {
    for (const frame of encodeWebRtcMessage(bytes)) this.emitMessage(frame);
  }

  lowerBuffer(amount?: number): void {
    if (amount !== undefined) this.bufferedAmount = amount;
    this.onbufferedamountlow?.();
  }
}

export class FakePeerConnection {
  connectionState = 'new';
  iceConnectionState = 'new';
  channel = new FakeDataChannel();
  channelLabel?: string;
  channelInit?: RTCDataChannelInit;
  createOfferCount = 0;
  candidates: RTCIceCandidateInit[] = [];
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  stats: Array<Record<string, unknown>> = [];
  closeCount = 0;
  offerSdp = testOfferSdp();
  onicecandidate: ((event: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void) | null =
    null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  createDataChannel(label = 'bootstrap', init: RTCDataChannelInit = {}): RTCDataChannel {
    this.channelLabel = label;
    this.channelInit = init;
    this.channel.label = label;
    this.channel.ordered = init.ordered ?? true;
    this.channel.maxRetransmits = init.maxRetransmits ?? null;
    this.channel.maxPacketLifeTime = init.maxPacketLifeTime ?? null;
    return this.channel as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.createOfferCount++;
    return { type: 'offer', sdp: this.offerSdp };
  }

  async setLocalDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = value;
  }

  async setRemoteDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = value;
  }

  async addIceCandidate(value: RTCIceCandidateInit): Promise<void> {
    this.candidates.push(value);
  }

  async getStats(): Promise<{ forEach(cb: (report: Record<string, unknown>) => void): void }> {
    return { forEach: (cb) => this.stats.forEach(cb) };
  }

  close(): void {
    this.closeCount++;
    this.connectionState = 'closed';
  }

  emitCandidate(candidate = DEFAULT_HOST_CANDIDATE): void {
    this.onicecandidate?.({
      candidate: { toJSON: () => ({ candidate, sdpMid: '0', sdpMLineIndex: 0 }) },
    });
  }

  emitEndOfCandidates(): void {
    this.onicecandidate?.({ candidate: null });
  }

  emitConnectionState(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  emitIceConnectionState(state: string): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
}

export function setFakeStats(
  peer: FakePeerConnection,
  remoteType = 'host',
  localType = 'host'
): void {
  peer.stats = [
    {
      id: 'pair',
      type: 'candidate-pair',
      state: 'succeeded',
      nominated: true,
      localCandidateId: 'local',
      remoteCandidateId: 'remote',
    },
    { id: 'local', type: 'local-candidate', candidateType: localType },
    { id: 'remote', type: 'remote-candidate', candidateType: remoteType },
  ];
}
