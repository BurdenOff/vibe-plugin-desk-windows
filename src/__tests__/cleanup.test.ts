import { describe, expect, test } from "bun:test";

import {
  createDeskWindowsPlugin,
  parseHelperPids,
  REAP_HELPER_LIST_SCRIPT,
  reapExistingHelpers,
  WindowsHelper,
  type ReapCommandRunner,
} from "../index.js";
import { FAKE_HELPER, fakeHost, fakeStarter, profile } from "./helpers.js";

describe("desk-windows helper cleanup (BOFF-33917)", () => {
  test("parseHelperPids deduplicates valid PIDs and excludes current and listed PIDs", () => {
    const out = `\n1234\r\nnot-a-pid\n${process.pid}\n5678\n1234\n0\n-5\n9999\n`;
    expect(parseHelperPids(out, [5678])).toEqual([1234, 9999]);
  });

  test("REAP_HELPER_LIST_SCRIPT does not contain the literal helper filename so it never matches itself", () => {
    expect(REAP_HELPER_LIST_SCRIPT).not.toContain("desk_windows_helper.ps1");
    expect(REAP_HELPER_LIST_SCRIPT).toContain("desk_windows_");
    expect(REAP_HELPER_LIST_SCRIPT).toContain("helper.ps1");
  });

  test("reapExistingHelpers is a no-op off Windows", async () => {
    let called = false;
    const res = await reapExistingHelpers({
      platform: "linux",
      runCommand: async () => {
        called = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(called).toBe(false);
    expect(res).toEqual({ killedPids: [], errors: [] });
  });

  test("reapExistingHelpers enumerates helper PIDs and kills their process trees via taskkill", async () => {
    const invocations: Array<{ command: string; args: readonly string[] }> = [];
    const runCommand: ReapCommandRunner = async (command, args) => {
      invocations.push({ command, args });
      if (command.endsWith("powershell.exe")) {
        return { exitCode: 0, stdout: "4100\r\n4200\r\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "SUCCESS", stderr: "" };
    };

    const res = await reapExistingHelpers({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      excludePids: [4200],
      runCommand,
    });

    expect(res).toEqual({ killedPids: [4100], errors: [] });
    expect(invocations).toHaveLength(2);
    expect(invocations[0]!.command).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(invocations[1]!.command).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(invocations[1]!.args).toEqual(["/F", "/T", "/PID", "4100"]);
  });

  test("reapExistingHelpers ignores already-exited processes and reports unexpected taskkill errors", async () => {
    const runCommand: ReapCommandRunner = async (command, args) => {
      if (command.endsWith("powershell.exe")) {
        return { exitCode: 0, stdout: "5001\n5002\n", stderr: "" };
      }
      if (args.includes("5001")) {
        return {
          exitCode: 128,
          stdout: "",
          stderr: 'ERROR: The process "5001" not found.',
        };
      }
      return { exitCode: 1, stdout: "", stderr: "Access is denied." };
    };

    const res = await reapExistingHelpers({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runCommand,
    });

    expect(res.killedPids).toEqual([]);
    expect(res.errors).toEqual([
      "failed to terminate helper PID 5002: Access is denied.",
    ]);
  });

  test("WindowsHelper.killAndWait confirms process exit before resolving", async () => {
    const helper = await WindowsHelper.start({
      command: FAKE_HELPER,
      env: { PATH: process.env["PATH"] ?? "", FAKE_MODE: "ready" },
    });
    expect(helper.alive).toBe(true);
    expect(helper.hasExited()).toBe(false);
    expect(typeof helper.pid).toBe("number");

    const exited = await helper.killAndWait(2_000);
    expect(exited).toBe(true);
    expect(helper.alive).toBe(false);
    expect(helper.hasExited()).toBe(true);
    // Calling a second time is idempotent.
    expect(await helper.killAndWait(500)).toBe(true);
  });

  test("reaps stale helpers before startup, waits for exit on reload/stop, and cleans up on nuke/uninstall", async () => {
    const timeline: string[] = [];
    const helpers: WindowsHelper[] = [];

    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      reapHelpers: async () => {
        timeline.push("reap");
        return { killedPids: [9001], errors: [] };
      },
      start: async (opts) => {
        timeline.push("spawn");
        const h = await fakeStarter("ready")(opts);
        helpers.push(h);
        return h;
      },
    })(profile());

    const { host } = fakeHost();
    await plugin.onServerStart?.({}, host);
    expect(timeline).toEqual(["reap", "spawn"]);
    expect(helpers).toHaveLength(1);
    expect(helpers[0]!.hasExited()).toBe(false);

    // Reload: must stop the running helper cleanly AND confirm exit + reap
    // before resolving so a subsequent startup never clashes on hotkey 1409.
    await plugin.onServerStop?.({ reason: "reload" });
    expect(helpers[0]!.hasExited()).toBe(true);
    expect(timeline).toEqual(["reap", "spawn", "reap"]);

    // Second start after reload reaps again before spawning the replacement.
    await plugin.onServerStart?.({}, host);
    expect(timeline).toEqual(["reap", "spawn", "reap", "reap", "spawn"]);
    expect(helpers).toHaveLength(2);
    expect(helpers[1]!.hasExited()).toBe(false);

    // Dry-run nuke does not stop the running helper.
    const dry = await plugin.onNuke?.(host, { dryRun: true });
    expect(dry).toEqual({ reaped: ["Windows desk helper process(es)"] });
    expect(helpers[1]!.hasExited()).toBe(false);

    // Real nuke/uninstall terminates helper and reaps stragglers.
    const nuked = await plugin.onNuke?.(host, { dryRun: false });
    expect(nuked).toEqual({ reaped: ["Windows desk helper process(es)"] });
    expect(helpers[1]!.hasExited()).toBe(true);
    expect(timeline).toEqual([
      "reap",
      "spawn",
      "reap",
      "reap",
      "spawn",
      "reap",
    ]);

    // Stop when already closed still sweeps any orphaned helper processes.
    await plugin.onServerStop?.({ reason: "shutdown" });
    expect(timeline).toEqual([
      "reap",
      "spawn",
      "reap",
      "reap",
      "spawn",
      "reap",
      "reap",
    ]);
  });
});
