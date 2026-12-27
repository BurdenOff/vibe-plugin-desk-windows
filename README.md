# @vibecontrols/vibe-plugin-desk-windows

The Windows provider for BotManor Stewards desks. It lets a Steward use a person's own Windows PC through the VibeControls agent, behind the common desk API of [`@vibecontrols/vibe-plugin-desk`](https://github.com/BurdenOff/vibe-plugin-desk). Actions reach the PC over the agent's command channel, so no public tunnel is needed.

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

**Status.** Published, signed and offered opt-in: the agent's plugin catalog lists it as untrusted (install asks) and not a default, pinned to a signed release's integrity, and the desk meta lists it in `DESK_PROVIDERS` without `defaultOn`. Nothing installs it for anyone; the person installs it on purpose. It was checked on a real Windows Server 2025 desktop through the desk meta (BOFF-16566).

## While a Steward is in control

- **Indicator.** An orange border around every screen and a label at the top of the main screen, "Steward <name> is in control. Stop: Ctrl+Alt+Shift+K". Both let clicks through, never take the focus and never appear in a snapshot. A tray icon (a shield) carries the same text and a **Stop Steward** menu item. For a FluidGrids session the label reads "FluidGrids workflow <name> is in control. Stop: Ctrl+Alt+Shift+K" and the tray menu item is **Stop FluidGrids**. While a live-view stream is watching the screen (`showViewing`, BOFF-19327 / DR12), the border and label switch to purple and show "being viewed" with viewer holder kinds only (never viewer names); stopping live view restores the orange control indicator when a session is still active, or hides the overlay and tray icon when idle. The indicator comes back by itself if the helper restarts.
- **Kill hotkey.** Ctrl+Alt+Shift+K works for as long as the agent runs, also while an action is running, and presses the desk meta's kill switch (source `windows-hotkey`; `windows-tray` for the tray menu). Releasing the kill switch stays with the person, on the CLI. If another program already holds the hotkey, the agent log says so and the tray menu and `vibe desk kill` still work.
- **Pause on your input.** While a session is active and the person's `vibe desk pause-on-input` setting is on for its kind (off for Steward sessions by default, on for FluidGrids sessions), the helper holds low-level mouse and keyboard hooks and reports the person's own input to the desk meta, which pauses the session at once (`desk.session` `ended`, reason `preempted`). Input that a program injected carries `LLMHF_INJECTED` or `LLKHF_INJECTED` (or the `LOWER_IL` variants) and is ignored, so the desk's own actions and a takeover from the live view never pause anything. Input over Remote Desktop is the person's. The hooks are removed when nobody listens.
- **An aborted input action stops at once.** When a `click`, `type`, `key` or `scroll` is aborted (the kill switch, the person taking control, a cancelled request), the plugin stops its helper process right away, so no further keystroke or click of that action reaches the screen; the next action starts a fresh helper. While the indicator is up or the person's input is watched, a helper that exits is started again at once (at most every 5 seconds), so the indicator, the kill hotkey and the input watch come back without waiting for an action.
- **App allow list.** The plugin tells the desk meta which app is in front (the process name, such as `notepad`, and the executable, `notepad.exe`), so the person's per-app allow list is enforced on every action.
- **App scope.** The app in front is not the whole story: a click goes to the window under the pointer, a UI Automation pattern reaches a window in the background, and a snapshot or screenshot can read every app on screen. So the plugin declares `enforcesAppScope` (BOFF-18648) and the desk meta hands it the approved apps with every action; the helper holds the list itself, in the same request that does the work. See [App scope](#app-scope).

## Release and signing

This plugin hands a person's own machine to a Steward, so every release is signed (BOFF-16561, BotManor spec 10 §8 T7).

- Every push to `main` runs `.github/workflows/release.yml`. It stamps the next free CalVer version, runs `boff sanity --force`, builds, signs the package with the `VIBE_PLUGIN_SIGNING_KEY` secret under the key id in the `VIBE_PLUGIN_SIGNING_KEY_ID` variable (`vc-plugins-2026-11`), checks the packed tarball the way the agent does, and publishes it to npm under `latest` through npm trusted publishing (GitHub Actions OIDC, no npm token).
- npm trusts the calling file: the trusted publisher of `@vibecontrols/vibe-plugin-desk-windows` is `BurdenOff/vibe-plugin-desk-windows` with `release.yml`. Renaming the file, or publishing from another workflow, breaks the publish until the registration on npmjs.com is changed.
- Never clear the `VIBE_PLUGIN_SIGNING_KEY_ID` variable to get a release through: an unsigned desk plugin does not load.
- Unpublish and deprecate are not trusted-publishing operations. A maintainer runs them from their own npm session with 2FA (`npm-unpublish.yml` documents the commands). To withdraw a bad release, deprecate it (`npm deprecate @vibecontrols/vibe-plugin-desk-windows@<version> "<reason>"`); a catalog pin keeps agents on the release it names.

The one-time bootstrap is done: the signing key is a repository secret, `2026.1202.1` was published by hand with the npm token, and `2026.1202.2` was the first release published through OIDC (BOFF-16566).

**Check a published release.** The VibeControls agent checks the signature itself every time it installs the plugin and refuses a package that does not match. Maintainers can run the same check by hand with the agent's verifier and trust root. The agent's source is not public, so this needs a maintainer's checkout of it next to this repository:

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
- takes unscoped screenshots with the **GDI+ screen capture API** (`Graphics.CopyFromScreen`) and scoped screenshots by composing each approved window individually onto a black canvas with `PrintWindow(PW_RENDERFULLCONTENT)` (so unapproved windows and the desktop framebuffer are never read).

Starting PowerShell costs one to three seconds, so it happens once. A helper that stops answering, for example behind a hung application, is stopped and started again on the next action.

## Actions

| Action         | What it does                                                                                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenshot`   | PNG of every monitor. Password fields and fields labelled as secrets are boxed out in black before the image leaves the helper. The Steward indicator (border and label) is in the image, as the person sees it.                              |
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
- Nothing can be seen or driven while a UAC prompt or the lock screen is showing. Before every screen action the helper checks the input desktop (the secure desktop) and the session's lock state (`WTSSessionInfoEx`): Windows 10 and Server 2016 onwards show the lock screen on the user's desktop, so the input desktop alone does not reveal it.

Both return `DESK_OFFLINE`; they are not silently ignored, and nothing is reported as done that did not happen. The agent never elevates: it runs as the signed-in person, so a UAC prompt is the person's to answer.

**What the helper and commands inherit.** The helper and `shell` commands get a short allow-list of the agent's environment (`SystemRoot`, `PATH`, `TEMP`, `USERPROFILE`, ...), never the agent's own tokens.

## App scope

On a person's own machine the desk meta passes the apps the person approved for a Steward as the action's app scope (`context.appScope`, BOFF-18156), and the plugin sends it to the helper with every screen request. An app is in scope when its process name (`notepad`) or its executable's file name (`notepad.exe`), in lower case, is on the list. With a scope the helper:

- refuses a **point** target unless the window that receives input there (`WindowFromPoint`), and its top-level window, belong to an approved app, before the pointer moves, and checks that window again right before the click or wheel turn;
- refuses a **ref**, **window**, **selector** or **text** target outside the approved apps: a ref by the window it was found in, a window or a selector's `app` and `window.processName` by name before any window is looked up or raised, and a selector without an app, or a text target with a `region`, searches only approved apps' windows. A text target without a region needs an approved app in front;
- therefore refuses the **pattern actions** (`invoke`, `set_value`, `toggle`, `select`, `expand`), `get`, `find`, `highlight` and tree snapshots on another app, although these reach windows in the background;
- types only into an **approved app in front**: after it focused or clicked a target it waits up to half a second for the target's own app to come to the front, and checks the app in front again every 16 keystrokes; `key` checks it before each combination. If the app in front is not approved, or changes, it stops. Typing is refused while the person holds Ctrl, Alt or the Windows key;
- refuses a `scroll` when the window under the pointer, or the app in front (Windows can send the wheel to the focused window), belongs to another app;
- checks, right before every click, wheel turn and batch of keystrokes, that the pointer really is at the checked point and that neither the keyboard focus (a child window of another process inside an approved window) nor the mouse capture of the thread in front belongs to another app;
- refuses a target that another app's window covers as that app (`LOCAL_CONSENT_OFF`), so the other window's title is never reported, and a UI Automation element that another app's process provides inside an approved window;
- leaves out of a **snapshot** (both versions) other apps' windows and elements, and an approved app's elements whose centre another app's window covers (judged by the windows' visible frames). In a tree snapshot the children of a left-out element hang off the nearest element that is kept;
- composes a **screenshot** strictly from the approved apps' windows onto a black canvas (`PrintWindow` with `PW_RENDERFULLCONTENT`, BOFF-18783 / DR10) — the desktop framebuffer is never read, so unapproved windows, pixels behind transparent non-layered (DWM glass / DirectComposition) windows, transient windows flashing during capture, the desktop, the taskbar and the indicator never enter the image. Each approved window's process handle is held open across its capture so its PID and HWND cannot be recycled mid-capture; foreign child windows inside an approved window are blacked out (retrying if they change); unapproved windows covering an approved window are painted black over it; and password/secret-named fields in every rendered approved window are blacked out while verifying the windows did not move or close (up to three attempts, then refusing with `DESK_OFFLINE`). The backend refuses any scoped screenshot whose helper reply lacks verified per-window provenance;
- limits `list_windows`, `window_state` and `close_app` to approved apps;
- lets `open_app` start only an approved app: the name asked for must be approved before any lookup, so the answer never tells which other apps are installed; only registrations an administrator made count (`HKLM` App Paths, the all-users Start menu, the Windows folder; never the person's own App Paths or Start menu, nor a shortcut the person could change); and the program's file name must itself be approved, and neither the program, its folder nor any folder on its path may be one the person can change, swap or reach through a link: not in the profile, the temp folders or the public folder, not owned by the person, and with no write, create, delete or permission right for the person or a group enabled in the helper's token (`LOCAL_CONSENT_OFF`, `detail.reason: "user_writable_program"`). An agent that runs elevated can change `Program Files`, so it opens no app under a scope.

Every refusal is `LOCAL_CONSENT_OFF` with `app '<name>' is not on the allow list` (`none` when no app's window is there), so the desk meta audits the app. A malformed scope refuses the action. Cloud desks send no scope, so nothing in this section applies there.

**System shortcuts (BOFF-18641).** With a scope, `key` refuses, before it presses anything, a combination that Windows handles instead of the app in front: anything with the Windows key (also tapped on its own), Ctrl+Alt with another key, Alt+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc, Print Screen, and the browser, mail, media, volume, launcher and sleep keys. Every key-down counts with the keys held at that moment, so `Control+Escape+a` is refused too. **AltGr** (right Alt) counts as Ctrl+Alt, because on a layout with AltGr Windows adds a left Ctrl to it and AltGr+T can fire a Ctrl+Alt+T shortcut-key hotkey. A character that the keyboard layout types with AltGr (`€` on a German layout) is typed as the character itself under a scope, so no Ctrl+Alt chord reaches Windows; in a combination with other keys it is refused. The refusal is `LOCAL_CONSENT_OFF` with `key combination '<combo>' is <reason> that the system handles, not the app in front`. The desk meta refuses the same list first; shortcuts a person binds to other keys cannot be listed, and the app in front is checked again before the next action.

**Limits.** Windows has no server grab, so another program can move a window between the helper's last check and the input; the check runs right before `SendInput`. Under a scope `open_app` starts the program in its own folder. For input and snapshot occlusion checks a window is judged by its visible frame rectangle, so a window with transparent parts hides what is behind them. The identity is the process name and executable file name, which a program the person runs can choose: the allow list keeps a well-behaved Steward to the approved apps, and does not stand in for isolating programs the person does not trust.

## Desk contract v3

The provider implements desk contract v3 (fluidgrids-specs `product/specs/rpa/contracts/desk-contract-v3.md`, BOFF-18560) on UI Automation, for FluidGrids desktop robots. `capabilities()` reports every action, the target kinds `ref`, `point`, `window`, `selector` and `text`, and the selector platform `uia`. Without UI Automation it offers only point and window targets and the window actions. `sessions()` reports the session the agent runs in: console or Remote Desktop, connected or not, locked or not, the screen size and the scale.

**Version 2 requests are unchanged.** A request is a v3 request when it uses a v3 action, a `selector`, `text` or `image` target, or `snapshot` options. Only v3 requests get the v3 error codes and `error.detail`. Every other request gets exactly the codes and shapes it got before, whatever guard version the desk meta runs.

**Selectors.** `app` (the exe name, `notepad.exe`) and `window` (`title`, exact or with `*` and `?` when `titleMatch` is `wildcard`; `class`; `processName`) pick top-level windows. Each `path` node is a direct child, in the UI Automation control view, of the element the previous node matched; the first node is a child of the window. A node matches exactly on `role` (the UIA ControlType name, such as `Button` or `CheckBox`; spaces and case in the role are ignored), `name`, `automationId` and `className`. `index` picks one of the siblings that match the node's other conditions, in tree order. `find` and `highlight` return, for each match, the selector that finds it on its own.

**Text targets** match element names (`exact` by default, or `contains`) in the window in front, or in every window inside `region`. `source: "ocr"` and image targets need the desk-vision provider and are refused with `UNSUPPORTED_ON_DESK`.

**One match or nothing.** An action whose target matches no element, or more than one, is refused `TARGET_NOT_FOUND` with `detail.matches` and, for several, up to five `detail.candidates` (`detail.more: true` when there were more than five). A disabled element is `TARGET_NOT_FOUND` with `detail.reason: "disabled"`. Nothing is acted on.

| Action         | What it does                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `find`         | Up to `max` (default 10, at most 50) matches with refs, never acting. The refs replace the snapshot's; v3 refs carry a generation (`g7e3`), so an older ref is refused instead of naming another element.                                                                                         |
| `get`          | `name`, `text` (a document's text, else the value, else the name), `value` (Value, RangeValue, Toggle or the selection), `state` (enabled, visible, focused, checked, expanded, selected, readOnly), `bounds`, `attributes`. Password and secret-named fields read as `null`.                     |
| `invoke`       | UI Automation Invoke. An element without it is `UNSUPPORTED_ON_DESK` with `detail.reason: "no_pattern"`; use `click`.                                                                                                                                                                             |
| `set_value`    | UI Automation Value. Refused on password fields (`detail.reason: "password_field"`): secrets go through `secret_fill`.                                                                                                                                                                            |
| `toggle`       | Toggle, to `state` when given; returns `on`, `off` or `indeterminate`.                                                                                                                                                                                                                            |
| `select`       | Selects `item` by name inside a list or combo box (opening the combo box while it looks), or the target itself.                                                                                                                                                                                   |
| `expand`       | ExpandCollapse, to `expanded` (default) or `collapsed`.                                                                                                                                                                                                                                           |
| `list_windows` | Up to 200 titled windows, optionally of one app.                                                                                                                                                                                                                                                  |
| `open_app`     | Opens a **registered** application by name: App Paths, a Start menu shortcut, or a program in the Windows folder; never a path or a command line. See below.                                                                                                                                      |
| `close_app`    | Sends `WM_CLOSE` to the app's windows (optionally only those whose title contains `title`). The app may ask to save. The desktop and taskbar are never closed.                                                                                                                                    |
| `window_state` | Minimizes, maximizes or restores the front-most window of an app.                                                                                                                                                                                                                                 |
| `highlight`    | Draws a blue outline around the element on the machine's screen for `durationMs` (default 1,000, at most 3,000). Never acts.                                                                                                                                                                      |
| `snapshot`     | With `scope`, `depth`, `attributes` or `maxNodes`: the `desk-tree-v1` tree (default 2,000 nodes, at most 5,000, and at most about 3 seconds of walking; `truncated` says when it stopped early), each node with a ref, `depth` and `parentRef`. Without options: the version 2 result, unchanged. |

`click`, `type` and `scroll` also take `selector` and `text` targets.

**`open_app` rules.** The program is started with `CreateProcess` and an argument vector, never through a shell or a file association, and it inherits none of the helper's handles. A program that needs administrator rights is refused with `UNEXPECTED_WINDOW` (`detail.reason: "elevation_required"`) instead of raising a UAC prompt. Programs that run commands from their arguments (`cmd`, `powershell`, `pwsh`, `wscript`, `mshta`, `rundll32`, `explorer`, `python`, `node` and others) are refused with `SHELL_NOT_ALLOWED` (`command_runner`), and so are console programs such as `shutdown.exe` or `robocopy.exe` (`console_program`), so `open_app` never stands in for `shell`. **Arguments pass only to an app listed in `desk-windows.open-apps`** (`SHELL_NOT_ALLOWED`, `arguments_need_open_apps` otherwise), because an argument can make an application run another program (a browser's command-prefix switch, a script host given a script) or reach a remote share. When `desk-windows.open-apps` is set, only the listed apps open at all (`LOCAL_CONSENT_OFF`, `app '<name>' is not on the allow list`). The desk meta applies the consent subject's own app list on top. `open_app` waits up to 10 seconds for the new window, in short helper requests so other requests are still answered; with `waitForTitle` and no such window it answers `TIMEOUT`, without it an empty `windows` list.

**Locked screen and the secure desktop.** A v3 request on a locked screen is `DESK_UNAVAILABLE` (`detail.reason: "locked"`); while a UAC prompt shows (on the secure desktop, or on the desktop when UAC does not dim it) it is `UNEXPECTED_WINDOW`. A target window behind its own modal dialog, or covered by another window for an input action, is `UNEXPECTED_WINDOW` too. A version 2 request keeps `DESK_OFFLINE` and `TARGET_NOT_FOUND` for these.

**Coordinates.** Bounds in matches, tree nodes and windows, and text-target regions, are pixels of the screenshot, like point targets.

## Configuration

Set with `vibe config --set <key>=<value>`:

| Key                              | Default                                                       | Meaning                                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desk-windows.powershell`        | `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` | Windows PowerShell 5.1, as an absolute path to `powershell.exe`                                                                                                                           |
| `desk-windows.open-apps`         | unset: any registered application that does not run commands  | Comma-separated app names (`notepad,mspaint`). Only these may be opened with `open_app`, and only these take arguments. Read when the plugin starts: run `vibe restart` after changing it |
| `desk-windows.rdp-allowed-hosts` | unset: no local allow-list beyond built-in SSRF checks        | Comma-separated `host`, `host:port`, `*.domain` or `*.domain:port` entries allowed for the Remote Desktop (`mstsc`) application pack. Read at start: run `vibe restart` after changing it |

PowerShell 7 (`pwsh`) does not work: the helper needs the .NET Framework.

## Remote Desktop application pack (`mstsc`)

This package also ships the Windows Remote Desktop application pack (`RdpSessionManager`, registered as service `desk-windows`/`rdp` and exposed on `WindowsDeskBackend.rdp`, plus the data-only `REMOTE_DESKTOP_UI_PACK` descriptor for image/OCR targeting via `vibe-plugin-desk-vision`).

Security invariants (phase 5 threat review AP3):

- Hosts, ports, usernames, domains and passwords are strictly validated against control characters, CRLF/directive injection, shell metacharacters, path traversal, ambiguous IP encodings and SSRF targets (cloud metadata, link-local, unspecified, multicast, reserved and loopback by default).
- Temporary `.rdp` files never contain passwords, require NLA/CredSSP server authentication (`authentication level:i:1`, `enablecredsspsupport:i:1`), disable drive/clipboard/device redirection and bitmap persistence, are created exclusively (`O_EXCL`, mode `0600`) in a private per-session folder, and are locked with `icacls` to the current robot user's SID.
- Credentials are staged via `cmdkey.exe /generic:TERMSRV/<host>` using an argument array (`shell: false`, never shell interpolation) and deleted via `cmdkey.exe /delete:TERMSRV/<host>` in `finally` regardless of launch outcome or cancellation, together with zero-overwriting and unlinking the temporary `.rdp` file.
- A startup sweep (`sweepStale()`) cleans up any stale `.rdp` files and recorded `cmdkey` targets left behind by a hard crash or kill.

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
