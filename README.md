# @vibecontrols/vibe-plugin-desk-windows

The Windows provider for BotManor Stewards desks. It lets a Steward use a person's own Windows PC through the VibeControls agent, behind the common desk API of [`@vibecontrols/vibe-plugin-desk`](https://github.com/Algoshred/vibe-plugin-desk). Actions reach the PC over the agent's command channel, so no public tunnel is needed.

Install it next to the desk meta plugin. The meta routes actions here and enforces fencing, idempotency, timeouts, the workspace folder, local consent and the kill switch. This plugin drives the desktop.

## Release and signing

This plugin hands a person's own machine to a Steward, so every release is signed (BOFF-16561, BotManor spec 10 §8 T7). The agent loads a desk plugin only with a valid `vibe-plugin.sig.json` from a key in its trust root.

- Every push to `main` runs `.github/workflows/release.yml`. It stamps the next free CalVer version, runs `boff sanity --force`, builds, signs the package with the `VIBE_PLUGIN_SIGNING_KEY` secret under the key id in the `VIBE_PLUGIN_SIGNING_KEY_ID` variable, checks the packed tarball the way the agent does, and publishes it to npm through npm trusted publishing (GitHub Actions OIDC, no npm token).
- npm trusts the calling file: `@vibecontrols/vibe-plugin-desk-windows` needs a trusted publisher for `Algoshred/vibe-plugin-desk-windows` and `release.yml`. A package that was never published needs its first publish by hand before the trusted publisher can be added.
- `npm-unpublish.yml` documents unpublish and deprecate; npm tokens can no longer perform them, so a maintainer runs them from their own npm session.

### First release (one-time, by hand)

The package has not been published yet, so the first release needs two people-only steps before the workflow can publish on its own. Do them in this order:

1. **Add the signing key.** A holder of the release key adds the repository secret `VIBE_PLUGIN_SIGNING_KEY`: the same Ed25519 PKCS#8 PEM, for key id `vc-plugins-2026-11`, that `vibe-plugin-desk-macos` uses (`gh secret set VIBE_PLUGIN_SIGNING_KEY -R Algoshred/vibe-plugin-desk-windows < key.pem`). Until it exists, every release run stops at "Sign the plugin package" with `PLUGIN_SIGNING_KEY is not set`. Do not clear the `VIBE_PLUGIN_SIGNING_KEY_ID` variable to get past it: desk plugins must be signed.
2. **Publish the first signed build.** A maintainer with publish rights on the `@vibecontrols` scope, signed in to npm with 2FA, publishes from a clean checkout of `main`. Never publish an unsigned tarball. Like the release workflow, the steps below build once, sign, pack once with `--ignore-scripts`, and publish that exact tarball with `--ignore-scripts`. A plain `npm publish` would run `prepublishOnly` and `prebuild`, delete and rebuild `dist/` after signing, and could ship files the signature does not cover.

   ```bash
   bun install --frozen-lockfile
   npm version <next CalVer, e.g. 2026.1202.1> --no-git-tag-version
   bun run build
   export PLUGIN_SIGNING_KEY="$(cat key.pem)"
   # Sign the built package, then pack it for real and verify the unpacked tarball.
   bun .github/actions/ci-workflows/node-lib/sign-plugin/sign.ts sign --dir . --key-id vc-plugins-2026-11
   bun .github/actions/ci-workflows/node-lib/sign-plugin/sign.ts verify --dir .
   unset PLUGIN_SIGNING_KEY
   # Pack the signed files once, confirm the signature is inside, and publish that tarball.
   TARBALL="$(npm pack --ignore-scripts --json | jq -r '.[0].filename')"
   tar -tzf "$TARBALL" | grep -x 'package/vibe-plugin.sig.json'
   npm publish "./$TARBALL" --access public --ignore-scripts
   ```

3. **Register the trusted publisher.**

   ```bash
   npm trust github @vibecontrols/vibe-plugin-desk-windows --file release.yml --repo Algoshred/vibe-plugin-desk-windows --allow-publish --yes
   ```

4. **Prove the workflow publishes.** Within two days, run the Release workflow from the Actions tab (`workflow_dispatch`). Check that it publishes the next version over OIDC, and that the finalize job tags the release and creates the GitHub Release.

Publishing does not offer the plugin to anyone. It is not in the agent's plugin catalog, and not in the desk meta's provider list. Enabling it is a separate change that:

1. catalogues the package in the agent as `trusted: false` with a pinned `integrity`;
2. adds it to the desk meta's `DESK_PROVIDERS` as opt-in, with no `defaultOn`.

## How it works

The plugin starts **one helper process** per desk and keeps it for as long as the agent runs. The helper is `helper/desk_windows_helper.ps1`. It runs in Windows PowerShell 5.1, compiles `helper/DeskWindowsHelper.cs` in memory, and speaks JSON over stdin and stdout, one object per line.

The helper:

- reads the screen through **UI Automation**;
- acts on a ref through **UI Automation** first: a left click uses the element's Invoke, Toggle or SelectionItem pattern, a scroll its Scroll pattern (or a scrollable ancestor's), and `type` focuses the element through UI Automation. This works when the window cannot come to the front or another window covers the element;
- falls back to **`SendInput`**, as a person's mouse and keyboard would, for points and windows, right and double clicks, keys, the text of `type` (UI Automation can only replace a whole value, not type at the caret), and any element without a fitting pattern;
- takes screenshots with the **GDI+ screen capture API** (`Graphics.CopyFromScreen`).

Starting PowerShell costs one to three seconds, so it happens once. A helper that stops answering, for example behind a hung application, is stopped and started again on the next action.

## Actions

| Action         | What it does                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenshot`   | PNG of every monitor. Password fields and fields labelled as secrets are boxed out in black before the image leaves the helper.              |
| `snapshot`     | The windows, and the controls on screen, each with a ref (`e1`, `e2`, ...). Password values are never read.                                  |
| `click`        | Clicks a ref, a point or a window. Takes `button` and a double-click `count`.                                                                |
| `type`         | Types text, after focusing a ref, point or window if one is given. Newline is Enter, tab is Tab.                                             |
| `key`          | Presses keys in Playwright syntax, for example `Enter`, `Control+a` or `Shift+ArrowDown`.                                                    |
| `scroll`       | Turns the wheel by `dx`/`dy` pixels (100 pixels a notch), over a ref, point or window if one is given.                                       |
| `focus_window` | Brings the front-most window of a process to the front. `app` is the process name (`notepad` or `notepad.exe`), `title` a part of the title. |
| `shell`        | Runs a command with `cmd.exe /d /s /c` in the workspace folder. A command that overruns is ended with its whole process tree.                |
| `read_file`    | Reads a file in the workspace folder.                                                                                                        |
| `write_file`   | Writes a file in the workspace folder.                                                                                                       |

`navigate` and `secret_fill` are browser actions. The meta refuses them for this provider.

**Coordinates.** Point targets and snapshot bounds are physical pixels of the screenshot. `(0, 0)` is the screenshot's top left corner, also with several monitors.

**Refs.**

- Refs come from the last `snapshot`.
- Before each use, a ref is checked again: its window is still open, and it is still on screen.
- A ref or window target that another window covers is refused.
- A failed check returns `TARGET_NOT_FOUND`: take a new snapshot.

**What Windows does not allow.**

- Input to windows of programs running as administrator is blocked by Windows (UIPI).
- Nothing can be driven while the screen is locked or a UAC prompt is showing.

Both return `DESK_OFFLINE`; they are not silently ignored.

**What the helper and commands inherit.** The helper and `shell` commands get a short allow-list of the agent's environment (`SystemRoot`, `PATH`, `TEMP`, `USERPROFILE`, ...), never the agent's own tokens.

## Configuration

Set with `vibe config set <key> <value>`:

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
