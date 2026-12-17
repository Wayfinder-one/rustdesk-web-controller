import {
  BootstrapMessageEvent,
  BootstrapWindow,
  TERMINAL_CREDENTIAL_TIMEOUT_MS,
  initTerminalBootstrap,
  openTerminalPage,
  parseTerminalRoute,
} from './bootstrap';
import { ConfigStore } from './config';
import { WebRuntime } from './runtime';
import { MemoryStorage } from './test_storage';
import { Session, SessionState } from './types';

const ORIGIN = 'https://rustdesk.example';
const PEER_ID = '123 456';

class FakeTimers {
  private nextId = 1;
  private callbacks = new Map<number, { handler: () => void; timeoutMs: number }>();

  setTimeout = (handler: () => void, timeoutMs: number): unknown => {
    const id = this.nextId++;
    this.callbacks.set(id, { handler, timeoutMs });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.callbacks.delete(handle as number);
  };

  advance(ms: number): void {
    const due: Array<{ id: number; handler: () => void; timeoutMs: number }> = [];
    for (const [id, entry] of this.callbacks) {
      if (entry.timeoutMs <= ms) due.push({ id, ...entry });
    }
    for (const entry of due) {
      this.callbacks.delete(entry.id);
      entry.handler();
    }
  }

  get count(): number {
    return this.callbacks.size;
  }
}

class FakeMessageTarget {
  listeners = new Set<(event: BootstrapMessageEvent) => void>();
  addEventListener = (
    type: 'message',
    listener: (event: BootstrapMessageEvent) => void
  ): void => {
    if (type === 'message') this.listeners.add(listener);
  };
  removeEventListener = (
    type: 'message',
    listener: (event: BootstrapMessageEvent) => void
  ): void => {
    if (type === 'message') this.listeners.delete(listener);
  };
  emit(event: BootstrapMessageEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
  get count(): number {
    return this.listeners.size;
  }
}

interface SentMessage {
  message: Record<string, unknown>;
  targetOrigin: string;
}

function makeChildWindow(opener: BootstrapWindow | null): {
  win: BootstrapWindow;
  sent: SentMessage[];
} {
  const sent: SentMessage[] = [];
  const win: BootstrapWindow = {
    opener,
    postMessage(message: unknown, targetOrigin: string): void {
      sent.push({
        message: message as Record<string, unknown>,
        targetOrigin,
      });
    },
  };
  return { win, sent };
}

function makeParentEnv(child: BootstrapWindow | null): {
  win: BootstrapWindow;
  target: FakeMessageTarget;
  opened: Array<{ url?: string; target?: string }>;
} {
  const target = new FakeMessageTarget();
  const opened: Array<{ url?: string; target?: string }> = [];
  const win: BootstrapWindow = {
    document: { baseURI: `${ORIGIN}/` },
    open(url?: string, targetName?: string): BootstrapWindow | null {
      opened.push({ url, target: targetName });
      return child;
    },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
  };
  return { win, target, opened };
}

function parentOptions(
  win: BootstrapWindow,
  timers: FakeTimers,
  nonce = 'nonce-123'
) {
  return {
    window: win,
    location: { origin: ORIGIN, href: `${ORIGIN}/`, pathname: '/' },
    nonce,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
}

function makeOpener(): {
  opener: BootstrapWindow;
  sent: SentMessage[];
} {
  const sent: SentMessage[] = [];
  const opener: BootstrapWindow = {
    postMessage(message: unknown, targetOrigin: string): void {
      sent.push({
        message: message as Record<string, unknown>,
        targetOrigin,
      });
    },
  };
  return { opener, sent };
}

function childOptions(
  win: BootstrapWindow,
  timers: FakeTimers,
  location: Record<string, unknown>
) {
  return {
    window: win,
    location,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  };
}

function childEnv(
  hash: string,
  opener: BootstrapWindow | null
): {
  win: BootstrapWindow;
  target: FakeMessageTarget;
  timers: FakeTimers;
  location: Record<string, string>;
} {
  const target = new FakeMessageTarget();
  const timers = new FakeTimers();
  const location = {
    origin: ORIGIN,
    href: `${ORIGIN}/${hash}`,
    pathname: '/',
    hash,
  };
  const win: BootstrapWindow = {
    opener,
    location,
    document: { baseURI: `${ORIGIN}/` },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
  };
  return { win, target, timers, location };
}

function readyMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: 'rustdesk-terminal-ready',
    nonce: 'nonce-123',
    peerId: PEER_ID,
    ...overrides,
  };
}

function credentialsMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: 'rustdesk-terminal-credentials',
    nonce: 'nonce-123',
    peerId: PEER_ID,
    password: 's3cret-password',
    loginMethod: 'request-approval',
    ...overrides,
  };
}

test('parent URL contains only origin, base path, encoded peer id and nonce', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const { win, target, opened } = makeParentEnv(child.win);
  child.win.opener = win;

  expect(
    openTerminalPage(
      PEER_ID,
      { password: 's3cret-password', loginMethod: 'request-approval' },
      parentOptions(win, timers, 'nonce-123')
    )
  ).toBe(true);
  expect(opened).toEqual([
    {
      url: `${ORIGIN}/#/terminal/${encodeURIComponent(PEER_ID)}?nonce=nonce-123`,
      target: '_blank',
    },
  ]);
  const url = opened[0].url!;
  expect(url).not.toContain('password');
  expect(url).not.toContain('loginMethod');
  expect(url).not.toContain('s3cret-password');
  expect(url).not.toContain('request-approval');
  expect(target.count).toBe(1);
  expect(timers.count).toBe(1);
});

test('parent honours the document base path and encodes the nonce', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const target = new FakeMessageTarget();
  const opened: string[] = [];
  const win: BootstrapWindow = {
    document: { baseURI: `${ORIGIN}/rustdesk/` },
    open(url) {
      opened.push(url!);
      return child.win;
    },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
  };
  expect(
    openTerminalPage(
      PEER_ID,
      { password: 'pw', loginMethod: '' },
      {
        window: win,
        location: { origin: ORIGIN, href: `${ORIGIN}/rustdesk/` },
        nonce: 'a+b/c',
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      }
    )
  ).toBe(true);
  expect(opened[0]).toBe(
    `${ORIGIN}/rustdesk/#/terminal/${encodeURIComponent(PEER_ID)}?nonce=${encodeURIComponent('a+b/c')}`
  );
});

test('wrong origin, source, nonce, peer id or type cannot deliver credentials', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const { win, target, opened } = makeParentEnv(child.win);
  child.win.opener = win;
  expect(openTerminalPage(PEER_ID, {}, parentOptions(win, timers))).toBe(true);
  const childWindow = child.win;
  const credentials = {
    password: 's3cret-password',
    loginMethod: 'request-approval',
  };
  expect(
    openTerminalPage(PEER_ID, credentials, parentOptions(win, timers, 'nonce-456'))
  ).toBe(true);
  // Two opens from the same fake window returning the same child: only the
  // latest nonce is valid for the child's ready message.
  const [firstOpened, secondOpened] = opened;
  expect(firstOpened.url).toContain('nonce=nonce-123');
  expect(secondOpened.url).toContain('nonce=nonce-456');
  target.emit({
    origin: 'https://attacker.example',
    source: childWindow,
    data: readyMessage({ nonce: 'nonce-123' }),
  });
  target.emit({
    origin: ORIGIN,
    source: {},
    data: readyMessage({ nonce: 'nonce-123' }),
  });
  target.emit({
    origin: ORIGIN,
    source: childWindow,
    data: readyMessage({ nonce: 'wrong-nonce' }),
  });
  target.emit({
    origin: ORIGIN,
    source: childWindow,
    data: readyMessage({ nonce: 'nonce-123', peerId: '999' }),
  });
  target.emit({
    origin: ORIGIN,
    source: childWindow,
    data: { ...readyMessage({ nonce: 'nonce-123' }), type: 'other' },
  });
  target.emit({
    origin: ORIGIN,
    source: childWindow,
    data: null,
  });
  expect(child.sent).toHaveLength(0);
});

test('valid ready delivers credentials once with exact targetOrigin and clears opener', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const { win, target } = makeParentEnv(child.win);
  child.win.opener = win;
  expect(
    openTerminalPage(
      PEER_ID,
      { password: 's3cret-password', loginMethod: 'request-approval' },
      parentOptions(win, timers)
    )
  ).toBe(true);
  const handler = [...target.listeners][0];

  target.emit({
    origin: ORIGIN,
    source: child.win,
    data: readyMessage(),
  });
  expect(child.sent).toEqual([
    {
      message: {
        type: 'rustdesk-terminal-credentials',
        nonce: 'nonce-123',
        peerId: PEER_ID,
        password: 's3cret-password',
        loginMethod: 'request-approval',
      },
      targetOrigin: ORIGIN,
    },
  ]);
  expect(child.win.opener).toBeNull();
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);

  // Replaying the ready message directly or emitting again cannot resend.
  handler({ origin: ORIGIN, source: child.win, data: readyMessage() });
  target.emit({ origin: ORIGIN, source: child.win, data: readyMessage() });
  expect(child.sent).toHaveLength(1);
});

test('parent timeout removes the listener and discounts late ready messages', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const { win, target } = makeParentEnv(child.win);
  child.win.opener = win;
  expect(
    openTerminalPage(
      PEER_ID,
      { password: 's3cret-password', loginMethod: '' },
      parentOptions(win, timers)
    )
  ).toBe(true);
  const handler = [...target.listeners][0];
  expect(timers.count).toBe(1);

  timers.advance(TERMINAL_CREDENTIAL_TIMEOUT_MS);
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
  expect(child.win.opener).toBeNull();
  expect(child.sent).toHaveLength(0);

  handler({ origin: ORIGIN, source: child.win, data: readyMessage() });
  target.emit({ origin: ORIGIN, source: child.win, data: readyMessage() });
  expect(child.sent).toHaveLength(0);
});

test('blocked popup returns false and leaves no listener or timer behind', () => {
  const timers = new FakeTimers();
  const { win, target, opened } = makeParentEnv(null);
  expect(
    openTerminalPage(PEER_ID, { password: 'pw', loginMethod: '' }, parentOptions(win, timers))
  ).toBe(false);
  expect(opened).toHaveLength(1);
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
});

test('child sends ready only to the exact origin and rejects mismatched credentials', async () => {
  const { opener, sent: openerSent } = makeOpener();
  const { win, target, timers, location } = childEnv(
    `#/terminal/${encodeURIComponent(PEER_ID)}?nonce=nonce-123`,
    opener
  );
  const child = initTerminalBootstrap(childOptions(win, timers, location));
  expect(child).not.toBeNull();
  expect(child!.peerId).toBe(PEER_ID);
  expect(child!.nonce).toBe('nonce-123');
  expect(openerSent).toEqual([
    {
      message: {
        type: 'rustdesk-terminal-ready',
        nonce: 'nonce-123',
        peerId: PEER_ID,
      },
      targetOrigin: ORIGIN,
    },
  ]);
  expect(target.count).toBe(1);
  expect(timers.count).toBe(1);

  const delivered: string[] = [];
  expect(
    win.waitForWebTerminalLaunch!((payload) => delivered.push(payload))
  ).toBe(true);

  const invalidEvents: BootstrapMessageEvent[] = [
    {
      origin: 'https://attacker.example',
      source: opener,
      data: credentialsMessage(),
    },
    { origin: ORIGIN, source: {}, data: credentialsMessage() },
    { origin: ORIGIN, source: opener, data: credentialsMessage({ nonce: 'other' }) },
    { origin: ORIGIN, source: opener, data: credentialsMessage({ peerId: '999' }) },
    {
      origin: ORIGIN,
      source: opener,
      data: { ...credentialsMessage(), type: 'rustdesk-terminal-ready' },
    },
    { origin: ORIGIN, source: opener, data: undefined },
  ];
  for (const event of invalidEvents) target.emit(event);
  expect(delivered).toHaveLength(0);
  expect(target.count).toBe(1);
  expect(timers.count).toBe(1);
  expect(win.opener).toBe(opener);

  const handler = [...target.listeners][0];
  target.emit({ origin: ORIGIN, source: opener, data: credentialsMessage() });
  const payload = await child!.ready;
  expect(payload).toEqual({
    peerId: PEER_ID,
    password: 's3cret-password',
    loginMethod: 'request-approval',
  });
  expect(delivered).toEqual([JSON.stringify(payload)]);
  expect(JSON.parse(delivered[0])).not.toHaveProperty('nonce');
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
  expect(win.opener).toBeNull();

  // A replayed credentials message and a second waiter cannot receive it.
  handler({ origin: ORIGIN, source: opener, data: credentialsMessage() });
  target.emit({ origin: ORIGIN, source: opener, data: credentialsMessage() });
  const late: string[] = [];
  expect(
    win.waitForWebTerminalLaunch!((value) => late.push(value))
  ).toBe(false);
  expect(delivered).toHaveLength(1);
  expect(late).toHaveLength(0);
});

test('child times out without credentials so Flutter can prompt for a password', async () => {
  const { opener, sent: openerSent } = makeOpener();
  const { win, target, timers, location } = childEnv(
    `#/terminal/${encodeURIComponent(PEER_ID)}?nonce=nonce-123`,
    opener
  );
  const child = initTerminalBootstrap(childOptions(win, timers, location));
  expect(child).not.toBeNull();
  const delivered: string[] = [];
  expect(
    win.waitForWebTerminalLaunch!((payload) => delivered.push(payload))
  ).toBe(true);
  const handler = [...target.listeners][0];
  expect(openerSent).toHaveLength(1);

  timers.advance(TERMINAL_CREDENTIAL_TIMEOUT_MS);
  const payload = await child!.ready;
  expect(payload).toEqual({ peerId: PEER_ID, password: '', loginMethod: '' });
  expect(delivered).toEqual([JSON.stringify(payload)]);
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
  expect(win.opener).toBeNull();

  handler({
    origin: ORIGIN,
    source: opener,
    data: credentialsMessage(),
  });
  expect(await child!.ready).toEqual({
    peerId: PEER_ID,
    password: '',
    loginMethod: '',
  });
  expect(delivered).toHaveLength(1);
});

test('child with a closed opener or bare route launches without requesting credentials', async () => {
  const { opener, sent: openerSent } = makeOpener();
  const noOpener = childEnv(
    `#/terminal/${encodeURIComponent(PEER_ID)}?nonce=nonce-123`,
    null
  );
  const childNoOpener = initTerminalBootstrap(
    childOptions(noOpener.win, noOpener.timers, noOpener.location)
  );
  expect(childNoOpener).not.toBeNull();
  expect(openerSent).toHaveLength(0);
  expect(noOpener.target.count).toBe(0);
  expect(noOpener.timers.count).toBe(0);
  expect(await childNoOpener!.ready).toEqual({
    peerId: PEER_ID,
    password: '',
    loginMethod: '',
  });
  const delivered: string[] = [];
  expect(
    noOpener.win.waitForWebTerminalLaunch!((payload) => delivered.push(payload))
  ).toBe(true);
  expect(delivered).toEqual([
    JSON.stringify({ peerId: PEER_ID, password: '', loginMethod: '' }),
  ]);

  const bare = childEnv(`#/terminal/${encodeURIComponent(PEER_ID)}`, opener);
  const childBare = initTerminalBootstrap(
    childOptions(bare.win, bare.timers, bare.location)
  );
  expect(childBare).not.toBeNull();
  expect(openerSent).toHaveLength(0);
  expect(bare.target.count).toBe(0);
  expect(bare.timers.count).toBe(0);
  expect(bare.win.opener).toBeNull();
  expect(await childBare!.ready).toEqual({
    peerId: PEER_ID,
    password: '',
    loginMethod: '',
  });
});

test('non-terminal route installs a wait API that returns false and does not touch opener', () => {
  const { opener } = makeOpener();
  const { win, target, timers, location } = childEnv('#/', opener);
  const child = initTerminalBootstrap(childOptions(win, timers, location));
  expect(child).toBeNull();
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
  expect(win.opener).toBe(opener);
  const delivered: string[] = [];
  expect(
    win.waitForWebTerminalLaunch!((payload) => delivered.push(payload))
  ).toBe(false);
  expect(delivered).toHaveLength(0);
});

test('parseTerminalRoute accepts only the terminal hash shape', () => {
  expect(
    parseTerminalRoute(
      `#/terminal/${encodeURIComponent(PEER_ID)}?nonce=nonce-123`
    )
  ).toEqual({ peerId: PEER_ID, nonce: 'nonce-123' });
  expect(parseTerminalRoute('#/terminal/123')).toEqual({
    peerId: '123',
    nonce: '',
  });
  expect(parseTerminalRoute('#/file/123')).toBeNull();
  expect(parseTerminalRoute('#/terminal/')).toBeNull();
  expect(parseTerminalRoute('#/terminal/123/extra')).toBeNull();
  expect(parseTerminalRoute('')).toBeNull();
  expect(parseTerminalRoute(undefined)).toBeNull();
});

class FakeSession implements Session {
  state: SessionState = 'idle';
  async start(): Promise<void> {
    this.state = 'ready';
  }
  handle(): unknown {
    return '';
  }
  close(): void {
    this.state = 'closed';
  }
  getTerminalLaunchCredentials() {
    return { password: 's3cret-password', loginMethod: 'request-approval' };
  }
}

function withRuntimeGlobals(win: BootstrapWindow, fn: () => void): void {
  const globalObject = globalThis as any;
  const previousWindow = globalObject.window;
  const previousLocation = globalObject.location;
  globalObject.window = win;
  globalObject.location = { origin: ORIGIN, href: `${ORIGIN}/`, pathname: '/' };
  try {
    fn();
  } finally {
    if (previousWindow === undefined) delete globalObject.window;
    else globalObject.window = previousWindow;
    if (previousLocation === undefined) delete globalObject.location;
    else globalObject.location = previousLocation;
  }
}

function runtimeWithSession(
  events?: Array<{ name: string; payload: Record<string, unknown> }>
): WebRuntime {
  const runtime = new WebRuntime(
    new ConfigStore(new MemoryStorage(), new MemoryStorage()),
    () => new FakeSession(),
    events
      ? { emit: (name, payload) => events.push({ name, payload }) }
      : undefined
  );
  runtime.set(
    'session_add_sync',
    JSON.stringify({ id: PEER_ID, password: 's3cret-password' })
  );
  runtime.set('session_start', JSON.stringify({ id: PEER_ID }));
  return runtime;
}

test('open_terminal_page opens synchronously and forwards session credentials only after ready', () => {
  const timers = new FakeTimers();
  const child = makeChildWindow(null);
  const { win, target, opened } = makeParentEnv(child.win);
  win.setTimeout = timers.setTimeout;
  win.clearTimeout = timers.clearTimeout;
  child.win.opener = win;
  const runtime = runtimeWithSession();
  withRuntimeGlobals(win, () => {
    expect(runtime.set('open_terminal_page', PEER_ID)).toBe('');
    expect(opened).toHaveLength(1);
    const url = opened[0].url!;
    expect(url).toBe(
      `${ORIGIN}/#/terminal/${encodeURIComponent(PEER_ID)}?nonce=${encodeURIComponent(
        new URL(url).hash.split('nonce=')[1]
      )}`
    );
    expect(url).not.toContain('s3cret-password');
    expect(url).not.toContain('request-approval');
    expect(target.count).toBe(1);
    const nonce = decodeURIComponent(
      new URL(url).hash.split('nonce=')[1] ?? ''
    );
    expect(nonce.length).toBeGreaterThan(0);

    target.emit({
      origin: ORIGIN,
      source: child.win,
      data: readyMessage({ nonce }),
    });
    expect(child.sent).toEqual([
      {
        message: {
          type: 'rustdesk-terminal-credentials',
          nonce,
          peerId: PEER_ID,
          password: 's3cret-password',
          loginMethod: 'request-approval',
        },
        targetOrigin: ORIGIN,
      },
    ]);
    expect(child.win.opener).toBeNull();
  });
});

test('open_terminal_page reports a clear msgbox error when the popup is blocked', () => {
  const timers = new FakeTimers();
  const { win, target } = makeParentEnv(null);
  win.setTimeout = timers.setTimeout;
  win.clearTimeout = timers.clearTimeout;
  const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
  const runtime = runtimeWithSession(events);
  withRuntimeGlobals(win, () => {
    expect(runtime.set('open_terminal_page', PEER_ID)).toBe('');
  });
  expect(target.count).toBe(0);
  expect(timers.count).toBe(0);
  expect(events).toHaveLength(1);
  expect(events[0].name).toBe('msgbox');
  expect(events[0].payload).toMatchObject({
    type: 'error',
    title: 'Terminal Error',
  });
  expect(String(events[0].payload.text)).toContain('pop-ups');
});
