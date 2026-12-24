# safari-browse

Safari browser automation MCP server and CLI powered by [Blood](https://github.com/anomalyco/blood), a Unix domain socket relay, a macOS `SafariWebExtensionHandler` native messaging bridge, and a first-party DOM snapshot and selector engine (`safari-ext/src/helpers/`). Single pure-Blood binary with zero `unsafe`, zero FFI, and zero external Blood or npm dependencies.

## Architecture

```mermaid
flowchart TD
    client["MCP Client (Antigravity / OpenCode / Claude Code / Codex / Cursor) or CLI"]
    subgraph binary["safari-browse (Blood 0.0.22 binary)"]
        relay["sb.relay — tab ownership, origin policy, multi-profile routing, sandboxed upload"]
        core["sb.core — shared types, JSON helpers, URL policy, screenshot diff, tool schemas"]
        transport["sb.transport — Unix domain socket (mode 0600, peer UID check)"]
        relay --- core
        relay --- transport
    end
    subgraph app["SafariBrowse.app / SafariBrowseExtension.appex"]
        handler["SafariWebExtensionHandler.swift — POSIX AF_UNIX client"]
        bg["background-bundle.js — long-poll client, profile registry, webRequest, screenshot guards"]
        content["content-bundle.js — allowlisted RPC, DOM snapshot/selector engine, synthetic input, upload"]
        handler --- bg
        bg --- content
    end

    client -->|"stdio (MCP) / loopback HTTP (127.0.0.1:19989)"| relay
    transport <-->|"Unix socket — newline-delimited JSON (hello / poll / reply / event)"| handler
```

- **Fail-closed `eval`**: The content script exposes a strict allowlisted RPC dispatcher. `eval` runs strictly in the page `MAIN` world via `browser.scripting.executeScript({ world: "MAIN" })`. Isolated-world `eval` is refused; when a page's CSP blocks `unsafe-eval` in the `MAIN` world, `eval` fails closed with an actionable refusal error.
- **Read-only agent `settings` vs CLI `set`**: The agent-accessible `settings` tool in MCP is strictly read-only. Security settings (such as `allowVisibleCapture` and `idleTabTtlMs`) can only be mutated by the human operator via CLI `safari-browse set <key> <val>`, which sends an authenticated `POST /settings` request to the loopback control API.
- **Loopback HTTP auth**: On startup, `safari-browse serve` generates a per-boot random 256-bit bearer token written with mode `0600` to `<state_dir>/relay.token` (overridable via `SAFARI_BROWSE_TOKEN` or `SAFARI_BROWSE_TOKEN_FILE`). The control API rejects non-loopback `Host` headers, `Origin` headers, and non-`none` `Sec-Fetch-Site`, requires `Authorization: Bearer <token>` on all endpoints except `GET /version`, requires `POST` + `Content-Type: application/json` on `/tools/call` and `/settings`, and requires `POST` on `/shutdown`.
- **Batched `snapshotCapture`**: Combines helper installation, ARIA snapshot capture, and ref registration in a single content-script round trip using the first-party DOM snapshot and selector engine to minimize Safari background-tab IPC latency.
- **Pure offline Nix builds**: `safari-browse` depends solely on Blood's standard library (zero external Blood or npm dependencies, zero `std.Unsafe`, zero FFI), and the Safari Web Extension is bundled with `esbuild` (provided by Nix, zero `node_modules`). Both `packages.aarch64-darwin.safari-browse` and `packages.aarch64-darwin.extension` build purely inside the offline Nix sandbox with Blood `0.0.22` pinned in `flake.nix`.
- **Multi-profile aware**: Because Safari shares `browser.storage.local` across profiles, on macOS 14+ `SafariWebExtensionHandler` returns the per-profile `SFExtensionProfileKey` UUID via `getProfileKey` to deterministically isolate profiles in `storage.local` (falling back to `storage.session` + manual selector when unavailable). Targets can be selected with `--browser <profile>`.

## Quickstart

### Option A: Install from a signed & notarized release (recommended)

1. Download `SafariBrowse-<version>-arm64.dmg` (and optionally `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/ncwade/safari-browse/releases).
2. Open the DMG and drag **SafariBrowse.app** into `/Applications` or `~/Applications`.
3. Launch **SafariBrowse.app** once to register the embedded Safari Web Extension.
4. Symlink the bundled CLI binary onto your `PATH`:

   ```bash
   mkdir -p ~/.local/bin
   ln -sf /Applications/SafariBrowse.app/Contents/Helpers/safari-browse ~/.local/bin/safari-browse
   safari-browse version
   ```

   *(Use `~/Applications/SafariBrowse.app` in the path above if you installed it there.)*

Then continue to [Safari Setup](#safari-setup) and [MCP Client Setup](#mcp-client-setup).

### Option B: Build from source (Nix + Xcode)

#### Prerequisites

- **macOS 14.0+ (Sonoma)** on Apple Silicon (`aarch64-darwin`)
- **[Nix](https://nixos.org/)** with flakes enabled (`flake.nix` pins Blood `0.0.22` and provides `esbuild`, Node.js, `jq`, `git`, and `curl` via `nix develop` — zero `node_modules`)
- **Xcode** (`/usr/bin/xcodebuild`, `/usr/bin/swift` — used outside the Nix sandbox to build `SafariBrowse.app` and run `nix run .#test-webkit` and `nix run .#test-swift`)

#### 1. Build and install `SafariBrowse.app`

`nix run .#build-safari-app` uses the Nix-built `safari-browse` binary and Safari Web Extension bundle, compiles `SafariBrowse.app` using system Xcode outside the Nix sandbox, embeds the CLI binary at `SafariBrowse.app/Contents/Helpers/safari-browse` alongside the sandbox-inheriting relay helper `Contents/Helpers/safari-browse-relay`, and installs the app into `~/Applications/SafariBrowse.app`.

For persistent local signing (required for live Safari automation and so Safari remembers the extension across rebuilds):

```bash
DEVELOPMENT_TEAM=<YOUR_TEAM_ID> nix run .#build-safari-app -- --bundle-id com.yourname.safari-browse
```

> **Self-signing `--bundle-id` & App Group note:** Apple Developer App IDs (`com.ncwade.safari-browse` and `com.ncwade.safari-browse.extension`) are globally unique across all Apple Developer accounts. When building from source or a fork under your own `DEVELOPMENT_TEAM`, pass `--bundle-id <reverse-dns-id>` (for example `com.yourname.safari-browse`; the embedded extension automatically uses `<bundle-id>.extension`). App Groups (`<TEAM_ID>.com.ncwade.safari-browse`) are scoped to your team ID and are auto-discovered by `safari-browse serve`. If you override the App Group with `--app-group <GROUP_ID>`, set `SAFARI_BROWSE_APP_GROUP=<GROUP_ID>` when running `safari-browse serve` so the relay binds the matching `~/Library/Group Containers/<GROUP_ID>/s.sock` socket.

For unsigned local/CI verification builds only:

```bash
nix run .#build-safari-app -- --ad-hoc
```

Launch `~/Applications/SafariBrowse.app` once to register the embedded `SafariBrowseExtension.appex` with Safari.

macOS requires Safari Web Extension `.appex` bundles to be App Sandboxed, so `nix run .#build-safari-app` always builds with App Sandbox enabled. When `DEVELOPMENT_TEAM=<TEAM_ID>` is set (and `--ad-hoc` is not passed), it automatically configures App Group `<TEAM_ID>.com.ncwade.safari-browse` and shares the relay socket at `~/Library/Group Containers/<TEAM_ID>.com.ncwade.safari-browse/s.sock`; `safari-browse serve` auto-discovers that socket when `SAFARI_BROWSE_SOCKET` is unset (otherwise falling back to `~/.local/state/safari-browse/relay.sock`).

> **`--ad-hoc` caveat:** Ad-hoc builds have no `DEVELOPMENT_TEAM` or shared App Group container, so the App Sandboxed `.appex` cannot open the unsandboxed relay socket at `~/.local/state/safari-browse/relay.sock` (App Sandbox container socket mismatch). Use `--ad-hoc` only for build/CI verification; use `DEVELOPMENT_TEAM=<TEAM_ID>` for live local Safari automation, or `DEVELOPMENT_TEAM=<TEAM_ID> nix run .#build-safari-app -- --developer-id --bundle-id <reverse-dns-id>` for Developer ID distribution.

#### 2. Expose the bundled `safari-browse` CLI

Symlink the bundled helper binary onto your `PATH` (configurable with `-- --app <path>` and `-- --bin-dir <dir>`) and verify its version:

```bash
nix run .#install-cli
```

This symlinks `~/Applications/SafariBrowse.app/Contents/Helpers/safari-browse` into `~/.local/bin/safari-browse` and prints `safari-browse version`. You can also invoke `~/Applications/SafariBrowse.app/Contents/Helpers/safari-browse` directly.

Using the bundled binary keeps the CLI/relay and the Safari Web Extension always version-matched. The relay spawns automatically on demand on the first CLI or MCP request via LaunchServices (`SafariBrowse.app --relay` launching the sandbox-inheriting `Contents/Helpers/safari-browse-relay` helper) when no explicit socket, token, or files override is set, so macOS attributes App Group container access to `SafariBrowse.app` without requiring Full Disk Access or an always-on background daemon.

For standalone builds or interactive development with Nix:

```bash
# Pure offline Nix sandbox builds
nix build                 # ./result/bin/safari-browse
nix build .#extension     # ./result/share/safari-browse/extension/
nix run .#build-ext       # writes dist-safari/extension/ locally

# Enter the dev shell with pinned Blood 0.0.22, esbuild, and Node.js on PATH
nix develop
blood build --release -o dist/safari-browse app
```

## Safari Setup

1. Open **Safari → Settings → Extensions** and enable **Safari Browse** in **each Safari profile** you want to automate (Safari manages extension enablement and permissions per profile).
2. Click the extension toolbar icon (or **Edit Websites...** in Settings) to grant per-site website access. When website access is missing on an `http://` or `https://` tab, tool errors report the blocked domain and point to **Safari → Settings → Extensions**.
3. On macOS 14+, each Safari profile automatically gets a distinct `profileId` via `SFExtensionProfileKey` (shared `browser.storage.local` is mapped deterministically without collisions). You can still give each profile a readable **profile name** (e.g., `work`, `personal`) in the extension popup. Target a specific profile from the CLI or tools with:

   ```bash
   safari-browse profiles
   safari-browse navigate https://example.com --browser work
   ```

4. **Screenshots (opt-in):** Safari only provides `browser.tabs.captureVisibleTab` for the currently active tab. Screenshots are disabled by default. To enable them, turn on **Allow active-tab screenshots** in the extension popup/options AND enable it on the relay (`safari-browse set allowVisibleCapture true` or `SAFARI_BROWSE_ALLOW_VISIBLE_CAPTURE=1`). Pass explicit `focusTab: true` if you want the relay to focus the tab before capturing.

## MCP Client Setup

`safari-browse mcp` exposes the **22 supported Safari tools** via MCP `tools/list` (`navigate`, `snapshot`, `click`, `fill`, `type`, `press`, `select`, `hover`, `drag`, `scroll`, `wait_for`, `eval`, `upload`, `screenshot`, `screenshot_diff`, `network`, `handoff`, `demonstrate`, `webmcp`, `tabs`, `status`, `settings`). Direct `tools/call` invocations of unsupported tools (`dialog`, `emulate`, `console`, `recording`) return honest `Unsupported` errors.

The snippets below assume `safari-browse` is on your `PATH` (symlinked from `~/Applications/SafariBrowse.app/Contents/Helpers/safari-browse`); you can also point the command directly at `/Users/<you>/Applications/SafariBrowse.app/Contents/Helpers/safari-browse`. `safari-browse mcp` spawns the relay automatically on demand.

### Antigravity

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "safari-browse": {
      "command": "safari-browse",
      "args": ["mcp"]
    }
  }
}
```

### OpenCode

Add to `opencode.json`:

```json
{
  "mcp": {
    "safari-browse": {
      "type": "local",
      "command": ["safari-browse", "mcp"]
    }
  }
}
```

### Claude Code

Register via the CLI:

```bash
claude mcp add safari-browse -- safari-browse mcp
```

Or add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "safari-browse": {
      "command": "safari-browse",
      "args": ["mcp"]
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in your workspace):

```json
{
  "mcpServers": {
    "safari-browse": {
      "command": "safari-browse",
      "args": ["mcp"]
    }
  }
}
```

### Codex

Register via the CLI:

```bash
codex mcp add safari-browse -- safari-browse mcp
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SAFARI_BROWSE_PORT` | `19989` | Loopback HTTP control API port (`127.0.0.1:<port>`). Must be `1`–`65535`; invalid values fall back to `19989`. |
| `SAFARI_BROWSE_SOCKET` | Auto-discovered `~/Library/Group Containers/*.com.ncwade.safari-browse/s.sock`, else `~/.local/state/safari-browse/relay.sock` (or `/tmp/safari-browse-<uid>/relay.sock` if `$HOME` is unset) | Explicit Unix domain socket path for native messaging (`< 104` bytes on macOS). Takes precedence over `SAFARI_BROWSE_APP_GROUP` and auto-discovery. |
| `SAFARI_BROWSE_APP_GROUP` | Unset (auto-discovers `*.com.ncwade.safari-browse`) | Custom App Group identifier used by `safari-browse serve` to locate `~/Library/Group Containers/<GROUP_ID>/s.sock` when `SAFARI_BROWSE_SOCKET` is unset (if the container directory exists). Accepts ASCII letters, digits, `.`, `_`, and `-`. |
| `SAFARI_BROWSE_FILES_DIR` | `~/.local/state/safari-browse/files` (or `/tmp/safari-browse-<uid>/files` if `$HOME` is unset) | Default directory and sandboxed root for the `upload` tool. Should point to a user-owned, non-shared directory. |
| `SAFARI_BROWSE_ALLOW_VISIBLE_CAPTURE` | Unset (`false`) | Set to `1`, `true`, `yes`, or `on` to enable opt-in active-tab screenshots at relay startup (also requires enabling active-tab screenshots in the extension popup/options). |
| `SAFARI_BROWSE_TOKEN` | Unset (random 256-bit hex token generated per boot) | Explicit bearer token for the loopback HTTP control API. Overrides random token generation in `safari-browse serve` and overrides file lookup in CLI/MCP clients. |
| `SAFARI_BROWSE_TOKEN_FILE` | `~/.local/state/safari-browse/relay.token` (or `/tmp/safari-browse-<uid>/relay.token` if `$HOME` is unset) | File path where `safari-browse serve` writes the bearer token (mode `0600`) and where CLI/MCP clients read it when `SAFARI_BROWSE_TOKEN` is unset. |

## Capability Comparison vs `anomalyco/browse`

| Feature | `safari-browse` (Safari Web Extension) | `anomalyco/browse` (Chromium / Firefox) |
| --- | --- | --- |
| Navigation, tabs, history, frames | Supported | Supported |
| ARIA snapshots & refs | Supported (first-party engine, batched `snapshotCapture`) | Supported |
| Synthetic input (`click`, `fill`, `type`, `press`, `select`, `hover`, `drag`, `scroll`) | Supported | Supported |
| `eval` (page `MAIN` world) | Supported (`scripting.executeScript`, fails closed on CSP) | Supported |
| `eval` (isolated world) | Refused (disabled for security) | N/A |
| `upload` (`<input type=file>`) | Supported (`DataTransfer`) | Supported |
| `upload` (native file chooser button) | Refused | Supported via CDP |
| Embedded JS execution runtime | Not included (exposes plain typed MCP tools directly) | Supported (`execute`) |
| `screenshot` / `screenshot_diff` | Opt-in active tab only (`captureVisibleTab`) | Background/full-page capable |
| `network` / `network_quiet` | Observe-only metadata + redaction (`webRequest`) | Full CDP/WebExtension network control |
| Multi-profile routing (`--browser`) | Supported (namespaced storage + profile selector) | Supported |
| `dialog` (alert/confirm/prompt interception) | Unsupported (returns `Unsupported`) | Supported |
| `emulate` (viewport/UA/device/network throttling) | Unsupported (returns `Unsupported`) | Supported |
| `console` (browser console log streaming) | Unsupported (returns `Unsupported`) | Supported |
| `recording` (video/trace capture) | Unsupported (returns `Unsupported`) | Supported |

## Verification

Run the pure offline Nix sandbox checks and all verification suites from the repository root:

```bash
# Pure offline Nix sandbox checks (Blood check/lint/test + extension unit tests)
nix flake check

# Run all verification suites (Blood, extension, WebKit WKWebView smoke, Swift bridge, E2E)
nix run .#test

# Or run individual suites:
nix run .#test-blood     # blood check && blood lint && blood test
nix run .#test-ext       # extension build + unit tests
nix run .#test-webkit    # real WebKit (WKWebView) smoke test (tests/webkit/smoke.swift)
nix run .#test-swift     # macOS UnixSocketBridge Swift tests
nix run .#test-e2e       # end-to-end CLI, multi-profile, and MCP stdio tests

# Verify the Xcode app bundle build without touching ~/Applications
nix run .#build-safari-app -- --ad-hoc --no-install
```

## Cutting a Signed & Notarized Release

`nix run .#release` builds a Developer ID–signed `SafariBrowse.app`, packages it into `dist/release/SafariBrowse-<version>-arm64.dmg`, signs and notarizes the DMG, writes `dist/release/SHA256SUMS.txt`, and optionally publishes a GitHub Release via `gh`. Your Developer ID private key and notarization credentials stay in your local macOS Keychain.

Store notarization credentials once:

```bash
xcrun notarytool store-credentials <PROFILE> \
  --apple-id <APPLE_ID> \
  --team-id <TEAM_ID>
```

Build, notarize, and staple locally:

```bash
DEVELOPMENT_TEAM=<TEAM_ID> NOTARY_PROFILE=<PROFILE> nix run .#release
```

Pass `-- --publish` (or `-- --draft`) to create the `v<version>` GitHub Release with both artifacts attached.

## Security

See [SECURITY.md](SECURITY.md) for supported versions, private vulnerability reporting instructions, and a summary of the security architecture and trust boundaries.

## Contributing

This repository is **not accepting pull requests or external contributions** — see [CONTRIBUTING.md](CONTRIBUTING.md). The project is MIT-licensed and you are welcome to fork it for your own use.

## Acknowledgements

- [`anomalyco/browse`](https://github.com/anomalyco/browse) — tool surface and protocol design inspiration.
- [`anomalyco/blood`](https://github.com/anomalyco/blood) — compiler, language, and standard library powering the native binary.

## License

MIT — see [LICENSE](LICENSE).
