/**
 * `read_file`, `write_file` and `shell` for the Windows desk.
 *
 * The SDK desk guard has already confined every path to the workspace
 * folder after resolving symlinks and junctions, and hands the result over
 * in `ConfinedPaths`. These functions only use those paths. The last path
 * component is checked again just before it is opened and refused when it
 * is a link (a symlink or a junction), so a link swapped in after the guard
 * checked the path is not followed. Windows has no O_NOFOLLOW; where the
 * platform has it (the Linux unit tests), it is used as well.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  DeskBackendResult,
  DeskErrorCode,
} from "@vibecontrols/plugin-sdk/desk";

import { defaultCmd, defaultTaskkill } from "./env.js";

export const FILE_LIMITS = {
  /** Output of one `shell` command kept for the result (stdout and stderr together). */
  maxShellOutput: 64 * 1024,
} as const;

/** 0 where the platform has no O_NOFOLLOW (Windows). */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const fail = (code: DeskErrorCode, message: string): DeskBackendResult => ({
  ok: false,
  error: { code, message },
});

function errnoOf(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

function fileFailure(err: unknown, verb: string): DeskBackendResult {
  switch (errnoOf(err)) {
    case "ENOENT":
      return fail("TARGET_NOT_FOUND", `cannot ${verb}: no such file`);
    case "ELOOP":
      return fail(
        "OUTSIDE_WORKSPACE_FOLDER",
        `cannot ${verb}: the path is a link`,
      );
    case "EISDIR":
      return fail("TARGET_NOT_FOUND", `cannot ${verb}: the path is a folder`);
    case "EACCES":
    case "EPERM":
    case "EBUSY":
      return fail("TARGET_NOT_FOUND", `cannot ${verb}: access denied`);
    default:
      return fail(
        "DESK_OFFLINE",
        `cannot ${verb}: ${errnoOf(err) ?? "file error"}`,
      );
  }
}

/** Refuses a link at `path`. A missing path is fine (write creates it). */
async function refuseLink(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      throw Object.assign(new Error("the path is a link"), { code: "ELOOP" });
    }
  } catch (err) {
    if (errnoOf(err) === "ENOENT") return;
    throw err;
  }
}

/** Read up to `maxBytes` of a regular file as UTF-8 text. */
export async function readConfinedFile(
  path: string | undefined,
  maxBytes: number,
): Promise<DeskBackendResult> {
  if (!path) {
    return fail("OUTSIDE_WORKSPACE_FOLDER", "no confined path was given");
  }
  let handle;
  try {
    await refuseLink(path);
    handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
  } catch (err) {
    return fileFailure(err, "read the file");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return fail(
        "TARGET_NOT_FOUND",
        "cannot read the file: not a regular file",
      );
    }
    const size = Math.max(0, Math.min(maxBytes, info.size));
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      ok: true,
      text: new TextDecoder("utf-8").decode(buffer.subarray(0, offset)),
    };
  } catch (err) {
    return fileFailure(err, "read the file");
  } finally {
    await handle.close();
  }
}

/**
 * Create or replace a file, creating missing folders. On Windows the file
 * inherits the workspace folder's access list; the modes apply elsewhere.
 */
export async function writeConfinedFile(
  path: string | undefined,
  content: string,
): Promise<DeskBackendResult> {
  if (!path) {
    return fail("OUTSIDE_WORKSPACE_FOLDER", "no confined path was given");
  }
  let handle;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await refuseLink(path);
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW,
      0o600,
    );
  } catch (err) {
    return fileFailure(err, "write the file");
  }
  try {
    const data = Buffer.from(content, "utf8");
    await handle.writeFile(data);
    return { ok: true, text: `${data.length} bytes written` };
  } catch (err) {
    return fileFailure(err, "write the file");
  } finally {
    await handle.close();
  }
}

/** How a `shell` command is started and stopped. */
export interface ShellLauncher {
  /** The program, its arguments and whether they go to it verbatim. */
  spawnSpec(
    command: string,
    env: Record<string, string>,
  ): { file: string; args: string[]; verbatim: boolean };
  /** Stop the command and everything it started. */
  killTree(pid: number, env: Record<string, string>): void;
}

/**
 * `cmd.exe /d /s /c "<command>"`, as Node runs a shell command on Windows;
 * `/d` skips AutoRun commands from the registry. A stopped command is ended
 * with its whole process tree (`taskkill /T /F`).
 */
export const windowsShell: ShellLauncher = {
  spawnSpec(command, env) {
    return {
      file: defaultCmd(env),
      args: ["/d", "/s", "/c", `"${command}"`],
      verbatim: true,
    };
  },
  killTree(pid, env) {
    try {
      const killer = spawn(
        defaultTaskkill(env),
        ["/PID", String(pid), "/T", "/F"],
        { env, stdio: "ignore", windowsHide: true },
      );
      killer.on("error", () => {
        /* the tree is already gone, or taskkill is missing */
      });
    } catch {
      /* nothing left to stop */
    }
  },
};

export interface ShellRequest {
  command: string;
  /** Confined working folder. */
  cwd: string | undefined;
  timeoutMs: number;
  env: Record<string, string>;
  signal: AbortSignal;
  launcher?: ShellLauncher;
}

/**
 * Run `command` with `cmd.exe`. The result text is `exit <code>` on the
 * first line, then the combined output. `ok` is true only for exit code 0.
 * A command that outlives `timeoutMs` is ended with its whole process tree
 * and returns TIMEOUT.
 */
export function runShell(request: ShellRequest): Promise<DeskBackendResult> {
  if (!request.cwd) {
    return Promise.resolve(
      fail("OUTSIDE_WORKSPACE_FOLDER", "no confined working folder was given"),
    );
  }
  if (request.signal.aborted) {
    return Promise.resolve(
      fail("TIMEOUT", "the action was aborted before it started"),
    );
  }
  const launcher = request.launcher ?? windowsShell;
  const spec = launcher.spawnSpec(request.command, request.env);
  return new Promise<DeskBackendResult>((resolve) => {
    const chunks: Buffer[] = [];
    let kept = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(spec.file, spec.args, {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });

    const stop = () => {
      if (child.pid !== undefined) launcher.killTree(child.pid, request.env);
    };
    const collect = (chunk: Buffer) => {
      if (kept >= FILE_LIMITS.maxShellOutput) {
        truncated = true;
        return;
      }
      const room = FILE_LIMITS.maxShellOutput - kept;
      if (chunk.length > room) truncated = true;
      const part = chunk.subarray(0, room);
      chunks.push(part);
      kept += part.length;
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, request.timeoutMs);
    const onAbort = () => stop();
    request.signal.addEventListener("abort", onAbort, { once: true });

    const finish = (result: DeskBackendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    child.on("error", (err) => {
      finish(fail("DESK_OFFLINE", `cannot run the command: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish(
          fail(
            "TIMEOUT",
            `the command did not finish in ${request.timeoutMs}ms`,
          ),
        );
        return;
      }
      if (request.signal.aborted) {
        finish(fail("TIMEOUT", "the command was stopped"));
        return;
      }
      const output = Buffer.concat(chunks).toString("utf8");
      const status =
        code !== null ? `exit ${code}` : `signal ${signal ?? "unknown"}`;
      finish({
        ok: code === 0,
        text: `${status}\n${output}${truncated ? "\n[output truncated]" : ""}`,
      });
    });
  });
}
