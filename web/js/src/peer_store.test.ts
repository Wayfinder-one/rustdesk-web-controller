import { PeerStore } from './peer_store';
import { MemoryStorage } from './test_storage';

test('persists peer info, options and salted password hashes across reloads', () => {
  const storage = new MemoryStorage();
  const peers = new PeerStore(storage);
  const hash = new Uint8Array(32).fill(7);
  peers.recordLogin('123456789', {
    username: 'alice',
    hostname: 'workstation',
    platform: 'Windows',
  });
  peers.setOption('123456789', 'alias', 'Work PC');
  peers.setPasswordHash('123456789', hash);

  const reloaded = new PeerStore(storage);
  expect(reloaded.has('123456789')).toBe(true);
  expect(reloaded.hasPassword('123456789')).toBe(true);
  expect(Array.from(reloaded.getPasswordHash('123456789')!)).toEqual(Array.from(hash));
  expect(reloaded.getOption('123456789', 'alias')).toBe('Work PC');
  expect(reloaded.recentPeers()).toEqual([
    {
      id: '123456789',
      username: 'alice',
      hostname: 'workstation',
      platform: 'Windows',
      alias: 'Work PC',
      hash: Buffer.from(hash).toString('base64'),
    },
  ]);
});

test('recent peers follow last login and password/peer removal is persisted', () => {
  const storage = new MemoryStorage();
  const peers = new PeerStore(storage);
  const now = jest.spyOn(Date, 'now');
  now.mockReturnValueOnce(1000);
  peers.recordLogin('first', { username: 'a', hostname: 'A', platform: 'Linux' });
  now.mockReturnValueOnce(2000);
  peers.recordLogin('second', { username: 'b', hostname: 'B', platform: 'Windows' });
  now.mockRestore();
  peers.setPasswordHash('first', new Uint8Array(32).fill(1));

  expect(peers.recentPeers().map((peer) => peer.id)).toEqual(['second', 'first']);
  peers.clearPassword('first');
  peers.remove('second');

  const reloaded = new PeerStore(storage);
  expect(reloaded.hasPassword('first')).toBe(false);
  expect(reloaded.has('second')).toBe(false);
  expect(reloaded.recentPeers().map((peer) => peer.id)).toEqual(['first']);
});
