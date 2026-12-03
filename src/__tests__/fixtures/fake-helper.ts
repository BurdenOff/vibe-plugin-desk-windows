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
 * and lines that are not events) before answering.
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
    ...(mode === "no-uia"
      ? { uiaError: "UI Automation is not registered" }
      : {}),
  });
}

const PNG = process.env.FAKE_EMPTY_PNG
  ? ""
  : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
let buffer = "";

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
      case "events":
        write({ event: "kill", source: "hotkey" });
        write({ event: "kill", source: "tray" });
        write({ event: "kill", source: "elsewhere" });
        write({ event: "notice", message: "the kill hotkey is taken" });
        write({ event: "notice" });
        write({ event: "unknown" });
        write({ id: req.id, ok: true });
        break;
      case "focus_window":
        write({ id: req.id, ok: true, title: `${String(req["app"])} window` });
        break;
      default:
        write({ id: req.id, ok: true, echo: req });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
