---
name: Bug report
about: Report a reproducible bug in safari-browse
title: "[bug] "
labels: bug
---

<!--
- For security vulnerabilities, do NOT open a public issue — see SECURITY.md.
- Note: this repository is not accepting pull requests or external contributions (see CONTRIBUTING.md).
-->

## Environment

- **macOS version:** (e.g. macOS 15.x on Apple Silicon)
- **Safari version:** (e.g. Safari 18.x)
- **Nix setup:** (`nix --version`; `nix run .#build-safari-app` / `nix build` / `nix develop`)
- **`safari-browse version`:**
- **`blood --version`:** (e.g. `0.0.22`)
- **Signing mode:** (`DEVELOPMENT_TEAM` Apple Development / `--developer-id` / `--ad-hoc`)
- **Custom `--bundle-id` or `--app-group` used?** (yes/no)

## Steps to Reproduce

1.
2.
3.

## Expected Behavior

What did you expect to happen?

## Actual Behavior

What happened instead? Include exact error messages.

## Diagnostics

Paste the output of `safari-browse status --json` (redact any sensitive tab URLs or titles):

```json

```
