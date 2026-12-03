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
 * Own-machine safety hooks for the desk meta (BOFF-16567): `activeApp`
 * names the app in front, so the meta can enforce the person's app allow
 * list (without it the meta refuses every screen action on this desk), and
 * `showIndicator` shows or hides the "Steward in control" indicator: an
 * orange border around every screen, a label naming the Steward and a tray
 * icon with "Stop Steward". The helper also holds the kill hotkey
 * Ctrl+Alt+Shift+K; the hotkey and the tray menu arrive as helper events
 * (`onEvent`), and the plugin presses the meta's kill switch.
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
  type HelperEvent,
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
  /** Kill hotkey, tray "Stop Steward" and notices from the helper. */
  onEvent?: (event: HelperEvent) => void;
}

/** The app in front, as the desk meta's app allow list reads it. */
export interface WindowsAppInfo {
  /** Process name without `.exe`, e.g. "notepad" (what `focus_window` takes). */
  name: string;
  /** The executable's file name, e.g. "notepad.exe". */
  bundleId?: string;
}

/** What the desk meta asks the indicator to show; null hides it. */
export interface WindowsIndicatorState {
  stewardId: string;
  stewardName: string;
  since: string;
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
  /** The indicator the meta last asked for; a restarted helper shows it again. */
  private indicator: WindowsIndicatorState | null = null;
  private helperStarts = 0;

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

  /**
   * The app of the window in front, for the desk meta's app allow list.
   * Null when no window is in front (the desktop, or a UAC prompt). Throws
   * when the helper cannot tell; the meta then refuses the action.
   */
  async activeApp(signal: AbortSignal): Promise<WindowsAppInfo | null> {
    const helper = await this.ensureHelper();
    const reply = await helper.request("active_app", {}, signal);
    const app = reply["app"];
    if (typeof app !== "object" || app === null) return null;
    const record = app as Record<string, unknown>;
    const name = typeof record["name"] === "string" ? record["name"] : "";
    if (!name) return null;
    return {
      name,
      ...(typeof record["exe"] === "string" && record["exe"]
        ? { bundleId: record["exe"] }
        : {}),
    };
  }

  /**
   * Show the "Steward in control" indicator, or hide it with null. Does not
   * wait for the helper, and starts it if it is not running, so the person
   * sees who is in control before the first action.
   */
  showIndicator(state: WindowsIndicatorState | null): void {
    this.indicator = state;
    if (this.closed) return;
    void this.sendIndicator().catch(() => {
      /* the helper is down; a restarted one shows the indicator again */
    });
  }

  private async sendIndicator(): Promise<void> {
    const helper = await this.ensureHelper();
    await helper.request("indicator", {
      state: this.indicator
        ? {
            stewardName: this.indicator.stewardName,
            since: this.indicator.since,
          }
        : null,
    });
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
        ...(this.options.onEvent ? { onEvent: this.options.onEvent } : {}),
      })
        .then((helper) => {
          if (this.closed) {
            helper.kill();
            throw new WindowsUnavailableError("the Windows desk is stopped");
          }
          this.helper = helper;
          this.helperStarts += 1;
          // A helper that restarted (it died, or hung behind an application)
          // shows the indicator again before any action, so the person never
          // loses sight of who is in control.
          if (this.helperStarts > 1 && this.indicator) {
            void helper
              .request("indicator", {
                state: {
                  stewardName: this.indicator.stewardName,
                  since: this.indicator.since,
                },
              })
              .catch(() => {
                /* reported by the next action */
              });
          }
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
