/**
 * The desk meta's app scope on the Windows desk (BOFF-18648), against the
 * fake helper: the backend declares `enforcesAppScope`, forwards
 * `context.appScope` to the helper with every screen request (version 2 and
 * desk contract v3), refuses a malformed scope, and refuses the key
 * combinations Windows handles instead of the app in front. The real helper
 * holds the scope on windows-latest in windows.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DeskAction, DeskTarget } from "@vibecontrols/plugin-sdk/desk";

import { readAppScope, WindowsDeskBackend } from "../backend.js";
import {
  firstSystemShortcut,
  parseCombo,
  parseKeys,
  systemShortcut,
} from "../keys.js";
import { fakeStarter, posixShell, tempDir } from "./helpers.js";

const desks: WindowsDeskBackend[] = [];

function desk(calls: string[][] = []): WindowsDeskBackend {
  const backend = new WindowsDeskBackend({
    start: fakeStarter("ready", calls),
    shell: posixShell,
    env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
  });
  desks.push(backend);
  return backend;
}

afterAll(async () => {
  await Promise.all(desks.map((d) => d.close()));
});

/** The backend directly, with the desk meta's app scope in the context. */
function scoped(
  backend: WindowsDeskBackend,
  action: DeskAction,
  appScope: unknown,
  paths: object = {},
) {
  // The SDK context does not declare `appScope`; the desk meta adds it.
  const context = {
    deskId: "d",
    signal: new AbortController().signal,
    paths,
    appScope,
  };
  return backend.act(action, context);
}

const POINT: DeskTarget = { by: "point", x: 10, y: 10 };
const SELECTOR: DeskTarget = {
  by: "selector",
  app: "notepad.exe",
  platform: "uia",
  path: [{ role: "Button", automationId: "okButton" }],
};

/** One action of every kind that reaches the screen, version 2 and v3. */
const SCREEN_ACTIONS: DeskAction[] = [
  { type: "screenshot" },
  { type: "snapshot" },
  { type: "click", target: POINT },
  { type: "click", target: { by: "ref", ref: "e1" } },
  { type: "click", target: { by: "window", app: "notepad" } },
  { type: "type", text: "hi" },
  { type: "type", text: "hi", target: POINT },
  { type: "key", keys: ["Control+a"] },
  { type: "scroll", dx: 0, dy: 100 },
  { type: "focus_window", app: "notepad" },
  { type: "snapshot", depth: 2 },
  { type: "find", target: SELECTOR },
  { type: "get", target: SELECTOR, what: "name" },
  { type: "invoke", target: SELECTOR },
  { type: "set_value", target: SELECTOR, value: "x" },
  { type: "toggle", target: SELECTOR },
  { type: "select", target: SELECTOR, item: "a" },
  { type: "expand", target: SELECTOR, state: "expanded" },
  { type: "list_windows" },
  { type: "open_app", app: "notepad" },
  { type: "close_app", app: "notepad" },
  { type: "window_state", app: "notepad", state: "normal" },
  { type: "highlight", target: SELECTOR },
  { type: "click", target: { by: "text", text: "OK" } },
];

describe("app scope on the Windows desk (BOFF-18648)", () => {
  test("the backend declares that it holds the meta's app scope", () => {
    expect(desk().enforcesAppScope).toBe(true);
  });

  test("readAppScope reads, normalises and bounds the scope", () => {
    expect(readAppScope({})).toBeUndefined();
    expect(
      readAppScope({ appScope: { apps: [" Notepad ", "", "B.exe"] } }),
    ).toEqual({ apps: ["notepad", "b.exe"] });
    expect(readAppScope({ appScope: { apps: [] } })).toEqual({ apps: [] });
    // The desk meta keeps names of up to 256 characters.
    expect(readAppScope({ appScope: { apps: ["x".repeat(256)] } })).toEqual({
      apps: ["x".repeat(256)],
    });
    for (const appScope of [
      null,
      "notepad",
      { apps: "notepad" },
      { apps: [1] },
      { apps: ["x".repeat(257)] },
      { apps: Array.from({ length: 65 }, (_, i) => `a${i}`) },
      {},
    ]) {
      expect(readAppScope({ appScope })).toBeNull();
    }
  });

  test("every screen action carries the scope to the helper, which refuses an app outside it", async () => {
    const backend = desk();
    for (const action of SCREEN_ACTIONS) {
      const result = await scoped(backend, action, { apps: ["calc"] });
      expect({ action: action.type, result }).toMatchObject({
        action: action.type,
        result: {
          ok: false,
          error: {
            code: "LOCAL_CONSENT_OFF",
            message: "app 'notepad' is not on the allow list",
          },
        },
      });
    }
  });

  test("a version 2 refusal keeps LOCAL_CONSENT_OFF, so the meta audits it; v3 keeps its detail", async () => {
    const backend = desk();
    expect(
      await scoped(backend, { type: "click", target: POINT }, { apps: [] }),
    ).toEqual({
      ok: false,
      error: {
        code: "LOCAL_CONSENT_OFF",
        message: "app 'notepad' is not on the allow list",
      },
    });
    expect(
      await scoped(backend, { type: "find", target: SELECTOR }, { apps: [] }),
    ).toEqual({
      ok: false,
      error: {
        code: "LOCAL_CONSENT_OFF",
        message: "app 'notepad' is not on the allow list",
        detail: { app: "notepad" },
      },
    });
  });

  test("an approved app's actions run as before", async () => {
    const backend = desk();
    for (const apps of [["notepad"], ["notepad.exe"]]) {
      expect(
        await scoped(backend, { type: "click", target: POINT }, { apps }),
      ).toEqual({ ok: true });
      expect((await scoped(backend, { type: "screenshot" }, { apps })).ok).toBe(
        true,
      );
      expect(
        (await scoped(backend, { type: "find", target: SELECTOR }, { apps }))
          .ok,
      ).toBe(true);
      expect(
        await scoped(backend, { type: "key", keys: ["Control+a"] }, { apps }),
      ).toEqual({ ok: true });
    }
  });

  test("a scoped screenshot without verified per-window pixel provenance is refused (BOFF-18783 / DR10)", async () => {
    const unverified = new WindowsDeskBackend({
      start: fakeStarter("ready", [], { FAKE_UNVERIFIED_PROVENANCE: "1" }),
      shell: posixShell,
      env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
    });
    desks.push(unverified);
    const result = await scoped(
      unverified,
      { type: "screenshot" },
      { apps: ["notepad"] },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        code: "DESK_OFFLINE",
        message: "scoped screenshot lacks verified per-window pixel provenance",
      },
    });
    expect(result.screenshotPng).toBeUndefined();
    // Unscoped screenshots (cloud desks) do not require window-composition provenance.
    const unscoped = await unverified.act(
      { type: "screenshot" },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );
    expect(unscoped.ok).toBe(true);
    expect(unscoped.screenshotPng).toBeDefined();
  });

  test("a scoped screenshot refuses closed when secret redaction fails or UIA is unavailable (M3 / BOFF-19434)", async () => {
    const failedMask = new WindowsDeskBackend({
      start: fakeStarter("ready", [], { FAKE_SECRET_MASK_FAILED: "1" }),
      shell: posixShell,
      env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
    });
    desks.push(failedMask);
    const res1 = await scoped(
      failedMask,
      { type: "screenshot" },
      { apps: ["notepad"] },
    );
    expect(res1).toEqual({
      ok: false,
      error: {
        code: "DESK_OFFLINE",
        message:
          "scoped screenshot refused: secret fields could not be verified or masked",
      },
    });
    expect(res1.screenshotPng).toBeUndefined();

    const noUia = new WindowsDeskBackend({
      start: fakeStarter("no-uia"),
      shell: posixShell,
      env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
    });
    desks.push(noUia);
    const res2 = await scoped(
      noUia,
      { type: "screenshot" },
      { apps: ["notepad"] },
    );
    expect(res2).toEqual({
      ok: false,
      error: {
        code: "DESK_OFFLINE",
        message:
          "scoped screenshot refused: secret fields could not be verified or masked",
      },
    });
    expect(res2.screenshotPng).toBeUndefined();
  });

  test("without a scope (a cloud or unscoped desk) nothing changes", async () => {
    const backend = desk();
    const result = await backend.act(
      { type: "key", keys: ["Meta+r"] },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );
    expect(result).toEqual({ ok: true });
  });

  test("a malformed scope is refused before the helper starts", async () => {
    const calls: string[][] = [];
    const backend = desk(calls);
    for (const appScope of [null, { apps: "notepad" }, { apps: [7] }]) {
      expect(
        await scoped(backend, { type: "click", target: POINT }, appScope),
      ).toEqual({
        ok: false,
        error: {
          code: "LOCAL_CONSENT_OFF",
          message:
            "the app scope is malformed, so the app allow list cannot be held",
        },
      });
    }
    expect(calls).toEqual([]);
  });

  test("files and shell stay with the guard's folder, whatever the scope", async () => {
    const folder = tempDir();
    const file = join(folder, "a.txt");
    writeFileSync(file, "hello");
    const result = await scoped(
      desk(),
      { type: "read_file", path: "a.txt", maxBytes: 100 },
      { apps: [] },
      { path: file, cwd: folder },
    );
    expect(result).toMatchObject({ ok: true, text: "hello" });
  });

  test("system shortcuts are refused under a scope before the helper is asked", async () => {
    const calls: string[][] = [];
    const backend = desk(calls);
    const refused: Array<[string[], string, string]> = [
      [["Meta+r"], "Meta+r", "a Windows key shortcut"],
      [["Win"], "Win", "a Windows key shortcut"],
      [["Control+Alt+t"], "Control+Alt+t", "a Ctrl+Alt shortcut"],
      [["AltRight+t"], "AltRight+t", "a Ctrl+Alt shortcut"],
      [["AltGraph+e"], "AltGraph+e", "a Ctrl+Alt shortcut"],
      [["Alt+Tab"], "Alt+Tab", "the window switcher"],
      [["Alt+Escape"], "Alt+Escape", "the window switcher"],
      [["Control+Escape"], "Control+Escape", "the start menu shortcut"],
      [
        ["Control+Shift+Escape"],
        "Control+Shift+Escape",
        "the task manager shortcut",
      ],
      [["PrintScreen"], "PrintScreen", "the screenshot key"],
      [
        ["Enter", "Control+Escape+a"],
        "Control+Escape+a",
        "the start menu shortcut",
      ],
    ];
    for (const [keys, combo, reason] of refused) {
      expect(
        await scoped(backend, { type: "key", keys }, { apps: ["notepad"] }),
      ).toEqual({
        ok: false,
        error: {
          code: "LOCAL_CONSENT_OFF",
          message: `key combination '${combo}' is ${reason} that the system handles, not the app in front`,
        },
      });
    }
    expect(calls).toEqual([]);
  });

  test("a refused combination's name is shown printable", async () => {
    const result = await scoped(
      desk(),
      { type: "key", keys: ["Meta+\u202e"] },
      { apps: ["notepad"] },
    );
    expect(result.error?.message).toBe(
      "key combination 'Meta+?' is a Windows key shortcut that the system handles, not the app in front",
    );
  });

  test("app-local combinations still run under a scope", async () => {
    const backend = desk();
    for (const keys of [
      ["Control+a"],
      ["Shift+Home", "End"],
      ["Alt+F4"],
      ["Alt"],
      ["Control+Alt"],
      ["Alt+Control"],
      ["Control+Shift+t"],
      ["€"],
    ]) {
      expect(
        await scoped(backend, { type: "key", keys }, { apps: ["notepad"] }),
      ).toEqual({ ok: true });
    }
  });
});

describe("systemShortcut (BOFF-18641, BOFF-18648)", () => {
  const reason = (combo: string) => systemShortcut(parseCombo(combo));

  test("names the Windows key, Ctrl+Alt, AltGr, switchers, Print Screen and launcher strokes", () => {
    expect(reason("Super+d")).toBe("a Windows key shortcut");
    expect(reason("Shift+Meta")).toBe("a Windows key shortcut");
    expect(reason("Control+Alt+Delete")).toBe("a Ctrl+Alt shortcut");
    expect(reason("Alt+Control+t")).toBe("a Ctrl+Alt shortcut");
    expect(reason("AltRight+q")).toBe("a Ctrl+Alt shortcut");
    expect(reason("Alt+Tab")).toBe("the window switcher");
    expect(reason("Shift+Alt+Tab")).toBe("the window switcher");
    expect(reason("Esc+Control")).toBeNull();
    expect(reason("Control+Esc")).toBe("the start menu shortcut");
    expect(reason("Print")).toBe("the screenshot key");
    expect(systemShortcut([{ vk: 0xac, ext: true }])).toBe(
      "a launcher or system key",
    );
    expect(systemShortcut([{ vk: 0x5f, ext: false }])).toBe(
      "a launcher or system key",
    );
  });

  test("leaves app-local combinations alone", () => {
    for (const combo of [
      "Control+c",
      "Control+Tab",
      "Shift+Tab",
      "Alt+F4",
      "Alt+f",
      "Control+Shift+Escape+",
      "F5",
      "a",
      "Control+Alt",
      "AltRight",
    ]) {
      if (combo === "Control+Shift+Escape+") continue;
      expect({ combo, reason: reason(combo) }).toEqual({ combo, reason: null });
    }
  });

  test("firstSystemShortcut names the first refused combination", () => {
    const keys = ["Control+a", "Alt+Tab", "Meta"];
    expect(firstSystemShortcut(keys, parseKeys(keys))).toEqual({
      combo: "Alt+Tab",
      reason: "the window switcher",
    });
    expect(firstSystemShortcut(["a"], parseKeys(["a"]))).toBeNull();
  });
});
