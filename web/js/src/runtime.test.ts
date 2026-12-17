import { ConfigStore } from './config';
import { WebRuntime } from './runtime';
import { MemoryStorage } from './test_storage';
import { Session, SessionRequest, SessionState } from './types';

class FakeSession implements Session {
  state: SessionState = 'idle';
  requests: SessionRequest[] = [];
  commands: Array<[string, unknown]> = [];
  closed = 0;
  async start(request: SessionRequest): Promise<void> {
    this.requests.push(request);
    this.state = 'ready';
  }
  handle(command: string, value?: unknown): unknown {
    this.commands.push([command, value]);
    if (command === 'option:toggle') return Boolean(value);
    if (command === 'get_image_quality') return 'balanced';
    if (command === 'remember') return false;
    return '';
  }
  close(): void {
    this.closed++;
    this.state = 'closed';
  }
}

function makeStore(): ConfigStore {
  return new ConfigStore(new MemoryStorage(), new MemoryStorage());
}

test('unknown commands fail explicitly instead of becoming silent no-ops', () => {
  const runtime = new WebRuntime(makeStore(), () => {
    throw new Error('no session');
  });
  expect(() => runtime.set('not-a-command')).toThrow(
    'Unsupported Web command: not-a-command'
  );
});

test('session commands before a session exists name the missing command', () => {
  const runtime = new WebRuntime(makeStore(), () => {
    throw new Error('no session');
  });
  expect(() => runtime.set('login', '{}')).toThrow(
    'No active Web session for command: login'
  );
  expect(runtime.get('remember')).toBe('');
});

test('session_add_sync and session_start create a desktop request and route commands', async () => {
  const session = new FakeSession();
  let factoryCalls = 0;
  const runtime = new WebRuntime(makeStore(), (request) => {
    factoryCalls++;
    expect(request).toEqual({
      peerId: '123456789',
      kind: 'desktop',
      password: 'secret',
      loginMethod: '',
    });
    return session;
  });
  expect(
    runtime.set(
      'session_add_sync',
      JSON.stringify({
        id: '123456789',
        password: 'secret',
        is_shared_password: false,
        login_method: '',
        isFileTransfer: false,
        isViewCamera: false,
        isTerminal: false,
      })
    )
  ).toBe('');
  expect(factoryCalls).toBe(0);
  runtime.set('session_start', JSON.stringify({ id: '123456789' }));
  await Promise.resolve();
  expect(factoryCalls).toBe(1);
  expect(session.requests).toHaveLength(1);
  expect(runtime.set('login', '{}')).toBe('');
  expect(session.commands).toEqual([['login', '{}']]);
  runtime.set('session_close');
  expect(session.closed).toBe(1);
  expect(runtime.get('remember')).toBe('');
});

test('file and terminal sessions use their respective connection kinds', async () => {
  const kinds: string[] = [];
  const runtime = new WebRuntime(makeStore(), (request) => {
    kinds.push(request.kind);
    return new FakeSession();
  });
  runtime.set(
    'session_add_sync',
    JSON.stringify({ id: '111', isFileTransfer: true, isTerminal: false })
  );
  runtime.set('session_start', JSON.stringify({ id: '111' }));
  await Promise.resolve();
  runtime.set('session_close');
  runtime.set(
    'session_add_sync',
    JSON.stringify({ id: '222', isFileTransfer: false, isTerminal: true })
  );
  runtime.set('session_start', JSON.stringify({ id: '222' }));
  await Promise.resolve();
  expect(kinds).toEqual(['file', 'terminal']);
});

test('session options persist in session storage and session-only values fall back', () => {
  const runtime = new WebRuntime(makeStore(), () => new FakeSession());
  expect(runtime.get('option:session', 'view_style')).toBe('original');
  runtime.set(
    'option:session',
    JSON.stringify({ name: 'view_style', value: 'stretch' })
  );
  expect(runtime.get('option:session', 'view_style')).toBe('stretch');
  expect(runtime.get('option:local', 'view_style')).toBe('');
});


test('langs and translate use the generated language tables and saved option', () => {
  const store = makeStore();
  const runtime = new WebRuntime(store, () => new FakeSession());
  const langs = JSON.parse(runtime.get('langs'));
  expect(langs).toContainEqual(['zh-cn', '简体中文 (zh-cn)']);
  expect(langs).toContainEqual(['en', 'English (en)']);
  expect(
    runtime.get(
      'translate',
      JSON.stringify({ locale: 'zh-CN', text: 'Status' })
    )
  ).toBe('状态');
  store.set('option:local', JSON.stringify({ name: 'lang', value: 'zh-cn' }));
  expect(
    runtime.get(
      'translate',
      JSON.stringify({ locale: 'en-US', text: 'empty_recent_tip' })
    )
  ).toBe('无最近会话，是时候开始新会话了！');
  expect(
    runtime.get('translate', JSON.stringify({ locale: 'en-US', text: 'Status' }))
  ).toBe('状态');
  store.set('option:local', JSON.stringify({ name: 'lang', value: '' }));
  expect(
    runtime.get('translate', JSON.stringify({ locale: 'en-US', text: 'Status' }))
  ).toBe('Status');
});


test('cursor updates and resets are accepted instead of throwing bridge errors', () => {
  const runtime = new WebRuntime(makeStore(), () => new FakeSession());
  expect(runtime.set('cursor', 'auto')).toBe('');
  expect(runtime.set('cursor', JSON.stringify({ url: 'default', hotx: 0, hoty: 0 }))).toBe('');
});


test('browser fullscreen uses the Fullscreen API and reports changes', () => {
  const doc: any = {
    fullscreenElement: null,
    documentElement: {
      requestFullscreen: jest.fn(() => {
        doc.fullscreenElement = doc.documentElement;
        return Promise.resolve();
      }),
    },
    exitFullscreen: jest.fn(() => {
      doc.fullscreenElement = null;
      return Promise.resolve();
    }),
  };
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousCallback = (globalThis as any).onFullscreenChanged;
  const changed = jest.fn();
  Object.defineProperty(globalThis, 'document', {
    value: doc,
    configurable: true,
    writable: true,
  });
  (globalThis as any).onFullscreenChanged = changed;
  try {
    const runtime = new WebRuntime(makeStore(), () => new FakeSession());
    expect(runtime.get('fullscreen')).toBe('N');
    runtime.set('fullscreen', 'Y');
    expect(doc.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(runtime.get('fullscreen')).toBe('Y');
    runtime.notifyFullscreenChanged(true);
    expect(changed).toHaveBeenLastCalledWith(true);
    runtime.set('fullscreen', 'N');
    expect(doc.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(runtime.get('fullscreen')).toBe('N');
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete (globalThis as any).document;
    if (previousCallback === undefined) delete (globalThis as any).onFullscreenChanged;
    else (globalThis as any).onFullscreenChanged = previousCallback;
  }
});


test('peer lists are loaded from local storage and removal updates them', async () => {
  const store = makeStore();
  const runtime = new WebRuntime(store, () => new FakeSession());
  store.peers.recordLogin('111', {
    username: 'alice',
    hostname: 'workstation',
    platform: 'Windows',
  });
  store.peers.setPasswordHash('111', new Uint8Array(32).fill(5));
  const events: any[] = [];
  const previous = (globalThis as any).onRegisteredEvent;
  (globalThis as any).onRegisteredEvent = (message: string) => {
    events.push(JSON.parse(message));
  };
  try {
    expect(runtime.get('peer_exists', '111')).toBe('true');
    expect(runtime.get('peer_has_password', '111')).toBe('true');
    expect(runtime.get('peer_exists', 'missing')).toBe('false');
    runtime.get('load_recent_peers');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events.at(-1)).toMatchObject({ name: 'load_recent_peers' });
    expect(JSON.parse(events.at(-1).peers)).toEqual([
      expect.objectContaining({ id: '111', username: 'alice', hostname: 'workstation' }),
    ]);

    runtime.set('fav', JSON.stringify(['111']));
    runtime.get('load_fav_peers');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events.at(-1)).toMatchObject({ name: 'load_fav_peers' });
    expect(JSON.parse(events.at(-1).peers)).toHaveLength(1);

    runtime.set('remove_peer', '111');
    expect(runtime.get('peer_exists', '111')).toBe('false');
    runtime.get('load_recent_peers');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(JSON.parse(events.at(-1).peers)).toEqual([]);
  } finally {
    if (previous === undefined) delete (globalThis as any).onRegisteredEvent;
    else (globalThis as any).onRegisteredEvent = previous;
  }
});


test('query_onlines fetches peer states and emits the registered callback', async () => {
  const runtime = new WebRuntime(makeStore(), () => new FakeSession());
  const events: any[] = [];
  const calls: any[] = [];
  const previousFetch = (globalThis as any).fetch;
  const previousCallback = (globalThis as any).onRegisteredEvent;
  (globalThis as any).fetch = jest.fn(async (url: string, init?: any) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return { onlines: ['111'], offlines: ['222'] };
      },
    };
  });
  (globalThis as any).onRegisteredEvent = (message: string) => {
    events.push(JSON.parse(message));
  };
  try {
    expect(runtime.set('query_onlines', JSON.stringify(['111', '222', '111']))).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/online?ids=111%2C222');
    expect(calls[0].init).toMatchObject({ cache: 'no-store' });
    expect(events).toContainEqual({
      name: 'callback_query_onlines',
      onlines: '111',
      offlines: '222',
    });

    // A failing bridge leaves the current indicators unchanged.
    (globalThis as any).fetch = jest.fn(async () => {
      throw new Error('bridge unavailable');
    });
    runtime.set('query_onlines', JSON.stringify(['111']));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toHaveLength(1);
  } finally {
    if (previousFetch === undefined) delete (globalThis as any).fetch;
    else (globalThis as any).fetch = previousFetch;
    if (previousCallback === undefined) delete (globalThis as any).onRegisteredEvent;
    else (globalThis as any).onRegisteredEvent = previousCallback;
  }
});
