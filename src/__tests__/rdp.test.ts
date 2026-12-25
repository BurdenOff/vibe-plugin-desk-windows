import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { WindowsDeskBackend } from "../backend.js";
import {
  buildRdpFileContent,
  canonicalizeCmdkeyTarget,
  classifyHost,
  createDeskWindowsPlugin,
  type CredentialStager,
  defaultRdpCommandRunner,
  defaultRdpFileSystem,
  DESK_WINDOWS_CONFIG,
  formatCmdkeyTarget,
  hasUnsafeControlChars,
  isSafeCmdkeyTarget,
  ownerRdpHostCheck,
  parseRdpAllowedHosts,
  parseRdpHostEntry,
  parseWhoamiSid,
  RDP_ACTIONS,
  type RdpCommandResult,
  type RdpCommandRunner,
  type RdpDnsResolver,
  RdpError,
  type RdpFileSystem,
  type RdpProcessHandle,
  RdpSessionManager,
  rdpHostAllowed,
  redactSecrets,
  REMOTE_DESKTOP_UI_PACK,
  resolveAndValidateRdpHost,
  validateRdpDimensions,
  validateRdpDomain,
  validateRdpHost,
  validateRdpPassword,
  validateRdpPort,
  validateRdpUsername,
} from "../index.js";
import {
  fakeHost,
  fakeStarter,
  profile,
  recordingLogger,
  tempDir,
} from "./helpers.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const CANARY_SECRET = "RdpCanary!2026#SuperSecret$99";

const defaultTestDnsResolver: RdpDnsResolver = async () => [
  { address: "10.20.30.40", family: 4 },
];

interface RecordedCredOp {
  op: "stage" | "delete";
  target: string;
  username?: string;
  password?: string;
  hadSignal: boolean;
}

interface RecordedExec {
  file: string;
  args: string[];
  hadSignal: boolean;
}

interface RecordedSpawn {
  file: string;
  args: string[];
  rdpContentAtSpawn?: string;
}

interface FakeProcessController {
  handle: RdpProcessHandle;
  exit(code: number | null, signal?: string | null): void;
  killed: boolean;
}

function createFakeProcess(pid = 4242): FakeProcessController {
  let resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  let hasExited = false;
  let killed = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      resolveExit = (value) => {
        if (hasExited) return;
        hasExited = true;
        resolve(value);
      };
    },
  );
  const handle: RdpProcessHandle = {
    pid,
    exited,
    get hasExited() {
      return hasExited;
    },
    kill() {
      killed = true;
      resolveExit({ code: 1, signal: "SIGTERM" });
    },
  };
  return {
    handle,
    exit(code, signal = null) {
      resolveExit({ code, signal });
    },
    get killed() {
      return killed;
    },
  };
}

interface FakeRunnerOptions {
  whoamiOutput?: string;
  whoamiExitCode?: number;
  whoamiThrow?: Error;
  icaclsExitCode?: number;
  icaclsThrow?: Error;
  cmdkeyDeleteResult?: RdpCommandResult;
  cmdkeyDeleteThrow?: Error;
  credStageThrow?: Error;
  credDeleteResult?: boolean;
  credDeleteThrow?: Error;
  onCredStage?: (
    target: string,
    username: string,
    password: string,
    signal?: AbortSignal,
  ) => Promise<void> | void;
  onCredDelete?: (target: string, signal?: AbortSignal) => Promise<void> | void;
  omitCredentials?: boolean;
  onKillProcess?: (pid: number) => Promise<void> | void;
  onSpawn?: (
    file: string,
    args: readonly string[],
    proc: FakeProcessController,
  ) => void;
  nextPid?: () => number;
}

function createFakeRunner(opts: FakeRunnerOptions = {}) {
  const execs: RecordedExec[] = [];
  const credOps: RecordedCredOp[] = [];
  const spawns: RecordedSpawn[] = [];
  const killedPids: number[] = [];
  const procs: FakeProcessController[] = [];
  let pidCounter = 5000;

  const credentials: CredentialStager = {
    async stage(target, username, password, options): Promise<void> {
      credOps.push({
        op: "stage",
        target,
        username,
        password,
        hadSignal: options?.signal !== undefined,
      });
      if (opts.onCredStage) {
        await opts.onCredStage(target, username, password, options?.signal);
      }
      if (opts.credStageThrow) throw opts.credStageThrow;
    },
    async delete(target, options): Promise<boolean> {
      credOps.push({
        op: "delete",
        target,
        hadSignal: options?.signal !== undefined,
      });
      if (opts.onCredDelete) {
        await opts.onCredDelete(target, options?.signal);
      }
      if (opts.credDeleteThrow) throw opts.credDeleteThrow;
      return opts.credDeleteResult ?? true;
    },
  };

  const runner: RdpCommandRunner = {
    async exec(file, args, options): Promise<RdpCommandResult> {
      execs.push({
        file,
        args: [...args],
        hadSignal: options.signal !== undefined,
      });
      const lower = file.toLowerCase();
      if (lower.endsWith("whoami.exe")) {
        if (opts.whoamiThrow) throw opts.whoamiThrow;
        return {
          exitCode: opts.whoamiExitCode ?? 0,
          stdout: opts.whoamiOutput ?? `"CORP\\rpabot","${SAMPLE_SID}"\r\n`,
          stderr: "",
        };
      }
      if (lower.endsWith("icacls.exe")) {
        if (opts.icaclsThrow) throw opts.icaclsThrow;
        return {
          exitCode: opts.icaclsExitCode ?? 0,
          stdout: "processed file\r\n",
          stderr: "",
        };
      }
      if (lower.endsWith("cmdkey.exe")) {
        const isDelete = args.some((a) => a.startsWith("/delete:"));
        if (isDelete) {
          if (opts.cmdkeyDeleteThrow) throw opts.cmdkeyDeleteThrow;
          return (
            opts.cmdkeyDeleteResult ?? {
              exitCode: 0,
              stdout: "CMDKEY: Credential deleted successfully.\r\n",
              stderr: "",
            }
          );
        }
        return { exitCode: 1, stdout: "", stderr: "cmdkey add forbidden" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },

    spawnDetachedClient(file, args): RdpProcessHandle {
      const pid = opts.nextPid ? opts.nextPid() : ++pidCounter;
      const proc = createFakeProcess(pid);
      procs.push(proc);
      const rdpPath = args[0];
      let rdpContentAtSpawn: string | undefined;
      if (rdpPath && existsSync(rdpPath)) {
        rdpContentAtSpawn = readFileSync(rdpPath, "utf8");
      }
      spawns.push({
        file,
        args: [...args],
        ...(rdpContentAtSpawn !== undefined ? { rdpContentAtSpawn } : {}),
      });
      opts.onSpawn?.(file, args, proc);
      return proc.handle;
    },

    async killProcess(pid): Promise<void> {
      killedPids.push(pid);
      if (opts.onKillProcess) {
        await opts.onKillProcess(pid);
      }
    },

    ...(opts.omitCredentials ? {} : { credentials }),
  };

  return { runner, execs, credOps, spawns, killedPids, procs };
}

const cleanupDirs: string[] = [];
function trackedTempDir(prefix = "rdp-test-"): string {
  const dir = tempDir(prefix);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RDP input validation and SSRF defenses (P5-19e)", () => {
  test("accepts valid hostnames, canonical IPv4 and IPv6 addresses", () => {
    expect(validateRdpHost("rdp-01.corp.example")).toEqual({
      host: "rdp-01.corp.example",
      isIpv6: false,
    });
    expect(validateRdpHost("RDP.CORP.EXAMPLE")).toEqual({
      host: "rdp.corp.example",
      isIpv6: false,
    });
    expect(validateRdpHost("10.20.30.40")).toEqual({
      host: "10.20.30.40",
      isIpv6: false,
    });
    expect(validateRdpHost("203.0.113.10")).toEqual({
      host: "203.0.113.10",
      isIpv6: false,
    });
    expect(validateRdpHost("2001:db8::1")).toEqual({
      host: "2001:db8::1",
      isIpv6: true,
    });
    expect(validateRdpHost("fd12:3456:789a::1")).toEqual({
      host: "fd12:3456:789a::1",
      isIpv6: true,
    });
  });

  test("rejects CRLF, control chars, shell metacharacters, path traversal and CLI switches in host", () => {
    const badHosts = [
      "",
      "a".repeat(254),
      "rdp.example\r\npassword 51:b:deadbeef",
      "rdp.example\nredirectdrives:i:1",
      "rdp.example\r",
      "rdp.example\0",
      "rdp.example\u2028evil",
      "rdp.example\u202eevil",
      "rdp.example; calc.exe",
      "rdp.example&whoami",
      "rdp.example|cmd",
      "rdp.example$(whoami)",
      "rdp.example`id`",
      "rdp.example > out",
      'rdp.example"evil',
      "rdp.example'evil",
      "rdp.example %TEMP%",
      "../evil.example",
      "rdp/path",
      "rdp\\path",
      "-v:evil.example",
      "/v:evil.example",
      ".leading.dot",
      "trailing.dot.",
      "user@rdp.example",
      "[2001:db8::1]",
      "fe80::1%eth0",
      "not..valid",
      "-badlabel.example",
      "badlabel-.example",
      "foo.123",
    ];
    for (const host of badHosts) {
      expect(() => validateRdpHost(host)).toThrow(RdpError);
    }
    expect(() => validateRdpHost(123)).toThrow(RdpError);
  });

  test("rejects ambiguous numeric/octal/hex/shorthand IPv4 encodings", () => {
    const ambiguous = [
      "0177.0.0.1",
      "010.0.0.1",
      "0x7f000001",
      "0x7f.0.0.1",
      "2130706433",
      "127.1",
      "10.1",
      "999.0.0.1",
    ];
    for (const host of ambiguous) {
      expect(() => validateRdpHost(host)).toThrow(RdpError);
    }
  });

  test("blocks cloud metadata, link-local, unspecified, multicast, broadcast, reserved and IPv4-mapped IPv6", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "::",
      "169.254.169.254",
      "169.254.0.1",
      "fe80::1",
      "fd00:ec2::254",
      "metadata",
      "metadata.internal",
      "metadata.google.internal",
      "metadata.goog",
      "instance-data",
      "instance-data.ec2.internal",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "ff02::1",
      "::ffff:169.254.169.254",
      "::ffff:127.0.0.1",
      "::ffff:0.0.0.0",
      "::ffff:7f00:1",
      "64:ff9b::169.254.169.254",
      "::ffff:0:169.254.169.254",
      "::ffff:0:127.0.0.1",
      "::ffff:0:7f00:1",
      "::ffff:0:0.0.0.0",
      "64:ff9b:1::169.254.169.254",
      "64:ff9b:1::1",
      "2002:a9fe:a9fe::1",
      "2002:7f00:1::1",
      "2002:cb00:7101::1",
    ];
    for (const host of blocked) {
      let caught: unknown;
      try {
        validateRdpHost(host);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RdpError);
      expect((caught as RdpError).code).toBe("HOST_NOT_ALLOWED");
    }
  });

  test("blocks loopback by default and allows it only when explicitly enabled", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.2",
      "::1",
      "localhost",
      "sub.localhost",
      "localhost.localdomain",
    ]) {
      expect(() => validateRdpHost(host)).toThrow(RdpError);
      expect(validateRdpHost(host, { allowLoopback: true }).host).toBe(host);
    }
  });

  test("allows private RFC1918/ULA/CGNAT by default and blocks them when allowPrivate is false", () => {
    const privateHosts = [
      "10.0.0.5",
      "172.16.1.2",
      "192.168.10.20",
      "100.64.0.1",
      "fc00::1",
      "fd12::1",
      "::ffff:10.0.0.5",
      "::ffff:0:10.0.0.5",
    ];
    for (const host of privateHosts) {
      expect(validateRdpHost(host).host).toBe(host);
      expect(() => validateRdpHost(host, { allowPrivate: false })).toThrow(
        RdpError,
      );
    }
  });

  test("validates port, username, domain, password and dimensions strictly", () => {
    expect(validateRdpPort(undefined)).toBe(3389);
    expect(validateRdpPort(13389)).toBe(13389);
    for (const badPort of [0, -1, 65536, 3.14, Number.NaN, "3389"]) {
      expect(() => validateRdpPort(badPort)).toThrow(RdpError);
    }

    expect(validateRdpUsername("rpabot_1")).toBe("rpabot_1");
    expect(validateRdpUsername("CORP\\rpabot.1")).toBe("CORP\\rpabot.1");
    expect(validateRdpUsername("rpabot@corp.example")).toBe(
      "rpabot@corp.example",
    );
    for (const badUser of [
      "",
      "a".repeat(257),
      "bot\r\nfull address:s:evil",
      "bot\n",
      "bot\0",
      "bot;calc",
      "bot&whoami",
      "bot with space",
      "../bot",
      "/user:evil",
      "-evil",
      "CORP\\a\\b",
      "@domain",
      123,
    ]) {
      expect(() => validateRdpUsername(badUser)).toThrow(RdpError);
    }

    expect(validateRdpDomain(undefined)).toBeUndefined();
    expect(validateRdpDomain("CORP")).toBe("CORP");
    expect(validateRdpDomain("corp.example")).toBe("corp.example");
    for (const badDomain of [
      "",
      "a".repeat(254),
      "CORP\r\n",
      "CORP;calc",
      "CORP\\sub",
      "../CORP",
      "-CORP",
      123,
    ]) {
      expect(() => validateRdpDomain(badDomain)).toThrow(RdpError);
    }

    expect(validateRdpPassword(CANARY_SECRET)).toBe(CANARY_SECRET);
    for (const badPassword of [
      "",
      "x".repeat(1025),
      `secret\r\n${CANARY_SECRET}`,
      `secret\n${CANARY_SECRET}`,
      `secret\0${CANARY_SECRET}`,
      123,
    ]) {
      let caught: unknown;
      try {
        validateRdpPassword(badPassword);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RdpError);
      expect((caught as Error).message).not.toContain(CANARY_SECRET);
    }

    expect(validateRdpDimensions(undefined, undefined)).toEqual({
      width: 1280,
      height: 720,
    });
    expect(validateRdpDimensions(1920, 1080)).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(() => validateRdpDimensions(100, 720)).toThrow(RdpError);
    expect(() => validateRdpDimensions(1280, 99999)).toThrow(RdpError);
    expect(() => validateRdpDimensions(1280.5, 720)).toThrow(RdpError);
  });

  test("parses owner allow-list entries and fails closed on invalid-only configs", () => {
    expect(parseRdpHostEntry("rdp.corp.example")).toEqual({
      host: "rdp.corp.example",
      wildcard: false,
    });
    expect(parseRdpHostEntry("*.corp.example:13389")).toEqual({
      host: "corp.example",
      wildcard: true,
      port: 13389,
    });
    expect(parseRdpHostEntry("[2001:db8::1]:3389")).toEqual({
      host: "2001:db8::1",
      wildcard: false,
      port: 3389,
    });
    expect(parseRdpHostEntry("")).toBeUndefined();
    expect(parseRdpHostEntry("*.10.0.0.1")).toBeUndefined();
    expect(parseRdpHostEntry("*.com")).toBeUndefined();
    expect(parseRdpHostEntry("*.com:3389")).toBeUndefined();
    expect(parseRdpHostEntry("*.local")).toBeUndefined();
    expect(parseRdpHostEntry("rdp.corp.example:99999")).toBeUndefined();
    expect(parseRdpHostEntry("rdp.corp.example:0x0d3d")).toBeUndefined();
    expect(parseRdpHostEntry("rdp.corp.example:1e3")).toBeUndefined();
    expect(parseRdpHostEntry("rdp.corp.example:+3389")).toBeUndefined();
    expect(parseRdpHostEntry("rdp.corp.example:")).toBeUndefined();
    expect(parseRdpHostEntry("bad\r\nhost")).toBeUndefined();
    expect(parseRdpHostEntry("[not-ipv6]:3389")).toBeUndefined();

    const entries = parseRdpAllowedHosts(
      "rdp1.corp.example, *.lab.example:13389, [2001:db8::1]",
    );
    expect(
      rdpHostAllowed(entries, { host: "RDP1.corp.example", port: 3389 }),
    ).toBe(true);
    expect(
      rdpHostAllowed(entries, { host: "box.lab.example", port: 13389 }),
    ).toBe(true);
    expect(
      rdpHostAllowed(entries, { host: "box.lab.example", port: 3389 }),
    ).toBe(false);
    expect(rdpHostAllowed(entries, { host: "2001:db8::1", port: 3389 })).toBe(
      true,
    );
    expect(rdpHostAllowed(entries, { host: "evil.example", port: 3389 })).toBe(
      false,
    );

    expect(ownerRdpHostCheck(undefined)).toBeUndefined();
    expect(ownerRdpHostCheck("   ")).toBeUndefined();
    const failClosed = ownerRdpHostCheck("not valid:99999, *.10.0.0.1")!;
    expect(failClosed({ host: "rdp.corp.example", port: 3389 })).toBe(false);
  });

  test("builds hardened .rdp content without password and blocks directive injection", () => {
    const content = buildRdpFileContent({
      host: "rdp.corp.example",
      isIpv6: false,
      port: 3389,
      username: "rpabot",
      domain: "CORP",
      hasPassword: true,
      width: 1280,
      height: 720,
      fullscreen: false,
    });
    expect(content).toContain("full address:s:rdp.corp.example:3389\r\n");
    expect(content).toContain("username:s:rpabot\r\n");
    expect(content).toContain("domain:s:CORP\r\n");
    expect(content).toContain("prompt for credentials:i:0\r\n");
    expect(content).toContain("authentication level:i:1\r\n");
    expect(content).toContain("enablecredsspsupport:i:1\r\n");
    expect(content).toContain("gatewayusagemethod:i:0\r\n");
    expect(content).toContain("gatewayprofileusagemethod:i:1\r\n");
    expect(content).toContain("redirectdrives:i:0\r\n");
    expect(content).toContain("redirectwebauthn:i:0\r\n");
    expect(content).toContain("redirectclipboard:i:0\r\n");
    expect(content).toContain("bitmapcachepersistenable:i:0\r\n");
    expect(content).toContain("autoreconnection enabled:i:0\r\n");
    expect(content.toLowerCase()).not.toContain("password");

    const ipv6Content = buildRdpFileContent({
      host: "2001:db8::1",
      isIpv6: true,
      port: 13389,
      hasPassword: false,
      width: 1920,
      height: 1080,
      fullscreen: true,
    });
    expect(ipv6Content).toContain("full address:s:[2001:db8::1]:13389\r\n");
    expect(ipv6Content).toContain("prompt for credentials:i:1\r\n");
    expect(ipv6Content).toContain("screen mode id:i:2\r\n");

    // Qualified usernames (DOMAIN\user or user@domain) must NOT emit a conflicting domain:s: line.
    const downlevelContent = buildRdpFileContent({
      host: "rdp.corp.example",
      isIpv6: false,
      port: 3389,
      username: "CORP\\rpabot",
      domain: "OTHER",
      hasPassword: true,
      width: 1280,
      height: 720,
      fullscreen: false,
    });
    expect(downlevelContent).toContain("username:s:CORP\\rpabot\r\n");
    expect(downlevelContent).not.toContain("domain:s:");

    const upnContent = buildRdpFileContent({
      host: "rdp.corp.example",
      isIpv6: false,
      port: 3389,
      username: "rpabot@corp.example",
      domain: "OTHER",
      hasPassword: true,
      width: 1280,
      height: 720,
      fullscreen: false,
    });
    expect(upnContent).toContain("username:s:rpabot@corp.example\r\n");
    expect(upnContent).not.toContain("domain:s:");

    // Defense in depth: even calling buildRdpFileContent directly with CRLF fails.
    expect(() =>
      buildRdpFileContent({
        host: "rdp.corp.example\r\nredirectdrives:i:1",
        isIpv6: false,
        port: 3389,
        hasPassword: false,
        width: 1280,
        height: 720,
        fullscreen: false,
      }),
    ).toThrow(RdpError);
  });

  test("redacts secrets, /pass: flags and password 51:b blobs", () => {
    const raw = `cmdkey failed for /pass:${CANARY_SECRET} and ${CANARY_SECRET} and password 51:b:01020304abcdef`;
    const redacted = redactSecrets(raw, [CANARY_SECRET, undefined, ""]);
    expect(redacted).not.toContain(CANARY_SECRET);
    expect(redacted).not.toContain("01020304abcdef");
    expect(redacted).toContain("[REDACTED]");
  });

  test("validates cmdkey targets and control char helpers", () => {
    expect(formatCmdkeyTarget("rdp.corp.example")).toBe(
      "TERMSRV/rdp.corp.example",
    );
    expect(() => formatCmdkeyTarget("bad;host")).toThrow(RdpError);
    expect(isSafeCmdkeyTarget("TERMSRV/rdp.corp.example")).toBe(true);
    expect(isSafeCmdkeyTarget("TERMSRV/10.0.0.5")).toBe(true);
    expect(isSafeCmdkeyTarget("TERMSRV/bad;host")).toBe(false);
    expect(isSafeCmdkeyTarget("TERMSRV/../evil")).toBe(false);
    expect(isSafeCmdkeyTarget("OTHER/rdp.corp.example")).toBe(false);
    expect(isSafeCmdkeyTarget(null)).toBe(false);
    expect(hasUnsafeControlChars("clean-value")).toBe(false);
    expect(hasUnsafeControlChars("line\nbreak")).toBe(true);
    expect(hasUnsafeControlChars("bidi\u202e")).toBe(true);
  });
});

describe("RDP runner helpers and secure filesystem (P5-19e)", () => {
  test("parseWhoamiSid extracts Windows SIDs from CSV and bare output", () => {
    expect(parseWhoamiSid(`"CORP\\rpabot","${SAMPLE_SID}"\r\n`)).toBe(
      SAMPLE_SID,
    );
    expect(parseWhoamiSid(`rpabot ${SAMPLE_SID}`)).toBe(SAMPLE_SID);
    expect(parseWhoamiSid("")).toBeNull();
    expect(parseWhoamiSid("no sid here")).toBeNull();
  });

  test("defaultRdpFileSystem enforces O_EXCL, 0600/0700 modes, symlink refusal and overwrite-unlink", async () => {
    const root = trackedTempDir("rdp-fs-");
    const privDir = join(root, "private");
    await defaultRdpFileSystem.ensurePrivateDir(privDir);

    const sessionDir = join(privDir, "rdp-11111111");
    await defaultRdpFileSystem.createExclusiveDir(sessionDir);
    // Second exclusive dir creation must fail (anti-squatting).
    await expect(
      defaultRdpFileSystem.createExclusiveDir(sessionDir),
    ).rejects.toThrow();

    const rdpFile = join(sessionDir, "test.rdp");
    await defaultRdpFileSystem.writeFileExclusive(
      rdpFile,
      "full address:s:10.0.0.5:3389\r\n",
    );
    // Second O_EXCL write must fail.
    await expect(
      defaultRdpFileSystem.writeFileExclusive(rdpFile, "overwrite"),
    ).rejects.toThrow();

    if (process.platform !== "win32") {
      expect(statSync(sessionDir).mode & 0o777).toBe(0o700);
      expect(statSync(rdpFile).mode & 0o777).toBe(0o600);
    }

    expect(await defaultRdpFileSystem.readRegularFile(rdpFile)).toContain(
      "10.0.0.5:3389",
    );
    expect(
      await defaultRdpFileSystem.readRegularFile(join(sessionDir, "missing")),
    ).toBeNull();
    expect(await defaultRdpFileSystem.readRegularFile(sessionDir)).toBeNull();

    // Bounded size cap: oversized files (>64 KiB) are refused by readRegularFile.
    const oversizedFile = join(sessionDir, "oversized.json");
    writeFileSync(oversizedFile, "x".repeat(65 * 1024));
    expect(
      await defaultRdpFileSystem.readRegularFile(oversizedFile),
    ).toBeNull();
    expect(await defaultRdpFileSystem.secureDeleteFile(oversizedFile)).toBe(
      true,
    );

    // inspectEntry reports exact entry kinds without following symlinks.
    expect(await defaultRdpFileSystem.inspectEntry(sessionDir)).toBe(
      "directory",
    );
    expect(await defaultRdpFileSystem.inspectEntry(rdpFile)).toBe("file");
    expect(
      await defaultRdpFileSystem.inspectEntry(join(sessionDir, "missing")),
    ).toBe("missing");

    // listDir and removeDir refuse non-directories.
    await expect(defaultRdpFileSystem.listDir(rdpFile)).rejects.toThrow();
    await expect(defaultRdpFileSystem.removeDir(rdpFile)).rejects.toThrow();

    // Symlink and hard-link protections (POSIX, M5 / BOFF-19434).
    if (process.platform !== "win32") {
      const targetFile = join(root, "victim.txt");
      writeFileSync(targetFile, "keep-me");
      const linkPath = join(sessionDir, "link.rdp");
      symlinkSync(targetFile, linkPath);

      expect(await defaultRdpFileSystem.inspectEntry(linkPath)).toBe("symlink");
      expect(await defaultRdpFileSystem.readRegularFile(linkPath)).toBeNull();
      // secureDeleteFile MUST refuse symlinks without touching the target or link.
      await expect(
        defaultRdpFileSystem.secureDeleteFile(linkPath),
      ).rejects.toThrow(/symlink/i);
      expect(readFileSync(targetFile, "utf8")).toBe("keep-me");
      rmSync(linkPath, { force: true });

      // Hard links (nlink > 1) MUST also be refused without overwriting or unlinking.
      const hardLinkPath = join(sessionDir, "hardlink.rdp");
      linkSync(targetFile, hardLinkPath);
      expect(await defaultRdpFileSystem.inspectEntry(hardLinkPath)).toBe(
        "hardlink",
      );
      expect(
        await defaultRdpFileSystem.readRegularFile(hardLinkPath),
      ).toBeNull();
      await expect(
        defaultRdpFileSystem.secureDeleteFile(hardLinkPath),
      ).rejects.toThrow(/hard-linked/i);
      expect(readFileSync(targetFile, "utf8")).toBe("keep-me");
      rmSync(hardLinkPath, { force: true });

      const dirLink = join(root, "dir-link");
      symlinkSync(privDir, dirLink);
      expect(await defaultRdpFileSystem.inspectEntry(dirLink)).toBe("symlink");
      await expect(
        defaultRdpFileSystem.ensurePrivateDir(dirLink),
      ).rejects.toThrow();
      await expect(defaultRdpFileSystem.listDir(dirLink)).rejects.toThrow();
      await expect(defaultRdpFileSystem.removeDir(dirLink)).rejects.toThrow();
      await expect(
        defaultRdpFileSystem.writeFileExclusive(
          join(dirLink, "inside.rdp"),
          "bad",
        ),
      ).rejects.toThrow();
    }

    expect(await defaultRdpFileSystem.secureDeleteFile(rdpFile)).toBe(true);
    expect(existsSync(rdpFile)).toBe(false);
    // Second delete is idempotent.
    expect(await defaultRdpFileSystem.secureDeleteFile(rdpFile)).toBe(false);

    await defaultRdpFileSystem.removeDir(sessionDir);
    expect(existsSync(sessionDir)).toBe(false);
    expect(await defaultRdpFileSystem.listDir(join(root, "nope"))).toEqual([]);
  });

  test("defaultRdpCommandRunner executes argv arrays, spawns detached clients and kills processes", async () => {
    const env = { PATH: process.env.PATH ?? "" };

    const ok = await defaultRdpCommandRunner.exec(
      process.execPath,
      ["-e", "console.log('rdp-runner-ok')"],
      { env, timeoutMs: 5_000 },
    );
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe("rdp-runner-ok");

    const nonZero = await defaultRdpCommandRunner.exec(
      process.execPath,
      ["-e", "console.error('rdp-err'); process.exit(7)"],
      { env, timeoutMs: 5_000 },
    );
    expect(nonZero.exitCode).toBe(7);
    expect(nonZero.stderr.trim()).toBe("rdp-err");

    await expect(
      defaultRdpCommandRunner.exec(
        join(trackedTempDir("rdp-missing-bin-"), "definitely-missing-exe"),
        [],
        { env, timeoutMs: 2_000 },
      ),
    ).rejects.toThrow();

    const handle = defaultRdpCommandRunner.spawnDetachedClient(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      { env },
    );
    expect(typeof handle.pid).toBe("number");
    expect(handle.hasExited).toBe(false);
    handle.kill();
    await handle.exited;
    expect(handle.hasExited).toBe(true);

    // Spawn a second child and terminate via killProcess().
    const handle2 = defaultRdpCommandRunner.spawnDetachedClient(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      { env },
    );
    expect(typeof handle2.pid).toBe("number");
    await defaultRdpCommandRunner.killProcess(handle2.pid!, env);
    await handle2.exited;
    expect(handle2.hasExited).toBe(true);
  });
});

describe("RdpSessionManager lifecycle and AP3 security invariants", () => {
  test("launches mstsc with ACL-locked .rdp + native credential stager (no cmdkey /pass argv) and deletes both in finally on success", async () => {
    const tempRoot = trackedTempDir("rdp-mgr-");
    const fake = createFakeRunner();
    const { logger, lines } = recordingLogger();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 10,
      generateSessionId: () => "rdp-aaaaaaaaaaaaaaaa",
      now: () => new Date("2026-12-07T22:00:00.000Z"),
      logger: {
        info: (m) => logger.info(m),
        warn: (m) => logger.warn(m),
        error: (m) => logger.error(m),
      },
    });

    const session = await manager.connect({
      host: "rdp.corp.example",
      port: 3389,
      username: "rpabot",
      domain: "CORP",
      password: CANARY_SECRET,
      width: 1440,
      height: 900,
    });

    expect(session).toEqual({
      sessionId: "rdp-aaaaaaaaaaaaaaaa",
      host: "rdp.corp.example",
      port: 3389,
      username: "rpabot",
      domain: "CORP",
      pid: 5001,
      startedAt: "2026-12-07T22:00:00.000Z",
      state: "connected",
    });

    // Verify exact argv invocations: whoami -> icacls (tempRoot, sessionDir, rdp, marker); ZERO cmdkey.exe /pass argv!
    expect(fake.execs[0]?.file).toBe("C:\\Windows\\System32\\whoami.exe");
    expect(fake.execs[0]?.args).toEqual(["/user", "/fo", "csv", "/nh"]);

    const icaclsCalls = fake.execs.filter((e) =>
      e.file.endsWith("\\icacls.exe"),
    );
    expect(icaclsCalls).toHaveLength(4);
    expect(icaclsCalls[0]?.args).toEqual([
      tempRoot,
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:(OI)(CI)F`,
    ]);
    expect(icaclsCalls[1]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:(OI)(CI)F`,
    ]);
    expect(icaclsCalls[2]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:F`,
    ]);
    expect(icaclsCalls[3]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:F`,
    ]);

    // H2: NEVER pass password via cmdkey.exe argv; stage/delete via CredentialStager IPC only.
    expect(
      fake.execs.filter((e) => e.file.endsWith("\\cmdkey.exe")),
    ).toHaveLength(0);
    expect(
      fake.execs.some((e) => e.args.some((a) => a.includes(CANARY_SECRET))),
    ).toBe(false);
    expect(fake.credOps).toEqual([
      {
        op: "stage",
        target: "TERMSRV/rdp.corp.example",
        username: "CORP\\rpabot",
        password: CANARY_SECRET,
        hadSignal: true,
      },
      {
        op: "delete",
        target: "TERMSRV/rdp.corp.example",
        hadSignal: false,
      },
    ]);

    // Verify mstsc launch saw the hardened .rdp file without any password and with redirectwebauthn:i:0.
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]?.file).toBe("C:\\Windows\\System32\\mstsc.exe");
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain(
      "full address:s:rdp.corp.example:3389",
    );
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain("desktopwidth:i:1440");
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain(
      "redirectwebauthn:i:0\r\n",
    );
    expect(fake.spawns[0]?.rdpContentAtSpawn).not.toContain(CANARY_SECRET);
    expect(fake.spawns[0]?.rdpContentAtSpawn?.toLowerCase()).not.toContain(
      "password",
    );

    // Verify finally deleted both the .rdp file and the per-session directory.
    const sessionDir = join(tempRoot, "rdp-aaaaaaaaaaaaaaaa");
    expect(existsSync(sessionDir)).toBe(false);

    // Verify logs never contain the password canary.
    expect(lines.map((l) => l.message).join("\n")).not.toContain(CANARY_SECRET);

    // Verify session tracking and clean disconnect.
    expect(manager.activeSessionCount).toBe(1);
    expect(manager.listSessions()).toEqual([session]);
    expect(manager.getSession("rdp-aaaaaaaaaaaaaaaa")).toEqual(session);

    const disconnected = await manager.disconnect(
      "rdp-aaaaaaaaaaaaaaaa",
      "done",
    );
    expect(disconnected.state).toBe("disconnected");
    expect(fake.procs[0]?.killed).toBe(true);
    expect(manager.activeSessionCount).toBe(0);
    expect(manager.listSessions()).toEqual([]);
  });

  test("launches without password without creating cleanup.json or invoking credential stager and still deletes .rdp in finally", async () => {
    const tempRoot = trackedTempDir("rdp-nopw-");
    let markerExistedAtSpawn = false;
    const fake = createFakeRunner({
      onSpawn: () => {
        markerExistedAtSpawn = existsSync(
          join(tempRoot, "rdp-bbbbbbbbbbbbbbbb", "cleanup.json"),
        );
      },
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-bbbbbbbbbbbbbbbb",
    });

    const session = await manager.connect({
      host: "10.1.2.3",
      username: "rpabot@corp.example",
    });
    expect(session.host).toBe("10.1.2.3");
    expect(markerExistedAtSpawn).toBe(false);
    expect(fake.credOps).toHaveLength(0);
    expect(
      fake.execs.filter((e) => e.file.endsWith("\\cmdkey.exe")),
    ).toHaveLength(0);
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain(
      "prompt for credentials:i:1",
    );
    expect(existsSync(join(tempRoot, "rdp-bbbbbbbbbbbbbbbb"))).toBe(false);

    // Natural exit removes the tracked session automatically.
    fake.procs[0]!.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.activeSessionCount).toBe(0);
  });

  test("always deletes .rdp and calls credential delete on stage failure, redacting password from error and logs", async () => {
    const tempRoot = trackedTempDir("rdp-cred-fail-");
    const fake = createFakeRunner({
      credStageThrow: new Error(
        `CredWriteW error staging /pass:${CANARY_SECRET} (value ${CANARY_SECRET})`,
      ),
    });
    const { logger, lines } = recordingLogger();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-cccccccccccccccc",
      logger: {
        info: (m) => logger.info(m),
        warn: (m) => logger.warn(m),
        error: (m) => logger.error(m),
      },
    });

    let caught: unknown;
    try {
      await manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RdpError);
    expect((caught as RdpError).code).toBe("CREDENTIAL_FAILED");
    expect((caught as RdpError).message).not.toContain(CANARY_SECRET);
    expect((caught as RdpError).message).toContain("[REDACTED]");
    expect(lines.map((l) => l.message).join("\n")).not.toContain(CANARY_SECRET);

    // finally MUST still call credential delete and delete the temp dir/.rdp file.
    const deleteCalls = fake.credOps.filter(
      (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
    );
    expect(deleteCalls).toHaveLength(1);
    expect(fake.spawns).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-cccccccccccccccc"))).toBe(false);
    expect(manager.activeSessionCount).toBe(0);
  });

  test("refuses password launch when no native CredentialStager is configured (never uses cmdkey /pass argv)", async () => {
    const tempRoot = trackedTempDir("rdp-no-stager-");
    const fake = createFakeRunner({ omitCredentials: true });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-dddddddddddddddd",
    });

    await expect(
      manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "CREDENTIAL_FAILED" });
    expect(fake.execs).toHaveLength(0);
    expect(fake.spawns).toHaveLength(0);
  });

  test("always cleans up .rdp and credential when mstsc exits immediately during startup", async () => {
    const tempRoot = trackedTempDir("rdp-early-exit-");
    const fake = createFakeRunner({
      onSpawn: (_file, _args, proc) => {
        setTimeout(() => proc.exit(1), 5);
      },
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 100,
      generateSessionId: () => "rdp-eeeeeeeeeeeeeeee",
    });

    let caught: unknown;
    try {
      await manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RdpError);
    expect((caught as RdpError).code).toBe("LAUNCH_FAILED");
    expect(
      fake.credOps.some(
        (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
      ),
    ).toBe(true);
    expect(existsSync(join(tempRoot, "rdp-eeeeeeeeeeeeeeee"))).toBe(false);
    expect(manager.activeSessionCount).toBe(0);
  });

  test("kills mstsc and completes credential delete without aborted signal when launch is aborted", async () => {
    const tempRoot = trackedTempDir("rdp-abort-");
    const controller = new AbortController();
    const fake = createFakeRunner({
      onSpawn: () => {
        setTimeout(() => controller.abort(), 5);
      },
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 200,
      generateSessionId: () => "rdp-ffffffffffffffff",
    });

    let caught: unknown;
    try {
      await manager.connect(
        {
          host: "rdp.corp.example",
          username: "rpabot",
          password: CANARY_SECRET,
        },
        { signal: controller.signal },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RdpError);
    expect((caught as RdpError).code).toBe("ABORTED");
    expect(fake.procs[0]?.killed).toBe(true);
    const deleteOp = fake.credOps.find(
      (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
    );
    expect(deleteOp).toBeDefined();
    // Cleanup must NOT inherit the aborted caller signal.
    expect(deleteOp?.hadSignal).toBe(false);
    expect(existsSync(join(tempRoot, "rdp-ffffffffffffffff"))).toBe(false);
  });

  test("fails closed on whoami or icacls failure and cleans up partial temp folder without touching credentials", async () => {
    const tempRoot = trackedTempDir("rdp-acl-fail-");
    const badWhoami = createFakeRunner({ whoamiExitCode: 1 });
    const manager1 = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: badWhoami.runner,
      dnsResolver: defaultTestDnsResolver,
      generateSessionId: () => "rdp-1010101010101010",
    });

    await expect(
      manager1.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });
    expect(badWhoami.credOps).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-1010101010101010"))).toBe(false);

    const badIcacls = createFakeRunner({ icaclsExitCode: 5 });
    const manager2 = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: badIcacls.runner,
      dnsResolver: defaultTestDnsResolver,
      generateSessionId: () => "rdp-2020202020202020",
    });

    await expect(
      manager2.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });
    expect(badIcacls.credOps).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-2020202020202020"))).toBe(false);
  });

  test("enforces owner and policy host allow-lists, platform check, password-requires-username, conflict lock and stop state", async () => {
    const tempRoot = trackedTempDir("rdp-policy-");
    const fake = createFakeRunner();

    // Non-Windows refused.
    const linuxMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "linux",
      runner: fake.runner,
    });
    await expect(
      linuxMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "NOT_WINDOWS" });

    // Owner allow-list + per-request policy check.
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 40,
      hostCheck: ownerRdpHostCheck("*.corp.example"),
    });

    await expect(
      manager.connect({ host: "other.example" }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });

    await expect(
      manager.connect({ host: "rdp.corp.example" }, { checkHost: () => false }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });

    await expect(
      manager.connect({ host: "rdp.corp.example", password: CANARY_SECRET }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Already aborted signal refused before touching disk.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      manager.connect({ host: "rdp.corp.example" }, { signal: aborted.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(fake.execs).toHaveLength(0);

    // Concurrent launches to the same host fail with SESSION_CONFLICT.
    const firstPromise = manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    await expect(
      manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    const first = await firstPromise;
    expect(manager.activeSessionCount).toBe(1);

    // Unknown/malformed disconnect.
    await expect(manager.disconnect("bad-id")).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });
    await expect(
      manager.disconnect("rdp-9999999999999999"),
    ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

    // Close tears down active sessions and refuses future connects.
    await manager.close();
    expect(manager.activeSessionCount).toBe(0);
    expect(first.sessionId).toMatch(/^rdp-/);
    await expect(
      manager.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "STOPPED" });
  });

  test("startup sweepStale() cleans stale .rdp files and cmdkey targets from prior crashes (AP3)", async () => {
    const tempRoot = trackedTempDir("rdp-sweep-");
    // Simulate crashed session 1 with valid cleanup marker (hasCredential: true) and .rdp file.
    const stale1 = join(tempRoot, "rdp-1111222233334444");
    mkdirSync(stale1, { recursive: true });
    writeFileSync(
      join(stale1, "cleanup.json"),
      JSON.stringify({
        sessionId: "rdp-1111222233334444",
        target: "TERMSRV/stale.corp.example",
        hasCredential: true,
        createdAt: "2026-12-07T00:00:00.000Z",
      }),
    );
    writeFileSync(
      join(stale1, "rdp-1111222233334444.rdp"),
      "full address:s:stale.corp.example:3389\r\n",
    );

    // Simulate legacy marker WITHOUT hasCredential: true (must NOT authorize credential deletion!).
    const staleLegacy = join(tempRoot, "rdp-3333444455556666");
    mkdirSync(staleLegacy, { recursive: true });
    writeFileSync(
      join(staleLegacy, "cleanup.json"),
      JSON.stringify({
        sessionId: "rdp-3333444455556666",
        target: "TERMSRV/legacy.corp.example",
      }),
    );

    // Simulate crashed session 2 with corrupt cleanup marker (must still wipe .rdp and report warning).
    const stale2 = join(tempRoot, "rdp-5555666677778888");
    mkdirSync(stale2, { recursive: true });
    writeFileSync(join(stale2, "cleanup.json"), "{not-json");
    writeFileSync(
      join(stale2, "rdp-5555666677778888.rdp"),
      "full address:s:other.corp.example:3389\r\n",
    );

    // Simulate crashed session 3 with unsafe/tampered target in marker (must NOT invoke cred delete on it!).
    const stale3 = join(tempRoot, "rdp-9999aaaabbbbcccc");
    mkdirSync(stale3, { recursive: true });
    writeFileSync(
      join(stale3, "cleanup.json"),
      JSON.stringify({ target: "TERMSRV/bad;calc", hasCredential: true }),
    );

    // Unrelated directory must not be touched.
    const unrelated = join(tempRoot, "keep-me");
    mkdirSync(unrelated, { recursive: true });

    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
    });

    const swept = await manager.sweepStale();
    expect(swept.cleanedSessions).toBe(4);
    expect(swept.deletedTargets).toBe(1);
    expect(swept.deletedFiles).toBe(2);
    expect(swept.errors).toHaveLength(1);
    expect(existsSync(stale1)).toBe(false);
    expect(existsSync(staleLegacy)).toBe(false);
    expect(existsSync(stale2)).toBe(false);
    expect(existsSync(stale3)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);

    // M5: root ACL validation ran BEFORE sweeping any stale entries.
    expect(fake.execs[0]?.file).toBe("C:\\Windows\\System32\\whoami.exe");
    expect(fake.execs[1]?.file).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(fake.execs[1]?.args[0]).toBe(tempRoot);

    expect(fake.credOps).toEqual([
      {
        op: "delete",
        target: "TERMSRV/stale.corp.example",
        hadSignal: false,
      },
    ]);
  });

  test("act() dispatches rdp.connect, rdp.list_sessions, rdp.disconnect, rdp.sweep_stale and redacts errors", async () => {
    const tempRoot = trackedTempDir("rdp-act-");
    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-abcdef0123456789",
    });

    const connected = await manager.act({
      type: "rdp.connect",
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(connected.ok).toBe(true);
    expect(connected.session?.sessionId).toBe("rdp-abcdef0123456789");

    const listed = await manager.act({ type: "rdp.list_sessions" });
    expect(listed.ok).toBe(true);
    expect(listed.sessions).toHaveLength(1);

    const disconnected = await manager.act({
      type: "rdp.disconnect",
      sessionId: "rdp-abcdef0123456789",
    });
    expect(disconnected.ok).toBe(true);
    expect(disconnected.session?.state).toBe("disconnected");

    const swept = await manager.act({ type: "rdp.sweep_stale" });
    expect(swept.ok).toBe(true);
    expect(swept.sweep?.cleanedSessions).toBe(0);

    // Invalid action with password canary never echoes the password.
    const bad = await manager.act({
      type: "rdp.connect",
      host: "169.254.169.254",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe("HOST_NOT_ALLOWED");
    expect(bad.error?.message).not.toContain(CANARY_SECRET);

    // Non-RdpError inside connect is still caught and redacted by act().
    const throwingFs: RdpFileSystem = {
      ...defaultRdpFileSystem,
      ensurePrivateDir: async () => {
        throw new Error(`disk failure containing ${CANARY_SECRET}`);
      },
    };
    const failingMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      fs: throwingFs,
    });
    const unexpected = await failingMgr.act({
      type: "rdp.connect",
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(unexpected.ok).toBe(false);
    expect(unexpected.error?.code).toBe("LAUNCH_FAILED");
    expect(unexpected.error?.message).not.toContain(CANARY_SECRET);
    expect(unexpected.error?.message).toContain("[REDACTED]");
  });

  test("handles cleanup warnings, invalid options, SID/icacls throws and sweep errors gracefully", async () => {
    const tempRoot = trackedTempDir("rdp-edge-");
    const { logger, lines } = recordingLogger();
    const wrapLogger = {
      info: (m: string) => logger.info(m),
      warn: (m: string) => logger.warn(m),
      error: (m: string) => logger.error(m),
    };

    // whoami throw + missing SID + icacls throw.
    const whoamiThrowMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      dnsResolver: defaultTestDnsResolver,
      runner: createFakeRunner({ whoamiThrow: new Error("whoami crashed") })
        .runner,
    });
    await expect(
      whoamiThrowMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });

    const noSidMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      dnsResolver: defaultTestDnsResolver,
      runner: createFakeRunner({ whoamiOutput: "invalid-csv-line\r\n" }).runner,
    });
    await expect(
      noSidMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });

    const icaclsThrowMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      dnsResolver: defaultTestDnsResolver,
      runner: createFakeRunner({ icaclsThrow: new Error("icacls crashed") })
        .runner,
    });
    await expect(
      icaclsThrowMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });

    // Invalid fullscreen option and unsafe generated session ID.
    const badGenMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      dnsResolver: defaultTestDnsResolver,
      runner: createFakeRunner().runner,
      generateSessionId: () => "../escape",
    });
    await expect(
      badGenMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      badGenMgr.connect({
        host: "rdp.corp.example",
        fullscreen: "yes" as unknown as boolean,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Cleanup warnings in finally:
    // (a) when credential delete fails, .rdp is still wiped (or logs warning) and
    //     cleanup.json + sessionDir are retained for sweepStale() retry;
    // (b) when credential delete succeeds and fs throws on delete/removeDir,
    //     redacted warnings are logged without breaking connect().
    const flakyFs: RdpFileSystem = {
      ...defaultRdpFileSystem,
      secureDeleteFile: async () => {
        throw new Error(`busy ${CANARY_SECRET}`);
      },
      removeDir: async () => {
        throw new Error(`dir busy ${CANARY_SECRET}`);
      },
    };
    const warnRunner = createFakeRunner({
      credDeleteResult: false,
    });
    const warnMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: warnRunner.runner,
      dnsResolver: defaultTestDnsResolver,
      fs: flakyFs,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-1234567890abcdef",
      logger: wrapLogger,
    });
    const active = await warnMgr.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(active.sessionId).toBe("rdp-1234567890abcdef");
    const logBlob = lines.map((l) => l.message).join("\n");
    expect(logBlob).not.toContain(CANARY_SECRET);
    expect(logBlob).toContain("credential stager delete");
    expect(logBlob).toContain("failed to securely delete temporary .rdp file");
    expect(logBlob).toContain("retaining RDP cleanup marker");

    const okCredFlakyMgr = new RdpSessionManager({
      tempRootDir: trackedTempDir("rdp-flaky-fs-"),
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: createFakeRunner().runner,
      dnsResolver: defaultTestDnsResolver,
      fs: flakyFs,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-1234567890abcde0",
      logger: wrapLogger,
    });
    await okCredFlakyMgr.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    const logBlob2 = lines.map((l) => l.message).join("\n");
    expect(logBlob2).not.toContain(CANARY_SECRET);
    expect(logBlob2).toContain("failed to delete RDP cleanup marker");
    expect(logBlob2).toContain("failed to remove RDP temp session directory");

    // Also verify credential delete throw is caught and logged safely, and sweepStale collects fs errors.
    const staleDir = join(tempRoot, "rdp-fedcba0987654321");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      join(staleDir, "cleanup.json"),
      JSON.stringify({
        target: "TERMSRV/throw.corp.example",
        hasCredential: true,
      }),
    );
    writeFileSync(
      join(staleDir, "rdp-fedcba0987654321.rdp"),
      "full address:s:throw.corp.example:3389\r\n",
    );
    const sweepErrMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      runner: createFakeRunner({
        credDeleteThrow: new Error("cred delete boom"),
      }).runner,
      fs: flakyFs,
      logger: wrapLogger,
    });
    const sweepRes = await sweepErrMgr.sweepStale();
    expect(sweepRes.deletedTargets).toBe(0);
    expect(sweepRes.errors.length).toBeGreaterThanOrEqual(2);

    // Disconnect when process handle refuses to exit immediately triggers killProcess() and confirms exit.
    let releaseStubborn!: () => void;
    let stubbornExited = false;
    const stubbornRunner = createFakeRunner({
      onKillProcess: () => {
        stubbornExited = true;
        releaseStubborn();
      },
    });
    const origSpawn = stubbornRunner.runner.spawnDetachedClient;
    stubbornRunner.runner.spawnDetachedClient = (file, args, options) => {
      const real = origSpawn(file, args, options);
      const exited = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) => {
        releaseStubborn = () => resolve({ code: 1, signal: "SIGKILL" });
      });
      return {
        pid: real.pid,
        exited,
        get hasExited() {
          return stubbornExited;
        },
        kill() {
          /* stays alive until killProcess is called */
        },
      };
    };
    const stubbornMgr = new RdpSessionManager({
      tempRootDir: trackedTempDir("rdp-stubborn-"),
      platform: "win32",
      runner: stubbornRunner.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
    });
    const s = await stubbornMgr.connect({ host: "rdp.corp.example" });
    await stubbornMgr.disconnect(s.sessionId, "force");
    expect(stubbornRunner.killedPids).toEqual([s.pid!]);
    expect(stubbornMgr.activeSessionCount).toBe(0);
  });

  test("exports Remote Desktop UI pack descriptor targeting image/text without sensitive elements", () => {
    expect(REMOTE_DESKTOP_UI_PACK.id).toBe("remote-desktop");
    expect(REMOTE_DESKTOP_UI_PACK.application.processName).toBe("mstsc");
    expect(REMOTE_DESKTOP_UI_PACK.actions).toEqual([...RDP_ACTIONS]);
    expect(REMOTE_DESKTOP_UI_PACK.targetKinds).toContain("image");
    expect(REMOTE_DESKTOP_UI_PACK.targetKinds).toContain("text");
    for (const element of REMOTE_DESKTOP_UI_PACK.elements) {
      expect(element.sensitive).toBe(false);
    }
  });

  test("sweepStale() skips in-flight connect() sessions and active credential targets before sessions.set() completes", async () => {
    const tempRoot = trackedTempDir("rdp-inflight-sweep-");
    let releaseStage!: () => void;
    const stageGate = new Promise<void>((resolve) => {
      releaseStage = resolve;
    });
    let stageStartedResolve!: () => void;
    const stageStarted = new Promise<void>((resolve) => {
      stageStartedResolve = resolve;
    });

    const base = createFakeRunner({
      onCredStage: async () => {
        stageStartedResolve();
        await stageGate;
      },
    });

    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: base.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 10,
      generateSessionId: () => "rdp-1111111122222222",
    });

    const connectPromise = manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });

    // Wait until sessionDir, .rdp, and the session-tagged cleanup.json marker
    // are on disk while credential staging is in-flight (M7: persisted before
    // CredWriteW so a crash right after write can still recover by sessionId).
    await stageStarted;
    const sessionDir = join(tempRoot, "rdp-1111111122222222");
    expect(existsSync(join(sessionDir, "cleanup.json"))).toBe(true);
    expect(existsSync(join(sessionDir, "rdp-1111111122222222.rdp"))).toBe(true);
    expect(manager.activeSessionCount).toBe(0);

    // Also plant a DIFFERENT stale session directory whose marker points to the
    // SAME canonical target (different casing) — M4: sweep must NOT delete the active target!
    const otherStale = join(tempRoot, "rdp-9999888877776666");
    mkdirSync(otherStale, { recursive: true });
    writeFileSync(
      join(otherStale, "cleanup.json"),
      JSON.stringify({
        target: "TERMSRV/RDP.CORP.EXAMPLE",
        hasCredential: true,
      }),
    );

    // Concurrent sweepStale() MUST skip both the in-flight session and the stale dir sharing the active target.
    const swept = await manager.sweepStale();
    expect(swept).toEqual({
      cleanedSessions: 0,
      deletedTargets: 0,
      deletedFiles: 0,
      errors: [],
    });
    expect(existsSync(join(sessionDir, "rdp-1111111122222222.rdp"))).toBe(true);
    expect(existsSync(join(otherStale, "cleanup.json"))).toBe(true);
    expect(base.credOps.some((c) => c.op === "delete")).toBe(false);

    releaseStage();
    const session = await connectPromise;
    expect(session.sessionId).toBe("rdp-1111111122222222");
    expect(manager.activeSessionCount).toBe(1);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test("sweepStale() refuses symlinked or non-directory session entries and symlinked tempRootDir without touching targets", async () => {
    const outer = trackedTempDir("rdp-symlink-sweep-");
    const tempRoot = join(outer, "rdp-root");
    const victimDir = join(outer, "victim");
    mkdirSync(tempRoot, { recursive: true });
    mkdirSync(victimDir, { recursive: true });

    writeFileSync(join(victimDir, "victim.txt"), "precious-data");
    writeFileSync(
      join(victimDir, "victim.rdp"),
      "full address:s:victim.corp.example:3389\r\n",
    );
    writeFileSync(
      join(victimDir, "cleanup.json"),
      JSON.stringify({ target: "TERMSRV/victim.corp.example" }),
    );

    // Plant a regular file matching SESSION_ID_RE (non-directory).
    const fileEntry = join(tempRoot, "rdp-aaaa1111bbbb2222");
    writeFileSync(fileEntry, "not-a-directory");

    // Plant a symlink matching SESSION_ID_RE pointing to victimDir (POSIX).
    const symlinkEntry = join(tempRoot, "rdp-cccc3333dddd4444");
    if (process.platform !== "win32") {
      symlinkSync(victimDir, symlinkEntry);
    }

    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
    });

    const swept = await manager.sweepStale();
    expect(swept.cleanedSessions).toBe(0);
    expect(swept.deletedTargets).toBe(0);
    expect(swept.deletedFiles).toBe(0);
    expect(swept.errors.some((e) => e.includes("rdp-aaaa1111bbbb2222"))).toBe(
      true,
    );
    if (process.platform !== "win32") {
      expect(swept.errors.some((e) => e.includes("rdp-cccc3333dddd4444"))).toBe(
        true,
      );
    }

    // Victim files MUST remain completely untouched and no credential delete may run.
    expect(readFileSync(join(victimDir, "victim.txt"), "utf8")).toBe(
      "precious-data",
    );
    expect(existsSync(join(victimDir, "victim.rdp"))).toBe(true);
    expect(existsSync(join(victimDir, "cleanup.json"))).toBe(true);
    expect(fake.credOps).toHaveLength(0);

    // Symlinked tempRootDir must also be refused without traversing.
    if (process.platform !== "win32") {
      const rootLink = join(outer, "linked-root");
      symlinkSync(victimDir, rootLink);
      const linkMgr = new RdpSessionManager({
        tempRootDir: rootLink,
        platform: "win32",
        runner: fake.runner,
      });
      const rootRes = await linkMgr.sweepStale();
      expect(rootRes.cleanedSessions).toBe(0);
      expect(
        rootRes.errors.some((e) => e.includes("non-directory RDP temp root")),
      ).toBe(true);
      expect(readFileSync(join(victimDir, "victim.txt"), "utf8")).toBe(
        "precious-data",
      );
    }
  });

  test("kill() / disconnectAll('kill_switch') latches closed until releaseKillSwitch(), and close() aborts in-flight connect()", async () => {
    const tempRoot = trackedTempDir("rdp-kill-inflight-");
    let spawnedResolve!: () => void;
    let spawnedPromise = new Promise<void>((resolve) => {
      spawnedResolve = resolve;
    });

    const fake = createFakeRunner({
      onSpawn: () => {
        spawnedResolve();
      },
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 500,
    });

    // 1. Kill switch fires while connect() is inside waitLaunchGrace.
    const connect1 = manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    await spawnedPromise;
    await manager.disconnectAll("kill_switch");
    await expect(connect1).rejects.toMatchObject({ code: "ABORTED" });
    expect(fake.procs[0]?.killed).toBe(true);
    expect(manager.activeSessionCount).toBe(0);
    expect(manager.isKilled).toBe(true);
    expect(
      fake.credOps.filter(
        (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
      ),
    ).toHaveLength(1);

    // M6: kill switch stays latched closed — new connect() MUST be refused until explicitly released.
    await expect(
      manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Once explicitly re-authorized via releaseKillSwitch(), a new connect() can proceed.
    manager.releaseKillSwitch();
    expect(manager.isKilled).toBe(false);
    spawnedPromise = new Promise<void>((resolve) => {
      spawnedResolve = resolve;
    });
    const connect2 = manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    await spawnedPromise;

    // 2. close() fires while connect2 is inside waitLaunchGrace: must abort with STOPPED and await cleanup.
    await manager.close();
    await expect(connect2).rejects.toMatchObject({ code: "STOPPED" });
    expect(fake.procs[1]?.killed).toBe(true);
    expect(manager.activeSessionCount).toBe(0);
    expect(
      fake.credOps.filter(
        (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
      ),
    ).toHaveLength(2);

    // 3. close() firing during credential staging aborts with STOPPED without spawning mstsc.
    let stageStartedResolve!: () => void;
    const stageStarted = new Promise<void>((resolve) => {
      stageStartedResolve = resolve;
    });
    const base2 = createFakeRunner({
      onCredStage: (_t, _u, _p, signal) => {
        stageStartedResolve();
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      },
    });
    const mgr2 = new RdpSessionManager({
      tempRootDir: trackedTempDir("rdp-close-stage-"),
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: base2.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 50,
    });
    const connect3 = mgr2.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    await stageStarted;
    await mgr2.close();
    await expect(connect3).rejects.toMatchObject({ code: "STOPPED" });
    expect(base2.spawns).toHaveLength(0);
    expect(mgr2.activeSessionCount).toBe(0);
    expect(
      base2.credOps.some(
        (c) => c.op === "delete" && c.target === "TERMSRV/rdp.corp.example",
      ),
    ).toBe(true);
  });

  test("inFlightTargets stays locked until strictly AFTER credential delete completes in finally", async () => {
    const tempRoot = trackedTempDir("rdp-target-lock-");
    let deleteStartedResolve!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      deleteStartedResolve = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    let gateNextDelete = true;
    const base = createFakeRunner({
      onCredDelete: async () => {
        if (gateNextDelete) {
          gateNextDelete = false;
          deleteStartedResolve();
          await deleteGate;
        }
      },
    });

    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: base.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
    });

    const first = manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });

    // Wait until first connect() is in finally awaiting credential delete.
    await deleteStarted;

    // A concurrent launch to the SAME host MUST still fail with SESSION_CONFLICT.
    await expect(
      manager.connect({
        host: "rdp.corp.example",
        username: "other",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "SESSION_CONFLICT" });

    releaseDelete();
    await first;

    // Once credential delete and cleanup complete, a subsequent launch succeeds.
    const second = await manager.connect({
      host: "rdp.corp.example",
      username: "other",
      password: CANARY_SECRET,
    });
    expect(second.state).toBe("connected");
    await manager.close();
  });

  test("retains cleanup.json and sessionDir when credential delete fails so sweepStale() retries and eventually cleans up (AP3)", async () => {
    const tempRoot = trackedTempDir("rdp-retry-marker-");
    let failDelete = true;
    const base = createFakeRunner();
    const stager: CredentialStager = {
      stage: async (t, u, p, o) => base.runner.credentials!.stage(t, u, p, o),
      delete: async (t, o) => {
        await base.runner.credentials!.delete(t, o);
        return !failDelete;
      },
    };

    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: base.runner,
      credentialStager: stager,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-eeee1111ffff2222",
    });

    const session = await manager.connect({
      host: "rdp.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });

    const sessionDir = join(tempRoot, "rdp-eeee1111ffff2222");
    const rdpPath = join(sessionDir, "rdp-eeee1111ffff2222.rdp");
    const markerPath = join(sessionDir, "cleanup.json");

    // .rdp MUST be wiped, while cleanup.json + sessionDir MUST be retained.
    expect(existsSync(rdpPath)).toBe(false);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(sessionDir)).toBe(true);

    // Disconnect session so sweepStale() will process the retained marker.
    await manager.disconnect(session.sessionId);

    // Plant a leftover .rdp to verify sweepStale() wipes .rdp even when credential delete still fails.
    writeFileSync(rdpPath, "full address:s:rdp.corp.example:3389\r\n");

    const retryFail = await manager.sweepStale();
    expect(retryFail.deletedTargets).toBe(0);
    expect(retryFail.deletedFiles).toBe(1);
    expect(retryFail.cleanedSessions).toBe(0);
    expect(
      retryFail.errors.some((e) => e.includes("TERMSRV/rdp.corp.example")),
    ).toBe(true);
    expect(existsSync(rdpPath)).toBe(false);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(sessionDir)).toBe(true);

    // Once credential delete succeeds, sweepStale() cleans up marker and sessionDir.
    failDelete = false;
    const retryOk = await manager.sweepStale();
    expect(retryOk.deletedTargets).toBe(1);
    expect(retryOk.cleanedSessions).toBe(1);
    expect(retryOk.errors).toEqual([]);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test("connect() omits conflicting domain:s: in .rdp when username is already qualified and re-locks recreated tempRootDir", async () => {
    const tempRoot = join(trackedTempDir("rdp-qual-"), "root");
    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
    });

    await manager.connect({
      host: "rdp.corp.example",
      username: "CORP\\rpabot",
      domain: "CONFLICT",
      password: CANARY_SECRET,
    });
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain(
      "username:s:CORP\\rpabot\r\n",
    );
    expect(fake.spawns[0]?.rdpContentAtSpawn).not.toContain("domain:s:");

    // Remove tempRoot externally; next connect() must recreate and icacls-lock tempRoot again.
    rmSync(tempRoot, { recursive: true, force: true });
    const beforeRootLocks = fake.execs.filter(
      (e) => e.file.endsWith("\\icacls.exe") && e.args[0] === tempRoot,
    ).length;
    expect(beforeRootLocks).toBe(1);

    await manager.connect({
      host: "rdp2.corp.example",
      username: "rpabot@corp.example",
      domain: "CONFLICT",
      password: CANARY_SECRET,
    });
    expect(fake.spawns[1]?.rdpContentAtSpawn).not.toContain("domain:s:");
    const afterRootLocks = fake.execs.filter(
      (e) => e.file.endsWith("\\icacls.exe") && e.args[0] === tempRoot,
    ).length;
    expect(afterRootLocks).toBe(2);

    await manager.close();
  });
});

describe("Codex security audit hardening (BOFF-19434: H1, H2, M4, M5, M6, L7)", () => {
  test("H1: pre-connect DNS resolution verifies every resolved IPv4 and IPv6 address against classifyHost", async () => {
    // classifyHost handles IPv4, IPv6, zone IDs, and policy flags.
    expect(classifyHost("10.0.0.5")).toEqual({
      host: "10.0.0.5",
      isIpv6: false,
    });
    expect(classifyHost("2001:db8::1")).toEqual({
      host: "2001:db8::1",
      isIpv6: true,
    });
    expect(() => classifyHost("fe80::1%eth0")).toThrow(RdpError);
    expect(() => classifyHost("127.0.0.1")).toThrow(RdpError);
    expect(() => classifyHost("10.0.0.5", { allowPrivate: false })).toThrow(
      RdpError,
    );

    const validated = validateRdpHost("evil.corp.example");

    // Loopback IPv4, loopback IPv6, link-local, metadata, IPv4-mapped loopback, empty, and DNS error are all rejected.
    const badResolutions: Array<RdpDnsResolver> = [
      async () => [{ address: "127.0.0.1", family: 4 }],
      async () => [{ address: "::1", family: 6 }],
      async () => [{ address: "169.254.169.254", family: 4 }],
      async () => [{ address: "fe80::1%12", family: 6 }],
      async () => [{ address: "fd00:ec2::254", family: 6 }],
      async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
      // Mixed records: one valid + one forbidden MUST reject!
      async () => [
        { address: "203.0.113.10", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      async () => [],
      async () => {
        throw new Error("ENOTFOUND");
      },
    ];

    for (const resolver of badResolutions) {
      await expect(
        resolveAndValidateRdpHost(validated, { resolver }),
      ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    }

    // RFC1918 resolved IP rejected when allowPrivate is false.
    await expect(
      resolveAndValidateRdpHost(validated, {
        allowPrivate: false,
        resolver: async () => [{ address: "10.0.0.8", family: 4 }],
      }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });

    // Manager blocks connect before creating files or spawning mstsc when DNS resolves to loopback.
    const tempRoot = trackedTempDir("rdp-h1-dns-");
    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: async () => [
        { address: "203.0.113.5", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    await expect(
      manager.connect({
        host: "rebind.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(fake.spawns).toHaveLength(0);
    expect(fake.credOps).toHaveLength(0);
    expect(fake.execs).toHaveLength(0);
  });

  test("M4: pre-existing credential (CREDENTIAL_EXISTS) is never deleted in finally and passwordless marker is never written", async () => {
    const tempRoot = trackedTempDir("rdp-m4-exists-");
    const existsErr = Object.assign(new Error("already exists"), {
      code: "CREDENTIAL_EXISTS",
    });
    const fake = createFakeRunner({ credStageThrow: existsErr });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      generateSessionId: () => "rdp-4444555566667777",
    });

    await expect(
      manager.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "CREDENTIAL_FAILED" });

    // Crucial M4 invariant: delete MUST NOT be called for a pre-existing credential we did not own.
    expect(fake.credOps.filter((c) => c.op === "delete")).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-4444555566667777"))).toBe(false);
    expect(canonicalizeCmdkeyTarget("TERMSRV/RDP.CORP.EXAMPLE")).toBe(
      "TERMSRV/rdp.corp.example",
    );

    // Concurrent abort/kill firing while stage() reports CREDENTIAL_EXISTS MUST
    // STILL propagate CREDENTIAL_EXISTS first and NEVER delete the pre-existing entry.
    const abortController = new AbortController();
    const fakeRace = createFakeRunner({
      onCredStage: async () => {
        abortController.abort();
        throw existsErr;
      },
    });
    const raceManager = new RdpSessionManager({
      tempRootDir: trackedTempDir("rdp-m4-exists-abort-"),
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fakeRace.runner,
      dnsResolver: defaultTestDnsResolver,
      generateSessionId: () => "rdp-4444555566668888",
    });
    await expect(
      raceManager.connect(
        {
          host: "rdp.corp.example",
          username: "rpabot",
          password: CANARY_SECRET,
        },
        { signal: abortController.signal },
      ),
    ).rejects.toMatchObject({ code: "CREDENTIAL_FAILED" });
    expect(fakeRace.credOps.filter((c) => c.op === "delete")).toHaveLength(0);
  });

  test("M5: sweepStale aborts without touching files when root ACL validation fails and rejects hard links in session dir", async () => {
    const outer = trackedTempDir("rdp-m5-");
    const tempRoot = join(outer, "rdp-root");
    const staleDir = join(tempRoot, "rdp-777788889999aaaa");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      join(staleDir, "cleanup.json"),
      JSON.stringify({
        target: "TERMSRV/stale.corp.example",
        hasCredential: true,
      }),
    );
    writeFileSync(
      join(staleDir, "rdp-777788889999aaaa.rdp"),
      "full address:s:stale.corp.example:3389\r\n",
    );

    // 1. Root icacls failure MUST abort sweep BEFORE deleting credentials or files.
    const badAclRunner = createFakeRunner({ icaclsExitCode: 5 });
    const badAclMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: badAclRunner.runner,
    });
    const res1 = await badAclMgr.sweepStale();
    expect(res1.cleanedSessions).toBe(0);
    expect(res1.deletedTargets).toBe(0);
    expect(res1.deletedFiles).toBe(0);
    expect(res1.errors.some((e) => e.includes("ACL validation"))).toBe(true);
    expect(badAclRunner.credOps).toHaveLength(0);
    expect(existsSync(staleDir)).toBe(true);

    // 2. Hard-linked file inside stale session dir MUST be refused without modifying the out-of-tree target.
    if (process.platform !== "win32") {
      const victim = join(outer, "out-of-tree-secret.txt");
      writeFileSync(victim, "do-not-wipe");
      const hardlinkedRdp = join(staleDir, "hardlinked.rdp");
      linkSync(victim, hardlinkedRdp);

      const okRunner = createFakeRunner();
      const okMgr = new RdpSessionManager({
        tempRootDir: tempRoot,
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        runner: okRunner.runner,
      });
      const res2 = await okMgr.sweepStale();
      expect(res2.errors.some((e) => e.includes("hardlink"))).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("do-not-wipe");
      rmSync(hardlinkedRdp, { force: true });
    }
  });

  test("M6: late caller abort during awaited finally cleanup terminates mstsc, and unconfirmed termination retains tracking", async () => {
    // 1. Late caller abort during awaited credential delete in finally.
    const tempRoot = trackedTempDir("rdp-m6-late-abort-");
    const controller = new AbortController();
    const fake = createFakeRunner({
      onCredDelete: async () => {
        // Simulate caller aborting right while finally is awaiting credential cleanup.
        controller.abort();
      },
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-aaaa111122223333",
    });

    await expect(
      manager.connect(
        {
          host: "rdp.corp.example",
          username: "rpabot",
          password: CANARY_SECRET,
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });
    // mstsc MUST have been killed and session MUST NOT remain tracked.
    expect(fake.procs[0]?.killed).toBe(true);
    expect(manager.activeSessionCount).toBe(0);

    // 2. Unconfirmed termination retains session tracking and rejects disconnect().
    const unkillableRunner = createFakeRunner({
      onKillProcess: async () => {
        throw new Error("access denied");
      },
    });
    const origSpawn = unkillableRunner.runner.spawnDetachedClient;
    unkillableRunner.runner.spawnDetachedClient = (file, args, options) => {
      const real = origSpawn(file, args, options);
      return {
        pid: real.pid,
        exited: new Promise(() => {}),
        get hasExited() {
          return false;
        },
        kill() {
          /* refuses to terminate */
        },
      };
    };
    const mgr2 = new RdpSessionManager({
      tempRootDir: trackedTempDir("rdp-m6-unkillable-"),
      platform: "win32",
      runner: unkillableRunner.runner,
      dnsResolver: defaultTestDnsResolver,
      launchGraceMs: 5,
      terminateTimeoutMs: 20,
    });
    const session = await mgr2.connect({ host: "rdp.corp.example" });
    await expect(mgr2.disconnect(session.sessionId)).rejects.toMatchObject({
      code: "LAUNCH_FAILED",
    });
    // Tracking MUST be retained until termination is confirmed.
    expect(mgr2.activeSessionCount).toBe(1);
    expect(mgr2.getSession(session.sessionId)?.state).toBe("connected");
  });
});

describe("desk-windows plugin RDP wiring (P5-19e)", () => {
  test("runs startup sweep, registers desk-windows/rdp service, enforces rdp-allowed-hosts and latches kill switch on hotkey", async () => {
    const services: Array<{ plugin: string; name: string; service: unknown }> =
      [];
    const { host, providers } = fakeHost({
      [DESK_WINDOWS_CONFIG.rdpAllowedHosts]: "*.corp.example",
    });
    host.serviceRegistry = {
      ...host.serviceRegistry,
      registerService: (plugin, name, service) =>
        void services.push({ plugin, name, service }),
    };

    const { logger, lines } = recordingLogger();
    const prof = profile(logger);
    cleanupDirs.push(prof.dataDir);

    // Seed a stale RDP session dir before plugin startup to verify AP3 startup sweep.
    const staleDir = join(prof.dataDir, "rdp-sessions", "rdp-deadbeefcafebabe");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      join(staleDir, "cleanup.json"),
      JSON.stringify({
        target: "TERMSRV/crashed.corp.example",
        hasCredential: true,
      }),
    );
    writeFileSync(
      join(staleDir, "rdp-deadbeefcafebabe.rdp"),
      "full address:s:crashed.corp.example:3389\r\n",
    );

    const fake = createFakeRunner();
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter(),
      env: { SystemRoot: "C:\\Windows" },
      rdp: {
        runner: fake.runner,
        dnsResolver: defaultTestDnsResolver,
        launchGraceMs: 5,
      },
    })(prof);

    await plugin.onServerStart?.({}, host);

    // Startup sweep validated root ACL first and removed the stale session and its credential target.
    expect(existsSync(staleDir)).toBe(false);
    expect(
      fake.credOps.some(
        (c) => c.op === "delete" && c.target === "TERMSRV/crashed.corp.example",
      ),
    ).toBe(true);
    expect(
      lines.some((l) => l.message.includes("RDP startup sweep removed 1")),
    ).toBe(true);

    // Service registered without adding a second desk provider, and omits
    // `releaseKillSwitch()` so service callers cannot bypass desk authority.
    expect(providers).toHaveLength(1);
    const rdpService = services.find(
      (s) => s.plugin === "desk-windows" && s.name === "rdp",
    );
    expect(rdpService).toBeDefined();
    const desk = providers[0]!.provider as WindowsDeskBackend;
    const svc = rdpService?.service as Record<string, unknown>;
    expect(typeof svc["connect"]).toBe("function");
    expect(typeof svc["act"]).toBe("function");
    expect("releaseKillSwitch" in svc).toBe(false);

    // Config desk-windows.rdp-allowed-hosts is enforced.
    await expect(
      desk.rdp.connect({ host: "blocked.example" }),
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });

    const active = await desk.rdp.connect({
      host: "box1.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(desk.rdp.activeSessionCount).toBe(1);
    expect(active.state).toBe("connected");

    // Kill hotkey event disconnects active RDP sessions AND latches the kill switch closed (M6).
    const helper = await (
      desk as unknown as {
        ensureHelper(): Promise<{ request(op: string): Promise<unknown> }>;
      }
    ).ensureHelper();
    await helper.request("events");
    await new Promise((r) => setTimeout(r, 15));
    expect(desk.rdp.activeSessionCount).toBe(0);
    expect(desk.rdp.isKilled).toBe(true);

    // While kill switch is latched, new connects are refused.
    await expect(
      desk.rdp.connect({
        host: "box2.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // After explicit release, connect another session and verify plugin shutdown closes it.
    desk.rdp.releaseKillSwitch();
    await desk.rdp.connect({
      host: "box2.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(desk.rdp.activeSessionCount).toBe(1);

    // Plugin shutdown closes active RDP sessions.
    await plugin.onServerStop?.({ reason: "shutdown" });
    expect(desk.rdp.activeSessionCount).toBe(0);
  });

  test("WindowsDeskBackend wires native helper CredentialStager (cred_write/cred_delete over stdin JSON) by default (H2)", async () => {
    const { host, providers } = fakeHost();
    const prof = profile();
    cleanupDirs.push(prof.dataDir);
    // Runner intentionally omits `credentials` so WindowsDeskBackend's helper IPC stager is used.
    const fake = createFakeRunner({ omitCredentials: true });
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter(),
      env: { SystemRoot: "C:\\Windows" },
      rdp: {
        runner: fake.runner,
        dnsResolver: defaultTestDnsResolver,
        launchGraceMs: 5,
      },
    })(prof);

    await plugin.onServerStart?.({}, host);
    const desk = providers[0]!.provider as WindowsDeskBackend;
    const session = await desk.rdp.connect({
      host: "native-cred.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    expect(session.state).toBe("connected");
    // ZERO cmdkey.exe calls when native helper stager handles cred_write and cred_delete over stdin JSON.
    expect(
      fake.execs.filter((e) => e.file.endsWith("\\cmdkey.exe")),
    ).toHaveLength(0);
    await plugin.onServerStop?.({ reason: "shutdown" });

    // Also verify helper `exists: true` maps to CREDENTIAL_EXISTS and refuses to overwrite/delete.
    const { host: host2, providers: providers2 } = fakeHost();
    const prof2 = profile();
    cleanupDirs.push(prof2.dataDir);
    const fake2 = createFakeRunner({ omitCredentials: true });
    const plugin2 = createDeskWindowsPlugin({
      platform: "win32",
      start: fakeStarter("ready", [], { FAKE_CRED_EXISTS: "1" }),
      env: { SystemRoot: "C:\\Windows" },
      rdp: {
        runner: fake2.runner,
        dnsResolver: defaultTestDnsResolver,
        launchGraceMs: 5,
      },
    })(prof2);
    await plugin2.onServerStart?.({}, host2);
    const desk2 = providers2[0]!.provider as WindowsDeskBackend;
    await expect(
      desk2.rdp.connect({
        host: "existing-cred.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "CREDENTIAL_FAILED" });
    await plugin2.onServerStop?.({ reason: "shutdown" });
  });

  test("desk.close() during in-flight passworded rdp.connect() drains cred_delete over live helper before killing helper", async () => {
    const { host, providers } = fakeHost();
    const prof = profile();
    cleanupDirs.push(prof.dataDir);

    const helperOps: Array<{ op: string; target?: unknown }> = [];
    const baseStarter = fakeStarter();
    let spawnedResolve!: () => void;
    const spawnedPromise = new Promise<void>((resolve) => {
      spawnedResolve = resolve;
    });

    const fake = createFakeRunner({
      omitCredentials: true,
      onSpawn: () => {
        spawnedResolve();
      },
    });
    const sessionId = "rdp-1212121234343434";
    const plugin = createDeskWindowsPlugin({
      platform: "win32",
      start: async (opts) => {
        const helper = await baseStarter(opts);
        const origRequest = helper.request.bind(helper);
        helper.request = async (op, args, signal) => {
          helperOps.push({
            op,
            ...(args && "target" in args ? { target: args["target"] } : {}),
          });
          return origRequest(op, args, signal);
        };
        return helper;
      },
      env: { SystemRoot: "C:\\Windows" },
      rdp: {
        runner: fake.runner,
        dnsResolver: defaultTestDnsResolver,
        launchGraceMs: 500,
        generateSessionId: () => sessionId,
      },
    })(prof);

    await plugin.onServerStart?.({}, host);
    const desk = providers[0]!.provider as WindowsDeskBackend;

    const connectPromise = desk.rdp.connect({
      host: "shutdown-drain.corp.example",
      username: "rpabot",
      password: CANARY_SECRET,
    });
    await spawnedPromise;

    // Close the desk backend while connect() is still in waitLaunchGrace.
    // `close()` must drain `this.rdp.close()` BEFORE killing `this.helper` so
    // `cred_delete` succeeds over the live helper and cleans up sessionDir.
    // Attach the rejection handler before `close()` awaits confirmed helper
    // process exit so Bun does not treat the expected STOPPED rejection as
    // unhandled during teardown.
    const connectOutcome = connectPromise.then(
      () => null,
      (err: unknown) => err,
    );
    await desk.close();
    expect(await connectOutcome).toMatchObject({ code: "STOPPED" });

    expect(helperOps).toContainEqual({
      op: "cred_write",
      target: "TERMSRV/shutdown-drain.corp.example",
    });
    expect(helperOps).toContainEqual({
      op: "cred_delete",
      target: "TERMSRV/shutdown-drain.corp.example",
    });
    expect(existsSync(join(prof.dataDir, "rdp-sessions", sessionId))).toBe(
      false,
    );
    expect(desk.rdp.activeSessionCount).toBe(0);
    await plugin.onServerStop?.({ reason: "shutdown" });
  });
});
