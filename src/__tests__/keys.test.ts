import { describe, expect, test } from "bun:test";

import { HelperError } from "../helper.js";
import {
  checkTypedText,
  KEY_LIMITS,
  keyStroke,
  MAX_SCROLL_NOTCHES,
  parseCombo,
  parseKeys,
  scrollNotches,
  splitCombo,
} from "../keys.js";

const refused = (fn: () => unknown): HelperError => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HelperError);
    expect((err as HelperError).code).toBe("TARGET_NOT_FOUND");
    return err as HelperError;
  }
  throw new Error("expected a refusal");
};

describe("splitCombo", () => {
  test("splits on + and keeps a literal + key", () => {
    expect(splitCombo("Control+Shift+a")).toEqual(["Control", "Shift", "a"]);
    expect(splitCombo("+")).toEqual(["+"]);
    expect(splitCombo("Control++")).toEqual(["Control", "+"]);
    expect(splitCombo("Enter")).toEqual(["Enter"]);
  });

  test("refuses an empty part", () => {
    expect(refused(() => splitCombo("Control+")).message).toContain(
      "malformed",
    );
    refused(() => splitCombo("a++b"));
  });
});

describe("keyStroke", () => {
  test("names, aliases and case", () => {
    expect(keyStroke("Enter")).toEqual({ vk: 0x0d, ext: false });
    expect(keyStroke("RETURN")).toEqual({ vk: 0x0d, ext: false });
    expect(keyStroke("ArrowLeft")).toEqual({ vk: 0x25, ext: true });
    expect(keyStroke("ctrl")).toEqual({ vk: 0xa2, ext: false });
    expect(keyStroke("Meta")).toEqual({ vk: 0x5b, ext: true });
    expect(keyStroke("Delete")).toEqual({ vk: 0x2e, ext: true });
  });

  test("function keys F1 to F24", () => {
    expect(keyStroke("F1")).toEqual({ vk: 0x70, ext: false });
    expect(keyStroke("f12")).toEqual({ vk: 0x7b, ext: false });
    expect(keyStroke("F24")).toEqual({ vk: 0x87, ext: false });
    refused(() => keyStroke("F25"));
  });

  test("letters and digits are virtual keys, other characters go to the layout", () => {
    expect(keyStroke("a")).toEqual({ vk: 0x41, ext: false });
    expect(keyStroke("Z")).toEqual({ vk: 0x5a, ext: false });
    expect(keyStroke("7")).toEqual({ vk: 0x37, ext: false });
    expect(keyStroke("+")).toEqual({ char: "+" });
    expect(keyStroke("é")).toEqual({ char: "é" });
    expect(keyStroke("😀")).toEqual({ char: "😀" });
  });

  test("refuses control characters and unknown names", () => {
    expect(refused(() => keyStroke("\u0007")).message).toContain("U+0007");
    refused(() => keyStroke("\u007f"));
    expect(refused(() => keyStroke("Hyper")).message).toContain("unknown key");
  });
});

describe("parseCombo and parseKeys", () => {
  test("an upper case letter on its own adds Shift", () => {
    expect(parseCombo("A")).toEqual([
      { vk: 0xa0, ext: false },
      { vk: 0x41, ext: false },
    ]);
    expect(parseCombo("a")).toEqual([{ vk: 0x41, ext: false }]);
    expect(parseCombo("Control+A")).toEqual([
      { vk: 0xa2, ext: false },
      { vk: 0x41, ext: false },
    ]);
  });

  test("limits the keys of one combination and the combinations of one action", () => {
    refused(() => parseCombo("a+b+c+d+e+f+g"));
    expect(
      parseKeys(["Control+c", "Control+v"]).map((combo) => combo.length),
    ).toEqual([2, 2]);
    expect(refused(() => parseKeys([])).message).toBe("no keys were given");
    refused(() =>
      parseKeys(Array.from({ length: KEY_LIMITS.maxCombos + 1 }, () => "a")),
    );
  });
});

describe("checkTypedText", () => {
  test("keeps text, folds CRLF and CR to newline", () => {
    expect(checkTypedText("héllo\tworld\r\nnext\rlast")).toBe(
      "héllo\tworld\nnext\nlast",
    );
  });

  test("refuses other control characters", () => {
    expect(refused(() => checkTypedText("a\u0000b")).message).toContain(
      "U+0000",
    );
    refused(() => checkTypedText("\u001b[2J"));
  });

  test("preserves long mixed ASCII, Unicode, surrogate pairs and folds CRLF (BOFF-18657)", () => {
    const blocks = Array.from(
      { length: 120 },
      (_, i) => `[${String(i).padStart(3, "0")}:abcXYZ0123456789-é—😀!]`,
    );
    const input = blocks.join("\r\n");
    const out = checkTypedText(input);
    expect(out.length).toBeGreaterThan(3_000);
    expect(out).toBe(blocks.join("\n"));
    expect(out).not.toContain("\r");
  });
});

describe("scrollNotches", () => {
  test("pixels to notches, at least one, capped", () => {
    expect(scrollNotches(0)).toBe(0);
    expect(scrollNotches(Number.NaN)).toBe(0);
    expect(scrollNotches(300)).toBe(3);
    expect(scrollNotches(-250)).toBe(-2);
    expect(scrollNotches(10)).toBe(1);
    expect(scrollNotches(-10)).toBe(-1);
    expect(scrollNotches(1e9)).toBe(MAX_SCROLL_NOTCHES);
    expect(scrollNotches(-1e9)).toBe(-MAX_SCROLL_NOTCHES);
  });
});
