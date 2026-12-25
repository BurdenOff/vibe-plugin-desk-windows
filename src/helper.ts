/**
 * The persistent UI Automation session: ONE helper process per desk
 * (`helper/desk_windows_helper.ps1`, which compiles and runs
 * `helper/DeskWindowsHelper.cs` inside Windows PowerShell), started once and
 * spoken to over stdin and stdout with one JSON object per line.
 *
 * Starting PowerShell and loading UI Automation costs one to three seconds,
 * so the helper is kept between actions: it holds the UI Automation client,
 * the element refs of the last snapshot and the screen geometry.
 *
 * Protocol:
 *   helper -> `{"ready":true,"width":W,"height":H,"left":L,"top":T,"uia":true}`
 *             or `{"fatal":"why"}` once at start;
 *   agent  -> `{"id":1,"op":"click",...}`;
 *   helper -> `{"id":1,"ok":true,...}` or
 *             `{"id":1,"ok":false,"code":"TARGET_NOT_FOUND","message":"..."}`;
 *   helper -> `{"event":"kill","source":"hotkey"}`,
 *             `{"event":"notice","message":"..."}` or
 *             `{"event":"input","kind":"pointer"}` at any time, without an id:
 *             the person pressed the kill hotkey or "Stop Steward" in the tray
 *             menu, something they should know, or (while `watch_input` is
 *             on) their own mouse or keyboard input (see {@link HelperEvent}).
 *
 * Requests run one at a time, in order. A request whose signal aborts is
 * answered at once with an error; if the helper has not answered it within
 * `abortGraceMs` either, the helper is presumed stuck (a hung application
 * can block a UI Automation call) and is killed, and the backend starts a
 * fresh one on the next action.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type DeskErrorCode,
  type DeskProviderRecordInput,
  isDeskErrorCode,
  parseDeskProviderRecordInput,
  resolveDeskFieldSecret,
} from "@vibecontrols/plugin-sdk/desk";

import { defaultTaskkill } from "./env.js";

/**
 * Error codes the helper may answer with: any desk contract code. A
 * version 2 request only ever gets TARGET_NOT_FOUND or DESK_OFFLINE from the
 * helper, and the backend keeps it that way (see `backend.ts`). Anything
 * that is not a contract code reads as DESK_OFFLINE.
 */
export type HelperErrorCode = DeskErrorCode;

/** A failed request, with the code the desk result should carry. */
export class HelperError extends Error {
  constructor(
    readonly code: HelperErrorCode,
    message: string,
    /** Contract v3 `error.detail`, as the helper sent it (v3 requests only). */
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HelperError";
  }
}

/** The helper could not start: not Windows, no PowerShell, no desktop session. */
export class WindowsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WindowsUnavailableError";
  }
}

export interface HelperInfo {
  /** Size of the virtual screen (every monitor), in physical pixels. */
  width: number;
  height: number;
  /** Top-left corner of the virtual screen; screenshots start here. */
  left: number;
  top: number;
  /** True when snapshots, refs and secret masking are available. */
  uia: boolean;
  /** Why UI Automation is unavailable, when it is. */
  uiaError?: string;
}

export type HelperReply = Record<string, unknown>;

/** A line the helper sends on its own, not as an answer. */
export type HelperEvent =
  | {
      event: "kill";
      /** The kill hotkey, "Stop Steward" in the tray menu, or the recording banner Stop button. */
      source: "hotkey" | "tray" | "indicator";
      /** Monotonic helper kill epoch bumped on local EmergencyStop (BOFF-19528). */
      epoch?: number;
    }
  | {
      /** Something the person should know, for example a taken kill hotkey. */
      event: "notice";
      message: string;
    }
  | {
      /**
       * The person's own input while `watch_input` is on (S-16567). Injected
       * input, this helper's own included, is never reported.
       */
      event: "input";
      kind: "pointer" | "keyboard";
    }
  | {
      /**
       * Detailed local user input while `record_start` is active (BOFF-19528).
       * Validated with `parseDeskProviderRecordInput`; malformed frames are
       * dropped fail-closed and non-plain text is redacted at the IPC boundary.
       */
      event: "record_input";
      input: DeskProviderRecordInput;
      generation: number;
    };

/** The event in a protocol line, or null when the line is not one. */
export function parseHelperEvent(
  line: Record<string, unknown>,
): HelperEvent | null {
  if (line["event"] === "kill") {
    const source =
      line["source"] === "tray"
        ? "tray"
        : line["source"] === "indicator"
          ? "indicator"
          : "hotkey";
    const rawEpoch = line["epoch"];
    const epoch =
      typeof rawEpoch === "number" &&
      Number.isInteger(rawEpoch) &&
      rawEpoch >= 0 &&
      rawEpoch <= 0x7fffffff
        ? rawEpoch
        : undefined;
    return {
      event: "kill",
      source,
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  if (line["event"] === "notice" && typeof line["message"] === "string") {
    return { event: "notice", message: line["message"].slice(0, 500) };
  }
  if (
    line["event"] === "input" &&
    (line["kind"] === "pointer" || line["kind"] === "keyboard")
  ) {
    return { event: "input", kind: line["kind"] };
  }
  if (line["event"] === "record_input") {
    const rawGen = line["generation"];
    if (
      typeof rawGen !== "number" ||
      !Number.isInteger(rawGen) ||
      rawGen <= 0 ||
      rawGen > 0x7fffffff
    ) {
      return null;
    }
    const parsed = parseDeskProviderRecordInput(line["input"]);
    if (!parsed.ok) return null;
    let input = parsed.value;
    if (input.kind === "text" && resolveDeskFieldSecret(input) !== "plain") {
      // DR10 defense-in-depth: never forward raw secret or unclassified text.
      input = { ...input, text: "*" };
    }
    return {
      event: "record_input",
      input,
      generation: rawGen,
    };
  }
  return null;
}

export interface HelperOptions {
  /** The command that starts the helper, e.g. [powershell.exe, "-NoProfile", ..., "-File", script]. */
  command: readonly string[];
  /** Environment of the helper process. */
  env: Record<string, string>;
  /** How long the helper may take to compile, load UI Automation and say it is ready. */
  startTimeoutMs?: number;
  /** After an abort, how long to wait for the late answer before killing the helper. */
  abortGraceMs?: number;
  /** Called for every event line (kill hotkey, tray menu, notices). */
  onEvent?: (event: HelperEvent) => void;
  /**
   * Called once when a helper that had started exits, for whatever reason
   * (stopped after an aborted input action, crashed, killed as stuck). Not
   * called for a helper that never became ready.
   */
  onExit?: () => void;
}

/**
 * Operations that send input to the screen. When one is aborted the helper is
 * stopped at once instead of after `abortGraceMs` (S-16567).
 */
export const INPUT_OPS: ReadonlySet<string> = new Set([
  "click",
  "type",
  "key",
  "scroll",
]);

export const HELPER_LIMITS = {
  /** Windows PowerShell compiles the helper at start: allow for a cold disk. */
  startTimeoutMs: 30_000,
  abortGraceMs: 2_000,
  /** Longest stderr kept for an error message. */
  maxStderr: 2_000,
  /** Longest reply line accepted (a 4K screenshot is about 12 MB of base64). */
  maxLineBytes: 64 * 1024 * 1024,
  /** Longest outbound request line sent to the helper over stdin. */
  maxRequestBytes: 8 * 1024 * 1024,
  /** Maximum concurrent in-flight requests queued on the helper pipe. */
  maxPendingRequests: 128,
} as const;

const HELPER_FILES = {
  script: "desk_windows_helper.ps1",
  source: "DeskWindowsHelper.cs",
} as const;

/** Where the packaged helper script is, from `src/` and from `dist/`. */
export function helperScriptPath(
  from: string = dirname(fileURLToPath(import.meta.url)),
): string {
  const candidates = [
    join(from, "..", "helper", HELPER_FILES.script),
    join(from, "helper", HELPER_FILES.script),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

interface Pending {
  resolve: (reply: HelperReply) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class WindowsHelper {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private stderr = "";
  private exited = false;
  private exitWaiters: Array<() => void> = [];
  private infoValue: HelperInfo | null = null;
  private monoOffsetMsValue: number | undefined = undefined;
  private onReady: ((line: Record<string, unknown>) => void) | null = null;

  private constructor(private readonly options: HelperOptions) {}

  /** Start the helper and wait until UI Automation is loaded. */
  static async start(options: HelperOptions): Promise<WindowsHelper> {
    const helper = new WindowsHelper(options);
    await helper.launch();
    return helper;
  }

  get info(): HelperInfo {
    if (!this.infoValue) throw new Error("the helper has not started");
    return this.infoValue;
  }

  /** Monotonic offset (`helperMonoMs - performance.now()`), if reported at ready. */
  get monoOffsetMs(): number | undefined {
    return this.monoOffsetMsValue;
  }

  /** False once the process exited or was stopped. */
  get alive(): boolean {
    return !this.exited;
  }

  /** OS process id of the spawned helper, if started. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** True once the underlying OS process is confirmed exited. */
  hasExited(): boolean {
    return (
      this.child === null ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    );
  }

  private launch(): Promise<void> {
    const [command, ...args] = this.options.command;
    if (!command) {
      return Promise.reject(new WindowsUnavailableError("no helper command"));
    }
    const startTimeoutMs =
      this.options.startTimeoutMs ?? HELPER_LIMITS.startTimeoutMs;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.onReady = null;
        if (err) {
          this.kill();
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(
        () =>
          finish(
            new WindowsUnavailableError(
              `the Windows desk helper did not start within ${startTimeoutMs}ms`,
            ),
          ),
        startTimeoutMs,
      );

      this.onReady = (line) => {
        if (typeof line["fatal"] === "string") {
          finish(new WindowsUnavailableError(line["fatal"]));
          return;
        }
        if (line["ready"] !== true) {
          finish(
            new WindowsUnavailableError(
              "the Windows desk helper sent no ready line",
            ),
          );
          return;
        }
        const rawMono = line["monoNowMs"];
        this.monoOffsetMsValue =
          typeof rawMono === "number" &&
          Number.isFinite(rawMono) &&
          rawMono >= 0
            ? rawMono - performance.now()
            : undefined;
        this.infoValue = {
          width: Number(line["width"]),
          height: Number(line["height"]),
          left: Number(line["left"] ?? 0),
          top: Number(line["top"] ?? 0),
          uia: line["uia"] === true,
          ...(typeof line["uiaError"] === "string"
            ? { uiaError: line["uiaError"] }
            : {}),
        };
        finish();
      };

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          env: this.options.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        finish(
          new WindowsUnavailableError(
            `cannot start the Windows desk helper: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderr = (this.stderr + chunk.toString("utf8")).slice(
          -HELPER_LIMITS.maxStderr,
        );
      });
      child.stdin?.on("error", () => {
        /* reported through the exit handler */
      });
      child.on("error", (err) => {
        this.exited = true;
        this.notifyExitWaiters();
        finish(
          new WindowsUnavailableError(
            `cannot start the Windows desk helper (${command}): ${err.message}`,
          ),
        );
        this.failAll("the Windows desk helper failed");
      });
      child.on("exit", (code, signal) => {
        this.exited = true;
        this.notifyExitWaiters();
        const reason = this.stderr.trim().split("\n").pop()?.trim();
        finish(
          new WindowsUnavailableError(
            `the Windows desk helper exited (${signal ?? `code ${code}`})${reason ? `: ${reason.slice(0, 300)}` : ""}`,
          ),
        );
        this.failAll(
          "the Windows desk helper stopped; it restarts on the next action",
        );
        if (this.infoValue) {
          try {
            this.options.onExit?.();
          } catch {
            // The listener's failure must not hide the exit.
          }
        }
      });
    });
  }

  private onData(chunk: Buffer): void {
    let start = 0;
    let newline = chunk.indexOf(10);
    while (newline !== -1) {
      const segLen = newline - start;
      if (this.bufferedBytes + segLen > HELPER_LIMITS.maxLineBytes) {
        this.buffered = [];
        this.bufferedBytes = 0;
        this.failAll("the Windows desk helper sent an oversized reply");
        this.kill();
        return;
      }
      this.buffered.push(chunk.subarray(start, newline));
      const line = Buffer.concat(this.buffered).toString("utf8");
      this.buffered = [];
      this.bufferedBytes = 0;
      this.onLine(line);
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) {
      this.buffered.push(chunk.subarray(start));
      this.bufferedBytes += chunk.length - start;
      if (this.bufferedBytes > HELPER_LIMITS.maxLineBytes) {
        this.buffered = [];
        this.bufferedBytes = 0;
        this.failAll("the Windows desk helper sent an oversized reply");
        this.kill();
      }
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // not protocol output (a PowerShell banner, say); ignored
    }
    if (!isRecord(parsed)) return;
    if (this.onReady) {
      this.onReady(parsed);
      return;
    }
    const id = parsed["id"];
    if (typeof id !== "number") {
      const event = parseHelperEvent(parsed);
      if (event) this.options.onEvent?.(event);
      return;
    }
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.settled) return;
    entry.settled = true;
    if (parsed["ok"] === true) {
      const reply: HelperReply = { ...parsed };
      delete reply["id"];
      delete reply["ok"];
      entry.resolve(reply);
      return;
    }
    const code = isDeskErrorCode(parsed["code"])
      ? parsed["code"]
      : "DESK_OFFLINE";
    const message =
      typeof parsed["message"] === "string"
        ? parsed["message"].slice(0, 500)
        : "the Windows desk helper refused the request";
    const detail = parsed["detail"];
    entry.reject(
      new HelperError(code, message, isRecord(detail) ? detail : undefined),
    );
  }

  private failAll(message: string): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(new HelperError("DESK_OFFLINE", message));
      }
    }
  }

  /** Send one request. Rejects with HelperError on a refusal or a dead helper. */
  request(
    op: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<HelperReply> {
    const child = this.child;
    if (this.exited || !child?.stdin) {
      return Promise.reject(
        new HelperError(
          "DESK_OFFLINE",
          "the Windows desk helper is not running",
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new HelperError("DESK_OFFLINE", "the action was aborted"),
      );
    }
    if (this.pending.size >= HELPER_LIMITS.maxPendingRequests) {
      return Promise.reject(
        new HelperError(
          "DESK_OFFLINE",
          "the Windows desk helper request queue is full",
        ),
      );
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ ...args, op, id })}\n`;
    if (Buffer.byteLength(payload, "utf8") > HELPER_LIMITS.maxRequestBytes) {
      return Promise.reject(
        new HelperError(
          "DESK_OFFLINE",
          "the Windows desk helper request exceeded the maximum frame size",
        ),
      );
    }
    return new Promise<HelperReply>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const detach = () => {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      };
      const entry: Pending = {
        resolve: (reply) => {
          detach();
          resolve(reply);
        },
        reject: (err) => {
          detach();
          reject(err);
        },
        settled: false,
      };
      this.pending.set(id, entry);
      if (signal) {
        onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          reject(new HelperError("DESK_OFFLINE", "the action was aborted"));
          // An aborted input action (the kill switch, the person taking control,
          // a cancelled request) must stop now: the helper runs one request at a
          // time and would keep sending the rest of the keystrokes or clicks
          // until it finished. Stopping the helper stops them at once; the next
          // action starts a fresh one (S-16567).
          if (INPUT_OPS.has(op)) {
            this.failAll(
              "the Windows desk helper was stopped: an input action was aborted",
            );
            this.kill();
            return;
          }
          // A helper that never answers is stuck behind a hung application.
          const timer = setTimeout(() => {
            if (this.pending.has(id)) {
              this.failAll("the Windows desk helper stopped answering");
              this.kill();
            }
          }, this.options.abortGraceMs ?? HELPER_LIMITS.abortGraceMs);
          timer.unref?.();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      child.stdin?.write(payload);
    });
  }

  private notifyExitWaiters(): void {
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  private terminateProcessTree(pid: number): void {
    if (
      process.platform !== "win32" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0
    ) {
      return;
    }
    try {
      const killer = spawn(
        defaultTaskkill(this.options.env),
        ["/F", "/T", "/PID", String(pid)],
        {
          env: this.options.env,
          stdio: "ignore",
          windowsHide: true,
        },
      );
      killer.on("error", () => {
        /* fallback kill signals remain armed */
      });
      killer.unref?.();
    } catch {
      /* fallback kill signals remain armed */
    }
  }

  /** Stop the helper. Pending requests fail with DESK_OFFLINE. */
  kill(): void {
    this.exited = true;
    this.failAll("the Windows desk helper was stopped");
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
      // On Windows any signal terminates the process (TerminateProcess).
      child.kill("SIGTERM");
      if (child.pid !== undefined) {
        this.terminateProcessTree(child.pid);
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 1_000);
      timer.unref?.();
    } else {
      this.notifyExitWaiters();
    }
  }

  /**
   * Stop the helper cleanly and wait up to `timeoutMs` for confirmed OS process
   * exit so Windows releases the `Ctrl+Alt+Shift+K` hotkey before any new
   * helper starts (BOFF-33917). Closes stdin first so the helper exits its loop
   * and calls `UnregisterHotKey`, then escalates to SIGTERM/taskkill and SIGKILL.
   */
  async killAndWait(timeoutMs = 2_000): Promise<boolean> {
    this.exited = true;
    this.failAll("the Windows desk helper was stopped");
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.notifyExitWaiters();
      return true;
    }
    const isRunning = () =>
      child.exitCode === null && child.signalCode === null;
    child.stdin?.end();
    const graceMs = Math.max(50, Math.min(350, Math.floor(timeoutMs / 3)));
    const hardMs = Math.max(
      graceMs + 50,
      Math.min(1_000, Math.floor((timeoutMs * 2) / 3)),
    );
    const termTimer = setTimeout(() => {
      if (isRunning()) {
        child.kill("SIGTERM");
        if (child.pid !== undefined) {
          this.terminateProcessTree(child.pid);
        }
      }
    }, graceMs);
    termTimer.unref?.();
    const killTimer = setTimeout(() => {
      if (isRunning()) {
        child.kill("SIGKILL");
      }
    }, hardMs);
    killTimer.unref?.();

    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve(!isRunning());
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.exitWaiters.push(done);
    });
  }
}
