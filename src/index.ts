/**
 * @vibecontrols/vibe-plugin-desk-windows
 *
 * The Windows desktop provider for BotManor Stewards desks (BOFF-16566;
 * BotManor spec `10-STEWARDS-TECH-SPEC.md` §7, plan §5.5). It registers a
 * Windows `DeskBackend` under the `desk` provider type, so a Steward can use
 * a person's own Windows PC through the VibeControls agent's command
 * channel, with no public tunnel. Install it next to
 * `@vibecontrols/vibe-plugin-desk`, which routes actions to it and enforces
 * fencing, idempotency, workspace-folder confinement, timeouts, local
 * consent and the kill switch.
 *
 * Signing: this plugin hands a person's own machine to a Steward, so every
 * release is signed (BOFF-16561; spec §8 T7) and the agent loads it only
 * with a valid `vibe-plugin.sig.json`. It is offered opt-in: the agent's
 * plugin catalog pins it (untrusted, not a default) and the desk meta lists
 * it in `DESK_PROVIDERS` without `defaultOn` (BOFF-16566).
 *
 * At start the plugin launches its helper (Windows PowerShell running
 * UI Automation). On another platform, or when the helper cannot start (no
 * interactive desktop, PowerShell missing or blocked), it refuses to start
 * with a clear error and registers nothing.
 *
 * Configuration (`vibe config --set <key>=<value>`):
 *   desk-windows.powershell   Windows PowerShell 5.1 for the helper
 *                             (default: %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe)
 *   desk-windows.open-apps    comma-separated app names (`notepad,calc`): when
 *                             set, desk contract v3 `open_app` opens only these,
 *                             and only these take arguments (default: any
 *                             registered GUI application that does not run
 *                             commands, without arguments). Read at start:
 *                             `vibe restart` after a change.
 *   desk-windows.rdp-allowed-hosts
 *                             comma-separated `host`, `host:port`, `*.domain` or
 *                             `*.domain:port` entries allowed for the Remote
 *                             Desktop (`mstsc`) pack (P5-19e). Unset: no local
 *                             host restriction beyond built-in SSRF checks.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join as joinPath, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  HostServices,
  PluginStopContext,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";

import { type HelperStarter, WindowsDeskBackend } from "./backend.js";
import type { HelperEvent, HelperInfo } from "./helper.js";
import type {
  RdpActContext,
  RdpAction,
  RdpActionResult,
  RdpConnectRequest,
  RdpSessionInfo,
  RdpSessionManager,
  RdpSessionManagerOptions,
  RdpSweepResult,
} from "./rdp.js";
import { ownerRdpHostCheck } from "./rdp-validate.js";
import { reapExistingHelpers, type ReapHelpersResult } from "./reap.js";
import { parseOpenApps } from "./v3.js";

const PLUGIN_NAME = "desk-windows";
const PLUGIN_PACKAGE_NAME = "@vibecontrols/vibe-plugin-desk-windows";
const PLUGIN_VERSION = getPluginVersion();

/** The provider type the `vibe-plugin-desk` meta routes to. */
export const DESK_PROVIDER_TYPE = "desk";

/** The desk meta's `desk`/`kill` service (vibe-plugin-desk, BOFF-16567). */
interface DeskKillService {
  kill(source: string): void;
}

export const DESK_WINDOWS_CONFIG = {
  powershell: "desk-windows.powershell",
  openApps: "desk-windows.open-apps",
  rdpAllowedHosts: "desk-windows.rdp-allowed-hosts",
} as const;

function getPluginVersion(): string {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10 && dir && dir !== dirname(dir); i++) {
      const pkgPath = joinPath(dir, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
            name?: string;
            version?: string;
          };
          if (
            pkg.name === PLUGIN_PACKAGE_NAME &&
            typeof pkg.version === "string"
          ) {
            return pkg.version;
          }
        } catch {
          /* malformed package.json: keep walking up */
        }
      }
      dir = dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return "0.0.0";
}

/** The plugin refuses to start anywhere but Windows. */
export class NotWindowsError extends Error {
  constructor(platform: string) {
    super(`desk-windows runs only on Windows (this is ${platform})`);
    this.name = "NotWindowsError";
  }
}

/**
 * The configured PowerShell, only when it is an absolute Windows path to a
 * `powershell.exe`; anything else falls back to the default.
 */
export function parsePowerShell(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!win32.isAbsolute(value) || value.includes('"')) return undefined;
  return /(^|\\)powershell\.exe$/i.test(value) ? value : undefined;
}

export interface DeskWindowsPluginOptions {
  /** Replaces the helper starter. Tests only. */
  start?: HelperStarter;
  /** Replaces the helper command. Tests only. */
  helperCommand?: readonly string[];
  /** Environment the helper and shell commands start from. Tests only. */
  env?: NodeJS.ProcessEnv;
  /** Replaces `process.platform`. Tests only. */
  platform?: NodeJS.Platform;
  /** Overrides for the Remote Desktop (`mstsc`) application pack. Tests only. */
  rdp?: RdpSessionManagerOptions;
  /** Replaces stale `desk_windows_helper.ps1` sweeping. Tests only. */
  reapHelpers?: (excludePids?: readonly number[]) => Promise<ReapHelpersResult>;
}

function describeScreen(info: HelperInfo): string {
  const accessibility = info.uia
    ? "UI Automation on"
    : `UI Automation off: ${info.uiaError ?? "unavailable"}`;
  return `${info.width}x${info.height} at (${info.left}, ${info.top}), ${accessibility}`;
}

/**
 * Scoped RDP service interface registered under `desk-windows`/`rdp`.
 * Intentionally omits `releaseKillSwitch()` so service callers cannot bypass
 * desk kill-switch authority.
 */
export interface RdpService {
  readonly activeSessionCount: number;
  readonly isKilled: boolean;
  listSessions(): RdpSessionInfo[];
  getSession(sessionId: string): RdpSessionInfo | undefined;
  connect(
    request: RdpConnectRequest,
    context?: RdpActContext,
  ): Promise<RdpSessionInfo>;
  disconnect(sessionId: string, reason?: string): Promise<RdpSessionInfo>;
  disconnectAll(reason?: string): Promise<number>;
  kill(reason?: string): Promise<number>;
  sweepStale(): Promise<RdpSweepResult>;
  act(action: RdpAction, context?: RdpActContext): Promise<RdpActionResult>;
}

function createRdpServiceView(rdp: RdpSessionManager): RdpService {
  return {
    get activeSessionCount() {
      return rdp.activeSessionCount;
    },
    get isKilled() {
      return rdp.isKilled;
    },
    listSessions: () => rdp.listSessions(),
    getSession: (sessionId) => rdp.getSession(sessionId),
    connect: (request, context) => rdp.connect(request, context),
    disconnect: (sessionId, reason) => rdp.disconnect(sessionId, reason),
    disconnectAll: (reason) => rdp.disconnectAll(reason),
    kill: (reason) => rdp.kill(reason),
    sweepStale: () => rdp.sweepStale(),
    act: (action, context) => rdp.act(action, context),
  };
}

export function createDeskWindowsPlugin(
  options: DeskWindowsPluginOptions = {},
): VibePluginFactory {
  return (ctx: ProfileContext): VibePlugin => {
    const log = new BoundLogger(ctx.logger, PLUGIN_NAME);
    let backend: WindowsDeskBackend | null = null;
    let configuredPowerShell: string | undefined;

    const runReap = async (
      excludePids?: readonly number[],
    ): Promise<ReapHelpersResult> => {
      if (options.reapHelpers) {
        return options.reapHelpers(excludePids);
      }
      if (options.start) {
        return { killedPids: [], errors: [] };
      }
      const platform = options.platform ?? process.platform;
      const result = await reapExistingHelpers({
        platform,
        powershell: configuredPowerShell,
        excludePids,
      });
      if (result.killedPids.length > 0) {
        log.info(
          `stopped ${result.killedPids.length} existing desk_windows_helper.ps1 process(es): ${result.killedPids.join(", ")}`,
        );
      }
      for (const err of result.errors) {
        log.warn(err);
      }
      return result;
    };

    const lifecycle = createLifecycleHooks({
      name: PLUGIN_NAME,
      telemetryEventName: "desk-windows.ready",
      onInit: async (host: HostServices) => {
        const platform = options.platform ?? process.platform;
        if (platform !== "win32") {
          const err = new NotWindowsError(platform);
          log.error(err.message);
          throw err;
        }
        // Close any previously tracked backend before spawning a fresh one.
        if (backend) {
          const previous = backend;
          backend = null;
          await previous.close();
        }
        const configured = (
          await host.getConfig?.(DESK_WINDOWS_CONFIG.powershell)
        )?.trim();
        const powershell = parsePowerShell(configured);
        configuredPowerShell = powershell;
        if (configured && !powershell) {
          log.warn(
            `${DESK_WINDOWS_CONFIG.powershell} is not an absolute path to powershell.exe; using the default`,
          );
        }
        let candidate: WindowsDeskBackend | null = null;
        // The kill hotkey and the tray's "Stop Steward" press the desk
        // meta's kill switch. Only pressing is offered: releasing it stays
        // with the person (`vibe desk` on the CLI).
        const onEvent = (event: HelperEvent) => {
          if (event.event === "notice") {
            log.warn(event.message);
            return;
          }
          // The person's input goes to the desk meta through the backend's
          // onUserInput hook (S-16567), never here.
          if (event.event !== "kill") return;
          void (backend ?? candidate)?.rdp.kill(`windows-${event.source}`);
          const kill = host.serviceRegistry?.getService?.<DeskKillService>(
            "desk",
            "kill",
          );
          if (!kill) {
            log.error(
              "Stop Steward was pressed but the desk plugin is not loaded; run `vibe desk kill`",
            );
            return;
          }
          log.warn(`kill switch pressed on this PC (${event.source})`);
          kill.kill(`windows-${event.source}`);
        };
        const openApps = parseOpenApps(
          await host.getConfig?.(DESK_WINDOWS_CONFIG.openApps),
        );
        const rdpHostCheck = ownerRdpHostCheck(
          await host.getConfig?.(DESK_WINDOWS_CONFIG.rdpAllowedHosts),
        );
        const rdpOptions: RdpSessionManagerOptions = {
          tempRootDir: joinPath(ctx.dataDir, "rdp-sessions"),
          platform,
          logger: log,
          ...(rdpHostCheck ? { hostCheck: rdpHostCheck } : {}),
          ...options.rdp,
        };
        candidate = new WindowsDeskBackend({
          onEvent,
          platform,
          reapHelpers: runReap,
          ...(openApps.length ? { openApps } : {}),
          ...(powershell ? { powershell } : {}),
          ...(options.env ? { env: options.env } : {}),
          ...(options.start ? { start: options.start } : {}),
          ...(options.helperCommand
            ? { helperCommand: options.helperCommand }
            : {}),
          rdp: rdpOptions,
        });
        let info: HelperInfo;
        try {
          info = await candidate.connect();
        } catch (err) {
          await candidate.close();
          const reason = err instanceof Error ? err.message : String(err);
          log.error(`Windows desk not started: ${reason}`);
          throw new Error(`desk-windows cannot start: ${reason}`, {
            cause: err,
          });
        }
        try {
          const swept = await candidate.rdp.sweepStale();
          if (swept.cleanedSessions > 0) {
            log.info(
              `RDP startup sweep removed ${swept.cleanedSessions} stale session(s) (${swept.deletedTargets} cmdkey target(s), ${swept.deletedFiles} .rdp file(s))`,
            );
          }
          if (swept.errors.length > 0) {
            log.warn(
              `RDP startup sweep reported ${swept.errors.length} warning(s)`,
            );
          }
        } catch (err) {
          log.warn(
            `RDP startup sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        backend = candidate;
        host.serviceRegistry?.registerProvider?.(
          DESK_PROVIDER_TYPE,
          candidate,
          PLUGIN_NAME,
        );
        host.serviceRegistry?.registerService?.(
          PLUGIN_NAME,
          "rdp",
          createRdpServiceView(candidate.rdp),
        );
        log.info(`Windows desk registered (${describeScreen(info)})`);
        if (!info.uia) {
          log.warn(
            "snapshots and refs are unavailable without UI Automation; screenshots are returned unmasked with a warning",
          );
        }
      },
      onShutdown: async (context?: PluginStopContext) => {
        const current = backend;
        backend = null;
        if (current) {
          await current.close();
        } else {
          await runReap();
        }
        log.info(`Windows desk stopped (${context?.reason ?? "shutdown"})`);
      },
      onNuke: async (_hostServices, nukeCtx) => {
        if (nukeCtx.dryRun) {
          return { reaped: ["Windows desk helper process(es)"] };
        }
        const current = backend;
        backend = null;
        if (current) {
          await current.close();
        } else {
          await runReap();
        }
        return { reaped: ["Windows desk helper process(es)"] };
      },
    });

    return {
      name: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      description:
        "Steward desk provider: a Windows desktop driven through the desk API with UI Automation",
      tags: ["backend", "provider"],
      capabilities: {
        telemetry: true,
      },
      onServerStart: lifecycle.onServerStart,
      onServerStop: lifecycle.onServerStop,
      onNuke: lifecycle.onNuke,
    };
  };
}

export const createPlugin: VibePluginFactory = createDeskWindowsPlugin();

export default createPlugin;

export {
  OPEN_APP_WAIT_MS,
  UNMASKED_WARNING,
  WINDOWS_ACTIONS,
  WINDOWS_LIMITS,
  WINDOWS_SELECTOR_PLATFORMS,
  WINDOWS_TARGET_KINDS,
  WINDOWS_V2_ACTIONS,
  WINDOWS_V3_ACTIONS,
  type WindowsAppInfo,
  WindowsDeskBackend,
  type WindowsIndicatorState,
  type WindowsRecordingState,
  type WindowsUserInput,
  type WindowsViewerKind,
  type WindowsViewingState,
} from "./backend.js";
export {
  defaultCmdkey,
  defaultIcacls,
  defaultMstsc,
  defaultPowerShell,
  defaultWhoami,
  deskEnv,
  helperCommand,
  PASSED_ENV,
} from "./env.js";
export {
  HelperError,
  type HelperEvent,
  type HelperInfo,
  parseHelperEvent,
  WindowsHelper,
  WindowsUnavailableError,
} from "./helper.js";
export { type KeyStroke, parseKeys } from "./keys.js";
export {
  RDP_ACTIONS,
  type RdpActContext,
  type RdpAction,
  type RdpActionResult,
  type RdpActionType,
  type RdpConnectRequest,
  type RdpLogger,
  type RdpSessionInfo,
  RdpSessionManager,
  type RdpSessionManagerOptions,
  type RdpSweepResult,
  REMOTE_DESKTOP_UI_PACK,
  type RemoteDesktopUiElement,
} from "./rdp.js";
export {
  type CredentialStager,
  defaultRdpCommandRunner,
  defaultRdpFileSystem,
  parseWhoamiSid,
  type RdpCommandResult,
  type RdpCommandRunner,
  type RdpEntryKind,
  type RdpFileSystem,
  type RdpProcessHandle,
} from "./rdp-runner.js";
export {
  buildRdpFileContent,
  canonicalizeCmdkeyTarget,
  classifyHost,
  defaultRdpDnsResolver,
  formatCmdkeyTarget,
  hasUnsafeControlChars,
  isSafeCmdkeyTarget,
  ownerRdpHostCheck,
  parseRdpAllowedHosts,
  parseRdpHostEntry,
  RDP_DEFAULTS,
  RDP_ERROR_CODES,
  type RdpAllowedHostEntry,
  type RdpDnsResolver,
  RdpError,
  type RdpErrorCode,
  type RdpFileSpec,
  type RdpHostCheck,
  type RdpHostTarget,
  type RdpHostValidationOptions,
  type RdpResolvedAddress,
  rdpHostAllowed,
  redactSecrets,
  resolveAndValidateRdpHost,
  type ValidatedRdpHost,
  validateRdpDimensions,
  validateRdpDomain,
  validateRdpHost,
  validateRdpPassword,
  validateRdpPort,
  validateRdpUsername,
} from "./rdp-validate.js";
export { isV3Request, parseOpenApps } from "./v3.js";
export {
  parseHelperPids,
  REAP_HELPER_LIST_SCRIPT,
  reapExistingHelpers,
  type ReapCommandResult,
  type ReapCommandRunner,
  type ReapHelpersOptions,
  type ReapHelpersResult,
} from "./reap.js";
