/**
 * The common desk API against the real helper on a real Windows desktop
 * (BOFF-16566 definition of done). Run on Windows with `bun run
 * test:windows`, which sets DESK_WINDOWS_TEST=1; CI runs it on
 * windows-latest (.github/workflows/pr-check.yml, job `windows`). Anywhere
 * else, as in a plain `bun test` or `boff sanity` on Linux, the suite is
 * skipped.
 *
 * The plugin is started the way the agent starts it, the registered backend
 * is wrapped in the SDK desk guard (what `vibe-plugin-desk` does for every
 * provider), and every action goes through the guard against a small
 * Windows Forms window (fixtures/test_app.ps1) that reports what each action
 * did.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inflateSync } from "node:zlib";

import type { VibePlugin } from "@vibecontrols/plugin-sdk/contract";
import {
  createDeskGuard,
  type DeskAction,
  type DeskActResult,
  type DeskGuard,
} from "@vibecontrols/plugin-sdk/desk";

import type { WindowsDeskBackend } from "../backend.js";
import { defaultPowerShell, deskEnv } from "../env.js";
import { createDeskWindowsPlugin, DESK_PROVIDER_TYPE } from "../index.js";
import { fakeHost, profile, tempDir } from "./helpers.js";

const RUN =
  process.platform === "win32" && process.env.DESK_WINDOWS_TEST === "1";

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface SnapshotElement {
  ref: string;
  role: string;
  name: string;
  bounds: Bounds;
  app: string;
  window: string;
  value?: string;
  checked?: boolean;
  password?: boolean;
}
interface Snapshot {
  screen: { width: number; height: number };
  windows: Array<{ app: string; title: string; focused?: boolean }>;
  elements: SnapshotElement[];
  truncated: boolean;
}
type AppEvent = { event: string } & Record<string, unknown>;

/** A Windows Forms fixture script, with every event it printed. */
class TestApp {
  readonly events: AppEvent[] = [];
  private child: ChildProcess | null = null;
  private stderr = "";
  private exit: string | null = null;

  constructor(
    private readonly script = "test_app.ps1",
    private readonly args: string[] = [],
  ) {}

  async start(): Promise<void> {
    const env = deskEnv(process.env);
    const child = spawn(
      defaultPowerShell(env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(import.meta.dir, "fixtures", this.script),
        ...this.args,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    child.on("exit", (code, signal) => {
      this.exit = `exit code ${code}, signal ${signal}`;
    });
    child.on("error", (error) => {
      this.exit = `spawn error ${error.message}`;
    });
    let buffered = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        if (line.startsWith("{"))
          this.events.push(JSON.parse(line) as AppEvent);
      }
    });
    // A cold runner compiles WinForms assemblies on first use; allow for it.
    await this.waitFor((e) => e.event === "ready", 75_000);
  }

  /** Wait for an event that matches, among those not yet consumed. */
  async waitFor(
    match: (e: AppEvent) => boolean,
    timeoutMs = 5_000,
  ): Promise<AppEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.events.findIndex(match);
      if (index !== -1) return this.events.splice(index, 1)[0]!;
      if (Date.now() > deadline) {
        throw new Error(
          `no matching event in ${timeoutMs}ms; saw ${JSON.stringify(this.events)}; ` +
            `fixture ${this.exit ?? "still running"}; stderr: ${this.stderr.slice(0, 2000)}`,
        );
      }
      await Bun.sleep(50);
    }
  }

  clear(): void {
    this.events.length = 0;
  }

  stop(): void {
    this.child?.kill();
  }
}

/** RGB of one pixel of an 8-bit RGB or RGBA PNG (what GDI+ writes). */
function pixelAt(png: Uint8Array, x: number, y: number): number[] {
  const bytes = Buffer.from(png);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
      expect(data[8]).toBe(8);
    } else if (type === "IDAT") {
      idat.push(data);
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : 3;
  expect([2, 6]).toContain(colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows: Buffer[] = [];
  for (let row = 0; row <= y && row < height; row++) {
    const filter = raw[row * (stride + 1)]!;
    const line = Buffer.from(
      raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)),
    );
    const previous = rows[row - 1];
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? line[i - channels]! : 0;
      const up = previous ? previous[i]! : 0;
      const upLeft = previous && i >= channels ? previous[i - channels]! : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      line[i] = (line[i]! + add) & 0xff;
    }
    rows.push(line);
  }
  const at = x * channels;
  return [rows[y]![at]!, rows[y]![at + 1]!, rows[y]![at + 2]!];
}

const center = (b: Bounds) => ({
  x: Math.floor(b.x + b.width / 2),
  y: Math.floor(b.y + b.height / 2),
});

describe.skipIf(!RUN)("the common desk API on a real Windows desktop", () => {
  const app = new TestApp();
  let plugin: VibePlugin;
  let desk: WindowsDeskBackend;
  let guard: DeskGuard;
  let folder: string;
  let step = 0;

  const act = (
    action: DeskAction,
    timeoutMs = 20_000,
  ): Promise<DeskActResult> =>
    guard.act({
      deskId: "desk-1",
      fencingToken: "1",
      idempotencyKey: `step-${++step}`,
      timeoutMs,
      action,
    });

  const snapshot = async (): Promise<Snapshot> => {
    const result = await act({ type: "snapshot" });
    expect(result.error).toBeUndefined();
    expect(result.provenance).toBe("UNTRUSTED");
    return result.snapshot as Snapshot;
  };

  const element = (
    snap: Snapshot,
    name: string,
    role?: string,
  ): SnapshotElement => {
    const found = snap.elements.find(
      (e) =>
        e.name === name &&
        e.window === "Desk test app" &&
        (role === undefined || e.role === role),
    );
    if (!found) {
      throw new Error(
        `no ${role ?? "element"} named ${name}: ${JSON.stringify(snap.elements.filter((e) => e.window === "Desk test app"))}`,
      );
    }
    return found;
  };

  beforeAll(async () => {
    await app.start();
    folder = tempDir("desk-windows-workspace-");
    const { host, providers } = fakeHost();
    plugin = createDeskWindowsPlugin()(profile());
    await plugin.onServerStart?.({}, host);
    const registered = providers.find((p) => p.type === DESK_PROVIDER_TYPE);
    expect(registered?.name).toBe("desk-windows");
    desk = registered!.provider as WindowsDeskBackend;
    guard = createDeskGuard(desk, { workspaceFolder: folder });
  }, 90_000);

  afterAll(async () => {
    await plugin?.onServerStop?.({ reason: "reload" });
    app.stop();
  });

  test("snapshot lists the window and its controls with refs", async () => {
    const snap = await snapshot();
    expect(snap.screen.width).toBeGreaterThan(0);
    expect(
      snap.windows.some(
        (w) =>
          w.app.toLowerCase() === "powershell" && w.title === "Desk test app",
      ),
    ).toBe(true);
    const button = element(snap, "Press me", "button");
    expect(button.ref).toMatch(/^e\d+$/);
    expect(button.app.toLowerCase()).toBe("powershell");
    expect(element(snap, "Name", "edit").role).toBe("edit");
    expect(element(snap, "Password", "edit").password).toBe(true);
    expect(element(snap, "Agree", "check box").checked).toBe(false);
    expect(element(snap, "Hello from the desk test", "text").role).toBe("text");
  }, 60_000);

  test("click on a ref goes through UI Automation; a point is clicked with the mouse", async () => {
    const snap = await snapshot();
    const button = element(snap, "Press me", "button");
    app.clear();
    expect(
      (await act({ type: "click", target: { by: "ref", ref: button.ref } })).ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
    // InvokePattern activates the button without a mouse button event.
    await Bun.sleep(500);
    expect(app.events.some((e) => e.event === "clicked")).toBe(false);
    expect(
      (
        await act({
          type: "click",
          target: { by: "point", ...center(button.bounds) },
        })
      ).ok,
    ).toBe(true);
    expect((await app.waitFor((e) => e.event === "clicked")).button).toBe(
      "left",
    );
    await app.waitFor((e) => e.event === "pressed");
    expect(
      (
        await act({
          type: "click",
          target: { by: "point", ...center(button.bounds) },
          button: "right",
        })
      ).ok,
    ).toBe(true);
    expect((await app.waitFor((e) => e.event === "clicked")).button).toBe(
      "right",
    );
  }, 60_000);

  test("type into a ref, then select the text with keys and replace it", async () => {
    const snap = await snapshot();
    const name = element(snap, "Name", "edit");
    app.clear();
    expect(
      (
        await act({
          type: "type",
          target: { by: "ref", ref: name.ref },
          text: "héllo Windows",
        })
      ).ok,
    ).toBe(true);
    await app.waitFor(
      (e) => e.event === "text" && e["text"] === "héllo Windows",
    );
    expect((await act({ type: "key", keys: ["End", "Shift+Home"] })).ok).toBe(
      true,
    );
    expect((await act({ type: "type", text: "x" })).ok).toBe(true);
    await app.waitFor((e) => e.event === "text" && e["text"] === "x");
    const after = await snapshot();
    expect(element(after, "Name", "edit").value).toBe("x");
  }, 60_000);

  test("a password field is typed into but never read, and is masked in screenshots", async () => {
    let snap = await snapshot();
    const secret = element(snap, "Password", "edit");
    app.clear();
    expect(
      (
        await act({
          type: "type",
          target: { by: "ref", ref: secret.ref },
          text: "s3cret!",
        })
      ).ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "secret" && e["length"] === 7);
    snap = await snapshot();
    const field = element(snap, "Password", "edit");
    expect(field.value).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain("s3cret!");

    const shot = await act({ type: "screenshot" });
    expect(shot.ok).toBe(true);
    expect(shot.text).toBeUndefined();
    const png = shot.screenshotPng!;
    expect(Array.from(png.slice(1, 4))).toEqual([80, 78, 71]);
    const masked = center(field.bounds);
    expect(pixelAt(png, masked.x, masked.y)).toEqual([0, 0, 0]);
    const plain = center(element(snap, "Name", "edit").bounds);
    expect(pixelAt(png, plain.x, plain.y)).not.toEqual([0, 0, 0]);
  }, 60_000);

  test("a check box toggles and reports its state", async () => {
    const snap = await snapshot();
    app.clear();
    expect(
      (
        await act({
          type: "click",
          target: { by: "ref", ref: element(snap, "Agree", "check box").ref },
        })
      ).ok,
    ).toBe(true);
    expect((await app.waitFor((e) => e.event === "checked")).checked).toBe(
      true,
    );
    expect(element(await snapshot(), "Agree", "check box").checked).toBe(true);
  }, 60_000);

  test("scroll on a ref scrolls the list down through UI Automation", async () => {
    const snap = await snapshot();
    const list = element(snap, "Items", "list");
    app.clear();
    expect(
      (
        await act({
          type: "scroll",
          target: { by: "ref", ref: list.ref },
          dx: 0,
          dy: 300,
        })
      ).ok,
    ).toBe(true);
    const scrolled = await app.waitFor((e) => e.event === "scrolled");
    expect(Number(scrolled["top"])).toBeGreaterThan(0);
    // ScrollPattern scrolls the list without turning the mouse wheel.
    expect(app.events.some((e) => e.event === "wheel")).toBe(false);
  }, 60_000);

  test("scroll at a point turns the mouse wheel", async () => {
    const snap = await snapshot();
    const list = element(snap, "Items", "list");
    app.clear();
    expect(
      (
        await act({
          type: "scroll",
          target: { by: "point", ...center(list.bounds) },
          dx: 0,
          dy: 300,
        })
      ).ok,
    ).toBe(true);
    const wheel = await app.waitFor((e) => e.event === "wheel");
    expect(Number(wheel["delta"])).toBeLessThan(0);
  }, 60_000);

  test("secret fields are masked even behind more windows than a snapshot walks", async () => {
    const field = element(await snapshot(), "Password", "edit");
    const clutter = new TestApp("clutter.ps1", ["-Count", "60"]);
    try {
      await clutter.start();
      // The snapshot stops at its window cap; masking does not.
      expect((await snapshot()).truncated).toBe(true);
      const shot = await act({ type: "screenshot" });
      expect(shot.ok).toBe(true);
      expect(shot.text).toBeUndefined();
      const masked = center(field.bounds);
      expect(pixelAt(shot.screenshotPng!, masked.x, masked.y)).toEqual([
        0, 0, 0,
      ]);
    } finally {
      clutter.stop();
    }
  }, 90_000);

  test("focus_window brings a window to the front by process and title", async () => {
    const result = await act({
      type: "focus_window",
      app: "powershell.exe",
      title: "desk test",
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("Desk test app");
    const missing = await act({ type: "focus_window", app: "no-such-app" });
    expect(missing.error?.code).toBe("TARGET_NOT_FOUND");
    const clicked = await act({
      type: "click",
      target: { by: "window", app: "powershell", title: "Desk test app" },
    });
    expect(clicked.ok).toBe(true);
  }, 60_000);

  test("activeApp names the app in front for the app allow list", async () => {
    const focused = await act({
      type: "focus_window",
      app: "powershell",
      title: "Desk test app",
    });
    expect(focused.ok).toBe(true);
    const active = await desk.activeApp(AbortSignal.timeout(5_000));
    expect(active?.name.toLowerCase()).toBe("powershell");
    expect(active?.bundleId?.toLowerCase()).toBe("powershell.exe");
  }, 60_000);

  test("the indicator stays out of snapshots and lets actions through", async () => {
    desk.showIndicator({
      stewardId: "s1",
      stewardName: "Desk test Steward",
      since: new Date().toISOString(),
    });
    await Bun.sleep(1_000);
    const snap = await snapshot();
    expect(
      snap.windows.some((w) => w.title.includes("Desk test Steward")),
    ).toBe(false);
    expect(
      snap.elements.some((e) => e.name.includes("Desk test Steward")),
    ).toBe(false);
    const shot = await act({ type: "screenshot" });
    expect(shot.ok).toBe(true);
    const button = element(snap, "Press me", "button");
    app.clear();
    const clicked = await act({
      type: "click",
      target: { by: "point", ...center(button.bounds) },
    });
    expect(clicked.ok).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
    desk.showIndicator(null);
    await Bun.sleep(500);
  }, 60_000);

  test("Notepad's text area reads back what was typed into it", async () => {
    const notepad = spawn("notepad.exe", [], { stdio: "ignore" });
    try {
      let edit: SnapshotElement | undefined;
      for (let i = 0; i < 20 && !edit; i++) {
        await Bun.sleep(500);
        const snap = await snapshot();
        edit = snap.elements.find(
          (e) =>
            e.app.toLowerCase() === "notepad" &&
            (e.role === "edit" || e.role === "document"),
        );
      }
      expect(edit).toBeDefined();
      const text = "desk read-back check";
      expect(
        (
          await act({
            type: "type",
            target: { by: "ref", ref: edit!.ref },
            text,
          })
        ).ok,
      ).toBe(true);
      await Bun.sleep(300);
      const after = (await snapshot()).elements.find(
        (e) =>
          e.ref !== undefined &&
          e.app.toLowerCase() === "notepad" &&
          e.role === edit!.role,
      );
      expect(after?.value).toBe(text);
    } finally {
      notepad.kill();
    }
  }, 60_000);

  test("unknown refs and points off the screen are TARGET_NOT_FOUND", async () => {
    await snapshot();
    expect(
      (await act({ type: "click", target: { by: "ref", ref: "e99999" } })).error
        ?.code,
    ).toBe("TARGET_NOT_FOUND");
    expect(
      (
        await act({
          type: "click",
          target: { by: "point", x: 1_000_000, y: 5 },
        })
      ).error?.code,
    ).toBe("TARGET_NOT_FOUND");
    expect((await act({ type: "key", keys: ["Hyper+x"] })).error?.code).toBe(
      "TARGET_NOT_FOUND",
    );
  }, 60_000);

  test("files and shell stay in the workspace folder", async () => {
    expect(
      (await act({ type: "write_file", path: "notes\\a.txt", content: "désk" }))
        .ok,
    ).toBe(true);
    expect(readFileSync(join(folder, "notes", "a.txt"), "utf8")).toBe("désk");
    expect(
      await act({ type: "read_file", path: "notes\\a.txt", maxBytes: 100 }),
    ).toMatchObject({
      ok: true,
      text: "désk",
    });
    expect(
      (
        await act({
          type: "read_file",
          path: "..\\..\\Windows\\win.ini",
          maxBytes: 10,
        })
      ).error?.code,
    ).toBe("OUTSIDE_WORKSPACE_FOLDER");
    const shell = await act({
      type: "shell",
      command: "echo hello && cd",
      timeoutMs: 10_000,
    });
    expect(shell.ok).toBe(true);
    expect(shell.text).toStartWith("exit 0");
    expect(shell.text).toContain("hello");
    // `folder` may use 8.3 short names (RUNNER~1) that `cd` prints in full, so
    // compare the unique leaf directory, which is the same either way.
    expect(shell.text?.toLowerCase()).toContain(basename(folder).toLowerCase());
    const failed = await act({
      type: "shell",
      command: "exit /b 4",
      timeoutMs: 10_000,
    });
    expect(failed.ok).toBe(false);
    expect(failed.text).toStartWith("exit 4");
    const slow = await act({
      type: "shell",
      command: "ping -n 30 127.0.0.1 >nul",
      timeoutMs: 500,
    });
    expect(slow.error?.code).toBe("TIMEOUT");
  }, 60_000);

  test("browser actions are refused, and so is everything with consent off", async () => {
    expect(
      (await act({ type: "navigate", url: "https://example.com" })).error?.code,
    ).toBe("DESK_OFFLINE");
    const off = createDeskGuard(desk, {
      workspaceFolder: folder,
      consentGranted: () => false,
    });
    const refused = await off.act({
      deskId: "desk-1",
      fencingToken: "1",
      idempotencyKey: "consent",
      timeoutMs: 1_000,
      action: { type: "screenshot" },
    });
    expect(refused.error?.code).toBe("LOCAL_CONSENT_OFF");
  }, 60_000);
});
