import { ControlKey, KeyboardMode, Message } from './message';
import { InputController } from './input';
import { WebKeyEvent } from './types';

function makeInput(): { input: InputController; sent: Message[] } {
  const sent: Message[] = [];
  return { input: new InputController({ send: (message) => sent.push(message) }), sent };
}

function key(name: string, usbHid: number, down = true, lockModes = 0): WebKeyEvent {
  return { name, usbHid, lockModes, down };
}

test('left/right modifiers remain distinct and blur releases all pressed keys', () => {
  const { input, sent } = makeInput();
  input.setPeerPlatform('Windows');
  input.sendFlutterKey(key('ControlLeft', 0xe0));
  input.sendFlutterKey(key('ShiftRight', 0xe5));
  input.releaseAll();
  const events = sent.map((message) => message.key_event!);
  expect(events.map((event) => event.chr)).toEqual([0x1d, 0x36, 0x36, 0x1d]);
  expect(events.slice(2).every((event) => event.down !== true)).toBe(true);
  expect(events.every((event) => event.mode === KeyboardMode.Map)).toBe(true);
  const right = makeInput();
  right.input.sendFlutterKey(key('ControlRight', 0xe4));
  expect(right.sent[0].key_event?.chr).toBe(0xe01d);
  // A repeated key-down must still produce only one release.
  sent.length = 0;
  input.sendFlutterKey(key('ControlLeft', 0xe0));
  input.sendFlutterKey(key('ControlLeft', 0xe0));
  sent.length = 0;
  input.releaseAll();
  expect(sent).toHaveLength(1);
});

test('mouse down/up masks, wheel, movement and modifiers preserve Flutter payload semantics', () => {
  const { input, sent } = makeInput();
  input.sendMouse(
    JSON.stringify({ type: 'down', buttons: 'left', x: '10', y: '20', ctrl: 'true' })
  );
  expect(sent[0].mouse_event).toMatchObject({
    mask: 9,
    x: 10,
    y: 20,
    modifiers: [ControlKey.Control],
  });
  input.sendMouse(JSON.stringify({ type: 'wheel', y: '-120' }));
  expect(sent[1].mouse_event).toMatchObject({ mask: 3, x: 0, y: -120 });
  input.sendMouse(JSON.stringify({ x: '5', y: '6' }));
  expect(sent[2].mouse_event).toMatchObject({ mask: 0, x: 5, y: 6 });
  input.sendMouse(JSON.stringify({ type: 'up', buttons: 'left', x: '10', y: '20' }));
  expect(sent[3].mouse_event?.mask).toBe(10);
  input.sendMouse(JSON.stringify({ type: 'down', buttons: 'right', x: '1', y: '2' }));
  sent.length = 0;
  input.releaseAll();
  expect(sent).toHaveLength(1);
  expect(sent[0].mouse_event).toMatchObject({ mask: (2 << 3) | 2, x: 1, y: 2 });
  input.releaseAll();
  expect(sent).toHaveLength(1);
  expect(() => input.sendMouse('not json')).toThrow('Invalid mouse event');
});

test('display layout mapping rejects stale generations and points outside the display', () => {
  const { input } = makeInput();
  expect(() => input.mapClientPoint({ x: 1, y: 1 })).toThrow('no display layout');
  input.setLayout({
    display: 1,
    x: 100,
    y: 50,
    width: 1920,
    height: 1080,
    cursorDisplay: 1,
    generation: 2,
  });
  expect(input.mapClientPoint({ x: 0, y: 0, generation: 2 })).toEqual({ x: 100, y: 50 });
  expect(() => input.mapClientPoint({ x: 5, y: 5, generation: 1 })).toThrow('stale display');
  expect(() => input.mapClientPoint({ x: 1920, y: 1, generation: 2 })).toThrow(
    'point outside display'
  );
});

test('lock modes add CapsLock only for letters and Ctrl+Alt+Del uses the dedicated command', () => {
  const { input, sent } = makeInput();
  input.sendFlutterKey(key('A', 0x04, true, 2));
  expect(sent[0].key_event?.modifiers).toContain(ControlKey.CapsLock);
  sent.length = 0;
  input.sendFlutterKey(key('A', 0x04, true, 0));
  expect(sent[0].key_event?.modifiers).toEqual([]);
  input.setPeerPlatform('Windows');
  input.ctrlAltDel();
  expect(sent[1].key_event?.control_key).toBe(ControlKey.CtrlAltDel);
  input.setPeerPlatform('Linux');
  input.ctrlAltDel();
  expect(sent[2].key_event).toMatchObject({
    control_key: ControlKey.Delete,
    modifiers: [ControlKey.Control, ControlKey.Alt],
  });
  input.lockScreen();
  expect(sent[3].key_event?.control_key).toBe(ControlKey.LockScreen);
});

test('lock modes cover the punctuation letters and numpad operators the Rust client includes', () => {
  const { input, sent } = makeInput();
  input.setPeerPlatform('Windows');
  input.sendFlutterKey(key('BracketLeft', 0x2f, true, 2));
  expect(sent[0].key_event?.modifiers).toContain(ControlKey.CapsLock);
  input.sendFlutterKey(key('NumpadAdd', 0x57, true, 4));
  expect(sent[1].key_event?.modifiers).toContain(ControlKey.NumLock);
  input.sendFlutterKey(key('NumpadEnter', 0x58, true, 4));
  expect(sent[2].key_event?.modifiers).not.toContain(ControlKey.NumLock);
});

test('legacy key names, unicode packets and input strings encode current KeyEvent fields', () => {
  const { input, sent } = makeInput();
  input.sendInputKey(JSON.stringify({ name: 'VK_CONTROL', down: 'true', ctrl: 'true' }));
  expect(sent[0].key_event).toMatchObject({
    control_key: ControlKey.Control,
    down: true,
    mode: KeyboardMode.Legacy,
  });
  input.sendInputKey(JSON.stringify({ name: 'VK_A', down: 'true', shift: 'true' }));
  expect(sent[1].key_event).toMatchObject({
    chr: 'a'.charCodeAt(0),
    modifiers: [ControlKey.Shift],
  });
  input.sendInputKey(JSON.stringify({ name: 'VK_BACKSLASH', down: 'true' }));
  expect(sent[2].key_event).toMatchObject({
    chr: '\\'.charCodeAt(0),
    mode: KeyboardMode.Legacy,
  });
  input.inputString('中文 abc');
  expect(sent[3].key_event?.seq).toBe('中文 abc');
});

test('map mode maps digits and editing keys for the peer platform', () => {
  const { input, sent } = makeInput();
  input.setPeerPlatform('Windows');
  input.sendFlutterKey(key('1', 0x1e));
  input.sendFlutterKey(key('\n', 0x28));
  input.sendFlutterKey(key('', 0x2a));
  input.sendFlutterKey(key('', 0xe1));
  const events = sent.map((message) => message.key_event!);
  expect(events.map((event) => event.chr)).toEqual([0x02, 0x1c, 0x0e, 0x2a]);
  expect(events.every((event) => event.mode === KeyboardMode.Map)).toBe(true);
});

test('macOS and Linux platforms map to their native keycodes', () => {
  const mac = makeInput();
  mac.input.setPeerPlatform('macOS');
  mac.input.sendFlutterKey(key('A', 0x04));
  expect(mac.sent[0].key_event?.chr).toBe(0x00);
  const linux = makeInput();
  linux.input.setPeerPlatform('Linux');
  linux.input.sendFlutterKey(key('A', 0x04));
  expect(linux.sent[0].key_event?.chr).toBe(30);
});
