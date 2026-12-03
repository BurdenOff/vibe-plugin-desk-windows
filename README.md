# @vibecontrols/vibe-plugin-desk-windows

The Windows provider for BotManor Stewards desks. It lets a Steward use a person's own Windows PC through the VibeControls agent, behind the common desk API of [`@vibecontrols/vibe-plugin-desk`](https://github.com/Algoshred/vibe-plugin-desk). Actions reach the PC over the agent's command channel, so no public tunnel is needed.

Install it next to the desk meta plugin. The meta routes actions here and enforces fencing, idempotency, timeouts, the workspace folder, local consent and the kill switch. This plugin drives the desktop.

## Install

**What the PC needs.**

- Windows 10 or 11, or Windows Server 2019 or later, with a person signed in to the desktop. The agent must run as that person, not as a service: a service has no desktop to drive.
- Windows PowerShell 5.1 and the .NET Framework 4.x, both built into Windows. PowerShell must run in Full Language mode, and no application control policy may block `Add-Type`: the helper compiles `helper/DeskWindowsHelper.cs` when it starts.
- The VibeControls agent with the desk meta plugin, `@vibecontrols/vibe-plugin-desk`.

**Install both plugins** as the signed-in person:

```powershell
vibe plugin install @vibecontrols/vibe-plugin-desk
vibe plugin install @vibecontrols/vibe-plugin-desk-windows
```

Desk plugins are never trusted by default, so each install asks for confirmation (`--yes` confirms in a non-interactive run). The agent loads a desk plugin only when its `vibe-plugin.sig.json` verifies against a key in the agent's trust root; a changed or unsigned package is refused.

**Turn remote control on.** It stays off after the install. The person at the PC turns it on with `vibe config --set desk.remote-control=on`, and can stop everything at any time with `vibe desk kill`, the kill hotkey **Ctrl+Alt+Shift+K**, or **Stop Steward** in the tray icon's menu.

## While a Steward is in control

- **Indicator.** An orange border around every screen and a label at the top of the main screen, "Steward <name> is in control. Stop: Ctrl+Alt+Shift+K". Both let clicks through, never take the focus and never appear in a snapshot. A tray icon (a shield) carries the same text and a **Stop Steward** menu item. The indicator comes back by itself if the helper restarts.
- **Kill hotkey.** Ctrl+Alt+Shift+K works for as long as the agent runs, also while an action is running, and presses the desk meta's kill switch (source `windows-hotkey`; `windows-tray` for the tray menu). Releasing the kill switch stays with the person, on the CLI. If another program already holds the hotkey, the agent log says so and the tray menu and `vibe desk kill` still work.
- **App allow list.** The plugin tells the desk meta which app is in front (the process name, such as `notepad`, and the executable, `notepad.exe`), so the person's per-app allow list is enforced on every action.

**Status.** The package is published and signed, but it is not offered yet: it is not in the agent's plugin catalog, and it is not in the desk meta's `DESK_PROVIDERS`, so neither the agent nor the meta installs it for anyone. Installed by hand as above, it registers as a desk provider and the meta routes actions to it like any other. Offering it is a separate change that:

1. catalogues the package in the agent as `trusted: false`, not a default, pinned to the signed release's `integrity`;
2. adds it to the desk meta's `DESK_PROVIDERS` as opt-in.

## Release and signing

This plugin hands a person's own machine to a Steward, so every release is signed (BOFF-16561, BotManor spec 10 §8 T7).

- Every push to `main` runs `.github/workflows/release.yml`. It stamps the next free CalVer version, runs `boff sanity --force`, builds, signs the package with the `VIBE_PLUGIN_SIGNING_KEY` secret under the key id in the `VIBE_PLUGIN_SIGNING_KEY_ID` variable (`vc-plugins-2026-11`), checks the packed tarball the way the agent does, and publishes it to npm under `latest` through npm trusted publishing (GitHub Actions OIDC, no npm token).
- npm trusts the calling file: the trusted publisher of `@vibecontrols/vibe-plugin-desk-windows` is `Algoshred/vibe-plugin-desk-windows` with `release.yml`. Renaming the file, or publishing from another workflow, breaks the publish until the registration on npmjs.com is changed.
- Never clear the `VIBE_PLUGIN_SIGNING_KEY_ID` variable to get a release through: an unsigned desk plugin does not load.
- Unpublish and deprecate are not trusted-publishing operations. A maintainer runs them from their own npm session with 2FA (`npm-unpublish.yml` documents the commands). To withdraw a bad release, deprecate it (`npm deprecate @vibecontrols/vibe-plugin-desk-windows@<version> "<reason>"`); a catalog pin keeps agents on the release it names.

The one-time bootstrap is done: the signing key is a repository secret, `2026.1202.1` was published by hand with the npm token, and `2026.1202.2` was the first release published through OIDC (BOFF-16566).

**Check a published release** the way the agent does, with the agent's verifier and trust root (a clone of `Algoshred/vibecontrols-agent` next to this one):

```bash
mkdir -p ../desk-windows-check && cd ../desk-windows-check
npm pack @vibecontrols/vibe-plugin-desk-windows@<version> && tar -xzf *.tgz
bun -e 'import { verifyPluginPackage } from "../vibecontrols-agent/src/core/plugin-signature.ts";
import { PLUGIN_SIGNING_KEYS } from "../vibecontrols-agent/src/config/plugin-trust-root.ts";
console.log(verifyPluginPackage("package", "@vibecontrols/vibe-plugin-desk-windows", PLUGIN_SIGNING_KEYS));'
```

It prints `{ ok: true, keyId: "vc-plugins-2026-11", ... }` for a good release and `ok: false` with a reason, such as `FILE_CHANGED`, otherwise.

## How it works

The plugin starts **one helper process** per desk and keeps it for as long as the agent runs. The helper is `helper/desk_windows_helper.ps1`. It runs in Windows PowerShell 5.1, compiles `helper/DeskWindowsHelper.cs` in memory, and speaks JSON over stdin and stdout, one object per line.

The helper:

- reads the screen through **UI Automation**;
- acts on a ref through **UI Automation** first: a left click uses the element's Invoke, Toggle or SelectionItem pattern, a scroll its Scroll pattern (or a scrollable ancestor's), and `type` focuses the element through UI Automation. This works when the window cannot come to the front or another window covers the element;
- falls back to **`SendInput`**, as a person's mouse and keyboard would, for points and windows, right and double clicks, keys, the text of `type` (UI Automation can only replace a whole value, not type at the caret), and any element without a fitting pattern;
- takes screenshots with the **GDI+ screen capture API** (`Graphics.CopyFromScreen`).

Starting PowerShell costs one to three seconds, so it happens once. A helper that stops answering, for example behind a hung application, is stopped and started again on the next action.

## Actions

| Action         | What it does                                                                                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenshot`   | PNG of every monitor. Password fields and fields labelled as secrets are boxed out in black before the image leaves the helper. The Steward indicator is drawn over the screen for the person and is not in the image.                        |
| `snapshot`     | The windows, and the controls on screen, each with a ref (`e1`, `e2`, ...). Text fields and documents carry the start of their text (UI Automation Value or Text pattern, so Notepad's document is read too). Password values are never read. |
| `click`        | Clicks a ref, a point or a window. Takes `button` and a double-click `count`.                                                                                                                                                                 |
| `type`         | Types text, after focusing a ref, point or window if one is given. Newline is Enter, tab is Tab.                                                                                                                                              |
| `key`          | Presses keys in Playwright syntax, for example `Enter`, `Control+a` or `Shift+ArrowDown`.                                                                                                                                                     |
| `scroll`       | Turns the wheel by `dx`/`dy` pixels (100 pixels a notch), over a ref, point or window if one is given.                                                                                                                                        |
| `focus_window` | Brings the front-most window of a process to the front. `app` is the process name (`notepad` or `notepad.exe`), `title` a part of the title.                                                                                                  |
| `shell`        | Runs a command with `cmd.exe /d /s /c` in the workspace folder. A command that overruns is ended with its whole process tree.                                                                                                                 |
| `read_file`    | Reads a file in the workspace folder.                                                                                                                                                                                                         |
| `write_file`   | Writes a file in the workspace folder.                                                                                                                                                                                                        |

`navigate` and `secret_fill` are browser actions. The meta refuses them for this provider.

**Coordinates.** Point targets and snapshot bounds are physical pixels of the screenshot. `(0, 0)` is the screenshot's top left corner, also with several monitors.

**Refs.**

- Refs come from the last `snapshot`.
- Before each use, a ref is checked again: its window is still open, and it is still on screen.
- A ref or window target that another window covers is refused.
- A failed check returns `TARGET_NOT_FOUND`: take a new snapshot.

**What Windows does not allow.**

- Input to windows of programs running as administrator, or as another user, is blocked by Windows (UIPI). Windows drops such input without an error, so the helper compares the target's integrity level with its own first: a click, scroll or typing aimed at such a window, and keys or text while such a window is in front, are refused.
- Nothing can be seen or driven while a UAC prompt or the lock screen (the secure desktop) is showing. The helper checks the input desktop before every screen action.

Both return `DESK_OFFLINE`; they are not silently ignored, and nothing is reported as done that did not happen. The agent never elevates: it runs as the signed-in person, so a UAC prompt is the person's to answer.

**What the helper and commands inherit.** The helper and `shell` commands get a short allow-list of the agent's environment (`SystemRoot`, `PATH`, `TEMP`, `USERPROFILE`, ...), never the agent's own tokens.

## Configuration

Set with `vibe config --set <key>=<value>`:

| Key                       | Default                                                       | Meaning                                                         |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| `desk-windows.powershell` | `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` | Windows PowerShell 5.1, as an absolute path to `powershell.exe` |

PowerShell 7 (`pwsh`) does not work: the helper needs the .NET Framework.

## When it does not start

On any platform but Windows, or when the helper cannot start, the plugin refuses to start with a clear error and registers nothing. The helper cannot start when:

- the agent runs as a service, with no signed-in desktop;
- PowerShell runs in Constrained Language mode;
- an application control policy blocks `Add-Type`.

## Development

```bash
bun install
bun run sanity        # format, lint, type check, build, unit tests
```

The unit tests run anywhere. They replace the helper with a fake that speaks the same protocol (`src/__tests__/fixtures/fake-helper.ts`).

The common desk API tests drive the real helper against a small Windows Forms window (`src/__tests__/fixtures/test_app.ps1`). They need Windows with a signed-in desktop:

```bash
bun run test:windows
```

CI runs them on `windows-latest` (job `windows` in `.github/workflows/pr-check.yml`).

## License

MIT
