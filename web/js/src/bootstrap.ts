/**
 * Same-origin, one-time credential handoff from a remote desktop tab to a
 * terminal tab it opens. The terminal URL only contains the peer id and a
 * random nonce; credentials travel over postMessage after origin/source/nonce
 * checks and stay in memory. The child exposes a small wait API so the
 * existing Flutter terminal page can start with the typed password (or with
 * an empty password so Flutter prompts when no credentials arrive).
 */

export interface TerminalLaunchCredentials {
  password: string;
  loginMethod: string;
}

export interface TerminalLaunchPayload extends TerminalLaunchCredentials {
  peerId: string;
}

export interface TerminalReadyMessage {
  type: 'rustdesk-terminal-ready';
  nonce: string;
  peerId: string;
}

export interface TerminalCredentialsMessage extends TerminalLaunchCredentials {
  type: 'rustdesk-terminal-credentials';
  nonce: string;
  peerId: string;
}

export interface BootstrapMessageEvent {
  origin?: string;
  source?: unknown;
  data?: unknown;
}

export interface BootstrapLocation {
  origin?: string;
  href?: string;
  pathname?: string;
  hash?: string;
}

export interface BootstrapDocument {
  baseURI?: string;
}

export interface BootstrapWindow {
  opener?: BootstrapWindow | null;
  location?: BootstrapLocation;
  document?: BootstrapDocument;
  open?(url?: string, target?: string): BootstrapWindow | null;
  addEventListener?(
    type: 'message',
    listener: (event: BootstrapMessageEvent) => void
  ): void;
  removeEventListener?(
    type: 'message',
    listener: (event: BootstrapMessageEvent) => void
  ): void;
  postMessage?(message: unknown, targetOrigin: string): void;
  setTimeout?(handler: () => void, timeoutMs: number): unknown;
  clearTimeout?(handle: unknown): void;
  waitForWebTerminalLaunch?: (callback: (payload: string) => void) => boolean;
}

export interface TerminalBootstrapOptions {
  window?: BootstrapWindow;
  location?: BootstrapLocation;
  document?: BootstrapDocument;
  basePath?: string;
  nonce?: string;
  randomNonce?: () => string;
  setTimeout?: (handler: () => void, timeoutMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  credentialTimeoutMs?: number;
}

export interface TerminalChildBootstrap {
  readonly peerId: string;
  readonly nonce: string;
  readonly ready: Promise<TerminalLaunchPayload>;
}

interface ResolvedBootstrapEnv {
  win: BootstrapWindow;
  origin: string;
  basePath: string;
  setTimer: (handler: () => void, timeoutMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

interface PendingTerminalLaunch {
  nonce: string;
  peerId: string;
  child: BootstrapWindow | null;
  credentials: TerminalLaunchCredentials;
}

interface ParsedTerminalRoute {
  peerId: string;
  nonce: string;
}

export const TERMINAL_CREDENTIAL_TIMEOUT_MS = 3000;
export const TERMINAL_READY_MESSAGE = 'rustdesk-terminal-ready';
export const TERMINAL_CREDENTIALS_MESSAGE = 'rustdesk-terminal-credentials';

const pendingLaunches = new Map<string, PendingTerminalLaunch>();

function resolveOrigin(location: BootstrapLocation): string {
  if (typeof location.origin === 'string' && location.origin) {
    return location.origin;
  }
  if (typeof location.href === 'string' && location.href) {
    try {
      return new URL(location.href).origin;
    } catch (_) {
      return '';
    }
  }
  return '';
}

function resolveDocumentBasePath(
  document: BootstrapDocument | undefined,
  location: BootstrapLocation
): string {
  const candidates = [document?.baseURI, location.href];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    try {
      const pathname = new URL(candidate).pathname;
      if (pathname.endsWith('/')) return pathname;
      const slash = pathname.lastIndexOf('/');
      return slash >= 0 ? pathname.slice(0, slash + 1) : '/';
    } catch (_) {
      // Try the next source.
    }
  }
  const pathname =
    typeof location.pathname === 'string' && location.pathname
      ? location.pathname
      : '/';
  if (pathname.endsWith('/')) return pathname;
  const slash = pathname.lastIndexOf('/');
  return slash >= 0 ? pathname.slice(0, slash + 1) : '/';
}

function normalizeBasePath(basePath: string): string {
  if (!basePath) return '/';
  const leading = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return leading.endsWith('/') ? leading : `${leading}/`;
}

function resolveEnv(
  options: TerminalBootstrapOptions,
  needsWindowOpen: boolean
): ResolvedBootstrapEnv | null {
  const globalObject = globalThis as any;
  const win = options.window ?? globalObject.window;
  if (!win || typeof win !== 'object') return null;
  if (needsWindowOpen && typeof win.open !== 'function') return null;
  const location =
    options.location ??
    (win as BootstrapWindow).location ??
    globalObject.location;
  if (!location || typeof location !== 'object') return null;
  const origin = resolveOrigin(location);
  if (!origin || origin === 'null') return null;
  const basePath =
    options.basePath !== undefined
      ? normalizeBasePath(options.basePath)
      : resolveDocumentBasePath(options.document ?? (win as BootstrapWindow).document, location);
  const setTimer =
    options.setTimeout ??
    (typeof (win as BootstrapWindow).setTimeout === 'function'
      ? (handler: () => void, timeoutMs: number) =>
          (win as BootstrapWindow).setTimeout!(handler, timeoutMs)
      : (handler: () => void, timeoutMs: number) =>
          setTimeout(handler, timeoutMs));
  const clearTimer =
    options.clearTimeout ??
    (typeof (win as BootstrapWindow).clearTimeout === 'function'
      ? (handle: unknown) =>
          (win as BootstrapWindow).clearTimeout!(handle)
      : (handle: unknown) => clearTimeout(handle as any));
  return { win: win as BootstrapWindow, origin, basePath, setTimer, clearTimer };
}

function createNonce(options: TerminalBootstrapOptions): string {
  if (typeof options.nonce === 'string' && options.nonce.length > 0) {
    return options.nonce;
  }
  if (options.randomNonce) {
    const generated = options.randomNonce();
    if (typeof generated === 'string' && generated.length > 0) return generated;
  }
  try {
    const cryptoObject = (globalThis as any).crypto;
    if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      cryptoObject.getRandomValues(bytes);
      let result = '';
      for (let i = 0; i < bytes.length; i++) {
        result += bytes[i].toString(16).padStart(2, '0');
      }
      if (result) return result;
    }
  } catch (_) {
    // Fall through to a best-effort value when Web Crypto is unavailable.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function disconnectOpener(target: BootstrapWindow | null): void {
  if (!target) return;
  try {
    target.opener = null;
  } catch (_) {
    // A closed or restricted child window has no opener left to clear.
  }
}

function timeoutFrom(options: TerminalBootstrapOptions): number {
  if (
    typeof options.credentialTimeoutMs === 'number' &&
    Number.isFinite(options.credentialTimeoutMs) &&
    options.credentialTimeoutMs > 0
  ) {
    return options.credentialTimeoutMs;
  }
  return TERMINAL_CREDENTIAL_TIMEOUT_MS;
}

function sanitizeCredentials(
  credentials: Partial<TerminalLaunchCredentials> | undefined
): TerminalLaunchCredentials {
  return {
    password:
      credentials && typeof credentials.password === 'string'
        ? credentials.password
        : '',
    loginMethod:
      credentials && typeof credentials.loginMethod === 'string'
        ? credentials.loginMethod
        : '',
  };
}

/**
 * Open a same-origin terminal page in a new tab from the current click stack.
 * Resolves no credentials in the URL; the child receives them only after it
 * identifies itself with a matching origin/source/nonce/peerId.
 */
export function openTerminalPage(
  peerId: string,
  credentials: Partial<TerminalLaunchCredentials> = {},
  options: TerminalBootstrapOptions = {}
): boolean {
  if (typeof peerId !== 'string' || peerId.length === 0) return false;
  const env = resolveEnv(options, true);
  if (
    !env ||
    typeof env.win.addEventListener !== 'function' ||
    typeof env.win.removeEventListener !== 'function'
  ) {
    return false;
  }
  const nonce = createNonce(options);
  if (!nonce) return false;
  const url = `${env.origin}${env.basePath}#/terminal/${encodeURIComponent(
    peerId
  )}?nonce=${encodeURIComponent(nonce)}`;
  let child: BootstrapWindow | null = null;
  let timer: unknown;
  let settled = false;
  const pending: PendingTerminalLaunch = {
    nonce,
    peerId,
    child: null,
    credentials: sanitizeCredentials(credentials),
  };

  const finish = (deliver: boolean): void => {
    if (settled) return;
    settled = true;
    env.win.removeEventListener!('message', onMessage);
    if (timer !== undefined) {
      env.clearTimer(timer);
      timer = undefined;
    }
    pendingLaunches.delete(nonce);
    if (deliver && child && typeof child.postMessage === 'function') {
      try {
        child.postMessage(
          {
            type: TERMINAL_CREDENTIALS_MESSAGE,
            nonce,
            peerId,
            password: pending.credentials.password,
            loginMethod: pending.credentials.loginMethod,
          } as TerminalCredentialsMessage,
          env.origin
        );
      } catch (_) {
        // The child may have closed while it was handing over credentials.
      }
    }
    pending.credentials = { password: '', loginMethod: '' };
    disconnectOpener(child);
  };

  const onMessage = (event: BootstrapMessageEvent): void => {
    if (settled) return;
    if (!event || event.origin !== env.origin) return;
    const current = pendingLaunches.get(nonce);
    if (!current || !child || current.child !== child) return;
    if (event.source !== child) return;
    const data = event.data as Record<string, unknown> | null | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      data.type !== TERMINAL_READY_MESSAGE
    ) {
      return;
    }
    if (typeof data.nonce !== 'string' || data.nonce !== current.nonce) return;
    if (typeof data.peerId !== 'string' || data.peerId !== current.peerId) return;
    finish(true);
  };

  env.win.addEventListener('message', onMessage);
  try {
    child = env.win.open!(url, '_blank');
  } catch (_) {
    child = null;
  }
  if (!child) {
    finish(false);
    return false;
  }
  pending.child = child;
  pendingLaunches.set(nonce, pending);
  timer = env.setTimer(() => finish(false), timeoutFrom(options));
  return true;
}

function locationHash(location: BootstrapLocation): string {
  if (typeof location.hash === 'string') return location.hash;
  if (typeof location.href === 'string' && location.href) {
    try {
      return new URL(location.href).hash;
    } catch (_) {
      return '';
    }
  }
  return '';
}

function parseQueryValue(query: string, name: string): string {
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const separator = pair.indexOf('=');
    const key = separator >= 0 ? pair.slice(0, separator) : pair;
    if (key !== name) continue;
    const raw = separator >= 0 ? pair.slice(separator + 1) : '';
    try {
      return decodeURIComponent(raw);
    } catch (_) {
      return '';
    }
  }
  return '';
}

/** Parse `#/terminal/<encoded peer id>?nonce=<nonce>` from a hash. */
export function parseTerminalRoute(
  hash: string | undefined
): ParsedTerminalRoute | null {
  if (typeof hash !== 'string' || !hash) return null;
  let route = hash.startsWith('#') ? hash.slice(1) : hash;
  const queryStart = route.indexOf('?');
  const query = queryStart >= 0 ? route.slice(queryStart + 1) : '';
  route = queryStart >= 0 ? route.slice(0, queryStart) : route;
  const segments = route.split('/');
  if (segments.length > 0 && segments[0] === '') segments.shift();
  if (segments.length !== 2 || segments[0] !== 'terminal' || !segments[1]) {
    return null;
  }
  let peerId: string;
  try {
    peerId = decodeURIComponent(segments[1]);
  } catch (_) {
    return null;
  }
  if (!peerId) return null;
  return { peerId, nonce: query ? parseQueryValue(query, 'nonce') : '' };
}

/**
 * Initialize the terminal side of the handoff for the current page. Installs
 * `window.waitForWebTerminalLaunch(callback)` so Flutter can await the launch
 * payload; returns null unless the current hash is a terminal route.
 */
export function initTerminalBootstrap(
  options: TerminalBootstrapOptions = {}
): TerminalChildBootstrap | null {
  const env = resolveEnv(options, false);
  if (!env) return null;
  const globalObject = globalThis as any;
  const location: BootstrapLocation =
    options.location ?? env.win.location ?? globalObject.location ?? {};
  const route = parseTerminalRoute(locationHash(location));
  const win = env.win;

  let resolvedPayload: string | null = null;
  let delivered = false;
  let waiters: Array<(payload: string) => void> = [];

  const waitForWebTerminalLaunch = (
    callback: (payload: string) => void
  ): boolean => {
    if (typeof callback !== 'function' || delivered) return false;
    if (resolvedPayload !== null) {
      const payload = resolvedPayload;
      resolvedPayload = null;
      delivered = true;
      try {
        callback(payload);
      } catch (_) {
        // A Dart callback that throws must not break the page boot.
      }
      return true;
    }
    if (!route) return false;
    if (waiters.length > 0) return false;
    waiters.push(callback);
    return true;
  };
  win.waitForWebTerminalLaunch = waitForWebTerminalLaunch;
  if (!route) return null;

  let resolveReady!: (payload: TerminalLaunchPayload) => void;
  const ready = new Promise<TerminalLaunchPayload>((resolve) => {
    resolveReady = resolve;
  });
  const publish = (password: string, loginMethod: string): void => {
    const payload: TerminalLaunchPayload = {
      peerId: route.peerId,
      password,
      loginMethod,
    };
    resolveReady(payload);
    const json = JSON.stringify(payload);
    if (waiters.length > 0) {
      const queued = waiters;
      waiters = [];
      delivered = true;
      for (const waiter of queued) {
        try {
          waiter(json);
        } catch (_) {
          // Ignore a broken waiter; other waiters still receive the launch.
        }
      }
    } else {
      resolvedPayload = json;
    }
  };

  const opener = win.opener ?? null;
  let finished = false;
  let timer: unknown;
  let listening = false;

  const onMessage = (event: BootstrapMessageEvent): void => {
    if (finished) return;
    if (!event || event.origin !== env.origin) return;
    if (!opener || event.source !== opener) return;
    const data = event.data as Record<string, unknown> | null | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      data.type !== TERMINAL_CREDENTIALS_MESSAGE
    ) {
      return;
    }
    if (typeof data.nonce !== 'string' || data.nonce !== route.nonce) return;
    if (typeof data.peerId !== 'string' || data.peerId !== route.peerId) return;
    finish(
      typeof data.password === 'string' ? data.password : '',
      typeof data.loginMethod === 'string' ? data.loginMethod : ''
    );
  };

  const finish = (password: string, loginMethod: string): void => {
    if (finished) return;
    finished = true;
    if (listening) {
      listening = false;
      if (typeof win.removeEventListener === 'function') {
        win.removeEventListener('message', onMessage);
      }
    }
    if (timer !== undefined) {
      env.clearTimer(timer);
      timer = undefined;
    }
    try {
      win.opener = null;
    } catch (_) {
      // The opener reference may already be gone; launch still continues.
    }
    publish(password, loginMethod);
  };

  const child: TerminalChildBootstrap = {
    peerId: route.peerId,
    nonce: route.nonce,
    ready,
  };

  if (
    !route.nonce ||
    !opener ||
    typeof win.addEventListener !== 'function' ||
    typeof win.removeEventListener !== 'function'
  ) {
    finish('', '');
    return child;
  }

  listening = true;
  win.addEventListener('message', onMessage);
  timer = env.setTimer(() => finish('', ''), timeoutFrom(options));
  try {
    if (typeof opener.postMessage === 'function') {
      opener.postMessage(
        {
          type: TERMINAL_READY_MESSAGE,
          nonce: route.nonce,
          peerId: route.peerId,
        } as TerminalReadyMessage,
        env.origin
      );
    } else {
      finish('', '');
    }
  } catch (_) {
    finish('', '');
  }
  return child;
}
