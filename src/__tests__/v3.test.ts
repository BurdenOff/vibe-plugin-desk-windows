/**
 * Desk contract v3 on the Windows desk (BOFF-18560), against the fake helper
 * (fixtures/fake-helper.ts, `handleV3`). The real helper runs the same
 * requests on windows-latest in windows.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";

import {
  createDeskGuard,
  type DeskAction,
  type DeskBackendResult,
  type DeskSelectorTarget,
  type DeskTarget,
  DESK_CONTRACT_VERSION,
} from "@vibecontrols/plugin-sdk/desk";
import {
  guardContractSubject,
  runDeskContractSuite,
} from "@vibecontrols/plugin-sdk/desk/testing";

import {
  type HelperStarter,
  WINDOWS_ACTIONS,
  WINDOWS_V2_ACTIONS,
  WindowsDeskBackend,
} from "../backend.js";
import { isV3Request, parseOpenApps } from "../v3.js";
import { fakeStarter, posixShell, tempDir } from "./helpers.js";

const context = () => ({
  deskId: "d",
  signal: new AbortController().signal,
  paths: {},
});

const selector = (
  path: DeskSelectorTarget["path"],
  extra: Partial<DeskSelectorTarget> = {},
): DeskSelectorTarget => ({
  by: "selector",
  app: "notepad.exe",
  path,
  platform: "uia",
  ...extra,
});

const OK_BUTTON = selector([{ role: "Button", automationId: "okButton" }]);
const MISSING = selector([{ role: "Button", automationId: "nope" }]);
const NAME_BOX = selector([{ role: "Edit", automationId: "nameBox" }]);

function desk(
  extraEnv: Record<string, string> = {},
  options: { openApps?: string[]; mode?: string } = {},
): WindowsDeskBackend {
  return new WindowsDeskBackend({
    start: fakeStarter(options.mode ?? "ready", [], extraEnv),
    shell: posixShell,
    env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
    ...(options.openApps ? { openApps: options.openApps } : {}),
  });
}

/** A backend whose helper requests are recorded. */
function recording(
  requests: Array<Record<string, unknown>>,
  openApps?: string[],
) {
  const start: HelperStarter = async (options) => {
    const helper = await fakeStarter()(options);
    const original = helper.request.bind(helper);
    helper.request = (op, args = {}, signal) => {
      requests.push({ op, ...args });
      return original(op, args, signal);
    };
    return helper;
  };
  return new WindowsDeskBackend({
    start,
    env: {},
    ...(openApps ? { openApps } : {}),
  });
}

/** A backend whose every helper request is replaced by `op` with `args`. */
function rerouted(op: string, args: Record<string, unknown>, env = {}) {
  const start: HelperStarter = async (options) => {
    const helper = await fakeStarter("ready", [], env)(options);
    const original = helper.request.bind(helper);
    helper.request = (_op, _args, signal) => original(op, args, signal);
    return helper;
  };
  return new WindowsDeskBackend({ start, env: {} });
}

async function run(
  backend: WindowsDeskBackend,
  action: DeskAction,
): Promise<DeskBackendResult> {
  return backend.act(action, context());
}

describe("the shared desk contract suite (plugin-sdk desk/testing)", () => {
  const backend = desk();
  runDeskContractSuite(
    () =>
      guardContractSubject(backend, {
        workspaceFolder: tempDir(),
        targets: { one: OK_BUTTON, none: MISSING },
      }),
    (name, fn) => test(name, fn, 20_000),
  );
  afterAll(() => backend.close());
});

describe("capabilities and sessions", () => {
  test("reports every action, the target kinds and the uia platform", async () => {
    const backend = desk();
    const caps = backend.capabilities();
    expect(caps.actions).toEqual([...WINDOWS_ACTIONS]);
    expect(caps.targetKinds).toEqual([
      "ref",
      "point",
      "window",
      "selector",
      "text",
    ]);
    expect(caps.selectorPlatforms).toEqual(["uia"]);
    await backend.connect();
    expect(backend.capabilities().selectorPlatforms).toEqual(["uia"]);
    await backend.close();
  });

  test("without UI Automation only point and window targets and window actions are offered", async () => {
    const backend = desk({}, { mode: "no-uia" });
    await backend.connect();
    const caps = backend.capabilities();
    expect(caps.targetKinds).toEqual(["point", "window"]);
    expect(caps.selectorPlatforms).toEqual([]);
    expect(caps.actions).toEqual([
      ...WINDOWS_V2_ACTIONS,
      "list_windows",
      "open_app",
      "close_app",
      "window_state",
    ]);
    expect((await backend.sessions())[0]?.missingPermissions).toEqual([
      "ui-automation",
    ]);
    await backend.close();
    // The answer holds while the helper is down: UI Automation does not come back by itself.
    expect(backend.capabilities().targetKinds).toEqual(["point", "window"]);
  });

  test("sessions reports the one session the agent runs in", async () => {
    const backend = desk();
    expect(await backend.sessions()).toEqual([
      {
        sessionKey: "default",
        kind: "console",
        user: "rpatest",
        interactive: true,
        locked: false,
        width: 1920,
        height: 1080,
        scale: 1.25,
        busy: null,
        missingPermissions: [],
      },
    ]);
    await backend.close();
    const rdp = desk({ FAKE_RDP: "1", FAKE_LOCKED: "1" });
    const [session] = await rdp.sessions();
    expect(session?.kind).toBe("rdp");
    expect(session?.locked).toBe(true);
    await rdp.close();
  });

  test("a malformed session report is an error, not a session", async () => {
    const backend = desk({ FAKE_BAD_SESSION: "1" });
    await expect(backend.sessions()).rejects.toThrow("malformed session");
    await backend.close();
  });
});

describe("v3 targets and actions", () => {
  test("find returns matches with refs and selectors; get reads them by ref", async () => {
    const backend = desk();
    const found = await run(backend, {
      type: "find",
      target: selector([{ role: "button" }]),
      max: 2,
    });
    expect(found.ok).toBe(true);
    expect(found.truncated).toBe(true);
    // The malformed entry the fake adds is dropped.
    expect(found.matches?.map((m) => m.ref)).toEqual(["e1", "e2"]);
    expect(found.matches?.[0]).toMatchObject({
      role: "Button",
      name: "OK",
      automationId: "okButton",
      enabled: true,
      visible: true,
      bounds: { x: 20, y: 40, w: 100, h: 24 },
      selector: { by: "selector", platform: "uia" },
    });
    const name = await run(backend, {
      type: "get",
      target: { by: "ref", ref: "e1" },
      what: "name",
    });
    expect(name).toEqual({ ok: true, value: "OK" });
    const none = await run(backend, { type: "find", target: MISSING });
    expect(none).toEqual({ ok: true, matches: [], truncated: false });
    await backend.close();
  });

  test("get reads value, state, bounds and attributes, never a password", async () => {
    const backend = desk();
    const get = (
      target: DeskTarget,
      what: "value" | "state" | "bounds" | "attributes",
    ) => run(backend, { type: "get", target, what });
    expect(await get(NAME_BOX, "value")).toEqual({ ok: true, value: "abc" });
    expect(
      await get(
        selector([{ role: "Edit", automationId: "secretBox" }]),
        "value",
      ),
    ).toEqual({ ok: true, value: null });
    expect(
      await get(selector([{ role: "CheckBox", name: "Agree" }]), "state"),
    ).toEqual({ ok: true, value: { enabled: "true", checked: "off" } });
    expect(await get(OK_BUTTON, "bounds")).toEqual({
      ok: true,
      value: { x: 20, y: 40, w: 100, h: 24 },
    });
    // Nested values are not strings, so they are left out.
    expect(await get(OK_BUTTON, "attributes")).toEqual({
      ok: true,
      value: { role: "Button" },
    });
    await backend.close();
  });

  test("a target that matches several elements is refused with the candidates", async () => {
    const backend = desk();
    const result = await run(backend, {
      type: "invoke",
      target: selector([{ role: "Button", name: "Dup" }]),
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("TARGET_NOT_FOUND");
    expect(result.error?.detail?.["matches"]).toBe(2);
    expect(result.error?.detail?.["candidates"]).toHaveLength(2);
    const indexed = await run(backend, {
      type: "invoke",
      target: selector([{ role: "Button", name: "Dup", index: 1 }]),
    });
    expect(indexed).toEqual({ ok: true });
    await backend.close();
  });

  test("invoke refuses a disabled element and an element without the pattern", async () => {
    const backend = desk();
    const disabled = await run(backend, {
      type: "invoke",
      target: selector([{ role: "Button", name: "Later" }]),
    });
    expect(disabled.error).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { matches: 0, reason: "disabled" },
    });
    const noPattern = await run(backend, { type: "invoke", target: NAME_BOX });
    expect(noPattern.error).toMatchObject({
      code: "UNSUPPORTED_ON_DESK",
      detail: { reason: "no_pattern", pattern: "Invoke" },
    });
    await backend.close();
  });

  test("set_value, toggle, select and expand go to the helper with their arguments", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests);
    expect(
      await run(backend, { type: "set_value", target: NAME_BOX, value: "xyz" }),
    ).toEqual({ ok: true });
    expect(
      await run(backend, { type: "get", target: NAME_BOX, what: "text" }),
    ).toEqual({
      ok: true,
      value: "xyz",
    });
    const agree = selector([{ role: "CheckBox", name: "Agree" }]);
    expect(await run(backend, { type: "toggle", target: agree })).toEqual({
      ok: true,
      value: "on",
    });
    expect(
      await run(backend, { type: "toggle", target: agree, state: "off" }),
    ).toEqual({ ok: true, value: "off" });
    const size = selector([{ role: "ComboBox", name: "Size" }]);
    expect(
      await run(backend, { type: "select", target: size, item: "Large" }),
    ).toEqual({
      ok: true,
    });
    expect(
      (await run(backend, { type: "select", target: size, item: "Huge" }))
        .error,
    ).toMatchObject({
      code: "TARGET_NOT_FOUND",
      detail: { matches: 0, item: "Huge" },
    });
    expect(
      await run(backend, {
        type: "expand",
        target: selector([{ role: "TreeItem" }]),
        state: "collapsed",
      }),
    ).toEqual({ ok: true });
    expect(requests.map((r) => r["op"])).toEqual([
      "set_value",
      "get",
      "toggle",
      "toggle",
      "select",
      "select",
      "expand",
    ]);
    expect(requests.every((r) => r["v3"] === true)).toBe(true);
    expect(requests[0]).toMatchObject({ value: "xyz", target: NAME_BOX });
    expect(requests[3]).toMatchObject({ state: "off" });
    expect(requests[4]).toMatchObject({ item: "Large" });
    expect(requests[6]).toMatchObject({ state: "collapsed" });
    await backend.close();
  });

  test("set_value never fills a password field", async () => {
    const backend = desk();
    const result = await run(backend, {
      type: "set_value",
      target: selector([{ role: "Edit", automationId: "secretBox" }]),
      value: "hunter2",
    });
    expect(result.error).toMatchObject({
      code: "UNSUPPORTED_ON_DESK",
      detail: { reason: "password_field" },
    });
    await backend.close();
  });

  test("text targets resolve by name; OCR, image and other selector platforms are refused here", async () => {
    const backend = desk();
    expect(
      await run(backend, {
        type: "invoke",
        target: { by: "text", text: "OK" },
      }),
    ).toEqual({ ok: true });
    const ocr = await run(backend, {
      type: "invoke",
      target: { by: "text", text: "OK", source: "ocr" },
    });
    expect(ocr.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const image = await run(backend, {
      type: "find",
      target: { by: "image", pngBase64: "iVBORw0KGgo=" },
    });
    expect(image.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const css = await run(backend, {
      type: "find",
      target: { by: "selector", path: [{ role: "button" }], platform: "css" },
    });
    expect(css.error?.message).toContain("only uia selectors");
    await backend.close();
  });

  test("an invalid v3 action is refused before the helper is asked", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests);
    const result = await run(backend, {
      type: "find",
      target: selector([]),
    });
    expect(result.error?.code).toBe("UNSUPPORTED_ON_DESK");
    expect(result.error?.message).toStartWith("invalid action:");
    expect(requests).toEqual([]);
    await backend.close();
  });

  test("list_windows, window_state, open_app and close_app", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests);
    const listed = await run(backend, { type: "list_windows" });
    // The malformed window the fake adds is dropped.
    expect(listed.windows).toEqual([
      {
        app: "notepad.exe",
        title: "Untitled - Notepad",
        processName: "notepad",
        pid: 4242,
        bounds: { x: 10, y: 10, w: 800, h: 600 },
        state: "normal",
        focused: true,
      },
    ]);
    expect(
      (await run(backend, { type: "list_windows", app: "calc" })).windows,
    ).toEqual([]);
    const maximized = await run(backend, {
      type: "window_state",
      app: "notepad",
      title: "Untitled",
      state: "maximized",
    });
    expect(maximized.windows?.[0]?.state).toBe("maximized");
    const opened = await run(backend, {
      type: "open_app",
      app: "notepad",
      waitForTitle: "Notepad",
    });
    expect(opened.windows).toHaveLength(1);
    const withArgs = await run(backend, {
      type: "open_app",
      app: "notepad",
      args: ["C:\\notes\\a b.txt"],
    });
    expect(withArgs.error).toMatchObject({
      code: "SHELL_NOT_ALLOWED",
      detail: { reason: "arguments_need_open_apps" },
    });
    expect(
      await run(backend, { type: "close_app", app: "notepad", title: "x" }),
    ).toEqual({
      ok: true,
      text: "closed 1 window(s)",
    });
    expect(requests.find((r) => r["op"] === "open_app")).toEqual({
      op: "open_app",
      app: "notepad",
      waitForTitle: "Notepad",
      allowArgs: false,
      v3: true,
    });
    expect(requests.find((r) => r["op"] === "close_app")).toMatchObject({
      title: "x",
    });
    expect(requests.find((r) => r["op"] === "window_state")).toMatchObject({
      title: "Untitled",
      state: "maximized",
    });
    await backend.close();
  });

  test("open_app refuses command runners and, with a local list, apps not on it", async () => {
    const backend = desk({}, { openApps: ["notepad"] });
    const allowed = await run(backend, {
      type: "open_app",
      app: "notepad.EXE",
    });
    expect(allowed.ok).toBe(true);
    const other = await run(backend, { type: "open_app", app: "calc.exe" });
    expect(other.error).toEqual({
      code: "LOCAL_CONSENT_OFF",
      message: "app 'calc.exe' is not on the allow list",
    });
    await backend.close();
    const open = desk();
    const shell = await run(open, { type: "open_app", app: "cmd.exe" });
    expect(shell.error).toMatchObject({
      code: "SHELL_NOT_ALLOWED",
      detail: { reason: "command_runner" },
    });
    await open.close();
  });

  test("only an app on the local open-apps list takes arguments", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests, ["notepad"]);
    expect(
      (await run(backend, { type: "open_app", app: "Notepad", args: ["/A"] }))
        .ok,
    ).toBe(true);
    expect(requests[0]).toMatchObject({ allowArgs: true, args: ["/A"] });
    await backend.close();
  });

  test("open_app keeps looking for a slow window in short helper requests", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter("ready", [], { FAKE_SLOW_WINDOW: "1" })(
        options,
      );
      const original = helper.request.bind(helper);
      helper.request = (op, args = {}, signal) => {
        requests.push({ op, ...args });
        return original(op, args, signal);
      };
      return helper;
    };
    const backend = new WindowsDeskBackend({ start, env: {} });
    const opened = await run(backend, {
      type: "open_app",
      app: "notepad",
      waitForTitle: "Notepad",
    });
    expect(opened.windows).toHaveLength(1);
    expect(requests.map((r) => r["op"])).toEqual([
      "open_app",
      "launch_windows",
      "launch_windows",
    ]);
    expect(requests[1]).toEqual({
      op: "launch_windows",
      launchId: "l1",
      waitForTitle: "Notepad",
      v3: true,
    });
    await backend.close();
  });

  test("open_app without a window is TIMEOUT with waitForTitle, and an empty list without", async () => {
    const backend = desk({ FAKE_NO_WINDOW: "1" });
    const original = Date.now;
    // Jump the clock past the wait after the first look, so the test is quick.
    let calls = 0;
    Date.now = () => original() + (calls++ > 1 ? 60_000 : 0);
    try {
      const plain = await run(backend, { type: "open_app", app: "notepad" });
      expect(plain).toEqual({ ok: true, windows: [] });
      calls = 0;
      const titled = await run(backend, {
        type: "open_app",
        app: "notepad",
        waitForTitle: "Notes",
      });
      expect(titled.error?.code).toBe("TIMEOUT");
    } finally {
      Date.now = original;
    }
    const aborted = new AbortController();
    aborted.abort();
    const stopped = await backend.act(
      { type: "open_app", app: "notepad", waitForTitle: "Notes" },
      { deskId: "d", signal: aborted.signal, paths: {} },
    );
    expect(stopped.ok).toBe(false);
    await backend.close();
  });

  test("highlight returns the outlined element", async () => {
    const backend = desk();
    const result = await run(backend, {
      type: "highlight",
      target: OK_BUTTON,
      durationMs: 500,
    });
    expect(result.matches).toHaveLength(1);
    expect(result.matches?.[0]?.ref).toBe("e99");
    await backend.close();
  });

  test("snapshot with options answers desk-tree-v1; without options it is unchanged", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests);
    const tree = await run(backend, {
      type: "snapshot",
      maxNodes: 3,
      depth: 4,
      attributes: ["role"],
      scope: { app: "notepad" },
    });
    expect(tree.ok).toBe(true);
    expect(tree.snapshot).toMatchObject({
      format: "desk-tree-v1",
      truncated: true,
      window: { app: "notepad.exe" },
    });
    const snapshot = tree.snapshot as {
      nodes: Array<{
        ref: string;
        depth: number;
        parentRef?: string;
        attributes?: unknown;
      }>;
    };
    // The malformed node the fake adds is dropped; attributes keep strings only.
    expect(snapshot.nodes.map((n) => [n.ref, n.depth, n.parentRef])).toEqual([
      ["w1", 0, undefined],
      ["n1", 1, "w1"],
      ["n2", 2, "n1"],
    ]);
    expect(snapshot.nodes[1]?.attributes).toEqual({ role: "MenuBar" });
    expect(requests[0]).toEqual({
      op: "tree",
      scope: { app: "notepad" },
      depth: 4,
      attributes: ["role"],
      maxNodes: 3,
      v3: true,
    });
    const scoped = await run(backend, {
      type: "snapshot",
      scope: { target: OK_BUTTON },
    });
    expect(scoped.ok).toBe(true);
    expect(requests[1]).toMatchObject({ scope: { target: OK_BUTTON } });
    const plain = await run(backend, { type: "snapshot" });
    expect(plain.snapshot).toMatchObject({ elements: [{ ref: "e1" }] });
    expect(requests[2]).toEqual({ op: "snapshot" });
    await backend.close();
  });

  test("a malformed tree is DESK_OFFLINE", async () => {
    const backend = rerouted("malformed-tree", { v3: true });
    const result = await run(backend, { type: "snapshot", maxNodes: 1 });
    expect(result.error?.code).toBe("DESK_OFFLINE");
    await backend.close();
  });

  test("click, type and scroll take selector targets as v3 requests; v2 targets stay v2", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const backend = recording(requests);
    expect(await run(backend, { type: "click", target: OK_BUTTON })).toEqual({
      ok: true,
    });
    expect(
      await run(backend, { type: "type", target: NAME_BOX, text: "a\r\nb" }),
    ).toEqual({ ok: true });
    expect(
      await run(backend, {
        type: "type",
        target: { by: "text", text: "Name" },
        text: "c",
      }),
    ).toEqual({
      ok: true,
    });
    expect(
      await run(backend, { type: "scroll", target: OK_BUTTON, dx: 0, dy: 120 }),
    ).toEqual({ ok: true });
    expect(
      await run(backend, { type: "click", target: { by: "ref", ref: "e1" } }),
    ).toEqual({ ok: true });
    expect(requests).toEqual([
      { op: "click", target: OK_BUTTON, button: "left", count: 1, v3: true },
      { op: "type", text: "a\nb", target: NAME_BOX, v3: true },
      { op: "type", text: "c", target: { by: "text", text: "Name" }, v3: true },
      { op: "scroll", notchesX: 0, notchesY: 1, target: OK_BUTTON, v3: true },
      {
        op: "click",
        target: { by: "ref", ref: "e1" },
        button: "left",
        count: 1,
      },
    ]);
    const ambiguous = await run(backend, {
      type: "click",
      target: selector([{ role: "Button", name: "Dup" }]),
    });
    expect(ambiguous.error?.detail?.["matches"]).toBe(2);
    await backend.close();
  });
});

describe("version 2 requests keep their codes and shapes", () => {
  test("a locked screen is DESK_UNAVAILABLE for v3 and DESK_OFFLINE for v2", async () => {
    const locked = desk({ FAKE_LOCKED: "1" });
    const v3 = await run(locked, { type: "find", target: OK_BUTTON });
    expect(v3.error).toEqual({
      code: "DESK_UNAVAILABLE",
      message: "the screen is locked",
      detail: { reason: "locked" },
    });
    await locked.close();
    // A v2 request whose helper answer carries a v3 code (it never does, but
    // the backend does not rely on that) is shown as DESK_OFFLINE, no detail.
    const v2 = rerouted(
      "find",
      { v3: true, target: OK_BUTTON },
      { FAKE_LOCKED: "1" },
    );
    expect(
      await run(v2, { type: "click", target: { by: "ref", ref: "e1" } }),
    ).toEqual({
      ok: false,
      error: { code: "DESK_OFFLINE", message: "the screen is locked" },
    });
    await v2.close();
  });

  test("a UAC prompt is UNEXPECTED_WINDOW for v3", async () => {
    const uac = desk({ FAKE_UAC: "1" });
    const result = await run(uac, { type: "invoke", target: OK_BUTTON });
    expect(result.error).toMatchObject({
      code: "UNEXPECTED_WINDOW",
      detail: { reason: "secure_desktop" },
    });
    await uac.close();
  });

  test("TARGET_NOT_FOUND keeps its code but loses detail for v2", async () => {
    const failing = rerouted("get", {
      v3: true,
      target: MISSING,
      what: "name",
    });
    expect(
      await run(failing, { type: "click", target: { by: "ref", ref: "e1" } }),
    ).toEqual({
      ok: false,
      error: {
        code: "TARGET_NOT_FOUND",
        message: "no element matches the target",
      },
    });
    expect(
      (await run(failing, { type: "get", target: MISSING, what: "name" }))
        .error,
    ).toEqual({
      code: "TARGET_NOT_FOUND",
      message: "no element matches the target",
      detail: { matches: 0 },
    });
    await failing.close();
  });

  test("behind the SDK guard a v2 caller of a v3 action sees v2 codes", async () => {
    const backend = desk();
    const guard = createDeskGuard(backend, { workspaceFolder: tempDir() });
    const base = { deskId: "d", fencingToken: "1", timeoutMs: 5_000 };
    const v2 = await guard.act({
      ...base,
      idempotencyKey: "v2",
      action: { type: "invoke", target: NAME_BOX },
    });
    expect(v2.error?.code).toBe("DESK_OFFLINE");
    expect(v2.error?.detail).toBeUndefined();
    const v3 = await guard.act({
      ...base,
      idempotencyKey: "v3",
      action: { type: "invoke", target: NAME_BOX },
      deskContractVersion: DESK_CONTRACT_VERSION,
    });
    expect(v3.error?.code).toBe("UNSUPPORTED_ON_DESK");
    expect(v3.error?.detail).toEqual({
      reason: "no_pattern",
      pattern: "Invoke",
    });
    await backend.close();
  });
});

describe("helpers", () => {
  test("isV3Request tells v3 requests from version 2 ones", () => {
    expect(isV3Request({ type: "find", target: OK_BUTTON })).toBe(true);
    expect(isV3Request({ type: "click", target: OK_BUTTON })).toBe(true);
    expect(
      isV3Request({ type: "click", target: { by: "text", text: "x" } }),
    ).toBe(true);
    expect(
      isV3Request({ type: "click", target: { by: "image", pngBase64: "x" } }),
    ).toBe(true);
    expect(isV3Request({ type: "snapshot", depth: 2 })).toBe(true);
    expect(
      isV3Request({ type: "snapshot", scope: { target: OK_BUTTON } }),
    ).toBe(true);
    expect(isV3Request({ type: "snapshot" })).toBe(false);
    expect(
      isV3Request({ type: "click", target: { by: "ref", ref: "e1" } }),
    ).toBe(false);
    expect(isV3Request({ type: "type", text: "x" })).toBe(false);
    expect(isV3Request({ type: "key", keys: ["Enter"] })).toBe(false);
  });

  test("parseOpenApps reads a comma-separated list of app names", () => {
    expect(parseOpenApps(undefined)).toEqual([]);
    expect(parseOpenApps("")).toEqual([]);
    expect(parseOpenApps(" Notepad.exe, calc ,, ")).toEqual([
      "notepad",
      "calc",
    ]);
    expect(parseOpenApps("x".repeat(300))).toEqual([]);
    expect(
      parseOpenApps(Array.from({ length: 70 }, (_, i) => `a${i}`).join(",")),
    ).toHaveLength(64);
  });
});
