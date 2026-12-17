import { openTerminalPage, TerminalLaunchCredentials } from './bootstrap';
import { availableLanguages, translateText } from './i18n';
import { ConfigStore, serverEndpoints } from './config';
import {
  Session,
  SessionEventSink,
  SessionFactory,
  SessionKind,
  SessionRequest,
  versionToNumber,
} from './types';

export const WEB_CLIENT_VERSION = '1.4.0';

const SESSION_COMMANDS = new Set([
  'login',
  'send_2fa',
  'session_close',
  'refresh',
  'reconnect',
  'toggle_privacy_mode',
  'switch_display',
  'flutter_key_event',
  'enter_or_leave',
  'input_key',
  'input_string',
  'send_chat',
  'input_os_password',
  'read_remote_dir',
  'read_remote_empty_dirs_recursive_sync',
  'send_files',
  'send_local_files',
  'confirm_override_file',
  'remove_file',
  'read_dir_to_remove_recursive',
  'remove_all_empty_dirs',
  'cancel_job',
  'create_dir',
  'rename_file',
  'elevate_direct',
  'elevate_with_logon',
  'change_resolution',
  'selected_sid',
  'send_note',
  'change_prefer_codec',
  'toggle_virtual_display',
  'custom_image_quality',
  'custom-fps',
  'lock_screen',
  'ctrl_alt_del',
  'send_mouse',
  'restart',
  'common',
  'select_files',
  'clipboard_send_local',
  'clipboard_copy_pending',
  'clipboard_paste_local',
  'open_terminal',
  'send_terminal_input',
  'resize_terminal',
  'close_terminal',
  'image_quality',
  'release_all',
]);

const SESSION_GETTERS = new Set([
  'remember',
  'image_quality',
  'platform',
  'login_method',
  'conn_session_id',
  'enable_trusted_devices',
  'clipboard_state',
]);

const DEFAULT_SESSION_OPTIONS: Record<string, string> = {
  view_style: 'original',
  scroll_style: 'scrollauto',
  image_quality: 'balanced',
  'codec-preference': 'auto',
  custom_image_quality: '50',
  'custom-fps': '30',
};

function parseJson(value: unknown): any {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return value;
  }
}

function asObject(value: unknown): Record<string, any> {
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : {};
}

function boolString(value: unknown): string {
  return value === true || value === 'true' ? 'true' : 'false';
}

export class WebRuntime {
  private current?: Session;
  private pending?: SessionRequest;
  private env: Record<string, string> = {};

  constructor(
    private store: ConfigStore,
    private createSession: SessionFactory,
    private events?: SessionEventSink
  ) {}

  get(name: string, arg = ''): string {
    if (name === 'option') return this.store.get('option', arg);
    if (name === 'options') return this.store.get('options', arg);
    if (name === 'option:local' || name === 'option:flutter:local' ||
        name === 'option:flutter:peer' || name === 'option:peer' ||
        name === 'option:user:default') {
      return this.store.get(name, arg);
    }
    if (name === 'option:session') return this.getSessionOption(arg);
    if (name === 'option:toggle') {
      const value = this.current?.handle('get_option_toggle', arg);
      return typeof value === 'string' ? value : boolString(value);
    }
    if (name === 'common') {
      return this.current ? String(this.current.handle('common_get', arg) ?? '') : '';
    }
    if (name === 'image_quality') {
      if (this.current) {
        const value = this.current.handle('get_image_quality');
        if (value !== undefined && value !== '') return String(value);
      }
      return this.getSessionOption('image-quality') || 'balanced';
    }
    if (SESSION_GETTERS.has(name)) {
      if (!this.current) return '';
      const value = this.current.handle(name, arg);
      if (name === 'remember' || name === 'enable_trusted_devices') {
        return boolString(value);
      }
      return value === undefined || value === null ? '' : String(value);
    }
    switch (name) {
      case 'get_image_quality':
        return this.current ? String(this.current.handle('get_image_quality') ?? '') : '';
      case 'fullscreen':
        return this.isBrowserFullscreen() ? 'Y' : 'N';
      case 'app-name':
        return 'RustDesk';
      case 'version':
        return WEB_CLIENT_VERSION;
      case 'build_date':
        return '';
      case 'langs':
        return JSON.stringify(availableLanguages());
      case 'my_id':
        return this.store.rawGet('my-id') || 'WebClient';
      case 'my_name':
        return this.store.rawGet('my-name') || 'Web Client';
      case 'uuid':
        return this.stableUuid();
      case 'fav':
        return this.store.rawGet('fav') || '[]';
      case 'api_server':
        return this.store.rawGet('api-server') || '';
      case 'audit_server':
        return '';
      case 'get_version_number':
        return String(versionToNumber(arg));
      case 'is_using_public_server':
        return boolString(!this.store.rawGet('custom-rendezvous-server'));
      case 'envvar':
        return this.env[arg] ?? '';
      case 'peer_exists':
        return boolString(this.store.peers.has(arg));
      case 'peer_has_password':
        return boolString(this.store.peers.hasPassword(arg));
      case 'load_recent_peers':
        this.emitRegisteredEvent({
          name: 'load_recent_peers',
          peers: JSON.stringify(this.store.peers.recentPeers()),
        });
        return '';
      case 'load_fav_peers':
        this.emitRegisteredEvent({
          name: 'load_fav_peers',
          peers: JSON.stringify(this.favoritePeers()),
        });
        return '';
      case 'load_recent_peers_sync':
        return JSON.stringify({ peers: JSON.stringify(this.store.peers.recentPeers()) });
      case 'main_display':
        return this.mainDisplay();
      case 'screen_info':
        return this.screenInfo();
      case 'translate': {
        const data = asObject(arg);
        const text = typeof data.text === 'string' ? data.text : '';
        const locale = typeof data.locale === 'string' ? data.locale : '';
        return translateText(text, this.store.get('option:local', 'lang'), locale);
      }
      case 'alternative_codecs':
        return JSON.stringify({
          vp8: true,
          vp9: true,
          av1: false,
          h264: false,
          h265: false,
        });
      case 'get_conn_status':
        return JSON.stringify({ status_num: this.current ? 10 : 0 });
      case 'conn_session_id':
        return this.current ? String(this.current.handle('conn_session_id') ?? '') : '';
      case 'last_audit_note':
      case 'audit_guid':
      case 'selected_sid':
        return '';
      case 'resolve_avatar_url':
        return arg;
      default:
        return '';
    }
  }

  set(name: string, value?: unknown, _userInitiated = false): unknown {
    if (
      name === 'option:local' ||
      name === 'option:flutter:local' ||
      name === 'option:flutter:peer' ||
      name === 'option:peer' ||
      name === 'option:user:default'
    ) {
      this.store.set(name, value === undefined ? '' : String(value));
      return '';
    }
    if (name === 'option:session') {
      this.store.set(name, value === undefined ? '' : String(value));
      const setting = asObject(value);
      if (this.current) this.current.handle('option:session', setting);
      return '';
    }
    if (name === 'option' || name === 'options') {
      this.store.set(name, value === undefined ? '' : String(value));
      return '';
    }
    if (name === 'option:toggle') {
      return this.requireSession(name).handle(name, value);
    }
    if (name === 'envvar') {
      const data = asObject(value);
      if (typeof data.name === 'string') this.env[data.name] = String(data.value ?? '');
      return '';
    }
    if (name === 'session_add_sync') return this.addSession(value);
    if (name === 'session_start') {
      this.startSession(value);
      return '';
    }
    if (name === 'session_close') {
      this.closeSession();
      return '';
    }
    if (name === 'query_onlines') {
      this.queryOnlines(value);
      return '';
    }
    // Native cursor updates are cosmetic on the Web; accept them so cursor
    // changes/resets do not surface as uncaught bridge errors.
    if (name === 'cursor') return '';
    if (name === 'fullscreen') {
      this.setBrowserFullscreen(value);
      return '';
    }
    if (name === 'fav') {
      this.store.rawSet('fav', JSON.stringify(this.parseFavoriteIds(value)));
      return '';
    }
    if (name === 'remove_peer') {
      this.store.peers.remove(String(value ?? ''));
      return '';
    }
    if (name === 'open_terminal_page') return this.openTerminalTab(value);
    if (SESSION_COMMANDS.has(name)) {
      return this.requireSession(name).handle(name, value);
    }
    throw new Error(`Unsupported Web command: ${name}`);
  }

  private browserDocument(): any {
    return (globalThis as any).document;
  }

  private isBrowserFullscreen(): boolean {
    return !!this.browserDocument()?.fullscreenElement;
  }

  private setBrowserFullscreen(value: unknown): void {
    const doc = this.browserDocument();
    if (!doc) return;
    const enable =
      value === true || value === 'true' || value === 'Y' || value === 'y';
    if (enable) {
      if (doc.fullscreenElement) return;
      const target = doc.documentElement ?? doc.body;
      if (typeof target?.requestFullscreen !== 'function') {
        console.warn('Fullscreen API is unavailable in this browser');
        this.notifyFullscreenChanged(false);
        return;
      }
      try {
        const result = target.requestFullscreen();
        if (result && typeof result.catch === 'function') {
          result.catch((error: unknown) => {
            console.warn('Fullscreen request failed', error);
            this.notifyFullscreenChanged(false);
          });
        }
      } catch (error) {
        console.warn('Fullscreen request failed', error);
        this.notifyFullscreenChanged(false);
      }
      return;
    }
    if (!doc.fullscreenElement) return;
    if (typeof doc.exitFullscreen !== 'function') return;
    try {
      const result = doc.exitFullscreen();
      if (result && typeof result.catch === 'function') {
        result.catch((error: unknown) => {
          console.warn('Failed to exit fullscreen', error);
        });
      }
    } catch (error) {
      console.warn('Failed to exit fullscreen', error);
    }
  }

  notifyFullscreenChanged(active: boolean): void {
    const callback = (globalThis as any).onFullscreenChanged;
    if (typeof callback !== 'function') return;
    try {
      callback(active);
    } catch (error) {
      console.error('Fullscreen event handler failed', error);
    }
  }

  private parseFavoriteIds(value: unknown): string[] {
    const parsed = parseJson(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id !== '');
  }

  private favoritePeers(): ReturnType<ConfigStore['peers']['peersForIds']> {
    return this.store.peers.peersForIds(this.parseFavoriteIds(this.store.rawGet('fav')));
  }

  private queryOnlines(value: unknown): void {
    const parsed = parseJson(value);
    if (!Array.isArray(parsed)) return;
    const ids = [
      ...new Set(
        parsed
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^[0-9A-Za-z_-]{1,64}$/.test(id))
      ),
    ];
    if (ids.length === 0) return;
    const fetchFn = (globalThis as any).fetch;
    if (typeof fetchFn !== 'function') return;
    for (let offset = 0; offset < ids.length; offset += 200) {
      void this.fetchOnlineBatch(fetchFn, ids.slice(offset, offset + 200));
    }
  }

  private async fetchOnlineBatch(fetchFn: any, ids: string[]): Promise<void> {
    const controller =
      typeof (globalThis as any).AbortController === 'function'
        ? new (globalThis as any).AbortController()
        : undefined;
    const timer =
      controller && typeof setTimeout === 'function'
        ? setTimeout(() => controller.abort(), 5000)
        : undefined;
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const query = `/api/online?ids=${encodeURIComponent(ids.join(','))}`;
      const response = await fetchFn(
        query,
        controller
          ? { signal: controller.signal, cache: 'no-store' }
          : { cache: 'no-store' }
      );
      if (!response || !response.ok) return;
      const data = await response.json();
      const requested = new Set(ids);
      const onlines = Array.isArray(data?.onlines)
        ? data.onlines.filter(
            (id: unknown): id is string =>
              typeof id === 'string' && requested.has(id)
          )
        : [];
      const offlines = Array.isArray(data?.offlines)
        ? data.offlines.filter(
            (id: unknown): id is string =>
              typeof id === 'string' && requested.has(id)
          )
        : [];
      if (onlines.length === 0 && offlines.length === 0) return;
      this.emitRegisteredEvent({
        name: 'callback_query_onlines',
        onlines: onlines.join(','),
        offlines: offlines.join(','),
      });
    } catch (_) {
      // Online state is best-effort; a missing bridge must not affect sessions.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private emitRegisteredEvent(event: Record<string, unknown>): void {
    const message = JSON.stringify(event);
    const deliver = () => {
      const callback = (globalThis as any).onRegisteredEvent;
      if (typeof callback !== 'function') return;
      try {
        callback(message);
      } catch (error) {
        console.error('Web registered event handler failed', error);
      }
    };
    // Match the native async event delivery: the Flutter caller may be inside
    // a build when it requests the peer list.
    if (typeof setTimeout === 'function') setTimeout(deliver, 0);
    else deliver();
  }

  /** Sync the local clipboard after the user returns to this tab, when allowed. */
  syncLocalClipboard(): void {
    if (!this.current) return;
    try {
      this.current.handle('clipboard_sync_local');
    } catch (_) {
      // Clipboard sync is best-effort; paste remains available in the toolbar.
    }
  }

  releaseAll(): void {
    if (!this.current) return;
    try {
      this.current.handle('release_all');
    } catch (error) {
      console.warn('Failed to release held input', error);
    }
  }

  private getSessionOption(arg: string): string {
    const value = this.store.get('option:session', arg);
    if (value !== '') return value;
    const userDefault = this.store.get('option:user:default', arg);
    if (userDefault !== '') return userDefault;
    return DEFAULT_SESSION_OPTIONS[arg] ?? '';
  }

  private stableUuid(): string {
    const existing = this.store.rawGet('uuid');
    if (existing) return existing;
    let uuid = '';
    try {
      const cryptoObject = (globalThis as any).crypto;
      if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
        uuid = cryptoObject.randomUUID();
      }
    } catch (_) {
      // Fall through to a deterministic-enough value for environments without
      // the Web Crypto UUID helper.
    }
    if (!uuid) uuid = `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      this.store.rawSet('uuid', uuid);
    } catch (_) {
      // UUID persistence is a convenience; failure must not break a session.
    }
    return uuid;
  }

  private mainDisplay(): string {
    const screenObject = (globalThis as any).screen;
    const width = screenObject?.availWidth ?? 0;
    const height = screenObject?.availHeight ?? 0;
    const scaleFactor = (globalThis as any).devicePixelRatio ?? 1;
    return JSON.stringify({ w: width, h: height, scaleFactor });
  }

  private screenInfo(): string {
    const screenObject = (globalThis as any).screen;
    const win = (globalThis as any).window;
    const scaleFactor = (globalThis as any).devicePixelRatio ?? 1;
    const left = win?.screenX ?? 0;
    const top = win?.screenY ?? 0;
    return JSON.stringify({
      frame: {
        l: left,
        t: top,
        r: left + (win?.innerWidth ?? 0),
        b: top + (win?.innerHeight ?? 0),
      },
      visibleFrame: {
        l: screenObject?.availLeft ?? 0,
        t: screenObject?.availTop ?? 0,
        r: (screenObject?.availLeft ?? 0) + (screenObject?.availWidth ?? 0),
        b: (screenObject?.availTop ?? 0) + (screenObject?.availHeight ?? 0),
      },
      scaleFactor,
    });
  }

  private addSession(value: unknown): string {
    const data = asObject(value);
    const id = data.id === undefined || data.id === null ? '' : String(data.id);
    if (!id) return 'No id found in session data';
    if (data.isViewCamera || data.isPortForward || data.isRdp) {
      return 'Unsupported connection type on the web client';
    }
    if (this.current) {
      this.current.close();
      this.current = undefined;
    }
    let kind: SessionKind = 'desktop';
    if (data.isTerminal) kind = 'terminal';
    else if (data.isFileTransfer) kind = 'file';
    const request: SessionRequest = {
      peerId: id,
      kind,
      password: data.password == null ? '' : String(data.password),
      loginMethod: data.login_method == null ? '' : String(data.login_method),
    };
    if (data.conn_token) request.connToken = String(data.conn_token);
    if (data.switch_uuid) request.switchUuid = String(data.switch_uuid);
    if (data.force_relay !== undefined) request.forceRelay = Boolean(data.force_relay);
    if (data.is_shared_password) request.isSharedPassword = true;
    this.pending = request;
    return '';
  }

  private startSession(value: unknown): void {
    const data = asObject(value);
    if (!this.pending) throw new Error('No pending Web session; call session_add_sync first');
    if (data.id !== undefined && String(data.id) !== this.pending.peerId) {
      throw new Error(`No pending Web session for ${String(data.id)}`);
    }
    if (!this.current) {
      let session: Session;
      try {
        session = this.createSession({ ...this.pending });
      } catch (error) {
        this.reportError(error);
        throw error;
      }
      this.current = session;
    }
    const session = this.current;
    let started: Promise<void>;
    try {
      started = Promise.resolve(session.start({ ...this.pending }));
    } catch (error) {
      this.reportError(error);
      throw error;
    }
    started.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== 'stale session') console.warn(`Web session failed: ${message}`);
    });
  }

  private closeSession(): void {
    if (this.current) {
      try {
        this.current.close();
      } finally {
        this.current = undefined;
      }
    }
    this.pending = undefined;
  }

  private requireSession(command: string): Session {
    if (!this.current) {
      throw new Error(`No active Web session for command: ${command}`);
    }
    return this.current;
  }

  private openTerminalTab(value: unknown): string {
    const peerId = typeof value === 'string' ? value : '';
    if (!peerId) {
      this.reportTerminalOpenError(
        'Unable to open a new terminal tab because no remote ID was provided.'
      );
      return '';
    }
    if (!this.current) {
      this.reportTerminalOpenError(
        'Unable to open a new terminal tab because there is no active remote session.'
      );
      return '';
    }
    let opened = false;
    try {
      opened = openTerminalPage(
        peerId,
        this.getTerminalLaunchCredentials(this.current)
      );
    } catch (_) {
      opened = false;
    }
    if (!opened) {
      this.reportTerminalOpenError(
        'Unable to open a new terminal tab. Please allow pop-ups for this site and try again.'
      );
    }
    return '';
  }

  private getTerminalLaunchCredentials(
    session: Session
  ): TerminalLaunchCredentials {
    const source = session as Session & {
      getTerminalLaunchCredentials?: () => Partial<TerminalLaunchCredentials>;
    };
    if (typeof source.getTerminalLaunchCredentials !== 'function') {
      return { password: '', loginMethod: '' };
    }
    try {
      const credentials = source.getTerminalLaunchCredentials();
      return {
        password:
          typeof credentials?.password === 'string' ? credentials.password : '',
        loginMethod:
          typeof credentials?.loginMethod === 'string'
            ? credentials.loginMethod
            : '',
      };
    } catch (_) {
      return { password: '', loginMethod: '' };
    }
  }

  private reportTerminalOpenError(text: string): void {
    this.events?.emit('msgbox', {
      type: 'error',
      title: 'Terminal Error',
      text,
      link: '',
      hasRetry: '',
    });
  }

  private reportError(error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    this.events?.emit('msgbox', {
      type: 'error',
      title: 'Connection Error',
      text,
      link: '',
      hasRetry: '',
    });
  }

  /** Resolve the current non-secret server endpoints (used by tests and tools). */
  endpoints(): ReturnType<typeof serverEndpoints> {
    return serverEndpoints(this.store);
  }
}
