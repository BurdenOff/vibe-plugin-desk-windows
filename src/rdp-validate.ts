/**
 * Strict validation, host allow-list / SSRF checks, hardened `.rdp` file
 * generation and secret redaction for the Windows Remote Desktop pack
 * (P5-19e; phase 5 threat review AP3).
 *
 * Security invariants enforced here:
 * - No control characters (CR, LF, NUL, C0/C1, Unicode line breaks or bidi
 *   overrides) in any host, username, domain or `.rdp` directive.
 * - No shell metacharacters, path traversal (`..`, `/`, `\`) or leading CLI
 *   switch characters (`-`, `/`) in hosts, domains or usernames.
 * - Ambiguous numeric IP forms (octal `0177.0.0.1`, hex `0x7f000001`,
 *   shorthand `127.1`, bare integer `2130706433`) are refused.
 * - Cloud metadata, link-local, unspecified, multicast, reserved and
 *   IPv4-mapped IPv6 equivalents are always refused; loopback is refused by
 *   default; private RFC1918/ULA/CGNAT ranges can also be blocked via policy.
 * - `.rdp` files never contain a password directive, disable drive/clipboard/
 *   device redirection and bitmap persistence, and require NLA/CredSSP server
 *   authentication (`authentication level:i:1`, `enablecredsspsupport:i:1`).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Machine-readable error codes for the Remote Desktop pack. */
export const RDP_ERROR_CODES = [
  "INVALID_INPUT",
  "HOST_NOT_ALLOWED",
  "SESSION_NOT_FOUND",
  "SESSION_CONFLICT",
  "LAUNCH_FAILED",
  "ACL_FAILED",
  "CREDENTIAL_FAILED",
  "ABORTED",
  "NOT_WINDOWS",
  "STOPPED",
] as const;

export type RdpErrorCode = (typeof RDP_ERROR_CODES)[number];

/** Typed error raised by the RDP pack; messages are always secret-redacted. */
export class RdpError extends Error {
  readonly code: RdpErrorCode;

  constructor(code: RdpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RdpError";
    this.code = code;
  }
}

export const RDP_DEFAULTS = {
  port: 3389,
  width: 1280,
  height: 720,
  minWidth: 640,
  maxWidth: 7680,
  minHeight: 480,
  maxHeight: 4320,
  maxHostLength: 253,
  maxUsernameLength: 256,
  maxDomainLength: 253,
  maxPasswordLength: 1024,
} as const;

/** Host target passed to allow-list and policy hooks. */
export interface RdpHostTarget {
  host: string;
  port: number;
}

/** Policy or owner host check: return true to allow the connection. */
export type RdpHostCheck = (
  target: RdpHostTarget,
) => boolean | Promise<boolean>;

export interface RdpHostValidationOptions {
  /** Allow loopback addresses (`127.0.0.0/8`, `::1`, `localhost`). Default: false. */
  allowLoopback?: boolean;
  /** Allow RFC1918 / ULA / CGNAT private addresses. Default: true for enterprise LAN RDP. */
  allowPrivate?: boolean;
}

export interface ValidatedRdpHost {
  /** Canonical lower-case host (unbracketed for IPv6). */
  host: string;
  /** True when `host` is an IPv6 literal. */
  isIpv6: boolean;
}

/** One resolved IP address returned by DNS lookup. */
export interface RdpResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Injectable DNS resolver for pre-connect host verification (H1 / BOFF-19434). */
export type RdpDnsResolver = (
  host: string,
) => Promise<readonly RdpResolvedAddress[]>;

/** Default DNS resolver using `dns.lookup(host, { all: true })`. */
export const defaultRdpDnsResolver: RdpDnsResolver = async (
  host: string,
): Promise<readonly RdpResolvedAddress[]> => {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
};

/** True when `value` contains any control, line-break or invisible bidi/format character. */
export function hasUnsafeControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

/** Shell metacharacters that must never appear in RDP host/user/domain fields. */
const SHELL_META_RE = /[;&|$`(){}<>!"'*?~#%^=,\s]/;

/** RFC 1123 hostname label (no leading or trailing hyphen). */
const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** Canonical IPv4 dotted quad with no leading zeros on multi-digit octets. */
const CANONICAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

/** Numeric/hex/octal-looking label used to catch ambiguous IPv4 encodings. */
const NUMERIC_OR_HEX_LABEL_RE = /^(?:0x[0-9a-f]+|\d+)$/i;

/** Always-blocked cloud metadata hostnames. */
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.internal",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function parseCanonicalIpv4(
  host: string,
): [number, number, number, number] | null {
  if (!CANONICAL_IPV4_RE.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function checkIpv4Policy(
  octets: [number, number, number, number],
  options: RdpHostValidationOptions,
): void {
  const [a, b] = octets;
  // Unspecified / "this network" (0.0.0.0/8)
  if (a === 0) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be an unspecified address",
    );
  }
  // Link-local & cloud metadata (169.254.0.0/16)
  if (a === 169 && b === 254) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a link-local or cloud metadata address",
    );
  }
  // Multicast (224.0.0.0/4) and reserved / broadcast (240.0.0.0/4)
  if (a >= 224) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a multicast, broadcast or reserved address",
    );
  }
  // Loopback (127.0.0.0/8)
  if (a === 127) {
    if (options.allowLoopback !== true) {
      throw new RdpError(
        "HOST_NOT_ALLOWED",
        "RDP host cannot be a loopback address",
      );
    }
    return;
  }
  // Private RFC1918 (10/8, 172.16/12, 192.168/16) and CGNAT (100.64/10)
  const isPrivate =
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
  if (isPrivate && options.allowPrivate === false) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a private network address",
    );
  }
}

/** Expand a valid IPv6 literal (with optional embedded IPv4 tail) into 8 16-bit groups. */
function expandIpv6(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Embedded IPv4 is only valid as the final token.
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseCanonicalIpv4(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function checkIpv6Policy(raw: string, options: RdpHostValidationOptions): void {
  const groups = expandIpv6(raw);
  if (!groups) {
    throw new RdpError("INVALID_INPUT", "RDP host is not a valid IPv6 address");
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Unspecified (::)
  if (groups.every((g) => g === 0)) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be an unspecified address",
    );
  }
  // Loopback (::1)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 1
  ) {
    if (options.allowLoopback !== true) {
      throw new RdpError(
        "HOST_NOT_ALLOWED",
        "RDP host cannot be a loopback address",
      );
    }
    return;
  }
  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96),
  // SIIT IPv4-translated (::ffff:0:0:0/96), or well-known NAT64 (64:ff9b::/96)
  const isIpv4Mapped =
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0));
  const isNat64 =
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0;
  if (isIpv4Mapped || isNat64) {
    const octets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    checkIpv4Policy(octets, options);
    return;
  }
  // Local-use NAT64 (64:ff9b:1::/48, RFC 8215 — variable embedded IPv4 offset)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a local-use NAT64 address",
    );
  }
  // 6to4 transitional addresses (2002::/16, RFC 3056 / deprecated by RFC 7526)
  if (g0 === 0x2002) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a 6to4 transitional address",
    );
  }
  // Link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a link-local address",
    );
  }
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a multicast address",
    );
  }
  // AWS IMDSv2 IPv6 endpoint (fd00:ec2::254)
  if (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0x0254
  ) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a cloud metadata address",
    );
  }
  // Unique Local Address (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00 && options.allowPrivate === false) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a private network address",
    );
  }
}

/**
 * Validate and normalize an RDP target host. Refuses control characters,
 * whitespace, shell metacharacters, path traversal, CLI switch prefixes,
 * ambiguous IP syntax, metadata/link-local/unspecified/multicast addresses,
 * and (by default) loopback addresses.
 */
export function validateRdpHost(
  raw: unknown,
  options: RdpHostValidationOptions = {},
): ValidatedRdpHost {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new RdpError("INVALID_INPUT", "RDP host is required");
  }
  if (raw.length > RDP_DEFAULTS.maxHostLength) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP host must be at most ${RDP_DEFAULTS.maxHostLength} characters`,
    );
  }
  if (hasUnsafeControlChars(raw) || SHELL_META_RE.test(raw)) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP host contains forbidden control, whitespace or shell characters",
    );
  }
  if (
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    raw.includes("@") ||
    raw.startsWith("-") ||
    raw.startsWith(".") ||
    raw.endsWith(".")
  ) {
    throw new RdpError("INVALID_INPUT", "RDP host contains forbidden syntax");
  }

  // IPv6 literal (unbracketed, no zone identifier)
  if (raw.includes(":")) {
    if (raw.includes("[") || raw.includes("]") || isIP(raw) !== 6) {
      throw new RdpError(
        "INVALID_INPUT",
        "RDP host is not a valid hostname or IP address",
      );
    }
    checkIpv6Policy(raw, options);
    return { host: raw.toLowerCase(), isIpv6: true };
  }

  const lower = raw.toLowerCase();
  const labels = lower.split(".");

  // Catch canonical IPv4 and reject ambiguous octal/hex/decimal/shorthand IPv4 forms.
  if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) {
    const octets = parseCanonicalIpv4(lower);
    if (!octets) {
      throw new RdpError(
        "INVALID_INPUT",
        "RDP host must use canonical dotted-quad IPv4 syntax without leading zeros",
      );
    }
    checkIpv4Policy(octets, options);
    return { host: lower, isIpv6: false };
  }

  // Hostname: validate RFC 1123 labels; reject purely numeric TLD.
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) {
    throw new RdpError("INVALID_INPUT", "RDP host is not a valid hostname");
  }
  if (/^\d+$/.test(labels[labels.length - 1]!)) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP host cannot end with a numeric top-level label",
    );
  }

  if (BLOCKED_METADATA_HOSTS.has(lower)) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host cannot be a cloud metadata hostname",
    );
  }
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "localhost.localdomain" ||
    lower.endsWith(".localhost.localdomain")
  ) {
    if (options.allowLoopback !== true) {
      throw new RdpError("HOST_NOT_ALLOWED", "RDP host cannot be localhost");
    }
  }

  return { host: lower, isIpv6: false };
}

/**
 * Classify a literal IPv4/IPv6 address (including resolved DNS answers with
 * optional IPv6 zone suffixes like `fe80::1%12`) or hostname against the RDP
 * host policy. Rejects forbidden ranges with `HOST_NOT_ALLOWED`.
 */
export function classifyHost(
  raw: string,
  options: RdpHostValidationOptions = {},
): ValidatedRdpHost {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      "RDP host resolved to an empty address",
    );
  }
  const stripped = raw.includes("%") ? raw.slice(0, raw.indexOf("%")) : raw;
  if (stripped.includes(":")) {
    if (
      stripped.includes("[") ||
      stripped.includes("]") ||
      isIP(stripped) !== 6
    ) {
      throw new RdpError(
        "HOST_NOT_ALLOWED",
        "RDP host resolved to an invalid IPv6 address",
      );
    }
    checkIpv6Policy(stripped, options);
    return { host: stripped.toLowerCase(), isIpv6: true };
  }
  const lower = stripped.toLowerCase();
  const octets = parseCanonicalIpv4(lower);
  if (octets) {
    checkIpv4Policy(octets, options);
    return { host: lower, isIpv6: false };
  }
  return validateRdpHost(raw, options);
}

/**
 * Resolve a validated RDP hostname via DNS (`all: true`) and verify EVERY
 * returned IPv4/IPv6 address against {@link classifyHost} before launching
 * `mstsc.exe` (H1 / BOFF-19434). Literal IP addresses bypass DNS and are
 * returned directly after policy validation.
 */
export async function resolveAndValidateRdpHost(
  validated: ValidatedRdpHost,
  options: RdpHostValidationOptions & { resolver?: RdpDnsResolver } = {},
): Promise<readonly RdpResolvedAddress[]> {
  if (isIP(validated.host) !== 0) {
    classifyHost(validated.host, options);
    return [{ address: validated.host, family: validated.isIpv6 ? 6 : 4 }];
  }
  const resolver = options.resolver ?? defaultRdpDnsResolver;
  let records: readonly RdpResolvedAddress[];
  try {
    records = await resolver(validated.host);
  } catch {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      `RDP host '${validated.host}' could not be resolved`,
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new RdpError(
      "HOST_NOT_ALLOWED",
      `RDP host '${validated.host}' resolved to no addresses`,
    );
  }
  const verified: RdpResolvedAddress[] = [];
  for (const record of records) {
    const rawAddr = typeof record?.address === "string" ? record.address : "";
    const withoutZone = rawAddr.includes("%")
      ? rawAddr.slice(0, rawAddr.indexOf("%"))
      : rawAddr;
    if (isIP(withoutZone) === 0) {
      throw new RdpError(
        "HOST_NOT_ALLOWED",
        `RDP host '${validated.host}' resolved to a non-IP address`,
      );
    }
    const classified = classifyHost(rawAddr, options);
    verified.push({
      address: classified.host,
      family: classified.isIpv6 ? 6 : 4,
    });
  }
  return verified;
}

/** Validate an RDP port (default 3389, integer in 1..65535). */
export function validateRdpPort(port: unknown): number {
  if (port === undefined) return RDP_DEFAULTS.port;
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP port must be an integer between 1 and 65535",
    );
  }
  return port;
}

const PLAIN_USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UPN_USER_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const DOWNLEVEL_USER_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\\[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DOMAIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;

/**
 * Validate an RDP username (`user`, `DOMAIN\user`, or `user@domain.tld`).
 * Refuses control characters, CRLF, shell metacharacters, path traversal and
 * leading CLI switch characters.
 */
export function validateRdpUsername(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP username must be a non-empty string",
    );
  }
  if (raw.length > RDP_DEFAULTS.maxUsernameLength) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP username must be at most ${RDP_DEFAULTS.maxUsernameLength} characters`,
    );
  }
  if (hasUnsafeControlChars(raw) || SHELL_META_RE.test(raw)) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP username contains forbidden control, whitespace or shell characters",
    );
  }
  if (raw.includes("..") || raw.includes("/") || raw.startsWith("-")) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP username contains forbidden path or switch syntax",
    );
  }
  if (
    !PLAIN_USER_RE.test(raw) &&
    !UPN_USER_RE.test(raw) &&
    !DOWNLEVEL_USER_RE.test(raw)
  ) {
    throw new RdpError("INVALID_INPUT", "RDP username format is invalid");
  }
  return raw;
}

/** Validate an optional Windows domain name. */
export function validateRdpDomain(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP domain must be a non-empty string when provided",
    );
  }
  if (raw.length > RDP_DEFAULTS.maxDomainLength) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP domain must be at most ${RDP_DEFAULTS.maxDomainLength} characters`,
    );
  }
  if (
    hasUnsafeControlChars(raw) ||
    SHELL_META_RE.test(raw) ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.startsWith("-") ||
    !DOMAIN_RE.test(raw)
  ) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP domain contains forbidden characters",
    );
  }
  return raw;
}

/**
 * Validate an RDP password without restricting legitimate punctuation.
 * Refuses empty values, NUL/CR/LF bytes and oversized secrets; never echoes
 * the secret in any error message.
 */
export function validateRdpPassword(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP password must be a non-empty string when provided",
    );
  }
  if (raw.length > RDP_DEFAULTS.maxPasswordLength) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP password must be at most ${RDP_DEFAULTS.maxPasswordLength} characters`,
    );
  }
  if (raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    throw new RdpError(
      "INVALID_INPUT",
      "RDP password cannot contain NUL or newline characters",
    );
  }
  return raw;
}

/** Validate optional desktop dimensions (default 1280x720). */
export function validateRdpDimensions(
  width: unknown,
  height: unknown,
): { width: number; height: number } {
  const w = width === undefined ? RDP_DEFAULTS.width : width;
  const h = height === undefined ? RDP_DEFAULTS.height : height;
  if (
    typeof w !== "number" ||
    !Number.isInteger(w) ||
    w < RDP_DEFAULTS.minWidth ||
    w > RDP_DEFAULTS.maxWidth
  ) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP width must be an integer between ${RDP_DEFAULTS.minWidth} and ${RDP_DEFAULTS.maxWidth}`,
    );
  }
  if (
    typeof h !== "number" ||
    !Number.isInteger(h) ||
    h < RDP_DEFAULTS.minHeight ||
    h > RDP_DEFAULTS.maxHeight
  ) {
    throw new RdpError(
      "INVALID_INPUT",
      `RDP height must be an integer between ${RDP_DEFAULTS.minHeight} and ${RDP_DEFAULTS.maxHeight}`,
    );
  }
  return { width: w, height: h };
}

/** Parsed entry in `desk-windows.rdp-allowed-hosts`. */
export interface RdpAllowedHostEntry {
  host: string;
  wildcard: boolean;
  port?: number;
}

function normaliseAllowEntryHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[(.*)\]$/, "$1");
}

/** Parse one allow-list entry (`host`, `host:port`, `*.domain[:port]`, `[ipv6][:port]`). */
export function parseRdpHostEntry(
  raw: string,
): RdpAllowedHostEntry | undefined {
  const text = raw.trim();
  if (text.length === 0 || text.length > 260 || hasUnsafeControlChars(text)) {
    return undefined;
  }
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(text);
  let host: string;
  let portText: string | undefined;
  if (bracketed) {
    host = bracketed[1] ?? "";
    portText = bracketed[2];
    if (isIP(host) !== 6) return undefined;
  } else if (text.includes("[") || text.includes("]")) {
    return undefined;
  } else if ((text.match(/:/g) ?? []).length === 1) {
    [host = "", portText] = text.split(":");
  } else {
    host = text;
  }

  const wildcard = host.startsWith("*.");
  const candidate = normaliseAllowEntryHost(wildcard ? host.slice(2) : host);
  if (wildcard) {
    // Wildcards are only meaningful for multi-label domain names, not IPs or TLDs.
    if (isIP(candidate) !== 0 || candidate.includes(":")) return undefined;
    const labels = candidate.split(".");
    if (labels.length < 2 || labels.some((l) => !HOST_LABEL_RE.test(l))) {
      return undefined;
    }
  } else if (isIP(candidate) === 0) {
    const labels = candidate.split(".");
    if (labels.length === 0 || labels.some((l) => !HOST_LABEL_RE.test(l))) {
      return undefined;
    }
  }

  if (portText !== undefined) {
    if (!/^[0-9]+$/.test(portText)) return undefined;
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    return { host: candidate, wildcard, port };
  }
  return { host: candidate, wildcard };
}

/** Parse comma-separated `desk-windows.rdp-allowed-hosts`. Invalid entries are dropped. */
export function parseRdpAllowedHosts(
  value: string | undefined,
): RdpAllowedHostEntry[] {
  return (value ?? "")
    .split(",")
    .map((raw) => parseRdpHostEntry(raw))
    .filter((entry): entry is RdpAllowedHostEntry => entry !== undefined);
}

/** Whether `target` matches any entry in `entries`. */
export function rdpHostAllowed(
  entries: readonly RdpAllowedHostEntry[],
  target: RdpHostTarget,
): boolean {
  const host = normaliseAllowEntryHost(target.host);
  return entries.some((entry) => {
    if (entry.port !== undefined && entry.port !== target.port) return false;
    return entry.wildcard
      ? host.endsWith(`.${entry.host}`)
      : host === entry.host;
  });
}

/**
 * Build a local host allow-list check from `desk-windows.rdp-allowed-hosts`.
 * Returns `undefined` when unset/blank; when set with only invalid entries it
 * fails closed (refuses every host).
 */
export function ownerRdpHostCheck(
  value: string | undefined,
): RdpHostCheck | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const entries = parseRdpAllowedHosts(value);
  return (target) => rdpHostAllowed(entries, target);
}

/** Parameters used to render a hardened `.rdp` file (never includes a password). */
export interface RdpFileSpec {
  host: string;
  isIpv6: boolean;
  port: number;
  username?: string;
  domain?: string;
  hasPassword: boolean;
  width: number;
  height: number;
  fullscreen: boolean;
}

const RDP_LINE_RE = /^[a-z0-9 ]+:[is]:[^\r\n\0]*$/i;

/**
 * Build a hardened `.rdp` file payload. Never writes any password directive,
 * enforces NLA/CredSSP server authentication, disables local resource
 * redirection, and asserts every emitted line is directive-injection-free.
 */
export function buildRdpFileContent(spec: RdpFileSpec): string {
  const addressHost = spec.isIpv6 ? `[${spec.host}]` : spec.host;
  const fullAddress = `${addressHost}:${spec.port}`;

  const lines: string[] = [
    `full address:s:${fullAddress}`,
    `prompt for credentials:i:${spec.hasPassword ? 0 : 1}`,
    "authentication level:i:1",
    "enablecredsspsupport:i:1",
    "negotiate security layer:i:1",
    "gatewayusagemethod:i:0",
    "gatewayprofileusagemethod:i:1",
    `screen mode id:i:${spec.fullscreen ? 2 : 1}`,
    `desktopwidth:i:${spec.width}`,
    `desktopheight:i:${spec.height}`,
    "redirectclipboard:i:0",
    "redirectprinters:i:0",
    "redirectcomports:i:0",
    "redirectsmartcards:i:0",
    "redirectwebauthn:i:0",
    "redirectdrives:i:0",
    "drivestoredirect:s:",
    "devicestoredirect:s:",
    "audiomode:i:2",
    "audiocapturemode:i:0",
    "autoreconnection enabled:i:0",
    "compression:i:1",
    "bitmapcachepersistenable:i:0",
  ];

  const hasQualifiedUsername =
    spec.username !== undefined &&
    (spec.username.includes("\\") || spec.username.includes("@"));
  if (spec.username !== undefined) {
    lines.splice(1, 0, `username:s:${spec.username}`);
  }
  if (spec.domain !== undefined && !hasQualifiedUsername) {
    lines.splice(
      spec.username !== undefined ? 2 : 1,
      0,
      `domain:s:${spec.domain}`,
    );
  }

  // Defense-in-depth invariant: no line may carry CR/LF/NUL, unexpected syntax,
  // or any password directive.
  for (const line of lines) {
    if (
      !RDP_LINE_RE.test(line) ||
      hasUnsafeControlChars(line) ||
      /^password\b/i.test(line)
    ) {
      throw new RdpError(
        "INVALID_INPUT",
        "Refused to emit unsafe directive in temporary RDP file",
      );
    }
  }

  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Format the `cmdkey` target name for a validated RDP host.
 * `mstsc.exe` reads `TERMSRV/<host>` from Windows Credential Manager.
 */
export function formatCmdkeyTarget(host: string): string {
  if (
    host.length === 0 ||
    hasUnsafeControlChars(host) ||
    SHELL_META_RE.test(host) ||
    host.includes("/") ||
    host.includes("\\") ||
    host.includes("..")
  ) {
    throw new RdpError(
      "INVALID_INPUT",
      "Cannot build cmdkey target for invalid host",
    );
  }
  return `TERMSRV/${host}`;
}

/** Validate a persisted `TERMSRV/<host>` cleanup target before passing it to `cmdkey /delete`. */
export function isSafeCmdkeyTarget(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("TERMSRV/")) return false;
  const host = value.slice("TERMSRV/".length);
  if (
    host.length === 0 ||
    host.length > RDP_DEFAULTS.maxHostLength ||
    hasUnsafeControlChars(host) ||
    SHELL_META_RE.test(host) ||
    host.includes("/") ||
    host.includes("\\") ||
    host.includes("..") ||
    host.startsWith("-")
  ) {
    return false;
  }
  return /^[a-z0-9.:-]+$/i.test(host);
}

/** Canonicalize a validated `TERMSRV/<host>` target name to lower-case host form. */
export function canonicalizeCmdkeyTarget(target: string): string {
  if (!isSafeCmdkeyTarget(target)) {
    throw new RdpError(
      "INVALID_INPUT",
      "Cannot canonicalize invalid credential target",
    );
  }
  return `TERMSRV/${target.slice("TERMSRV/".length).toLowerCase()}`;
}

/**
 * Scrub secrets and `/pass:...` / `password 51:b:...` patterns from any error
 * or log string before it leaves the RDP pack.
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let out = text;
  const unique = [
    ...new Set(
      secrets.filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/\/pass:\S+/gi, "/pass:[REDACTED]");
  out = out.replace(/password\s+51:b:[0-9a-f]+/gi, "password 51:b:[REDACTED]");
  return out;
}
