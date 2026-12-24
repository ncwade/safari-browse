# Agent Guidelines

## Commit Messages

All commits **must** follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

- Allowed types: `feat`, `fix`, `refactor`, `docs`, `test`, `ci`, `build`, `perf`, `chore`.
- Use an imperative, lowercase description with no trailing period (e.g. `fix(relay): enforce live origin check on about:blank subframes`).
- Mark breaking changes with `!` after `<type>[scope]` or a `BREAKING CHANGE:` footer.
- When squashing or amending history, keep the resulting commit message compliant with Conventional Commits.

## Project Invariants

- **Nix-first toolchain**: Run checks and builds via Nix (`nix flake check`, `nix run .#test`, and `nix run .#build-safari-app -- --ad-hoc --no-install`).
- **Zero `unsafe` & zero external deps**: Keep `app/` and `pkg/` free of `unsafe` and external Blood/npm dependencies (`esbuild` is provided by Nix). `blood lint` must report `0` findings.
- **Reverse-DNS identifiers**: Default identifiers use `com.ncwade.safari-browse` (`com.ncwade.safari-browse.extension`, App Group `<TEAM_ID>.com.ncwade.safari-browse`).
- **Single protocol source of truth**: Define shared wire protocol constants in `protocol.json` and keep Blood, JavaScript (`safari-ext/`), and Swift (`macos-app/`) in parity.
- **Security & CI**: Keep GitHub Actions pinned to full 40-char commit SHAs and owner-only (`push` on `main` / `workflow_dispatch`, guarded by `github.repository == 'ncwade/safari-browse' && github.actor == 'ncwade'`). Never include `pull_request` or `pull_request_target` triggers.
