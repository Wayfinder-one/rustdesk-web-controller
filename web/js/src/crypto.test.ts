import { createHash, randomBytes } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import {
  SessionCipher,
  createSymmetricKeyMsg,
  makeNonceLE,
  openSymmetricKeyMsg,
  passwordForChallenge,
  passwordForHash,
  verifySignedId,
} from './crypto';
import { IdPk } from './rendezvous';

const encoder = new TextEncoder();

test('password hash and challenge use SHA-256 in protocol order', () => {
  const salt = encoder.encode('salt');
  const challenge = encoder.encode('challenge');
  const first = passwordForHash('correct horse', salt);
  expect(first).toEqual(
    new Uint8Array(
      createHash('sha256').update('correct horse').update(salt).digest()
    )
  );
  expect(passwordForChallenge(first, challenge)).toEqual(
    new Uint8Array(
      createHash('sha256').update(first).update(challenge).digest()
    )
  );
});

test('nonce 256 is little endian and a received frame cannot be replayed', async () => {
  expect(Array.from(makeNonceLE(256).slice(0, 3))).toEqual([0, 1, 0]);
  expect(makeNonceLE(0)).toEqual(new Uint8Array(24));
  expect(() => makeNonceLE(-1)).toThrow('invalid nonce');
  expect(() => makeNonceLE(1.5)).toThrow('invalid nonce');
  const key = new Uint8Array(32).fill(7);
  const cipher = await SessionCipher.create(key);
  const sealed = cipher.seal(new Uint8Array([1]));
  expect(cipher.open(sealed)).toEqual(new Uint8Array([1]));
  expect(() => cipher.open(sealed)).toThrow();
});

test('session cipher matches the RustDesk libsodium nonce layout and rejects other keys', async () => {
  const key = new Uint8Array(32).fill(9);
  const cipher = await SessionCipher.create(key);
  const plaintext = encoder.encode('hello 中文');
  const sealed = cipher.seal(plaintext);
  await sodium.ready;
  const expected = sodium.crypto_secretbox_easy(
    plaintext,
    makeNonceLE(1),
    key
  );
  expect(sealed).toEqual(expected);
  expect(cipher.open(expected)).toEqual(plaintext);
  const other = await SessionCipher.create(new Uint8Array(32).fill(3));
  expect(() => other.open(expected)).toThrow();
});

test('split key exchange uses opposite directional keys and transcript binding', async () => {
  const key = randomBytes(32);
  const transcript = {
    initiatorPk: randomBytes(32),
    responderPk: randomBytes(32),
    advertised: 1,
    picked: 1,
  };
  const initiator = await SessionCipher.createSplit(key, true, transcript);
  const responder = await SessionCipher.createSplit(key, false, transcript);
  const message = encoder.encode('direction check');
  expect(responder.open(initiator.seal(message))).toEqual(message);
  expect(initiator.open(responder.seal(message))).toEqual(message);
  const wrongTranscript = await SessionCipher.createSplit(key, true, {
    ...transcript,
    responderPk: randomBytes(32),
  });
  expect(() => responder.open(wrongTranscript.seal(message))).toThrow();
});

test('box key exchange seals a secretbox key for the peer', async () => {
  await sodium.ready;
  const peer = sodium.crypto_box_keypair();
  const created = await createSymmetricKeyMsg(peer.publicKey);
  const opened = await openSymmetricKeyMsg(
    created.symmetricValue,
    created.asymmetricValue,
    peer.privateKey
  );
  expect(opened).toEqual(created.key);
  expect(created.key).toHaveLength(32);
});

test('verifySignedId accepts a server signature and rejects tampering or wrong keys', async () => {
  await sodium.ready;
  const server = sodium.crypto_sign_keypair();
  const peer = sodium.crypto_box_keypair();
  const content = IdPk.encode(
    IdPk.fromPartial({ id: '123456789', pk: peer.publicKey, kx_version: 1 })
  ).finish();
  const signed = sodium.crypto_sign(content, server.privateKey);
  const verified = await verifySignedId(signed, server.publicKey);
  expect(verified.id).toBe('123456789');
  expect(verified.pk).toEqual(peer.publicKey);
  expect(verified.kxVersion).toBe(1);
  const tampered = new Uint8Array(signed);
  tampered[tampered.length - 1] ^= 1;
  await expect(verifySignedId(tampered, server.publicKey)).rejects.toThrow(
    'Signature mismatch'
  );
  const other = sodium.crypto_sign_keypair();
  await expect(verifySignedId(signed, other.publicKey)).rejects.toThrow(
    'Signature mismatch'
  );
});
