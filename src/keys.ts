/**
 * Key names and text for the Windows desk, turned into what the helper sends
 * with `SendInput`.
 *
 * `key` takes Playwright-style combinations (`Enter`, `Control+A`,
 * `Shift+ArrowDown`, `+`), the same spellings the browser and X11 desks
 * accept. Every key of a combination but the last is held while the last
 * is pressed, then all are released in reverse order.
 *
 * The parsing lives here, not in the helper, so it is the same on every
 * platform and is unit tested without Windows.
 */
import { HelperError } from "./helper.js";

/** A virtual-key press, or a character the helper maps with `VkKeyScanW`. */
export type KeyStroke = { vk: number; ext: boolean } | { char: string };

export const KEY_LIMITS = {
  /** Combinations in one `key` action. */
  maxCombos: 32,
  /** Keys in one combination. */
  maxKeysPerCombo: 6,
} as const;

const vk = (code: number, ext = false): KeyStroke => ({ vk: code, ext });

/**
 * Names a model is likely to send (Playwright, xdotool and Windows
 * spellings), lower-cased. `ext` marks keys that need
 * KEYEVENTF_EXTENDEDKEY, so the arrow keys are not read as the number pad.
 */
const NAMED_KEYS: Readonly<Record<string, KeyStroke>> = {
  enter: vk(0x0d),
  return: vk(0x0d),
  escape: vk(0x1b),
  esc: vk(0x1b),
  backspace: vk(0x08),
  tab: vk(0x09),
  delete: vk(0x2e, true),
  del: vk(0x2e, true),
  insert: vk(0x2d, true),
  home: vk(0x24, true),
  end: vk(0x23, true),
  pageup: vk(0x21, true),
  page_up: vk(0x21, true),
  pagedown: vk(0x22, true),
  page_down: vk(0x22, true),
  arrowup: vk(0x26, true),
  up: vk(0x26, true),
  arrowdown: vk(0x28, true),
  down: vk(0x28, true),
  arrowleft: vk(0x25, true),
  left: vk(0x25, true),
  arrowright: vk(0x27, true),
  right: vk(0x27, true),
  space: vk(0x20),
  control: vk(0xa2),
  ctrl: vk(0xa2),
  controlleft: vk(0xa2),
  controlright: vk(0xa3, true),
  shift: vk(0xa0),
  shiftleft: vk(0xa0),
  shiftright: vk(0xa1),
  alt: vk(0xa4),
  altleft: vk(0xa4),
  altright: vk(0xa5, true),
  altgraph: vk(0xa5, true),
  meta: vk(0x5b, true),
  metaleft: vk(0x5b, true),
  metaright: vk(0x5c, true),
  super: vk(0x5b, true),
  win: vk(0x5b, true),
  windows: vk(0x5b, true),
  cmd: vk(0x5b, true),
  command: vk(0x5b, true),
  capslock: vk(0x14),
  numlock: vk(0x90, true),
  scrolllock: vk(0x91),
  printscreen: vk(0x2c, true),
  print: vk(0x2c, true),
  pause: vk(0x13),
  contextmenu: vk(0x5d, true),
  menu: vk(0x5d, true),
};

const notFound = (message: string) =>
  new HelperError("TARGET_NOT_FOUND", message);

const quoted = (value: string) => JSON.stringify(value).slice(0, 40);

/** `Control+Shift+a` -> [Control, Shift, a]; a literal `+` key is kept. */
export function splitCombo(combo: string): string[] {
  if (combo === "+") return ["+"];
  if (combo.endsWith("++")) {
    const head = combo.slice(0, -2);
    return [...(head ? head.split("+") : []), "+"];
  }
  const parts = combo.split("+");
  if (parts.some((p) => p === "")) {
    throw notFound(`malformed key combination ${quoted(combo)}`);
  }
  return parts;
}

/**
 * One key name to a stroke. A single letter or digit is its virtual key
 * (so `Control+a` is select-all whatever the keyboard layout); an upper
 * case letter on its own adds Shift in {@link parseCombo}. Any other single
 * character is left to the helper's keyboard layout.
 */
export function keyStroke(name: string): KeyStroke {
  const named = NAMED_KEYS[name.toLowerCase()];
  if (named) return named;
  const fn = /^[Ff]([1-9]|1[0-9]|2[0-4])$/.exec(name);
  if (fn) return vk(0x6f + Number(fn[1]));
  if ([...name].length === 1) {
    const code = name.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw notFound(
        `cannot press control character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
    if (/^[A-Za-z]$/.test(name)) return vk(name.toUpperCase().charCodeAt(0));
    if (/^[0-9]$/.test(name)) return vk(name.charCodeAt(0));
    return { char: name };
  }
  throw notFound(`unknown key ${quoted(name)}`);
}

/** One combination to the strokes to press, held keys first. */
export function parseCombo(combo: string): KeyStroke[] {
  const parts = splitCombo(combo);
  if (parts.length > KEY_LIMITS.maxKeysPerCombo) {
    throw notFound(
      `key combination ${quoted(combo)} has more than ${KEY_LIMITS.maxKeysPerCombo} keys`,
    );
  }
  const strokes = parts.map(keyStroke);
  // `A` on its own types a capital A, as in Playwright.
  if (parts.length === 1 && /^[A-Z]$/.test(parts[0]!)) {
    return [NAMED_KEYS["shift"]!, strokes[0]!];
  }
  return strokes;
}

/** Every combination of a `key` action, checked before anything is pressed. */
export function parseKeys(keys: readonly string[]): KeyStroke[][] {
  if (keys.length === 0) throw notFound("no keys were given");
  if (keys.length > KEY_LIMITS.maxCombos) {
    throw notFound(`more than ${KEY_LIMITS.maxCombos} key combinations`);
  }
  return keys.map(parseCombo);
}

/**
 * Text for `type`: refuses control characters other than newline, carriage
 * return and tab, which the helper presses as Enter and Tab (`\r\n` is one
 * Enter).
 */
export function checkTypedText(text: string): string {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code < 0x20 && char !== "\n" && char !== "\r" && char !== "\t") ||
      code === 0x7f
    ) {
      throw notFound(
        `cannot type control character U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }
  return text.replace(/\r\n?/g, "\n");
}

/** Pixels per wheel notch for `scroll`, as on the X11 desk. */
export const SCROLL_STEP_PIXELS = 100;
/** Most notches one `scroll` sends on each axis. */
export const MAX_SCROLL_NOTCHES = 100;

/**
 * Pixels to wheel notches. Any movement is at least one notch, so a small
 * scroll still scrolls. Positive is down (dy) or right (dx).
 */
export function scrollNotches(pixels: number): number {
  if (!Number.isFinite(pixels) || pixels === 0) return 0;
  const notches = Math.round(pixels / SCROLL_STEP_PIXELS);
  const atLeastOne = notches === 0 ? Math.sign(pixels) : notches;
  return Math.max(
    -MAX_SCROLL_NOTCHES,
    Math.min(MAX_SCROLL_NOTCHES, atLeastOne),
  );
}
