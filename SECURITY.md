# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub issues.**

Report suspected vulnerabilities privately using [GitHub Private Vulnerability Reporting](https://github.com/ncwade/safari-browse/security/advisories/new) (**Security → Advisories → Report a vulnerability**).

Please include:

- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or a proof of concept.
- Your macOS, Safari, and `safari-browse` versions (and signing mode, if relevant).

## Security Architecture & Trust Boundaries

`safari-browse` is designed for local, single-user Safari automation with explicit defense-in-depth boundaries:

- **Loopback-only HTTP control API & per-boot bearer token**: `safari-browse serve` binds strictly to `127.0.0.1` (default port `19989`). On startup, it generates a random 256-bit (64-hex-char) bearer token (overridable via `SAFARI_BROWSE_TOKEN`) and writes it with mode `0600` to `~/.local/state/safari-browse/relay.token` (parent directories created mode `0700`; path overridable via `SAFARI_BROWSE_TOKEN_FILE`, unlinked on clean shutdown). Every endpoint except `GET /version` requires `Authorization: Bearer <token>` verified in constant time.
- **DNS-rebinding & CSRF protection**: The loopback HTTP server validates `Host` against `127.0.0.1:<port>` or `localhost:<port>`, rejects requests carrying an `Origin` header, rejects non-`none` `Sec-Fetch-Site` headers, requires `POST` + `Content-Type: application/json` on `/tools/call` and `POST /settings`, and requires `POST` on `/shutdown`.
- **Unix domain socket isolation & sandboxed relay host**: Native messaging between `SafariBrowseExtension.appex` and `safari-browse serve` runs over a local Unix domain socket (`~/Library/Group Containers/<TEAM_ID>.com.ncwade.safari-browse/s.sock` for signed App Group builds, or `~/.local/state/safari-browse/relay.sock` fallback) created with mode `0600` (new parent directories mode `0700`). When no explicit socket, token, or files override is set, the CLI auto-starts the relay via LaunchServices (`SafariBrowse.app --relay`), which runs the sandbox-inheriting `Contents/Helpers/safari-browse-relay` helper inside `SafariBrowse.app`'s App Sandbox (with App Group, `network.server`, and a scoped home-relative read-write temporary exception for `/.local/state/safari-browse/` so unsandboxed clients can read `relay.token` and share the default upload directory). Standalone `Contents/Helpers/safari-browse` remains unsandboxed for direct CLI/MCP use. The relay probes an existing socket before unlinking to prevent hijacking a live daemon and verifies the connecting peer's effective UID on every connection.
- **Tab ownership & origin scoping**: Agents can only drive tabs created by `safari-browse`, their popups, or tabs explicitly lent by the user. `allowedOrigins` and `readOnly` policies are enforced fail-closed against live tab and frame URLs.
- **Fail-closed `MAIN`-world `eval`**: The content script exposes only a strict allowlisted RPC dispatcher. `eval` executes exclusively in the page `MAIN` world via `browser.scripting.executeScript({ world: "MAIN" })`. Isolated-world `eval` is refused; when a page's Content Security Policy blocks `unsafe-eval`, `eval` fails closed with a refusal error.
- **Read-only agent `settings`**: The MCP `settings` tool is strictly read-only. Security settings (`allowVisibleCapture`, `idleTabTtlMs`) can only be changed by the human operator via `safari-browse set <key> <val>` (`POST /settings`) or startup environment variables.
- **Sandboxed upload roots**: File uploads resolve canonical paths against configured `fileRoots` (default `~/.local/state/safari-browse/files`, configurable via `SAFARI_BROWSE_FILES_DIR`, which should point to a user-owned, non-shared directory), reject `..` traversal, NUL bytes, symlink escapes, and non-regular files (opened with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`), and cap raw file size at 2.5 MiB (`2,621,440` bytes).
- **Opt-in active-tab screenshots**: Disabled by default (`allowVisibleCapture: false`). Capturing screenshots requires explicit opt-in in both the Safari extension popup/options and the relay (`safari-browse set allowVisibleCapture true` or `SAFARI_BROWSE_ALLOW_VISIBLE_CAPTURE=1`), and is restricted to the active visible tab.
- **Network metadata redaction**: The observe-only `network` tool redacts sensitive HTTP headers (cookies, authorization headers, tokens, API keys) and sensitive URL query parameters.
- **Minimal attack surface**: The `safari-browse` binary is pure Blood with zero `unsafe`, zero FFI, and zero external Blood or npm dependencies.
