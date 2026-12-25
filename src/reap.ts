/**
 * Stale helper process cleanup for `@vibecontrols/vibe-plugin-desk-windows` (BOFF-33917).
 *
 * `desk_windows_helper.ps1` registers the global Win32 hotkey `Ctrl+Alt+Shift+K`.
 * If an older helper survives a crash, abrupt restart, hot reload, or plugin
 * removal, Windows rejects the new helper's `RegisterHotKey` with error 1409
 * (`ERROR_HOTKEY_ALREADY_REGISTERED`).
 *
 * This module enumerates lingering `powershell.exe` processes running
 * `desk_windows_helper.ps1` and terminates their process trees with
 * `taskkill.exe /F /T /PID <pid>` before spawning a new helper and during
 * stop/reload/uninstall teardown.
 */
import { spawn } from "node:child_process";

import { defaultPowerShell, defaultTaskkill, deskEnv } from "./env.js";

export interface ReapCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ReapCommandRunner = (
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<ReapCommandResult>;

export interface ReapHelpersOptions {
  /** Platform override. Tests only. */
  platform?: NodeJS.Platform;
  /** Absolute path to Windows PowerShell 5.1. */
  powershell?: string;
  /** Absolute path to taskkill.exe. */
  taskkill?: string;
  /** Filtered Windows environment. */
  env?: Record<string, string>;
  /** PIDs that must not be terminated (e.g. a newly spawned helper). */
  excludePids?: readonly number[];
  /** Replaces OS process execution. Tests only. */
  runCommand?: ReapCommandRunner;
  /** Per-command timeout in milliseconds (default 5000). */
  timeoutMs?: number;
}

export interface ReapHelpersResult {
  /** PIDs of stale `desk_windows_helper.ps1` processes terminated. */
  killedPids: number[];
  /** Non-fatal warnings encountered while sweeping. */
  errors: string[];
}

const DEFAULT_REAP_TIMEOUT_MS = 5_000;

/**
 * Fixed PowerShell 5.1 snippet that lists PIDs of `powershell.exe` processes
 * running `desk_windows_helper.ps1`. Splitting the filename literal prevents
 * this enumeration command's own command line from matching the wildcard;
 * `$PID` is also excluded defensively.
 */
export const REAP_HELPER_LIST_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';" +
  "$pat='*' + 'desk_windows_' + 'helper.ps1' + '*';" +
  "$procs=Get-CimInstance Win32_Process -Filter \"Name = 'powershell.exe'\";" +
  "if (-not $procs) { $procs=Get-WmiObject Win32_Process -Filter \"Name = 'powershell.exe'\" };" +
  "foreach ($p in $procs) { if ($p.ProcessId -ne $PID -and $p.CommandLine -like $pat) { [Console]::Out.WriteLine($p.ProcessId) } }";

/**
 * Parse unique positive integer PIDs from PowerShell stdout, excluding the
 * current process and any caller-specified PIDs.
 */
export function parseHelperPids(
  stdout: string,
  excludePids: readonly number[] = [],
): number[] {
  const excluded = new Set<number>([process.pid, ...excludePids]);
  const found: number[] = [];
  const seen = new Set<number>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const pid = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (excluded.has(pid) || seen.has(pid)) continue;
    seen.add(pid);
    found.push(pid);
  }
  return found;
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<ReapCommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ReapCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({
        exitCode: -1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      finish({
        exitCode: -1,
        stdout,
        stderr: stderr || `timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ exitCode: -1, stdout, stderr: err.message });
    });
    child.on("exit", (code) => {
      finish({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Find and terminate any lingering `desk_windows_helper.ps1` PowerShell
 * processes so they never leak across reloads/uninstalls or block hotkey
 * registration (`Ctrl+Alt+Shift+K`, Win32 error 1409).
 */
export async function reapExistingHelpers(
  options: ReapHelpersOptions = {},
): Promise<ReapHelpersResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { killedPids: [], errors: [] };
  }
  // Never spawn Windows executables on a non-Windows host unless a test
  // injects a command runner.
  if (!options.runCommand && process.platform !== "win32") {
    return { killedPids: [], errors: [] };
  }

  const env = options.env ?? deskEnv(process.env);
  const powershell = options.powershell ?? defaultPowerShell(env);
  const taskkill = options.taskkill ?? defaultTaskkill(env);
  const run = options.runCommand ?? defaultRunCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REAP_TIMEOUT_MS;
  const errors: string[] = [];
  const killedPids: number[] = [];

  const listResult = await run(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      REAP_HELPER_LIST_SCRIPT,
    ],
    env,
    timeoutMs,
  );

  if (listResult.exitCode !== 0 && !listResult.stdout.trim()) {
    const detail =
      listResult.stderr.trim() || `exit code ${listResult.exitCode}`;
    return {
      killedPids: [],
      errors: [
        `failed to enumerate desk_windows_helper.ps1 processes: ${detail}`,
      ],
    };
  }

  const pids = parseHelperPids(listResult.stdout, options.excludePids);
  for (const pid of pids) {
    const killResult = await run(
      taskkill,
      ["/F", "/T", "/PID", String(pid)],
      env,
      timeoutMs,
    );
    if (killResult.exitCode === 0) {
      killedPids.push(pid);
    } else {
      const detail =
        killResult.stderr.trim() ||
        killResult.stdout.trim() ||
        `exit code ${killResult.exitCode}`;
      // Process may have exited between enumeration and taskkill (code 128).
      if (!/not found/i.test(detail)) {
        errors.push(`failed to terminate helper PID ${pid}: ${detail}`);
      }
    }
  }

  return { killedPids, errors };
}
