# AGENTS.md

## Project

An OpenCode 2 plugin, published to npm as `opencode-smart-compaction`, that writes compaction checkpoints in the Smart Compaction format through the session `compaction` hook. Read `docs/ARCHITECTURE.md` before changing hook behavior.

## Commands

- `bun run validate`: typecheck and tests. Run it before every commit. CI runs it with the versions in `mise.toml`, through `mise exec --locked --`.
- `bun run pack:inspect`: check the npm payload after changing `package.json` or `files`.

## Critical patterns

- Target the OpenCode 2 plugin API only (`{ id, setup }`); do not add a V1 `server()` entrypoint.
- Import only types from `@opencode/plugin`. It stays a dev and optional peer dependency, never a runtime dependency.
- The hook fails open: when every model attempt errors or returns a summary without all six sections, leave `event.result` unset so OpenCode compacts with its own prompt.
- `src/subagents.ts`, `src/session.ts` and `src/recent.ts` read OpenCode's stored messages and generated text, which change without notice. On every OpenCode upgrade, go through the checklist in `docs/DEVELOPMENT.md`.
- `src/recent.ts` must only trim a checkpoint whose kept turns were included in its summary. Never change stored history to bound requests.
- The 95% threshold only works when OpenCode's `compaction.buffer` is below 5% of the window; keep the README's buffer guidance in step with any threshold change.
- Prompt strings contain literal XML-style tags. Verify them with `grep` on the file, since some editing tools hide them in their display.
- Test a change live from an installed package (npm or a Git commit). A local re-export wrapper doesn't check packaging.

## Releases

Bump `version` in `package.json` with every functional change. In the upstream repository, pushing it to `main` publishes to npm (`docs/DEVELOPMENT.md`, "Releases"). A fork can't publish, so its users install a pinned commit: `github:<owner>/opencode-smart-compaction#<commit>`.
