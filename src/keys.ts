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

const CTRL_VKS = new Set([0x11, 0xa2, 0xa3]);
const ALT_VKS = new Set([0x12, 0xa4, 0xa5]);
const SHIFT_VKS = new Set([0x10, 0xa0, 0xa1]);
const WIN_VKS = new Set([0x5b, 0x5c]);
/** VK_RMENU: AltGr on layouts that have it, where Windows adds a left Ctrl. */
const ALT_GR_VK = 0xa5;
const VK_TAB = 0x09;
const VK_ESCAPE = 0x1b;
const VK_SNAPSHOT = 0x2c;

const isLauncherVk = (code: number) =>
  (code >= 0xa6 && code <= 0xb7) || code === 0x5f;

/**
 * Why Windows handles pressing `key` while `held` is down instead of the app
 * in front, or null (BOFF-18641, BOFF-18648). Mirrors `ChordReason` in
 * helper/DeskWindowsHelper.cs and the Windows list of the desk meta's
 * `systemShortcut`. A character key counts as an ordinary key here; the
 * helper also checks the Shift, Ctrl and Alt the keyboard layout adds for a
 * character (an AltGr character is Ctrl+Alt), which only it can see.
 */
function chordReason(
  held: readonly KeyStroke[],
  key: KeyStroke,
): string | null {
  let ctrl = false;
  let alt = false;
  let shift = false;
  let win = false;
  // The pressed key counts too: tapping the Windows key opens Start.
  for (const stroke of [...held, key]) {
    if (!("vk" in stroke)) continue;
    if (CTRL_VKS.has(stroke.vk) || stroke.vk === ALT_GR_VK) ctrl = true;
    if (ALT_VKS.has(stroke.vk)) alt = true;
    if (SHIFT_VKS.has(stroke.vk)) shift = true;
    if (WIN_VKS.has(stroke.vk)) win = true;
  }
  const code = "vk" in key ? key.vk : -1;
  if (isLauncherVk(code)) return "a launcher or system key";
  if (code === VK_SNAPSHOT) return "the screenshot key";
  if (win) return "a Windows key shortcut";
  const modifier =
    CTRL_VKS.has(code) || ALT_VKS.has(code) || SHIFT_VKS.has(code);
  if (ctrl && alt && !modifier) return "a Ctrl+Alt shortcut";
  if (alt && !ctrl && (code === VK_TAB || code === VK_ESCAPE)) {
    return "the window switcher";
  }
  if (ctrl && code === VK_ESCAPE) {
    return shift ? "the task manager shortcut" : "the start menu shortcut";
  }
  return null;
}

/**
 * The reason one parsed combination is a system shortcut, or null. The
 * helper holds every stroke but the last down, in order, and a shortcut
 * fires on the key-down that completes it, so every prefix is checked.
 */
export function systemShortcut(strokes: readonly KeyStroke[]): string | null {
  for (let i = 0; i < strokes.length; i++) {
    const reason = chordReason(strokes.slice(0, i), strokes[i]!);
    if (reason) return reason;
  }
  return null;
}

/**
 * The first combination of a `key` action that Windows handles instead of
 * the app in front, with its reason, or null. Used under an app scope only.
 */
export function firstSystemShortcut(
  keys: readonly string[],
  parsed: readonly (readonly KeyStroke[])[],
): { combo: string; reason: string } | null {
  for (let i = 0; i < parsed.length; i++) {
    const reason = systemShortcut(parsed[i]!);
    if (reason) return { combo: keys[i] ?? "", reason };
  }
  return null;
}
