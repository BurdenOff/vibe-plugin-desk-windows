import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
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
  createDeskWindowsPlugin,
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
  RdpError,
  type RdpFileSystem,
  type RdpProcessHandle,
  RdpSessionManager,
  rdpHostAllowed,
  redactSecrets,
  REMOTE_DESKTOP_UI_PACK,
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
  cmdkeyAddResult?: RdpCommandResult;
  cmdkeyAddThrow?: Error;
  cmdkeyDeleteResult?: RdpCommandResult;
  cmdkeyDeleteThrow?: Error;
  onSpawn?: (
    file: string,
    args: readonly string[],
    proc: FakeProcessController,
  ) => void;
  nextPid?: () => number;
}

function createFakeRunner(opts: FakeRunnerOptions = {}) {
  const execs: RecordedExec[] = [];
  const spawns: RecordedSpawn[] = [];
  const killedPids: number[] = [];
  const procs: FakeProcessController[] = [];
  let pidCounter = 5000;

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
        if (opts.cmdkeyAddThrow) throw opts.cmdkeyAddThrow;
        return (
          opts.cmdkeyAddResult ?? {
            exitCode: 0,
            stdout: "CMDKEY: Credential added successfully.\r\n",
            stderr: "",
          }
        );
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
    },
  };

  return { runner, execs, spawns, killedPids, procs };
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
    expect(parseRdpHostEntry("rdp.corp.example:99999")).toBeUndefined();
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
    expect(content).toContain("authentication level:i:2\r\n");
    expect(content).toContain("enablecredsspsupport:i:1\r\n");
    expect(content).toContain("redirectdrives:i:0\r\n");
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

    // Symlink protections (POSIX).
    if (process.platform !== "win32") {
      const targetFile = join(root, "victim.txt");
      writeFileSync(targetFile, "keep-me");
      const linkPath = join(sessionDir, "link.rdp");
      symlinkSync(targetFile, linkPath);

      expect(await defaultRdpFileSystem.readRegularFile(linkPath)).toBeNull();
      // secureDeleteFile must unlink the symlink without touching its target.
      expect(await defaultRdpFileSystem.secureDeleteFile(linkPath)).toBe(true);
      expect(existsSync(linkPath)).toBe(false);
      expect(readFileSync(targetFile, "utf8")).toBe("keep-me");

      const dirLink = join(root, "dir-link");
      symlinkSync(privDir, dirLink);
      await expect(
        defaultRdpFileSystem.ensurePrivateDir(dirLink),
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
  test("launches mstsc with ACL-locked .rdp + cmdkey argv and deletes both in finally on success", async () => {
    const tempRoot = trackedTempDir("rdp-mgr-");
    const fake = createFakeRunner();
    const { logger, lines } = recordingLogger();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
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

    // Verify exact argv invocations: whoami -> icacls (dir, marker, rdp) -> cmdkey add -> cmdkey delete.
    expect(fake.execs[0]?.file).toBe("C:\\Windows\\System32\\whoami.exe");
    expect(fake.execs[0]?.args).toEqual(["/user", "/fo", "csv", "/nh"]);

    const icaclsCalls = fake.execs.filter((e) =>
      e.file.endsWith("\\icacls.exe"),
    );
    expect(icaclsCalls).toHaveLength(3);
    expect(icaclsCalls[0]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:(OI)(CI)F`,
    ]);
    expect(icaclsCalls[1]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:F`,
    ]);
    expect(icaclsCalls[2]?.args.slice(1)).toEqual([
      "/inheritance:r",
      "/grant:r",
      `*${SAMPLE_SID}:F`,
    ]);

    const cmdkeyCalls = fake.execs.filter((e) =>
      e.file.endsWith("\\cmdkey.exe"),
    );
    expect(cmdkeyCalls).toHaveLength(2);
    expect(cmdkeyCalls[0]?.args).toEqual([
      "/generic:TERMSRV/rdp.corp.example",
      "/user:CORP\\rpabot",
      `/pass:${CANARY_SECRET}`,
    ]);
    expect(cmdkeyCalls[1]?.args).toEqual(["/delete:TERMSRV/rdp.corp.example"]);

    // Verify mstsc launch saw the hardened .rdp file without any password.
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]?.file).toBe("C:\\Windows\\System32\\mstsc.exe");
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain(
      "full address:s:rdp.corp.example:3389",
    );
    expect(fake.spawns[0]?.rdpContentAtSpawn).toContain("desktopwidth:i:1440");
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

  test("launches without password without invoking cmdkey and still deletes .rdp in finally", async () => {
    const tempRoot = trackedTempDir("rdp-nopw-");
    const fake = createFakeRunner();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-bbbbbbbbbbbbbbbb",
    });

    const session = await manager.connect({
      host: "10.1.2.3",
      username: "rpabot@corp.example",
    });
    expect(session.host).toBe("10.1.2.3");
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

  test("always deletes .rdp and calls cmdkey /delete on cmdkey failure, redacting password from error and logs", async () => {
    const tempRoot = trackedTempDir("rdp-cmdkey-fail-");
    const fake = createFakeRunner({
      cmdkeyAddResult: {
        exitCode: 1,
        stdout: "",
        stderr: `CMDKEY error staging /pass:${CANARY_SECRET} (value ${CANARY_SECRET})`,
      },
    });
    const { logger, lines } = recordingLogger();
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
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

    // finally MUST still call cmdkey /delete and delete the temp dir/.rdp file.
    const deleteCalls = fake.execs.filter(
      (e) =>
        e.file.endsWith("\\cmdkey.exe") &&
        e.args.includes("/delete:TERMSRV/rdp.corp.example"),
    );
    expect(deleteCalls).toHaveLength(1);
    expect(fake.spawns).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-cccccccccccccccc"))).toBe(false);
    expect(manager.activeSessionCount).toBe(0);
  });

  test("always deletes .rdp and calls cmdkey /delete when cmdkey throws", async () => {
    const tempRoot = trackedTempDir("rdp-cmdkey-throw-");
    const fake = createFakeRunner({
      cmdkeyAddThrow: new Error(`spawn failed /pass:${CANARY_SECRET}`),
    });
    const manager = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: fake.runner,
      launchGraceMs: 5,
      generateSessionId: () => "rdp-dddddddddddddddd",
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
    expect(
      fake.execs.some(
        (e) =>
          e.file.endsWith("\\cmdkey.exe") &&
          e.args.includes("/delete:TERMSRV/rdp.corp.example"),
      ),
    ).toBe(true);
    expect(existsSync(join(tempRoot, "rdp-dddddddddddddddd"))).toBe(false);
  });

  test("always cleans up .rdp and cmdkey when mstsc exits immediately during startup", async () => {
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
      fake.execs.some(
        (e) =>
          e.file.endsWith("\\cmdkey.exe") &&
          e.args.includes("/delete:TERMSRV/rdp.corp.example"),
      ),
    ).toBe(true);
    expect(existsSync(join(tempRoot, "rdp-eeeeeeeeeeeeeeee"))).toBe(false);
    expect(manager.activeSessionCount).toBe(0);
  });

  test("kills mstsc and completes cmdkey /delete without aborted signal when launch is aborted", async () => {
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
    const deleteExec = fake.execs.find(
      (e) =>
        e.file.endsWith("\\cmdkey.exe") &&
        e.args.includes("/delete:TERMSRV/rdp.corp.example"),
    );
    expect(deleteExec).toBeDefined();
    // Cleanup must NOT inherit the aborted caller signal.
    expect(deleteExec?.hadSignal).toBe(false);
    expect(existsSync(join(tempRoot, "rdp-ffffffffffffffff"))).toBe(false);
  });

  test("fails closed on whoami or icacls failure and cleans up partial temp folder without touching cmdkey", async () => {
    const tempRoot = trackedTempDir("rdp-acl-fail-");
    const badWhoami = createFakeRunner({ whoamiExitCode: 1 });
    const manager1 = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: badWhoami.runner,
      generateSessionId: () => "rdp-1010101010101010",
    });

    await expect(
      manager1.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });
    expect(
      badWhoami.execs.filter((e) => e.file.endsWith("\\cmdkey.exe")),
    ).toHaveLength(0);
    expect(existsSync(join(tempRoot, "rdp-1010101010101010"))).toBe(false);

    const badIcacls = createFakeRunner({ icaclsExitCode: 5 });
    const manager2 = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: badIcacls.runner,
      generateSessionId: () => "rdp-2020202020202020",
    });

    await expect(
      manager2.connect({
        host: "rdp.corp.example",
        username: "rpabot",
        password: CANARY_SECRET,
      }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });
    expect(
      badIcacls.execs.filter((e) => e.file.endsWith("\\cmdkey.exe")),
    ).toHaveLength(0);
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
    // Simulate crashed session 1 with valid cleanup marker and .rdp file.
    const stale1 = join(tempRoot, "rdp-1111222233334444");
    mkdirSync(stale1, { recursive: true });
    writeFileSync(
      join(stale1, "cleanup.json"),
      JSON.stringify({
        sessionId: "rdp-1111222233334444",
        target: "TERMSRV/stale.corp.example",
        createdAt: "2026-12-07T00:00:00.000Z",
      }),
    );
    writeFileSync(
      join(stale1, "rdp-1111222233334444.rdp"),
      "full address:s:stale.corp.example:3389\r\n",
    );

    // Simulate crashed session 2 with corrupt cleanup marker (must still wipe .rdp and report warning).
    const stale2 = join(tempRoot, "rdp-5555666677778888");
    mkdirSync(stale2, { recursive: true });
    writeFileSync(join(stale2, "cleanup.json"), "{not-json");
    writeFileSync(
      join(stale2, "rdp-5555666677778888.rdp"),
      "full address:s:other.corp.example:3389\r\n",
    );

    // Simulate crashed session 3 with unsafe/tampered target in marker (must NOT invoke cmdkey on it!).
    const stale3 = join(tempRoot, "rdp-9999aaaabbbbcccc");
    mkdirSync(stale3, { recursive: true });
    writeFileSync(
      join(stale3, "cleanup.json"),
      JSON.stringify({ target: "TERMSRV/bad;calc" }),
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
    expect(swept.cleanedSessions).toBe(3);
    expect(swept.deletedTargets).toBe(1);
    expect(swept.deletedFiles).toBe(2);
    expect(swept.errors).toHaveLength(1);
    expect(existsSync(stale1)).toBe(false);
    expect(existsSync(stale2)).toBe(false);
    expect(existsSync(stale3)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);

    const deleteCalls = fake.execs.filter((e) =>
      e.file.endsWith("\\cmdkey.exe"),
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.args).toEqual([
      "/delete:TERMSRV/stale.corp.example",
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
      runner: createFakeRunner({ whoamiThrow: new Error("whoami crashed") })
        .runner,
    });
    await expect(
      whoamiThrowMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });

    const noSidMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      runner: createFakeRunner({ whoamiOutput: "invalid-csv-line\r\n" }).runner,
    });
    await expect(
      noSidMgr.connect({ host: "rdp.corp.example" }),
    ).rejects.toMatchObject({ code: "ACL_FAILED" });

    const icaclsThrowMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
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

    // Cleanup warnings in finally (cmdkey /delete non-zero, secureDeleteFile & removeDir throws)
    // must log redacted warnings without breaking connect() or leaking password.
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
      cmdkeyDeleteResult: {
        exitCode: 1,
        stdout: "",
        stderr: `not found ${CANARY_SECRET}`,
      },
    });
    const warnMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runner: warnRunner.runner,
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
    expect(logBlob).toContain("cmdkey /delete");
    expect(logBlob).toContain("failed to securely delete temporary .rdp file");
    expect(logBlob).toContain("failed to remove RDP temp session directory");

    // Also verify cmdkey /delete throw is caught and logged safely, and sweepStale collects fs errors.
    const staleDir = join(tempRoot, "rdp-fedcba0987654321");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      join(staleDir, "cleanup.json"),
      JSON.stringify({ target: "TERMSRV/throw.corp.example" }),
    );
    writeFileSync(
      join(staleDir, "rdp-fedcba0987654321.rdp"),
      "full address:s:throw.corp.example:3389\r\n",
    );
    const sweepErrMgr = new RdpSessionManager({
      tempRootDir: tempRoot,
      platform: "win32",
      runner: createFakeRunner({
        cmdkeyDeleteThrow: new Error("cmdkey delete boom"),
      }).runner,
      fs: flakyFs,
      logger: wrapLogger,
    });
    const sweepRes = await sweepErrMgr.sweepStale();
    expect(sweepRes.deletedTargets).toBe(0);
    expect(sweepRes.errors.length).toBeGreaterThanOrEqual(2);

    // Disconnect when process handle refuses to exit immediately triggers killProcess().
    const stubbornRunner = createFakeRunner();
    const origSpawn = stubbornRunner.runner.spawnDetachedClient;
    stubbornRunner.runner.spawnDetachedClient = (file, args, options) => {
      const real = origSpawn(file, args, options);
      return {
        pid: real.pid,
        exited: real.exited,
        get hasExited() {
          return false;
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
      launchGraceMs: 5,
    });
    const s = await stubbornMgr.connect({ host: "rdp.corp.example" });
    await stubbornMgr.disconnect(s.sessionId, "force");
    expect(stubbornRunner.killedPids).toEqual([s.pid!]);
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
});

describe("desk-windows plugin RDP wiring (P5-19e)", () => {
  test("runs startup sweep, registers desk-windows/rdp service, enforces rdp-allowed-hosts and closes sessions on kill/stop", async () => {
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
      JSON.stringify({ target: "TERMSRV/crashed.corp.example" }),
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
        launchGraceMs: 5,
      },
    })(prof);

    await plugin.onServerStart?.({}, host);

    // Startup sweep removed the stale session and its cmdkey target.
    expect(existsSync(staleDir)).toBe(false);
    expect(
      fake.execs.some(
        (e) =>
          e.file.endsWith("\\cmdkey.exe") &&
          e.args.includes("/delete:TERMSRV/crashed.corp.example"),
      ),
    ).toBe(true);
    expect(
      lines.some((l) => l.message.includes("RDP startup sweep removed 1")),
    ).toBe(true);

    // Service registered without adding a second desk provider.
    expect(providers).toHaveLength(1);
    const rdpService = services.find(
      (s) => s.plugin === "desk-windows" && s.name === "rdp",
    );
    expect(rdpService).toBeDefined();
    const desk = providers[0]!.provider as WindowsDeskBackend;
    expect(rdpService?.service).toBe(desk.rdp);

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

    // Kill hotkey event disconnects active RDP sessions immediately.
    const helper = await (
      desk as unknown as {
        ensureHelper(): Promise<{ request(op: string): Promise<unknown> }>;
      }
    ).ensureHelper();
    await helper.request("events");
    await new Promise((r) => setTimeout(r, 15));
    expect(desk.rdp.activeSessionCount).toBe(0);

    // Connect another session and verify plugin shutdown also closes it.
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
});
