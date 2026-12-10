/**
 * Injectable command runner and secure filesystem primitives for the Windows
 * Remote Desktop pack (P5-19e; phase 5 threat review AP3).
 *
 * Every external binary (`cmdkey.exe`, `icacls.exe`, `whoami.exe`, `mstsc.exe`,
 * `taskkill.exe`) is invoked with an argv array (`shell: false`, never through
 * `cmd.exe` or PowerShell string interpolation) from its absolute System32
 * path and with the allow-listed `deskEnv`.
 */
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

import { defaultTaskkill } from "./env.js";

const execFileAsync = promisify(execFile);

/** 0 where the platform has no O_NOFOLLOW (Windows). */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Hard size cap for regular-file reads such as `cleanup.json`. */
const MAX_REGULAR_FILE_BYTES = 64 * 1024;

/** Filesystem entry kind determined without following symlinks/reparse points. */
export type RdpEntryKind =
  "directory" | "file" | "symlink" | "hardlink" | "other" | "missing";

/**
 * Native credential stager interface (H2 / BOFF-19434).
 *
 * Implementations stage and delete temporary `TERMSRV/<host>` Windows
 * Credential Manager entries over private IPC (e.g., `DeskWindowsHelper.cs`
 * calling Win32 `CredWriteW`/`CredDeleteW` over stdin JSON) and MUST NEVER
 * pass passwords in process command-line arguments or environment variables.
 */
export interface CredentialStager {
  stage(
    target: string,
    username: string,
    password: string,
    options?: { signal?: AbortSignal; sessionTag?: string },
  ): Promise<void>;

  delete(
    target: string,
    options?: {
      signal?: AbortSignal;
      sessionTag?: string;
      legacyMarker?: boolean;
    },
  ): Promise<boolean>;
}

/** Result of running a short-lived command via argv array. */
export interface RdpCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Handle to a launched `mstsc.exe` process. */
export interface RdpProcessHandle {
  readonly pid: number | undefined;
  /** Resolves when the process exits (with exit code or signal). */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  /** True once `exited` has settled. */
  readonly hasExited: boolean;
  /** Terminate this process immediately. */
  kill(): void;
}

/**
 * Injectable command execution seam so every RDP flow can be unit-tested on
 * both Linux and Windows without invoking live Windows binaries.
 */
export interface RdpCommandRunner {
  /** Execute a binary with argv array (`shell: false`) until it exits or times out. */
  exec(
    file: string,
    args: readonly string[],
    options: {
      env: Record<string, string>;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<RdpCommandResult>;

  /** Spawn a long-lived GUI process (`mstsc.exe`) with argv array (`shell: false`). */
  spawnDetachedClient(
    file: string,
    args: readonly string[],
    options: {
      env: Record<string, string>;
    },
  ): RdpProcessHandle;

  /** Terminate an active RDP client process tree by PID. */
  killProcess(pid: number, env: Record<string, string>): Promise<void>;

  /** Optional native credential stager (never passes secrets via argv or env). */
  readonly credentials?: CredentialStager;
}

/**
 * Injectable filesystem seam for private per-session directories, exclusive
 * `O_EXCL` 0600 file creation, zero-overwrite deletion and stale-session sweep.
 */
export interface RdpFileSystem {
  /** Ensure a private directory exists (mode 0700) and is not a symlink. */
  ensurePrivateDir(dirPath: string): Promise<void>;
  /** Create a brand-new per-session directory (mode 0700, fails if it already exists). */
  createExclusiveDir(dirPath: string): Promise<void>;
  /** Create a brand-new file exclusively (`O_CREAT | O_EXCL`, mode 0600, no symlink follow). */
  writeFileExclusive(filePath: string, content: string): Promise<void>;
  /** Overwrite a regular file's bytes with zeroes and unlink it (safe if already missing). */
  secureDeleteFile(filePath: string): Promise<boolean>;
  /** Remove a directory and its contents (safe if already missing). */
  removeDir(dirPath: string): Promise<void>;
  /** Inspect a path via `lstat` without following symlinks or reparse points. */
  inspectEntry(targetPath: string): Promise<RdpEntryKind>;
  /** List child entry names in a real (non-symlink) directory; returns `[]` when missing. */
  listDir(dirPath: string): Promise<string[]>;
  /** Read a bounded UTF-8 regular file without following symlinks; returns `null` when missing, non-regular or oversized. */
  readRegularFile(filePath: string): Promise<string | null>;
}

function errnoOf(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

/** Parse a Windows user SID from `whoami /user /fo csv /nh` output. */
export function parseWhoamiSid(stdout: string): string | null {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  // Format: "DOMAIN\user","S-1-5-21-..."
  const match = /"(S-1-\d+(?:-\d+)+)"/.exec(line);
  if (match?.[1]) return match[1];
  const bare = /\b(S-1-\d+(?:-\d+)+)\b/.exec(line);
  return bare?.[1] ?? null;
}

/**
 * Default production command runner using `execFile` / `spawn` with argv
 * arrays and `shell: false`.
 */
export const defaultRdpCommandRunner: RdpCommandRunner = {
  async exec(file, args, options): Promise<RdpCommandResult> {
    try {
      const result = await execFileAsync(file, [...args], {
        env: options.env,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        exitCode: 0,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
      };
    } catch (err) {
      const record = err as {
        code?: number | string;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      if (typeof record.code === "number") {
        return {
          exitCode: record.code,
          stdout: String(record.stdout ?? ""),
          stderr: String(record.stderr ?? ""),
        };
      }
      throw err;
    }
  },

  spawnDetachedClient(file, args, options): RdpProcessHandle {
    const child = spawn(file, [...args], {
      env: options.env,
      stdio: "ignore",
      windowsHide: false,
      shell: false,
    });
    let hasExited = false;
    const exited = new Promise<{ code: number | null; signal: string | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => {
          hasExited = true;
          resolve({ code, signal: signal ? String(signal) : null });
        });
        child.once("error", () => {
          hasExited = true;
          resolve({ code: -1, signal: null });
        });
      },
    );
    return {
      get pid() {
        return child.pid;
      },
      exited,
      get hasExited() {
        return hasExited;
      },
      kill() {
        try {
          child.kill();
        } catch {
          /* process already exited */
        }
      },
    };
  },

  async killProcess(pid, env): Promise<void> {
    if (process.platform === "win32") {
      try {
        await execFileAsync(
          defaultTaskkill(env),
          ["/PID", String(pid), "/T", "/F"],
          {
            env,
            timeout: 10_000,
            windowsHide: true,
          },
        );
      } catch (err) {
        const record = err as {
          code?: number | string;
          stderr?: string | Buffer;
          stdout?: string | Buffer;
        };
        const output =
          `${String(record.stderr ?? "")} ${String(record.stdout ?? "")}`.toLowerCase();
        // Exit code 128 ("not found") means the process already exited.
        if (
          record.code === 128 ||
          output.includes("not found") ||
          output.includes("no running instance")
        ) {
          return;
        }
        throw err;
      }
      return;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      if (errnoOf(err) === "ESRCH") {
        return;
      }
      throw err;
    }
  },
};

/**
 * Default filesystem implementation enforcing private directory modes,
 * symlink refusal, exclusive `O_EXCL` file creation (`0o600`), and
 * overwrite-then-unlink deletion.
 */
export const defaultRdpFileSystem: RdpFileSystem = {
  async ensurePrivateDir(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw Object.assign(new Error("RDP temp root is not a real directory"), {
        code: "ELOOP",
      });
    }
  },

  async createExclusiveDir(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: false, mode: 0o700 });
  },

  async writeFileExclusive(filePath: string, content: string): Promise<void> {
    const parentInfo = await lstat(dirname(filePath));
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw Object.assign(
        new Error("Refused to write inside symlink or non-directory parent"),
        { code: "ELOOP" },
      );
    }
    const flags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
    const handle = await open(filePath, flags, 0o600);
    try {
      const fdInfo = await handle.stat();
      if (!fdInfo.isFile() || fdInfo.nlink > 1) {
        throw Object.assign(
          new Error("Refused to write to symlink or hard-linked file"),
          { code: "EPERM" },
        );
      }
      await handle.writeFile(Buffer.from(content, "utf8"));
    } finally {
      await handle.close();
    }
  },

  async secureDeleteFile(filePath: string): Promise<boolean> {
    let info;
    try {
      info = await lstat(filePath);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return false;
      throw err;
    }

    // Refuse symlinks and hard links (nlink > 1) without following, overwriting,
    // or deleting out-of-tree targets (M5 / BOFF-19434).
    if (info.isSymbolicLink()) {
      throw Object.assign(
        new Error("Refused to delete symlink in RDP private root"),
        { code: "ELOOP" },
      );
    }
    if (!info.isFile()) {
      throw Object.assign(
        new Error("Refused to delete non-regular file in RDP private root"),
        { code: "EPERM" },
      );
    }
    if (info.nlink > 1) {
      throw Object.assign(
        new Error(
          "Refused to overwrite or delete hard-linked file in RDP private root",
        ),
        { code: "EPERM" },
      );
    }

    if (info.size > 0) {
      let handle;
      let unsafeLinkError: Error | null = null;
      try {
        handle = await open(filePath, constants.O_WRONLY | NO_FOLLOW);
        const fdInfo = await handle.stat();
        if (!fdInfo.isFile() || fdInfo.nlink > 1) {
          unsafeLinkError = Object.assign(
            new Error(
              "Refused to overwrite hard-linked or non-regular file in RDP private root",
            ),
            { code: "EPERM" },
          );
        } else if (fdInfo.size > 0) {
          const zeros = Buffer.alloc(Math.min(fdInfo.size, 64 * 1024), 0);
          let written = 0;
          while (written < fdInfo.size) {
            const chunk =
              fdInfo.size - written < zeros.length
                ? zeros.subarray(0, fdInfo.size - written)
                : zeros;
            const { bytesWritten } = await handle.write(
              chunk,
              0,
              chunk.length,
              written,
            );
            if (bytesWritten <= 0) break;
            written += bytesWritten;
          }
          await handle.datasync();
        }
      } catch (err) {
        if (errnoOf(err) === "ELOOP") {
          unsafeLinkError =
            err instanceof Error
              ? err
              : Object.assign(new Error("Refused symlink open"), {
                  code: "ELOOP",
                });
        }
        /* otherwise still proceed to unlink even if overwrite could not finish */
      } finally {
        await handle?.close();
      }
      if (unsafeLinkError) {
        throw unsafeLinkError;
      }
    }

    try {
      await unlink(filePath);
      return true;
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return false;
      throw err;
    }
  },

  async removeDir(dirPath: string): Promise<void> {
    let info;
    try {
      info = await lstat(dirPath);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return;
      throw err;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw Object.assign(
        new Error("Refused to remove non-directory or symlink path"),
        { code: "ELOOP" },
      );
    }
    await rm(dirPath, { recursive: true, force: true });
  },

  async inspectEntry(targetPath: string): Promise<RdpEntryKind> {
    try {
      const info = await lstat(targetPath);
      if (info.isSymbolicLink()) return "symlink";
      if (info.isDirectory()) return "directory";
      if (info.isFile()) return info.nlink > 1 ? "hardlink" : "file";
      return "other";
    } catch (err) {
      const code = errnoOf(err);
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      throw err;
    }
  },

  async listDir(dirPath: string): Promise<string[]> {
    let info;
    try {
      info = await lstat(dirPath);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return [];
      throw err;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw Object.assign(
        new Error("Refused to list non-directory or symlink path"),
        { code: "ELOOP" },
      );
    }
    try {
      return await readdir(dirPath);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return [];
      throw err;
    }
  },

  async readRegularFile(filePath: string): Promise<string | null> {
    try {
      const pre = await lstat(filePath);
      if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink > 1) return null;
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return null;
      throw err;
    }

    let handle;
    try {
      handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW);
    } catch (err) {
      const code = errnoOf(err);
      if (
        code === "ENOENT" ||
        code === "ELOOP" ||
        code === "EISDIR" ||
        code === "ENOTDIR"
      ) {
        return null;
      }
      throw err;
    }

    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink > 1 ||
        info.size > MAX_REGULAR_FILE_BYTES
      ) {
        return null;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkSize = Math.min(Math.max(info.size, 1), 8192);
      const buf = Buffer.alloc(chunkSize);
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > MAX_REGULAR_FILE_BYTES) {
          return null;
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, total).toString("utf8");
    } finally {
      await handle.close();
    }
  },
};
