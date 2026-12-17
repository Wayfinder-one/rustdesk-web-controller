import {
  ConfigStore,
  normalizeServerPublicKey,
  sanitizeWebDefaults,
  serverEndpoints,
} from './config';
import { MemoryStorage } from './test_storage';

const VALID_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString(
  'base64'
);
const UNPADDED_KEY = VALID_KEY.replace(/=+$/, '');

test('persists server settings but never passwords or clipboard', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'rd.example.com' })
  );
  expect(store.get('option:local', 'custom-rendezvous-server')).toBe('rd.example.com');
  expect(() =>
    store.set(
      'option:peer',
      JSON.stringify({ id: 'p', name: 'password', value: 'secret' })
    )
  ).toThrow('Password persistence is disabled');
  expect(() =>
    store.set('option:session', JSON.stringify({ name: 'clipboard', value: 'secret' }))
  ).toThrow('Password persistence is disabled');
  expect(store.get('option:peer', 'password')).toBe('');
});

test('server endpoints default to WSS paths and allow explicit reverse-proxy URLs', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'rd.example.com' })
  );
  store.set('option:local', JSON.stringify({ name: 'key', value: VALID_KEY }));
  expect(serverEndpoints(store)).toEqual({
    idWs: 'wss://rd.example.com/ws/id',
    relayWs: 'wss://rd.example.com/ws/relay',
    key: VALID_KEY,
  });
  store.set(
    'option:local',
    JSON.stringify({ name: 'websocket-relay-url', value: 'wss://relay.example.com/ws/relay' })
  );
  expect(serverEndpoints(store).relayWs).toBe('wss://relay.example.com/ws/relay');
  store.set(
    'option:local',
    JSON.stringify({ name: 'websocket-id-url', value: 'ws://insecure.example.com/ws/id' })
  );
  expect(() => serverEndpoints(store)).toThrow('WSS is required');
});

test('server endpoints normalize unpadded keys to canonical 32-byte base64', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'rd.example.com' })
  );
  store.set('option:local', JSON.stringify({ name: 'key', value: UNPADDED_KEY }));
  expect(serverEndpoints(store).key).toBe(VALID_KEY);
  expect(VALID_KEY).toHaveLength(44);
  expect(VALID_KEY.endsWith('=')).toBe(true);
  expect(normalizeServerPublicKey(` ${UNPADDED_KEY} `)).toBe(VALID_KEY);
  expect(() => normalizeServerPublicKey('public-key')).toThrow(
    'Invalid RustDesk server public key'
  );
  expect(() => normalizeServerPublicKey('')).toThrow(
    'Invalid RustDesk server public key'
  );
  // Valid base64 but not a 32-byte Ed25519 public key.
  expect(() => normalizeServerPublicKey(Buffer.alloc(31).toString('base64'))).toThrow(
    'Invalid RustDesk server public key'
  );
  expect(() => normalizeServerPublicKey(`${VALID_KEY}!`)).toThrow(
    'Invalid RustDesk server public key'
  );
});

test('server endpoints honor legacy raw keys written by the Flutter settings dialog', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.rawSet('custom-rendezvous-server', 'rd.example.com');
  store.rawSet('key', UNPADDED_KEY);
  store.rawSet('relay-server', 'relay.example.com');
  expect(serverEndpoints(store)).toEqual({
    idWs: 'wss://rd.example.com/ws/id',
    relayWs: 'wss://relay.example.com/ws/relay',
    key: VALID_KEY,
  });
  store.rawSet('websocket-relay-url', 'wss://relay.example.com/ws/relay');
  expect(serverEndpoints(store).relayWs).toBe('wss://relay.example.com/ws/relay');
});

test('non-empty option:local settings take precedence over legacy raw keys', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.rawSet('custom-rendezvous-server', 'legacy.example.com');
  store.rawSet('key', VALID_KEY);
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'scoped.example.com' })
  );
  expect(serverEndpoints(store).idWs).toBe('wss://scoped.example.com/ws/id');
  expect(serverEndpoints(store).key).toBe(VALID_KEY);
  // Clearing the scoped host falls back to the legacy raw host.
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: '' })
  );
  expect(serverEndpoints(store).idWs).toBe('wss://legacy.example.com/ws/id');
});

test('missing server or key is rejected and unknown config scopes fail', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  expect(() => serverEndpoints(store)).toThrow(
    'RustDesk server and public key are required'
  );
  store.set('option:local', JSON.stringify({ name: 'custom-rendezvous-server', value: 'https://rd.example.com' }));
  store.set('option:local', JSON.stringify({ name: 'key', value: VALID_KEY }));
  expect(() => serverEndpoints(store)).toThrow(
    'RustDesk server and public key are required'
  );
  store.set(
    'option:local',
    JSON.stringify({ name: 'custom-rendezvous-server', value: 'rd.example.com' })
  );
  store.set('option:local', JSON.stringify({ name: 'key', value: 'public-key' }));
  expect(() => serverEndpoints(store)).toThrow(
    'Invalid RustDesk server public key'
  );
  expect(() => store.set('option:unknown', JSON.stringify({ name: 'x', value: 'y' }))).toThrow(
    'Unsupported config command: option:unknown'
  );
});


test('deployment defaults fill missing server settings but explicit stored values win', () => {
  const defaults = sanitizeWebDefaults({
    'custom-rendezvous-server': ' yuansu.xyz ',
    'relay-server': 'yuansu.xyz',
    key: ` ${VALID_KEY} `,
    password: 'ignored',
  });
  expect(defaults).toEqual({
    'custom-rendezvous-server': 'yuansu.xyz',
    'relay-server': 'yuansu.xyz',
    key: VALID_KEY,
  });
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage(), defaults);
  expect(JSON.parse(store.get('options'))).toEqual(defaults);
  expect(serverEndpoints(store)).toEqual({
    idWs: 'wss://yuansu.xyz/ws/id',
    relayWs: 'wss://yuansu.xyz/ws/relay',
    key: VALID_KEY,
  });
  store.rawSet('custom-rendezvous-server', 'other.example.com');
  store.rawSet('key', '');
  expect(store.get('option', 'custom-rendezvous-server')).toBe('other.example.com');
  expect(store.get('option', 'key')).toBe('');
  expect(() => serverEndpoints(store)).toThrow(
    'RustDesk server and public key are required'
  );
});

test('native RustDesk server ports are normalized for the WebSocket reverse proxy', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.rawSet('custom-rendezvous-server', 'yuansu.xyz:21116');
  store.rawSet('relay-server', 'yuansu.xyz:21117');
  store.rawSet('key', VALID_KEY);
  expect(serverEndpoints(store)).toEqual({
    idWs: 'wss://yuansu.xyz/ws/id',
    relayWs: 'wss://yuansu.xyz/ws/relay',
    key: VALID_KEY,
  });
  // Custom reverse-proxy ports must be preserved.
  store.rawSet('custom-rendezvous-server', 'localhost:8443');
  store.rawSet('relay-server', 'relay.example.com:9443');
  expect(serverEndpoints(store)).toEqual({
    idWs: 'wss://localhost:8443/ws/id',
    relayWs: 'wss://relay.example.com:9443/ws/relay',
    key: VALID_KEY,
  });
});


test('peer options are isolated per peer and only a gesture may clear a saved hash', () => {
  const store = new ConfigStore(new MemoryStorage(), new MemoryStorage());
  store.set(
    'option:peer',
    JSON.stringify({ id: 'p1', name: 'alias', value: 'PC 1' })
  );
  store.set(
    'option:peer',
    JSON.stringify({ id: 'p2', name: 'alias', value: 'PC 2' })
  );
  expect(
    store.get('option:peer', JSON.stringify({ id: 'p1', name: 'alias' }))
  ).toBe('PC 1');
  expect(
    store.get('option:peer', JSON.stringify({ id: 'p2', name: 'alias' }))
  ).toBe('PC 2');
  expect(() =>
    store.set(
      'option:peer',
      JSON.stringify({ id: 'p1', name: 'password', value: 'plaintext' })
    )
  ).toThrow('Password persistence is disabled');
  store.peers.setPasswordHash('p1', new Uint8Array(32).fill(3));
  expect(store.peers.hasPassword('p1')).toBe(true);
  store.set(
    'option:peer',
    JSON.stringify({ id: 'p1', name: 'password', value: '' })
  );
  expect(store.peers.hasPassword('p1')).toBe(false);
});
