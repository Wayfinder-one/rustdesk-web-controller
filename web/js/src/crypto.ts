import { Hash } from 'fast-sha256';
import sodium from 'libsodium-wrappers';
import { IdPk } from './rendezvous';

const encoder = new TextEncoder();

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const hash = new Hash();
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export function passwordForHash(password: string, salt: Uint8Array): Uint8Array {
  return sha256(encoder.encode(password), salt);
}

export function passwordForChallenge(
  passwordHash: Uint8Array,
  challenge: Uint8Array
): Uint8Array {
  return sha256(passwordHash, challenge);
}

export function makeNonceLE(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('invalid nonce');
  }
  const nonce = new Uint8Array(24);
  let remaining = value;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    nonce[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  return nonce;
}

export interface KxTranscript {
  initiatorPk: Uint8Array;
  responderPk: Uint8Array;
  advertised: number;
  picked: number;
}

function assertKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== sodium.crypto_secretbox_KEYBYTES) {
    throw new Error('invalid secretbox key');
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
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

function uint32LE(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function deriveSplitKey(
  key: Uint8Array,
  direction: number,
  transcript: KxTranscript
): Uint8Array {
  if (
    transcript.initiatorPk.length !== 32 ||
    transcript.responderPk.length !== 32
  ) {
    throw new Error('invalid key exchange transcript');
  }
  const context = new Uint8Array([
    0x72, 0x64, 0x6b, 0x78, 0x2d, 0x73, 0x70, 0x6c,
  ]); // "rdkx-spl"
  const message = concat(
    context,
    new Uint8Array([direction]),
    uint32LE(transcript.advertised),
    uint32LE(transcript.picked),
    transcript.initiatorPk,
    transcript.responderPk
  );
  return sodium.crypto_generichash(32, message, key);
}

export class SessionCipher {
  private sendCounter = 0;
  private receiveCounter = 0;

  private constructor(
    private sendKey: Uint8Array,
    private receiveKey: Uint8Array
  ) {}

  static async create(key: Uint8Array): Promise<SessionCipher> {
    await sodium.ready;
    assertKey(key);
    return new SessionCipher(key, key);
  }

  static async createSplit(
    key: Uint8Array,
    isInitiator: boolean,
    transcript: KxTranscript
  ): Promise<SessionCipher> {
    await sodium.ready;
    assertKey(key);
    const initiatorKey = deriveSplitKey(key, 1, transcript);
    const responderKey = deriveSplitKey(key, 2, transcript);
    return isInitiator
      ? new SessionCipher(initiatorKey, responderKey)
      : new SessionCipher(responderKey, initiatorKey);
  }

  seal(plaintext: Uint8Array): Uint8Array {
    if (this.sendCounter >= Number.MAX_SAFE_INTEGER) {
      throw new Error('nonce overflow');
    }
    this.sendCounter++;
    return sodium.crypto_secretbox_easy(
      plaintext,
      makeNonceLE(this.sendCounter),
      this.sendKey
    );
  }

  open(ciphertext: Uint8Array): Uint8Array {
    if (this.receiveCounter >= Number.MAX_SAFE_INTEGER) {
      throw new Error('nonce overflow');
    }
    this.receiveCounter++;
    let plaintext: Uint8Array;
    try {
      plaintext = sodium.crypto_secretbox_open_easy(
        ciphertext,
        makeNonceLE(this.receiveCounter),
        this.receiveKey
      );
    } catch (error) {
      throw new Error(`session decryption failed: ${String(error)}`);
    }
    if (!plaintext || plaintext.length === 0) {
      if (ciphertext.length === sodium.crypto_secretbox_MACBYTES) {
        // Opening a valid empty plaintext returns an empty Uint8Array. An
        // invalid argument can also produce null in some sodium builds.
        if (!(plaintext instanceof Uint8Array)) throw new Error('session decryption failed');
      }
    }
    if (!(plaintext instanceof Uint8Array)) {
      throw new Error('session decryption failed');
    }
    return plaintext;
  }
}

export interface SymmetricKeyMessage {
  asymmetricValue: Uint8Array;
  symmetricValue: Uint8Array;
  key: Uint8Array;
}

const BOX_NONCE = new Uint8Array(24);

export async function createSymmetricKeyMsg(
  theirPublicKey: Uint8Array
): Promise<SymmetricKeyMessage> {
  await sodium.ready;
  if (theirPublicKey.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new Error('invalid peer box public key');
  }
  const pair = sodium.crypto_box_keypair();
  const key = sodium.crypto_secretbox_keygen();
  const symmetricValue = sodium.crypto_box_easy(
    key,
    BOX_NONCE,
    theirPublicKey,
    pair.privateKey
  );
  return {
    asymmetricValue: pair.publicKey,
    symmetricValue,
    key,
  };
}

export async function openSymmetricKeyMsg(
  symmetricValue: Uint8Array,
  theirPublicKey: Uint8Array,
  ourPrivateKey: Uint8Array
): Promise<Uint8Array> {
  await sodium.ready;
  let key: Uint8Array;
  try {
    key = sodium.crypto_box_open_easy(
      symmetricValue,
      BOX_NONCE,
      theirPublicKey,
      ourPrivateKey
    );
  } catch (_) {
    throw new Error('invalid symmetric key message');
  }
  assertKey(key);
  return key;
}

export interface VerifiedIdPk {
  id: string;
  pk: Uint8Array;
  kxVersion: number;
  dtlsFingerprint: string;
}

export function base64ToBytes(input: string): Uint8Array {
  const normalised = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalised + '='.repeat((4 - (normalised.length % 4)) % 4);
  const atobFn = (globalThis as any).atob;
  if (typeof atobFn !== 'function') {
    throw new Error('base64 decoder is unavailable');
  }
  const binary = atobFn(padded) as string;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function serverPublicKeyFromBase64(value: string): Uint8Array {
  const bytes = base64ToBytes(value);
  if (bytes.length !== sodium.crypto_sign_PUBLICKEYBYTES) {
    throw new Error('invalid RustDesk server public key');
  }
  return bytes;
}

export async function verifySignedId(
  signed: Uint8Array,
  serverPublicKey: Uint8Array
): Promise<VerifiedIdPk> {
  await sodium.ready;
  let opened: Uint8Array;
  try {
    opened = sodium.crypto_sign_open(signed, serverPublicKey);
  } catch (_) {
    throw new Error('Signature mismatch');
  }
  let decoded: IdPk;
  try {
    decoded = IdPk.decode(opened);
  } catch (_) {
    throw new Error('Invalid signed peer identity');
  }
  if (decoded.pk.length !== 32) throw new Error('Wrong their public length');
  return {
    id: decoded.id,
    pk: decoded.pk,
    kxVersion: decoded.kx_version ?? 0,
    dtlsFingerprint: decoded.dtls_fingerprint ?? '',
  };
}
