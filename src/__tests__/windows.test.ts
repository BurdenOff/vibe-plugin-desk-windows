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
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inflateSync } from "node:zlib";

import type { VibePlugin } from "@vibecontrols/plugin-sdk/contract";
import {
  createDeskGuard,
  type DeskAction,
  type DeskActResult,
  type DeskBackendResult,
  type DeskGuard,
  type DeskSelectorTarget,
  type DeskTreeSnapshot,
  DESK_CONTRACT_VERSION,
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

  async start(): Promise<AppEvent> {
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
    return await this.waitFor((e) => e.event === "ready", 75_000);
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

/** Decoded 8-bit RGB/RGBA PNG image for fast pixel and region assertions. */
function decodePng(png: Uint8Array): {
  width: number;
  height: number;
  channels: number;
  rows: Buffer[];
} {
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
  for (let row = 0; row < height; row++) {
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
  return { width, height, channels, rows };
}

/** RGB of one pixel of an 8-bit RGB or RGBA PNG (what GDI+ writes). */
function pixelAt(png: Uint8Array, x: number, y: number): number[] {
  const { channels, rows } = decodePng(png);
  const at = x * channels;
  return [rows[y]![at]!, rows[y]![at + 1]!, rows[y]![at + 2]!];
}

/** Count bright magenta canary pixels (R>200, G<60, B>200) inside a rectangle. */
function countMagentaIn(png: Uint8Array, box: Bounds): number {
  const { width, height, channels, rows } = decodePng(png);
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(width, Math.ceil(box.x + box.width));
  const y1 = Math.min(height, Math.ceil(box.y + box.height));
  let hits = 0;
  for (let y = y0; y < y1; y++) {
    const row = rows[y]!;
    for (let x = x0; x < x1; x++) {
      const at = x * channels;
      if (row[at]! > 200 && row[at + 1]! < 60 && row[at + 2]! > 200) hits++;
    }
  }
  return hits;
}

/**
 * Compile and start a standalone WinForms executable with its own process
 * name (distinct from powershell.exe) for unapproved-window canary tests
 * (BOFF-18783 / DR10).
 */
async function startCanaryExe(
  dir: string,
  exeName: string,
  source: string,
  extraRefs: readonly string[] = [],
): Promise<{ ready: Record<string, unknown>; stop: () => void }> {
  const csPath = join(dir, `${exeName}.cs`);
  const exePath = join(dir, `${exeName}.exe`);
  writeFileSync(csPath, source, "utf8");
  const env = deskEnv(process.env);
  const fwDir = join(
    env["SystemRoot"] ?? "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
  );
  const csc = join(fwDir, "csc.exe");
  const compiled = spawnSync(
    csc,
    [
      "/nologo",
      "/target:exe",
      "/r:System.Windows.Forms.dll",
      "/r:System.Drawing.dll",
      ...extraRefs.map((ref) => `/r:${join(fwDir, ref)}`),
      `/out:${exePath}`,
      csPath,
    ],
    { env, encoding: "utf8" },
  );
  if (compiled.status !== 0) {
    throw new Error(
      `csc failed (${compiled.status}): ${compiled.stdout} ${compiled.stderr}`,
    );
  }
  const child = spawn(exePath, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const deadline = Date.now() + 15_000;
  let ready: Record<string, unknown> | undefined;
  while (!ready) {
    const nl = out.indexOf("\n");
    if (nl !== -1) {
      const line = out.slice(0, nl).trim();
      if (line.includes('"ready"')) {
        ready = JSON.parse(line) as Record<string, unknown>;
        break;
      }
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(
        `${exeName}.exe did not print ready; stdout=${out} stderr=${err}`,
      );
    }
    await Bun.sleep(50);
  }
  return { ready, stop: () => child.kill() };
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

  test("showViewing stays out of snapshots, composes with control, and lets actions through", async () => {
    desk.showViewing({
      since: new Date().toISOString(),
      viewers: ["person"],
    });
    await Bun.sleep(1_000);
    const snap = await snapshot();
    expect(
      snap.windows.some((w) => w.title.toLowerCase().includes("being viewed")),
    ).toBe(false);
    // Concurrent control + viewing, then back to control only, then idle.
    desk.showIndicator({
      stewardId: "s1",
      stewardName: "Desk test Steward",
      since: new Date().toISOString(),
    });
    await Bun.sleep(500);
    const button = element(snap, "Press me", "button");
    app.clear();
    const clicked = await act({
      type: "click",
      target: { by: "point", ...center(button.bounds) },
    });
    expect(clicked.ok).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
    desk.showViewing(null);
    await Bun.sleep(500);
    desk.showIndicator(null);
    await Bun.sleep(500);
  }, 60_000);

  test("the input watch ignores the desk's own injected input (S-16567)", async () => {
    const inputs: string[] = [];
    const stop = desk.onUserInput((input) => void inputs.push(input.kind));
    try {
      // Give the helper time to install the low-level hooks.
      await Bun.sleep(1_000);
      const snap = await snapshot();
      const button = element(snap, "Press me", "button");
      app.clear();
      // A click and keystrokes through SendInput: marked injected, so they
      // are not the person's input.
      const clicked = await act({
        type: "click",
        target: { by: "point", ...center(button.bounds) },
      });
      expect(clicked.ok).toBe(true);
      await app.waitFor((e) => e.event === "pressed");
      expect((await act({ type: "key", keys: ["shift"] })).ok).toBe(true);
      await Bun.sleep(500);
      expect(inputs).toEqual([]);
    } finally {
      stop();
    }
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

/**
 * Desk contract v3 (BOFF-18560) against the real helper: selectors by
 * AutomationId, find, get, the control patterns, windows, open and close app,
 * highlight, desk-tree-v1 snapshots and the sessions report, on a Windows
 * Forms fixture whose controls all have names (fixtures/test_app_v3.ps1).
 */
describe.skipIf(!RUN)("desk contract v3 on a real Windows desktop", () => {
  const app = new TestApp("test_app_v3.ps1");
  let plugin: VibePlugin;
  let desk: WindowsDeskBackend;
  let guard: DeskGuard;
  let step = 0;

  const act = (
    action: DeskAction,
    timeoutMs = 30_000,
  ): Promise<DeskActResult> =>
    guard.act({
      deskId: "desk-v3",
      fencingToken: "1",
      idempotencyKey: `v3-${++step}`,
      timeoutMs,
      action,
      deskContractVersion: DESK_CONTRACT_VERSION,
    });

  const target = (path: DeskSelectorTarget["path"]): DeskSelectorTarget => ({
    by: "selector",
    app: "powershell.exe",
    window: { title: "Desk v3 app" },
    path,
    platform: "uia",
  });
  const byId = (role: string, automationId: string) =>
    target([{ role, automationId }]);

  beforeAll(async () => {
    await app.start();
    const { host, providers } = fakeHost();
    plugin = createDeskWindowsPlugin()(profile());
    await plugin.onServerStart?.({}, host);
    desk = providers.find((p) => p.type === DESK_PROVIDER_TYPE)!
      .provider as WindowsDeskBackend;
    guard = createDeskGuard(desk, { workspaceFolder: tempDir("desk-v3-") });
  }, 90_000);

  afterAll(async () => {
    await plugin?.onServerStop?.({ reason: "reload" });
    app.stop();
  });

  test("capabilities and the session report", async () => {
    const caps = desk.capabilities();
    expect(caps.selectorPlatforms).toEqual(["uia"]);
    expect(caps.targetKinds).toContain("selector");
    expect(caps.actions).toContain("invoke");
    const [session] = await desk.sessions();
    expect(session?.sessionKey).toBe("default");
    expect(["console", "rdp"]).toContain(session?.kind ?? "none");
    expect(session?.interactive).toBe(true);
    expect(session?.locked).toBe(false);
    expect(session?.width).toBeGreaterThan(0);
    expect(session?.scale).toBeGreaterThan(0);
  }, 60_000);

  test("find by AutomationId returns one match whose selector finds it again", async () => {
    const found = await act({
      type: "find",
      target: byId("Button", "pressButton"),
    });
    expect(found.error).toBeUndefined();
    expect(found.matches).toHaveLength(1);
    const match = found.matches![0]!;
    expect(match).toMatchObject({
      role: "Button",
      name: "Press me",
      automationId: "pressButton",
      enabled: true,
      visible: true,
    });
    expect(match.bounds.w).toBeGreaterThan(0);
    expect(match.selector?.platform).toBe("uia");
    expect(match.selector?.app?.toLowerCase()).toBe("powershell.exe");
    expect(match.window?.app?.toLowerCase()).toBe("powershell.exe");
    expect(match.window?.processName?.toLowerCase()).toBe("powershell");
    expect(match.window?.title).toBeTruthy();
    expect(match.window?.className).toBeTruthy();
    const again = await act({ type: "find", target: match.selector! });
    expect(again.matches?.map((m) => m.automationId)).toEqual(["pressButton"]);
    const none = await act({
      type: "find",
      target: byId("Button", "noSuchButton"),
    });
    expect(none).toMatchObject({ ok: true, matches: [], truncated: false });
  }, 60_000);

  test("invoke presses the button through UI Automation", async () => {
    app.clear();
    expect(
      (await act({ type: "invoke", target: byId("Button", "pressButton") })).ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
  }, 60_000);

  test("set_value and get value on the Name field; a password field is refused", async () => {
    app.clear();
    const nameBox = byId("Edit", "nameBox");
    expect(
      (await act({ type: "set_value", target: nameBox, value: "hello v3" })).ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "text" && e["text"] === "hello v3");
    expect(
      await act({ type: "get", target: nameBox, what: "value" }),
    ).toMatchObject({
      ok: true,
      value: "hello v3",
    });
    expect(
      await act({ type: "get", target: nameBox, what: "name" }),
    ).toMatchObject({
      ok: true,
      value: "Name",
    });
    const secret = await act({
      type: "set_value",
      target: byId("Edit", "secretBox"),
      value: "hunter2",
    });
    expect(secret.error?.code).toBe("UNSUPPORTED_ON_DESK");
    expect(secret.error?.detail?.["reason"]).toBe("password_field");
    expect(
      (
        await act({
          type: "get",
          target: byId("Edit", "secretBox"),
          what: "value",
        })
      ).value,
    ).toBeNull();
  }, 60_000);

  test("toggle, select and expand change the controls and get state reads them", async () => {
    app.clear();
    const agree = byId("CheckBox", "agreeBox");
    expect(
      await act({ type: "toggle", target: agree, state: "on" }),
    ).toMatchObject({
      ok: true,
      value: "on",
    });
    expect((await app.waitFor((e) => e.event === "checked")).checked).toBe(
      true,
    );
    expect(
      (await act({ type: "get", target: agree, what: "state" })).value,
    ).toMatchObject({
      checked: "on",
      enabled: "true",
    });

    const size = byId("ComboBox", "sizeBox");
    expect(
      (await act({ type: "select", target: size, item: "Large" })).ok,
    ).toBe(true);
    expect(
      (await act({ type: "get", target: size, what: "value" })).value,
    ).toBe("Large");
    const missing = await act({ type: "select", target: size, item: "Huge" });
    expect(missing.error?.code).toBe("TARGET_NOT_FOUND");
    expect(missing.error?.detail?.["matches"]).toBe(0);

    const folder = target([
      { role: "Tree", automationId: "folderTree" },
      { role: "TreeItem", name: "Folder" },
    ]);
    expect((await act({ type: "expand", target: folder })).ok).toBe(true);
    expect(
      (await act({ type: "get", target: folder, what: "state" })).value,
    ).toMatchObject({
      expanded: "expanded",
    });
    expect(
      (await act({ type: "expand", target: folder, state: "collapsed" })).ok,
    ).toBe(true);
  }, 60_000);

  test("two matches, a disabled button and a missing pattern are refused, and nothing is done", async () => {
    const twins = await act({
      type: "invoke",
      target: target([{ role: "Button", name: "Twin" }]),
    });
    expect(twins.error?.code).toBe("TARGET_NOT_FOUND");
    expect(twins.error?.detail?.["matches"]).toBe(2);
    expect(twins.error?.detail?.["candidates"]).toHaveLength(2);
    const second = await act({
      type: "find",
      target: target([{ role: "Button", name: "Twin", index: 1 }]),
    });
    expect(second.matches?.map((m) => m.automationId)).toEqual(["twinB"]);
    const disabled = await act({
      type: "invoke",
      target: byId("Button", "laterButton"),
    });
    expect(disabled.error?.code).toBe("TARGET_NOT_FOUND");
    expect(disabled.error?.detail?.["reason"]).toBe("disabled");
    const noInvoke = await act({
      type: "invoke",
      target: byId("Edit", "nameBox"),
    });
    expect(noInvoke.error?.code).toBe("UNSUPPORTED_ON_DESK");
  }, 60_000);

  test("a text target resolves in the window in front", async () => {
    expect(
      (
        await act({
          type: "focus_window",
          app: "powershell",
          title: "Desk v3 app",
        })
      ).ok,
    ).toBe(true);
    app.clear();
    expect(
      (await act({ type: "invoke", target: { by: "text", text: "Press me" } }))
        .ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
  }, 60_000);

  test("list_windows, window_state and highlight", async () => {
    const listed = await act({ type: "list_windows", app: "powershell" });
    expect(listed.windows?.some((w) => w.title === "Desk v3 app")).toBe(true);
    const minimized = await act({
      type: "window_state",
      app: "powershell",
      title: "Desk v3 app",
      state: "minimized",
    });
    expect(minimized.windows?.[0]?.state).toBe("minimized");
    const restored = await act({
      type: "window_state",
      app: "powershell",
      title: "Desk v3 app",
      state: "normal",
    });
    expect(restored.windows?.[0]?.state).toBe("normal");
    const lit = await act({
      type: "highlight",
      target: byId("Button", "pressButton"),
      durationMs: 300,
    });
    expect(lit.matches?.[0]?.automationId).toBe("pressButton");
  }, 60_000);

  test("snapshot with a scope answers desk-tree-v1", async () => {
    const result = await act({
      type: "snapshot",
      scope: { app: "powershell", title: "Desk v3 app" },
      maxNodes: 200,
    });
    expect(result.error).toBeUndefined();
    const tree = result.snapshot as DeskTreeSnapshot;
    expect(tree.format).toBe("desk-tree-v1");
    expect(tree.window?.title).toBe("Desk v3 app");
    const root = tree.nodes[0]!;
    expect(root.depth).toBe(0);
    const button = tree.nodes.find((n) => n.automationId === "pressButton");
    expect(button?.depth).toBe(1);
    expect(button?.parentRef).toBe(root.ref);
    expect(
      tree.nodes.some((n) => n.automationId === "secretBox" && n.value),
    ).toBe(false);
    // Tree refs are live: invoke the button by its ref.
    app.clear();
    expect(
      (await act({ type: "invoke", target: { by: "ref", ref: button!.ref } }))
        .ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
  }, 60_000);

  test("open_app opens a registered application and close_app closes it politely", async () => {
    const opened = await act({ type: "open_app", app: "notepad" }, 30_000);
    expect(opened.error).toBeUndefined();
    expect(opened.windows?.length).toBeGreaterThan(0);
    expect(opened.windows?.[0]?.processName?.toLowerCase()).toBe("notepad");
    const closed = await act({ type: "close_app", app: "notepad" });
    expect(closed.ok).toBe(true);
    expect(closed.text).toContain("closed");
    const switches = await act({
      type: "open_app",
      app: "notepad",
      args: ["/A"],
    });
    expect(switches.error?.code).toBe("SHELL_NOT_ALLOWED");
    expect(switches.error?.detail?.["reason"]).toBe("arguments_need_open_apps");
    const consoleProgram = await act({ type: "open_app", app: "ping" });
    expect(consoleProgram.error?.code).toBe("SHELL_NOT_ALLOWED");
    expect(consoleProgram.error?.detail?.["reason"]).toBe("console_program");
    const shell = await act({ type: "open_app", app: "cmd" });
    expect(shell.error?.code).toBe("SHELL_NOT_ALLOWED");
    const ps = await act({ type: "open_app", app: "powershell.exe" });
    expect(ps.error?.code).toBe("SHELL_NOT_ALLOWED");
    const unknown = await act({ type: "open_app", app: "no-such-app-18560" });
    expect(unknown.error?.code).toBe("TARGET_NOT_FOUND");
  }, 90_000);

  test("a version 2 caller of the same desk keeps the version 2 codes", async () => {
    const v2 = await guard.act({
      deskId: "desk-v3",
      fencingToken: "1",
      idempotencyKey: `v2-${++step}`,
      timeoutMs: 20_000,
      action: { type: "invoke", target: byId("Button", "laterButton") },
    });
    expect(v2.error?.code).toBe("TARGET_NOT_FOUND");
    expect(v2.error?.detail).toBeUndefined();
  }, 60_000);

  test("expectedWindow verifies live foreground and target windows atomically on type (BOFF-19528)", async () => {
    const nameBox = byId("Edit", "nameBox");
    expect(
      (await act({ type: "set_value", target: nameBox, value: "" })).ok,
    ).toBe(true);
    const found = await act({ type: "find", target: nameBox });
    expect(found.ok).toBe(true);
    const win = found.matches?.[0]?.window;
    expect(win?.app?.toLowerCase()).toBe("powershell.exe");
    expect(win?.processName?.toLowerCase()).toBe("powershell");

    // Mismatched app must refuse with UNEXPECTED_WINDOW without typing.
    const refused = await act({
      type: "type",
      target: nameBox,
      text: "should-not-type",
      expectedWindow: { app: "notepad.exe", processName: "notepad" },
    });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(
      await act({ type: "get", target: nameBox, what: "value" }),
    ).toMatchObject({
      ok: true,
      value: "",
    });

    // Matching expectedWindow succeeds and types into the target field.
    const allowed = await act({
      type: "type",
      target: nameBox,
      text: "bound-ok",
      expectedWindow: {
        app: win!.app!,
        processName: win!.processName!,
        ...(win?.title ? { windowTitle: win.title } : {}),
      },
    });
    expect(allowed.ok).toBe(true);
    expect(
      await act({ type: "get", target: nameBox, what: "value" }),
    ).toMatchObject({
      ok: true,
      value: "bound-ok",
    });
  }, 60_000);

  test("long type (3,500+ chars) delivers every character intact without drops (BOFF-18657)", async () => {
    // Build a 3,500+ character payload with indexed blocks, punctuation, and
    // non-ASCII Unicode so any dropped, duplicated, or reordered character is
    // caught immediately at its exact offset.
    const lines: string[] = [];
    for (let i = 0; i < 70; i++) {
      const idx = String(i).padStart(2, "0");
      lines.push(`[${idx}:abcdefghijklmnopqrstuvwxyz0123456789-é—END!]`);
    }
    const singleLineText = lines.join(" ");
    const multiLineText = lines.join("\n");
    expect(singleLineText.length).toBeGreaterThan(3_000);
    expect(multiLineText.length).toBeGreaterThan(3_000);

    // 1. Type 3,400+ characters into the WinForms test app's notesBox while
    // watch_input (S-16567 low-level hooks) is active; every character must
    // arrive and no injected keystroke may trigger a user-input pause event.
    // Read back via readNotesButton (in-process TextBox.Text) because Win32
    // UIA ValuePattern caps single-line Edit values at 2,000 characters.
    const notesBox = byId("Edit", "notesBox");
    expect(
      (await act({ type: "set_value", target: notesBox, value: "" })).ok,
    ).toBe(true);
    app.clear();
    const inputs: string[] = [];
    const stopWatch = desk.onUserInput((input) => void inputs.push(input.kind));
    try {
      await Bun.sleep(500);
      const t0 = performance.now();
      const typed = await act(
        { type: "type", target: notesBox, text: singleLineText },
        60_000,
      );
      const elapsedMs = Math.round(performance.now() - t0);
      expect(typed.error).toBeUndefined();
      expect(typed.ok).toBe(true);
      expect(
        (
          await act({
            type: "invoke",
            target: byId("Button", "readNotesButton"),
          })
        ).ok,
      ).toBe(true);
      const ev = await app.waitFor((e) => e.event === "notes");
      const actual = String(ev["text"] ?? "");
      console.log(
        `[BOFF-18657] TestApp long type: sent=${singleLineText.length} chars, received=${actual.length} chars in ${elapsedMs}ms`,
      );
      expect(actual.length).toBe(singleLineText.length);
      expect(actual).toBe(singleLineText);
      expect(inputs).toEqual([]);
    } finally {
      stopWatch();
    }

    // 2. Deliberately slow message loop (4ms sleep per WM_CHAR -> 64ms per
    // 16-char chunk): verify the consumption barrier waits for all characters
    // to be processed before returning, with zero drops and zero post-type sleep.
    const slowBox = byId("Edit", "slowBox");
    expect(
      (await act({ type: "set_value", target: slowBox, value: "" })).ok,
    ).toBe(true);
    app.clear();
    const slowText = Array.from(
      { length: 8 },
      (_, i) => `[${String(i).padStart(2, "0")}:slow-loop!!]`,
    ).join("");
    expect(slowText.length).toBe(128);
    const tSlow = performance.now();
    const typedSlow = await act(
      { type: "type", target: slowBox, text: slowText },
      60_000,
    );
    const slowElapsedMs = Math.round(performance.now() - tSlow);
    expect(typedSlow.error).toBeUndefined();
    expect(typedSlow.ok).toBe(true);
    expect(
      (await act({ type: "invoke", target: byId("Button", "readSlowButton") }))
        .ok,
    ).toBe(true);
    const slowEv = await app.waitFor((e) => e.event === "slow");
    const actualSlow = String(slowEv["text"] ?? "");
    console.log(
      `[BOFF-18657] Slow message loop type: sent=${slowText.length} chars, received=${actualSlow.length} chars in ${slowElapsedMs}ms`,
    );
    expect(actualSlow.length).toBe(slowText.length);
    expect(actualSlow).toBe(slowText);
    expect(slowElapsedMs).toBeGreaterThanOrEqual(450);

    // 3. Also verify a 3,400+ character multiline type into Notepad (the exact
    // repro app from BOFF-18657) via v3 get(what="text") (TextPattern).
    const notepad = spawn("notepad.exe", [], { stdio: "ignore" });
    try {
      expect(
        (
          await act({
            type: "window_state",
            app: "powershell",
            title: "Desk v3 app",
            state: "minimized",
          })
        ).ok,
      ).toBe(true);
      let editorRef: string | undefined;
      for (let attempt = 0; attempt < 20 && !editorRef; attempt++) {
        await Bun.sleep(400);
        const snap = await act({
          type: "snapshot",
          scope: { app: "notepad" },
          maxNodes: 200,
        });
        if (!snap.ok) continue;
        const tree = snap.snapshot as DeskTreeSnapshot;
        const node = tree.nodes.find(
          (n) =>
            n.role.toLowerCase() === "edit" ||
            n.role.toLowerCase() === "document",
        );
        editorRef = node?.ref;
      }
      expect(editorRef).toBeDefined();
      const t0 = performance.now();
      const typedNotepad = await act(
        {
          type: "type",
          target: { by: "ref", ref: editorRef! },
          text: multiLineText,
        },
        60_000,
      );
      const elapsedMs = Math.round(performance.now() - t0);
      expect(typedNotepad.error).toBeUndefined();
      expect(typedNotepad.ok).toBe(true);
      const gotNotepad = await act({
        type: "get",
        target: { by: "ref", ref: editorRef! },
        what: "text",
      });
      expect(gotNotepad.ok).toBe(true);
      const actualNotepad = String(gotNotepad.value ?? "").replace(
        /\r\n/g,
        "\n",
      );
      console.log(
        `[BOFF-18657] Notepad long type: sent=${multiLineText.length} chars, received=${actualNotepad.length} chars in ${elapsedMs}ms`,
      );
      expect(actualNotepad.length).toBe(multiLineText.length);
      expect(actualNotepad).toBe(multiLineText);
    } finally {
      notepad.kill();
      await act({
        type: "window_state",
        app: "powershell",
        title: "Desk v3 app",
        state: "normal",
      });
    }
  }, 120_000);

  test("native record hooks, click-swallowing pickPoint, and showRecording work on real Windows (BOFF-19528)", async () => {
    const caps = desk.capabilities();
    expect(caps.nativeRecordInput).toBe(true);
    expect(caps.nativePickPoint).toBe(true);
    expect(caps.recordingIndicator).toBe(true);
    expect(caps.enforcesExpectedWindow).toBe(true);

    // Recording indicator shows and clears cleanly without throwing.
    desk.showRecording({
      recordingId: "rec-win-test",
      label: "FluidGrids recording — Stop",
      since: new Date().toISOString(),
      holderKind: "workflow",
    });
    await Bun.sleep(500);
    expect(desk.recordingIndicator?.recordingId).toBe("rec-win-test");

    // onRecordInput installs low-level hooks and ignores our own injected SendInput.
    const recorded: unknown[] = [];
    const unsub = desk.onRecordInput((ev) => void recorded.push(ev));
    try {
      await Bun.sleep(500);
      const nameBox = byId("Edit", "nameBox");
      const typed = await act({
        type: "type",
        target: nameBox,
        text: "injected-check",
      });
      expect(typed.ok).toBe(true);
      const btn = await act({
        type: "find",
        target: byId("Button", "pressButton"),
      });
      expect(btn.ok).toBe(true);
      const b = btn.matches![0]!.bounds;
      const clicked = await act({
        type: "click",
        target: {
          by: "point",
          x: Math.round(b.x + b.w / 2),
          y: Math.round(b.y + b.h / 2),
        },
      });
      expect(clicked.ok).toBe(true);
      await Bun.sleep(300);
      // Injected clicks/keys via SendInput must never appear as local user input.
      expect(
        recorded.some(
          (e) =>
            typeof e === "object" &&
            e !== null &&
            "kind" in e &&
            (e.kind === "pointer" || e.kind === "key" || e.kind === "text"),
        ),
      ).toBe(false);
    } finally {
      unsub();
      desk.showRecording(null);
    }
    await Bun.sleep(300);
    expect(desk.recordingIndicator).toBeNull();

    // pickPoint installs temporary hooks and resolves null cleanly on timeout and abort.
    expect(await desk.pickPoint({ timeoutMs: 200 })).toBeNull();
    const ac = new AbortController();
    const pending = desk.pickPoint({ timeoutMs: 5_000, signal: ac.signal });
    await Bun.sleep(150);
    ac.abort();
    expect(await pending).toBeNull();
  }, 60_000);
});

/**
 * The desk meta's app scope (BOFF-18648) against the real helper: a TopMost
 * PowerShell fixture window ("powershell", not approved unless a test says
 * so) over a maximized Notepad ("notepad"). The backend is called directly
 * with `appScope` in its context, as the desk meta's manager calls it.
 */
describe.skipIf(!RUN)("the app scope on a real Windows desktop", () => {
  const app = new TestApp("test_app_v3.ps1");
  let plugin: VibePlugin;
  let desk: WindowsDeskBackend;
  let notepad: ChildProcess | null = null;
  let press: Bounds;

  const run = (action: DeskAction, apps?: string[]) => {
    // The SDK context does not declare `appScope`; the desk meta adds it.
    const context = {
      deskId: "desk-scope",
      signal: AbortSignal.timeout(30_000),
      paths: {},
      ...(apps ? { appScope: { apps } } : {}),
    };
    return desk.act(action, context);
  };

  const refusedFor = (app: string): DeskBackendResult => ({
    ok: false,
    error: {
      code: "LOCAL_CONSENT_OFF",
      message: `app '${app}' is not on the allow list`,
    },
  });

  const pressSelector = (app?: string): DeskSelectorTarget => ({
    by: "selector",
    ...(app ? { app } : {}),
    path: [{ role: "Button", automationId: "pressButton" }],
    platform: "uia",
  });

  const show = (state: "normal" | "minimized") =>
    run({
      type: "window_state",
      app: "powershell",
      title: "Desk v3 app",
      state,
    });

  const v2Snapshot = async (apps?: string[]): Promise<Snapshot> => {
    const result = await run({ type: "snapshot" }, apps);
    expect(result.error).toBeUndefined();
    return result.snapshot as Snapshot;
  };

  beforeAll(async () => {
    await app.start();
    const { host, providers } = fakeHost();
    plugin = createDeskWindowsPlugin()(profile());
    await plugin.onServerStart?.({}, host);
    desk = providers.find((p) => p.type === DESK_PROVIDER_TYPE)!
      .provider as WindowsDeskBackend;
    notepad = spawn("notepad.exe", [], { stdio: "ignore" });
    for (let i = 0; i < 40; i++) {
      const listed = await run({ type: "list_windows", app: "notepad" });
      if ((listed.windows?.length ?? 0) > 0) break;
      await Bun.sleep(250);
    }
    expect(
      (await run({ type: "window_state", app: "notepad", state: "maximized" }))
        .ok,
    ).toBe(true);
    expect((await show("normal")).ok).toBe(true);
    const found = await run({
      type: "find",
      target: pressSelector("powershell"),
    });
    expect(found.matches?.length).toBe(1);
    const b = found.matches![0]!.bounds;
    press = { x: b.x, y: b.y, width: b.w, height: b.h };
  }, 120_000);

  afterAll(async () => {
    notepad?.kill();
    await plugin?.onServerStop?.({ reason: "reload" });
    app.stop();
  });

  test("the backend declares the app scope", () => {
    expect(desk.enforcesAppScope).toBe(true);
  });

  test("a point in another app's window is refused before the click; an approved app's is clicked", async () => {
    app.clear();
    expect(
      await run({ type: "click", target: { by: "point", ...center(press) } }, [
        "notepad",
      ]),
    ).toEqual(refusedFor("powershell"));
    await Bun.sleep(500);
    expect(app.events.some((e) => e.event === "pressed")).toBe(false);
    expect(
      await run({ type: "click", target: { by: "point", ...center(press) } }, [
        "powershell.exe",
      ]),
    ).toEqual({ ok: true });
    await app.waitFor((e) => e.event === "pressed");
  }, 60_000);

  test("a ref, a window, a selector and a text target in another app are refused; patterns too", async () => {
    const unscoped = await v2Snapshot();
    const button = unscoped.elements.find(
      (e) => e.name === "Press me" && e.window === "Desk v3 app",
    );
    expect(button).toBeDefined();
    app.clear();
    expect(
      await run({ type: "click", target: { by: "ref", ref: button!.ref } }, [
        "notepad",
      ]),
    ).toEqual(refusedFor("powershell"));
    expect(
      await run(
        { type: "click", target: { by: "window", app: "powershell" } },
        ["notepad"],
      ),
    ).toEqual(refusedFor("powershell"));
    expect(
      (
        await run({ type: "invoke", target: pressSelector("powershell") }, [
          "notepad",
        ])
      ).error?.code,
    ).toBe("LOCAL_CONSENT_OFF");
    // A selector without an app searches only approved apps' windows.
    const unnamed = await run({ type: "find", target: pressSelector() }, [
      "notepad",
    ]);
    expect(unnamed.ok).toBe(true);
    expect(unnamed.matches).toEqual([]);
    expect(
      (
        await run(
          {
            type: "find",
            target: {
              by: "text",
              text: "Press me",
              region: {
                x: press.x,
                y: press.y,
                w: press.width,
                h: press.height,
              },
            },
          },
          ["notepad"],
        )
      ).matches,
    ).toEqual([]);
    expect(
      (
        await run(
          { type: "get", target: pressSelector("powershell"), what: "name" },
          ["notepad"],
        )
      ).error?.code,
    ).toBe("LOCAL_CONSENT_OFF");
    await Bun.sleep(500);
    expect(app.events.some((e) => e.event === "pressed")).toBe(false);
    // The same selector runs for an approved app.
    expect(
      (await run({ type: "invoke", target: pressSelector() }, ["powershell"]))
        .ok,
    ).toBe(true);
    await app.waitFor((e) => e.event === "pressed");
  }, 60_000);

  test("snapshots leave out other apps and covered elements", async () => {
    const listed = await run({ type: "list_windows", app: "powershell" });
    const w = listed.windows!.find((x) => x.title === "Desk v3 app")!.bounds;
    const scoped = await v2Snapshot(["notepad"]);
    expect(
      scoped.elements.some((e) => e.app.toLowerCase() === "powershell"),
    ).toBe(false);
    expect(
      scoped.windows.some((x) => x.app.toLowerCase() === "powershell"),
    ).toBe(false);
    // Nothing of Notepad that the TopMost fixture covers.
    for (const e of scoped.elements) {
      const c = center(e.bounds);
      expect({
        name: e.name,
        covered: c.x >= w.x && c.x < w.x + w.w && c.y >= w.y && c.y < w.y + w.h,
      }).toEqual({ name: e.name, covered: false });
    }
    const own = await v2Snapshot(["powershell"]);
    expect(own.elements.some((e) => e.name === "Press me")).toBe(true);
    expect(own.elements.some((e) => e.app.toLowerCase() === "notepad")).toBe(
      false,
    );
    const tree = await run({ type: "snapshot", maxNodes: 500 }, ["notepad"]);
    expect(tree.error).toBeUndefined();
    const nodes = (tree.snapshot as DeskTreeSnapshot).nodes;
    expect(nodes.some((n) => n.automationId === "pressButton")).toBe(false);
    expect(
      (
        await run(
          { type: "snapshot", scope: { app: "powershell" }, maxNodes: 50 },
          ["notepad"],
        )
      ).error?.code,
    ).toBe("LOCAL_CONSENT_OFF");
  }, 60_000);

  test("a screenshot shows only approved apps on top", async () => {
    const listed = await run({ type: "list_windows", app: "powershell" });
    const w = listed.windows!.find((x) => x.title === "Desk v3 app")!.bounds;
    const shot = await run({ type: "screenshot" }, ["notepad"]);
    expect(shot.ok).toBe(true);
    const png = shot.screenshotPng!;
    const p = center(press);
    expect(pixelAt(png, p.x, p.y)).toEqual([0, 0, 0]);
    // Notepad's text area to the right of the fixture shows.
    const free = {
      x: Math.min(w.x + w.w + 150, (await desk.connect()).width - 60),
      y: w.y + 200,
    };
    expect(pixelAt(png, free.x, free.y)).not.toEqual([0, 0, 0]);
    const other = await run({ type: "screenshot" }, ["powershell"]);
    expect(pixelAt(other.screenshotPng!, p.x, p.y)).not.toEqual([0, 0, 0]);
    expect(pixelAt(other.screenshotPng!, free.x, free.y)).toEqual([0, 0, 0]);
  }, 60_000);

  test("window actions and list_windows hold the scope", async () => {
    const listed = await run({ type: "list_windows" }, ["notepad"]);
    expect(listed.ok).toBe(true);
    expect(
      listed.windows!.every((x) => x.processName?.toLowerCase() === "notepad"),
    ).toBe(true);
    for (const action of [
      { type: "list_windows", app: "powershell" },
      { type: "focus_window", app: "powershell" },
      { type: "close_app", app: "powershell" },
      { type: "window_state", app: "powershell", state: "minimized" },
      { type: "open_app", app: "mspaint" },
    ] as DeskAction[]) {
      const result = await run(action, ["notepad"]);
      expect({ action: action.type, code: result.error?.code }).toEqual({
        action: action.type,
        code: "LOCAL_CONSENT_OFF",
      });
    }
  }, 60_000);

  test("typing reaches only an approved app in front; system keys are refused", async () => {
    expect((await show("minimized")).ok).toBe(true);
    try {
      expect(
        (await run({ type: "focus_window", app: "notepad" }, ["notepad"])).ok,
      ).toBe(true);
      const snap = await v2Snapshot(["notepad"]);
      const edit = snap.elements.find(
        (e) => e.role === "edit" || e.role === "document",
      );
      expect(edit).toBeDefined();
      const text = "scoped typing";
      expect(
        await run(
          { type: "type", target: { by: "ref", ref: edit!.ref }, text },
          ["notepad"],
        ),
      ).toEqual({ ok: true });
      await Bun.sleep(300);
      const after = (await v2Snapshot(["notepad"])).elements.find(
        (e) => e.role === edit!.role,
      );
      expect(after?.value).toContain(text);
      // The app in front is Notepad, so a scope without it types nothing.
      expect(await run({ type: "type", text: "x" }, ["powershell"])).toEqual(
        refusedFor("notepad"),
      );
      for (const keys of [
        ["Meta+r"],
        ["Control+Alt+t"],
        ["AltRight+t"],
        ["Alt+Tab"],
      ]) {
        expect(
          (await run({ type: "key", keys }, ["notepad"])).error?.code,
        ).toBe("LOCAL_CONSENT_OFF");
      }
      expect(
        await run({ type: "key", keys: ["Control+a", "Delete"] }, ["notepad"]),
      ).toEqual({ ok: true });
    } finally {
      expect((await show("normal")).ok).toBe(true);
    }
  }, 60_000);

  test("scoped screenshot never leaks pixels behind a transparent non-layered window (BOFF-18783 / DR10)", async () => {
    const screenInfo = await desk.connect();
    const toPng = (box: Bounds): Bounds => ({
      x: box.x - screenInfo.left,
      y: box.y - screenInfo.top,
      width: box.width,
      height: box.height,
    });
    const dir = tempDir("desk-glass-canary-");
    const canary = await startCanaryExe(
      dir,
      "canary_unapproved",
      `using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class Program {
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [STAThread]
    public static void Main() {
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Form f = new Form();
        f.FormBorderStyle = FormBorderStyle.None;
        f.StartPosition = FormStartPosition.Manual;
        f.Location = new Point(80, 80);
        f.Size = new Size(560, 440);
        f.BackColor = Color.FromArgb(255, 0, 255);
        f.ShowInTaskbar = false;
        f.Shown += delegate {
            Console.WriteLine("{\\"event\\":\\"ready\\"}");
            Console.Out.Flush();
        };
        Application.Run(f);
    }
}
`,
    );
    const glass = new TestApp("glass_app.ps1");
    try {
      const ready = await glass.start();
      // Prove the approved window genuinely uses compositor transparency
      // without WS_EX_LAYERED or a window region.
      expect(ready["dwmHr"]).toBe(0);
      expect(ready["layered"]).toBe(false);
      expect(ready["shaped"]).toBe(false);
      // Minimize Desk v3 app so only glass_app (powershell, TopMost) sits over
      // canary_unapproved (magenta, unapproved).
      expect((await show("minimized")).ok).toBe(true);
      await Bun.sleep(250);
      const listed = await run({ type: "list_windows", app: "powershell" });
      const gw = listed.windows?.find((x) => x.title === "Desk glass app");
      expect(gw).toBeDefined();
      const glassBox: Bounds = {
        x: gw!.bounds.x,
        y: gw!.bounds.y,
        width: gw!.bounds.w,
        height: gw!.bounds.h,
      };
      // Unscoped screenshot confirms the magenta canary actually shows
      // THROUGH the non-layered glass band inside Desk glass app itself (not
      // merely outside the glass window).
      const glassInterior = toPng({
        x: Number(ready["glassBoxX"]),
        y: Number(ready["glassBoxY"]),
        width: Number(ready["glassBoxW"]),
        height: Number(ready["glassBoxH"]),
      });
      const canaryRegion = toPng({ x: 80, y: 80, width: 560, height: 440 });
      const unscoped = await run({ type: "screenshot" });
      expect(unscoped.ok).toBe(true);
      const sampleGlass = pixelAt(
        unscoped.screenshotPng!,
        glassInterior.x + 20,
        glassInterior.y + 20,
      );
      const leakedUnscoped = countMagentaIn(
        unscoped.screenshotPng!,
        glassInterior,
      );
      console.log(
        `[BOFF-18783] Unscoped magenta pixels through glass interior: ${leakedUnscoped}, sample=${JSON.stringify(sampleGlass)}`,
      );
      expect(leakedUnscoped).toBeGreaterThan(500);

      // Scoped screenshot (only powershell approved): per-window composition
      // must capture the approved green marker while leaking ZERO magenta pixels
      // behind the non-layered DWM glass window.
      const t0 = performance.now();
      const shot = await run({ type: "screenshot" }, ["powershell"]);
      const elapsedMs = Math.round(performance.now() - t0);
      console.log(
        `[BOFF-18783] Windows scoped screenshot (glass): ${elapsedMs}ms`,
      );
      expect(shot.ok).toBe(true);
      const png = shot.screenshotPng!;
      expect(countMagentaIn(png, canaryRegion)).toBe(0);
      // Confirm the approved window's opaque green marker rectangle was captured.
      const greenPixel = pixelAt(
        png,
        Number(ready["greenX"]) - screenInfo.left,
        Number(ready["greenY"]) - screenInfo.top,
      );
      expect(greenPixel[0]!).toBeLessThan(50);
      expect(greenPixel[1]!).toBeGreaterThan(150);
      expect(greenPixel[2]!).toBeLessThan(50);
      const decoded = decodePng(png);
      let greenHits = 0;
      for (
        let y = Math.max(0, glassBox.y);
        y < Math.min(decoded.height, glassBox.y + glassBox.height);
        y++
      ) {
        const row = decoded.rows[y]!;
        for (
          let x = Math.max(0, glassBox.x);
          x < Math.min(decoded.width, glassBox.x + glassBox.width);
          x++
        ) {
          const at = x * decoded.channels;
          if (row[at]! < 50 && row[at + 1]! > 150 && row[at + 2]! < 50)
            greenHits++;
        }
      }
      expect(greenHits).toBeGreaterThan(500);
    } finally {
      glass.stop();
      canary.stop();
      expect((await show("normal")).ok).toBe(true);
    }
  }, 120_000);

  test("scoped screenshot never leaks pixels of a transient window flashing during capture (BOFF-18783 / DR10)", async () => {
    const screenInfo = await desk.connect();
    const dir = tempDir("desk-flash-canary-");
    // Place the flasher over the right side of Desk v3 app so `press` (left
    // side) remains uncovered and proves approved pixels are actually composed
    // while zero canary pixels leak during flashing.
    const flashX = press.x + screenInfo.left + press.width + 20;
    const flasher = await startCanaryExe(
      dir,
      "flash_unapproved",
      `using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class Program {
    private const int SW_HIDE = 0;
    private const int SW_SHOWNOACTIVATE = 4;
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [STAThread]
    public static void Main() {
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Form f = new Form();
        f.FormBorderStyle = FormBorderStyle.None;
        f.StartPosition = FormStartPosition.Manual;
        f.Location = new Point(${flashX}, 100);
        f.Size = new Size(420, 480);
        f.BackColor = Color.FromArgb(255, 0, 255);
        f.TopMost = true;
        f.ShowInTaskbar = false;
        bool visible = true;
        Timer t = new Timer();
        t.Interval = 5;
        t.Tick += delegate {
            visible = !visible;
            ShowWindow(f.Handle, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
        };
        f.Shown += delegate {
            Console.WriteLine("{\\"event\\":\\"ready\\",\\"left\\":" + f.Left + ",\\"top\\":" + f.Top + ",\\"width\\":" + f.Width + ",\\"height\\":" + f.Height + "}");
            Console.Out.Flush();
            t.Start();
        };
        Application.Run(f);
    }
}
`,
    );
    try {
      const flashBounds: Bounds = {
        x: Math.max(0, Number(flasher.ready["left"]) - screenInfo.left),
        y: Math.max(0, Number(flasher.ready["top"]) - screenInfo.top),
        width: Number(flasher.ready["width"]),
        height: Number(flasher.ready["height"]),
      };
      const fullCanvas: Bounds = {
        x: 0,
        y: 0,
        width: screenInfo.width,
        height: screenInfo.height,
      };
      // Positive control: prove the flashing unapproved canary actually paints
      // magenta over the approved window on unscoped screenshots.
      let unscopedMagenta = 0;
      for (let i = 0; i < 20 && unscopedMagenta <= 500; i++) {
        const unscoped = await run({ type: "screenshot" });
        expect(unscoped.ok).toBe(true);
        unscopedMagenta = Math.max(
          unscopedMagenta,
          countMagentaIn(unscoped.screenshotPng!, flashBounds),
        );
        if (unscopedMagenta <= 500) {
          await Bun.sleep(15);
        }
      }
      console.log(
        `[BOFF-18783] Flashing canary positive control (unscoped magenta): ${unscopedMagenta}`,
      );
      expect(unscopedMagenta).toBeGreaterThan(500);
      const marker = center(press);
      let succeeded = 0;
      let sawApprovedPixels = false;
      const times: number[] = [];
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const shot = await run({ type: "screenshot" }, ["powershell"]);
        times.push(Math.round(performance.now() - t0));
        if (shot.ok) {
          succeeded++;
          expect(countMagentaIn(shot.screenshotPng!, fullCanvas)).toBe(0);
          const p = pixelAt(shot.screenshotPng!, marker.x, marker.y);
          if (p[0]! !== 0 || p[1]! !== 0 || p[2]! !== 0) {
            sawApprovedPixels = true;
          }
        } else {
          expect(shot.error?.code).toBe("DESK_OFFLINE");
        }
      }
      console.log(
        `[BOFF-18783] Windows scoped screenshot (flashing, ${succeeded}/10 ok, approvedPixels=${sawApprovedPixels}): ${times.join(",")}ms`,
      );
      expect(succeeded).toBeGreaterThan(0);
      expect(sawApprovedPixels).toBe(true);
    } finally {
      flasher.stop();
    }
  }, 120_000);

  test("native Win32 CredWriteW/CredDeleteW stages and deletes RDP credentials over stdin JSON without overwriting existing entries (H2 / M4 / BOFF-19434)", async () => {
    const helper = await (
      desk as unknown as {
        ensureHelper(): Promise<{
          request(
            op: string,
            args?: Record<string, unknown>,
            signal?: AbortSignal,
          ): Promise<Record<string, unknown>>;
        }>;
      }
    ).ensureHelper();
    const target = `TERMSRV/vibe-test-${Date.now()}.invalid`;
    try {
      // Ensure clean slate (idempotent delete when absent).
      const clean = await helper.request(
        "cred_delete",
        { target },
        AbortSignal.timeout(10_000),
      );
      expect(clean["notFound"]).toBe(true);

      // Stage credential via native CredWriteW (never argv or env).
      const staged = await helper.request(
        "cred_write",
        {
          target,
          username: "CORP\\rpabot",
          password: "Win32CredWrite!Test#2026",
        },
        AbortSignal.timeout(10_000),
      );
      expect(staged["staged"]).toBe(true);
      expect(staged["exists"]).toBe(false);

      // M4: second write to the same target must refuse to overwrite existing entry.
      const dup = await helper.request(
        "cred_write",
        {
          target,
          username: "CORP\\other",
          password: "OtherPassword!2026",
        },
        AbortSignal.timeout(10_000),
      );
      expect(dup["staged"]).toBe(false);
      expect(dup["exists"]).toBe(true);

      // Delete staged credential via native CredDeleteW.
      const deleted = await helper.request(
        "cred_delete",
        { target },
        AbortSignal.timeout(10_000),
      );
      expect(deleted["deleted"]).toBe(true);

      // Second delete is idempotent.
      const again = await helper.request(
        "cred_delete",
        { target },
        AbortSignal.timeout(10_000),
      );
      expect(again["notFound"]).toBe(true);

      // SafeCredTarget must reject trailing newline (anchored with \A...\z).
      let badTargetErr: unknown;
      try {
        await helper.request(
          "cred_delete",
          { target: `${target}\n` },
          AbortSignal.timeout(10_000),
        );
      } catch (err) {
        badTargetErr = err;
      }
      expect(badTargetErr).toBeInstanceOf(Error);
      expect((badTargetErr as Error).message).toMatch(/TERMSRV/);
    } finally {
      await helper
        .request("cred_delete", { target }, AbortSignal.timeout(5_000))
        .catch(() => undefined);
    }
  }, 60_000);

  test("scoped screenshot blacks out affected window when UIA secret field reports empty bounds (M3 / BOFF-19434)", async () => {
    const screenInfo = await desk.connect();
    const dir = tempDir("desk-unmaskable-secret-");
    const app = await startCanaryExe(
      dir,
      "unmaskable_secret_app",
      `using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Provider;
using System.Windows.Forms;
public class EmptyBoundsSecretChild : IRawElementProviderFragment {
    private readonly IRawElementProviderFragmentRoot root;
    public EmptyBoundsSecretChild(IRawElementProviderFragmentRoot root) { this.root = root; }
    public ProviderOptions ProviderOptions { get { return ProviderOptions.ServerSideProvider; } }
    public IRawElementProviderSimple HostRawElementProvider { get { return null; } }
    public object GetPatternProvider(int patternId) { return null; }
    public object GetPropertyValue(int propertyId) {
        if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return ControlType.Edit.Id;
        if (propertyId == AutomationElementIdentifiers.NameProperty.Id) return "Secret Password";
        if (propertyId == AutomationElementIdentifiers.IsPasswordProperty.Id) return true;
        if (propertyId == AutomationElementIdentifiers.IsOffscreenProperty.Id) return false;
        if (propertyId == AutomationElementIdentifiers.IsControlElementProperty.Id) return true;
        if (propertyId == AutomationElementIdentifiers.IsContentElementProperty.Id) return true;
        return null;
    }
    public Rect BoundingRectangle { get { return Rect.Empty; } }
    public IRawElementProviderFragmentRoot FragmentRoot { get { return root; } }
    public IRawElementProviderSimple[] GetEmbeddedFragmentRoots() { return null; }
    public int[] GetRuntimeId() { return new int[] { AutomationInteropProvider.AppendRuntimeId, 1 }; }
    public IRawElementProviderFragment Navigate(NavigateDirection direction) {
        return direction == NavigateDirection.Parent ? root : null;
    }
    public void SetFocus() {}
}
public class EmptyBoundsSecretRoot : IRawElementProviderFragmentRoot {
    private readonly IntPtr hwnd;
    private readonly EmptyBoundsSecretChild child;
    public EmptyBoundsSecretRoot(IntPtr hwnd) {
        this.hwnd = hwnd;
        this.child = new EmptyBoundsSecretChild(this);
    }
    public ProviderOptions ProviderOptions { get { return ProviderOptions.ServerSideProvider; } }
    public IRawElementProviderSimple HostRawElementProvider {
        get { return AutomationInteropProvider.HostProviderFromHandle(hwnd); }
    }
    public object GetPatternProvider(int patternId) { return null; }
    public object GetPropertyValue(int propertyId) {
        if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return ControlType.Pane.Id;
        if (propertyId == AutomationElementIdentifiers.IsControlElementProperty.Id) return true;
        if (propertyId == AutomationElementIdentifiers.IsContentElementProperty.Id) return true;
        return null;
    }
    public Rect BoundingRectangle { get { return Rect.Empty; } }
    public IRawElementProviderFragmentRoot FragmentRoot { get { return this; } }
    public IRawElementProviderSimple[] GetEmbeddedFragmentRoots() { return null; }
    public int[] GetRuntimeId() { return null; }
    public IRawElementProviderFragment Navigate(NavigateDirection direction) {
        if (direction == NavigateDirection.FirstChild || direction == NavigateDirection.LastChild) return child;
        return null;
    }
    public void SetFocus() {}
    public IRawElementProviderFragment ElementProviderFromPoint(double x, double y) { return null; }
    public IRawElementProviderFragment GetFocus() { return null; }
}
public class EmptyBoundsSecretControl : Control {
    private const int WM_GETOBJECT = 0x003D;
    private EmptyBoundsSecretRoot provider;
    protected override void WndProc(ref Message m) {
        if (m.Msg == WM_GETOBJECT && (int)m.LParam == AutomationInteropProvider.RootObjectId) {
            if (provider == null) provider = new EmptyBoundsSecretRoot(this.Handle);
            m.Result = AutomationInteropProvider.ReturnRawElementProvider(this.Handle, m.WParam, m.LParam, provider);
            return;
        }
        base.WndProc(ref m);
    }
}
public static class Program {
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [STAThread]
    public static void Main() {
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Form f = new Form();
        f.Text = "Unmaskable Secret Canary";
        f.StartPosition = FormStartPosition.Manual;
        f.Location = new System.Drawing.Point(120, 120);
        f.Size = new System.Drawing.Size(360, 220);
        f.BackColor = Color.FromArgb(255, 0, 255);
        f.TopMost = true;
        EmptyBoundsSecretControl box = new EmptyBoundsSecretControl();
        box.Location = new System.Drawing.Point(20, 20);
        box.Size = new System.Drawing.Size(200, 30);
        box.BackColor = Color.FromArgb(255, 0, 255);
        f.Controls.Add(box);
        f.Shown += delegate {
            Console.WriteLine("{\\"event\\":\\"ready\\",\\"left\\":" + f.Left + ",\\"top\\":" + f.Top + ",\\"width\\":" + f.Width + ",\\"height\\":" + f.Height + "}");
            Console.Out.Flush();
        };
        Application.Run(f);
    }
}
`,
      [
        "WPF\\UIAutomationProvider.dll",
        "WPF\\UIAutomationTypes.dll",
        "WPF\\WindowsBase.dll",
      ],
    );
    try {
      const appBounds: Bounds = {
        x: Math.max(0, Number(app.ready["left"]) - screenInfo.left),
        y: Math.max(0, Number(app.ready["top"]) - screenInfo.top),
        width: Number(app.ready["width"]),
        height: Number(app.ready["height"]),
      };
      // Give the window a brief moment to paint and register with UIA.
      await Bun.sleep(250);
      const shot = await run({ type: "screenshot" }, ["unmaskable_secret_app"]);
      if (!shot.ok) {
        throw new Error(
          `scoped screenshot failed: ${JSON.stringify(shot.error)}`,
        );
      }
      // Because the password field reported Rectangle.Empty bounds, the entire
      // affected window must be blacked out (zero magenta pixels rendered).
      expect(countMagentaIn(shot.screenshotPng!, appBounds)).toBe(0);
    } finally {
      app.stop();
    }
  }, 120_000);
});
