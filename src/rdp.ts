/**
 * Windows Remote Desktop (`mstsc.exe`) application pack (P5-19e; phase 5
 * threat review AP3).
 *
 * Lifecycle and security guarantees:
 * - Strict input validation and host allow-list / SSRF checks run before any
 *   filesystem or subprocess operation.
 * - Temporary `.rdp` files contain NO password, enforce NLA/CredSSP server
 *   authentication (`authentication level:i:1`), disable drive/clipboard/
 *   device redirection and bitmap persistence, are created exclusively
 *   (`O_EXCL`, mode 0600) in a private per-session directory, and are ACL'd
 *   with `icacls` to the current robot user SID only.
 * - Credentials are staged via `cmdkey.exe /generic:TERMSRV/<host> ...` using
 *   an argv array (`shell: false`), never via a shell string and never logged.
 * - A `finally` block ALWAYS removes the `cmdkey` entry (`cmdkey /delete`)
 *   and overwrites/unlinks the `.rdp` file and per-session directory, whether
 *   the launch succeeds, fails, exits early or is aborted.
 * - A crash-recovery marker (`cleanup.json`, containing only the `TERMSRV/`
 *   target and zero secrets) lets `sweepStale()` remove any stale `.rdp`
 *   files and `cmdkey` entries left by a hard kill on next startup (AP3).
 * - Targets inside the remote desktop canvas use image/text (OCR) targets
 *   provided by `vibe-plugin-desk-vision` (P2-15); the Remote Desktop UI pack
 *   descriptor is exported as {@link REMOTE_DESKTOP_UI_PACK}.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultCmdkey,
  defaultIcacls,
  defaultMstsc,
  defaultWhoami,
  deskEnv,
} from "./env.js";
import {
  defaultRdpCommandRunner,
  defaultRdpFileSystem,
  parseWhoamiSid,
  type RdpCommandRunner,
  type RdpEntryKind,
  type RdpFileSystem,
  type RdpProcessHandle,
} from "./rdp-runner.js";
import {
  buildRdpFileContent,
  formatCmdkeyTarget,
  isSafeCmdkeyTarget,
  RdpError,
  type RdpErrorCode,
  type RdpHostCheck,
  redactSecrets,
  validateRdpDimensions,
  validateRdpDomain,
  validateRdpHost,
  validateRdpPassword,
  validateRdpPort,
  validateRdpUsername,
} from "./rdp-validate.js";

/** Supported actions of the Remote Desktop application pack. */
export const RDP_ACTIONS = [
  "rdp.connect",
  "rdp.disconnect",
  "rdp.list_sessions",
  "rdp.sweep_stale",
] as const;

export type RdpActionType = (typeof RDP_ACTIONS)[number];

/** Minimal logger interface compatible with `BoundLogger` and tests. */
export interface RdpLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const NOOP_LOGGER: RdpLogger = {
  info() {},
  warn() {},
  error() {},
};

const SESSION_ID_RE = /^rdp-[0-9a-f]{8,64}$/;
const CLEANUP_MARKER_NAME = "cleanup.json";

export interface RdpConnectRequest {
  host: string;
  port?: number;
  username?: string;
  domain?: string;
  /** Secret password; staged via `cmdkey` argv and scrubbed in `finally`. Never logged or written to `.rdp`. */
  password?: string;
  width?: number;
  height?: number;
  fullscreen?: boolean;
}

export interface RdpActContext {
  signal?: AbortSignal;
  /** Per-request policy host check (e.g. RPA environment `allowed_targets`). */
  checkHost?: RdpHostCheck;
}

export interface RdpSessionInfo {
  sessionId: string;
  host: string;
  port: number;
  username?: string;
  domain?: string;
  pid?: number;
  startedAt: string;
  state: "connected" | "disconnected";
}

export interface RdpSweepResult {
  cleanedSessions: number;
  deletedTargets: number;
  deletedFiles: number;
  errors: string[];
}

export type RdpAction =
  | ({ type: "rdp.connect" } & RdpConnectRequest)
  | { type: "rdp.disconnect"; sessionId: string }
  | { type: "rdp.list_sessions" }
  | { type: "rdp.sweep_stale" };

export interface RdpActionResult {
  ok: boolean;
  session?: RdpSessionInfo;
  sessions?: RdpSessionInfo[];
  sweep?: RdpSweepResult;
  error?: {
    code: RdpErrorCode;
    message: string;
  };
}

export interface RdpSessionManagerOptions {
  /** Base directory for private per-session `.rdp` temp folders. */
  tempRootDir?: string;
  /** Environment passed to `mstsc.exe`, `cmdkey.exe`, `icacls.exe` and `whoami.exe` (filtered via `deskEnv`). */
  env?: NodeJS.ProcessEnv;
  /** Machine owner's local host allow-list (`desk-windows.rdp-allowed-hosts`). */
  hostCheck?: RdpHostCheck;
  /** Allow loopback hosts (`127.0.0.0/8`, `::1`, `localhost`). Default: false. */
  allowLoopback?: boolean;
  /** Allow private RFC1918/ULA/CGNAT hosts. Default: true for enterprise LAN RDP. */
  allowPrivate?: boolean;
  /** Grace window (ms) waiting for `mstsc.exe` to read the `.rdp` file and `cmdkey` entry before `finally` deletes them. Default: 1500ms. */
  launchGraceMs?: number;
  /** Timeout (ms) for short-lived helper commands (`cmdkey`, `icacls`, `whoami`). Default: 10000ms. */
  commandTimeoutMs?: number;
  /** Override `process.platform`. Tests only. */
  platform?: NodeJS.Platform;
  /** Injectable command runner. Tests only. */
  runner?: RdpCommandRunner;
  /** Injectable filesystem abstraction. Tests only. */
  fs?: RdpFileSystem;
  /** Injectable clock for `startedAt`. Tests only. */
  now?: () => Date;
  /** Injectable ID generator (must return `rdp-<hex>`). Tests only. */
  generateSessionId?: () => string;
  /** Logger for non-secret lifecycle messages. */
  logger?: RdpLogger;
}

/** UI pack element descriptor (data-only; no credential fields per UP1). */
export interface RemoteDesktopUiElement {
  id: string;
  name: string;
  role: string;
  targetKind: "window" | "image" | "text" | "point";
  description: string;
  sensitive: false;
}

/**
 * Data-only "Remote desktop" UI pack descriptor (plan P5-19e).
 * Remote session content is automated via image and OCR text targets
 * (`vibe-plugin-desk-vision`, P2-15) because UI Automation cannot inspect
 * controls rendered inside the remote bitmap canvas.
 */
export const REMOTE_DESKTOP_UI_PACK = {
  id: "remote-desktop",
  name: "Remote Desktop",
  version: "1.0.0",
  application: {
    name: "Remote Desktop Connection",
    processName: "mstsc",
    executable: "mstsc.exe",
  },
  actions: [...RDP_ACTIONS],
  targetKinds: ["image", "text", "point", "window"] as const,
  elements: [
    {
      id: "rdp.window",
      name: "Remote Desktop Window",
      role: "window",
      targetKind: "window",
      description: "Top-level mstsc.exe remote session window",
      sensitive: false,
    },
    {
      id: "rdp.connection_bar",
      name: "Connection Bar",
      role: "toolbar",
      targetKind: "image",
      description: "Top connection bar displaying the active remote host",
      sensitive: false,
    },
    {
      id: "rdp.canvas",
      name: "Remote Desktop Canvas",
      role: "pane",
      targetKind: "image",
      description:
        "Remote desktop framebuffer automated through image and OCR text targets",
      sensitive: false,
    },
    {
      id: "rdp.disconnect_button",
      name: "Disconnect Button",
      role: "button",
      targetKind: "image",
      description:
        "Close button on the Remote Desktop window or connection bar",
      sensitive: false,
    },
  ] as readonly RemoteDesktopUiElement[],
} as const;

interface ActiveSession {
  info: RdpSessionInfo;
  handle: RdpProcessHandle;
}

/** Wait up to `ms`, settling early when `exited` resolves or `signal` aborts. */
function waitLaunchGrace(
  ms: number,
  exited: Promise<{ code: number | null; signal: string | null }>,
  signal?: AbortSignal,
): Promise<
  | { outcome: "ready" }
  | { outcome: "aborted" }
  | { outcome: "exited"; code: number | null; signal: string | null }
> {
  if (signal?.aborted) {
    return Promise.resolve({ outcome: "aborted" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { outcome: "ready" }
        | { outcome: "aborted" }
        | { outcome: "exited"; code: number | null; signal: string | null },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ outcome: "aborted" });
    const timer = setTimeout(
      () => finish({ outcome: "ready" }),
      Math.max(0, ms),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    void exited.then((info) => {
      finish({ outcome: "exited", code: info.code, signal: info.signal });
    });
  });
}

function defaultGenerateSessionId(): string {
  return `rdp-${randomBytes(16).toString("hex")}`;
}

/** Combine an internal manager abort signal and an optional caller signal without leaking listeners. */
function linkAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  if (primary.aborted || secondary?.aborted) {
    controller.abort(primary.aborted ? primary.reason : secondary?.reason);
    return { signal: controller.signal, dispose() {} };
  }
  const onPrimary = () => controller.abort(primary.reason);
  const onSecondary = () => controller.abort(secondary?.reason);
  primary.addEventListener("abort", onPrimary, { once: true });
  secondary?.addEventListener("abort", onSecondary, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      primary.removeEventListener("abort", onPrimary);
      secondary?.removeEventListener("abort", onSecondary);
    },
  };
}

export class RdpSessionManager {
  private readonly env: Record<string, string>;
  private readonly tempRootDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly runner: RdpCommandRunner;
  private readonly fs: RdpFileSystem;
  private readonly launchGraceMs: number;
  private readonly commandTimeoutMs: number;
  private readonly now: () => Date;
  private readonly generateSessionId: () => string;
  private readonly log: RdpLogger;

  private readonly sessions = new Map<string, ActiveSession>();
  private readonly inFlightTargets = new Set<string>();
  private readonly inFlightSessionIds = new Set<string>();
  private readonly inFlightConnects = new Set<Promise<void>>();
  private launchAbort = new AbortController();
  private cachedUserSid: string | null = null;
  private tempRootLocked = false;
  private closed = false;

  constructor(private readonly options: RdpSessionManagerOptions = {}) {
    this.env = deskEnv(options.env ?? process.env);
    this.tempRootDir =
      options.tempRootDir ?? join(tmpdir(), "vibe-desk-windows-rdp");
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? defaultRdpCommandRunner;
    this.fs = options.fs ?? defaultRdpFileSystem;
    this.launchGraceMs = options.launchGraceMs ?? 1_500;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
    this.generateSessionId =
      options.generateSessionId ?? defaultGenerateSessionId;
    this.log = options.logger ?? NOOP_LOGGER;
  }

  /** Number of currently tracked active RDP sessions. */
  get activeSessionCount(): number {
    return this.sessions.size;
  }

  /** Return a snapshot of all active RDP sessions (never contains secrets). */
  listSessions(): RdpSessionInfo[] {
    return [...this.sessions.values()].map((entry) => ({ ...entry.info }));
  }

  /** Look up one active RDP session by id, or `undefined`. */
  getSession(sessionId: string): RdpSessionInfo | undefined {
    const entry = this.sessions.get(sessionId);
    return entry ? { ...entry.info } : undefined;
  }

  /**
   * Launch an `mstsc.exe` Remote Desktop session using a temporary,
   * robot-user-ACL'd `.rdp` file (without password) and a temporary `cmdkey`
   * entry (`TERMSRV/<host>`). Both artifacts are ALWAYS deleted in `finally`.
   */
  async connect(
    request: RdpConnectRequest,
    context: RdpActContext = {},
  ): Promise<RdpSessionInfo> {
    if (this.closed) {
      throw new RdpError("STOPPED", "the RDP session manager is stopped");
    }
    if (this.platform !== "win32") {
      throw new RdpError(
        "NOT_WINDOWS",
        `RDP pack runs only on Windows (this is ${this.platform})`,
      );
    }
    if (context.signal?.aborted) {
      throw new RdpError(
        "ABORTED",
        "RDP connect was aborted before it started",
      );
    }

    const validatedHost = validateRdpHost(request.host, {
      ...(this.options.allowLoopback !== undefined
        ? { allowLoopback: this.options.allowLoopback }
        : {}),
      ...(this.options.allowPrivate !== undefined
        ? { allowPrivate: this.options.allowPrivate }
        : {}),
    });
    const port = validateRdpPort(request.port);
    const domain = validateRdpDomain(request.domain);
    const username =
      request.username !== undefined
        ? validateRdpUsername(request.username)
        : undefined;
    const password =
      request.password !== undefined
        ? validateRdpPassword(request.password)
        : undefined;
    if (password !== undefined && username === undefined) {
      throw new RdpError(
        "INVALID_INPUT",
        "RDP username is required when a password is provided",
      );
    }
    if (
      request.fullscreen !== undefined &&
      typeof request.fullscreen !== "boolean"
    ) {
      throw new RdpError(
        "INVALID_INPUT",
        "RDP fullscreen option must be a boolean",
      );
    }
    const { width, height } = validateRdpDimensions(
      request.width,
      request.height,
    );

    const target = { host: validatedHost.host, port };
    const linked = linkAbortSignals(this.launchAbort.signal, context.signal);
    try {
      if (this.options.hostCheck) {
        const allowed = await this.options.hostCheck(target);
        if (!allowed) {
          throw new RdpError(
            "HOST_NOT_ALLOWED",
            `RDP host '${validatedHost.host}:${port}' is not on the machine allow list`,
          );
        }
      }
      if (context.checkHost) {
        const allowed = await context.checkHost(target);
        if (!allowed) {
          throw new RdpError(
            "HOST_NOT_ALLOWED",
            `RDP host '${validatedHost.host}:${port}' is not allowed by policy`,
          );
        }
      }
      this.assertLaunchActive(linked.signal);

      const cmdkeyTarget = formatCmdkeyTarget(validatedHost.host);
      if (this.inFlightTargets.has(cmdkeyTarget)) {
        throw new RdpError(
          "SESSION_CONFLICT",
          `an RDP launch for '${validatedHost.host}' is already in progress`,
        );
      }

      const sessionId = this.generateSessionId();
      if (!SESSION_ID_RE.test(sessionId)) {
        throw new RdpError(
          "INVALID_INPUT",
          "generated RDP session id failed safety validation",
        );
      }
      if (
        this.inFlightSessionIds.has(sessionId) ||
        this.sessions.has(sessionId)
      ) {
        throw new RdpError(
          "SESSION_CONFLICT",
          `RDP session '${sessionId}' is already in use`,
        );
      }

      const hasQualifiedUsername =
        username !== undefined &&
        (username.includes("\\") || username.includes("@"));
      const rdpDomain = hasQualifiedUsername ? undefined : domain;
      const rdpContent = buildRdpFileContent({
        host: validatedHost.host,
        isIpv6: validatedHost.isIpv6,
        port,
        ...(username !== undefined ? { username } : {}),
        ...(rdpDomain !== undefined ? { domain: rdpDomain } : {}),
        hasPassword: password !== undefined,
        width,
        height,
        fullscreen: request.fullscreen === true,
      });

      const sessionDir = join(this.tempRootDir, sessionId);
      const rdpPath = join(sessionDir, `${sessionId}.rdp`);
      const markerPath = join(sessionDir, CLEANUP_MARKER_NAME);
      const secrets = password !== undefined ? [password] : [];

      let resolveInFlight!: () => void;
      const inFlightDone = new Promise<void>((resolve) => {
        resolveInFlight = resolve;
      });
      this.inFlightConnects.add(inFlightDone);
      this.inFlightTargets.add(cmdkeyTarget);
      this.inFlightSessionIds.add(sessionId);

      let sessionDirCreated = false;
      let rdpFileCreated = false;
      let markerCreated = false;
      let cmdkeyAttempted = false;
      let spawned: RdpProcessHandle | null = null;
      let launchSucceeded = false;

      try {
        const rootWasMissing =
          (await this.fs.inspectEntry(this.tempRootDir)) === "missing";
        await this.fs.ensurePrivateDir(this.tempRootDir);
        const userSid = await this.resolveCurrentUserSid(linked.signal);
        if (!this.tempRootLocked || rootWasMissing) {
          await this.lockAcl(this.tempRootDir, userSid, true, linked.signal);
          this.tempRootLocked = true;
        }
        this.assertLaunchActive(linked.signal);

        await this.fs.createExclusiveDir(sessionDir);
        sessionDirCreated = true;
        await this.lockAcl(sessionDir, userSid, true, linked.signal);

        // Write crash-recovery marker (no secrets) BEFORE staging credentials.
        const markerPayload = JSON.stringify({
          sessionId,
          target: cmdkeyTarget,
          createdAt: this.now().toISOString(),
        });
        await this.fs.writeFileExclusive(markerPath, markerPayload);
        markerCreated = true;
        await this.lockAcl(markerPath, userSid, false, linked.signal);

        // Write hardened .rdp file exclusively (O_EXCL, 0600, robot user ACL).
        await this.fs.writeFileExclusive(rdpPath, rdpContent);
        rdpFileCreated = true;
        await this.lockAcl(rdpPath, userSid, false, linked.signal);

        if (password !== undefined && username !== undefined) {
          const qualifiedUser =
            domain !== undefined && !hasQualifiedUsername
              ? `${domain}\\${username}`
              : username;
          cmdkeyAttempted = true;
          await this.stageCmdkeyCredential(
            cmdkeyTarget,
            qualifiedUser,
            password,
            linked.signal,
          );
        }

        this.assertLaunchActive(linked.signal);

        spawned = this.runner.spawnDetachedClient(
          defaultMstsc(this.env),
          [rdpPath],
          { env: this.env },
        );

        const waitResult = await waitLaunchGrace(
          this.launchGraceMs,
          spawned.exited,
          linked.signal,
        );

        if (waitResult.outcome === "aborted") {
          spawned.kill();
          this.assertLaunchActive(linked.signal);
          throw new RdpError("ABORTED", "RDP launch was aborted");
        }
        if (waitResult.outcome === "exited") {
          throw new RdpError(
            "LAUNCH_FAILED",
            `mstsc.exe exited during startup (code ${waitResult.code ?? "null"})`,
          );
        }

        // Re-check close/kill-switch state right before tracking so no orphaned
        // mstsc.exe can survive a concurrent shutdown or kill switch.
        this.assertLaunchActive(linked.signal);

        const info: RdpSessionInfo = {
          sessionId,
          host: validatedHost.host,
          port,
          ...(username !== undefined ? { username } : {}),
          ...(domain !== undefined ? { domain } : {}),
          ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
          startedAt: this.now().toISOString(),
          state: "connected",
        };

        const active: ActiveSession = { info, handle: spawned };
        this.sessions.set(sessionId, active);
        void spawned.exited.then(() => {
          const current = this.sessions.get(sessionId);
          if (current === active) {
            current.info.state = "disconnected";
            this.sessions.delete(sessionId);
          }
        });

        launchSucceeded = true;
        this.log.info(
          `RDP session ${sessionId} launched for ${validatedHost.host}:${port}`,
        );
        return { ...info };
      } finally {
        try {
          if (!launchSucceeded && spawned && !spawned.hasExited) {
            try {
              spawned.kill();
            } catch {
              /* best-effort kill of aborted launch */
            }
            if (spawned.pid !== undefined) {
              try {
                await this.runner.killProcess(spawned.pid, this.env);
              } catch {
                /* best-effort kill of aborted launch */
              }
            }
          }

          // Always delete cmdkey entry regardless of launch outcome or caller abort.
          let cmdkeyDeleted = true;
          if (cmdkeyAttempted) {
            cmdkeyDeleted = await this.deleteCmdkeyTarget(
              cmdkeyTarget,
              secrets,
            );
          }

          // Always overwrite and unlink the temporary .rdp file.
          if (rdpFileCreated) {
            try {
              await this.fs.secureDeleteFile(rdpPath);
            } catch (err) {
              const msg = redactSecrets(
                err instanceof Error ? err.message : String(err),
                secrets,
              );
              this.log.warn(
                `failed to securely delete temporary .rdp file: ${msg}`,
              );
            }
          }

          // Only remove cleanup.json and sessionDir if cmdkey deletion succeeded.
          // When cmdkey /delete fails, retain them so sweepStale() can retry (AP3).
          if (cmdkeyDeleted) {
            if (markerCreated) {
              try {
                await this.fs.secureDeleteFile(markerPath);
              } catch (err) {
                const msg = redactSecrets(
                  err instanceof Error ? err.message : String(err),
                  secrets,
                );
                this.log.warn(`failed to delete RDP cleanup marker: ${msg}`);
              }
            }
            if (sessionDirCreated) {
              try {
                await this.fs.removeDir(sessionDir);
              } catch (err) {
                const msg = redactSecrets(
                  err instanceof Error ? err.message : String(err),
                  secrets,
                );
                this.log.warn(
                  `failed to remove RDP temp session directory: ${msg}`,
                );
              }
            }
          } else {
            this.log.warn(
              `retaining RDP cleanup marker for ${sessionId} so sweepStale() can retry deleting ${cmdkeyTarget}`,
            );
          }
        } finally {
          // Release in-flight locks strictly AFTER killProcess, cmdkey /delete
          // and file cleanup have all completed.
          this.inFlightTargets.delete(cmdkeyTarget);
          this.inFlightSessionIds.delete(sessionId);
          this.inFlightConnects.delete(inFlightDone);
          resolveInFlight();
        }
      }
    } finally {
      linked.dispose();
    }
  }

  /** Cleanly close and untrack one active RDP session. */
  async disconnect(
    sessionId: string,
    reason = "requested",
  ): Promise<RdpSessionInfo> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new RdpError(
        "SESSION_NOT_FOUND",
        `unknown RDP session '${sessionId}'`,
      );
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new RdpError(
        "SESSION_NOT_FOUND",
        `unknown RDP session '${sessionId}'`,
      );
    }
    this.sessions.delete(sessionId);
    entry.info.state = "disconnected";

    entry.handle.kill();
    if (entry.info.pid !== undefined && !entry.handle.hasExited) {
      try {
        await this.runner.killProcess(entry.info.pid, this.env);
      } catch {
        /* process already exited */
      }
    }

    this.log.info(`RDP session ${sessionId} disconnected (${reason})`);
    return { ...entry.info };
  }

  /** Close every active and in-flight RDP session (used on kill switch and plugin shutdown). */
  async disconnectAll(reason = "shutdown"): Promise<number> {
    const prevAbort = this.launchAbort;
    if (!this.closed) {
      this.launchAbort = new AbortController();
    }
    prevAbort.abort(new Error(`RDP sessions disconnected (${reason})`));

    const pendingConnects = [...this.inFlightConnects];
    const ids = [...this.sessions.keys()];
    let closedCount = 0;
    for (const id of ids) {
      try {
        await this.disconnect(id, reason);
        closedCount += 1;
      } catch {
        /* session already exited concurrently */
      }
    }
    if (pendingConnects.length > 0) {
      await Promise.allSettled(pendingConnects);
    }
    return closedCount;
  }

  /**
   * Startup sweep (AP3): scan the private RDP temp directory for leftover
   * per-session directories from a prior crash or hard kill, delete any
   * recorded `TERMSRV/<host>` `cmdkey` entries, overwrite/unlink `.rdp` files,
   * and remove the stale directories.
   */
  async sweepStale(): Promise<RdpSweepResult> {
    const result: RdpSweepResult = {
      cleanedSessions: 0,
      deletedTargets: 0,
      deletedFiles: 0,
      errors: [],
    };
    let rootKind: RdpEntryKind;
    try {
      rootKind = await this.fs.inspectEntry(this.tempRootDir);
    } catch (err) {
      result.errors.push(
        `failed to inspect RDP temp root: ${err instanceof Error ? err.message : String(err)}`,
      );
      return result;
    }
    if (rootKind === "missing") return result;
    if (rootKind !== "directory") {
      result.errors.push(
        `refused to sweep non-directory RDP temp root (${rootKind})`,
      );
      return result;
    }

    const entries = await this.fs.listDir(this.tempRootDir);
    for (const entry of entries) {
      if (!SESSION_ID_RE.test(entry)) continue;
      // Do not disturb an active or currently launching session in this process.
      if (this.sessions.has(entry) || this.inFlightSessionIds.has(entry)) {
        continue;
      }

      const entryDir = join(this.tempRootDir, entry);
      let entryKind: RdpEntryKind;
      try {
        entryKind = await this.fs.inspectEntry(entryDir);
      } catch (err) {
        result.errors.push(
          `failed to inspect ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      if (entryKind === "missing") continue;
      if (entryKind !== "directory") {
        result.errors.push(
          `refused to sweep non-directory entry ${entry} (${entryKind})`,
        );
        continue;
      }

      let cmdkeyDeleted = true;
      const markerPath = join(entryDir, CLEANUP_MARKER_NAME);
      let rawMarker: string | null = null;
      try {
        rawMarker = await this.fs.readRegularFile(markerPath);
      } catch (err) {
        result.errors.push(
          `failed to read cleanup marker in ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (rawMarker !== null) {
        try {
          const parsed = JSON.parse(rawMarker) as { target?: unknown };
          if (isSafeCmdkeyTarget(parsed.target)) {
            const deleted = await this.deleteCmdkeyTarget(parsed.target, []);
            if (deleted) {
              result.deletedTargets += 1;
            } else {
              cmdkeyDeleted = false;
              result.errors.push(
                `failed to delete cmdkey target ${parsed.target} for ${entry}; retaining ${CLEANUP_MARKER_NAME} for retry`,
              );
            }
          }
        } catch (err) {
          result.errors.push(
            `malformed cleanup marker in ${entry}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let files: string[];
      try {
        files = await this.fs.listDir(entryDir);
      } catch (err) {
        result.errors.push(
          `failed to list ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      for (const file of files) {
        if (!cmdkeyDeleted && file.toLowerCase() === CLEANUP_MARKER_NAME) {
          continue;
        }
        const filePath = join(entryDir, file);
        try {
          const removed = await this.fs.secureDeleteFile(filePath);
          if (removed && file.toLowerCase().endsWith(".rdp")) {
            result.deletedFiles += 1;
          }
        } catch (err) {
          result.errors.push(
            `failed to wipe ${entry}/${file}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (!cmdkeyDeleted) {
        continue;
      }

      try {
        await this.fs.removeDir(entryDir);
        result.cleanedSessions += 1;
      } catch (err) {
        result.errors.push(
          `failed to remove ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result;
  }

  /** Dispatch a structured RDP pack action, returning a redacted result envelope. */
  async act(
    action: RdpAction,
    context: RdpActContext = {},
  ): Promise<RdpActionResult> {
    const secrets =
      action.type === "rdp.connect" && typeof action.password === "string"
        ? [action.password]
        : [];
    try {
      switch (action.type) {
        case "rdp.connect": {
          const session = await this.connect(action, context);
          return { ok: true, session };
        }
        case "rdp.disconnect": {
          const session = await this.disconnect(action.sessionId, "action");
          return { ok: true, session };
        }
        case "rdp.list_sessions":
          return { ok: true, sessions: this.listSessions() };
        case "rdp.sweep_stale": {
          const sweep = await this.sweepStale();
          return { ok: true, sweep };
        }
      }
    } catch (err) {
      if (err instanceof RdpError) {
        return {
          ok: false,
          error: {
            code: err.code,
            message: redactSecrets(err.message, secrets),
          },
        };
      }
      const message = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
      return {
        ok: false,
        error: {
          code: "LAUNCH_FAILED",
          message: message.slice(0, 300),
        },
      };
    }
  }

  /** Stop the manager and close all active RDP sessions. Idempotent. */
  async close(): Promise<void> {
    this.closed = true;
    await this.disconnectAll("shutdown");
  }

  // -------------------------------------------------------------------------

  private assertLaunchActive(signal: AbortSignal): void {
    if (this.closed) {
      throw new RdpError("STOPPED", "the RDP session manager is stopped");
    }
    if (signal.aborted) {
      throw new RdpError("ABORTED", "RDP launch was aborted");
    }
  }

  private async resolveCurrentUserSid(signal?: AbortSignal): Promise<string> {
    if (this.cachedUserSid) return this.cachedUserSid;
    let execResult;
    let execErrorMessage: string | null = null;
    try {
      execResult = await this.runner.exec(
        defaultWhoami(this.env),
        ["/user", "/fo", "csv", "/nh"],
        {
          env: this.env,
          timeoutMs: this.commandTimeoutMs,
          ...(signal ? { signal } : {}),
        },
      );
    } catch (err) {
      execErrorMessage = err instanceof Error ? err.message : String(err);
    }
    if (execErrorMessage !== null) {
      if (signal) this.assertLaunchActive(signal);
      throw new RdpError(
        "ACL_FAILED",
        `could not resolve current robot user SID: ${execErrorMessage}`,
      );
    }
    if (!execResult || execResult.exitCode !== 0) {
      throw new RdpError(
        "ACL_FAILED",
        `whoami.exe failed with exit code ${execResult?.exitCode ?? "unknown"}`,
      );
    }
    const sid = parseWhoamiSid(execResult.stdout);
    if (!sid) {
      throw new RdpError(
        "ACL_FAILED",
        "whoami.exe did not return a valid Windows user SID",
      );
    }
    this.cachedUserSid = sid;
    return sid;
  }

  private async lockAcl(
    targetPath: string,
    userSid: string,
    isDirectory: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const grant = isDirectory ? `*${userSid}:(OI)(CI)F` : `*${userSid}:F`;
    let execResult;
    let execErrorMessage: string | null = null;
    try {
      execResult = await this.runner.exec(
        defaultIcacls(this.env),
        [targetPath, "/inheritance:r", "/grant:r", grant],
        {
          env: this.env,
          timeoutMs: this.commandTimeoutMs,
          ...(signal ? { signal } : {}),
        },
      );
    } catch (err) {
      execErrorMessage = err instanceof Error ? err.message : String(err);
    }
    if (execErrorMessage !== null) {
      if (signal) this.assertLaunchActive(signal);
      throw new RdpError(
        "ACL_FAILED",
        `failed to apply restrictive ACL via icacls.exe: ${execErrorMessage}`,
      );
    }
    if (!execResult || execResult.exitCode !== 0) {
      throw new RdpError(
        "ACL_FAILED",
        `icacls.exe refused to restrict ACL (exit code ${execResult?.exitCode ?? "unknown"})`,
      );
    }
  }

  private async stageCmdkeyCredential(
    cmdkeyTarget: string,
    qualifiedUser: string,
    password: string,
    signal?: AbortSignal,
  ): Promise<void> {
    let execResult;
    let execErrorMessage: string | null = null;
    try {
      execResult = await this.runner.exec(
        defaultCmdkey(this.env),
        [
          `/generic:${cmdkeyTarget}`,
          `/user:${qualifiedUser}`,
          `/pass:${password}`,
        ],
        {
          env: this.env,
          timeoutMs: this.commandTimeoutMs,
          ...(signal ? { signal } : {}),
        },
      );
    } catch (err) {
      execErrorMessage = redactSecrets(
        err instanceof Error ? err.message : String(err),
        [password],
      );
    }
    if (execErrorMessage !== null) {
      if (signal) this.assertLaunchActive(signal);
      throw new RdpError(
        "CREDENTIAL_FAILED",
        `failed to stage temporary RDP credential: ${execErrorMessage}`,
      );
    }
    if (!execResult || execResult.exitCode !== 0) {
      const detail = redactSecrets(
        (execResult?.stderr || execResult?.stdout || "").trim(),
        [password],
      ).slice(0, 200);
      throw new RdpError(
        "CREDENTIAL_FAILED",
        detail
          ? `cmdkey.exe failed (exit ${execResult?.exitCode ?? "unknown"}): ${detail}`
          : `cmdkey.exe failed with exit code ${execResult?.exitCode ?? "unknown"}`,
      );
    }
  }

  private async deleteCmdkeyTarget(
    cmdkeyTarget: string,
    secrets: readonly string[],
  ): Promise<boolean> {
    try {
      const res = await this.runner.exec(
        defaultCmdkey(this.env),
        [`/delete:${cmdkeyTarget}`],
        {
          env: this.env,
          timeoutMs: this.commandTimeoutMs,
        },
      );
      if (res.exitCode !== 0) {
        const detail = redactSecrets(
          (res.stderr || res.stdout || "").trim(),
          secrets,
        ).slice(0, 200);
        this.log.warn(
          `cmdkey /delete for ${cmdkeyTarget} exited ${res.exitCode}${detail ? `: ${detail}` : ""}`,
        );
        return false;
      }
      return true;
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
      this.log.warn(`cmdkey /delete for ${cmdkeyTarget} failed: ${msg}`);
      return false;
    }
  }
}
