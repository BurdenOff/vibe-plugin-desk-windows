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
 * `onUserInput` (S-16567) reports the person's own mouse and keyboard input
 * to the desk meta, which pauses a session on it when the person's
 * pause-on-input setting is on. While anyone subscribes, the helper holds
 * low-level input hooks that ignore injected input (`LLMHF_INJECTED`,
 * `LLKHF_INJECTED`): this desk's own `SendInput` and a live-view takeover
 * never count as the person's.
 *
 * App scope (BOFF-18648, the desk meta's `enforcesAppScope` from
 * BOFF-18156): on a person's own machine the meta passes the apps the person
 * approved as `context.appScope`, and every screen request carries it to the
 * helper as `appScope`. The helper then refuses any target outside the
 * approved apps (points by the window that receives the input there, refs,
 * windows, selectors, text, and the control pattern actions that reach
 * background windows), types and presses keys only into an approved app in
 * front that does not change, leaves other apps out of snapshots and blacks
 * them out of screenshots. Every such refusal is `LOCAL_CONSENT_OFF` with
 * `app '<name>' is not on the allow list`, so the meta audits the app. A
 * `key` combination that Windows handles instead of the app in front (the
 * Windows key, Ctrl+Alt and AltGr chords, Alt+Tab, Ctrl+Esc, Print Screen,
 * launcher keys) is refused before anything is pressed.
 *
 * There is one screen, so every desk id served by one backend shares it.
 *
 * Desk contract v3 (BOFF-18560): `capabilities()` reports the actions, the
 * target kinds (`selector` with platform `uia`, and `text` read from UI
 * Automation, besides ref, point and window) and the selector platform;
 * `sessions()` reports the session the agent runs in; and the twelve v3
 * actions (`find`, `get`, `invoke`, `set_value`, `toggle`, `select`,
 * `expand`, `list_windows`, `open_app`, `close_app`, `window_state`,
 * `highlight`) and `snapshot` options (`desk-tree-v1`) go to the helper. A v3
 * request (see `isV3Request`) gets the v3 error codes and `error.detail`; a
 * version 2 request gets exactly what it got before, so the Stewards desk
 * traffic of today is unchanged whatever guard version the desk meta runs.
 */
import { randomBytes } from "node:crypto";

import {
  type DeskActContext,
  type DeskAction,
  type DeskActionType,
  type DeskBackend,
  type DeskBackendResult,
  type DeskErrorCode,
  type DeskIndicatorMode,
  type DeskPickPointOptions,
  type DeskPickPointResult,
  type DeskProviderCapabilities,
  type DeskProviderRecordInput,
  type DeskRecordingState,
  type DeskSelectorPlatform,
  type DeskSession,
  type DeskTarget,
  type DeskTargetKind,
  type DeskV3ActionType,
  type DeskWindowBinding,
  DESK_INDICATOR_MODES,
  DESK_V3_LIMITS,
  parseDeskAction,
  parseDeskPickPointResult,
  parseDeskProviderRecordInput,
  parseDeskRecordingState,
  parseDeskWindowBinding,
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
import {
  checkTypedText,
  firstSystemShortcut,
  parseKeys,
  scrollNotches,
} from "./keys.js";
import { RdpSessionManager, type RdpSessionManagerOptions } from "./rdp.js";
import type { CredentialStager } from "./rdp-runner.js";
import { reapExistingHelpers, type ReapHelpersResult } from "./reap.js";
import {
  asGetValue,
  asMatches,
  asSession,
  asTree,
  asWindows,
  isV3Request,
  targetsOf,
} from "./v3.js";

/** The version 2 actions this desk has always run. */
export const WINDOWS_V2_ACTIONS = [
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

/** The desk contract v3 actions (BOFF-18560), all of them. */
export const WINDOWS_V3_ACTIONS = [
  "find",
  "get",
  "invoke",
  "set_value",
  "toggle",
  "select",
  "expand",
  "list_windows",
  "open_app",
  "close_app",
  "window_state",
  "highlight",
] as const satisfies readonly DeskV3ActionType[];

/** v3 actions that work without UI Automation (window messages only). */
const NO_UIA_V3_ACTIONS = [
  "list_windows",
  "open_app",
  "close_app",
  "window_state",
] as const satisfies readonly DeskV3ActionType[];

export const WINDOWS_ACTIONS = [
  ...WINDOWS_V2_ACTIONS,
  ...WINDOWS_V3_ACTIONS,
] as const satisfies readonly DeskActionType[];

/** Target kinds: `text` is read from UI Automation (OCR is desk-vision's). */
export const WINDOWS_TARGET_KINDS = [
  "ref",
  "point",
  "window",
  "selector",
  "text",
] as const satisfies readonly DeskTargetKind[];

export const WINDOWS_SELECTOR_PLATFORMS = [
  "uia",
] as const satisfies readonly DeskSelectorPlatform[];

/** How long `open_app` waits for the application's window. */
export const OPEN_APP_WAIT_MS = 10_000;

/**
 * Pause between `open_app` window lookups. Each lookup is a short helper
 * request, so other requests (the app allow list check, live view frames)
 * are answered while an application is slow to show its window.
 */
export const OPEN_APP_POLL_MS = 250;

/** Waits `ms`, or less when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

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
  /** Replaces `process.platform` for stale helper sweeping. Tests only. */
  platform?: NodeJS.Platform;
  /** Replaces stale `desk_windows_helper.ps1` sweeping. Tests only. */
  reapHelpers?: (excludePids?: readonly number[]) => Promise<ReapHelpersResult>;
  /**
   * The machine's local `desk-windows.open-apps` list (lower case, no
   * `.exe`). Non-empty: `open_app` opens only these apps, and only these
   * take arguments.
   */
  openApps?: readonly string[];
  /** Options for the Remote Desktop (`mstsc`) application pack (P5-19e). */
  rdp?: RdpSessionManagerOptions;
}

/** The app in front, as the desk meta's app allow list reads it. */
export interface WindowsAppInfo {
  /** Process name without `.exe`, e.g. "notepad" (what `focus_window` takes). */
  name: string;
  /** The executable's file name, e.g. "notepad.exe". */
  bundleId?: string;
}

/** The person's own input, as the desk meta's `onUserInput` hook reports it. */
export interface WindowsUserInput {
  kind: "pointer" | "keyboard";
}

/** What the desk meta asks the indicator to show; null hides it. */
export interface WindowsIndicatorState {
  stewardId: string;
  stewardName: string;
  since: string;
  /**
   * Set for a FluidGrids session (BOFF-18662): `stewardName` is then the
   * whole label, "FluidGrids workflow Invoices".
   */
  holderKind?: "workflow";
  /** Optional indicator mode (BOFF-19528); defaults to `"control"`. */
  mode?: DeskIndicatorMode;
}

/** What the desk meta asks the recording indicator to show; null hides it (BOFF-19528). */
export type WindowsRecordingState = DeskRecordingState;

const INDICATOR_MODES: ReadonlySet<DeskIndicatorMode> = new Set(
  DESK_INDICATOR_MODES,
);

function sanitizeIndicator(
  state: WindowsIndicatorState,
): WindowsIndicatorState {
  const mode =
    state.mode !== undefined && INDICATOR_MODES.has(state.mode)
      ? state.mode
      : undefined;
  return {
    stewardId: state.stewardId,
    stewardName: state.stewardName,
    since: state.since,
    ...(state.holderKind ? { holderKind: state.holderKind } : {}),
    ...(mode ? { mode } : {}),
  };
}

function sameWindowBinding(
  a: DeskWindowBinding,
  b: DeskWindowBinding,
): boolean {
  return (
    a.app === b.app &&
    a.processName === b.processName &&
    a.windowTitle === b.windowTitle
  );
}

function resolveExpectedWindow(
  action: DeskAction,
  context: DeskActContext,
):
  | { ok: true; value: DeskWindowBinding | undefined }
  | { ok: false; code: DeskErrorCode; message: string } {
  if (action.type !== "type") return { ok: true, value: undefined };
  const rawAction = action.expectedWindow;
  const rawContext = context.expectedWindow;
  if (rawAction === undefined && rawContext === undefined) {
    return { ok: true, value: undefined };
  }
  let actionBinding: DeskWindowBinding | undefined;
  if (rawAction !== undefined) {
    const parsed = parseDeskWindowBinding(rawAction);
    if (!parsed.ok) {
      return {
        ok: false,
        code: "UNEXPECTED_WINDOW",
        message: `invalid expectedWindow: ${parsed.error}`,
      };
    }
    actionBinding = parsed.value;
  }
  let contextBinding: DeskWindowBinding | undefined;
  if (rawContext !== undefined) {
    const parsed = parseDeskWindowBinding(rawContext);
    if (!parsed.ok) {
      return {
        ok: false,
        code: "UNEXPECTED_WINDOW",
        message: `invalid expectedWindow: ${parsed.error}`,
      };
    }
    contextBinding = parsed.value;
  }
  if (
    actionBinding !== undefined &&
    contextBinding !== undefined &&
    !sameWindowBinding(actionBinding, contextBinding)
  ) {
    return {
      ok: false,
      code: "UNEXPECTED_WINDOW",
      message: "conflicting expectedWindow bindings on action and context",
    };
  }
  return { ok: true, value: actionBinding ?? contextBinding };
}

/** Holder kind of a live-view viewer (S-16552a, BOFF-19327). */
export type WindowsViewerKind = "workflow" | "steward" | "person";

/**
 * Who is watching this screen over the live-view bridge stream (BOFF-19327,
 * DR12); null hides the "being viewed" state. Holder kinds only: never who
 * the viewer is by name.
 */
export interface WindowsViewingState {
  since: string;
  viewers: readonly WindowsViewerKind[];
}

const VIEWER_KINDS: ReadonlySet<WindowsViewerKind> = new Set([
  "workflow",
  "steward",
  "person",
]);

function sanitizeViewing(state: WindowsViewingState): {
  since: string;
  viewers: WindowsViewerKind[];
} {
  const viewers: WindowsViewerKind[] = [];
  const seen = new Set<WindowsViewerKind>();
  if (Array.isArray(state.viewers)) {
    for (const kind of state.viewers) {
      if (VIEWER_KINDS.has(kind) && !seen.has(kind)) {
        seen.add(kind);
        viewers.push(kind);
      }
    }
  }
  return {
    since: typeof state.since === "string" ? state.since : "",
    viewers,
  };
}

const fail = (
  code: DeskErrorCode,
  message: string,
  detail?: Record<string, unknown>,
): DeskBackendResult => ({
  ok: false,
  error: detail ? { code, message, detail } : { code, message },
});

/** The target as the helper reads it. v3 targets were checked by `parseDeskAction`. */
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
    default:
      return { ...target };
  }
}

/** A refusal for a target this desk cannot resolve, before the helper is asked. */
function unresolvable(target: DeskTarget): DeskBackendResult | null {
  if (target.by === "image") {
    return fail(
      "UNSUPPORTED_ON_DESK",
      "image targets need the desk-vision provider",
    );
  }
  if (target.by === "text" && target.source === "ocr") {
    return fail(
      "UNSUPPORTED_ON_DESK",
      "this Windows desk reads text from UI Automation only; OCR needs the desk-vision provider",
    );
  }
  if (target.by === "selector" && target.platform !== "uia") {
    return fail(
      "UNSUPPORTED_ON_DESK",
      `this Windows desk resolves only uia selectors, not ${target.platform}`,
    );
  }
  return null;
}

/** The meta's refusal text for an app outside an allow list (vibe-plugin-desk `notOnAllowList`). */
const notOnAllowList = (app: string) => `app '${app}' is not on the allow list`;

/** Most approved apps a scope may hold (the meta accepts 64). */
const MAX_SCOPE_APPS = 64;
/** Longest app name in a scope (the desk meta accepts 256). */
const MAX_SCOPE_APP = 256;
/** Longest key combination a refusal names. */
const MAX_REFUSED_COMBO = 64;

/** The app scope as the helper takes it: `{ apps: [...] }`, lower-cased. */
export interface HelperScope {
  apps: string[];
}

/**
 * Read `context.appScope` (the desk meta's `DeskAppScope`, BOFF-18156).
 * Undefined when there is none, null when it is malformed: a malformed scope
 * must refuse the action, never run it unscoped.
 */
export function readAppScope(context: object): HelperScope | undefined | null {
  // The SDK's act() context does not declare `appScope` (the desk meta adds
  // it), so it is read as unknown and checked field by field below.
  const scope = (context as { appScope?: unknown }).appScope;
  if (scope === undefined) return undefined;
  if (typeof scope !== "object" || scope === null) return null;
  // Narrowed to a non-null object above; `apps` is still checked as unknown.
  const apps = (scope as { apps?: unknown }).apps;
  if (!Array.isArray(apps) || apps.length > MAX_SCOPE_APPS) return null;
  const names: string[] = [];
  for (const app of apps) {
    if (typeof app !== "string" || app.length > MAX_SCOPE_APP) return null;
    const name = app.trim().toLowerCase();
    if (name) names.push(name);
  }
  return { apps: names };
}

/** `value` with control and invisible formatting characters shown as `?`. */
function printable(value: string): string {
  return [...value]
    .map((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      const unsafe =
        c < 0x20 ||
        (c >= 0x7f && c <= 0x9f) ||
        (c >= 0x200b && c <= 0x200f) ||
        (c >= 0x2028 && c <= 0x202e) ||
        (c >= 0x2060 && c <= 0x2069) ||
        c === 0xfeff;
      return unsafe ? "?" : ch;
    })
    .join("")
    .slice(0, MAX_REFUSED_COMBO);
}

/** The `screenshot` warning when secret fields could not be masked. */
export const UNMASKED_WARNING =
  "secret fields were not masked: UI Automation is unavailable";

/** Least time between two restarts of a helper that exited on its own (S-16567). */
const RESTART_EVERY_MS = 5_000;

export class WindowsDeskBackend implements DeskBackend {
  readonly kind = "windows";
  readonly actions: readonly DeskActionType[] = WINDOWS_ACTIONS;
  /** Honours the desk meta's `context.appScope` (BOFF-18156, BOFF-18648). */
  readonly enforcesAppScope = true;
  /** Remote Desktop (`mstsc`) application pack manager (P5-19e, AP3). */
  readonly rdp: RdpSessionManager;

  private helper: WindowsHelper | null = null;
  private starting: Promise<WindowsHelper> | null = null;
  private closed = false;
  private readonly env: Record<string, string>;
  /** The indicator the meta last asked for; a restarted helper shows it again. */
  private indicator: WindowsIndicatorState | null = null;
  /** The live-view state the meta last asked for; a restarted helper shows it again. */
  private viewing: WindowsViewingState | null = null;
  /** The recording indicator state (BOFF-19528); independent of control and viewing. */
  private recording: DeskRecordingState | null = null;
  private helperStarts = 0;
  /** When a helper was last restarted by {@link onHelperExit}. */
  private lastRestart = 0;
  /** Whether UI Automation loaded in the last helper; it does not change across restarts. */
  private lastUia: boolean | null = null;
  /** The desk meta's `onUserInput` listeners (S-16567). */
  private readonly inputListeners = new Set<
    (input: WindowsUserInput) => void
  >();
  /** The desk meta's `onRecordInput` listeners (BOFF-19528). */
  private readonly recordListeners = new Set<
    (event: DeskProviderRecordInput) => void
  >();
  /** Monotonic recording session generation; revokes stale events across stop/start. */
  private recordGeneration = 0;
  /** Currently active recording generation, or null when not recording. */
  private recordActiveGeneration: number | null = null;
  /** In-flight `record_stop` acknowledgement promise so `close()` always enforces bounded disarm. */
  private pendingRecordStop: Promise<boolean> | null = null;
  /** Monotonic token for single-flight, token-scoped `pickPoint` cancellation. */
  private nextPickToken = 0;
  private currentPickToken = 0;
  /** Latest kill epoch observed from the current helper instance (resets to 0 on restart). */
  private helperKillEpoch = 0;
  /** Monotonic helper launch IDs fencing stale events/exits from older helper instances. */
  private nextHelperId = 0;
  private activeHelperId = 0;
  private pendingHelperId = 0;
  /** Per-target session tags verifying ownership on idempotent `cred_delete` retries. */
  private readonly stagedCredTags = new Map<string, string>();
  /** Cancels the currently active `pickPoint` call, if any (BOFF-19528). */
  private activePickCancel: (() => void) | null = null;

  constructor(private readonly options: WindowsDeskOptions = {}) {
    this.env = deskEnv(options.env ?? process.env);
    const boundedSignal = (
      callerSignal: AbortSignal | undefined,
      timeoutMs: number,
    ): AbortSignal => {
      const limit = AbortSignal.timeout(timeoutMs);
      return callerSignal ? AbortSignal.any([callerSignal, limit]) : limit;
    };
    const helperCredentials: CredentialStager = {
      stage: async (target, username, password, opts) => {
        const helper = await this.ensureHelper();
        const sessionTag = opts?.sessionTag ?? randomBytes(12).toString("hex");
        // Record sessionTag before cred_write so an interrupted write still
        // carries ownership verification into cleanup.
        this.stagedCredTags.set(target, sessionTag);
        const reply = await helper.request(
          "cred_write",
          { target, username, password, sessionTag },
          opts?.signal,
        );
        if (reply["exists"] === true) {
          this.stagedCredTags.delete(target);
          throw Object.assign(
            new Error(
              "a Windows Credential Manager entry already exists for this target",
            ),
            { code: "CREDENTIAL_EXISTS" },
          );
        }
      },
      delete: async (target, opts) => {
        const sessionTag = opts?.sessionTag ?? this.stagedCredTags.get(target);
        if (!sessionTag && opts?.legacyMarker !== true) {
          // M7: Never issue an untagged delete unless explicitly sweeping a legacy
          // pre-sessionTag marker (the helper still checks the VibeControls comment prefix).
          return false;
        }
        const deleteArgs = {
          target,
          ...(sessionTag ? { sessionTag } : {}),
        };
        const deleteTimeoutMs = 3_000;
        const applyDeleteReply = (reply: HelperReply): boolean => {
          const confirmed =
            reply["skippedForeign"] !== true &&
            (reply["deleted"] === true || reply["notFound"] === true);
          if (confirmed) this.stagedCredTags.delete(target);
          return confirmed;
        };
        // Prefer the already-live helper with a hard request bound; if it dies,
        // hangs, or is forcibly terminated mid-request during `close()`, retry
        // safely with session-tag ownership check on an isolated one-shot helper.
        if (this.helper?.alive) {
          try {
            const reply = await this.helper.request(
              "cred_delete",
              deleteArgs,
              boundedSignal(opts?.signal, deleteTimeoutMs),
            );
            return applyDeleteReply(reply);
          } catch (err) {
            if (!this.closed) throw err;
            if (this.helper?.alive) this.helper.kill();
          }
        }
        if (this.closed) {
          const start = this.options.start ?? WindowsHelper.start;
          const cleanupHelper = await start({
            command: this.helperCommand,
            env: this.env,
            startTimeoutMs: Math.min(
              this.options.startTimeoutMs ?? 30_000,
              5_000,
            ),
            ...(this.options.abortGraceMs !== undefined
              ? { abortGraceMs: this.options.abortGraceMs }
              : {}),
          });
          try {
            const reply = await cleanupHelper.request(
              "cred_delete",
              deleteArgs,
              boundedSignal(opts?.signal, deleteTimeoutMs),
            );
            return applyDeleteReply(reply);
          } finally {
            cleanupHelper.kill();
          }
        }
        const helper = await this.ensureHelper();
        const reply = await helper.request(
          "cred_delete",
          deleteArgs,
          boundedSignal(opts?.signal, deleteTimeoutMs),
        );
        return applyDeleteReply(reply);
      },
    };
    const hasExplicitStager =
      options.rdp?.credentialStager !== undefined ||
      options.rdp?.runner?.credentials !== undefined;
    this.rdp = new RdpSessionManager({
      env: this.env,
      ...(hasExplicitStager ? {} : { credentialStager: helperCredentials }),
      ...options.rdp,
    });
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

  /**
   * What this desk can do (contract section 6). Without UI Automation only
   * point and window targets and the window-message actions are offered.
   */
  capabilities(): DeskProviderCapabilities {
    // While the helper restarts, the last helper's answer still holds.
    if (this.lastUia === false) {
      return {
        actions: [...WINDOWS_V2_ACTIONS, ...NO_UIA_V3_ACTIONS],
        targetKinds: ["point", "window"],
        selectorPlatforms: [],
        nativeRecordInput: true,
        nativePickPoint: true,
        recordingIndicator: true,
        enforcesExpectedWindow: true,
      };
    }
    return {
      actions: [...WINDOWS_ACTIONS],
      targetKinds: [...WINDOWS_TARGET_KINDS],
      selectorPlatforms: [...WINDOWS_SELECTOR_PLATFORMS],
      nativeRecordInput: true,
      nativePickPoint: true,
      recordingIndicator: true,
      enforcesExpectedWindow: true,
    };
  }

  /** Currently active unified indicator state, or null when hidden. */
  get activeIndicator(): WindowsIndicatorState | null {
    return this.indicator ? { ...this.indicator } : null;
  }

  /** Currently active recording indicator state, or null when hidden. */
  get recordingIndicator(): DeskRecordingState | null {
    return this.recording ? { ...this.recording } : null;
  }

  /**
   * The session the agent runs in (contract section 9): console or Remote
   * Desktop, whether it is connected and unlocked, its size and scale.
   * Phase 2 runs one session per agent, so the list has one entry with
   * sessionKey "default"; `busy` is the desk meta's to fill. Throws when the
   * helper cannot start.
   */
  async sessions(signal?: AbortSignal): Promise<DeskSession[]> {
    const helper = await this.ensureHelper();
    const reply = await helper.request("sessions", {}, signal);
    return [asSession(reply["session"])];
  }

  async act(
    action: DeskAction,
    context: DeskActContext,
  ): Promise<DeskBackendResult> {
    if (this.closed) return fail("DESK_OFFLINE", "the Windows desk is stopped");
    const expectedWindow = resolveExpectedWindow(action, context);
    if (!expectedWindow.ok) {
      return fail(expectedWindow.code, expectedWindow.message);
    }
    const v3 =
      isV3Request(action) ||
      (action.type === "type" && context.expectedWindow !== undefined);
    if (v3) {
      // The desk meta checks requests on the wire; v3 shapes are checked
      // again here with the SDK's parser, so the helper only sees valid ones.
      const parsed = parseDeskAction(action);
      if (!parsed.ok) {
        return fail("UNSUPPORTED_ON_DESK", `invalid action: ${parsed.error}`);
      }
    }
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
        default: {
          const scope = readAppScope(context);
          if (scope === null) {
            return fail(
              "LOCAL_CONSENT_OFF",
              "the app scope is malformed, so the app allow list cannot be held",
            );
          }
          return v3
            ? await this.v3Action(
                action,
                context.signal,
                scope,
                expectedWindow.value,
              )
            : await this.screenAction(action, context.signal, scope);
        }
      }
    } catch (err) {
      if (err instanceof HelperError) {
        if (v3) return fail(err.code, err.message, err.detail);
        // Version 2: the two codes the helper has always answered, and the
        // app scope's refusal, which the desk meta audits (BOFF-18648).
        return fail(
          err.code === "TARGET_NOT_FOUND" || err.code === "LOCAL_CONSENT_OFF"
            ? err.code
            : "DESK_OFFLINE",
          err.message,
        );
      }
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
    this.indicator = state ? sanitizeIndicator(state) : null;
    if (this.closed) return;
    void this.sendIndicator().catch(() => {
      /* the helper is down; a restarted one shows the indicator again */
    });
  }

  /**
   * Show the "being viewed" live-view state, or hide it with null
   * (BOFF-19327, DR12). Independent of `showIndicator` and `showRecording`:
   * while multiple indicators are active the overlay shows them without
   * clobbering one another. Does not wait for the helper, and starts it if
   * needed.
   */
  showViewing(state: WindowsViewingState | null): void {
    this.viewing = state ? sanitizeViewing(state) : null;
    if (this.closed) return;
    void this.sendViewing().catch(() => {
      /* the helper is down; a restarted one shows the viewing state again */
    });
  }

  /**
   * Show the "being recorded" indicator (e.g. "FluidGrids recording — Stop"),
   * or hide it with null (BOFF-19528). Independent of `showIndicator` and
   * `showViewing`. Does not wait for the helper, and starts it if needed.
   */
  showRecording(state: DeskRecordingState | null): void {
    if (state === null) {
      this.recording = null;
    } else {
      const parsed = parseDeskRecordingState(state);
      if (!parsed.ok) return;
      this.recording = parsed.value;
    }
    if (this.closed) return;
    void this.sendRecording().catch(() => {
      /* the helper is down; a restarted one shows the recording state again */
    });
  }

  /**
   * Subscribe to detailed local user input for recording (BOFF-19528):
   * pointer clicks, logical keys/shortcuts, typed text with authoritative
   * UIA password-field classification, and foreground window changes.
   * Synthetic/injected events are filtered out inside the helper. Returns an
   * idempotent unsubscribe function that stops helper recording when the last
   * listener leaves.
   */
  onRecordInput(
    listener: (event: DeskProviderRecordInput) => void,
  ): () => void {
    if (this.closed) return () => {};
    const first = this.recordListeners.size === 0;
    this.recordListeners.add(listener);
    if (first) {
      this.recordGeneration += 1;
      this.recordActiveGeneration = this.recordGeneration;
      this.sendRecordStart(this.recordActiveGeneration);
    }
    return () => {
      if (!this.recordListeners.delete(listener)) return;
      if (this.recordListeners.size === 0) {
        const gen = this.recordActiveGeneration;
        this.recordActiveGeneration = null;
        this.sendRecordStop(gen);
      }
    };
  }

  /**
   * Intercept and swallow the person's next mouse click so the target
   * Windows app never receives it, returning screen coordinates and button,
   * or null on cancel (Escape), abort signal, timeout, or helper failure
   * (BOFF-19528).
   */
  async pickPoint(
    options: DeskPickPointOptions,
  ): Promise<DeskPickPointResult | null> {
    if (this.closed || options.signal?.aborted) return null;
    if (
      typeof options.timeoutMs !== "number" ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= 0
    ) {
      return null;
    }
    const timeoutMs = Math.min(
      Math.ceil(options.timeoutMs),
      DESK_V3_LIMITS.pickTimeoutMaxMs,
    );
    const deadlineMono = performance.now() + timeoutMs;
    const pickToken = ++this.nextPickToken;
    this.currentPickToken = pickToken;
    // Cancel any prior in-flight pick before starting a new one.
    this.activePickCancel?.();

    // Enforce the hard monotonic deadline, abort signal, and local kill across helper startup too.
    const helper = await new Promise<WindowsHelper | null>((resolve) => {
      let done = false;
      const finishStart = (value: WindowsHelper | null) => {
        if (done) return;
        done = true;
        clearTimeout(startTimer);
        options.signal?.removeEventListener("abort", onStartAbort);
        if (this.activePickCancel === cancelDuringStart) {
          this.activePickCancel = null;
        }
        resolve(value);
      };
      const onStartAbort = () => finishStart(null);
      const cancelDuringStart = () => finishStart(null);
      this.activePickCancel = cancelDuringStart;
      const startTimer = setTimeout(
        () => finishStart(null),
        Math.max(1, Math.ceil(deadlineMono - performance.now())),
      );
      startTimer.unref?.();
      options.signal?.addEventListener("abort", onStartAbort, { once: true });
      this.ensureHelper().then(
        (h) => finishStart(h),
        () => finishStart(null),
      );
    });
    const remainingMs = Math.floor(deadlineMono - performance.now());
    if (
      !helper ||
      remainingMs <= 0 ||
      this.closed ||
      options.signal?.aborted ||
      !helper.alive ||
      this.currentPickToken !== pickToken
    ) {
      return null;
    }

    const activeHelper = helper;
    if (activeHelper.monoOffsetMs === undefined) {
      return null;
    }
    const deadlineMonoMs = Math.max(
      1,
      Math.floor(deadlineMono + activeHelper.monoOffsetMs),
    );
    return await new Promise<DeskPickPointResult | null>((resolve) => {
      let settled = false;
      const sendCancel = () => {
        if (!activeHelper.alive) return;
        const cancelAc = new AbortController();
        const guardTimer = setTimeout(() => {
          cancelAc.abort();
          if (activeHelper.alive) activeHelper.kill();
        }, 500);
        guardTimer.unref?.();
        void activeHelper
          .request("pick_cancel", { pickToken }, cancelAc.signal)
          .catch(() => {
            if (activeHelper.alive) activeHelper.kill();
          })
          .finally(() => clearTimeout(guardTimer));
      };
      const finish = (
        result: DeskPickPointResult | null,
        cancelHelper: boolean,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        if (this.activePickCancel === cancel) {
          this.activePickCancel = null;
        }
        if (cancelHelper) sendCancel();
        resolve(result);
      };
      const cancel = () => finish(null, true);
      const onAbort = () => finish(null, true);
      this.activePickCancel = cancel;
      const timer = setTimeout(
        () => finish(null, true),
        Math.max(1, Math.ceil(deadlineMono - performance.now())),
      );
      timer.unref?.();
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      activeHelper
        .request("pick_point", {
          timeoutMs: remainingMs,
          deadlineMonoMs,
          pickToken,
          expectedKillEpoch: this.helperKillEpoch,
        })
        .then(
          (reply) => {
            if (
              performance.now() >= deadlineMono ||
              this.currentPickToken !== pickToken
            ) {
              finish(null, false);
              return;
            }
            const raw = reply["point"];
            if (raw === null || raw === undefined) {
              finish(null, false);
              return;
            }
            const parsed = parseDeskPickPointResult(raw);
            finish(parsed.ok ? parsed.value : null, false);
          },
          () => finish(null, false),
        );
    });
  }

  /**
   * Hear about the person's own mouse and keyboard input (S-16567). The
   * helper watches only while someone listens; injected input is never
   * reported. Returns the function that stops listening.
   */
  onUserInput(listener: (input: WindowsUserInput) => void): () => void {
    const first = this.inputListeners.size === 0;
    this.inputListeners.add(listener);
    if (first) this.sendWatch();
    return () => {
      if (!this.inputListeners.delete(listener)) return;
      if (this.inputListeners.size === 0) this.sendWatch();
    };
  }

  /** Tell the helper whether to watch; a restarted helper is told again. */
  private sendWatch(): void {
    if (this.closed) return;
    const on = this.inputListeners.size > 0;
    void this.ensureHelper()
      .then((helper) => helper.request("watch_input", { on }))
      .catch((err: unknown) => {
        // A restarted helper is told again; until then the person should
        // know that their input does not pause anything.
        if (on && !this.closed) {
          this.options.onEvent?.({
            event: "notice",
            message:
              `pause on input is not working: ${err instanceof Error ? err.message : String(err)}`.slice(
                0,
                500,
              ),
          });
        }
      });
  }

  /** Start helper recording hooks for `generation`; if already unsubscribed before start finishes, stop immediately. */
  private sendRecordStart(generation: number): void {
    if (this.closed) return;
    void this.ensureHelper()
      .then(async (helper) => {
        if (this.closed || this.recordActiveGeneration !== generation) {
          await this.ackRecordStop(helper, generation);
          return;
        }
        await helper.request("record_start", {
          generation,
          expectedKillEpoch: this.helperKillEpoch,
        });
      })
      .catch((err: unknown) => {
        if (this.recordActiveGeneration === generation && !this.closed) {
          this.recordActiveGeneration = null;
          this.recordListeners.clear();
          this.options.onEvent?.({
            event: "notice",
            message:
              `native recording hooks could not start: ${err instanceof Error ? err.message : String(err)}`.slice(
                0,
                500,
              ),
          });
        }
      });
  }

  /** Request bounded `record_stop` acknowledgement requiring positive `recording === false`; terminates helper on failure. */
  private ackRecordStop(
    helper: WindowsHelper,
    generation: number | null,
  ): Promise<boolean> {
    if (!helper.alive) return Promise.resolve(true);
    const ac = new AbortController();
    const timer = setTimeout(() => {
      ac.abort();
      if (helper.alive) helper.kill();
    }, 500);
    timer.unref?.();
    const pending = helper
      .request(
        "record_stop",
        generation !== null ? { generation } : {},
        ac.signal,
      )
      .then(
        (reply) => {
          const disarmed = reply["recording"] === false;
          if (
            !disarmed &&
            helper.alive &&
            this.recordActiveGeneration === null
          ) {
            helper.kill();
          }
          return disarmed;
        },
        () => {
          if (helper.alive) helper.kill();
          return false;
        },
      )
      .finally(() => {
        clearTimeout(timer);
        if (this.pendingRecordStop === pending) {
          this.pendingRecordStop = null;
        }
      });
    this.pendingRecordStop = pending;
    return pending;
  }

  /** Stop helper recording hooks when no listeners remain. */
  private sendRecordStop(generation: number | null): void {
    const helper = this.helper;
    if (!helper?.alive) return;
    void this.ackRecordStop(helper, generation);
  }

  /**
   * A helper that ran exited (stopped after an aborted input action, or it
   * crashed). While the indicator is up or someone watches the person's
   * input, start a new one now: the indicator, the kill hotkey and the input
   * watch live in the helper and must not wait for the next action. Native
   * recording is disarmed on crash (requiring explicit re-subscribe) so hooks
   * never silently re-arm after a failure. At most one restart per
   * {@link RESTART_EVERY_MS}, so a helper that keeps dying cannot spin.
   */
  private onHelperExit(helperId: number): void {
    // Fence by helper instance so a late exit from a superseded helper cannot
    // clear a replacement helper's active recording subscription or pick, and
    // clear activeHelperId immediately so delayed frames from this dead helper
    // are dropped even before the next ensureHelper().
    if (helperId !== this.activeHelperId) return;
    this.activeHelperId = 0;
    this.helper = null;
    this.activePickCancel?.();
    if (this.recordListeners.size > 0 || this.recordActiveGeneration !== null) {
      this.recordActiveGeneration = null;
      this.recordListeners.clear();
      if (!this.closed) {
        this.options.onEvent?.({
          event: "notice",
          message:
            "native recording stopped because the Windows desk helper exited; re-subscribe to resume",
        });
      }
    }
    if (this.closed) return;
    if (
      !this.indicator &&
      !this.viewing &&
      !this.recording &&
      this.inputListeners.size === 0
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastRestart < RESTART_EVERY_MS) return;
    this.lastRestart = now;
    void this.ensureHelper().catch(() => {
      /* reported by the next action */
    });
  }

  private onHelperEvent(helperId: number, event: HelperEvent): void {
    // Ignore stale events from a superseded helper instance.
    if (helperId !== this.activeHelperId && helperId !== this.pendingHelperId) {
      return;
    }
    if (event.event === "input") {
      for (const listener of [...this.inputListeners]) {
        try {
          listener({ kind: event.kind });
        } catch {
          // One listener's failure must not hide the input from another.
        }
      }
      return;
    }
    if (event.event === "record_input") {
      if (
        this.closed ||
        this.recordActiveGeneration === null ||
        this.recordListeners.size === 0 ||
        event.generation !== this.recordActiveGeneration
      ) {
        return;
      }
      const parsed = parseDeskProviderRecordInput(event.input);
      if (!parsed.ok) return;
      for (const listener of [...this.recordListeners]) {
        try {
          listener(parsed.value);
        } catch {
          // One listener's failure must not drop events for other listeners.
        }
      }
      return;
    }
    if (event.event === "kill") {
      if (event.epoch !== undefined && event.epoch > this.helperKillEpoch) {
        this.helperKillEpoch = event.epoch;
      }
      // Local interlock: disarm native recording and picking immediately on kill.
      this.activePickCancel?.();
      if (
        this.recordListeners.size > 0 ||
        this.recordActiveGeneration !== null
      ) {
        const gen = this.recordActiveGeneration;
        this.recordActiveGeneration = null;
        this.recordListeners.clear();
        this.sendRecordStop(gen);
      }
    }
    this.options.onEvent?.(event);
  }

  private async sendIndicator(): Promise<void> {
    const helper = await this.ensureHelper();
    await helper.request("indicator", { state: this.indicatorState() });
  }

  private async sendViewing(): Promise<void> {
    const helper = await this.ensureHelper();
    await helper.request("viewing", { state: this.viewingState() });
  }

  private async sendRecording(): Promise<void> {
    const helper = await this.ensureHelper();
    await helper.request("recording", { state: this.recordingPayload() });
  }

  private indicatorState(): Omit<WindowsIndicatorState, "stewardId"> | null {
    if (!this.indicator) return null;
    const { stewardName, since, holderKind, mode } = this.indicator;
    return {
      stewardName,
      since,
      ...(holderKind ? { holderKind } : {}),
      ...(mode ? { mode } : {}),
    };
  }

  private viewingState(): {
    since: string;
    viewers: WindowsViewerKind[];
  } | null {
    if (!this.viewing) return null;
    return sanitizeViewing(this.viewing);
  }

  private recordingPayload(): {
    label: string;
    since: string;
    holderKind: "workflow" | "steward";
  } | null {
    if (!this.recording) return null;
    const { label, since, holderKind } = this.recording;
    return { label, since, holderKind };
  }

  /** Stop native capture first, then active RDP sessions (allowing live helper `cred_delete`), then stop the helper. Safe to call twice; later actions are refused. */
  async close(): Promise<void> {
    const hadRecordGen = this.recordActiveGeneration;
    const hadRecord = this.recordListeners.size > 0 || hadRecordGen !== null;
    const inFlightStop = this.pendingRecordStop;
    const hadRecording = this.recording !== null;
    this.closed = true;
    this.recordActiveGeneration = null;
    this.recordListeners.clear();
    this.inputListeners.clear();
    this.indicator = null;
    this.viewing = null;
    this.recording = null;
    this.currentPickToken = ++this.nextPickToken;
    this.activePickCancel?.();
    const starting = this.starting;
    this.starting = null;
    try {
      const live = this.helper;
      if (live?.alive && (hadRecord || inFlightStop !== null || hadRecording)) {
        let disarmed = !hadRecord && inFlightStop === null;
        const cleanups: Promise<unknown>[] = [];
        if (hadRecord) {
          cleanups.push(
            live
              .request(
                "record_stop",
                hadRecordGen !== null ? { generation: hadRecordGen } : {},
              )
              .then((reply) => {
                disarmed = reply["recording"] === false;
              })
              .catch(() => {
                disarmed = false;
              }),
          );
        } else if (inFlightStop !== null) {
          cleanups.push(
            inFlightStop
              .then((ok) => {
                disarmed = ok;
              })
              .catch(() => {
                disarmed = false;
              }),
          );
        }
        if (hadRecording) {
          cleanups.push(
            live.request("recording", { state: null }).catch(() => undefined),
          );
        }
        await Promise.race([
          Promise.all(cleanups),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 250);
            t.unref?.();
          }),
        ]);
        // Hard bound on native disarm: require positive `recording === false`
        // acknowledgement within 250ms, else terminate helper before RDP cleanup.
        if ((hadRecord || inFlightStop !== null) && !disarmed && live.alive) {
          live.kill();
        }
      }
      await this.rdp.close();
    } finally {
      const helper = this.helper;
      this.helper = null;
      if (helper) {
        if (typeof helper.killAndWait === "function") {
          await helper.killAndWait();
        } else {
          helper.kill();
        }
      }
      if (starting) {
        try {
          const started = await starting;
          if (typeof started.killAndWait === "function") {
            await started.killAndWait();
          } else {
            started.kill();
          }
        } catch {
          /* it never started */
        }
      }
      await this.reapStaleHelpers();
    }
  }

  private async reapStaleHelpers(
    excludePids?: readonly number[],
  ): Promise<ReapHelpersResult> {
    try {
      if (this.options.reapHelpers) {
        return await this.options.reapHelpers(excludePids);
      }
      // In unit tests with a custom fake starter, skip spawning real OS tools
      // unless a reaper was explicitly injected.
      if (this.options.start) {
        return { killedPids: [], errors: [] };
      }
      return await reapExistingHelpers({
        platform: this.options.platform,
        powershell: this.options.powershell,
        env: this.env,
        excludePids,
      });
    } catch {
      return { killedPids: [], errors: [] };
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
    this.activeHelperId = 0;
    if (!this.starting) {
      const start = this.options.start ?? WindowsHelper.start;
      const helperId = ++this.nextHelperId;
      this.pendingHelperId = helperId;
      // Reset kill epoch before launching the new helper so any kill event
      // delivered while this instance is still pending preserves its epoch.
      this.helperKillEpoch = 0;
      // Reap any lingering desk_windows_helper.ps1 processes from prior crashes
      // or reloads BEFORE spawning a new helper so hotkey Ctrl+Alt+Shift+K is
      // never blocked by Win32 error 1409 (BOFF-33917).
      this.starting = this.reapStaleHelpers()
        .then(() => {
          if (this.closed) {
            throw new WindowsUnavailableError("the Windows desk is stopped");
          }
          return start({
            command: this.helperCommand,
            env: this.env,
            ...(this.options.startTimeoutMs !== undefined
              ? { startTimeoutMs: this.options.startTimeoutMs }
              : {}),
            ...(this.options.abortGraceMs !== undefined
              ? { abortGraceMs: this.options.abortGraceMs }
              : {}),
            onEvent: (event) => this.onHelperEvent(helperId, event),
            onExit: () => this.onHelperExit(helperId),
          });
        })
        .then((helper) => {
          if (this.pendingHelperId === helperId) this.pendingHelperId = 0;
          if (this.closed) {
            helper.kill();
            throw new WindowsUnavailableError("the Windows desk is stopped");
          }
          this.helper = helper;
          this.activeHelperId = helperId;
          this.helperStarts += 1;
          this.lastUia = helper.info.uia;
          // A helper that restarted (it died, or hung behind an application)
          // shows the indicator again before any action, so the person never
          // loses sight of who is in control.
          if (this.helperStarts > 1 && this.indicator) {
            void helper
              .request("indicator", { state: this.indicatorState() })
              .catch(() => {
                /* reported by the next action */
              });
          }
          if (this.helperStarts > 1 && this.viewing) {
            void helper
              .request("viewing", { state: this.viewingState() })
              .catch(() => {
                /* reported by the next action */
              });
          }
          if (this.helperStarts > 1 && this.recording) {
            void helper
              .request("recording", { state: this.recordingPayload() })
              .catch(() => {
                /* reported by the next action */
              });
          }
          // Likewise the input watch, so a pause on input still works.
          if (this.helperStarts > 1 && this.inputListeners.size > 0) {
            void helper.request("watch_input", { on: true }).catch(() => {
              /* reported by the next action */
            });
          }
          return helper;
        })
        .finally(() => {
          if (this.pendingHelperId === helperId) this.pendingHelperId = 0;
          this.starting = null;
        });
    }
    return this.starting;
  }

  /** A contract v3 request: every helper call carries `v3: true`. */
  private async v3Action(
    action: Exclude<DeskAction, { type: "read_file" | "write_file" | "shell" }>,
    signal: AbortSignal,
    scope: HelperScope | undefined,
    expectedWindow?: DeskWindowBinding,
  ): Promise<DeskBackendResult> {
    for (const target of targetsOf(action)) {
      const refused = unresolvable(target);
      if (refused) return refused;
    }
    // Only an app on the machine's own open-apps list takes arguments (the
    // helper refuses them otherwise): an argument can make an application
    // run another program or reach a remote share.
    let listedApp = false;
    if (action.type === "open_app" && this.options.openApps?.length) {
      const name = action.app
        .trim()
        .toLowerCase()
        .replace(/\.exe$/, "");
      if (!this.options.openApps.includes(name)) {
        return fail("LOCAL_CONSENT_OFF", notOnAllowList(action.app));
      }
      listedApp = true;
    }
    // Checked before the helper starts, so a bad request never waits for it.
    const text = action.type === "type" ? checkTypedText(action.text) : null;

    const helper = await this.ensureHelper();
    const call = (
      op: string,
      args: Record<string, unknown> = {},
    ): Promise<HelperReply> =>
      helper.request(
        op,
        { ...args, v3: true, ...(scope ? { appScope: scope } : {}) },
        signal,
      );

    switch (action.type) {
      case "snapshot": {
        // Only a snapshot with options is a v3 request (isV3Request).
        const reply = await call("tree", {
          ...(action.scope
            ? {
                scope:
                  "target" in action.scope
                    ? { target: targetArg(action.scope.target) }
                    : { ...action.scope },
              }
            : {}),
          ...(action.depth !== undefined ? { depth: action.depth } : {}),
          ...(action.attributes ? { attributes: action.attributes } : {}),
          ...(action.maxNodes !== undefined
            ? { maxNodes: action.maxNodes }
            : {}),
        });
        const tree = asTree(reply["snapshot"]);
        if (!tree) return fail("DESK_OFFLINE", "the snapshot was malformed");
        return { ok: true, snapshot: tree };
      }

      case "click":
        await call("click", {
          target: targetArg(action.target),
          button: action.button ?? "left",
          count: action.count ?? 1,
        });
        return { ok: true };

      case "type":
        await call("type", {
          text,
          ...(action.target ? { target: targetArg(action.target) } : {}),
          ...(expectedWindow ? { expectedWindow } : {}),
        });
        return { ok: true };

      case "scroll":
        await call("scroll", {
          notchesX: scrollNotches(action.dx),
          notchesY: scrollNotches(action.dy),
          ...(action.target ? { target: targetArg(action.target) } : {}),
        });
        return { ok: true };

      case "find": {
        const reply = await call("find", {
          target: targetArg(action.target),
          ...(action.max !== undefined ? { max: action.max } : {}),
        });
        return {
          ok: true,
          matches: asMatches(reply["matches"]),
          truncated: reply["truncated"] === true,
        };
      }

      case "get": {
        const reply = await call("get", {
          target: targetArg(action.target),
          what: action.what,
          ...(action.attributes ? { attributes: action.attributes } : {}),
        });
        return { ok: true, value: asGetValue(reply["value"]) };
      }

      case "invoke":
      case "set_value":
      case "select":
      case "expand": {
        const { type, target, ...rest } = action;
        await call(type, { ...rest, target: targetArg(target) });
        return { ok: true };
      }

      case "toggle": {
        const reply = await call("toggle", {
          target: targetArg(action.target),
          ...(action.state ? { state: action.state } : {}),
        });
        return { ok: true, value: asGetValue(reply["value"]) };
      }

      case "highlight": {
        const reply = await call("highlight", {
          target: targetArg(action.target),
          ...(action.durationMs !== undefined
            ? { durationMs: action.durationMs }
            : {}),
        });
        return { ok: true, matches: asMatches(reply["matches"]) };
      }

      case "list_windows": {
        const reply = await call(
          "list_windows",
          action.app !== undefined ? { app: action.app } : {},
        );
        return { ok: true, windows: asWindows(reply["windows"]) };
      }

      case "open_app": {
        const title =
          action.waitForTitle !== undefined
            ? { waitForTitle: action.waitForTitle }
            : {};
        const reply = await call("open_app", {
          app: action.app,
          ...(action.args ? { args: action.args } : {}),
          ...title,
          allowArgs: listedApp,
        });
        let windows = asWindows(reply["windows"]);
        const launchId = reply["launchId"];
        const deadline = Date.now() + OPEN_APP_WAIT_MS;
        while (
          windows.length === 0 &&
          typeof launchId === "string" &&
          Date.now() < deadline &&
          !signal.aborted
        ) {
          await pause(OPEN_APP_POLL_MS, signal);
          if (signal.aborted) break;
          const again = await call("launch_windows", { launchId, ...title });
          windows = asWindows(again["windows"]);
        }
        if (windows.length === 0 && action.waitForTitle !== undefined) {
          return fail(
            "TIMEOUT",
            `${action.app} started, but no window titled ${action.waitForTitle} appeared`,
          );
        }
        return { ok: true, windows };
      }

      case "window_state": {
        const reply = await call("window_state", {
          app: action.app,
          state: action.state,
          ...(action.title !== undefined ? { title: action.title } : {}),
        });
        return { ok: true, windows: asWindows(reply["windows"]) };
      }

      case "close_app": {
        const reply = await call("close_app", {
          app: action.app,
          ...(action.title !== undefined ? { title: action.title } : {}),
        });
        return {
          ok: true,
          ...(typeof reply["text"] === "string" ? { text: reply["text"] } : {}),
        };
      }

      default:
        return fail(
          "UNSUPPORTED_ON_DESK",
          `a Windows desk cannot ${action.type}`,
        );
    }
  }

  private async screenAction(
    action: Exclude<DeskAction, { type: "read_file" | "write_file" | "shell" }>,
    signal: AbortSignal,
    scope: HelperScope | undefined,
  ): Promise<DeskBackendResult> {
    // Checked before the helper starts, so a bad request never waits for it.
    const keys = action.type === "key" ? parseKeys(action.keys) : null;
    const text = action.type === "type" ? checkTypedText(action.text) : null;
    if (scope && keys && action.type === "key") {
      // With an app scope, a combination Windows handles instead of the app
      // in front is refused before anything is pressed (BOFF-18641). The
      // helper checks again with the keyboard layout's own modifiers.
      const hit = firstSystemShortcut(action.keys, keys);
      if (hit) {
        return fail(
          "LOCAL_CONSENT_OFF",
          `key combination '${printable(hit.combo)}' is ${hit.reason} that the system handles, not the app in front`,
        );
      }
    }

    const helper = await this.ensureHelper();
    const call = (
      op: string,
      args: Record<string, unknown> = {},
    ): Promise<HelperReply> =>
      helper.request(op, scope ? { ...args, appScope: scope } : args, signal);

    switch (action.type) {
      case "screenshot": {
        const reply = await call("screenshot");
        if (scope) {
          if (reply["provenance"] !== "window-composition") {
            // DR10 / BOFF-18783: a scoped Windows screenshot is kept only when
            // the helper confirms per-window composition (no desktop framebuffer
            // read). Refuse closed when that provenance is absent.
            return fail(
              "DESK_OFFLINE",
              "scoped screenshot lacks verified per-window pixel provenance",
            );
          }
          if (
            typeof reply["unmasked"] === "string" ||
            reply["secretMaskFailed"] === true
          ) {
            // M3 / BOFF-19434: fail closed if secret redaction could not be
            // verified for a scoped screenshot.
            return fail(
              "DESK_OFFLINE",
              "scoped screenshot refused: secret fields could not be verified or masked",
            );
          }
        }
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
        await call("key", {
          combos: keys,
          ...(scope ? { labels: action.keys.map(printable) } : {}),
        });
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
