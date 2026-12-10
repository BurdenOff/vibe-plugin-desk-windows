/**
 * BOFF-19528 Stage 2b (Windows): native recorder (`onRecordInput`),
 * click-swallowing picker (`pickPoint`), recording indicator (`showRecording`
 * and `showIndicator` recording mode), `DeskMatch.window`, and atomic
 * `expectedWindow` verification on `type`.
 */
import { describe, expect, test } from "bun:test";

import {
  createDeskGuard,
  type DeskPickPointResult,
  type DeskProviderRecordInput,
  type DeskRecordingState,
  parseDeskProviderCapabilities,
  resolveDeskFieldSecret,
} from "@vibecontrols/plugin-sdk/desk";
import { runDeskRecordContractSuite } from "@vibecontrols/plugin-sdk/desk/testing";

import { type HelperStarter, WindowsDeskBackend } from "../backend.js";
import {
  type HelperEvent,
  parseHelperEvent,
  type WindowsHelper,
} from "../helper.js";
import { createDeskWindowsPlugin } from "../index.js";
import { isV3Request } from "../v3.js";
import {
  fakeHost,
  fakeStarter,
  posixShell,
  profile,
  recordingLogger,
  tempDir,
} from "./helpers.js";

const ctx = (extra: Record<string, unknown> = {}) => ({
  deskId: "d",
  signal: new AbortController().signal,
  paths: {},
  ...extra,
});

function getHelper(desk: WindowsDeskBackend): Promise<WindowsHelper> {
  return (
    desk as unknown as { ensureHelper(): Promise<WindowsHelper> }
  ).ensureHelper();
}

describe("SDK DeskRecordContractSuite (plugin-sdk desk/testing)", () => {
  runDeskRecordContractSuite(
    async () => {
      const desk = new WindowsDeskBackend({
        start: fakeStarter(),
        shell: posixShell,
        env: { PATH: process.env.PATH ?? "", SystemRoot: "C:\\Windows" },
      });
      await desk.connect();
      return {
        backend: desk,
        emitLocalInput: async (event: DeskProviderRecordInput) => {
          const helper = await getHelper(desk);
          await helper.request("emit_record_input", {
            input: event,
            force: true,
          });
        },
        completePick: async (result: DeskPickPointResult | null) => {
          // Wait briefly so pick_point reaches the fake helper before completing.
          await Bun.sleep(25);
          const helper = await getHelper(desk);
          await helper.request("complete_pick", { point: result });
        },
        currentRecordingIndicator: () => desk.recordingIndicator,
        currentIndicator: () => desk.activeIndicator,
      };
    },
    (name, fn) => test(name, fn, 20_000),
  );
});

describe("capabilities flags (BOFF-19528)", () => {
  test("advertises additive own-data capability flags with and without UIA", async () => {
    const desk = new WindowsDeskBackend({ start: fakeStarter(), env: {} });
    const caps = desk.capabilities();
    expect(parseDeskProviderCapabilities(caps)).toMatchObject({
      ok: true,
      value: {
        nativeRecordInput: true,
        nativePickPoint: true,
        recordingIndicator: true,
        enforcesExpectedWindow: true,
      },
    });
    for (const key of [
      "nativeRecordInput",
      "nativePickPoint",
      "recordingIndicator",
      "enforcesExpectedWindow",
    ] as const) {
      const desc = Object.getOwnPropertyDescriptor(caps, key);
      expect(desc?.value).toBe(true);
    }
    await desk.close();

    const noUia = new WindowsDeskBackend({
      start: fakeStarter("no-uia"),
      env: {},
    });
    await noUia.connect();
    const noUiaCaps = noUia.capabilities();
    expect(noUiaCaps.nativeRecordInput).toBe(true);
    expect(noUiaCaps.nativePickPoint).toBe(true);
    expect(noUiaCaps.recordingIndicator).toBe(true);
    expect(noUiaCaps.enforcesExpectedWindow).toBe(true);
    await noUia.close();
  });
});

describe("onRecordInput (BOFF-19528)", () => {
  test("sends record_start/record_stop, filters injected events, preserves IsPassword->secret, and drops malformed frames", async () => {
    const ops: string[] = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "record_start" || op === "record_stop") ops.push(op);
        return orig(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const received: DeskProviderRecordInput[] = [];
    const unsub1 = desk.onRecordInput((ev) => {
      received.push(ev);
    });
    const unsub2 = desk.onRecordInput(() => {
      throw new Error("listener boom");
    });
    await Bun.sleep(100);
    expect(ops).toEqual(["record_start"]);

    const helper = await getHelper(desk);
    // Injected event (LLMHF_INJECTED / LLKHF_INJECTED) must be filtered out.
    await helper.request("emit_record_input", {
      injected: true,
      input: { kind: "pointer", x: 50, y: 60, button: "left", count: 1 },
    });
    // Real local events: pointer, key, text (IsPassword -> secret, plain, unknown), window.
    await helper.request("emit_record_input", {
      input: {
        kind: "pointer",
        x: 120,
        y: 240,
        button: "left",
        count: 2,
        at: "2026-12-09T10:00:00.000Z",
      },
    });
    await helper.request("emit_record_input", {
      input: {
        kind: "key",
        keys: ["ctrl", "s"],
        at: "2026-12-09T10:00:01.000Z",
      },
    });
    await helper.request("emit_record_input", {
      input: {
        kind: "text",
        text: "p@ss",
        fieldSecret: "secret",
        at: "2026-12-09T10:00:02.000Z",
      },
    });
    await helper.request("emit_record_input", {
      input: {
        kind: "text",
        text: "hello",
        fieldSecret: "plain",
        at: "2026-12-09T10:00:03.000Z",
      },
    });
    await helper.request("emit_record_input", {
      input: {
        kind: "text",
        text: "custom",
        fieldSecret: "unknown",
        at: "2026-12-09T10:00:04.000Z",
      },
    });
    await helper.request("emit_record_input", {
      input: {
        kind: "window",
        app: "notepad.exe",
        title: "Untitled - Notepad",
        processName: "notepad",
        at: "2026-12-09T10:00:05.000Z",
      },
    });
    // Malformed frames and frames without a positive generation must be dropped fail-closed.
    expect(
      parseHelperEvent({
        event: "record_input",
        input: { kind: "key", keys: ["Enter"] },
      }),
    ).toBeNull();
    expect(
      parseHelperEvent({
        event: "record_input",
        generation: 0,
        input: { kind: "key", keys: ["Enter"] },
      }),
    ).toBeNull();
    await helper.request("emit_record_input", {
      raw: {
        event: "record_input",
        generation: 1,
        input: { kind: "pointer", x: 999_999 },
      },
    });
    await helper.request("emit_record_input", {
      raw: { event: "record_input", generation: 1, input: { kind: "bogus" } },
    });
    await helper.request("emit_record_input", {
      raw: {
        event: "record_input",
        generation: 1,
        input: {
          kind: "text",
          text: "x",
          fieldSecret: "secret",
          secret: false,
        },
      },
    });

    expect(received).toHaveLength(6);
    expect(received[0]).toMatchObject({
      kind: "pointer",
      x: 120,
      y: 240,
      button: "left",
      count: 2,
    });
    expect(received[1]).toMatchObject({ kind: "key", keys: ["ctrl", "s"] });
    const textEvents = received.filter((e) => e.kind === "text");
    expect(textEvents.map((e) => resolveDeskFieldSecret(e))).toEqual([
      "secret",
      "plain",
      "unknown",
    ]);
    // DR10: non-plain text is redacted to "*" at the IPC boundary; plain text passes through.
    expect(textEvents.map((e) => e.text)).toEqual(["*", "hello", "*"]);
    expect(received[5]).toMatchObject({
      kind: "window",
      app: "notepad.exe",
      title: "Untitled - Notepad",
      processName: "notepad",
    });

    // Unsubscribing one listener keeps recording active.
    unsub2();
    await Bun.sleep(50);
    expect(ops).toEqual(["record_start"]);

    // Unsubscribing the last listener sends record_stop (idempotent).
    unsub1();
    unsub1();
    await Bun.sleep(100);
    expect(ops).toEqual(["record_start", "record_stop"]);

    // Even forced frames after unsubscribe are dropped.
    await helper.request("emit_record_input", {
      force: true,
      input: { kind: "key", keys: ["Enter"] },
    });
    expect(received).toHaveLength(6);

    // Re-subscribing uses a fresh generation and drops stale frames from generation 1.
    const secondSession: DeskProviderRecordInput[] = [];
    const unsubSecond = desk.onRecordInput((ev) => void secondSession.push(ev));
    await Bun.sleep(80);
    await helper.request("emit_record_input", {
      force: true,
      generation: 1,
      input: { kind: "key", keys: ["Escape"] },
    });
    await helper.request("emit_record_input", {
      input: { kind: "key", keys: ["Enter"] },
    });
    expect(secondSession).toEqual([{ kind: "key", keys: ["Enter"] }]);
    unsubSecond();
    await Bun.sleep(80);
    await desk.close();
  });

  test("disarms recording on helper crash (requiring explicit re-subscribe) and sends record_stop on close", async () => {
    const ops: string[] = [];
    const notices: HelperEvent[] = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "record_start" || op === "record_stop") ops.push(op);
        return orig(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({
      start,
      env: {},
      onEvent: (ev) => void notices.push(ev),
    });
    desk.onRecordInput(() => {});
    await Bun.sleep(100);
    expect(starts).toBe(1);
    expect(ops).toEqual(["record_start"]);

    // Simulate helper crash: recording is disarmed and a notice is emitted rather than silently re-arming.
    (await getHelper(desk)).kill();
    await Bun.sleep(150);
    expect(starts).toBe(1);
    expect(
      notices.some(
        (e) =>
          e.event === "notice" &&
          e.message.includes("native recording stopped"),
      ),
    ).toBe(true);

    // Explicit re-subscribe starts a fresh helper and recording generation.
    desk.onRecordInput(() => {});
    await Bun.sleep(120);
    expect(starts).toBe(2);
    expect(ops).toEqual(["record_start", "record_start"]);

    // Disposing backend guarantees record_stop before helper teardown.
    await desk.close();
    expect(ops).toEqual(["record_start", "record_start", "record_stop"]);

    // After close, onRecordInput returns a no-op unsubscribe.
    const unsubAfterClose = desk.onRecordInput(() => {});
    unsubAfterClose();
  });

  test("emits notice when record_start cannot start helper and handles immediate unsubscribe race", async () => {
    const events: HelperEvent[] = [];
    const broken = new WindowsDeskBackend({
      start: fakeStarter("fatal"),
      env: {},
      onEvent: (ev) => void events.push(ev),
    });
    const unsubBroken = broken.onRecordInput(() => {});
    await Bun.sleep(150);
    expect(
      events.some(
        (e) =>
          e.event === "notice" &&
          e.message.includes("native recording hooks could not start"),
      ),
    ).toBe(true);
    unsubBroken();
    await broken.close();

    // Unsubscribe before helper finishes starting -> sends record_stop instead of record_start.
    const ops: string[] = [];
    const slowStart: HelperStarter = async (options) => {
      await Bun.sleep(50);
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "record_start" || op === "record_stop") ops.push(op);
        return orig(op, args, signal);
      };
      return helper;
    };
    const racing = new WindowsDeskBackend({ start: slowStart, env: {} });
    const unsubFast = racing.onRecordInput(() => {});
    unsubFast();
    await Bun.sleep(150);
    expect(ops).toEqual(["record_stop"]);
    await racing.close();
  });
});

describe("pickPoint (BOFF-19528)", () => {
  test("swallows click and validates result, handles abort, timeout, malformed reply, and helper crash", async () => {
    const cancelledOps: string[] = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "pick_cancel") cancelledOps.push(op);
        return orig(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    await desk.connect();

    // Invalid timeoutMs fails closed to null.
    expect(await desk.pickPoint({ timeoutMs: 0 })).toBeNull();
    expect(await desk.pickPoint({ timeoutMs: Number.NaN })).toBeNull();

    // Pre-aborted signal returns null immediately.
    expect(
      await desk.pickPoint({ timeoutMs: 5_000, signal: AbortSignal.abort() }),
    ).toBeNull();

    // Successful click returns validated coordinates and button.
    const pendingClick = desk.pickPoint({ timeoutMs: 2_000 });
    await Bun.sleep(30);
    const helper = await getHelper(desk);
    await helper.request("complete_pick", {
      point: { x: 450, y: 310, button: "right" },
    });
    expect(await pendingClick).toEqual({ x: 450, y: 310, button: "right" });

    // Malformed pick reply fails closed to null.
    const pendingBad = desk.pickPoint({ timeoutMs: 2_000 });
    await Bun.sleep(30);
    await helper.request("complete_pick", {
      point: { x: 999_999, y: 10, button: "left" },
    });
    expect(await pendingBad).toBeNull();

    // Mid-flight AbortSignal cancels cleanly and sends pick_cancel.
    const ac = new AbortController();
    const pendingAbort = desk.pickPoint({
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    await Bun.sleep(30);
    ac.abort();
    expect(await pendingAbort).toBeNull();
    await Bun.sleep(30);
    expect(cancelledOps.length).toBeGreaterThanOrEqual(1);

    // Timeout resolves null.
    expect(await desk.pickPoint({ timeoutMs: 30 })).toBeNull();

    // Helper crash mid-pick resolves null cleanly.
    const pendingCrash = desk.pickPoint({ timeoutMs: 5_000 });
    await Bun.sleep(30);
    helper.kill();
    expect(await pendingCrash).toBeNull();

    await desk.close();
    expect(await desk.pickPoint({ timeoutMs: 1_000 })).toBeNull();

    // Helper startup failure resolves null.
    const fatalDesk = new WindowsDeskBackend({
      start: fakeStarter("fatal"),
      env: {},
    });
    expect(await fatalDesk.pickPoint({ timeoutMs: 1_000 })).toBeNull();
    await fatalDesk.close();
  });
});

describe("showRecording and showIndicator recording mode (BOFF-19528)", () => {
  test("showRecording is independent of control/viewing, replays on restart, and clears on close", async () => {
    const sent: Array<[string, unknown]> = [];
    let starts = 0;
    const start: HelperStarter = async (options) => {
      starts++;
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "indicator" || op === "viewing" || op === "recording") {
          sent.push([op, args?.["state"]]);
        }
        return orig(op, args, signal);
      };
      return helper;
    };
    const desk = new WindowsDeskBackend({ start, env: {} });
    const recState: DeskRecordingState = {
      recordingId: "rec-1",
      label: "FluidGrids recording — Stop",
      since: "2026-12-09T12:00:00.000Z",
      holderKind: "workflow",
    };

    // Malformed recording state is ignored fail-closed.
    desk.showRecording({
      recordingId: "",
      label: "bad",
      since: "not-a-date",
      holderKind: "workflow",
    });
    expect(desk.recordingIndicator).toBeNull();

    desk.showRecording(recState);
    expect(desk.recordingIndicator).toEqual(recState);
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([
      [
        "recording",
        {
          label: "FluidGrids recording — Stop",
          since: "2026-12-09T12:00:00.000Z",
          holderKind: "workflow",
        },
      ],
    ]);

    // Indicator with mode: "recording" preserves mode and does not clobber showRecording.
    desk.showIndicator({
      stewardId: "workflow:rec",
      stewardName: "FluidGrids recording — Stop",
      since: "2026-12-09T12:00:01.000Z",
      holderKind: "workflow",
      mode: "recording",
    });
    expect(desk.activeIndicator?.mode).toBe("recording");
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([
      [
        "indicator",
        {
          stewardName: "FluidGrids recording — Stop",
          since: "2026-12-09T12:00:01.000Z",
          holderKind: "workflow",
          mode: "recording",
        },
      ],
    ]);

    desk.showIndicator(null);
    expect(desk.activeIndicator).toBeNull();
    expect(desk.recordingIndicator).toEqual(recState);
    await Bun.sleep(100);
    expect(sent.splice(0)).toEqual([["indicator", null]]);

    // Helper crash -> restarted helper replays recording indicator.
    (await getHelper(desk)).kill();
    await Bun.sleep(200);
    expect(starts).toBe(2);
    expect(sent.splice(0)).toEqual([
      [
        "recording",
        {
          label: "FluidGrids recording — Stop",
          since: "2026-12-09T12:00:00.000Z",
          holderKind: "workflow",
        },
      ],
    ]);

    // Close clears recording cleanly.
    await desk.close();
    expect(desk.recordingIndicator).toBeNull();
    expect(sent).toEqual([["recording", null]]);
  });

  test("indicator Stop button kill event triggers desk meta kill switch", async () => {
    expect(parseHelperEvent({ event: "kill", source: "indicator" })).toEqual({
      event: "kill",
      source: "indicator",
    });
    expect(
      parseHelperEvent({ event: "kill", source: "indicator", epoch: 3 }),
    ).toEqual({
      event: "kill",
      source: "indicator",
      epoch: 3,
    });
    expect(
      parseHelperEvent({ event: "kill", source: "hotkey", epoch: -1 }),
    ).toEqual({
      event: "kill",
      source: "hotkey",
    });
    expect(
      parseHelperEvent({ event: "kill", source: "tray", epoch: 1.5 }),
    ).toEqual({
      event: "kill",
      source: "tray",
    });

    const kills: string[] = [];
    const { host, providers } = fakeHost();
    host.serviceRegistry = {
      ...host.serviceRegistry,
      getService: <T>(plugin: string, name: string) =>
        (plugin === "desk" && name === "kill"
          ? { kill: (source: string) => void kills.push(source) }
          : undefined) as T | undefined,
    };
    const seen: Array<{ op: string; args?: Record<string, unknown> }> = [];
    const start: HelperStarter = async (options) => {
      const helper = await fakeStarter()(options);
      const orig = helper.request.bind(helper);
      helper.request = (op, args, signal) => {
        if (op === "record_start" || op === "pick_point") {
          seen.push({ op, args });
        }
        return orig(op, args, signal);
      };
      return helper;
    };
    const { logger } = recordingLogger();
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start,
      env: { SystemRoot: "C:\\Windows" },
    })(profile(logger));
    await plugin.onServerStart?.({}, host);
    const desk = providers[0]!.provider as WindowsDeskBackend;
    const helper = await getHelper(desk);
    await helper.request("emit_record_input", {
      force: true,
      raw: { event: "kill", source: "indicator", epoch: 2 },
    });
    expect(kills).toEqual(["windows-indicator"]);
    // Subsequent record_start and pick_point forward the observed kill epoch.
    const unsub = desk.onRecordInput(() => {});
    await Bun.sleep(100);
    expect(seen.find((r) => r.op === "record_start")?.args).toMatchObject({
      expectedKillEpoch: 2,
    });
    unsub();
    await Bun.sleep(50);
    const ac = new AbortController();
    const pickP = desk.pickPoint({ timeoutMs: 2_000, signal: ac.signal });
    await Bun.sleep(50);
    expect(seen.find((r) => r.op === "pick_point")?.args).toMatchObject({
      expectedKillEpoch: 2,
    });
    ac.abort();
    expect(await pickP).toBeNull();
    await plugin.onServerStop?.();
  });
});

describe("DeskMatch.window and atomic expectedWindow (BOFF-19528)", () => {
  test("find populates DeskMatch.window with app, title, processName, className", async () => {
    const desk = new WindowsDeskBackend({ start: fakeStarter(), env: {} });
    const found = await desk.act(
      {
        type: "find",
        target: {
          by: "selector",
          app: "notepad.exe",
          path: [{ role: "Button", automationId: "okButton" }],
          platform: "uia",
        },
      },
      ctx(),
    );
    expect(found.ok).toBe(true);
    expect(found.matches?.[0]?.window).toEqual({
      app: "notepad.exe",
      title: "Untitled - Notepad",
      processName: "notepad",
      className: "Notepad",
    });
    await desk.close();
  });

  test("type enforces expectedWindow atomically through guard and refuses mismatch or secure desktop with UNEXPECTED_WINDOW", async () => {
    expect(
      isV3Request({
        type: "type",
        text: "hi",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      }),
    ).toBe(true);

    const desk = new WindowsDeskBackend({ start: fakeStarter(), env: {} });
    const guard = createDeskGuard(desk, { workspaceFolder: tempDir() });

    // Matching app + processName + windowTitle succeeds through guard.
    const ok = await guard.act({
      deskId: "d",
      fencingToken: 1n,
      idempotencyKey: "k-match",
      timeoutMs: 5_000,
      deskContractVersion: 3,
      action: {
        type: "type",
        text: "hello",
        expectedWindow: {
          app: "notepad.exe",
          processName: "notepad",
          windowTitle: "Untitled - Notepad",
        },
      },
    });
    expect(ok.ok).toBe(true);

    // Mismatched app refuses with UNEXPECTED_WINDOW.
    const wrongApp = await guard.act({
      deskId: "d",
      fencingToken: 1n,
      idempotencyKey: "k-wrong-app",
      timeoutMs: 5_000,
      deskContractVersion: 3,
      action: {
        type: "type",
        text: "secret",
        expectedWindow: { app: "calc.exe", processName: "notepad" },
      },
    });
    expect(wrongApp.ok).toBe(false);
    expect(wrongApp.error?.code).toBe("UNEXPECTED_WINDOW");

    // Mismatched windowTitle refuses with UNEXPECTED_WINDOW.
    const wrongTitle = await guard.act({
      deskId: "d",
      fencingToken: 1n,
      idempotencyKey: "k-wrong-title",
      timeoutMs: 5_000,
      deskContractVersion: 3,
      action: {
        type: "type",
        text: "secret",
        expectedWindow: {
          app: "notepad.exe",
          processName: "notepad",
          windowTitle: "Other Window",
        },
      },
    });
    expect(wrongTitle.ok).toBe(false);
    expect(wrongTitle.error?.code).toBe("UNEXPECTED_WINDOW");

    // Conflicting action.expectedWindow and context.expectedWindow refuses fail-closed.
    const conflict = await desk.act(
      {
        type: "type",
        text: "secret",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      },
      ctx({
        expectedWindow: { app: "calc.exe", processName: "calc" },
      }),
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.error?.code).toBe("UNEXPECTED_WINDOW");

    // Context-only expectedWindow is enforced too.
    const ctxOnlyMismatch = await desk.act(
      { type: "type", text: "secret" },
      ctx({
        expectedWindow: { app: "calc.exe", processName: "calc" },
      }),
    );
    expect(ctxOnlyMismatch.ok).toBe(false);
    expect(ctxOnlyMismatch.error?.code).toBe("UNEXPECTED_WINDOW");
    await desk.close();

    // Secure desktop / UAC (consent.exe) refuses with UNEXPECTED_WINDOW.
    const consentDesk = new WindowsDeskBackend({
      start: fakeStarter("ready", [], { FAKE_CONSENT: "1" }),
      env: {},
    });
    const consentRes = await consentDesk.act(
      {
        type: "type",
        text: "secret",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      },
      ctx(),
    );
    expect(consentRes.ok).toBe(false);
    expect(consentRes.error?.code).toBe("UNEXPECTED_WINDOW");
    await consentDesk.close();

    const uacDesk = new WindowsDeskBackend({
      start: fakeStarter("ready", [], { FAKE_UAC: "1" }),
      env: {},
    });
    const uacRes = await uacDesk.act(
      {
        type: "type",
        text: "secret",
        expectedWindow: { app: "notepad.exe", processName: "notepad" },
      },
      ctx(),
    );
    expect(uacRes.ok).toBe(false);
    expect(uacRes.error?.code).toBe("UNEXPECTED_WINDOW");
    await uacDesk.close();
  });

  test("malformed expectedWindow on either action or context consistently returns UNEXPECTED_WINDOW (L2)", async () => {
    const desk = new WindowsDeskBackend({ start: fakeStarter(), env: {} });
    const badAction = await desk.act(
      {
        type: "type",
        text: "secret",
        expectedWindow: { app: "", processName: "notepad" },
      },
      ctx(),
    );
    expect(badAction.ok).toBe(false);
    expect(badAction.error?.code).toBe("UNEXPECTED_WINDOW");

    const badCtx = await desk.act(
      { type: "type", text: "secret" },
      ctx({ expectedWindow: { app: "", processName: "notepad" } }),
    );
    expect(badCtx.ok).toBe(false);
    expect(badCtx.error?.code).toBe("UNEXPECTED_WINDOW");
    await desk.close();
  });

  test("enforces Int32 IPC bounds, outbound request size cap, monotonic pick deadline, and helper-instance event fencing", async () => {
    // M8: out-of-range Int32 kill epoch and recording generation are rejected.
    expect(
      parseHelperEvent({
        event: "kill",
        source: "indicator",
        epoch: 0x80000000,
      }),
    ).toEqual({ event: "kill", source: "indicator" });
    expect(
      parseHelperEvent({
        event: "record_input",
        generation: 0x80000000,
        input: { kind: "pointer", x: 1, y: 2, button: "left", count: 1 },
      }),
    ).toBeNull();

    // M9: oversized outbound request rejected before writing to helper stdin.
    const desk = new WindowsDeskBackend({ start: fakeStarter(), env: {} });
    const helper = await getHelper(desk);
    await expect(
      helper.request("type", { text: "a".repeat(8 * 1024 * 1024 + 64) }),
    ).rejects.toThrow(/maximum frame size/);
    await desk.close();

    // M5 + M6: late exit/event from a superseded helper cannot clear a replacement helper's recording,
    // and pick_point sends monotonic deadlineMonoMs (never wall-clock deadlineUnixMs).
    let capturedOnExit1: (() => void) | undefined;
    let capturedOnEvent1: ((e: HelperEvent) => void) | undefined;
    let startCount = 0;
    const pickArgs: Record<string, unknown>[] = [];
    const start: HelperStarter = async (options) => {
      startCount += 1;
      if (startCount === 1) {
        capturedOnExit1 = options.onExit;
        capturedOnEvent1 = options.onEvent;
      }
      const h = await fakeStarter()(options);
      Object.defineProperty(h, "info", {
        value: { ...h.info, monoOffsetMs: 500_000 },
      });
      const orig = h.request.bind(h);
      h.request = (op, args, signal) => {
        if (op === "pick_point" && args) pickArgs.push(args);
        return orig(op, args, signal);
      };
      return h;
    };
    const fencedDesk = new WindowsDeskBackend({ start, env: {} });
    const h1 = await getHelper(fencedDesk);
    h1.kill();
    // Start helper #2 and subscribe to recording.
    const events: DeskProviderRecordInput[] = [];
    const unsub = fencedDesk.onRecordInput((e) => events.push(e));
    await Bun.sleep(100);
    const h2 = await getHelper(fencedDesk);
    expect(startCount).toBe(2);

    // Late exit/kill from superseded helper #1 must be ignored.
    capturedOnExit1?.();
    capturedOnEvent1?.({ event: "kill", source: "indicator", epoch: 99 });
    await h2.request("emit_record_input", {
      input: { kind: "pointer", x: 5, y: 6, button: "left", count: 1 },
    });
    await Bun.sleep(30);
    expect(events).toHaveLength(1);
    unsub();

    // Monotonic deadlineMonoMs sent on pick_point (no wall-clock deadlineUnixMs).
    const ac = new AbortController();
    const p = fencedDesk.pickPoint({ timeoutMs: 2_000, signal: ac.signal });
    await Bun.sleep(50);
    expect(pickArgs.length).toBe(1);
    expect(typeof pickArgs[0]?.["deadlineMonoMs"]).toBe("number");
    expect(pickArgs[0]?.["deadlineUnixMs"]).toBeUndefined();
    ac.abort();
    expect(await p).toBeNull();
    await fencedDesk.close();
  });
});
