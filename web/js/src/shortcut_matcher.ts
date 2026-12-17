// Browser-side matcher for the `keyboard-shortcuts` LocalConfig blob.
//
// Flutter owns the canonical bindings list and calls `window.reloadShortcuts`
// whenever it changes. This matcher intercepts matching chords in the capture
// phase so the browser/Flutter never forwards them to the remote or acts on
// them itself, and reports the bound action through `window.onShortcutTriggered`.

export type ShortcutModifier = 'primary' | 'ctrl' | 'alt' | 'shift';

export interface ShortcutBinding {
  action: string;
  key: string;
  mods: ShortcutModifier[];
}

interface ShortcutConfig {
  enabled: boolean;
  passThrough: boolean;
  bindings: ShortcutBinding[];
}

// Physical browser key -> canonical key name from shortcut_constants.dart /
// flutter/test/fixtures/shortcut_key_usb_hid.json.
const KEY_NAME_BY_CODE: Record<string, string> = {
  KeyA: 'a', KeyB: 'b', KeyC: 'c', KeyD: 'd', KeyE: 'e', KeyF: 'f',
  KeyG: 'g', KeyH: 'h', KeyI: 'i', KeyJ: 'j', KeyK: 'k', KeyL: 'l',
  KeyM: 'm', KeyN: 'n', KeyO: 'o', KeyP: 'p', KeyQ: 'q', KeyR: 'r',
  KeyS: 's', KeyT: 't', KeyU: 'u', KeyV: 'v', KeyW: 'w', KeyX: 'x',
  KeyY: 'y', KeyZ: 'z',
  Digit1: 'digit1', Digit2: 'digit2', Digit3: 'digit3', Digit4: 'digit4',
  Digit5: 'digit5', Digit6: 'digit6', Digit7: 'digit7', Digit8: 'digit8',
  Digit9: 'digit9', Digit0: 'digit0',
  F1: 'f1', F2: 'f2', F3: 'f3', F4: 'f4', F5: 'f5', F6: 'f6',
  F7: 'f7', F8: 'f8', F9: 'f9', F10: 'f10', F11: 'f11', F12: 'f12',
  Delete: 'delete', Backspace: 'backspace', Tab: 'tab', Space: 'space',
  Enter: 'enter', NumpadEnter: 'enter',
  ArrowLeft: 'arrow_left', ArrowRight: 'arrow_right',
  ArrowUp: 'arrow_up', ArrowDown: 'arrow_down',
  Home: 'home', End: 'end', PageUp: 'page_up', PageDown: 'page_down',
  Insert: 'insert',
};

// USB HID keyboard-page usages for the supported keys. Mirrors the Dart
// fixture in flutter/test/fixtures/shortcut_key_usb_hid.json.
const KEY_NAME_BY_HID: Record<number, string> = {
  0x04: 'a', 0x05: 'b', 0x06: 'c', 0x07: 'd', 0x08: 'e', 0x09: 'f',
  0x0a: 'g', 0x0b: 'h', 0x0c: 'i', 0x0d: 'j', 0x0e: 'k', 0x0f: 'l',
  0x10: 'm', 0x11: 'n', 0x12: 'o', 0x13: 'p', 0x14: 'q', 0x15: 'r',
  0x16: 's', 0x17: 't', 0x18: 'u', 0x19: 'v', 0x1a: 'w', 0x1b: 'x',
  0x1c: 'y', 0x1d: 'z',
  0x1e: 'digit1', 0x1f: 'digit2', 0x20: 'digit3', 0x21: 'digit4',
  0x22: 'digit5', 0x23: 'digit6', 0x24: 'digit7', 0x25: 'digit8',
  0x26: 'digit9', 0x27: 'digit0',
  0x28: 'enter', 0x2a: 'backspace', 0x2b: 'tab', 0x2c: 'space',
  0x3a: 'f1', 0x3b: 'f2', 0x3c: 'f3', 0x3d: 'f4', 0x3e: 'f5', 0x3f: 'f6',
  0x40: 'f7', 0x41: 'f8', 0x42: 'f9', 0x43: 'f10', 0x44: 'f11', 0x45: 'f12',
  0x49: 'insert', 0x4a: 'home', 0x4b: 'page_up', 0x4c: 'delete',
  0x4d: 'end', 0x4e: 'page_down', 0x4f: 'arrow_right', 0x50: 'arrow_left',
  0x51: 'arrow_down', 0x52: 'arrow_up',
  0x58: 'enter',
};

// Mirrors kShortcutActionsRunOnKeyUp in Dart. On macOS browsers the keydown
// still dispatches these (Cmd keyups are unreliable there).
const RUN_ON_KEY_UP = new Set([
  'close_tab',
  'switch_tab_next',
  'switch_tab_prev',
  'restart_remote',
  'switch_sides',
  'toggle_chat',
]);

const MODIFIER_ORDER: ShortcutModifier[] = ['primary', 'ctrl', 'alt', 'shift'];

const EMPTY_CONFIG: ShortcutConfig = {
  enabled: false,
  passThrough: false,
  bindings: [],
};

let config: ShortcutConfig = EMPTY_CONFIG;
let installed = false;
let attachedHost: any = null;
let attached = false;
// Physical key token -> action still owed on keyup, or null when the action
// already ran on keydown.
const firedKeys = new Map<string, string | null>();

function hostWindow(): any {
  const scope = globalThis as any;
  if (scope.window) return scope.window;
  if (typeof scope.addEventListener === 'function') return scope;
  return undefined;
}

function isMacPlatform(): boolean {
  try {
    const nav = (globalThis as any).navigator;
    const platform = String(
      nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? ''
    );
    return /mac|iphone|ipad|ipod/i.test(platform);
  } catch (_) {
    return false;
  }
}

function canonicalMods(rawMods: unknown): ShortcutModifier[] | undefined {
  if (!Array.isArray(rawMods)) return undefined;
  const present = new Set<string>();
  for (const item of rawMods) {
    if (typeof item !== 'string') return undefined;
    if (!MODIFIER_ORDER.includes(item as ShortcutModifier)) return undefined;
    present.add(item);
  }
  return MODIFIER_ORDER.filter((mod) => present.has(mod));
}

function parseBindings(rawBindings: unknown): ShortcutBinding[] {
  if (!Array.isArray(rawBindings)) return [];
  const bindings: ShortcutBinding[] = [];
  for (const raw of rawBindings) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.action !== 'string' || entry.action.length === 0) continue;
    if (typeof entry.key !== 'string' || entry.key.length === 0) continue;
    const mods = canonicalMods(entry.mods);
    if (!mods) continue;
    // A hand-edited config with no modifiers would swallow plain typing.
    if (mods.length === 0) continue;
    bindings.push({ action: entry.action, key: entry.key, mods });
  }
  return bindings;
}

export function parseShortcutConfig(raw: unknown): ShortcutConfig {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length === 0) return EMPTY_CONFIG;
    try {
      value = JSON.parse(raw);
    } catch (_) {
      return EMPTY_CONFIG;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return EMPTY_CONFIG;
  }
  const data = value as Record<string, unknown>;
  return {
    enabled: data.enabled === true,
    passThrough: data.pass_through === true,
    bindings: parseBindings(data.bindings),
  };
}

export function keyNameFromHid(usbHid: number): string | undefined {
  if (!Number.isFinite(usbHid)) return undefined;
  return KEY_NAME_BY_HID[Math.trunc(usbHid) & 0xffff];
}

export function keyNameFromEvent(event: any): string | undefined {
  if (!event) return undefined;
  if (typeof event.code === 'string' && KEY_NAME_BY_CODE[event.code]) {
    return KEY_NAME_BY_CODE[event.code];
  }
  // Some embedders attach the physical HID usage to the event.
  const hid = event.usbHid ?? event.usbHidUsage;
  if (typeof hid === 'number') {
    const fromHid = keyNameFromHid(hid);
    if (fromHid) return fromHid;
  }
  if (typeof event.key === 'string' && event.key.length > 0) {
    const key = event.key;
    if (key.length === 1) {
      const lower = key.toLowerCase();
      if (lower >= 'a' && lower <= 'z') return lower;
      if (lower >= '0' && lower <= '9') return `digit${lower}`;
    }
    const named: Record<string, string> = {
      Enter: 'enter',
      Backspace: 'backspace',
      Tab: 'tab',
      ' ': 'space',
      Delete: 'delete',
      Home: 'home',
      End: 'end',
      PageUp: 'page_up',
      PageDown: 'page_down',
      Insert: 'insert',
      ArrowLeft: 'arrow_left',
      ArrowRight: 'arrow_right',
      ArrowUp: 'arrow_up',
      ArrowDown: 'arrow_down',
    };
    if (named[key]) return named[key];
    if (/^F([1-9]|1[0-2])$/.test(key)) return key.toLowerCase();
  }
  return undefined;
}

export function modifiersFromEvent(event: any, isMac = isMacPlatform()): ShortcutModifier[] {
  const mods: ShortcutModifier[] = [];
  const ctrl = event?.ctrlKey === true;
  const alt = event?.altKey === true;
  const shift = event?.shiftKey === true;
  const meta = event?.metaKey === true;
  if (isMac) {
    if (meta) mods.push('primary');
    if (ctrl) mods.push('ctrl');
  } else if (ctrl) {
    mods.push('primary');
  }
  if (alt) mods.push('alt');
  if (shift) mods.push('shift');
  return MODIFIER_ORDER.filter((mod) => mods.includes(mod));
}

export function matchShortcutBinding(
  key: string,
  mods: ShortcutModifier[],
  bindings: ShortcutBinding[]
): string | undefined {
  if (mods.length === 0) return undefined;
  for (const binding of bindings) {
    if (binding.key !== key) continue;
    if (binding.mods.length !== mods.length) continue;
    let equal = true;
    for (let i = 0; i < mods.length; i++) {
      if (binding.mods[i] !== mods[i]) {
        equal = false;
        break;
      }
    }
    if (equal) return binding.action;
  }
  return undefined;
}

function isEditableTarget(target: any): boolean {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option') {
    return true;
  }
  if (target.isContentEditable === true) return true;
  if (typeof target.closest === 'function') {
    try {
      if (target.closest('input, textarea, select, [contenteditable]')) return true;
    } catch (_) {
      // Detached/cross-realm nodes can reject selector lookups.
    }
  }
  return false;
}

function physicalToken(event: any, keyName: string | undefined): string {
  if (typeof event?.code === 'string' && event.code.length > 0) return `code:${event.code}`;
  if (keyName) return `key:${keyName}`;
  return '';
}

function consume(event: any): void {
  try {
    event.preventDefault();
  } catch (_) {
    // Synthetic events may not implement preventDefault.
  }
  try {
    event.stopPropagation();
  } catch (_) {
    // Ignore.
  }
  try {
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
  } catch (_) {
    // Ignore.
  }
}

function trigger(action: string): void {
  const callback = hostWindow()?.onShortcutTriggered;
  if (typeof callback !== 'function') return;
  try {
    callback(action);
  } catch (error) {
    console.warn('shortcut action handler failed', error);
  }
}

function altGraphActive(event: any): boolean {
  try {
    if (typeof event?.getModifierState === 'function' && event.getModifierState('AltGraph')) {
      return true;
    }
  } catch (_) {
    // Ignore.
  }
  return false;
}

function onKeyDown(event: any): void {
  if (!config.enabled || config.passThrough) return;
  if (event?.isComposing === true || event?.keyCode === 229) return;
  if (isEditableTarget(event?.target)) return;
  if (altGraphActive(event)) return;
  const keyName = keyNameFromEvent(event);
  const token = physicalToken(event, keyName);
  if (!token) return;
  if (firedKeys.has(token)) {
    // Auto-repeat, or a missed keyup whose release is still owed to us.
    consume(event);
    return;
  }
  if (event?.repeat === true) return;
  if (!keyName) return;
  const action = matchShortcutBinding(
    keyName,
    modifiersFromEvent(event),
    config.bindings
  );
  if (!action) return;
  consume(event);
  const waitForRelease = !isMacPlatform() && RUN_ON_KEY_UP.has(action);
  if (waitForRelease) {
    firedKeys.set(token, action);
  } else {
    firedKeys.set(token, null);
    trigger(action);
  }
}

function onKeyUp(event: any): void {
  if (!config.enabled || config.passThrough) return;
  const keyName = keyNameFromEvent(event);
  const token = physicalToken(event, keyName);
  if (!token || !firedKeys.has(token)) return;
  const pending = firedKeys.get(token);
  firedKeys.delete(token);
  consume(event);
  if (pending) trigger(pending);
}

function onWindowBlur(): void {
  firedKeys.clear();
}

function detachListeners(): void {
  if (!attached || !attachedHost) return;
  try {
    attachedHost.removeEventListener('keydown', onKeyDown, true);
    attachedHost.removeEventListener('keyup', onKeyUp, true);
    attachedHost.removeEventListener('blur', onWindowBlur, true);
  } catch (_) {
    // Ignore teardown errors.
  }
  attached = false;
  attachedHost = null;
}

function attachListeners(): void {
  detachListeners();
  const host = hostWindow();
  if (!host || typeof host.addEventListener !== 'function') return;
  host.addEventListener('keydown', onKeyDown, true);
  host.addEventListener('keyup', onKeyUp, true);
  host.addEventListener('blur', onWindowBlur, true);
  attached = true;
  attachedHost = host;
}

export function reloadShortcuts(raw: unknown): void {
  const next = parseShortcutConfig(raw);
  detachListeners();
  firedKeys.clear();
  config = next;
  if (config.enabled && !config.passThrough) attachListeners();
}

export function installShortcutMatcher(): void {
  const host = hostWindow();
  if (host) host.reloadShortcuts = reloadShortcuts;
  installed = true;
}

export function isShortcutMatcherInstalled(): boolean {
  return installed;
}
