import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  FILE_LIMITS,
  readConfinedFile,
  runShell,
  windowsShell,
  writeConfinedFile,
} from "../files.js";
import { posixShell, tempDir } from "./helpers.js";

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const live = () => new AbortController().signal;

describe("readConfinedFile", () => {
  test("reads up to maxBytes as UTF-8", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "hello world");
    expect(await readConfinedFile(join(dir, "a.txt"), 5)).toEqual({
      ok: true,
      text: "hello",
    });
    expect(await readConfinedFile(join(dir, "a.txt"), 1000)).toEqual({
      ok: true,
      text: "hello world",
    });
  });

  test("refuses a missing path, a folder, a link and no confined path", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "real.txt"), "x");
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    expect((await readConfinedFile(join(dir, "nope"), 10)).error?.code).toBe(
      "TARGET_NOT_FOUND",
    );
    expect((await readConfinedFile(join(dir, "sub"), 10)).error?.code).toBe(
      "TARGET_NOT_FOUND",
    );
    const link = await readConfinedFile(join(dir, "link.txt"), 10);
    expect(link.error?.code).toBe("OUTSIDE_WORKSPACE_FOLDER");
    expect(link.error?.message).toContain("link");
    expect((await readConfinedFile(undefined, 10)).error?.code).toBe(
      "OUTSIDE_WORKSPACE_FOLDER",
    );
  });
});

describe("writeConfinedFile", () => {
  test("creates folders and replaces the file", async () => {
    const dir = tempDir();
    const path = join(dir, "a", "b", "c.txt");
    expect(await writeConfinedFile(path, "héllo")).toEqual({
      ok: true,
      text: "6 bytes written",
    });
    await writeConfinedFile(path, "x");
    expect(readFileSync(path, "utf8")).toBe("x");
  });

  test("refuses a link, a folder and no confined path", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "real.txt"), "keep");
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    mkdirSync(join(dir, "sub"));
    expect(
      (await writeConfinedFile(join(dir, "link.txt"), "x")).error?.code,
    ).toBe("OUTSIDE_WORKSPACE_FOLDER");
    expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("keep");
    expect((await writeConfinedFile(join(dir, "sub"), "x")).error?.code).toBe(
      "TARGET_NOT_FOUND",
    );
    expect((await writeConfinedFile(undefined, "x")).error?.code).toBe(
      "OUTSIDE_WORKSPACE_FOLDER",
    );
  });

  test("an unexpected error is DESK_OFFLINE", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "file"), "x");
    // A file where a folder should be.
    const result = await writeConfinedFile(join(dir, "file", "a.txt"), "x");
    expect(result.error?.code).toBe("DESK_OFFLINE");
    expect(result.error?.message).toStartWith("cannot write the file: E");
  });
});

describe("windowsShell", () => {
  test("runs cmd.exe /d /s /c with the command quoted verbatim", () => {
    expect(
      windowsShell.spawnSpec('echo "hi" & dir', { SystemRoot: "C:\\Windows" }),
    ).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"echo "hi" & dir"'],
      verbatim: true,
    });
  });

  test("killTree tolerates a missing taskkill", () => {
    expect(() =>
      windowsShell.killTree(999_999, {
        SystemRoot: "/nonexistent",
        PATH: "",
      }),
    ).not.toThrow();
  });
});

describe("runShell", () => {
  test("reports the exit code and the combined output", async () => {
    const cwd = tempDir();
    const ok = await runShell({
      command: "echo out; echo err 1>&2; pwd",
      cwd,
      timeoutMs: 5_000,
      env,
      signal: live(),
      launcher: posixShell,
    });
    expect(ok.ok).toBe(true);
    expect(ok.text).toStartWith("exit 0\n");
    expect(ok.text).toContain("out");
    expect(ok.text).toContain("err");
    expect(ok.text).toContain(cwd);
    const failed = await runShell({
      command: "exit 3",
      cwd,
      timeoutMs: 5_000,
      env,
      signal: live(),
      launcher: posixShell,
    });
    expect(failed.ok).toBe(false);
    expect(failed.text).toStartWith("exit 3");
  });

  test("truncates long output", async () => {
    const result = await runShell({
      command: `head -c ${FILE_LIMITS.maxShellOutput * 2} /dev/zero | tr '\\0' a`,
      cwd: tempDir(),
      timeoutMs: 5_000,
      env,
      signal: live(),
      launcher: posixShell,
    });
    expect(result.text).toEndWith("[output truncated]");
    expect(result.text!.length).toBeLessThan(FILE_LIMITS.maxShellOutput + 100);
  });

  test("a command that overruns is stopped with TIMEOUT", async () => {
    const result = await runShell({
      command: "exec sleep 5",
      cwd: tempDir(),
      timeoutMs: 100,
      env,
      signal: live(),
      launcher: posixShell,
    });
    expect(result.error?.code).toBe("TIMEOUT");
  });

  test("an abort stops the command", async () => {
    const controller = new AbortController();
    const running = runShell({
      command: "exec sleep 5",
      cwd: tempDir(),
      timeoutMs: 10_000,
      env,
      signal: controller.signal,
      launcher: posixShell,
    });
    setTimeout(() => controller.abort(), 50);
    expect((await running).error).toEqual({
      code: "TIMEOUT",
      message: "the command was stopped",
    });
  });

  test("refuses without a confined folder, or when already aborted", async () => {
    expect(
      (
        await runShell({
          command: "true",
          cwd: undefined,
          timeoutMs: 1_000,
          env,
          signal: live(),
          launcher: posixShell,
        })
      ).error?.code,
    ).toBe("OUTSIDE_WORKSPACE_FOLDER");
    const controller = new AbortController();
    controller.abort();
    expect(
      (
        await runShell({
          command: "true",
          cwd: tempDir(),
          timeoutMs: 1_000,
          env,
          signal: controller.signal,
          launcher: posixShell,
        })
      ).error?.code,
    ).toBe("TIMEOUT");
  });

  test("a shell that cannot start is DESK_OFFLINE", async () => {
    const result = await runShell({
      command: "x",
      cwd: tempDir(),
      timeoutMs: 1_000,
      env,
      signal: live(),
      launcher: {
        spawnSpec: () => ({
          file: "/nonexistent/cmd.exe",
          args: [],
          verbatim: false,
        }),
        killTree: () => {},
      },
    });
    expect(result.error?.code).toBe("DESK_OFFLINE");
  });

  test("uses cmd.exe by default", async () => {
    // On Linux there is no cmd.exe, so the default launcher fails to start.
    const result = await runShell({
      command: "echo hi",
      cwd: tempDir(),
      timeoutMs: 1_000,
      env: { SystemRoot: "/nonexistent" },
      signal: live(),
    });
    if (process.platform !== "win32") {
      expect(result.error?.code).toBe("DESK_OFFLINE");
    }
  });
});
