/**
 * The environment and command line of the helper and of `shell` commands.
 *
 * Both start from an allow-list of the agent's environment instead of a copy
 * of it, so the agent's own tokens and keys never reach a desk process.
 * Windows variable names are case-insensitive, so they are matched that way.
 */
import { win32 } from "node:path";

/** Variables a Windows desk process may inherit from the agent. */
export const PASSED_ENV = [
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "PUBLIC",
  "ALLUSERSPROFILE",
  "COMPUTERNAME",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "PSModulePath",
  "LANG",
  "TZ",
] as const;

const DEFAULT_SYSTEM_ROOT = "C:\\Windows";

/** The allow-listed variables of `env`, matched without regard to case. */
export function deskEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const byLowerName = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) byLowerName.set(key.toLowerCase(), value);
  }
  const out: Record<string, string> = {};
  for (const key of PASSED_ENV) {
    const value = byLowerName.get(key.toLowerCase());
    if (value !== undefined) out[key] = value;
  }
  if (!out["SystemRoot"]) out["SystemRoot"] = DEFAULT_SYSTEM_ROOT;
  return out;
}

/** `%SystemRoot%`, only when it is an absolute Windows path. */
export function systemRoot(env: Record<string, string>): string {
  const root = env["SystemRoot"];
  return root && win32.isAbsolute(root) && !root.includes('"')
    ? root
    : DEFAULT_SYSTEM_ROOT;
}

/**
 * Windows PowerShell 5.1 by its absolute path, so a `powershell.exe` earlier
 * on PATH cannot stand in for it. PowerShell 7 (`pwsh`) does not work: the
 * helper needs the .NET Framework's JSON serializer.
 */
export function defaultPowerShell(env: Record<string, string>): string {
  return win32.join(
    systemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/** `cmd.exe` by its absolute path; `ComSpec` is not trusted. */
export function defaultCmd(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "cmd.exe");
}

/** `taskkill.exe` by its absolute path, to end a `shell` command's process tree. */
export function defaultTaskkill(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "taskkill.exe");
}

/** `mstsc.exe` by its absolute path, to launch Remote Desktop sessions (P5-19e). */
export function defaultMstsc(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "mstsc.exe");
}

/** `cmdkey.exe` by its absolute path, to stage and remove temporary RDP credentials (P5-19e). */
export function defaultCmdkey(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "cmdkey.exe");
}

/** `icacls.exe` by its absolute path, to lock temporary RDP files to the robot user (P5-19e). */
export function defaultIcacls(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "icacls.exe");
}

/** `whoami.exe` by its absolute path, to resolve the current robot user's SID for ACLs (P5-19e). */
export function defaultWhoami(env: Record<string, string>): string {
  return win32.join(systemRoot(env), "System32", "whoami.exe");
}

/**
 * The helper command line. `-ExecutionPolicy Bypass` applies to this one
 * process only; the machine's policy is not changed. `-NoProfile` keeps the
 * user's profile scripts out of the helper.
 */
export function helperCommand(
  powershell: string,
  script: string,
): readonly string[] {
  return [
    powershell,
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
  ];
}
