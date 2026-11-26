import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  HostServices,
  ProfileContext,
  VibePlugin,
} from "@vibecontrols/plugin-sdk/contract";

import type { HelperStarter } from "../backend.js";
import type { ShellLauncher } from "../files.js";
import { WindowsHelper } from "../helper.js";

/** The fake helper script, run with the Bun that runs the tests. */
export const FAKE_HELPER = [
  process.execPath,
  join(import.meta.dir, "fixtures", "fake-helper.ts"),
] as const;

/** A starter that runs the fake helper in `mode`, whatever command the backend chose. */
export function fakeStarter(
  mode = "ready",
  calls: string[][] = [],
  extraEnv: Record<string, string> = {},
): HelperStarter {
  return (options) => {
    calls.push([...options.command]);
    return WindowsHelper.start({
      ...options,
      command: FAKE_HELPER,
      env: {
        ...options.env,
        PATH: process.env.PATH ?? "",
        FAKE_MODE: mode,
        ...extraEnv,
      },
    });
  };
}

/**
 * `/bin/sh` in its own process group in place of cmd.exe, so the shell
 * plumbing (output, exit codes, timeouts, stopping the tree) runs on Linux.
 */
export const posixShell: ShellLauncher = {
  spawnSpec(command) {
    return { file: "/bin/sh", args: ["-c", command], verbatim: false };
  },
  killTree(pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  },
};

export function tempDir(prefix = "desk-windows-"): string {
  // realpath: the guard compares real paths.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** A logger that keeps what it was told, by level. */
export function recordingLogger() {
  const lines: Array<{ level: string; message: string }> = [];
  const at =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, message: args.map(String).join(" ") });
  return {
    lines,
    logger: {
      info: at("info"),
      warn: at("warn"),
      error: at("error"),
      debug: at("debug"),
    },
  };
}

/** A profile with a quiet logger and a fresh data folder. */
export function profile(
  logger: ProfileContext["logger"] = quietLogger,
): ProfileContext {
  return {
    name: "default",
    dataDir: tempDir("desk-windows-profile-"),
    logger,
  };
}

/** An in-memory stand-in for the agent's provider registry and config. */
export function fakeHost(config: Record<string, string> = {}) {
  const providers: Array<{ type: string; name: string; provider: unknown }> =
    [];
  const host: HostServices = {
    serviceRegistry: {
      registerProvider: (type, provider, name) =>
        void providers.push({ type, name, provider }),
    },
    getConfig: async (key) => config[key],
  };
  return { host, providers };
}

/** What `onServerStart` threw, or undefined when it started. */
export async function startError(
  plugin: VibePlugin,
  host: HostServices,
): Promise<unknown> {
  try {
    await plugin.onServerStart?.({}, host);
  } catch (err) {
    return err;
  }
  return undefined;
}
