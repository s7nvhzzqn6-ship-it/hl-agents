import type { ComputerFrameMeta } from "@hl/contracts";

const TEXT_DECODER = new TextDecoder();

/** 解析实时桌面 WebSocket 二进制帧：HLF1 + 头长度 + JSON 元信息 + 负载长度 + 图像字节。 */
export function decodeLiveBinary(
  buffer: ArrayBuffer,
): { meta: ComputerFrameMeta; data: Uint8Array } | null {
  if (buffer.byteLength < 12) return null;
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x48 || bytes[1] !== 0x4c || bytes[2] !== 0x46 || bytes[3] !== 0x31) return null;
  const view = new DataView(buffer);
  const headerLength = view.getUint32(4, true);
  if (headerLength <= 0 || 8 + headerLength + 4 > buffer.byteLength) return null;
  let meta: ComputerFrameMeta;
  try {
    meta = JSON.parse(
      TEXT_DECODER.decode(new Uint8Array(buffer, 8, headerLength)),
    ) as ComputerFrameMeta;
  } catch {
    return null;
  }
  const payloadLength = view.getUint32(8 + headerLength, true);
  const start = 12 + headerLength;
  if (start + payloadLength > buffer.byteLength) return null;
  return { meta, data: new Uint8Array(buffer, start, payloadLength) };
}

export const CODE_KEYS: Record<string, string> = {};
for (let i = 0; i < 26; i += 1) {
  CODE_KEYS["Key" + String.fromCharCode(65 + i)] = String.fromCharCode(97 + i);
}
for (let i = 0; i < 10; i += 1) {
  CODE_KEYS[`Digit${i}`] = String(i);
  CODE_KEYS[`Numpad${i}`] = `numpad${i}`;
}
for (let i = 1; i <= 24; i += 1) CODE_KEYS[`F${i}`] = `f${i}`;

Object.assign(CODE_KEYS, {
  Minus: "minus",
  Equal: "equal",
  BracketLeft: "bracketleft",
  BracketRight: "bracketright",
  Backslash: "backslash",
  IntlBackslash: "backslash",
  Semicolon: "semicolon",
  Quote: "quote",
  Backquote: "backquote",
  Comma: "comma",
  Period: "period",
  Slash: "slash",
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Tab: "tab",
  Escape: "esc",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  CapsLock: "capslock",
  NumLock: "numlock",
  ScrollLock: "scrolllock",
  PrintScreen: "printscreen",
  Pause: "pause",
  ContextMenu: "contextmenu",
  NumpadDivide: "divide",
  NumpadMultiply: "multiply",
  NumpadSubtract: "subtract",
  NumpadAdd: "add",
  NumpadDecimal: "decimal",
});

export const MODIFIER_CODES: Record<string, string> = {
  ShiftLeft: "shift",
  ShiftRight: "shift",
  ControlLeft: "ctrl",
  ControlRight: "ctrl",
  AltLeft: "alt",
  AltRight: "alt",
  MetaLeft: "super",
  MetaRight: "super",
  OSLeft: "super",
  OSRight: "super",
};

const KEY_ALIASES: Record<string, string> = {
  escape: "esc",
  spacebar: "space",
  " ": "space",
  control: "ctrl",
  meta: "super",
  command: "super",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  printscreen: "printscreen",
  del: "delete",
  return: "enter",
  apostrophe: "quote",
  grave: "backquote",
};

export function fallbackKeyName(event: { key: string }): string | undefined {
  const lower = event.key.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f\d{1,2}$/.test(lower)) return lower;
  if (event.key.length === 1 && /[a-z0-9]/.test(lower)) return lower;
  return undefined;
}
