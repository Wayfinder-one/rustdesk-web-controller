/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  installShortcutMatcher,
  keyNameFromEvent,
  keyNameFromHid,
  reloadShortcuts,
} from './shortcut_matcher';

type Handler = jest.Mock<void, [string]>;

function setup(bindings: unknown[], options: { enabled?: boolean; passThrough?: boolean } = {}): Handler {
  const handler = jest.fn<void, [string]>();
  (window as any).onShortcutTriggered = handler;
  reloadShortcuts(
    JSON.stringify({
      enabled: options.enabled ?? true,
      pass_through: options.passThrough ?? false,
      bindings,
    })
  );
  return handler;
}

function keyEvent(
  type: 'keydown' | 'keyup',
  init: {
    code?: string;
    key?: string;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    repeat?: boolean;
  }
): KeyboardEvent {
  return new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

afterEach(() => {
  reloadShortcuts('');
  delete (window as any).onShortcutTriggered;
  document.body.innerHTML = '';
});

test('installShortcutMatcher exposes window.reloadShortcuts idempotently and installs a capture listener', () => {
  installShortcutMatcher();
  const first = (window as any).reloadShortcuts;
  expect(typeof first).toBe('function');
  installShortcutMatcher();
  expect((window as any).reloadShortcuts).toBe(first);

  const handler = setup([
    { action: 'toggle_mute', mods: ['primary', 'alt', 'shift'], key: 's' },
  ]);
  const down = keyEvent('keydown', {
    code: 'KeyS',
    key: 's',
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  window.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledWith('toggle_mute');
});

test('default shortcut fixtures from Flutter trigger and only bound chords are consumed', () => {
  const fixturePath = path.resolve(
    __dirname,
    '../../../test/fixtures/default_keyboard_shortcuts.json'
  );
  const bindings = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const handler = setup(bindings);

  const deleteDown = keyEvent('keydown', {
    code: 'Delete',
    key: 'Delete',
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  window.dispatchEvent(deleteDown);
  expect(handler).toHaveBeenCalledWith('send_ctrl_alt_del');
  expect(deleteDown.defaultPrevented).toBe(true);

  const plain = keyEvent('keydown', { code: 'KeyS', key: 's' });
  window.dispatchEvent(plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(handler).toHaveBeenCalledTimes(1);

  const wrongChord = keyEvent('keydown', {
    code: 'KeyS',
    key: 's',
    ctrlKey: true,
    altKey: true,
  });
  window.dispatchEvent(wrongChord);
  expect(wrongChord.defaultPrevented).toBe(false);
  expect(handler).toHaveBeenCalledTimes(1);
});

test('keyup fixture maps every physical key and HID usage', () => {
  const fixturePath = path.resolve(
    __dirname,
    '../../../test/fixtures/shortcut_key_usb_hid.json'
  );
  const pairs = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as [string, number][];
  for (const [name, hid] of pairs) {
    expect(keyNameFromHid(hid)).toBe(name);
  }
  expect(keyNameFromEvent(keyEvent('keydown', { code: 'KeyA', key: 'a' }))).toBe('a');
  expect(keyNameFromEvent(keyEvent('keydown', { code: 'Digit7', key: '7' }))).toBe('digit7');
  expect(keyNameFromEvent(keyEvent('keydown', { code: 'ArrowLeft', key: 'ArrowLeft' }))).toBe(
    'arrow_left'
  );
  expect(keyNameFromEvent(keyEvent('keydown', { code: 'NumpadEnter', key: 'Enter' }))).toBe(
    'enter'
  );
  expect(
    keyNameFromEvent(Object.assign(keyEvent('keydown', {}), { usbHid: 0x1d }))
  ).toBe('z');
});

test('repeat events are consumed without re-triggering; keyup of a fired chord is consumed', () => {
  const handler = setup([
    { action: 'toggle_mute', mods: ['primary', 'alt', 'shift'], key: 's' },
  ]);
  const init = {
    code: 'KeyS',
    key: 's',
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  };
  window.dispatchEvent(keyEvent('keydown', init));
  const repeat = keyEvent('keydown', { ...init, repeat: true });
  window.dispatchEvent(repeat);
  const up = keyEvent('keyup', init);
  window.dispatchEvent(up);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(repeat.defaultPrevented).toBe(true);
  expect(up.defaultPrevented).toBe(true);
});

test('release-only actions run on keyup on non-macOS browsers and on keydown on macOS', () => {
  const bindings = [
    { action: 'close_tab', mods: ['primary'], key: 'w' },
    { action: 'toggle_mute', mods: ['primary', 'alt', 'shift'], key: 's' },
  ];
  const handler = setup(bindings);
  const platform = jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  try {
    window.dispatchEvent(
      keyEvent('keydown', { code: 'KeyW', key: 'w', ctrlKey: true })
    );
    expect(handler).not.toHaveBeenCalled();
    window.dispatchEvent(keyEvent('keyup', { code: 'KeyW', key: 'w', ctrlKey: true }));
    expect(handler).toHaveBeenCalledWith('close_tab');

    window.dispatchEvent(
      keyEvent('keydown', {
        code: 'KeyS',
        key: 's',
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
      })
    );
    expect(handler).toHaveBeenLastCalledWith('toggle_mute');
  } finally {
    platform.mockRestore();
  }

  const macHandler = setup([{ action: 'close_tab', mods: ['primary'], key: 'w' }]);
  const macPlatform = jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  try {
    const down = keyEvent('keydown', { code: 'KeyW', key: 'w', metaKey: true });
    window.dispatchEvent(down);
    expect(macHandler).toHaveBeenCalledWith('close_tab');
    expect(down.defaultPrevented).toBe(true);
    window.dispatchEvent(keyEvent('keyup', { code: 'KeyW', key: 'w', metaKey: true }));
    // Ctrl+W is a distinct binding on macOS; it must not match Primary (Cmd).
    const ctrlW = keyEvent('keydown', { code: 'KeyW', key: 'w', ctrlKey: true });
    window.dispatchEvent(ctrlW);
    expect(ctrlW.defaultPrevented).toBe(false);
  } finally {
    macPlatform.mockRestore();
  }
});

test('inputs, textareas, contenteditable and pass_through never trigger or consume shortcuts', () => {
  const handler = setup([
    { action: 'toggle_mute', mods: ['primary', 'alt', 'shift'], key: 's' },
  ]);
  const init = {
    code: 'KeyS',
    key: 's',
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  };

  const input = document.createElement('input');
  document.body.appendChild(input);
  input.focus();
  const inInput = keyEvent('keydown', init);
  input.dispatchEvent(inInput);
  expect(inInput.defaultPrevented).toBe(false);
  expect(handler).not.toHaveBeenCalled();

  const editable = document.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  document.body.appendChild(editable);
  const inEditable = keyEvent('keydown', init);
  editable.dispatchEvent(inEditable);
  expect(inEditable.defaultPrevented).toBe(false);

  setup(
    [{ action: 'toggle_mute', mods: ['primary', 'alt', 'shift'], key: 's' }],
    { passThrough: true }
  );
  const passThrough = keyEvent('keydown', init);
  window.dispatchEvent(passThrough);
  expect(passThrough.defaultPrevented).toBe(false);
  expect(handler).not.toHaveBeenCalled();
});

test('reloading replaces old listeners and malformed or disabled configs detach', () => {
  const oldHandler = setup([{ action: 'toggle_mute', mods: ['primary'], key: 'm' }]);
  expect(oldHandler).not.toHaveBeenCalled();
  window.dispatchEvent(keyEvent('keydown', { code: 'KeyM', key: 'm', ctrlKey: true }));
  expect(oldHandler).toHaveBeenCalledWith('toggle_mute');

  const newHandler = setup([{ action: 'refresh', mods: ['primary'], key: 'r' }]);
  const oldChord = keyEvent('keydown', { code: 'KeyM', key: 'm', ctrlKey: true });
  window.dispatchEvent(oldChord);
  expect(oldChord.defaultPrevented).toBe(false);
  expect(oldHandler).toHaveBeenCalledTimes(1);
  window.dispatchEvent(keyEvent('keydown', { code: 'KeyR', key: 'r', ctrlKey: true }));
  expect(newHandler).toHaveBeenCalledWith('refresh');

  reloadShortcuts('not-json');
  const afterMalformed = keyEvent('keydown', { code: 'KeyR', key: 'r', ctrlKey: true });
  window.dispatchEvent(afterMalformed);
  expect(afterMalformed.defaultPrevented).toBe(false);
  expect(newHandler).toHaveBeenCalledTimes(1);

  setup([{ action: 'refresh', mods: ['primary'], key: 'r' }], { enabled: false });
  window.dispatchEvent(keyEvent('keydown', { code: 'KeyR', key: 'r', ctrlKey: true }));
  expect(newHandler).toHaveBeenCalledTimes(1);

  // Bindings without modifiers are ignored so plain typing is never swallowed.
  const emptyModsHandler = setup([
    { action: 'toggle_mute', mods: [], key: 's' },
    { action: 'bad', mods: ['primary', 'bogus'], key: 's' },
  ]);
  const plain = keyEvent('keydown', { code: 'KeyS', key: 's' });
  window.dispatchEvent(plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(emptyModsHandler).not.toHaveBeenCalled();
});
