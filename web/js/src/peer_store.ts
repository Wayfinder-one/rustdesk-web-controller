export interface StoredPeerInfo {
  username?: string;
  hostname?: string;
  platform?: string;
}

export interface StoredPeer {
  id: string;
  username: string;
  hostname: string;
  platform: string;
  options: Record<string, string>;
  /** Base64 of the salted password hash (never the plaintext password). */
  passwordHash: string;
  lastConnected: number;
}

export interface PeerListEntry {
  id: string;
  username: string;
  hostname: string;
  platform: string;
  alias: string;
  hash: string;
}

const STORAGE_KEY = 'web-peers';
const PASSWORD_HASH_BYTES = 32;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array | undefined {
  if (!value) return undefined;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch (_) {
    return undefined;
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function normalizePeer(id: string, raw: any): StoredPeer {
  const options: Record<string, string> = {};
  const rawOptions = raw?.options;
  if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
    for (const [key, value] of Object.entries(rawOptions)) {
      if (typeof key === 'string' && key) options[key] = asString(value);
    }
  }
  return {
    id,
    username: asString(raw?.username),
    hostname: asString(raw?.hostname),
    platform: asString(raw?.platform),
    options,
    passwordHash: asString(raw?.passwordHash),
    lastConnected:
      typeof raw?.lastConnected === 'number' && Number.isFinite(raw.lastConnected)
        ? raw.lastConnected
        : 0,
  };
}

export class PeerStore {
  constructor(private storage: Storage) {}

  private load(): Record<string, StoredPeer> {
    let parsed: any;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return {};
      parsed = JSON.parse(raw);
    } catch (_) {
      return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const peers: Record<string, StoredPeer> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof id !== 'string' || !id) continue;
      peers[id] = normalizePeer(id, value);
    }
    return peers;
  }

  private save(peers: Record<string, StoredPeer>): void {
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(peers));
    } catch (error) {
      console.warn('Failed to persist peers', error);
    }
  }

  get(id: string): StoredPeer | undefined {
    if (!id) return undefined;
    return this.load()[id];
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  private ensure(peers: Record<string, StoredPeer>, id: string): StoredPeer {
    return (
      peers[id] ??
      (peers[id] = {
        id,
        username: '',
        hostname: '',
        platform: '',
        options: {},
        passwordHash: '',
        lastConnected: 0,
      })
    );
  }

  recordLogin(id: string, info: StoredPeerInfo): StoredPeer | undefined {
    if (!id) return undefined;
    const peers = this.load();
    const peer = this.ensure(peers, id);
    peer.username = asString(info.username);
    peer.hostname = asString(info.hostname);
    peer.platform = asString(info.platform);
    peer.lastConnected = Date.now();
    this.save(peers);
    return peer;
  }

  remove(id: string): void {
    if (!id) return;
    const peers = this.load();
    if (!(id in peers)) return;
    delete peers[id];
    this.save(peers);
  }

  getOption(id: string, name: string): string {
    if (!id || !name) return '';
    return this.get(id)?.options[name] ?? '';
  }

  setOption(id: string, name: string, value: string): void {
    if (!id || !name) return;
    const peers = this.load();
    const peer = this.ensure(peers, id);
    if (value === '') delete peer.options[name];
    else peer.options[name] = value;
    this.save(peers);
  }

  setPasswordHash(id: string, passwordHash: Uint8Array): void {
    if (!id || passwordHash.length !== PASSWORD_HASH_BYTES) return;
    const peers = this.load();
    const peer = this.ensure(peers, id);
    peer.passwordHash = bytesToBase64(passwordHash);
    this.save(peers);
  }

  getPasswordHash(id: string): Uint8Array | undefined {
    const raw = this.get(id)?.passwordHash ?? '';
    if (!raw) return undefined;
    const bytes = base64ToBytes(raw);
    return bytes && bytes.length === PASSWORD_HASH_BYTES ? bytes : undefined;
  }

  hasPassword(id: string): boolean {
    return this.getPasswordHash(id) !== undefined;
  }

  clearPassword(id: string): void {
    if (!id) return;
    const peers = this.load();
    const peer = peers[id];
    if (!peer || !peer.passwordHash) return;
    peer.passwordHash = '';
    this.save(peers);
  }

  recentPeers(): PeerListEntry[] {
    return Object.values(this.load())
      .filter((peer) => peer.lastConnected > 0)
      .sort((a, b) => b.lastConnected - a.lastConnected || a.id.localeCompare(b.id))
      .map((peer) => this.toListEntry(peer));
  }

  peersForIds(ids: string[]): PeerListEntry[] {
    const peers = this.load();
    const entries: PeerListEntry[] = [];
    for (const id of ids) {
      const peer = peers[id];
      if (peer) entries.push(this.toListEntry(peer));
    }
    return entries;
  }

  private toListEntry(peer: StoredPeer): PeerListEntry {
    return {
      id: peer.id,
      username: peer.username,
      hostname: peer.hostname,
      platform: peer.platform,
      alias: peer.options.alias ?? '',
      hash: peer.passwordHash,
    };
  }
}
