/**
 * The Windows desk backend (BOFF-16566): a person's own Windows PC, behind
 * the common desk contract (`@vibecontrols/plugin-sdk/desk`).
 *
 * The `vibe-plugin-desk` meta wraps this backend in the SDK desk guard, so
 * fencing, idempotency, workspace-folder confinement, timeouts, `UNTRUSTED`
 * provenance, local consent and the kill switch are not handled here.
 *
 * Screen actions go to ONE long-lived helper process (`helper.ts`) that
 * holds a UI Automation client. File and shell actions run here, on the
 * paths the guard confined.
 *
 * - `snapshot` lists what is on screen from the UI Automation tree, each
 *   element with a ref (`e1`, `e2`, ...). Refs are the default target;
 *   points are the fallback, and `{ by: "window" }` picks a top-level window
 *   by process name and title. A ref lives in the helper until the next
 *   snapshot, and is checked again (still there, still on screen) before
 *   each use.
 * - Input is `SendInput`: the pointer is placed on the target, then the
 *   button, wheel or keys are sent, as a person's would be.
 * - `screenshot` captures every monitor with the screen capture API and
 *   boxes out password fields and fields labelled as secrets, found through
 *   UI Automation, before the image leaves the helper (spec §5.8). When UI
 *   Automation is unavailable the image is returned with a warning in
 *   `text`, so the gateway runs its own PII pass.
 * - Coordinates are physical pixels of the screenshot: (0, 0) is its top
 *   left corner, which is the virtual screen's, also with several monitors.
 *
 * There is one screen, so every desk id served by one backend shares it.
 */
import type {
  ConfinedPaths,
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskErrorCode,
  DeskTarget,
} from "@vibecontrols/plugin-sdk/desk";

import {
  defaultPowerShell,
  deskEnv,
  helperCommand as buildHelperCommand,
} from "./env.js";
import {
  readConfinedFile,
  runShell,
  type ShellLauncher,
  writeConfinedFile,
} from "./files.js";
import {
  HelperError,
  type HelperInfo,
  type HelperOptions,
  type HelperReply,
  helperScriptPath,
  WindowsHelper,
  WindowsUnavailableError,
} from "./helper.js";
import { checkTypedText, parseKeys, scrollNotches } from "./keys.js";

export const WINDOWS_ACTIONS = [
  "screenshot",
  "snapshot",
  "click",
  "type",
  "key",
  "scroll",
  "focus_window",
  "shell",
  "read_file",
  "write_file",
] as const satisfies readonly DeskActionType[];

/** Mirrors the limits in helper/DeskWindowsHelper.cs. */
export const WINDOWS_LIMITS = {
  maxElements: 500,
  maxText: 20_000,
} as const;

/** Starts the helper. Tests replace it. */
export type HelperStarter = (options: HelperOptions) => Promise<WindowsHelper>;

export interface WindowsDeskOptions {
  /** Windows PowerShell 5.1 (default: %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe). */
  powershell?: string;
  /** Replaces the helper command entirely. Tests only. */
  helperCommand?: readonly string[];
  /** Environment the helper and shell commands start from (default: process.env, filtered). */
  env?: NodeJS.ProcessEnv;
  start?: HelperStarter;
  startTimeoutMs?: number;
  abortGraceMs?: number;
  /** Replaces cmd.exe for `shell`. Tests only. */
  shell?: ShellLauncher;
}

const fail = (code: DeskErrorCode, message: string): DeskBackendResult => ({
  ok: false,
  error: { code, message },
});

function targetArg(target: DeskTarget): Record<string, unknown> {
  switch (target.by) {
    case "ref":
      return { by: "ref", ref: target.ref };
    case "point":
      return { by: "point", x: target.x, y: target.y };
    case "window":
      return target.title === undefined
        ? { by: "window", app: target.app }
        : { by: "window", app: target.app, title: target.title };
  }
}

/** The `screenshot` warning when secret fields could not be masked. */
export const UNMASKED_WARNING =
  "secret fields were not masked: UI Automation is unavailable";

export class WindowsDeskBackend implements DeskBackend {
  readonly kind = "windows";
  readonly actions: readonly DeskActionType[] = WINDOWS_ACTIONS;

  private helper: WindowsHelper | null = null;
  private starting: Promise<WindowsHelper> | null = null;
  private closed = false;
  private readonly env: Record<string, string>;

  constructor(private readonly options: WindowsDeskOptions = {}) {
    this.env = deskEnv(options.env ?? process.env);
  }

  /** The helper command line. */
  get helperCommand(): readonly string[] {
    return (
      this.options.helperCommand ??
      buildHelperCommand(
        this.options.powershell ?? defaultPowerShell(this.env),
        helperScriptPath(),
      )
    );
  }

  /**
   * Start the helper now and report the screen. Throws
   * WindowsUnavailableError when it cannot start; the plugin uses this to
   * refuse to start.
   */
  async connect(): Promise<HelperInfo> {
    const helper = await this.ensureHelper();
    return helper.info;
  }

  async act(
    action: DeskAction,
    context: { deskId: string; signal: AbortSignal; paths: ConfinedPaths },
  ): Promise<DeskBackendResult> {
    if (this.closed) return fail("DESK_OFFLINE", "the Windows desk is stopped");
    try {
      switch (action.type) {
        case "read_file":
          return await readConfinedFile(context.paths.path, action.maxBytes);
        case "write_file":
          return await writeConfinedFile(context.paths.path, action.content);
        case "shell":
          return await runShell({
            command: action.command,
            cwd: context.paths.cwd,
            timeoutMs: action.timeoutMs,
            env: this.env,
            signal: context.signal,
            ...(this.options.shell ? { launcher: this.options.shell } : {}),
          });
        default:
          return await this.screenAction(action, context.signal);
      }
    } catch (err) {
      if (err instanceof HelperError) return fail(err.code, err.message);
      if (err instanceof WindowsUnavailableError) {
        return fail("DESK_OFFLINE", err.message);
      }
      return fail(
        "DESK_OFFLINE",
        (err instanceof Error ? err.message : String(err)).slice(0, 200),
      );
    }
  }

  /** Stop the helper. Safe to call twice; later actions are refused. */
  async close(): Promise<void> {
    this.closed = true;
    const starting = this.starting;
    this.starting = null;
    this.helper?.kill();
    this.helper = null;
    if (starting) {
      try {
        (await starting).kill();
      } catch {
        /* it never started */
      }
    }
  }

  // -------------------------------------------------------------------------

  private ensureHelper(): Promise<WindowsHelper> {
    if (this.closed) {
      return Promise.reject(
        new WindowsUnavailableError("the Windows desk is stopped"),
      );
    }
    if (this.helper?.alive) return Promise.resolve(this.helper);
    this.helper = null;
    if (!this.starting) {
      const start = this.options.start ?? WindowsHelper.start;
      this.starting = start({
        command: this.helperCommand,
        env: this.env,
        ...(this.options.startTimeoutMs !== undefined
          ? { startTimeoutMs: this.options.startTimeoutMs }
          : {}),
        ...(this.options.abortGraceMs !== undefined
          ? { abortGraceMs: this.options.abortGraceMs }
          : {}),
      })
        .then((helper) => {
          if (this.closed) {
            helper.kill();
            throw new WindowsUnavailableError("the Windows desk is stopped");
          }
          this.helper = helper;
          return helper;
        })
        .finally(() => {
          this.starting = null;
        });
    }
    return this.starting;
  }

  private async screenAction(
    action: Exclude<DeskAction, { type: "read_file" | "write_file" | "shell" }>,
    signal: AbortSignal,
  ): Promise<DeskBackendResult> {
    // Checked before the helper starts, so a bad request never waits for it.
    const keys = action.type === "key" ? parseKeys(action.keys) : null;
    const text = action.type === "type" ? checkTypedText(action.text) : null;

    const helper = await this.ensureHelper();
    const call = (
      op: string,
      args: Record<string, unknown> = {},
    ): Promise<HelperReply> => helper.request(op, args, signal);

    switch (action.type) {
      case "screenshot": {
        const reply = await call("screenshot");
        const png = typeof reply["png"] === "string" ? reply["png"] : "";
        if (!png) return fail("DESK_OFFLINE", "the screenshot was empty");
        return {
          ok: true,
          screenshotPng: new Uint8Array(Buffer.from(png, "base64")),
          ...(typeof reply["unmasked"] === "string"
            ? { text: UNMASKED_WARNING }
            : {}),
        };
      }

      case "snapshot": {
        const reply = await call("snapshot");
        return {
          ok: true,
          snapshot: reply["snapshot"],
          text: typeof reply["text"] === "string" ? reply["text"] : "",
        };
      }

      case "click": {
        await call("click", {
          target: targetArg(action.target),
          button: action.button ?? "left",
          count: action.count ?? 1,
        });
        return { ok: true };
      }

      case "type": {
        await call("type", {
          text,
          ...(action.target ? { target: targetArg(action.target) } : {}),
        });
        return { ok: true };
      }

      case "key": {
        await call("key", { combos: keys });
        return { ok: true };
      }

      case "scroll": {
        await call("scroll", {
          notchesX: scrollNotches(action.dx),
          notchesY: scrollNotches(action.dy),
          ...(action.target ? { target: targetArg(action.target) } : {}),
        });
        return { ok: true };
      }

      case "focus_window": {
        const reply = await call("focus_window", {
          app: action.app,
          ...(action.title !== undefined ? { title: action.title } : {}),
        });
        return {
          ok: true,
          ...(typeof reply["title"] === "string"
            ? { text: reply["title"] }
            : {}),
        };
      }

      default:
        return fail("DESK_OFFLINE", `a Windows desk cannot ${action.type}`);
    }
  }
}
