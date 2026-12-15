/**
 * A stand-in for helper/desk_windows_helper.ps1 that speaks the same line
 * protocol, for the unit tests (they run on Linux, where there is no UI
 * Automation). FAKE_MODE picks its behaviour:
 *
 *   ready (default)  answers every request (see below)
 *   no-uia           like ready, but without UI Automation
 *   fatal            prints a fatal line and exits 2
 *   silent           never says it is ready
 *   exit             exits at once without a word
 *   not-ready        sends a first line that is neither ready nor fatal
 *
 * Requests: `fail` answers TARGET_NOT_FOUND, `weird` answers an unknown
 * code, `hang` never answers, `die` exits, `noise` sends junk lines before
 * answering, `split` sends its answer in two writes; every other op echoes
 * its request back. `screenshot` returns a PNG signature, unmasked in
 * no-uia mode, and an empty one when FAKE_EMPTY_PNG is set.
 *
 * `active_app` answers Notepad in front, nothing in front when
 * FAKE_ACTIVE=none, an app without a name when FAKE_ACTIVE=nameless, and
 * no exe when FAKE_ACTIVE=noexe. `indicator` records its state on stderr.
 * `events` sends event lines (a kill from the hotkey and the tray, a notice,
 * the person's pointer and keyboard input, and lines that are not events)
 * before answering. `watch_input` records `on` on stderr.
 *
 * Desk contract v3 (BOFF-18560): a request with `v3: true` is answered from a
 * small Notepad-like model (`handleV3`): selectors resolve along direct
 * children with exact matching, text targets match names, refs come from the
 * last find or tree, and refusals carry `detail`. FAKE_LOCKED=1 answers every
 * v3 screen request DESK_UNAVAILABLE, FAKE_UAC=1 UNEXPECTED_WINDOW, as the
 * real helper does on the secure desktop. `sessions` reports one console
 * session (locked with FAKE_LOCKED; `rdp` with FAKE_RDP).
 *
 * App scope (BOFF-18648): a request with `appScope` whose apps do not hold
 * "notepad" (or "notepad.exe") is refused LOCAL_CONSENT_OFF with
 * `app 'notepad' is not on the allow list`, like the real helper refuses a
 * target outside the approved apps.
 */
const mode = process.env.FAKE_MODE ?? "ready";

const write = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);

if (mode === "fatal") {
  write({ fatal: "no interactive desktop" });
  process.exit(2);
}
if (mode === "exit") {
  process.stderr.write("Add-Type : boom\n");
  process.exit(3);
}
if (mode === "not-ready") {
  write({ hello: true });
}
if (mode === "ready" || mode === "no-uia") {
  process.stdout.write("Windows PowerShell banner\n");
  write({
    ready: true,
    width: 1920,
    height: 1080,
    left: -1920,
    top: 0,
    uia: mode === "ready",
    monoNowMs: Math.max(1, Math.floor(performance.now())),
    ...(mode === "no-uia"
      ? { uiaError: "UI Automation is not registered" }
      : {}),
  });
}

const PNG = process.env.FAKE_EMPTY_PNG
  ? ""
  : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
let buffer = "";

interface FakeNode {
  ref: string;
  parent: string | null;
  role: string;
  name?: string;
  automationId?: string;
  className?: string;
  value?: string;
  password?: boolean;
  toggle?: "on" | "off";
  expand?: "expanded" | "collapsed";
  enabled: boolean;
  items?: string[];
}

const WINDOW = {
  app: process.env.FAKE_FRONT_APP ?? "notepad.exe",
  processName: process.env.FAKE_FRONT_PROCESS ?? "notepad",
  title: process.env.FAKE_FRONT_TITLE ?? "Untitled - Notepad",
  className: process.env.FAKE_FRONT_CLASS ?? "Notepad",
  pid: 4242,
  bounds: { x: 10, y: 10, w: 800, h: 600 },
  state: "normal",
  focused: true,
};

const nodes: FakeNode[] = [
  {
    ref: "w1",
    parent: null,
    role: "Window",
    name: WINDOW.title,
    enabled: true,
  },
  {
    ref: "n1",
    parent: "w1",
    role: "MenuBar",
    name: "Application",
    enabled: true,
  },
  { ref: "n2", parent: "n1", role: "MenuItem", name: "File", enabled: true },
  {
    ref: "n3",
    parent: "w1",
    role: "Button",
    name: "OK",
    automationId: "okButton",
    enabled: true,
  },
  {
    ref: "n4",
    parent: "w1",
    role: "Edit",
    name: "Name",
    automationId: "nameBox",
    value: "abc",
    enabled: true,
  },
  {
    ref: "n5",
    parent: "w1",
    role: "Edit",
    name: "Password",
    automationId: "secretBox",
    password: true,
    enabled: true,
  },
  {
    ref: "n6",
    parent: "w1",
    role: "CheckBox",
    name: "Agree",
    toggle: "off",
    enabled: true,
  },
  { ref: "n7", parent: "w1", role: "Button", name: "Dup", enabled: true },
  { ref: "n8", parent: "w1", role: "Button", name: "Dup", enabled: true },
  {
    ref: "n9",
    parent: "w1",
    role: "ComboBox",
    name: "Size",
    items: ["Small", "Large"],
    enabled: true,
  },
  {
    ref: "n10",
    parent: "w1",
    role: "TreeItem",
    name: "Folder",
    expand: "collapsed",
    enabled: true,
  },
  { ref: "n11", parent: "w1", role: "Button", name: "Later", enabled: false },
];

let liveRefs = new Map<string, FakeNode>();
let launchLooks = 0;
let recordingInput = false;
let recordGeneration = 0;
let pendingPick: {
  id: number;
  token: number;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

function settlePick(point: unknown, token?: number): void {
  if (!pendingPick) return;
  if (
    token !== undefined &&
    token !== 0 &&
    pendingPick.token !== 0 &&
    pendingPick.token !== token
  ) {
    return;
  }
  const current = pendingPick;
  pendingPick = null;
  clearTimeout(current.timer);
  write({ id: current.id, ok: true, point });
}

const roleKey = (role: string) => role.replace(/[\s_-]/g, "").toLowerCase();

const matchOf = (n: FakeNode, ref?: string) => ({
  ...(ref ? { ref } : {}),
  role: n.role,
  ...(n.name !== undefined ? { name: n.name } : {}),
  ...(n.automationId !== undefined ? { automationId: n.automationId } : {}),
  ...(n.className !== undefined ? { className: n.className } : {}),
  ...(n.value !== undefined && !n.password ? { value: n.value } : {}),
  enabled: n.enabled,
  visible: true,
  bounds: { x: 20, y: 40, w: 100, h: 24 },
  window: {
    app: WINDOW.app,
    title: WINDOW.title,
    processName: WINDOW.processName,
    className: WINDOW.className,
  },
  ...(n.parent === "w1"
    ? {
        selector: {
          by: "selector",
          app: WINDOW.app,
          window: { title: WINDOW.title },
          path: [
            {
              role: n.role,
              ...(n.name !== undefined ? { name: n.name } : {}),
              ...(n.automationId !== undefined
                ? { automationId: n.automationId }
                : {}),
            },
          ],
          platform: "uia",
        },
      }
    : {}),
});

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function resolveAll(target: unknown): FakeNode[] {
  if (!isFields(target)) throw new Refusal("UNSUPPORTED_ON_DESK", "no target");
  switch (target["by"]) {
    case "ref": {
      const n = liveRefs.get(String(target["ref"]));
      return n ? [n] : [];
    }
    case "point":
      return Number(target["x"]) < 0 ? [] : [nodes[3]!];
    case "window":
      return String(target["app"]).toLowerCase().startsWith("notepad")
        ? [nodes[0]!]
        : [];
    case "text":
      return nodes.filter((n) =>
        target["match"] === "contains"
          ? (n.name ?? "").includes(String(target["text"]))
          : n.name === target["text"],
      );
    case "selector": {
      const app = target["app"];
      if (app !== undefined && String(app).toLowerCase() !== WINDOW.app)
        return [];
      let current: FakeNode[] = [nodes[0]!];
      const path = Array.isArray(target["path"]) ? target["path"] : [];
      for (const step of path) {
        if (!isFields(step)) return [];
        const parents = new Set(current.map((n) => n.ref));
        const matching = nodes.filter(
          (n) =>
            n.parent !== null &&
            parents.has(n.parent) &&
            roleKey(n.role) === roleKey(String(step["role"])) &&
            (step["name"] === undefined || n.name === step["name"]) &&
            (step["automationId"] === undefined ||
              n.automationId === step["automationId"]),
        );
        const index = step["index"];
        current =
          typeof index === "number"
            ? matching.slice(index, index + 1)
            : matching;
      }
      return current;
    }
    default:
      throw new Refusal("UNSUPPORTED_ON_DESK", "unknown target kind");
  }
}

function resolveOne(target: unknown): FakeNode {
  const found = resolveAll(target);
  if (found.length === 1) return found[0]!;
  throw new Refusal(
    "TARGET_NOT_FOUND",
    found.length === 0
      ? "no element matches the target"
      : `${found.length} elements match the target`,
    {
      matches: found.length,
      ...(found.length > 1
        ? { candidates: found.slice(0, 5).map((n) => matchOf(n)) }
        : {}),
    },
  );
}

function handleV3(req: Fields & { op: string }): Fields {
  if (req.op !== "sessions") {
    if (process.env.FAKE_LOCKED) {
      throw new Refusal("DESK_UNAVAILABLE", "the screen is locked", {
        reason: "locked",
      });
    }
    if (process.env.FAKE_UAC) {
      throw new Refusal("UNEXPECTED_WINDOW", "a UAC prompt is showing", {
        reason: "secure_desktop",
      });
    }
  }
  switch (req.op) {
    case "find": {
      const found = resolveAll(req["target"]);
      const max = typeof req["max"] === "number" ? req["max"] : 10;
      liveRefs = new Map();
      const matches = found.slice(0, max).map((n, i) => {
        liveRefs.set(`e${i + 1}`, n);
        return matchOf(n, `e${i + 1}`);
      });
      // One malformed entry, which the backend drops.
      return {
        matches: [...matches, { ref: 7 }],
        truncated: found.length > max,
      };
    }
    case "get": {
      const n = resolveOne(req["target"]);
      switch (req["what"]) {
        case "name":
          return { value: n.name ?? "" };
        case "text":
        case "value":
          return { value: n.password ? null : (n.value ?? null) };
        case "state":
          return {
            value: {
              enabled: String(n.enabled),
              ...(n.toggle ? { checked: n.toggle } : {}),
            },
          };
        case "bounds":
          return { value: { x: 20, y: 40, w: 100, h: 24 } };
        default:
          return { value: { role: n.role, nested: { no: true } } };
      }
    }
    case "invoke": {
      const n = resolveOne(req["target"]);
      if (!n.enabled) {
        throw new Refusal("TARGET_NOT_FOUND", "the element is disabled", {
          matches: 0,
          reason: "disabled",
        });
      }
      if (n.role !== "Button" && n.role !== "MenuItem") {
        throw new Refusal("UNSUPPORTED_ON_DESK", "no Invoke pattern", {
          reason: "no_pattern",
          pattern: "Invoke",
        });
      }
      return { via: "uia" };
    }
    case "set_value": {
      const n = resolveOne(req["target"]);
      if (n.password) {
        throw new Refusal(
          "UNSUPPORTED_ON_DESK",
          "set_value never fills a password field",
          {
            reason: "password_field",
          },
        );
      }
      n.value = String(req["value"]);
      return { via: "uia" };
    }
    case "toggle": {
      const n = resolveOne(req["target"]);
      if (!n.toggle)
        throw new Refusal("UNSUPPORTED_ON_DESK", "no Toggle pattern");
      n.toggle =
        req["state"] === "on" || req["state"] === "off"
          ? req["state"]
          : n.toggle === "on"
            ? "off"
            : "on";
      return { value: n.toggle };
    }
    case "select": {
      const n = resolveOne(req["target"]);
      if (
        req["item"] !== undefined &&
        !(n.items ?? []).includes(String(req["item"]))
      ) {
        throw new Refusal("TARGET_NOT_FOUND", "no such item", {
          matches: 0,
          item: req["item"],
        });
      }
      return { via: "uia" };
    }
    case "expand": {
      const n = resolveOne(req["target"]);
      n.expand = req["state"] === "collapsed" ? "collapsed" : "expanded";
      return { via: "uia" };
    }
    case "highlight":
      return { matches: [matchOf(resolveOne(req["target"]), "e99")] };
    case "list_windows":
      return {
        windows:
          req["app"] === undefined || String(req["app"]).startsWith("notepad")
            ? [WINDOW, { app: "broken" }]
            : [],
      };
    case "window_state":
      return { windows: [{ ...WINDOW, state: String(req["state"]) }] };
    case "open_app":
      if (String(req["app"]).toLowerCase().startsWith("cmd")) {
        throw new Refusal("SHELL_NOT_ALLOWED", "cmd runs commands", {
          reason: "command_runner",
        });
      }
      if (Array.isArray(req["args"]) && req["allowArgs"] !== true) {
        throw new Refusal("SHELL_NOT_ALLOWED", "arguments need open-apps", {
          reason: "arguments_need_open_apps",
        });
      }
      launchLooks = 0;
      // FAKE_SLOW_WINDOW: the window shows on the second launch_windows look;
      // FAKE_NO_WINDOW: it never does.
      return {
        windows:
          process.env.FAKE_SLOW_WINDOW || process.env.FAKE_NO_WINDOW
            ? []
            : [WINDOW],
        launchId: "l1",
        echo: req,
      };
    case "launch_windows":
      launchLooks += 1;
      return {
        windows:
          process.env.FAKE_SLOW_WINDOW && launchLooks >= 2 ? [WINDOW] : [],
      };
    case "close_app":
      return { text: "closed 1 window(s)" };
    case "tree": {
      const max = typeof req["maxNodes"] === "number" ? req["maxNodes"] : 2000;
      const kept = nodes.slice(0, max);
      liveRefs = new Map(kept.map((n) => [n.ref, n]));
      return {
        snapshot: {
          format: "desk-tree-v1",
          nodes: [
            ...kept.map((n) => ({
              ...matchOf(n, n.ref),
              depth: n.parent === null ? 0 : n.parent === "w1" ? 1 : 2,
              ...(n.parent ? { parentRef: n.parent } : {}),
              ...(req["attributes"]
                ? { attributes: { role: n.role, bad: 1 } }
                : {}),
            })),
            { ref: "x", depth: "deep" },
          ],
          truncated: nodes.length > max,
          ...(req["scope"] ? { window: WINDOW } : {}),
          echo: req,
        },
      };
    }
    case "click":
    case "scroll":
      if (isFields(req["target"])) resolveOne(req["target"]);
      return { via: "uia", echo: req };
    case "type": {
      if (isFields(req["target"])) resolveOne(req["target"]);
      const expected = req["expectedWindow"];
      if (isFields(expected)) {
        if (
          process.env.FAKE_CONSENT === "1" ||
          WINDOW.app.toLowerCase() === "consent.exe" ||
          WINDOW.processName.toLowerCase() === "consent"
        ) {
          throw new Refusal(
            "UNEXPECTED_WINDOW",
            "consent.exe (UAC) is in front; refusing to type",
            { reason: "secure_desktop" },
          );
        }
        const expApp = String(expected["app"] ?? "").toLowerCase();
        const expProc = String(expected["processName"] ?? "").toLowerCase();
        const expTitle =
          typeof expected["windowTitle"] === "string"
            ? expected["windowTitle"]
            : undefined;
        const appOk =
          WINDOW.app.toLowerCase() === expApp ||
          (!expApp.includes(".") &&
            WINDOW.processName.toLowerCase() === expApp);
        const procOk =
          WINDOW.processName.toLowerCase() === expProc ||
          WINDOW.processName.toLowerCase() === expProc.replace(/\.exe$/, "");
        const titleOk = expTitle === undefined || WINDOW.title === expTitle;
        if (!appOk || !procOk || !titleOk) {
          throw new Refusal(
            "UNEXPECTED_WINDOW",
            `foreground window (${WINDOW.app}) does not match expectedWindow (${String(expected["app"])})`,
            {
              reason: "window_mismatch",
              expectedApp: expected["app"],
              expectedProcessName: expected["processName"],
              actualApp: WINDOW.app,
              actualProcessName: WINDOW.processName,
              actualWindowTitle: WINDOW.title,
            },
          );
        }
      }
      if (process.env.FAKE_TYPE_SHORT_SEND === "1") {
        if (isFields(expected)) {
          throw new Refusal(
            "UNEXPECTED_WINDOW",
            "Windows blocked bound keystroke delivery (UIPI or secure desktop transition; inserted 1 of 2, error 5)",
            { reason: "input_blocked" },
          );
        }
        throw new Refusal(
          "DESK_OFFLINE",
          "Windows accepted only 12 of 32 input events (error 0): the target runs as administrator, the secure desktop is showing, or the input queue is full",
        );
      }
      if (process.env.FAKE_TYPE_HUNG === "1") {
        if (isFields(expected)) {
          throw new Refusal(
            "UNEXPECTED_WINDOW",
            "target window stopped responding while draining typed input (timed out after 3000ms); remaining characters were not sent",
            { reason: "target_unresponsive" },
          );
        }
        throw new Refusal(
          "DESK_OFFLINE",
          "target window stopped responding while draining typed input (timed out after 3000ms); remaining characters were not sent",
        );
      }
      return { via: "uia", echo: req };
    }
    case "malformed-tree":
      return { snapshot: { format: "other" } };
    default:
      throw new Refusal("DESK_OFFLINE", `unknown operation ${req.op}`);
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    const req = JSON.parse(line) as Record<string, unknown> & {
      id: number;
      op: string;
    };
    if (req.op === "sessions") {
      write({
        id: req.id,
        ok: true,
        session: {
          kind: process.env.FAKE_RDP ? "rdp" : "console",
          user: "rpatest",
          interactive: true,
          locked: Boolean(process.env.FAKE_LOCKED),
          secureDesktop: Boolean(process.env.FAKE_LOCKED),
          width: process.env.FAKE_BAD_SESSION ? -1 : 1920,
          height: 1080,
          scale: 1.25,
          missingPermissions: mode === "no-uia" ? ["ui-automation", 3] : [],
        },
      });
      continue;
    }
    // App scope (BOFF-18648): the fake's screen is Notepad, so a scope
    // without "notepad" or "notepad.exe" refuses as the real helper does;
    // a scope that holds it echoes the scope and, for key, the labels.
    if ("appScope" in req) {
      const scope = req["appScope"] as { apps?: unknown } | null;
      const apps = Array.isArray(scope?.apps) ? scope.apps : [];
      if (!apps.includes("notepad") && !apps.includes("notepad.exe")) {
        write({
          id: req.id,
          ok: false,
          code: "LOCAL_CONSENT_OFF",
          message: "app 'notepad' is not on the allow list",
          ...(req["v3"] === true ? { detail: { app: "notepad" } } : {}),
        });
        continue;
      }
      if (req.op === "key") {
        write({ id: req.id, ok: true, echo: req });
        continue;
      }
    }
    if (req["v3"] === true) {
      try {
        write({ id: req.id, ok: true, ...handleV3(req) });
      } catch (err) {
        const refusal =
          err instanceof Refusal
            ? err
            : new Refusal("DESK_OFFLINE", String(err));
        write({
          id: req.id,
          ok: false,
          code: refusal.code,
          message: refusal.message,
          ...(refusal.detail ? { detail: refusal.detail } : {}),
        });
      }
      continue;
    }
    // FAKE_HANG_INPUT=1: input operations never answer, like a long typing
    // action that is still running (S-16567).
    if (
      process.env.FAKE_HANG_INPUT === "1" &&
      ["click", "type", "key", "scroll"].includes(String(req.op))
    ) {
      continue;
    }
    switch (req.op) {
      case "hang":
        break;
      case "die":
        process.exit(1);
        break;
      case "noise":
        process.stdout.write("not json\n[1,2]\n\n");
        write({ id: 99_999, ok: true });
        write({ id: "x", ok: true });
        write({ id: req.id, ok: true, noisy: true });
        break;
      case "split": {
        const text = JSON.stringify({ id: req.id, ok: true, split: "yes" });
        process.stdout.write(text.slice(0, 5));
        setTimeout(() => process.stdout.write(`${text.slice(5)}\n`), 20);
        break;
      }
      case "huge":
        // More than the reply limit, never ending in a newline.
        process.stdout.write("x".repeat(Number(req["bytes"] ?? 0)));
        break;
      case "fail":
        write({
          id: req.id,
          ok: false,
          code: "TARGET_NOT_FOUND",
          message: "ref e9 is unknown; take a new snapshot",
        });
        break;
      case "cred_write":
        write({
          id: req.id,
          ok: true,
          staged: !process.env.FAKE_CRED_EXISTS,
          exists: Boolean(process.env.FAKE_CRED_EXISTS),
        });
        break;
      case "cred_delete":
        write({ id: req.id, ok: true, deleted: true, notFound: false });
        break;
      case "weird":
        write({ id: req.id, ok: false, code: "SOMETHING_ELSE" });
        break;
      case "screenshot":
        write({
          id: req.id,
          ok: true,
          png: PNG,
          width: 1920,
          height: 1080,
          ...("appScope" in req
            ? {
                scoped: true,
                ...(process.env.FAKE_UNVERIFIED_PROVENANCE
                  ? {}
                  : { provenance: "window-composition" }),
                ...(process.env.FAKE_SECRET_MASK_FAILED
                  ? { secretMaskFailed: true }
                  : {}),
              }
            : {}),
          ...(mode === "no-uia"
            ? { unmasked: "UI Automation is not registered" }
            : { masked: 1 }),
        });
        break;
      case "snapshot":
        write({
          id: req.id,
          ok: true,
          snapshot: {
            screen: { width: 1920, height: 1080 },
            windows: [{ app: "notepad", title: "Untitled - Notepad" }],
            elements: [{ ref: "e1", role: "button", name: "OK" }],
            truncated: false,
          },
          text: "OK",
        });
        break;
      case "active_app": {
        const active = process.env.FAKE_ACTIVE;
        write({
          id: req.id,
          ok: true,
          app:
            active === "none"
              ? null
              : active === "nameless"
                ? { name: "", exe: "x.exe" }
                : active === "noexe"
                  ? { name: "notepad" }
                  : { name: "notepad", exe: "notepad.exe", title: "Notes" },
        });
        break;
      }
      case "indicator":
        process.stderr.write(`indicator ${JSON.stringify(req["state"])}\n`);
        write({ id: req.id, ok: true });
        break;
      case "recording":
        process.stderr.write(`recording ${JSON.stringify(req["state"])}\n`);
        write({ id: req.id, ok: true });
        break;
      case "record_start":
        recordingInput = true;
        recordGeneration =
          typeof req["generation"] === "number" ? req["generation"] : 1;
        process.stderr.write(`record_start ${recordGeneration}\n`);
        write({
          id: req.id,
          ok: true,
          recording: true,
          generation: recordGeneration,
        });
        break;
      case "record_stop": {
        const stopGen =
          typeof req["generation"] === "number" ? req["generation"] : 0;
        if (stopGen === 0 || stopGen >= recordGeneration) {
          recordingInput = false;
          recordGeneration = 0;
        }
        process.stderr.write(`record_stop ${stopGen}\n`);
        write({ id: req.id, ok: true, recording: false });
        break;
      }
      case "emit_record_input":
        if (recordingInput || req["force"] === true) {
          if (req["raw"] !== undefined) {
            write(req["raw"]);
          } else {
            // Simulate LLMHF_INJECTED / LLKHF_INJECTED filtering in helper:
            if (req["injected"] !== true) {
              const gen =
                typeof req["generation"] === "number"
                  ? req["generation"]
                  : recordGeneration > 0
                    ? recordGeneration
                    : undefined;
              write({
                event: "record_input",
                ...(gen !== undefined ? { generation: gen } : {}),
                input: req["input"],
              });
            }
          }
        }
        write({ id: req.id, ok: true });
        break;
      case "pick_point": {
        settlePick(null);
        const timeoutMs =
          typeof req["timeoutMs"] === "number" && req["timeoutMs"] > 0
            ? req["timeoutMs"]
            : 60_000;
        const token =
          typeof req["pickToken"] === "number" ? req["pickToken"] : 0;
        const timer = setTimeout(() => settlePick(null, token), timeoutMs);
        pendingPick = { id: req.id, token, timer };
        break;
      }
      case "pick_cancel": {
        const token =
          typeof req["pickToken"] === "number" ? req["pickToken"] : undefined;
        settlePick(null, token);
        write({ id: req.id, ok: true, cancelled: true });
        break;
      }
      case "complete_pick":
        settlePick(req["point"] ?? null);
        write({ id: req.id, ok: true });
        break;
      case "events":
        write({ event: "kill", source: "hotkey" });
        write({ event: "kill", source: "tray" });
        write({ event: "kill", source: "elsewhere" });
        write({ event: "notice", message: "the kill hotkey is taken" });
        write({ event: "notice" });
        write({ event: "unknown" });
        write({ event: "input", kind: "pointer" });
        write({ event: "input", kind: "keyboard" });
        write({ event: "input", kind: "touch" });
        write({ id: req.id, ok: true });
        break;
      case "watch_input":
        process.stderr.write(`watch_input ${JSON.stringify(req["on"])}\n`);
        write({ id: req.id, ok: true, watching: req["on"] });
        break;
      case "focus_window":
        write({ id: req.id, ok: true, title: `${String(req["app"])} window` });
        break;
      case "type":
        if (process.env.FAKE_TYPE_SHORT_SEND === "1") {
          write({
            id: req.id,
            ok: false,
            code: "DESK_OFFLINE",
            message:
              "Windows accepted only 12 of 32 input events (error 0): the target runs as administrator, the secure desktop is showing, or the input queue is full",
          });
          break;
        }
        if (process.env.FAKE_TYPE_HUNG === "1") {
          write({
            id: req.id,
            ok: false,
            code: "DESK_OFFLINE",
            message:
              "target window stopped responding while draining typed input (timed out after 3000ms); remaining characters were not sent",
          });
          break;
        }
        write({ id: req.id, ok: true, echo: req });
        break;
      default:
        write({ id: req.id, ok: true, echo: req });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
