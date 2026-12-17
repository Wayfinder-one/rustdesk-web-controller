import {
  canonicalDtlsFingerprint,
  createOfferEndpoint,
  encodeWebRtcMessage,
  MAX_WEBRTC_CANDIDATE_JSON_BYTES,
  MAX_WEBRTC_MESSAGE_BYTES,
  parseAnswerEndpoint,
  WebRtcOfferer,
  WebRtcReassembler,
  WEBRTC_OPEN_TIMEOUT_MS,
} from './webrtc_transport';
import type { WebRtcOffererOptions } from './webrtc_transport';
import {
  ANSWER_FINGERPRINT,
  FakePeerConnection,
  OFFER_FINGERPRINT,
  setFakeStats,
  testAnswerEndpoint,
  testAnswerSdp,
  testOfferSdp,
} from './test_webrtc';

const LOW_WATERMARK = 1024 * 1024;
const MAX_LOCAL_CANDIDATES = 64;

function offerSdpWithCandidates(): string {
  return [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    'a=ice-ufrag:localufrag',
    'a=ice-pwd:localpassword1234567890',
    `a=fingerprint:${OFFER_FINGERPRINT}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=candidate:1 1 udp 2113937151 192.168.1.2 50000 typ host',
    'a=end-of-candidates',
    'a=sctp-port:5000',
    '',
  ].join('\r\n');
}

function asPeer(value: FakePeerConnection): RTCPeerConnection {
  return value as unknown as RTCPeerConnection;
}

function candidateJson(candidate: string): string {
  return JSON.stringify({ candidate, sdpMid: '0', sdpMLineIndex: 0 });
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function openOfferer(
  peer: FakePeerConnection = new FakePeerConnection(),
  options: WebRtcOffererOptions = {}
): Promise<WebRtcOfferer> {
  const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer), ...options });
  await offerer.setAnswer(testAnswerEndpoint());
  offerer.startLocalCandidates();
  const opening = offerer.open();
  peer.channel.openNow();
  await opening;
  return offerer;
}

describe('WebRTC endpoint codec', () => {
  test('offer endpoint strips candidates and keeps the raw session key', () => {
    const result = createOfferEndpoint({ type: 'offer', sdp: offerSdpWithCandidates() });
    const envelope = JSON.parse(
      Buffer.from(result.endpoint.slice('webrtc://'.length), 'base64').toString('utf8')
    );
    expect(result.endpoint.startsWith('webrtc://')).toBe(true);
    expect(result.sessionKey).toBe(OFFER_FINGERPRINT);
    expect(envelope.type).toBe('offer');
    expect(envelope.ice_policy).toBe('all');
    expect(envelope.sdp).not.toContain('a=candidate:');
    expect(envelope.sdp).not.toContain('a=end-of-candidates');
    expect(envelope.sdp).toContain('a=ice-ufrag:localufrag');
    expect(envelope.sdp).toContain(`a=fingerprint:${OFFER_FINGERPRINT}`);
  });

  test('offer session key preserves the raw fingerprint casing', () => {
    const raw = OFFER_FINGERPRINT.replace('AA:BB', 'aa:bb');
    const sdp = testOfferSdp().replace(OFFER_FINGERPRINT, raw);
    const result = createOfferEndpoint({ type: 'offer', sdp });
    expect(result.sessionKey).toBe(raw);
    expect(result.sessionKey).not.toBe(canonicalDtlsFingerprint(raw));
  });

  test('fingerprint falls back to the application media section', () => {
    const offer = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      `a=fingerprint:${OFFER_FINGERPRINT}`,
      'a=sctp-port:5000',
      '',
    ].join('\r\n');
    expect(createOfferEndpoint({ type: 'offer', sdp: offer }).sessionKey).toBe(OFFER_FINGERPRINT);

    const answer = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      `a=fingerprint:${ANSWER_FINGERPRINT}`,
      'a=sctp-port:5000',
      '',
    ].join('\r\n');
    const endpoint = `webrtc://${Buffer.from(
      JSON.stringify({ type: 'answer', sdp: answer, ice_policy: 'all' })
    ).toString('base64')}`;
    expect(parseAnswerEndpoint(endpoint)).toEqual({
      description: { type: 'answer', sdp: answer },
      fingerprint: ANSWER_FINGERPRINT,
    });
  });

  test('answer endpoint returns the browser description and its raw fingerprint', () => {
    const answer = parseAnswerEndpoint(testAnswerEndpoint());
    expect(answer.description).toEqual({ type: 'answer', sdp: testAnswerSdp() });
    expect(Object.keys(answer.description).sort()).toEqual(['sdp', 'type']);
    expect(answer.fingerprint).toBe(ANSWER_FINGERPRINT);
    expect(canonicalDtlsFingerprint(answer.fingerprint.toLowerCase())).toBe(
      canonicalDtlsFingerprint(ANSWER_FINGERPRINT)
    );
  });

  test('canonicalDtlsFingerprint normalizes sha-256 fingerprints', () => {
    const hex = ANSWER_FINGERPRINT.split(' ')[1];
    expect(canonicalDtlsFingerprint(ANSWER_FINGERPRINT)).toBe(ANSWER_FINGERPRINT);
    expect(canonicalDtlsFingerprint(`SHA-256 ${hex.toLowerCase()}`)).toBe(ANSWER_FINGERPRINT);
    expect(canonicalDtlsFingerprint(` sha-256   ${hex.replace(/:/g, '').toLowerCase()} `)).toBe(
      ANSWER_FINGERPRINT
    );
  });

  test('malformed endpoints and offers fail closed', () => {
    expect(() => parseAnswerEndpoint('not-webrtc')).toThrow('Invalid WebRTC endpoint');
    expect(() => parseAnswerEndpoint('webrtc://%%%')).toThrow('Invalid WebRTC endpoint');
    expect(() =>
      parseAnswerEndpoint(`webrtc://${Buffer.from('{bad json').toString('base64')}`)
    ).toThrow('Invalid WebRTC endpoint');

    const offerEnvelope = Buffer.from(
      JSON.stringify({ type: 'offer', sdp: testOfferSdp(), ice_policy: 'all' })
    ).toString('base64');
    expect(() => parseAnswerEndpoint(`webrtc://${offerEnvelope}`)).toThrow('Invalid WebRTC answer');

    const emptyAnswer = Buffer.from(JSON.stringify({ type: 'answer', sdp: '' })).toString('base64');
    expect(() => parseAnswerEndpoint(`webrtc://${emptyAnswer}`)).toThrow('Invalid WebRTC answer');

    const noFingerprintAnswer = Buffer.from(
      JSON.stringify({
        type: 'answer',
        sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\r\n',
      })
    ).toString('base64');
    expect(() => parseAnswerEndpoint(`webrtc://${noFingerprintAnswer}`)).toThrow(
      'DTLS fingerprint unavailable'
    );

    expect(() => createOfferEndpoint({ type: 'answer', sdp: testAnswerSdp() })).toThrow(
      'WebRTC offer required'
    );
    expect(() => createOfferEndpoint({ type: 'offer' })).toThrow('WebRTC offer required');
    expect(() =>
      createOfferEndpoint({
        type: 'offer',
        sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\r\n',
      })
    ).toThrow('DTLS fingerprint unavailable');
    expect(() =>
      createOfferEndpoint({
        type: 'offer',
        sdp: offerSdpWithCandidates().replace(OFFER_FINGERPRINT, 'sha-1 AA:BB'),
      })
    ).toThrow('Unsupported DTLS fingerprint');
  });

  test('canonicalDtlsFingerprint rejects empty, unsupported and malformed values', () => {
    expect(() => canonicalDtlsFingerprint('')).toThrow('DTLS fingerprint unavailable');
    expect(() => canonicalDtlsFingerprint('   ')).toThrow('DTLS fingerprint unavailable');
    expect(() => canonicalDtlsFingerprint('sha-1 AA:BB')).toThrow('Unsupported DTLS fingerprint');
    expect(() => canonicalDtlsFingerprint(`md5 ${'AA:'.repeat(16)}`)).toThrow(
      'Unsupported DTLS fingerprint'
    );
    expect(() => canonicalDtlsFingerprint('sha-256')).toThrow('Invalid DTLS fingerprint');
    expect(() => canonicalDtlsFingerprint('sha-256 AA:BB')).toThrow('Invalid DTLS fingerprint');
    expect(() => canonicalDtlsFingerprint(`sha-256 ${'GG:'.repeat(32)}`)).toThrow(
      'Invalid DTLS fingerprint'
    );
    expect(() => canonicalDtlsFingerprint(`sha-256 ${'AA'.repeat(31)}`)).toThrow(
      'Invalid DTLS fingerprint'
    );
  });
});

describe('WebRTC DataChannel message framing', () => {
  test('empty, exact-boundary and multi-fragment messages round trip', () => {
    const expectedFrameLengths: Record<number, number[]> = {
      0: [1],
      1: [2],
      60000: [60001],
      60001: [60001, 2],
      120001: [60001, 60001, 2],
    };
    for (const size of [0, 1, 60000, 60001, 120001]) {
      const input = new Uint8Array(size);
      for (let i = 0; i < size; i++) input[i] = i % 251;
      const frames = encodeWebRtcMessage(input);
      expect(frames.map((frame) => frame.length)).toEqual(expectedFrameLengths[size]);
      expect(frames[frames.length - 1][0]).toBe(0);
      for (let i = 0; i < frames.length - 1; i++) expect(frames[i][0]).toBe(1);

      const receiver = new WebRtcReassembler();
      let output: Uint8Array | null = null;
      for (let i = 0; i < frames.length; i++) {
        output = receiver.push(frames[i]);
        if (i < frames.length - 1) expect(output).toBeNull();
      }
      expect(output).toEqual(input);
    }
  });

  test('reassembler rejects malformed fragments and recovers after reset', () => {
    const receiver = new WebRtcReassembler();
    expect(() => receiver.push(new Uint8Array([1]))).toThrow('empty continuation');
    expect(receiver.push(new Uint8Array([0, 9]))).toEqual(new Uint8Array([9]));
    expect(() => receiver.push(new Uint8Array([2, 1]))).toThrow('invalid fragment');
    expect(receiver.push(new Uint8Array([0, 8]))).toEqual(new Uint8Array([8]));
    expect(() => receiver.push(new Uint8Array(0))).toThrow('invalid fragment');
    expect(receiver.push(new Uint8Array([0]))).toEqual(new Uint8Array(0));
    expect(() => encodeWebRtcMessage(new Uint8Array(MAX_WEBRTC_MESSAGE_BYTES + 1))).toThrow(
      'frame too large'
    );
    expect(encodeWebRtcMessage(new Uint8Array(MAX_WEBRTC_MESSAGE_BYTES))).toHaveLength(280);
  });

  test('a message larger than the receive cap cannot accumulate and resets', () => {
    const receiver = new WebRtcReassembler();
    const continuation = new Uint8Array(60001);
    continuation[0] = 1;
    expect(() => {
      for (let i = 0; i <= MAX_WEBRTC_MESSAGE_BYTES / 60000; i++) receiver.push(continuation);
    }).toThrow('frame too large');
    expect(receiver.push(new Uint8Array([0, 5]))).toEqual(new Uint8Array([5]));

    const exact = new WebRtcReassembler();
    let output: Uint8Array | null = null;
    for (let offset = 0; offset < MAX_WEBRTC_MESSAGE_BYTES; offset += 60000) {
      const end = Math.min(offset + 60000, MAX_WEBRTC_MESSAGE_BYTES);
      const frame = new Uint8Array(1 + end - offset);
      frame[0] = end === MAX_WEBRTC_MESSAGE_BYTES ? 0 : 1;
      for (let i = offset; i < end; i++) frame[1 + i - offset] = i % 251;
      output = exact.push(frame);
    }
    expect(output).not.toBeNull();
    expect((output as unknown as Uint8Array).byteLength).toBe(MAX_WEBRTC_MESSAGE_BYTES);
  });

  test('reset discards a partial message and consecutive messages stay separated', () => {
    const receiver = new WebRtcReassembler();
    expect(receiver.push(new Uint8Array([1, 1, 2]))).toBeNull();
    receiver.reset();
    expect(receiver.push(new Uint8Array([0, 3]))).toEqual(new Uint8Array([3]));
    expect(receiver.push(new Uint8Array([1, 4, 5]))).toBeNull();
    expect(receiver.push(new Uint8Array([0, 6]))).toEqual(new Uint8Array([4, 5, 6]));
    expect(receiver.push(new Uint8Array([1, 9]))).toBeNull();
    expect(() => receiver.push(new Uint8Array([3]))).toThrow('invalid fragment');
    expect(receiver.push(new Uint8Array([0, 10]))).toEqual(new Uint8Array([10]));
  });
});

describe('WebRtcOfferer', () => {
  test('creates a bootstrap channel, exposes endpoint/sessionKey and installs handlers before setLocalDescription', async () => {
    const peer = new FakePeerConnection();
    const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
    expect(peer.channelLabel).toBe('bootstrap');
    expect(peer.channel.ordered).toBe(true);
    expect(peer.channel.maxRetransmits).toBeNull();
    expect(peer.channel.maxPacketLifeTime).toBeNull();
    expect(peer.channel.binaryType).toBe('arraybuffer');
    expect(peer.channel.bufferedAmountLowThreshold).toBe(LOW_WATERMARK);
    expect(peer.localDescription?.type).toBe('offer');
    expect(offerer.sessionKey).toBe(OFFER_FINGERPRINT);
    expect(offerer.endpoint).toBe(
      createOfferEndpoint(peer.localDescription as RTCSessionDescriptionInit).endpoint
    );
    expect(offerer.remoteFingerprint).toBe('');
    offerer.close();
  });

  test('a candidate emitted while setLocalDescription is pending is queued, not missed', async () => {
    const peer = new FakePeerConnection();
    peer.setLocalDescription = async (value: RTCSessionDescriptionInit) => {
      peer.localDescription = value;
      peer.emitCandidate('candidate:9 1 udp 1 10.0.0.9 51000 typ host');
    };
    const candidates: Array<{ key: string; json: string }> = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (key, json) => candidates.push({ key, json }),
    });
    expect(candidates).toHaveLength(0);
    await offerer.setAnswer(testAnswerEndpoint());
    offerer.startLocalCandidates();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].key).toBe(OFFER_FINGERPRINT);
    expect(JSON.parse(candidates[0].json)).toMatchObject({
      candidate: 'candidate:9 1 udp 1 10.0.0.9 51000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    offerer.close();
  });

  test('holds candidates until the answer, then opens, transfers bytes and reports a direct pair', async () => {
    const peer = new FakePeerConnection();
    setFakeStats(peer, 'host');
    const localCandidates: string[] = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (key, json) => localCandidates.push(`${key}:${json}`),
    });
    peer.emitCandidate();
    expect(localCandidates).toHaveLength(0);
    offerer.startLocalCandidates();
    expect(localCandidates).toHaveLength(0);
    await offerer.setAnswer(testAnswerEndpoint());
    expect(offerer.remoteFingerprint).toBe(ANSWER_FINGERPRINT);
    expect(localCandidates).toHaveLength(1);
    expect(localCandidates[0].startsWith(`${OFFER_FINGERPRINT}:`)).toBe(true);

    const opening = offerer.open();
    peer.channel.openNow();
    await opening;
    await expect(offerer.isDirect()).resolves.toBe(true);

    const received: Uint8Array[] = [];
    offerer.onMessage = (bytes) => received.push(bytes);
    peer.channel.emitRustDeskMessage(new Uint8Array([7, 8, 9]));
    expect(received).toEqual([new Uint8Array([7, 8, 9])]);
    await offerer.send(new Uint8Array([1, 2]));
    expect(peer.channel.sent[0]).toEqual(new Uint8Array([0, 1, 2]));
    offerer.close();
  });

  test('candidates arriving after startLocalCandidates are forwarded immediately once the answer is applied', async () => {
    const peer = new FakePeerConnection();
    const local: Array<{ key: string; json: string }> = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (key, json) => local.push({ key, json }),
    });
    offerer.startLocalCandidates();
    peer.emitCandidate('candidate:1 1 udp 1 192.168.1.5 5001 typ host');
    expect(local).toHaveLength(0);
    await offerer.setAnswer(testAnswerEndpoint());
    expect(local).toHaveLength(1);
    expect(JSON.parse(local[0].json).candidate).toContain('192.168.1.5');
    peer.emitCandidate('candidate:2 1 udp 1 192.168.1.5 5002 typ host');
    expect(local).toHaveLength(2);
    expect(JSON.parse(local[1].json).candidate).toContain('5002');
    expect(local.every((item) => item.key === OFFER_FINGERPRINT)).toBe(true);
    offerer.close();
  });

  test('candidates arriving between setAnswer and startLocalCandidates are held, then flushed in order', async () => {
    const peer = new FakePeerConnection();
    const local: string[] = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (_key, json) => local.push(JSON.parse(json).candidate),
    });
    peer.emitCandidate('candidate:1 1 udp 1 192.168.1.5 5001 typ host');
    await offerer.setAnswer(testAnswerEndpoint());
    expect(local).toHaveLength(0);
    peer.emitCandidate('candidate:2 1 udp 1 192.168.1.5 5002 typ host');
    expect(local).toHaveLength(0);
    offerer.startLocalCandidates();
    expect(local).toEqual([
      'candidate:1 1 udp 1 192.168.1.5 5001 typ host',
      'candidate:2 1 udp 1 192.168.1.5 5002 typ host',
    ]);
    peer.emitCandidate('candidate:3 1 udp 1 192.168.1.5 5003 typ host');
    expect(local).toHaveLength(3);
    expect(local[2]).toContain('5003');
    offerer.close();
  });

  test('the local candidate backlog keeps only the newest 64 candidates', async () => {
    const peer = new FakePeerConnection();
    const local: string[] = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (_key, json) => local.push(JSON.parse(json).candidate),
    });
    for (let i = 0; i < 70; i++) {
      peer.emitCandidate(`candidate:${i} 1 udp 1 192.168.1.5 ${5000 + i} typ host`);
    }
    await offerer.setAnswer(testAnswerEndpoint());
    expect(local).toHaveLength(0);
    offerer.startLocalCandidates();
    expect(local).toHaveLength(MAX_LOCAL_CANDIDATES);
    expect(local[0]).toBe('candidate:6 1 udp 1 192.168.1.5 5006 typ host');
    expect(local[63]).toBe('candidate:69 1 udp 1 192.168.1.5 5069 typ host');
    offerer.close();
  });

  test('oversized local candidates and end-of-candidates are not signalled', async () => {
    const peer = new FakePeerConnection();
    const local: string[] = [];
    const offerer = await WebRtcOfferer.create({
      peerConnection: asPeer(peer),
      onLocalCandidate: (_key, json) => local.push(json),
    });
    await offerer.setAnswer(testAnswerEndpoint());
    offerer.startLocalCandidates();
    const huge = `candidate:1 1 udp 1 192.168.1.5 5000 typ host ${'x'.repeat(
      MAX_WEBRTC_CANDIDATE_JSON_BYTES
    )}`;
    peer.emitCandidate(huge);
    peer.emitCandidate('');
    peer.emitEndOfCandidates();
    expect(local).toHaveLength(0);
    peer.emitCandidate('candidate:2 1 udp 1 192.168.1.5 5001 typ host');
    expect(local).toHaveLength(1);
    expect(JSON.parse(local[0]).candidate).toContain('5001');
    offerer.close();
  });

  test('remote candidate JSON is size-checked and validated before addIceCandidate', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    const valid = {
      candidate: 'candidate:7 1 udp 1 192.168.1.7 5007 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    };
    await offerer.addRemoteCandidate(JSON.stringify(valid));
    expect(peer.candidates).toEqual([valid]);

    const huge = JSON.stringify({ candidate: 'x'.repeat(MAX_WEBRTC_CANDIDATE_JSON_BYTES) });
    await expect(offerer.addRemoteCandidate(huge)).rejects.toThrow('ICE candidate too large');
    await expect(offerer.addRemoteCandidate('{not json')).rejects.toThrow('Invalid ICE candidate');
    await expect(offerer.addRemoteCandidate(JSON.stringify({ candidate: '' }))).rejects.toThrow(
      'Invalid ICE candidate'
    );
    await expect(offerer.addRemoteCandidate(JSON.stringify({ sdpMid: '0' }))).rejects.toThrow(
      'Invalid ICE candidate'
    );

    const secret = 'candidate:8 1 udp 1 192.168.1.99 5008 typ host';
    try {
      await offerer.addRemoteCandidate(`${JSON.stringify({ candidate: secret })}]`);
      throw new Error('expected addRemoteCandidate to fail');
    } catch (error) {
      expect((error as Error).message).toBe('Invalid ICE candidate');
      expect((error as Error).message).not.toContain('192.168.1.99');
    }
    expect(peer.candidates).toHaveLength(1);
    offerer.close();
  });

  test('setAnswer rejects malformed endpoints and failed remote descriptions', async () => {
    const peer = new FakePeerConnection();
    const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
    await expect(offerer.setAnswer('not-webrtc')).rejects.toThrow('Invalid WebRTC endpoint');
    expect(offerer.remoteFingerprint).toBe('');
    const originalSetRemoteDescription = peer.setRemoteDescription.bind(peer);
    peer.setRemoteDescription = async () => {
      throw new Error('remote description failed');
    };
    await expect(offerer.setAnswer(testAnswerEndpoint())).rejects.toThrow(
      'remote description failed'
    );
    expect(offerer.remoteFingerprint).toBe('');
    peer.setRemoteDescription = originalSetRemoteDescription;
    await offerer.setAnswer(testAnswerEndpoint());
    expect(offerer.remoteFingerprint).toBe(ANSWER_FINGERPRINT);
    offerer.close();
  });

  test('open resolves when the channel opens and clears its timeout', async () => {
    jest.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
      let closed = 0;
      offerer.onClose = () => closed++;
      let resolved = false;
      const opening = offerer.open().then(() => {
        resolved = true;
      });
      await Promise.resolve();
      expect(resolved).toBe(false);
      peer.channel.openNow();
      await opening;
      expect(resolved).toBe(true);
      jest.advanceTimersByTime(WEBRTC_OPEN_TIMEOUT_MS * 2);
      expect(closed).toBe(0);
      expect(peer.closeCount).toBe(0);
      await offerer.open();
      offerer.close();
      expect(peer.closeCount).toBe(1);
      expect(closed).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('open rejects after 15 seconds and closes the peer exactly once', async () => {
    jest.useFakeTimers();
    try {
      expect(WEBRTC_OPEN_TIMEOUT_MS).toBe(15000);
      const peer = new FakePeerConnection();
      const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
      let closed = 0;
      offerer.onClose = () => closed++;
      const rejection = expect(offerer.open()).rejects.toThrow('WebRTC open timeout');
      jest.advanceTimersByTime(WEBRTC_OPEN_TIMEOUT_MS - 1);
      expect(closed).toBe(0);
      expect(peer.closeCount).toBe(0);
      jest.advanceTimersByTime(1);
      await rejection;
      expect(closed).toBe(1);
      expect(peer.closeCount).toBe(1);
      expect(peer.channel.closeCount).toBe(1);
      offerer.close();
      expect(peer.closeCount).toBe(1);
      expect(closed).toBe(1);
      await expect(offerer.open()).rejects.toThrow('WebRTC open timeout');
    } finally {
      jest.useRealTimers();
    }
  });

  test('openTimeoutMs overrides the default open timeout', async () => {
    jest.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      const offerer = await WebRtcOfferer.create({
        peerConnection: asPeer(peer),
        openTimeoutMs: 40,
      });
      const rejection = expect(offerer.open()).rejects.toThrow('WebRTC open timeout');
      jest.advanceTimersByTime(39);
      expect(peer.closeCount).toBe(0);
      jest.advanceTimersByTime(1);
      await rejection;
      expect(peer.closeCount).toBe(1);
      expect(peer.channel.closeCount).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('disconnected states are transient; failed states terminate the transport', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    let closed = 0;
    offerer.onClose = () => closed++;
    peer.emitConnectionState('disconnected');
    peer.emitIceConnectionState('disconnected');
    expect(closed).toBe(0);
    expect(peer.closeCount).toBe(0);
    await offerer.send(new Uint8Array([5]));
    expect(peer.channel.sent).toEqual([new Uint8Array([0, 5])]);
    peer.emitIceConnectionState('failed');
    expect(closed).toBe(1);
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    offerer.close();
    expect(peer.closeCount).toBe(1);
    expect(closed).toBe(1);
    await expect(offerer.send(new Uint8Array([6]))).rejects.toThrow('WebRTC ICE failed');
    await expect(offerer.isDirect()).resolves.toBe(false);
  });

  test('a closed data channel terminates the transport and notifies onClose once', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    let closed = 0;
    offerer.onClose = () => closed++;
    peer.channel.emitClose();
    expect(closed).toBe(1);
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    await expect(offerer.send(new Uint8Array([1]))).rejects.toThrow(
      'WebRTC data channel closed'
    );
    await expect(offerer.open()).rejects.toThrow('WebRTC data channel closed');
    await expect(offerer.setAnswer(testAnswerEndpoint())).rejects.toThrow(
      'WebRTC data channel closed'
    );
    await expect(
      offerer.addRemoteCandidate(candidateJson('candidate:1 1 udp 1 1.2.3.4 5 typ host'))
    ).rejects.toThrow('WebRTC data channel closed');
    await expect(offerer.isDirect()).resolves.toBe(false);
    offerer.close();
    expect(peer.closeCount).toBe(1);
    expect(closed).toBe(1);
  });

  test('peer failure rejects a pending open and cleans up once', async () => {
    const peer = new FakePeerConnection();
    const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
    let closed = 0;
    offerer.onClose = () => {
      closed++;
      expect(peer.closeCount).toBe(1);
      expect(peer.channel.closeCount).toBe(1);
    };
    const rejection = expect(offerer.open()).rejects.toThrow('WebRTC failed');
    peer.emitConnectionState('failed');
    peer.emitConnectionState('failed');
    peer.emitIceConnectionState('failed');
    await rejection;
    expect(closed).toBe(1);
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    offerer.close();
    expect(peer.closeCount).toBe(1);
    expect(closed).toBe(1);
  });

  test('close rejects a pending open with closed', async () => {
    const peer = new FakePeerConnection();
    const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
    const rejection = expect(offerer.open()).rejects.toThrow('closed');
    offerer.close();
    await rejection;
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
  });

  test('send waits while bufferedAmount is above 1 MiB and resumes at the threshold', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    peer.channel.bufferedAmount = LOW_WATERMARK + 1;
    const sending = offerer.send(new Uint8Array([1, 2]));
    await tick();
    expect(peer.channel.sent).toHaveLength(0);
    peer.channel.lowerBuffer(LOW_WATERMARK);
    await sending;
    expect(peer.channel.sent).toEqual([new Uint8Array([0, 1, 2])]);

    peer.channel.bufferedAmount = LOW_WATERMARK;
    await offerer.send(new Uint8Array([3]));
    expect(peer.channel.sent).toHaveLength(2);
    offerer.close();
  });

  test('sends are serialized per logical message and wait for backpressure between fragments', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    const channel = peer.channel;
    const originalSend = channel.send.bind(channel);
    channel.send = (bytes: Uint8Array): void => {
      originalSend(bytes);
      if (channel.sent.length === 1) channel.bufferedAmount = LOW_WATERMARK * 2;
    };
    const big = new Uint8Array(60001);
    big.fill(0xab);
    const first = offerer.send(big);
    const second = offerer.send(new Uint8Array([42]));
    await tick();
    expect(channel.sent.map((frame) => frame.length)).toEqual([60001]);
    channel.lowerBuffer(LOW_WATERMARK);
    await Promise.all([first, second]);
    expect(channel.sent.map((frame) => frame.length)).toEqual([60001, 2, 2]);
    expect(channel.sent[0][0]).toBe(1);
    expect(channel.sent[1][0]).toBe(0);
    expect(Array.from(channel.sent[2])).toEqual([0, 42]);
    offerer.close();
  });

  test('close rejects pending sends, is idempotent and does not notify onClose', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    let closed = 0;
    offerer.onClose = () => closed++;
    peer.channel.bufferedAmount = LOW_WATERMARK * 2;
    const first = offerer.send(new Uint8Array([1]));
    const second = offerer.send(new Uint8Array([2]));
    const settled = Promise.allSettled([first, second]);
    await tick();
    expect(peer.channel.sent).toHaveLength(0);
    offerer.close();
    const results = await settled;
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect((result.reason as Error).message).toContain('closed');
      }
    }
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    expect(closed).toBe(0);
    offerer.close();
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    await expect(offerer.send(new Uint8Array([3]))).rejects.toThrow('closed');
  });

  test('send rejects before the data channel is open without terminating the offerer', async () => {
    const peer = new FakePeerConnection();
    const offerer = await WebRtcOfferer.create({ peerConnection: asPeer(peer) });
    await offerer.setAnswer(testAnswerEndpoint());
    await expect(offerer.send(new Uint8Array([1]))).rejects.toThrow(
      'WebRTC data channel is not open'
    );
    expect(peer.closeCount).toBe(0);
    const opening = offerer.open();
    peer.channel.openNow();
    await opening;
    await offerer.send(new Uint8Array([4]));
    expect(peer.channel.sent).toEqual([new Uint8Array([0, 4])]);
    offerer.close();
  });

  test('incoming fragmented messages are reassembled, while non-binary payloads are ignored', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    let closed = 0;
    offerer.onClose = () => closed++;
    const received: Uint8Array[] = [];
    offerer.onMessage = (bytes) => received.push(bytes);
    peer.channel.emitRaw('text');
    peer.channel.emitRaw({ byteLength: 3 });
    expect(received).toHaveLength(0);
    expect(closed).toBe(0);

    const large = new Uint8Array(60001);
    for (let i = 0; i < large.length; i++) large[i] = i % 251;
    peer.channel.emitRustDeskMessage(large);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(large);
    peer.channel.emitMessage(new Uint8Array([0]));
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual(new Uint8Array(0));
    peer.channel.emitRustDeskMessage(new Uint8Array([1, 2, 3]));
    expect(received[2]).toEqual(new Uint8Array([1, 2, 3]));
    expect(closed).toBe(0);
    offerer.close();
  });

  test('a malformed incoming fragment fails the transport and late messages are ignored', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    let closed = 0;
    offerer.onClose = () => closed++;
    const received: Uint8Array[] = [];
    offerer.onMessage = (bytes) => received.push(bytes);
    peer.channel.emitMessage(new Uint8Array([1]));
    expect(closed).toBe(1);
    expect(received).toHaveLength(0);
    expect(peer.closeCount).toBe(1);
    expect(peer.channel.closeCount).toBe(1);
    peer.channel.emitRustDeskMessage(new Uint8Array([9, 9]));
    peer.channel.emitClose();
    peer.emitConnectionState('failed');
    expect(received).toHaveLength(0);
    expect(closed).toBe(1);
    expect(peer.closeCount).toBe(1);
    offerer.close();
  });

  test('isDirect accepts host, srflx and prflx candidate pairs', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    for (const type of ['host', 'srflx', 'prflx']) {
      setFakeStats(peer, type);
      await expect(offerer.isDirect()).resolves.toBe(true);
    }
    offerer.close();
  });

  test('isDirect rejects relay pairs, unknown candidate types and connection state alone', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    peer.connectionState = 'connected';
    await expect(offerer.isDirect()).resolves.toBe(false);

    setFakeStats(peer, 'relay');
    await expect(offerer.isDirect()).resolves.toBe(false);
    setFakeStats(peer, 'host', 'relay');
    await expect(offerer.isDirect()).resolves.toBe(false);
    setFakeStats(peer, 'relay', 'srflx');
    await expect(offerer.isDirect()).resolves.toBe(false);
    setFakeStats(peer, 'unknown-type');
    await expect(offerer.isDirect()).resolves.toBe(false);
    setFakeStats(peer, 'host', 'unknown-type');
    await expect(offerer.isDirect()).resolves.toBe(false);
    setFakeStats(peer, 'host');
    delete peer.stats[2].candidateType;
    await expect(offerer.isDirect()).resolves.toBe(false);
    offerer.close();
  });

  test('isDirect requires a succeeded nominated or selected pair with resolvable candidates', async () => {
    const peer = new FakePeerConnection();
    const offerer = await openOfferer(peer);
    setFakeStats(peer, 'host');
    peer.stats[0].selected = true;
    delete peer.stats[0].nominated;
    await expect(offerer.isDirect()).resolves.toBe(true);

    setFakeStats(peer, 'host');
    peer.stats[0].state = 'in-progress';
    await expect(offerer.isDirect()).resolves.toBe(false);

    setFakeStats(peer, 'host');
    peer.stats[0].nominated = false;
    await expect(offerer.isDirect()).resolves.toBe(false);

    setFakeStats(peer, 'host');
    peer.stats[0].remoteCandidateId = 'missing';
    await expect(offerer.isDirect()).resolves.toBe(false);

    setFakeStats(peer, 'host');
    peer.stats[0].localCandidateId = 'missing';
    await expect(offerer.isDirect()).resolves.toBe(false);

    peer.getStats = async () => {
      throw new Error('stats unavailable');
    };
    await expect(offerer.isDirect()).resolves.toBe(false);

    offerer.close();
    setFakeStats(peer, 'host');
    await expect(offerer.isDirect()).resolves.toBe(false);
  });

  test('create closes the peer and channel when offer creation or local description fails', async () => {
    const noFingerprintPeer = new FakePeerConnection();
    noFingerprintPeer.offerSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\r\n';
    await expect(
      WebRtcOfferer.create({ peerConnection: asPeer(noFingerprintPeer) })
    ).rejects.toThrow('DTLS fingerprint unavailable');
    expect(noFingerprintPeer.closeCount).toBe(1);
    expect(noFingerprintPeer.channel.closeCount).toBe(1);

    const offerFailPeer = new FakePeerConnection();
    offerFailPeer.createOffer = async () => {
      throw new Error('offer failed');
    };
    await expect(WebRtcOfferer.create({ peerConnection: asPeer(offerFailPeer) })).rejects.toThrow(
      'offer failed'
    );
    expect(offerFailPeer.closeCount).toBe(1);
    expect(offerFailPeer.channel.closeCount).toBe(1);

    const localFailPeer = new FakePeerConnection();
    localFailPeer.setLocalDescription = async () => {
      throw new Error('local description failed');
    };
    await expect(
      WebRtcOfferer.create({ peerConnection: asPeer(localFailPeer) })
    ).rejects.toThrow('local description failed');
    expect(localFailPeer.closeCount).toBe(1);
    expect(localFailPeer.channel.closeCount).toBe(1);
  });
});
