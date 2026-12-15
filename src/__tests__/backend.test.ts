import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createDeskGuard,
  type DeskAction,
  type DeskBackendResult,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type HelperStarter,
  UNMASKED_WARNING,
  WINDOWS_ACTIONS,
  WindowsDeskBackend,
} from "../backend.js";
import {
  type HelperEvent,
  parseHelperEvent,
  WindowsHelper,
  WindowsUnavailableError,
} from "../helper.js";
import { fakeStarter, posixShell, tempDir } from "./helpers.js";

const context = (paths = {}) => ({
  deskId: "d",
  signal: new AbortController().signal,
  paths,
});

const backend = (
  mode = "ready",
  calls: string[][] = [],
  extraEnv: Record<string, string> = {},
) =>
  new WindowsDeskBackend({
    start: fakeStarter(mode, calls, extraEnv),
    shell: posixShell,
    env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
  });

/** Runs an action that must succeed with nothing to return. */
async function succeeds(
  desk: WindowsDeskBackend,
  action: DeskAction,
): Promise<void> {
  expect(await desk.act(action, context())).toEqual({ ok: true });
}

describe("WindowsDeskBackend", () => {
  test("is a windows desk with the desktop actions and no browser ones", () => {
    const desk = new WindowsDeskBackend();
    expect(desk.kind).toBe("windows");
    expect(desk.actions).toEqual(WINDOWS_ACTIONS);
    expect(desk.actions).not.toContain("navigate");
    expect(desk.actions).not.toContain("secret_fill");
  });

  test("builds the PowerShell command from SystemRoot, or uses the configured one", () => {
    const desk = new WindowsDeskBackend({ env: { SystemRoot: "D:\\Win" } });
    const command = desk.helperCommand;
    expect(command[0]).toBe(
      "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(command).toContain("-NoProfile");
    expect(command.at(-1)).toEndWith("desk_windows_helper.ps1");
    const custom = new WindowsDeskBackend({
      powershell: "E:\\ps\\powershell.exe",
    });
    expect(custom.helperCommand[0]).toBe("E:\\ps\\powershell.exe");
    expect(
      new WindowsDeskBackend({ helperCommand: ["x", "y"] }).helperCommand,
    ).toEqual(["x", "y"]);
  });

  test("starts the helper once with the filtered environment", async () => {
    let seenEnv: Record<string, string> = {};
    const start: HelperStarter = (options) => {
      seenEnv = options.env;
      return fakeStarter()(options);
    };
    const desk = new WindowsDeskBackend({
      start,
      env: {
        SystemRoot: "C:\\Windows",
        NPM_TOKEN: "secret",
        PATH: process.env.PATH ?? "",
      },
      startTimeoutMs: 5_000,
      abortGraceMs: 100,
    });
    const info = await desk.connect();
    expect(info.uia).toBe(true);
    expect(seenEnv["NPM_TOKEN"]).toBeUndefined();
    expect(seenEnv["SystemRoot"]).toBe("C:\\Windows");
    expect(await desk.connect()).toBe(info);
    await desk.close();
  });

  test("screenshot returns the PNG, with a warning when nothing could be masked", async () => {
    const desk = backend();
    const shot = await desk.act({ type: "screenshot" }, context());
    expect(shot.ok).toBe(true);
    expect(Array.from(shot.screenshotPng!.slice(0, 4))).toEqual([
      137, 80, 78, 71,
    ]);
    expect(shot.text).toBeUndefined();
    await desk.close();

    const plain = backend("no-uia");
    const unmasked = await plain.act({ type: "screenshot" }, context());
    expect(unmasked.ok).toBe(true);
    expect(unmasked.text).toBe(UNMASKED_WARNING);
    await plain.close();

    const empty = backend("ready", [], { FAKE_EMPTY_PNG: "1" });
    expect(await empty.act({ type: "screenshot" }, context())).toEqual({
      ok: false,
      error: { code: "DESK_OFFLINE", message: "the screenshot was empty" },
    });
    await empty.close();
  });

  test("snapshot returns the tree and its text", async () => {
    const desk = backend();
    const result = await desk.act({ type: "snapshot" }, context());
    expect(result.ok).toBe(true);
    expect(result.text).toBe("OK");
    expect(result.snapshot).toMatchObject({
      elements: [{ ref: "e1", role: "button", name: "OK" }],
    });
    await desk.close();
  });

  test("input actions reach the helper with their arguments", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args = {}, signal) => {
        requests.push({ op, ...args });
        return original(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    await succeeds(desk, {
      type: "click",
      target: { by: "ref", ref: "e3" },
    });
    await succeeds(desk, {
      type: "click",
      target: { by: "point", x: 10, y: 20 },
      button: "right",
      count: 2,
    });
    await succeeds(desk, {
      type: "type",
      text: "a\r\nb",
      target: { by: "window", app: "notepad" },
    });
    await succeeds(desk, { type: "type", text: "plain" });
    await succeeds(desk, { type: "key", keys: ["Control+a", "Enter"] });
    await succeeds(desk, { type: "scroll", dx: 0, dy: 250 });
    await succeeds(desk, {
      type: "scroll",
      dx: -100,
      dy: 0,
      target: { by: "window", app: "notepad", title: "Untitled" },
    });
    expect(requests).toEqual([
      {
        op: "click",
        target: { by: "ref", ref: "e3" },
        button: "left",
        count: 1,
      },
      {
        op: "click",
        target: { by: "point", x: 10, y: 20 },
        button: "right",
        count: 2,
      },
      {
        op: "type",
        text: "a\nb",
        target: { by: "window", app: "notepad" },
      },
      { op: "type", text: "plain" },
      {
        op: "key",
        combos: [
          [
            { vk: 0xa2, ext: false },
            { vk: 0x41, ext: false },
          ],
          [{ vk: 0x0d, ext: false }],
        ],
      },
      { op: "scroll", notchesX: 0, notchesY: 3 },
      {
        op: "scroll",
        notchesX: -1,
        notchesY: 0,
        target: { by: "window", app: "notepad", title: "Untitled" },
      },
    ]);
    await desk.close();
  });

  test("focus_window returns the window title", async () => {
    const desk = backend();
    expect(
      await desk.act(
        { type: "focus_window", app: "notepad", title: "Untitled" },
        context(),
      ),
    ).toEqual({ ok: true, text: "notepad window" });
    await desk.close();
  });

  test("bad keys and text are refused before the helper starts", async () => {
    const calls: string[][] = [];
    const desk = backend("ready", calls);
    const key = await desk.act({ type: "key", keys: ["Hyper+x"] }, context());
    expect(key.error?.code).toBe("TARGET_NOT_FOUND");
    const typed = await desk.act({ type: "type", text: "a\u0000" }, context());
    expect(typed.error?.code).toBe("TARGET_NOT_FOUND");
    expect(calls).toHaveLength(0);
    await desk.close();
  });

  test("helper refusals keep their code", async () => {
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (_op, args, signal) => original("fail", args, signal);
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const result = await desk.act(
      { type: "click", target: { by: "ref", ref: "e9" } },
      context(),
    );
    expect(result.error?.code).toBe("TARGET_NOT_FOUND");
    await desk.close();
  });

  test("a helper that cannot start is DESK_OFFLINE, and is retried on the next action", async () => {
    let attempts = 0;
    const start: HelperStarter = (options) => {
      attempts++;
      return fakeStarter(attempts === 1 ? "fatal" : "ready")(options);
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const first = await desk.act({ type: "snapshot" }, context());
    expect(first).toEqual({
      ok: false,
      error: { code: "DESK_OFFLINE", message: "no interactive desktop" },
    });
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    expect(attempts).toBe(2);
    await desk.close();
  });

  test("a helper that died is restarted on the next action", async () => {
    const calls: string[][] = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter("ready", calls)(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args, signal) =>
        original(
          calls.length === 1 && op === "click" ? "die" : op,
          args,
          signal,
        );
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const died = await desk.act(
      { type: "click", target: { by: "point", x: 1, y: 1 } },
      context(),
    );
    expect(died.error?.code).toBe("DESK_OFFLINE");
    await Bun.sleep(50);
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    expect(calls).toHaveLength(2);
    await desk.close();
  });

  test("an unexpected error is reported as DESK_OFFLINE", async () => {
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      helper.request = () => Promise.reject(new Error("kaput"));
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    expect(await desk.act({ type: "snapshot" }, context())).toEqual({
      ok: false,
      error: { code: "DESK_OFFLINE", message: "kaput" },
    });
    const odd = new WindowsDeskBackend({
      start: () => Promise.reject("plain string"),
      env: {},
    });
    expect((await odd.act({ type: "snapshot" }, context())).error).toEqual({
      code: "DESK_OFFLINE",
      message: "plain string",
    });
    await desk.close();
    await odd.close();
  });

  test("an action this desk does not have is refused", async () => {
    const desk = backend();
    const result: DeskBackendResult = await desk.act(
      { type: "navigate", url: "https://example.com" },
      context(),
    );
    expect(result.error?.code).toBe("DESK_OFFLINE");
    expect(result.error?.message).toContain("cannot navigate");
    await desk.close();
  });

  test("files and shell use the confined paths", async () => {
    const folder = tempDir();
    writeFileSync(join(folder, "in.txt"), "data");
    const desk = backend();
    expect(
      await desk.act(
        { type: "read_file", path: "in.txt", maxBytes: 100 },
        context({ path: join(folder, "in.txt") }),
      ),
    ).toEqual({ ok: true, text: "data" });
    expect(
      (
        await desk.act(
          { type: "write_file", path: "out.txt", content: "x" },
          context({ path: join(folder, "out.txt") }),
        )
      ).ok,
    ).toBe(true);
    const shell = await desk.act(
      { type: "shell", command: "cat out.txt", timeoutMs: 5_000 },
      context({ cwd: folder }),
    );
    expect(shell).toEqual({ ok: true, text: "exit 0\nx" });
    await desk.close();
  });

  test("after close every action is refused and a late start is stopped", async () => {
    const desk = backend();
    await desk.act({ type: "snapshot" }, context());
    await desk.close();
    await desk.close();
    expect(await desk.act({ type: "snapshot" }, context())).toEqual({
      ok: false,
      error: { code: "DESK_OFFLINE", message: "the Windows desk is stopped" },
    });
    expect(await desk.connect().catch((e: unknown) => e)).toBeInstanceOf(
      WindowsUnavailableError,
    );

    // close() while the helper is still starting.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started: WindowsHelper | null = null;
    const slow = new WindowsDeskBackend({
      start: async (options) => {
        await gate;
        started = await fakeStarter()(options);
        return started;
      },
      env: {},
    });
    const pending = slow.act({ type: "snapshot" }, context());
    await Bun.sleep(10);
    const closing = slow.close();
    release();
    await closing;
    expect((await pending).error?.code).toBe("DESK_OFFLINE");
    expect(started).not.toBeNull();
    expect(started!.alive).toBe(false);

    // close() while a start fails.
    const failing = new WindowsDeskBackend({
      start: () => Promise.reject(new Error("no")),
      env: {},
    });
    const failed = failing.act({ type: "snapshot" }, context());
    await failing.close();
    expect((await failed).ok).toBe(false);
  });

  test("works behind the SDK desk guard", async () => {
    const folder = tempDir();
    const desk = backend();
    const guard = createDeskGuard(desk, { workspaceFolder: folder });
    const base = { deskId: "d", timeoutMs: 5_000 };
    const shot = await guard.act({
      ...base,
      fencingToken: "1",
      idempotencyKey: "a",
      action: { type: "screenshot" },
    });
    expect(shot.ok).toBe(true);
    expect(shot.provenance).toBe("UNTRUSTED");
    const outside = await guard.act({
      ...base,
      fencingToken: "1",
      idempotencyKey: "b",
      action: { type: "read_file", path: "../../etc/passwd", maxBytes: 10 },
    });
    expect(outside.error?.code).toBe("OUTSIDE_WORKSPACE_FOLDER");
    const stale = await guard.act({
      ...base,
      fencingToken: "0",
      idempotencyKey: "c",
      action: { type: "snapshot" },
    });
    expect(stale.error?.code).toBe("STALE_FENCING_TOKEN");
    const browser = await guard.act({
      ...base,
      fencingToken: "2",
      idempotencyKey: "d",
      action: { type: "navigate", url: "https://example.com" },
    });
    expect(browser.error?.code).toBe("DESK_OFFLINE");
    await desk.close();
  });

  test("activeApp names the app in front, or null when there is none", async () => {
    const desk = backend();
    const signal = new AbortController().signal;
    expect(await desk.activeApp(signal)).toEqual({
      name: "notepad",
      bundleId: "notepad.exe",
    });
    await desk.close();
    for (const [active, expected] of [
      ["none", null],
      ["nameless", null],
      ["noexe", { name: "notepad" }],
    ] as const) {
      const other = backend("ready", [], { FAKE_ACTIVE: active });
      expect(await other.activeApp(signal)).toEqual(expected);
      await other.close();
    }
  });

  test("activeApp throws when the helper cannot tell", async () => {
    const desk = backend("fatal");
    await expect(desk.activeApp(new AbortController().signal)).rejects.toThrow(
      "no interactive desktop",
    );
    await desk.close();
  });

  test("showIndicator sends the state, hides it with null, and shows it again after a restart", async () => {
    const sent: unknown[] = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "indicator") sent.push(args?.["state"]);
        return original(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const state = {
      stewardId: "s1",
      stewardName: "Ops Steward",
      since: "2026-12-03T10:00:00.000Z",
    };
    desk.showIndicator({
      stewardId: "workflow:inv",
      stewardName: "FluidGrids workflow Invoices",
      since: "now",
      holderKind: "workflow",
    });
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([
      {
        stewardName: "FluidGrids workflow Invoices",
        since: "now",
        holderKind: "workflow",
      },
    ]);
    desk.showIndicator(state);
    await Bun.sleep(100);
    expect(sent).toEqual([
      { stewardName: "Ops Steward", since: "2026-12-03T10:00:00.000Z" },
    ]);
    // The helper dies; the restarted one shows the indicator again.
    const died = await desk.act(
      { type: "click", target: { by: "point", x: 1, y: 1 } },
      context(),
    );
    expect(died.ok).toBe(true);
    (desk as unknown as { helper: WindowsHelper }).helper.kill();
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    await Bun.sleep(50);
    expect(starts).toBe(2);
    expect(sent).toHaveLength(2);
    desk.showIndicator(null);
    await Bun.sleep(100);
    expect(sent.at(-1)).toBeNull();
    await desk.close();
    // After close nothing is sent, and nothing throws.
    desk.showIndicator(state);
    await Bun.sleep(20);
    expect(sent).toHaveLength(3);
  });

  test("showIndicator does not throw when the helper cannot start", async () => {
    const desk = backend("fatal");
    desk.showIndicator({ stewardId: "s", stewardName: "S", since: "now" });
    desk.showViewing({ since: "now", viewers: ["person"] });
    await Bun.sleep(100);
    await desk.close();
  });

  test("showViewing transitions idle -> viewing -> idle, sanitizes viewers, and replays on restart", async () => {
    const sent: Array<[string, unknown]> = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "indicator" || op === "viewing") {
          sent.push([op, args?.["state"]]);
        }
        return original(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    // Idle -> viewing (deduplicates and filters unknown viewer strings).
    desk.showViewing({
      since: "2026-12-07T19:00:00.000Z",
      viewers: [
        "person",
        "steward",
        "person",
        "secret@corp",
      ] as unknown as Array<"workflow" | "steward" | "person">,
    });
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([
      [
        "viewing",
        {
          since: "2026-12-07T19:00:00.000Z",
          viewers: ["person", "steward"],
        },
      ],
    ]);
    // Helper dies while viewing is active: restarts automatically and replays viewing.
    (desk as unknown as { helper: WindowsHelper }).helper.kill();
    await Bun.sleep(150);
    expect(starts).toBe(2);
    expect(sent.splice(0)).toEqual([
      [
        "viewing",
        {
          since: "2026-12-07T19:00:00.000Z",
          viewers: ["person", "steward"],
        },
      ],
    ]);
    // Concurrent control + viewing: both states sent and replayed together.
    desk.showIndicator({
      stewardId: "workflow:inv",
      stewardName: "FluidGrids workflow Invoices",
      since: "2026-12-07T19:01:00.000Z",
      holderKind: "workflow",
    });
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([
      [
        "indicator",
        {
          stewardName: "FluidGrids workflow Invoices",
          since: "2026-12-07T19:01:00.000Z",
          holderKind: "workflow",
        },
      ],
    ]);
    // Force another restart (bump past RESTART_EVERY_MS by triggering next action).
    (desk as unknown as { helper: WindowsHelper }).helper.kill();
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    await Bun.sleep(100);
    expect(starts).toBe(3);
    expect(sent).toContainEqual([
      "indicator",
      {
        stewardName: "FluidGrids workflow Invoices",
        since: "2026-12-07T19:01:00.000Z",
        holderKind: "workflow",
      },
    ]);
    expect(sent).toContainEqual([
      "viewing",
      {
        since: "2026-12-07T19:00:00.000Z",
        viewers: ["person", "steward"],
      },
    ]);
    sent.length = 0;
    // Stopping viewing clears viewing while leaving control active.
    desk.showViewing(null);
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([["viewing", null]]);
    // Stopping control returns to idle.
    desk.showIndicator(null);
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([["indicator", null]]);
    await desk.close();
    // After close, showViewing does nothing and never throws.
    desk.showViewing({ since: "now", viewers: ["person"] });
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
  });

  test("helper events reach onEvent; other lines are ignored", async () => {
    const events: HelperEvent[] = [];
    const desk = new WindowsDeskBackend({
      start: fakeStarter(),
      env: {},
      onEvent: (event) => void events.push(event),
    });
    const helper = await (
      desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
    ).ensureHelper();
    await helper.request("events");
    expect(events).toEqual([
      { event: "kill", source: "hotkey" },
      { event: "kill", source: "tray" },
      { event: "kill", source: "hotkey" },
      { event: "notice", message: "the kill hotkey is taken" },
    ]);
    await desk.close();
  });

  test("onUserInput turns the helper's input watch on and off and gets only input events", async () => {
    const watch: unknown[] = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "watch_input") watch.push(args?.["on"]);
        return original(op, args, signal);
      };
      return helper;
    };
    const events: HelperEvent[] = [];
    const desk = new WindowsDeskBackend({
      start,
      env: {},
      onEvent: (event) => void events.push(event),
    });
    const inputs: string[] = [];
    const other: string[] = [];
    const stop = desk.onUserInput((input) => void inputs.push(input.kind));
    const stopOther = desk.onUserInput(() => {
      other.push("x");
      throw new Error("a listener that fails");
    });
    await Bun.sleep(100);
    // Watching starts once, for the first listener.
    expect(watch).toEqual([true]);
    const helper = await (
      desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
    ).ensureHelper();
    await helper.request("events");
    expect(inputs).toEqual(["pointer", "keyboard"]);
    expect(other).toHaveLength(2);
    // Input never reaches onEvent (the kill switch path).
    expect(events.some((e) => e.event === "input")).toBe(false);
    expect(events.filter((e) => e.event === "kill")).toHaveLength(3);

    // The helper dies; the restarted one watches again.
    helper.kill();
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    await Bun.sleep(50);
    expect(starts).toBe(2);
    expect(watch).toEqual([true, true]);

    stop();
    stop(); // twice is harmless
    await Bun.sleep(50);
    expect(watch).toEqual([true, true]);
    stopOther();
    await Bun.sleep(100);
    expect(watch).toEqual([true, true, false]);
    await desk.close();
    // After close nothing is sent, and nothing throws.
    desk.onUserInput(() => undefined)();
    await Bun.sleep(20);
    expect(watch).toEqual([true, true, false]);
  });

  test("a watch that cannot start is a notice, so the person can see it", async () => {
    const events: HelperEvent[] = [];
    const desk = new WindowsDeskBackend({
      start: fakeStarter("fatal"),
      env: {},
      onEvent: (event) => void events.push(event),
    });
    const stop = desk.onUserInput(() => undefined);
    await Bun.sleep(150);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "notice" });
    stop(); // turning it off fails quietly
    await Bun.sleep(150);
    expect(events).toHaveLength(1);
    await desk.close();
  });

  test("onUserInput does not throw when the helper cannot start", async () => {
    const desk = backend("fatal");
    const stop = desk.onUserInput(() => undefined);
    await Bun.sleep(100);
    stop();
    await desk.close();
  });

  test("parseHelperEvent reads kill, notice and input lines only", () => {
    expect(parseHelperEvent({ event: "kill", source: "tray" })).toEqual({
      event: "kill",
      source: "tray",
    });
    expect(
      parseHelperEvent({ event: "notice", message: "x".repeat(600) }),
    ).toEqual({ event: "notice", message: "x".repeat(500) });
    expect(parseHelperEvent({ event: "notice", message: 3 })).toBeNull();
    expect(parseHelperEvent({ event: "input", kind: "keyboard" })).toEqual({
      event: "input",
      kind: "keyboard",
    });
    expect(parseHelperEvent({ event: "input", kind: "touch" })).toBeNull();
    expect(parseHelperEvent({ id: 1, ok: true })).toBeNull();
  });
});

describe("an aborted input action stops at once (S-16567)", () => {
  test("the helper is stopped right away instead of after the grace period", async () => {
    let starts = 0;
    const desk = new WindowsDeskBackend({
      env: {},
      abortGraceMs: 10_000,
      start: (options) => {
        starts++;
        return fakeStarter("ready", [], { FAKE_HANG_INPUT: "1" })(options);
      },
    });
    const helper = await (
      desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
    ).ensureHelper();
    const abort = new AbortController();
    const typing = desk.act(
      { type: "type", text: "a long text" },
      { deskId: "d", signal: abort.signal, paths: {} },
    );
    await Bun.sleep(50);
    const aborted = Date.now();
    abort.abort();
    expect((await typing).ok).toBe(false);
    expect(Date.now() - aborted).toBeLessThan(500);
    expect(helper.alive).toBe(false);
    await Bun.sleep(100);
    expect(starts).toBe(1); // nothing was showing: no restart until the next action
    expect((await desk.act({ type: "snapshot" }, context())).ok).toBe(true);
    expect(starts).toBe(2);
    await desk.close();
  });

  test("a non-input request keeps the grace period", async () => {
    const desk = new WindowsDeskBackend({
      env: {},
      abortGraceMs: 10_000,
      start: fakeStarter(),
    });
    const helper = await (
      desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
    ).ensureHelper();
    const abort = new AbortController();
    const hung = helper
      .request("hang", {}, abort.signal)
      .catch((e: unknown) => e);
    abort.abort();
    expect(await hung).toBeInstanceOf(Error);
    await Bun.sleep(100);
    expect(helper.alive).toBe(true);
    await desk.close();
  });

  test("while someone watches the person's input, a helper that exits is restarted at once, at most every 5 s", async () => {
    const watch: unknown[] = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "watch_input") watch.push(args?.["on"]);
        return original(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const stop = desk.onUserInput(() => undefined);
    await Bun.sleep(100);
    const ensure = () =>
      (
        desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
      ).ensureHelper();
    await (await ensure()).request("die").catch(() => undefined);
    await Bun.sleep(200);
    expect(starts).toBe(2);
    expect(watch).toEqual([true, true]);
    await (await ensure()).request("die").catch(() => undefined);
    await Bun.sleep(200);
    expect(starts).toBe(2);
    stop();
    await desk.close();
  });
});

describe("reliable long typing and queue draining (BOFF-18657)", () => {
  test("delivers 3,500+ char payloads verbatim over the helper pipe in v2 and v3", async () => {
    const received: string[] = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const original = helper.request.bind(helper);
      helper.request = (op, args = {}, signal) => {
        if (op === "type" && typeof args["text"] === "string") {
          received.push(args["text"]);
        }
        return original(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const longText = Array.from(
      { length: 70 },
      (_, i) =>
        `[${String(i).padStart(2, "0")}:abcdefghijklmnopqrstuvwxyz0123456789-é—END!]`,
    ).join("\n");
    expect(longText.length).toBeGreaterThan(3_000);

    expect(await desk.act({ type: "type", text: longText }, context())).toEqual(
      { ok: true },
    );
    expect(
      await desk.act(
        {
          type: "type",
          text: longText,
          expectedWindow: { app: "notepad.exe", processName: "notepad" },
        },
        context(),
      ),
    ).toEqual({ ok: true });
    expect(received).toEqual([longText, longText]);
    await desk.close();
  });

  test("surfaces SendInput short counts and unresponsive drain timeouts as explicit errors", async () => {
    const shortDesk = backend("ready", [], { FAKE_TYPE_SHORT_SEND: "1" });
    const v2Short = await shortDesk.act(
      { type: "type", text: "a".repeat(3_500) },
      context(),
    );
    expect(v2Short.ok).toBe(false);
    expect(v2Short.error?.code).toBe("DESK_OFFLINE");
    expect(v2Short.error?.message).toContain("12 of 32");

    const v3Short = await shortDesk.act(
      {
        type: "type",
        text: "bound",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      },
      context(),
    );
    expect(v3Short.ok).toBe(false);
    expect(v3Short.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(v3Short.error?.detail).toEqual({ reason: "input_blocked" });
    await shortDesk.close();

    const hungDesk = backend("ready", [], { FAKE_TYPE_HUNG: "1" });
    const v2Hung = await hungDesk.act(
      { type: "type", text: "a".repeat(3_500) },
      context(),
    );
    expect(v2Hung.ok).toBe(false);
    expect(v2Hung.error?.code).toBe("DESK_OFFLINE");
    expect(v2Hung.error?.message).toContain("stopped responding");

    const v3Hung = await hungDesk.act(
      {
        type: "type",
        text: "bound",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      },
      context(),
    );
    expect(v3Hung.ok).toBe(false);
    expect(v3Hung.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(v3Hung.error?.detail).toEqual({ reason: "target_unresponsive" });
    await hungDesk.close();
  });

  test("DeskWindowsHelper.cs enforces conservative chunking, SendInput count check, WM_NULL drain and kill-switch guards", () => {
    const helperCs = readFileSync(
      join(import.meta.dir, "..", "..", "helper", "DeskWindowsHelper.cs"),
      "utf8",
    );
    const chunkMatch = /private const int TypeChunk\s*=\s*(\d+);/.exec(
      helperCs,
    );
    expect(chunkMatch).not.toBeNull();
    const typeChunk = Number(chunkMatch![1]);
    expect(typeChunk).toBeGreaterThanOrEqual(8);
    expect(typeChunk).toBeLessThanOrEqual(32);

    expect(helperCs).toContain("Native.SetLastError(0)");
    expect(helperCs).toContain("SendMessageTimeoutW");
    expect(helperCs).toContain("WM_NULL");
    expect(helperCs).toContain("WM_GETTEXTLENGTH");
    expect(helperCs).toContain("SMTO_ABORTIFHUNG");
    expect(helperCs).toContain("IsTextEditWindow");
    expect(helperCs).toContain("DrainTypedInputQueue");
    expect(helperCs).toContain("if (sent != (uint)batch.Length)");
    expect(helperCs).toContain("InputHooks.RevocationEpoch != startEpoch");
    expect(helperCs).toContain("char.IsHighSurrogate");
  });
});
