/**
 * Desk contract v3 on the Windows desk (BOFF-18560; fluidgrids-specs
 * `product/specs/rpa/contracts/desk-contract-v3.md`): which requests are v3,
 * and the checks that turn the helper's JSON replies into contract shapes.
 *
 * The helper is this package's own code, but its replies are still checked
 * field by field: a malformed entry is dropped, never passed on as a typed
 * value it is not.
 */
import {
  type DeskAction,
  type DeskBounds,
  type DeskGetValue,
  type DeskMatch,
  type DeskSelectorTarget,
  type DeskSession,
  type DeskTarget,
  type DeskTreeNode,
  type DeskTreeSnapshot,
  type DeskWindow,
  type DeskWindowState,
  DESK_V3_ACTION_TYPES,
  parseDeskMatchWindow,
  parseDeskSession,
  parseDeskTarget,
} from "@vibecontrols/plugin-sdk/desk";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const V3_ACTIONS: ReadonlySet<string> = new Set(DESK_V3_ACTION_TYPES);

/** Every target an action names: its `target`, and a `snapshot` scope target. */
export function targetsOf(action: DeskAction): DeskTarget[] {
  const targets: DeskTarget[] = [];
  if ("target" in action && action.target) targets.push(action.target);
  if (action.type === "snapshot" && action.scope && "target" in action.scope) {
    targets.push(action.scope.target);
  }
  return targets;
}

/** A `snapshot` with any option: it answers in the `desk-tree-v1` format. */
function hasSnapshotOptions(action: DeskAction): boolean {
  return (
    action.type === "snapshot" &&
    (action.scope !== undefined ||
      action.depth !== undefined ||
      action.attributes !== undefined ||
      action.maxNodes !== undefined)
  );
}

/**
 * True for a request only a contract v3 caller sends: a v3 action, a
 * `selector`, `text` or `image` target, or `snapshot` options. Such a request
 * gets the v3 error codes and `error.detail`. Every other request is a
 * version 2 request and gets exactly the codes and shapes it got before v3,
 * whatever version of the desk guard sits in front of this provider.
 */
export function isV3Request(action: DeskAction): boolean {
  if (V3_ACTIONS.has(action.type) || hasSnapshotOptions(action)) return true;
  if (action.type === "type" && action.expectedWindow !== undefined) {
    return true;
  }
  return targetsOf(action).some(
    (t) => t.by === "selector" || t.by === "text" || t.by === "image",
  );
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBounds(value: unknown): DeskBounds | null {
  if (!isRecord(value)) return null;
  const x = asNumber(value["x"]);
  const y = asNumber(value["y"]);
  const w = asNumber(value["w"]);
  const h = asNumber(value["h"]);
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w, h };
}

function asSelector(value: unknown): DeskSelectorTarget | undefined {
  const parsed = parseDeskTarget(value);
  return parsed.ok && parsed.value.by === "selector" ? parsed.value : undefined;
}

const optionalString = (
  record: Record<string, unknown>,
  key: string,
): string | undefined =>
  typeof record[key] === "string" ? record[key] : undefined;

/** The DeskMatch fields shared by `find`, `highlight` and tree nodes. */
function matchFields(value: Record<string, unknown>): DeskMatch | null {
  const bounds = asBounds(value["bounds"]);
  if (
    typeof value["ref"] !== "string" ||
    typeof value["role"] !== "string" ||
    typeof value["enabled"] !== "boolean" ||
    typeof value["visible"] !== "boolean" ||
    !bounds
  ) {
    return null;
  }
  const match: DeskMatch = {
    ref: value["ref"],
    role: value["role"],
    enabled: value["enabled"],
    visible: value["visible"],
    bounds,
  };
  const name = optionalString(value, "name");
  if (name !== undefined) match.name = name;
  const automationId = optionalString(value, "automationId");
  if (automationId !== undefined) match.automationId = automationId;
  const className = optionalString(value, "className");
  if (className !== undefined) match.className = className;
  const text = optionalString(value, "value");
  if (text !== undefined) match.value = text;
  const selector = asSelector(value["selector"]);
  if (selector) match.selector = selector;
  if (value["window"] !== undefined) {
    const parsedWindow = parseDeskMatchWindow(value["window"]);
    if (parsedWindow.ok && Object.keys(parsedWindow.value).length > 0) {
      match.window = parsedWindow.value;
    }
  }
  return match;
}

export function asMatches(value: unknown): DeskMatch[] {
  if (!Array.isArray(value)) return [];
  const matches: DeskMatch[] = [];
  for (const entry of value) {
    const match = isRecord(entry) ? matchFields(entry) : null;
    if (match) matches.push(match);
  }
  return matches;
}

const WINDOW_STATES: readonly DeskWindowState[] = [
  "normal",
  "minimized",
  "maximized",
];

function asWindow(value: unknown): DeskWindow | null {
  if (!isRecord(value)) return null;
  const bounds = asBounds(value["bounds"]);
  const state = WINDOW_STATES.find((s) => s === value["state"]);
  if (
    typeof value["app"] !== "string" ||
    typeof value["title"] !== "string" ||
    typeof value["focused"] !== "boolean" ||
    !bounds ||
    !state
  ) {
    return null;
  }
  const window: DeskWindow = {
    app: value["app"],
    title: value["title"],
    bounds,
    state,
    focused: value["focused"],
  };
  const processName = optionalString(value, "processName");
  if (processName !== undefined) window.processName = processName;
  const pid = asNumber(value["pid"]);
  if (pid !== null) window.pid = pid;
  return window;
}

export function asWindows(value: unknown): DeskWindow[] {
  if (!Array.isArray(value)) return [];
  const windows: DeskWindow[] = [];
  for (const entry of value) {
    const window = asWindow(entry);
    if (window) windows.push(window);
  }
  return windows;
}

/** The `desk-tree-v1` snapshot, or null when the reply is not one. */
export function asTree(value: unknown): DeskTreeSnapshot | null {
  if (
    !isRecord(value) ||
    value["format"] !== "desk-tree-v1" ||
    !Array.isArray(value["nodes"])
  ) {
    return null;
  }
  const nodes: DeskTreeNode[] = [];
  for (const entry of value["nodes"]) {
    if (!isRecord(entry)) continue;
    const match = matchFields(entry);
    const depth = asNumber(entry["depth"]);
    if (!match || depth === null) continue;
    const node: DeskTreeNode & { attributes?: Record<string, string> } = {
      ...match,
      depth,
    };
    const parentRef = optionalString(entry, "parentRef");
    if (parentRef !== undefined) node.parentRef = parentRef;
    const attributes = asStringRecord(entry["attributes"]);
    if (attributes) node.attributes = attributes;
    nodes.push(node);
  }
  const tree: DeskTreeSnapshot = {
    format: "desk-tree-v1",
    nodes,
    truncated: value["truncated"] === true,
  };
  const window = asWindow(value["window"]);
  if (window) tree.window = window;
  return tree;
}

function asStringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

/** A `get` value: a string, boolean, number, bounds, a string record or null. */
export function asGetValue(value: unknown): DeskGetValue {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  return asBounds(value) ?? asStringRecord(value);
}

/**
 * The desk's one session (contract section 9; phase 2 runs one session per
 * agent, existing-session mode), from the helper's `sessions` reply. Busy
 * is the desk meta's to fill (it knows the running job); here it is null.
 */
export function asSession(value: unknown): DeskSession {
  const reply = isRecord(value) ? value : {};
  const candidate = {
    sessionKey: "default",
    kind: reply["kind"] === "rdp" ? "rdp" : "console",
    ...(typeof reply["user"] === "string" && reply["user"]
      ? { user: reply["user"] }
      : {}),
    interactive: reply["interactive"] === true,
    locked: reply["locked"] === true,
    width: asNumber(reply["width"]) ?? 0,
    height: asNumber(reply["height"]) ?? 0,
    scale: asNumber(reply["scale"]) ?? 1,
    busy: null,
    missingPermissions: Array.isArray(reply["missingPermissions"])
      ? reply["missingPermissions"].filter(
          (p): p is string => typeof p === "string",
        )
      : [],
  };
  const parsed = parseDeskSession(candidate);
  if (!parsed.ok) {
    throw new Error(
      `the Windows desk reported a malformed session: ${parsed.error}`,
    );
  }
  return parsed.value;
}

/**
 * A local `desk-windows.open-apps` list: app names without `.exe`, lower
 * case. Empty or absent: every registered application may be opened (the
 * subject's own app list still applies in the desk meta).
 */
export function parseOpenApps(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((name) =>
      name
        .trim()
        .toLowerCase()
        .replace(/\.exe$/, ""),
    )
    .filter((name) => name.length > 0 && name.length <= 260)
    .slice(0, 64);
}
