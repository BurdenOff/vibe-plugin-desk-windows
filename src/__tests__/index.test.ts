import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { WindowsDeskBackend } from "../backend.js";
import createDefault, {
  createDeskWindowsPlugin,
  createPlugin,
  DESK_PROVIDER_TYPE,
  DESK_WINDOWS_CONFIG,
  NotWindowsError,
  parsePowerShell,
  WINDOWS_ACTIONS,
} from "../index.js";
import {
  fakeHost,
  fakeStarter,
  profile,
  recordingLogger,
  startError,
} from "./helpers.js";

const packageJson = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"),
) as { name: string; version: string; private?: boolean };

describe("release gate (BOFF-16561)", () => {
  test("the package stays unpublishable until plugin signing ships", () => {
    // Own-machine desks must not be offered before signed releases with a
    // pinned trust root exist (spec 10 §8 T7). `private` makes npm refuse to
    // publish; lift it only together with the signing rollout.
    expect(packageJson.private).toBe(true);
    expect(packageJson.name).toBe("@vibecontrols/vibe-plugin-desk-windows");
  });

  test("no release workflow runs while the package is private", () => {
    // The vendored release workflow fails on a private package, so every
    // push to main would end in a red Release run. It comes back with the
    // signing rollout (README, "Release gate").
    const workflows = join(import.meta.dir, "..", "..", ".github", "workflows");
    expect(existsSync(join(workflows, "release.yml"))).toBe(false);
    expect(existsSync(join(workflows, "npm-unpublish.yml"))).toBe(false);
  });
});

describe("parsePowerShell", () => {
  test("accepts only an absolute path to powershell.exe", () => {
    expect(
      parsePowerShell(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ),
    ).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(parsePowerShell("D:\\PS\\PowerShell.EXE")).toBe(
      "D:\\PS\\PowerShell.EXE",
    );
    expect(parsePowerShell(undefined)).toBeUndefined();
    expect(parsePowerShell("powershell.exe")).toBeUndefined();
    expect(parsePowerShell("C:\\tools\\pwsh.exe")).toBeUndefined();
    expect(parsePowerShell("C:\\evil.exe")).toBeUndefined();
    expect(parsePowerShell('C:\\a"b\\powershell.exe')).toBeUndefined();
  });
});

describe("the desk-windows plugin", () => {
  test("has the plugin manifest the agent expects", () => {
    const plugin = createPlugin(profile());
    expect(plugin.name).toBe("desk-windows");
    expect(plugin.version).toBe(packageJson.version);
    expect(plugin.tags).toEqual(["backend", "provider"]);
    expect(typeof plugin.onServerStart).toBe("function");
    expect(typeof plugin.onServerStop).toBe("function");
    expect(createDefault).toBe(createPlugin);
  });

  test("refuses to start anywhere but Windows and registers nothing", async () => {
    const { host, providers } = fakeHost();
    const plugin = createDeskWindowsPlugin({
      platform: "linux",
      start: fakeStarter(),
    })(profile());
    const err = await startError(plugin, host);
    expect(err).toBeInstanceOf(NotWindowsError);
    expect((err as Error).message).toBe(
      "desk-windows runs only on Windows (this is linux)",
    );
    expect(providers).toHaveLength(0);
  });

  test("registers a Windows desk under the desk provider type", async () => {
    const { host, providers } = fakeHost();
    const { logger, lines } = recordingLogger();
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter(),
      env: { SystemRoot: "C:\\Windows" },
    })(profile(logger));
    expect(await startError(plugin, host)).toBeUndefined();
    expect(providers).toHaveLength(1);
    expect(providers[0]!.type).toBe(DESK_PROVIDER_TYPE);
    expect(providers[0]!.name).toBe("desk-windows");
    const desk = providers[0]!.provider as WindowsDeskBackend;
    expect(desk.kind).toBe("windows");
    expect(desk.actions).toEqual(WINDOWS_ACTIONS);
    expect(
      lines.some((l) =>
        l.message.includes(
          "Windows desk registered (1920x1080 at (-1920, 0), UI Automation on)",
        ),
      ),
    ).toBe(true);
    await plugin.onServerStop?.({ reason: "reload" });
    expect(
      (
        await desk.act(
          { type: "snapshot" },
          { deskId: "d", signal: new AbortController().signal, paths: {} },
        )
      ).error?.code,
    ).toBe("DESK_OFFLINE");
    expect(lines.some((l) => l.message.includes("stopped (reload)"))).toBe(
      true,
    );
  });

  test("uses a valid configured PowerShell and ignores an invalid one", async () => {
    const commands: string[][] = [];
    const good = fakeHost({
      [DESK_WINDOWS_CONFIG.powershell]: "  D:\\PS\\powershell.exe ",
    });
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter("ready", commands),
      env: { SystemRoot: "C:\\Windows" },
    })(profile());
    await plugin.onServerStart?.({}, good.host);
    expect(commands[0]![0]).toBe("D:\\PS\\powershell.exe");
    await plugin.onServerStop?.();

    const { logger, lines } = recordingLogger();
    const bad = fakeHost({ [DESK_WINDOWS_CONFIG.powershell]: "pwsh" });
    const second = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter("ready", commands),
      env: { SystemRoot: "C:\\Windows" },
    })(profile(logger));
    await second.onServerStart?.({}, bad.host);
    expect(commands[1]![0]).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(
      lines.some(
        (l) =>
          l.level === "warn" &&
          l.message.includes("not an absolute path to powershell.exe"),
      ),
    ).toBe(true);
    await second.onServerStop?.();
  });

  test("refuses to start when the helper cannot start", async () => {
    const { host, providers } = fakeHost();
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter("fatal"),
    })(profile());
    const err = (await startError(plugin, host)) as Error;
    expect(err.message).toBe(
      "desk-windows cannot start: no interactive desktop",
    );
    expect(providers).toHaveLength(0);

    const odd = createDeskWindowsPlugin({
      platform: "win32",
      start: () => Promise.reject("plain"),
    })(profile());
    expect(((await startError(odd, host)) as Error).message).toBe(
      "desk-windows cannot start: plain",
    );
  });

  test("warns when UI Automation is unavailable", async () => {
    const { host, providers } = fakeHost();
    const { logger, lines } = recordingLogger();
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter("no-uia"),
    })(profile(logger));
    await plugin.onServerStart?.({}, host);
    expect(providers).toHaveLength(1);
    expect(
      lines.some((l) =>
        l.message.includes(
          "UI Automation off: UI Automation is not registered",
        ),
      ),
    ).toBe(true);
    expect(
      lines.some((l) => l.level === "warn" && l.message.includes("unmasked")),
    ).toBe(true);
    await plugin.onServerStop?.();
  });

  test("the default plugin refuses to start when this is not Windows", () => {
    // The default factory reads the real process platform; on Linux it refuses.
    if (process.platform !== "win32") {
      const plugin = createPlugin(profile());
      return startError(plugin, fakeHost().host).then((err) => {
        expect(err).toBeInstanceOf(NotWindowsError);
      });
    }
    return undefined;
  });
});
