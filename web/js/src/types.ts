export type SessionKind = 'desktop' | 'file' | 'terminal';

export type SessionState =
  | 'idle'
  | 'resolving'
  | 'relaying'
  | 'securing'
  | 'authenticating'
  | 'waiting_approval'
  | 'ready'
  | 'closed'
  | 'error';

export interface SessionRequest {
  peerId: string;
  kind: SessionKind;
  password: string;
  loginMethod: string;
  connToken?: string;
  forceRelay?: boolean;
  switchUuid?: string;
  isSharedPassword?: boolean;
}

export interface Session {
  readonly state: SessionState;
  start(request: SessionRequest): Promise<void>;
  handle(command: string, value?: unknown): unknown;
  close(): void;
}

export type SessionFactory = (request: SessionRequest) => Session;

export interface SessionEventSink {
  emit(name: string, payload: Record<string, unknown>): void;
}

export type MessageSender = (message: import('./message').Message) => void;

export interface VideoPacket {
  display: number;
  codec: 'vp9' | 'vp8';
  key: boolean;
  timestamp: number;
  data: Uint8Array;
}

export interface WebKeyEvent {
  name: string;
  usbHid: number;
  lockModes: number;
  down: boolean;
}

export interface DisplayLayout {
  display: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cursorDisplay: number;
  generation: number;
}

export interface LocalFile {
  name: string;
  relativePath: string;
  size: number;
  /** Last modification time in seconds since the Unix epoch, when known. */
  modifiedTime?: number;
  stream(): ReadableStream<Uint8Array>;
}

export interface TransferRequest {
  id: number;
  to: string;
  fileNum?: number;
  includeHidden?: boolean;
  isDir?: boolean;
  isRemote?: boolean;
  handleIndex?: number;
  path?: string;
}

export interface DownloadJob {
  id: number;
  fileNum: number;
  relativePath: string;
  totalBytes?: number;
}

export interface WritableWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export function versionToNumber(version: string): number {
  try {
    const parts = version.split('-');
    let n = 0;
    let last = 0;
    for (const x of parts[0].split('.')) {
      last = parseInt(x, 10) || 0;
      n = n * 1000 + last;
    }
    n -= last;
    n += last * 10;
    if (parts.length > 1) n += parseInt(parts[1], 10) || 0;
    return n;
  } catch (_) {
    return 0;
  }
}

export function toDartValue(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (value instanceof Uint8Array) return `[${value.toString()}]`;
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value;
  return JSON.stringify(value);
}

export function dartEventPayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!key) continue;
    out[key] = toDartValue(value);
  }
  return out;
}
