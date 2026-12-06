# Repository conventions

## Branches
Name branches `<type>/<short-kebab-description>`, using Conventional Commits types:
`feat/`, `fix/`, `chore/`, `docs/`, `refactor/`, `test/`, `ci/`, `build/`, `perf/`.
Examples: `feat/qr-sign-in`, `fix/feed-timeout`, `chore/repo-standards`.
Never use a `claude/` prefix.

## Commits and pull requests
Commit messages and PR titles follow [Conventional Commits](https://www.conventionalcommits.org/):
`<type>(<optional scope>): <summary>`, e.g. `feat(podcasts): add download for offline play`.
Dependabot uses `chore(deps)` and `chore(actions)`.

## Releases
Bump `version` in package.json in a PR (e.g. `chore: release v0.2.0`) and merge it. In that PR, add the
release's notes to the top of `CHANGELOG.md` and to **What's new** in README.md, which keeps only
the latest two releases (drop the oldest there; CHANGELOG.md keeps every release). The Build
workflow on `main` sees a version with no release yet, creates tag `vX.Y.Z` and publishes a
GitHub Release with `decky-sidetracks.zip`. Releases are immutable. Releases only come from `main`: pushing a tag
starts nothing, a ruleset stops `v*` tags being moved or deleted, and the release job creates
the tag itself at the commit it built and refuses to publish if the tag points anywhere else.

## Decky platform rules
Read `docs/DECKY_PLATFORM_NOTES.md` before changing networking, the backend or playback.
In short:
- `main.py` runs in Decky's frozen PyInstaller Python. It stores data, serves the phone
  sign-in endpoint, checks that feed hosts resolve to public addresses and copies Widevine into
  Steam's browser profile for full-length songs (`asyncio`, `socket`, `json`, `os`, `time`, `typing`). Any other import can stop the backend from starting; a dead backend makes
  every UI call hang. `tests/test_backend.py` enforces an import allowlist.
- Only names from Decky's `decky` module exist, e.g. `decky.DECKY_PLUGIN_SETTINGS_DIR`.
- Web requests go through `fetchNoCors` from `@decky/api` (`src/lib/apple.ts`), never Python.
  Exception: Apple Music API calls that carry the sign-in use plain `fetch` (`src/lib/library.ts`),
  because Decky's proxy logs request headers at debug level.
- Keep `dist/index.js` a single file: no dynamic `import()`.

## Checks before opening a PR
- `pnpm typecheck && pnpm build`
- `python -m unittest discover tests`
- `ruff check .`
- `pnpm build:harness && pnpm test:ui` (end-to-end harness, see docs/DECKY_PLATFORM_NOTES.md)
