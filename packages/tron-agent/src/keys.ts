import { AgentError } from './errors.js';

export interface Key { key: string; code: string; keyCode: number; modifiers: number; text?: string; commands?: string[] }

const NAMED: Record<string, [key: string, code: string, keyCode: number, text?: string]> = {
  enter: ['Enter', 'Enter', 13, '\r'], return: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46], insert: ['Insert', 'Insert', 45], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
  shift: ['Shift', 'ShiftLeft', 16], control: ['Control', 'ControlLeft', 17], ctrl: ['Control', 'ControlLeft', 17], alt: ['Alt', 'AltLeft', 18], meta: ['Meta', 'MetaLeft', 91], cmd: ['Meta', 'MetaLeft', 91],
};
const MOD: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8, mod: process.platform === 'darwin' ? 4 : 2 };
// [unshifted, shifted, code, keyCode] on a US layout.
const PUNCT: [string, string, string, number][] = [['-', '_', 'Minus', 189], ['=', '+', 'Equal', 187], ['[', '{', 'BracketLeft', 219], [']', '}', 'BracketRight', 221], ['\\', '|', 'Backslash', 220], [';', ':', 'Semicolon', 186], ["'", '"', 'Quote', 222], [',', '<', 'Comma', 188], ['.', '>', 'Period', 190], ['/', '?', 'Slash', 191], ['`', '~', 'Backquote', 192]];
const SHIFTED = ')!@#$%^&*(';

export function parseModifiers(list: string): number {
  let m = 0;
  for (const p of list.split(/[,+]/).filter(Boolean)) {
    const v = MOD[p.trim().toLowerCase()];
    if (!v) throw new AgentError('usage', `unknown modifier ${p}`);
    m |= v;
  }
  return m;
}

/** "Enter", "a", "Control+Shift+k", "Meta++". */
export function parseKey(spec: string): Key {
  const parts = spec === '+' ? ['+'] : spec.endsWith('++') ? [...spec.slice(0, -2).split('+'), '+'] : spec.split('+');
  const name = parts.pop()!;
  let modifiers = parts.length ? parseModifiers(parts.join('+')) : 0;
  const named = NAMED[name.toLowerCase()];
  let k: Key;
  const fkey = /^f([1-9]|1[0-2])$/i.exec(name);
  if (name.length > 1 && named) k = { key: named[0], code: named[1], keyCode: named[2], modifiers, ...(named[3] ? { text: named[3] } : {}) };
  else if (fkey) k = { key: name.toUpperCase(), code: name.toUpperCase(), keyCode: 111 + Number(fkey[1]), modifiers };
  else if ([...name].length === 1) {
    let code = '';
    let keyCode = 0;
    const punct = PUNCT.find((p) => p[0] === name || p[1] === name);
    if (/[a-z]/i.test(name)) {
      code = `Key${name.toUpperCase()}`;
      keyCode = name.toUpperCase().charCodeAt(0);
      if (name !== name.toLowerCase()) modifiers |= 8;
    } else if (/\d/.test(name)) {
      code = `Digit${name}`;
      keyCode = name.charCodeAt(0);
    } else if (SHIFTED.includes(name)) {
      code = `Digit${SHIFTED.indexOf(name)}`;
      keyCode = 48 + SHIFTED.indexOf(name);
      modifiers |= 8;
    } else if (punct) {
      code = punct[2];
      keyCode = punct[3];
      if (punct[1] === name) modifiers |= 8;
    } else if (name === ' ') {
      code = 'Space';
      keyCode = 32;
    }
    const key = modifiers & 8 && /[a-z]/.test(name) ? name.toUpperCase() : name;
    k = { key, code, keyCode, modifiers, text: key };
  } else throw new AgentError('usage', `unknown key ${spec} (Enter, Tab, Escape, ArrowDown, F5, a, Control+a, ...)`);
  if (k.modifiers & 6) {
    delete k.text;
    // macOS maps shortcuts to editing commands in the app, which CDP skips.
    const c = ({ a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' } as Record<string, string>)[name.toLowerCase()];
    if (c) k.commands = [c];
  }
  return k;
}
