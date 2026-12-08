import { describe, expect, test } from "bun:test";

import {
  defaultCmd,
  defaultCmdkey,
  defaultIcacls,
  defaultMstsc,
  defaultPowerShell,
  defaultTaskkill,
  defaultWhoami,
  deskEnv,
  helperCommand,
  PASSED_ENV,
  systemRoot,
} from "../env.js";

describe("deskEnv", () => {
  test("keeps only allow-listed variables, matched without regard to case", () => {
    const env = deskEnv({
      Path: "C:\\Windows\\system32",
      SYSTEMROOT: "D:\\Win",
      USERPROFILE: "C:\\Users\\ada",
      VIBECONTROLS_API_KEY: "secret",
      NPM_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      TEMP: undefined,
    });
    expect(env).toEqual({
      SystemRoot: "D:\\Win",
      PATH: "C:\\Windows\\system32",
      USERPROFILE: "C:\\Users\\ada",
    });
    expect(Object.values(env)).not.toContain("secret");
  });

  test("always has SystemRoot", () => {
    expect(deskEnv({})).toEqual({ SystemRoot: "C:\\Windows" });
  });

  test("the allow-list has no agent or cloud credentials", () => {
    for (const name of PASSED_ENV) {
      expect(name).not.toMatch(/TOKEN|KEY|SECRET|PASSWORD|AWS|VIBE/i);
    }
  });
});

describe("system paths", () => {
  test("come from an absolute SystemRoot", () => {
    const env = { SystemRoot: "D:\\Win" };
    expect(systemRoot(env)).toBe("D:\\Win");
    expect(defaultPowerShell(env)).toBe(
      "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(defaultCmd(env)).toBe("D:\\Win\\System32\\cmd.exe");
    expect(defaultTaskkill(env)).toBe("D:\\Win\\System32\\taskkill.exe");
    expect(defaultMstsc(env)).toBe("D:\\Win\\System32\\mstsc.exe");
    expect(defaultCmdkey(env)).toBe("D:\\Win\\System32\\cmdkey.exe");
    expect(defaultIcacls(env)).toBe("D:\\Win\\System32\\icacls.exe");
    expect(defaultWhoami(env)).toBe("D:\\Win\\System32\\whoami.exe");
  });

  test("a relative or quoted SystemRoot falls back to C:\\Windows", () => {
    expect(systemRoot({ SystemRoot: "Windows" })).toBe("C:\\Windows");
    expect(systemRoot({ SystemRoot: 'C:\\"x' })).toBe("C:\\Windows");
    expect(systemRoot({})).toBe("C:\\Windows");
  });

  test("helperCommand runs the script without the profile, for this process only", () => {
    expect(helperCommand("C:\\ps.exe", "C:\\h\\desk.ps1")).toEqual([
      "C:\\ps.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\h\\desk.ps1",
    ]);
  });
});
