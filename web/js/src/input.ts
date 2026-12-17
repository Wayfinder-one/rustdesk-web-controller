import {
  ControlKey,
  KeyEvent,
  KeyboardMode,
  MouseEvent,
} from './message';
import { DisplayLayout, MessageSender, WebKeyEvent } from './types';

function boolValue(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function numberValue(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
  }
  return 0;
}

function modifierCodes(data: Record<string, unknown>): ControlKey[] {
  const modifiers: ControlKey[] = [];
  if (boolValue(data.alt)) modifiers.push(ControlKey.Alt);
  if (boolValue(data.ctrl)) modifiers.push(ControlKey.Control);
  if (boolValue(data.shift)) modifiers.push(ControlKey.Shift);
  if (boolValue(data.command)) modifiers.push(ControlKey.Meta);
  return modifiers;
}

const WIN_LETTERS: Record<string, number> = {
  A: 0x1e, B: 0x30, C: 0x2e, D: 0x20, E: 0x12, F: 0x21, G: 0x22,
  H: 0x23, I: 0x17, J: 0x24, K: 0x25, L: 0x26, M: 0x32, N: 0x31,
  O: 0x18, P: 0x19, Q: 0x10, R: 0x13, S: 0x1f, T: 0x14, U: 0x16,
  V: 0x2f, W: 0x11, X: 0x2d, Y: 0x15, Z: 0x2c,
};
const MAC_LETTERS: Record<string, number> = {
  A: 0x00, B: 0x0b, C: 0x08, D: 0x02, E: 0x0e, F: 0x03, G: 0x05,
  H: 0x04, I: 0x22, J: 0x26, K: 0x28, L: 0x25, M: 0x2e, N: 0x2d,
  O: 0x1f, P: 0x23, Q: 0x0c, R: 0x0f, S: 0x01, T: 0x11, U: 0x20,
  V: 0x09, W: 0x0d, X: 0x07, Y: 0x10, Z: 0x06,
};
const LINUX_LETTERS: Record<string, number> = {
  A: 30, B: 48, C: 46, D: 32, E: 18, F: 33, G: 34, H: 35, I: 23,
  J: 36, K: 37, L: 38, M: 50, N: 49, O: 24, P: 25, Q: 16, R: 19,
  S: 31, T: 20, U: 22, V: 47, W: 17, X: 45, Y: 21, Z: 44,
};

const WIN_DIGITS = [0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b];
const MAC_DIGITS = [0x12, 0x13, 0x14, 0x15, 0x17, 0x16, 0x1a, 0x1c, 0x19, 0x1d];
const LINUX_DIGITS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

function buildHidMap(
  letters: Record<string, number>,
  digits: number[],
  extra: Record<number, number>
): Record<number, number> {
  const map: Record<number, number> = {};
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (let i = 0; i < alphabet.length; i++) map[0x04 + i] = letters[alphabet[i]];
  const digitHid = [0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27];
  for (let i = 0; i < digitHid.length; i++) map[digitHid[i]] = digits[i];
  return Object.assign(map, extra);
}

const WIN_HID = buildHidMap(WIN_LETTERS, WIN_DIGITS, {
  0x28: 0x1c, 0x29: 0x01, 0x2a: 0x0e, 0x2b: 0x0f, 0x2c: 0x39,
  0x2d: 0x0c, 0x2e: 0x0d, 0x2f: 0x1a, 0x30: 0x1b, 0x31: 0x2b,
  0x33: 0x27, 0x34: 0x28, 0x35: 0x29, 0x36: 0x33, 0x37: 0x34,
  0x38: 0x35, 0x39: 0x3a, 0x3a: 0x3b, 0x3b: 0x3c, 0x3c: 0x3d,
  0x3d: 0x3e, 0x3e: 0x3f, 0x3f: 0x40, 0x40: 0x41, 0x41: 0x42,
  0x42: 0x43, 0x43: 0x44, 0x44: 0x57, 0x45: 0x58, 0x46: 0xe037,
  0x47: 0x46, 0x49: 0xe052, 0x4a: 0xe047, 0x4b: 0xe049,
  0x4c: 0xe053, 0x4d: 0xe04f, 0x4e: 0xe051, 0x4f: 0xe04d,
  0x50: 0xe04b, 0x51: 0xe050, 0x52: 0xe048, 0x53: 0x45,
  0x54: 0xe035, 0x55: 0x37, 0x56: 0x4a, 0x57: 0x4e, 0x58: 0xe01c,
  0x59: 0x4f, 0x5a: 0x50, 0x5b: 0x51, 0x5c: 0x4b, 0x5d: 0x4c,
  0x5e: 0x4d, 0x5f: 0x47, 0x60: 0x48, 0x61: 0x49, 0x62: 0x52,
  0x63: 0x53, 0x64: 0x56, 0x65: 0xe05d, 0x67: 0x59,
  0xe0: 0x1d, 0xe1: 0x2a, 0xe2: 0x38, 0xe3: 0xe05b,
  0xe4: 0xe01d, 0xe5: 0x36, 0xe6: 0xe038, 0xe7: 0xe05c,
});

const MAC_HID = buildHidMap(MAC_LETTERS, MAC_DIGITS, {
  0x28: 0x24, 0x29: 0x35, 0x2a: 0x33, 0x2b: 0x30, 0x2c: 0x31,
  0x2d: 0x1b, 0x2e: 0x18, 0x2f: 0x21, 0x30: 0x1e, 0x31: 0x2a,
  0x33: 0x29, 0x34: 0x27, 0x35: 0x32, 0x36: 0x2b, 0x37: 0x2f,
  0x38: 0x2c, 0x39: 0x39, 0x3a: 0x7a, 0x3b: 0x78, 0x3c: 0x63,
  0x3d: 0x76, 0x3e: 0x60, 0x3f: 0x61, 0x40: 0x62, 0x41: 0x64,
  0x42: 0x65, 0x43: 0x6d, 0x44: 0x67, 0x45: 0x6f, 0x49: 0x72,
  0x4a: 0x73, 0x4b: 0x74, 0x4c: 0x75, 0x4d: 0x77, 0x4e: 0x79,
  0x4f: 0x7c, 0x50: 0x7b, 0x51: 0x7d, 0x52: 0x7e, 0x53: 0x47,
  0x54: 0x4b, 0x55: 0x43, 0x56: 0x4e, 0x57: 0x45, 0x58: 0x4c,
  0x59: 0x53, 0x5a: 0x54, 0x5b: 0x55, 0x5c: 0x56, 0x5d: 0x57,
  0x5e: 0x58, 0x5f: 0x59, 0x60: 0x5b, 0x61: 0x5c, 0x62: 0x52,
  0x63: 0x41, 0x64: 0x0a, 0x67: 0x51,
  0xe0: 0x3b, 0xe1: 0x38, 0xe2: 0x3a, 0xe3: 0x37,
  0xe4: 0x3e, 0xe5: 0x3c, 0xe6: 0x3d, 0xe7: 0x36,
});

const LINUX_HID = buildHidMap(LINUX_LETTERS, LINUX_DIGITS, {
  0x28: 28, 0x29: 1, 0x2a: 14, 0x2b: 15, 0x2c: 57, 0x2d: 12,
  0x2e: 13, 0x2f: 26, 0x30: 27, 0x31: 43, 0x33: 39, 0x34: 40,
  0x35: 41, 0x36: 51, 0x37: 52, 0x38: 53, 0x39: 58, 0x3a: 59,
  0x3b: 60, 0x3c: 61, 0x3d: 62, 0x3e: 63, 0x3f: 64, 0x40: 65,
  0x41: 66, 0x42: 67, 0x43: 68, 0x44: 87, 0x45: 88, 0x46: 99,
  0x47: 70, 0x48: 119, 0x49: 110, 0x4a: 102, 0x4b: 104,
  0x4c: 111, 0x4d: 107, 0x4e: 109, 0x4f: 106, 0x50: 105,
  0x51: 108, 0x52: 103, 0x53: 69, 0x54: 98, 0x55: 55, 0x56: 74,
  0x57: 78, 0x58: 96, 0x59: 79, 0x5a: 80, 0x5b: 81, 0x5c: 75,
  0x5d: 76, 0x5e: 77, 0x5f: 71, 0x60: 72, 0x61: 73, 0x62: 82,
  0x63: 83, 0x64: 43, 0x65: 139, 0x66: 116, 0x67: 117,
  0x7f: 113, 0x80: 115, 0x81: 114,
  0xe0: 29, 0xe1: 42, 0xe2: 56, 0xe3: 125,
  0xe4: 97, 0xe5: 54, 0xe6: 100, 0xe7: 126,
});

export type PeerPlatform = 'windows' | 'macos' | 'linux';

export function normalizePeerPlatform(platform: string): PeerPlatform {
  const value = (platform || '').toLowerCase();
  if (value.includes('mac')) return 'macos';
  if (value.includes('linux') || value.includes('android')) return 'linux';
  return 'windows';
}

export function mapHidToKeycode(
  usbHid: number,
  platform: PeerPlatform
): number | undefined {
  const map = platform === 'macos' ? MAC_HID : platform === 'linux' ? LINUX_HID : WIN_HID;
  return map[usbHid & 0xffff];
}

function isLetterHid(usbHid: number): boolean {
  // A-Z plus the punctuation keys the Rust client includes for Caps Lock
  // (see is_letter_rdev_key_ex): [ ] ; ' , .
  return (
    (usbHid >= 0x04 && usbHid <= 0x1d) ||
    usbHid === 0x2f ||
    usbHid === 0x30 ||
    usbHid === 0x33 ||
    usbHid === 0x34 ||
    usbHid === 0x36 ||
    usbHid === 0x37
  );
}

function isNumpadHid(usbHid: number): boolean {
  // Numpad operators/enter/decimal and digits, matching is_numpad_rdev_key.
  return (
    (usbHid >= 0x54 && usbHid <= 0x57) ||
    (usbHid >= 0x59 && usbHid <= 0x63) ||
    usbHid === 0x67
  );
}

function lockModifiers(lockModes: number, usbHid: number): ControlKey[] {
  const modifiers: ControlKey[] = [];
  if (isLetterHid(usbHid) && (lockModes & 2) !== 0) modifiers.push(ControlKey.CapsLock);
  if (isNumpadHid(usbHid) && (lockModes & 4) !== 0) modifiers.push(ControlKey.NumLock);
  return modifiers;
}

const LEGACY_NAMES: Record<string, ControlKey> = {
  Alt: ControlKey.Alt,
  VK_MENU: ControlKey.Alt,
  RAlt: ControlKey.RAlt,
  Control: ControlKey.Control,
  VK_CONTROL: ControlKey.Control,
  ControlLeft: ControlKey.Control,
  ControlRight: ControlKey.RControl,
  RControl: ControlKey.RControl,
  Shift: ControlKey.Shift,
  VK_SHIFT: ControlKey.Shift,
  ShiftLeft: ControlKey.Shift,
  ShiftRight: ControlKey.RShift,
  RShift: ControlKey.RShift,
  Meta: ControlKey.Meta,
  MetaLeft: ControlKey.Meta,
  MetaRight: ControlKey.RWin,
  VK_LWIN: ControlKey.Meta,
  VK_RWIN: ControlKey.RWin,
  RWin: ControlKey.RWin,
  Enter: ControlKey.Return,
  VK_RETURN: ControlKey.Return,
  VK_ENTER: ControlKey.Return,
  Backspace: ControlKey.Backspace,
  VK_BACK: ControlKey.Backspace,
  Tab: ControlKey.Tab,
  VK_TAB: ControlKey.Tab,
  Space: ControlKey.Space,
  VK_SPACE: ControlKey.Space,
  Escape: ControlKey.Escape,
  VK_ESCAPE: ControlKey.Escape,
  ArrowLeft: ControlKey.LeftArrow,
  ArrowRight: ControlKey.RightArrow,
  ArrowUp: ControlKey.UpArrow,
  ArrowDown: ControlKey.DownArrow,
  VK_LEFT: ControlKey.LeftArrow,
  VK_RIGHT: ControlKey.RightArrow,
  VK_UP: ControlKey.UpArrow,
  VK_DOWN: ControlKey.DownArrow,
  VK_PRIOR: ControlKey.PageUp,
  VK_PAGE_UP: ControlKey.PageUp,
  PageUp: ControlKey.PageUp,
  VK_NEXT: ControlKey.PageDown,
  PageDown: ControlKey.PageDown,
  VK_HOME: ControlKey.Home,
  Home: ControlKey.Home,
  VK_END: ControlKey.End,
  End: ControlKey.End,
  VK_INSERT: ControlKey.Insert,
  Insert: ControlKey.Insert,
  VK_DELETE: ControlKey.Delete,
  Delete: ControlKey.Delete,
  VK_CAPITAL: ControlKey.CapsLock,
  CapsLock: ControlKey.CapsLock,
  VK_NUMLOCK: ControlKey.NumLock,
  NumLock: ControlKey.NumLock,
};

for (let i = 1; i <= 12; i++) {
  LEGACY_NAMES[`VK_F${i}`] = ControlKey[`F${i}` as keyof typeof ControlKey] as unknown as ControlKey;
  LEGACY_NAMES[`F${i}`] = LEGACY_NAMES[`VK_F${i}`];
}

const LEGACY_CHAR_NAMES: Record<string, string> = {
  VK_SPACE: ' ',
  VK_TAB: '\t',
  VK_RETURN: '\n',
  VK_MINUS: '-',
  VK_PLUS: '=',
  VK_LBRACKET: '[',
  VK_RBRACKET: ']',
  VK_SEMICOLON: ';',
  VK_QUOTE: "'",
  VK_COMMA: ',',
  VK_PERIOD: '.',
  VK_SLASH: '/',
  VK_BACKQUOTE: '`',
  VK_BACKSLASH: '\\',
};

function legacyCharForName(name: string): string | undefined {
  if ([...name].length === 1) return name;
  if (LEGACY_CHAR_NAMES[name]) return LEGACY_CHAR_NAMES[name];
  if (/^VK_[A-Z]$/.test(name)) return name.slice(3).toLowerCase();
  if (/^VK_[0-9]$/.test(name)) return name.slice(3);
  return undefined;
}

interface MousePayload {
  type?: string;
  buttons?: string;
  x?: string | number;
  y?: string | number;
  alt?: unknown;
  ctrl?: unknown;
  shift?: unknown;
  command?: unknown;
  id?: unknown;
}

function mouseButtonMask(buttons: unknown): number {
  switch (String(buttons ?? '')) {
    case 'left':
      return 0x01;
    case 'right':
      return 0x02;
    case 'wheel':
      return 0x04;
    case 'back':
      return 0x08;
    case 'forward':
      return 0x10;
    default:
      return 0;
  }
}

export interface InputControllerDeps {
  send: MessageSender;
  now?: () => number;
}

export class InputController {
  private pressed = new Map<string, WebKeyEvent>();
  private pressedMouse = new Map<number, number>();
  private peerPlatform: PeerPlatform = 'windows';
  private layout?: DisplayLayout;
  private lastMouse: { x: number; y: number } = { x: 0, y: 0 };

  constructor(private deps: InputControllerDeps) {}

  setPeerPlatform(platform: string): void {
    this.peerPlatform = normalizePeerPlatform(platform);
  }

  getPlatform(): PeerPlatform {
    return this.peerPlatform;
  }

  setLayout(layout: DisplayLayout | undefined): void {
    this.layout = layout;
  }

  getLayout(): DisplayLayout | undefined {
    return this.layout;
  }

  mapClientPoint(point: { x: number; y: number; generation?: number }): {
    x: number;
    y: number;
  } {
    const layout = this.layout;
    if (!layout) throw new Error('no display layout');
    if (point.generation !== undefined && point.generation !== layout.generation) {
      throw new Error('stale display');
    }
    if (
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.y < 0 ||
      point.x >= layout.width ||
      point.y >= layout.height
    ) {
      throw new RangeError('point outside display');
    }
    return {
      x: Math.round(layout.x + point.x),
      y: Math.round(layout.y + point.y),
    };
  }

  sendMouse(json: string): void {
    let data: MousePayload;
    try {
      data = JSON.parse(json) as MousePayload;
    } catch (_) {
      throw new Error('Invalid mouse event');
    }
    const typeName = String(data.type ?? '');
    let type = 0;
    if (typeName === 'down') type = 1;
    else if (typeName === 'up') type = 2;
    else if (typeName === 'wheel') type = 3;
    else if (typeName === 'trackpad') type = 4;
    else if (typeName === 'move_relative') type = 5;
    const buttonBit = mouseButtonMask(data.buttons);
    const mask = (buttonBit << 3) | type;
    const x = numberValue(data.x ?? 0);
    const y = numberValue(data.y ?? 0);
    this.lastMouse = { x, y };
    if (type === 1 && buttonBit) this.pressedMouse.set(buttonBit, type);
    else if (type === 2 && buttonBit) this.pressedMouse.delete(buttonBit);
    const modifiers = modifierCodes(data as unknown as Record<string, unknown>);
    this.sendMouseEvent(mask, x, y, modifiers);
  }

  sendFlutterKey(event: WebKeyEvent): void {
    const keyId = `${event.usbHid & 0xffff}:${event.name}`;
    if (event.name === 'flutter_key') {
      const control = this.flutterSpecialKey(event.usbHid & 0xffff);
      if (control === undefined) return;
      this.deps.send({
        key_event: KeyEvent.fromPartial({
          down: event.down,
          control_key: control,
          mode: KeyboardMode.Translate,
        }),
      });
      return;
    }
    const usbHid = event.usbHid & 0xffff;
    const code = mapHidToKeycode(usbHid, this.peerPlatform);
    if (code !== undefined) {
      const keyEvent = KeyEvent.fromPartial({
        down: event.down,
        chr: code,
        mode: KeyboardMode.Map,
        modifiers: lockModifiers(event.lockModes, usbHid),
      });
      if (event.down) this.pressed.set(keyId, { ...event });
      else this.pressed.delete(keyId);
      this.deps.send({ key_event: keyEvent });
      return;
    }
    const chars = [...event.name];
    if (chars.length === 1) {
      const charCode = chars[0].codePointAt(0);
      if (charCode === undefined) return;
      const keyEvent = KeyEvent.fromPartial({
        down: event.down,
        chr: charCode,
        mode: KeyboardMode.Legacy,
        modifiers: lockModifiers(event.lockModes, usbHid),
      });
      if (event.down) this.pressed.set(keyId, { ...event });
      else this.pressed.delete(keyId);
      this.deps.send({ key_event: keyEvent });
    }
  }

  sendInputKey(value: unknown): void {
    let data: Record<string, unknown>;
    try {
      data = typeof value === 'string' ? JSON.parse(value) : (value as Record<string, unknown>);
    } catch (_) {
      throw new Error('Invalid key event');
    }
    if (!data || typeof data !== 'object') throw new Error('Invalid key event');
    const name = String(data.name ?? '');
    const down = boolValue(data.down);
    const press = boolValue(data.press);
    const modifiers = modifierCodes(data);
    const control = LEGACY_NAMES[name];
    const legacyChar = control === undefined ? legacyCharForName(name) : undefined;
    let keyEvent: KeyEvent;
    if (control !== undefined) {
      const filtered = modifiers.filter((modifier) => {
        if (control === ControlKey.Control && modifier === ControlKey.Control) return false;
        if (control === ControlKey.Shift && modifier === ControlKey.Shift) return false;
        if (control === ControlKey.Alt && modifier === ControlKey.Alt) return false;
        if (control === ControlKey.Meta && modifier === ControlKey.Meta) return false;
        if (control === ControlKey.RControl && modifier === ControlKey.Control) return false;
        if (control === ControlKey.RShift && modifier === ControlKey.Shift) return false;
        if (control === ControlKey.RAlt && modifier === ControlKey.Alt) return false;
        if (control === ControlKey.RWin && modifier === ControlKey.Meta) return false;
        return true;
      });
      keyEvent = KeyEvent.fromPartial({
        down,
        press,
        control_key: control,
        modifiers: filtered,
        mode: KeyboardMode.Legacy,
      });
    } else if (legacyChar !== undefined) {
      keyEvent = KeyEvent.fromPartial({
        down,
        press,
        chr: legacyChar.codePointAt(0),
        modifiers,
        mode: KeyboardMode.Legacy,
      });
    } else {
      return;
    }
    this.deps.send({ key_event: keyEvent });
  }

  inputString(value: string): void {
    this.deps.send({ key_event: KeyEvent.fromPartial({ seq: value }) });
  }

  ctrlAltDel(): void {
    if (this.peerPlatform === 'windows') {
      this.deps.send({
        key_event: KeyEvent.fromPartial({
          down: true,
          control_key: ControlKey.CtrlAltDel,
        }),
      });
    } else {
      this.deps.send({
        key_event: KeyEvent.fromPartial({
          down: true,
          control_key: ControlKey.Delete,
          modifiers: [ControlKey.Control, ControlKey.Alt],
        }),
      });
    }
  }

  lockScreen(): void {
    this.deps.send({
      key_event: KeyEvent.fromPartial({
        down: true,
        control_key: ControlKey.LockScreen,
      }),
    });
  }

  releaseAll(): void {
    const keys = [...this.pressed.values()].reverse();
    this.pressed.clear();
    for (const event of keys) {
      const usbHid = event.usbHid & 0xffff;
      const code = mapHidToKeycode(usbHid, this.peerPlatform);
      if (code !== undefined) {
        this.deps.send({
          key_event: KeyEvent.fromPartial({
            down: false,
            chr: code,
            mode: KeyboardMode.Map,
            modifiers: lockModifiers(event.lockModes, usbHid),
          }),
        });
      } else {
        const chars = [...event.name];
        if (chars.length === 1) {
          this.deps.send({
            key_event: KeyEvent.fromPartial({
              down: false,
              chr: chars[0].codePointAt(0),
              mode: KeyboardMode.Legacy,
              modifiers: lockModifiers(event.lockModes, usbHid),
            }),
          });
        }
      }
    }
    const buttons = [...this.pressedMouse.keys()];
    this.pressedMouse.clear();
    for (const bit of buttons) {
      this.sendMouseEvent((bit << 3) | 2, this.lastMouse.x, this.lastMouse.y, []);
    }
  }

  async inputOsPassword(seq: string): Promise<void> {
    this.sendMouseEvent(0, 0, 0, []);
    await this.sleep(50);
    this.sendMouseEvent(3, 3, 3, []);
    await this.sleep(50);
    this.sendMouseEvent((1 << 3) | 1, 0, 0, []);
    await this.sleep(50);
    this.sendMouseEvent((1 << 3) | 2, 0, 0, []);
    await this.sleep(1200);
    this.deps.send({ key_event: KeyEvent.fromPartial({ press: true, seq }) });
  }

  private flutterSpecialKey(usbHid: number): ControlKey | undefined {
    switch (usbHid) {
      case 0x7f:
        return ControlKey.VolumeMute;
      case 0x80:
        return ControlKey.VolumeUp;
      case 0x81:
        return ControlKey.VolumeDown;
      case 0x66:
        return ControlKey.Power;
      default:
        return undefined;
    }
  }

  private sendMouseEvent(
    mask: number,
    x: number,
    y: number,
    modifiers: ControlKey[]
  ): void {
    const event: MouseEvent = MouseEvent.fromPartial({
      mask,
      x,
      y,
      modifiers,
    });
    this.deps.send({ mouse_event: event });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
