import { initTerminalBootstrap } from './bootstrap';
import { ConfigStore, sanitizeWebDefaults } from './config';
import { DartEventDispatcher, installBridge } from './bridge';
import { WebRuntime } from './runtime';
import { RustDeskSession } from './session';
import { installShortcutMatcher } from './shortcut_matcher';

const store = new ConfigStore(
  window.localStorage,
  window.sessionStorage,
  sanitizeWebDefaults((window as any).__RUSTDESK_WEB_DEFAULTS__)
);
const dispatcher = new DartEventDispatcher();
const runtime = new WebRuntime(
  store,
  () => new RustDeskSession({ store, events: dispatcher }),
  dispatcher
);

installBridge(runtime, dispatcher);
installShortcutMatcher();
try {
  initTerminalBootstrap();
} catch (error) {
  console.warn('Terminal bootstrap failed', error);
}

document.addEventListener('fullscreenchange', () => {
  runtime.notifyFullscreenChanged(Boolean(document.fullscreenElement));
});
window.addEventListener('focus', () => runtime.syncLocalClipboard());
window.addEventListener('blur', () => runtime.releaseAll());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') runtime.releaseAll();
  else runtime.syncLocalClipboard();
});
window.addEventListener('beforeunload', () => {
  try {
    runtime.set('session_close');
  } catch (_) {
    // There may be no active session when the home page is closed.
  }
});
window.addEventListener('pagehide', () => {
  try {
    runtime.set('session_close');
  } catch (_) {
    // There may be no active session.
  }
});

export {};
