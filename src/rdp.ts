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
 * - Credentials are staged via Win32 `CredWriteW` over private helper stdin
 *   JSON IPC (`TERMSRV/<host>`), never via process argv, environment variables,
 *   or shell strings, and never logged.
 * - A `finally` block ALWAYS removes owned staged credentials via Win32
 *   `CredDeleteW` (with non-secret `cmdkey /delete` fallback only when no
 *   helper stager is present) and overwrites/unlinks the `.rdp` file and
 *   per-session directory, whether the launch succeeds, fails, exits early or
 *   is aborted.
 * - A crash-recovery marker (`cleanup.json`, written only for passworded
 *   launches and containing only the `TERMSRV/` target and zero secrets) lets
 *   `sweepStale()` remove any stale `.rdp` files and owned credentials left by
 *   a hard kill on next startup (AP3).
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
  type CredentialStager,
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
  canonicalizeCmdkeyTarget,
  defaultRdpDnsResolver,
  formatCmdkeyTarget,
  isSafeCmdkeyTarget,
  type RdpDnsResolver,
  RdpError,
  type RdpErrorCode,
  type RdpHostCheck,
  redactSecrets,
  resolveAndValidateRdpHost,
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
  /** Secret password; staged via Win32 `CredWriteW` over helper IPC and deleted in `finally`. Never logged, passed in argv/env, or written to `.rdp`. */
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
  /** Timeout (ms) for short-lived helper commands (`icacls`, `whoami`, `cmdkey /delete`). Default: 10000ms. */
  commandTimeoutMs?: number;
  /** Timeout (ms) to confirm `mstsc.exe` process termination on disconnect. Default: 5000ms. */
  terminateTimeoutMs?: number;
  /** Injectable DNS resolver for pre-connect IP verification (H1). Defaults to `dns.lookup(host, { all: true })`. */
  dnsResolver?: RdpDnsResolver;
  /** Native credential stager (H2). Must never pass secrets in argv or env. */
  credentialStager?: CredentialStager;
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

/** Wait up to `timeoutMs` for a process handle to confirm exit. */
function waitProcessExit(
  handle: RdpProcessHandle,
  timeoutMs: number,
): Promise<boolean> {
  if (handle.hasExited) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(exited);
    };
    const timer = setTimeout(
      () => finish(handle.hasExited),
      Math.max(0, timeoutMs),
    );
    void handle.exited.then(() => finish(true));
  });
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  if ("code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return undefined;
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
  private readonly dnsResolver: RdpDnsResolver;
  private readonly credentialStager: CredentialStager | undefined;
  private readonly launchGraceMs: number;
  private readonly commandTimeoutMs: number;
  private readonly terminateTimeoutMs: number;
  private readonly now: () => Date;
  private readonly generateSessionId: () => string;
  private readonly log: RdpLogger;

  private readonly sessions = new Map<string, ActiveSession>();
  private readonly inFlightTargets = new Set<string>();
  private readonly activeCredentialTargets = new Set<string>();
  private readonly targetLocks = new Map<string, Promise<void>>();
  private readonly inFlightSessionIds = new Set<string>();
  private readonly inFlightConnects = new Set<Promise<void>>();
  private launchAbort = new AbortController();
  private cachedUserSid: string | null = null;
  private tempRootLocked = false;
  private killSwitchEngaged = false;
  private closed = false;

  constructor(private readonly options: RdpSessionManagerOptions = {}) {
    this.env = deskEnv(options.env ?? process.env);
    this.tempRootDir =
      options.tempRootDir ?? join(tmpdir(), "vibe-desk-windows-rdp");
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? defaultRdpCommandRunner;
    this.fs = options.fs ?? defaultRdpFileSystem;
    this.dnsResolver = options.dnsResolver ?? defaultRdpDnsResolver;
    this.credentialStager = options.credentialStager ?? this.runner.credentials;
    this.launchGraceMs = options.launchGraceMs ?? 1_500;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.terminateTimeoutMs = options.terminateTimeoutMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
    this.generateSessionId =
      options.generateSessionId ?? defaultGenerateSessionId;
    this.log = options.logger ?? NOOP_LOGGER;
  }

  /** Number of currently tracked active RDP sessions. */
  get activeSessionCount(): number {
    return this.sessions.size;
  }

  /** True while the local kill switch is latched closed on this manager (M6). */
  get isKilled(): boolean {
    return this.killSwitchEngaged;
  }

  /**
   * Latch the kill switch closed on this RDP manager and tear down all active
   * and in-flight sessions (M6 / BOFF-19434). Future `connect()` calls are
   * refused until {@link releaseKillSwitch} is explicitly called.
   */
  async kill(reason = "kill_switch"): Promise<number> {
    this.killSwitchEngaged = true;
    return this.disconnectAll(reason);
  }

  /**
   * Explicitly clear the latched kill switch so new RDP sessions may be
   * authorized again (M6). No-op if the manager is already stopped.
   */
  releaseKillSwitch(): void {
    if (this.closed || !this.killSwitchEngaged) return;
    this.killSwitchEngaged = false;
    this.launchAbort = new AbortController();
  }

  /**
   * Ensure the private RDP root directory exists and has a validated,
   * robot-user-only ACL (M5). Safe to invoke before startup sweeps.
   */
  async ensurePrivateRoot(signal?: AbortSignal): Promise<string> {
    const rootWasMissing =
      (await this.fs.inspectEntry(this.tempRootDir)) === "missing";
    await this.fs.ensurePrivateDir(this.tempRootDir);
    const userSid = await this.resolveCurrentUserSid(signal);
    if (!this.tempRootLocked || rootWasMissing) {
      await this.lockAcl(this.tempRootDir, userSid, true, signal);
      this.tempRootLocked = true;
    }
    return userSid;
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
    if (this.killSwitchEngaged) {
      throw new RdpError(
        "ABORTED",
        "RDP connections are blocked because the kill switch is engaged",
      );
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

    const hostPolicyOptions = {
      ...(this.options.allowLoopback !== undefined
        ? { allowLoopback: this.options.allowLoopback }
        : {}),
      ...(this.options.allowPrivate !== undefined
        ? { allowPrivate: this.options.allowPrivate }
        : {}),
    };
    const validatedHost = validateRdpHost(request.host, hostPolicyOptions);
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
    if (password !== undefined && !this.credentialStager) {
      throw new RdpError(
        "CREDENTIAL_FAILED",
        "native Windows credential stager is required to stage RDP passwords without process argv exposure",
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

      // H1 / BOFF-19434: resolve hostname and verify EVERY IPv4/IPv6 address
      // against host policy before creating any files or launching mstsc.exe.
      await resolveAndValidateRdpHost(validatedHost, {
        ...hostPolicyOptions,
        resolver: this.dnsResolver,
      });
      this.assertLaunchActive(linked.signal);

      const cmdkeyTarget = canonicalizeCmdkeyTarget(
        formatCmdkeyTarget(validatedHost.host),
      );
      if (
        this.inFlightTargets.has(cmdkeyTarget) ||
        this.activeCredentialTargets.has(cmdkeyTarget)
      ) {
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
      let credentialOwned = false;
      let credentialTargetReserved = false;
      let spawned: RdpProcessHandle | null = null;
      let launchSucceeded = false;
      let activeSession: ActiveSession | null = null;

      try {
        const userSid = await this.ensurePrivateRoot(linked.signal);
        this.assertLaunchActive(linked.signal);

        await this.fs.createExclusiveDir(sessionDir);
        sessionDirCreated = true;
        await this.lockAcl(sessionDir, userSid, true, linked.signal);

        // Write hardened .rdp file exclusively (O_EXCL, 0600, robot user ACL).
        await this.fs.writeFileExclusive(rdpPath, rdpContent);
        rdpFileCreated = true;
        await this.lockAcl(rdpPath, userSid, false, linked.signal);

        // M4 / H2: only write a credential cleanup marker and stage a
        // credential when a password is supplied. Serialize staging/cleanup per
        // canonical target and track active targets so sweeps never collide.
        if (password !== undefined && username !== undefined) {
          const qualifiedUser =
            domain !== undefined && !hasQualifiedUsername
              ? `${domain}\\${username}`
              : username;
          await this.withTargetLock(cmdkeyTarget, async () => {
            this.assertLaunchActive(linked.signal);
            this.activeCredentialTargets.add(cmdkeyTarget);
            credentialTargetReserved = true;

            // M7: Persist the session-tagged crash-recovery marker BEFORE staging
            // so a crash immediately after CredWriteW still leaves the target and
            // sessionId tag on disk for startup recovery. Best-effort ownership
            // verification via sessionId runs before deletion (CredDeleteW is
            // non-atomic), avoiding deletion of pre-existing entries on CREDENTIAL_EXISTS.
            const markerPayload = JSON.stringify({
              sessionId,
              target: cmdkeyTarget,
              hasCredential: true,
              sessionTagged: true,
              createdAt: this.now().toISOString(),
            });
            await this.fs.writeFileExclusive(markerPath, markerPayload);
            markerCreated = true;
            await this.lockAcl(markerPath, userSid, false, linked.signal);

            credentialOwned = true;
            try {
              await this.stageCredential(
                cmdkeyTarget,
                qualifiedUser,
                password,
                linked.signal,
                sessionId,
              );
            } catch (err) {
              // If the target already had a pre-existing credential, we do not
              // own it and must never delete it during cleanup (M4).
              if (errorCodeOf(err) === "CREDENTIAL_EXISTS") {
                credentialOwned = false;
                throw new RdpError(
                  "CREDENTIAL_FAILED",
                  "refused to overwrite a pre-existing Windows Credential Manager entry for this target",
                );
              }
              throw err;
            }
          });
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
        activeSession = active;
        this.sessions.set(sessionId, active);
        void spawned.exited.then(() => {
          const current = this.sessions.get(sessionId);
          if (current === active) {
            current.info.state = "disconnected";
            this.sessions.delete(sessionId);
          }
        });

        launchSucceeded = true;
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

          // Always delete owned credential regardless of launch outcome or abort.
          let credentialDeleted = true;
          if (credentialOwned) {
            credentialDeleted = await this.withTargetLock(cmdkeyTarget, () =>
              this.deleteCredentialTarget(cmdkeyTarget, secrets, sessionId),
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

          // Only remove cleanup.json and sessionDir if credential deletion succeeded.
          // When deletion fails, retain them so sweepStale() can retry (AP3).
          if (credentialDeleted) {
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
          // Release target and in-flight locks strictly AFTER killProcess,
          // credential deletion, and file cleanup have all completed.
          if (credentialTargetReserved) {
            this.activeCredentialTargets.delete(cmdkeyTarget);
          }
          this.inFlightTargets.delete(cmdkeyTarget);
          this.inFlightSessionIds.delete(sessionId);
          this.inFlightConnects.delete(inFlightDone);
          resolveInFlight();
        }
      }

      // M6 / BOFF-19434: re-check caller signal and kill/stop state AFTER
      // awaited cleanup and right before returning success. If tripped during
      // cleanup, terminate the launched session and fail closed.
      if (
        this.closed ||
        this.killSwitchEngaged ||
        linked.signal.aborted ||
        context.signal?.aborted
      ) {
        if (activeSession) {
          try {
            await this.terminateAndUntrack(sessionId, activeSession, "aborted");
          } catch (err) {
            this.log.warn(
              `failed to confirm termination after late abort for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        this.assertLaunchActive(linked.signal);
        throw new RdpError("ABORTED", "RDP launch was aborted");
      }

      this.log.info(
        `RDP session ${sessionId} launched for ${validatedHost.host}:${port}`,
      );
      return { ...activeSession!.info };
    } finally {
      linked.dispose();
    }
  }

  /** Cleanly close and untrack one active RDP session after confirming termination (M6). */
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
    return this.terminateAndUntrack(sessionId, entry, reason);
  }

  /** Close every active and in-flight RDP session (used on kill switch and plugin shutdown). */
  async disconnectAll(reason = "shutdown"): Promise<number> {
    if (reason === "kill_switch" || reason.startsWith("windows-")) {
      this.killSwitchEngaged = true;
    }
    const prevAbort = this.launchAbort;
    // M6: never mint a fresh active AbortController while stopped or kill-switched.
    if (!this.closed && !this.killSwitchEngaged) {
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
      } catch (err) {
        if (err instanceof RdpError && err.code === "SESSION_NOT_FOUND") {
          continue;
        }
        this.log.warn(
          `failed to confirm termination of RDP session ${id} during ${reason}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (pendingConnects.length > 0) {
      await Promise.allSettled(pendingConnects);
    }
    return closedCount;
  }

  /**
   * Startup sweep (AP3): validate the private RDP root ACL first (M5), then
   * scan for leftover per-session directories from a prior crash or hard kill,
   * delete any non-active recorded `TERMSRV/<host>` credentials (M4),
   * overwrite/unlink regular `.rdp` files while rejecting symlinks/hard links
   * (M5), and remove the stale directories.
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

    // M5 / BOFF-19434: validate and lock the private root ACL BEFORE listing
    // or mutating any child entries inside the root.
    try {
      const userSid = await this.resolveCurrentUserSid();
      await this.lockAcl(this.tempRootDir, userSid, true);
      this.tempRootLocked = true;
    } catch (err) {
      result.errors.push(
        `refused to sweep RDP temp root before ACL validation succeeded: ${err instanceof Error ? err.message : String(err)}`,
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

      let credentialDeleted = true;
      let skippedActiveTarget = false;
      const markerPath = join(entryDir, CLEANUP_MARKER_NAME);
      let markerKind: RdpEntryKind = "missing";
      try {
        markerKind = await this.fs.inspectEntry(markerPath);
      } catch (err) {
        result.errors.push(
          `failed to inspect cleanup marker in ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (markerKind === "symlink" || markerKind === "hardlink") {
        result.errors.push(
          `refused to read unsafe cleanup marker in ${entry} (${markerKind})`,
        );
        continue;
      }
      let rawMarker: string | null = null;
      if (markerKind === "file") {
        try {
          rawMarker = await this.fs.readRegularFile(markerPath);
        } catch (err) {
          result.errors.push(
            `failed to read cleanup marker in ${entry}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (rawMarker !== null) {
        try {
          const parsed = JSON.parse(rawMarker) as {
            sessionId?: unknown;
            target?: unknown;
            hasCredential?: unknown;
            sessionTagged?: unknown;
          };
          const isSessionTagged = parsed.sessionTagged === true;
          const markerSessionTag =
            isSessionTagged &&
            typeof parsed.sessionId === "string" &&
            /^[A-Za-z0-9_-]{1,64}$/.test(parsed.sessionId)
              ? parsed.sessionId
              : undefined;
          if (
            parsed.hasCredential === true &&
            isSafeCmdkeyTarget(parsed.target)
          ) {
            const canonicalTarget = canonicalizeCmdkeyTarget(parsed.target);
            if (
              this.activeCredentialTargets.has(canonicalTarget) ||
              this.inFlightTargets.has(canonicalTarget)
            ) {
              skippedActiveTarget = true;
            } else if (
              isSessionTagged &&
              (!this.credentialStager || !markerSessionTag)
            ) {
              // M7: A session-tagged pre-stage marker cannot be deleted via
              // untagged cmdkey /delete; retain the marker until a stager-backed
              // manager can verify ownership by sessionTag.
              credentialDeleted = false;
              result.errors.push(
                `cannot verify session-tagged credential ownership for ${canonicalTarget} in ${entry} without native credential stager; retaining ${CLEANUP_MARKER_NAME}`,
              );
            } else {
              await this.withTargetLock(canonicalTarget, async () => {
                if (
                  this.activeCredentialTargets.has(canonicalTarget) ||
                  this.inFlightTargets.has(canonicalTarget)
                ) {
                  skippedActiveTarget = true;
                  return;
                }
                const deleted = await this.deleteCredentialTarget(
                  canonicalTarget,
                  [],
                  markerSessionTag,
                  !isSessionTagged,
                );
                if (deleted) {
                  result.deletedTargets += 1;
                } else {
                  credentialDeleted = false;
                  result.errors.push(
                    `failed to delete credential target ${canonicalTarget} for ${entry}; retaining ${CLEANUP_MARKER_NAME} for retry`,
                  );
                }
              });
            }
          }
        } catch (err) {
          result.errors.push(
            `malformed cleanup marker in ${entry}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (skippedActiveTarget) {
        continue;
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

      let unsafeEntryFound = false;
      for (const file of files) {
        if (!credentialDeleted && file.toLowerCase() === CLEANUP_MARKER_NAME) {
          continue;
        }
        const filePath = join(entryDir, file);
        let fileKind: RdpEntryKind;
        try {
          fileKind = await this.fs.inspectEntry(filePath);
        } catch (err) {
          result.errors.push(
            `failed to inspect ${entry}/${file}: ${err instanceof Error ? err.message : String(err)}`,
          );
          unsafeEntryFound = true;
          continue;
        }
        if (fileKind === "missing") continue;
        if (fileKind !== "file") {
          result.errors.push(
            `refused to delete unsafe entry ${entry}/${file} (${fileKind})`,
          );
          unsafeEntryFound = true;
          continue;
        }
        try {
          const removed = await this.fs.secureDeleteFile(filePath);
          if (removed && file.toLowerCase().endsWith(".rdp")) {
            result.deletedFiles += 1;
          }
        } catch (err) {
          result.errors.push(
            `failed to wipe ${entry}/${file}: ${err instanceof Error ? err.message : String(err)}`,
          );
          unsafeEntryFound = true;
        }
      }

      if (!credentialDeleted || unsafeEntryFound) {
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
    if (this.killSwitchEngaged) {
      throw new RdpError(
        "ABORTED",
        "RDP connections are blocked because the kill switch is engaged",
      );
    }
    if (signal.aborted) {
      throw new RdpError("ABORTED", "RDP launch was aborted");
    }
  }

  private async withTargetLock<T>(
    canonicalTarget: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.targetLocks.get(canonicalTarget) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.targetLocks.set(canonicalTarget, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.targetLocks.get(canonicalTarget) === tail) {
        this.targetLocks.delete(canonicalTarget);
      }
    }
  }

  private async terminateAndUntrack(
    sessionId: string,
    entry: ActiveSession,
    reason: string,
  ): Promise<RdpSessionInfo> {
    entry.handle.kill();
    if (entry.info.pid !== undefined && !entry.handle.hasExited) {
      try {
        await this.runner.killProcess(entry.info.pid, this.env);
      } catch (err) {
        throw new RdpError(
          "LAUNCH_FAILED",
          `failed to terminate RDP session '${sessionId}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const confirmed = await waitProcessExit(
      entry.handle,
      this.terminateTimeoutMs,
    );
    if (!confirmed) {
      throw new RdpError(
        "LAUNCH_FAILED",
        `failed to confirm termination of RDP session '${sessionId}'`,
      );
    }
    entry.info.state = "disconnected";
    if (this.sessions.get(sessionId) === entry) {
      this.sessions.delete(sessionId);
    }
    this.log.info(`RDP session ${sessionId} disconnected (${reason})`);
    return { ...entry.info };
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

  private async stageCredential(
    cmdkeyTarget: string,
    qualifiedUser: string,
    password: string,
    signal?: AbortSignal,
    sessionTag?: string,
  ): Promise<void> {
    const stager = this.credentialStager;
    if (!stager) {
      throw new RdpError(
        "CREDENTIAL_FAILED",
        "native Windows credential stager is required to stage RDP passwords without process argv exposure",
      );
    }
    try {
      const opts =
        signal || sessionTag
          ? {
              ...(signal ? { signal } : {}),
              ...(sessionTag ? { sessionTag } : {}),
            }
          : undefined;
      await stager.stage(cmdkeyTarget, qualifiedUser, password, opts);
    } catch (err) {
      if (errorCodeOf(err) === "CREDENTIAL_EXISTS") {
        throw err;
      }
      if (signal) this.assertLaunchActive(signal);
      const redacted = redactSecrets(
        err instanceof Error ? err.message : String(err),
        [password],
      ).slice(0, 200);
      throw new RdpError(
        "CREDENTIAL_FAILED",
        `failed to stage temporary RDP credential: ${redacted}`,
      );
    }
  }

  private async deleteCredentialTarget(
    cmdkeyTarget: string,
    secrets: readonly string[],
    sessionTag?: string,
    legacyMarker = false,
  ): Promise<boolean> {
    if (this.credentialStager) {
      try {
        const opts =
          sessionTag || legacyMarker
            ? {
                ...(sessionTag ? { sessionTag } : {}),
                ...(legacyMarker ? { legacyMarker: true } : {}),
              }
            : undefined;
        const ok = await this.credentialStager.delete(cmdkeyTarget, opts);
        if (!ok) {
          this.log.warn(
            `credential stager delete for ${cmdkeyTarget} returned false`,
          );
        }
        return ok;
      } catch (err) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          secrets,
        ).slice(0, 200);
        this.log.warn(`credential delete for ${cmdkeyTarget} failed: ${msg}`);
        return false;
      }
    }
    if (sessionTag) {
      // Never fall back to untagged cmdkey /delete for a session-tagged marker.
      this.log.warn(
        `refusing untagged cmdkey /delete for session-tagged target ${cmdkeyTarget}`,
      );
      return false;
    }
    // Non-secret fallback only (never passes any password on argv).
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
