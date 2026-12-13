# CPPO — Project Briefing

## Project and current phase

CPPO (*Claude Parallel Profile Orchestration*) is a zero-runtime-dependency TypeScript VS Code extension (`extensionKind: ["workspace"]`, `activationEvents: ["*"]`) and companion to Claude Code. It isolates a Claude account (`CLAUDE_CONFIG_DIR`) and provider per window with shared history (`~/.claude-shared`), and runs a localhost MCP server (`cppo`) so the lead Claude orchestrates `delegate` consultations, worktree tasks, DAG plans (`start_plan`), cross-reviews, lead-edit reviews (`review_changes`), visual checks, and scorecards across Anthropic login/API key, Z.ai GLM, Poe, custom gateways, OpenAI Codex, and Google AI (`agy`).

- **Platform**: Universal `.vsix`, active only on **Linux** (desktop, WSL, Remote-SSH, dev containers); inert on macOS/native Windows (`src/extension.ts`). Disabled in virtual workspaces; limited in Restricted Mode (`package.json`).
- **Phase**: Actively maintained extension on the VS Code Marketplace and GitHub Releases; core orchestration (checks, cross-review + fix loop, scorecards, briefings + review lessons, plans, visual checks, lead-edit review) is shipped. Unverified end-to-end paths: headless Codex 2D art, GPT chat windows (OpenAI API key + LiteLLM; `README.md#limitations`), and Gemini image input.
- **Status**: No separate roadmap/ledger in the repo. `CHANGELOG.md` tracks shipped work and release notes; `package.json` holds the manifest/version; `.vscode/settings.json` holds workspace gates.

## Definition of done

- **Authoritative check command** (`.vscode/settings.json` → `cppo.agentTasks.checks`):
  - `npm run check-types` (`tsc --noEmit`, strict TS over `src/**/*`). Required for every TS change.
- **Documented gates**:
  - `npm run compile` (`npm run check-types && node esbuild.js`) — build gate (`README.md#development--releases`, `.github/workflows/ci.yml`); bundles `dist/{extension,agyFiles,cppoWait}.js`.
  - **Cross-provider review** (`.vscode/settings.json` → `cppo.agentTasks.review: "fix"`): agent tasks auto-run cross-review with fix rounds for high/medium findings; hand-written lead edits run `review_changes` before commit (`README.md#agent-tasks-real-work-reviewed-by-the-lead`).
  - `npm run package` (`vsce package` → `vscode:prepublish`: `npm run check-types && node esbuild.js --production`) — release/CI gate (`README.md#development--releases`, `.github/workflows/ci.yml`; Actions disabled, releases manual).
  - `scripts/render-diagrams.sh [name]` — required after editing `docs/diagrams/*.mmd` to refresh `.png`s (Marketplace lacks Mermaid; `vsce` rejects SVGs).
- **Verification suggestions**:
  - **No automated test suite** exists. Exercise pure-Node logic with a throwaway script outside the repo and remove temp fixtures.
  - `tsc` skips `uninstall.js` and `litellm/schema_fix.py`: verify `uninstall.js` in plain Node, keep `schema_fix.py` stdlib-only (plus LiteLLM imports), and follow `.markdownlint.json` (`MD024` siblings-only; `MD060` off).
  - Static checks do not cover live VS Code UI, reloads, or CLIs (`claude`, `codex`, `agy`, LiteLLM); note unverified live paths in your report. Reload all VS Code windows on a host after installing a new build.

## Conventions and things not to touch

- **Style & deps**: 2-space indent, single quotes, strict TS, brief *why* comments. **Zero runtime npm deps** (`devDependencies` only — Node stdlib + `vscode`). Keep `src/agyFiles.ts`, `src/cppoWait.ts`, and pure logic modules `vscode`-free. User copy is short and plain, naming worker and action; log to `CPPO` (`src/log.ts`) and surface command errors (`src/extension.ts`). Use generic placeholders (`Acme`) — never employer names or personal data.
- **Cross-file sync invariants**:
  - **`uninstall.js` ↔ `src/`** (plain CJS outside `tsc`/esbuild): stay in sync with `src/lease.ts` (`~/.config/cppo/in-use` / `XDG_CONFIG_HOME`, 30-day lease), `src/sharedHistory.ts` (`SHARED_DIRS`/`SHARED_FILES`), `src/accounts.ts` (`STORE_MARKER`: `.claude-parallel-accounts`), and `src/copies.ts` (`KNOWN_PREFIXES`, `cppo.generation`). Stay inside the **4 s deadline** (VS Code kills at 5 s): no file reads or unbounded I/O; keep copy and lease guards.
  - **`package.json` ↔ `src/extension.ts`**: register contributed commands in `src/extension.ts`; keep `RESTART_COMMAND` (`src/restart.ts`) registered in all modes (including inert/fallback).
  - **Packaging**: keep `esbuild.js` entry points synced with `.vscodeignore`; keep `.vsix` universal (WSL/Remote-SSH clients resolve Marketplace from Windows/macOS — `.github/workflows/release.yml`).
- **Single-place state ownership**:
  - **Host state** (`src/hostState.ts`): accounts, providers (no secrets), roles, folder→account map, host ID, and shared-sign-in acks live in `~/.claude-windows/.state.json` (backup `~/.config/cppo/state.backup.json`), **never** `context.globalState` (shared across remotes). Keep `claudeProfiles.*` keys and `~/.claude-*` dirs unchanged.
  - **Window state & secrets**: active binding and folderless ID live in `context.workspaceState`; provider env lives in `~/.claude-windows/<12-hex>/settings.json`, never machine-wide `claudeCode.environmentVariables`. Provider keys live in `context.secrets` per account + host ID (copied to window `0o600` `settings.json` only while active). Never read, log, display, or send OAuth tokens, plan credentials, or credential files.
  - **History & ledgers**: shared history lives in `~/.claude-shared` (never link `.credentials.json`/`.claude.json`); scorecards live in `~/.claude-windows/worker-history.jsonl` (metadata only); detached tasks/plans live under `~/.claude-windows/agent-tasks/`.
- **Activation, security, ToS & git safety**:
  - Keep `activationEvents: ["*"]`, Linux check first, generation check second, and synchronous `CLAUDE_CONFIG_DIR` binding before Claude Code starts (`src/extension.ts`, `src/binding.ts`, `src/workdir.ts`).
  - Subscriptions run **only** via their own CLIs (`claude`, `codex`, `agy`); login workers use the account store dir, never a window working dir.
  - No telemetry or analytics; the only update check is the optional client-version check (cppo.clientUpdates.check). Bind local servers/proxies to `127.0.0.1` only; private paths use `0o700`/`0o600`. Honor Restricted Mode (`untrustedWorkspaces: "limited"`).
  - Keep `litellm/requirements.lock` hash-pinned (`--require-hashes`) and `LITELLM_LOCAL_*` flags set (`src/litellm.ts`). Keep `agy` worktree-confined and edit-only (no shell; read-only tools via `src/agyFiles.ts`).
  - Never move user `HEAD`, branches, or index; `apply_task_changes` writes unstaged edits only and retains commits under `refs/cppo/...` (`src/taskGit.ts`). Detached tasks must survive restarts (`dispose()` kills none).
- **Do not touch unless asked**: `package.json` `version`/`publisher`/`name`/`cppo.generation`, `CHANGELOG.md`, `README.md`, `litellm/requirements.lock` (regenerate only via its `uv pip compile --generate-hashes` header), `docs/diagrams/*.png` by hand, `.github/workflows/` publish guards, `node_modules/`, and `## Lessons from reviews` in `.cppo/briefing.md`. Never publish releases or install on remote hosts without approval.

## Where to read

| Area | Read first |
| --- | --- |
| Status ledger, manifest & releases | `CHANGELOG.md` (status ledger & release notes — **update rule**: never bump `version` or edit `CHANGELOG.md`/`README.md` unless asked), `package.json`, `.vscode/settings.json`, `README.md#development--releases`. |
| Spec, architecture, privacy & limits | `README.md` (`#architecture`, `#commands`, `#privacy--your-data`, `#terms-of-service`, `#limitations`, `#how-it-works`), `docs/diagrams/{architecture,window-startup}.mmd`. |
| Activation, copies & restarts | `src/{extension,copies,lease,restart}.ts`, `scripts/package-variant.py`, `.github/workflows/release.yml`. |
| Accounts, history & host state | `README.md#accounts`, `#one-conversation-history`; `docs/diagrams/{sign-in,forget,shared-history}.mmd`; `src/{accounts,workdir,binding,sharedHistory,hostState}.ts`. |
| Uninstall contract | `README.md#uninstalling`, `docs/diagrams/uninstall.mmd`, top contract comment in `uninstall.js`. |
| Providers, catalogs & LiteLLM | `README.md#providers`; `docs/diagrams/{provider-routing,gpt-chat-window}.mmd`; `src/{providers,modelCatalog,litellm}.ts`, `litellm/{requirements.in,requirements.lock,schema_fix.py}`. |
| Workers MCP, roles, scorecards & vision | `README.md#workers`, `#orchestration-roles-and-fallbacks`, `#scorecards`; `docs/diagrams/{workers,delegate,role-fallback}.mmd`; `src/{delegate,roles,messages,usage,workerStats,vision}.ts`. |
| Codex & Google AI (`agy`) | `README.md#openai-codex-as-a-worker`, `#google-ai-as-a-worker`; `docs/diagrams/codex.mmd`; `src/{codex,agy,agyFiles}.ts`. |
| Tasks, plans, checks & reviews | `README.md#agent-tasks-real-work-reviewed-by-the-lead`; `docs/diagrams/{agent-task-flow,agent-task-states}.mmd`; `src/{agentTasks,taskGit,taskChecks,taskVisualChecks,taskPlans,taskWaiter,cppoWait,handoff,reviewDiff,reviewFix,leadReview}.ts`. |
| Project setup, briefings & lessons | `README.md#project-briefing`; `src/{briefing,projectRepo,projectSetup,projectSetupCommand,projectSetupMemory,reviewLessons,briefingLessons}.ts`. |
| Build & packaging | `esbuild.js`, `tsconfig.json`, `.vscodeignore`, `.markdownlint.json`, `.github/workflows/ci.yml`. |

## Layout

- `src/` — TypeScript source and standalone Node entry points (bundled to gitignored `dist/`).
- `litellm/` — Packaged LiteLLM proxy pin, hash lockfile, and stdlib-only callback.
- `docs/` — Mermaid sources, rendered PNGs, and support assets (not packaged).
- `scripts/` — Diagram-rendering and bridge-package helpers (not packaged).
- `images/` — Packaged icon PNG and excluded vector source.
- `.github/` — Disabled upstream workflows and sponsor metadata (not packaged).
- `.vscode/` — Workspace check and review settings (not packaged).
- `.cppo/` — Shared briefing and review lessons (not packaged).
- Repo root — Manifest, TS/esbuild/packaging config, plain-Node uninstall hook, and top-level docs.
- Runtime host dirs (outside repo) — `~/.claude-<name>`, `~/.claude-shared`, `~/.claude-windows/` (state, windows, tasks, proxies, ledgers), `~/.config/cppo/` (lease, backup).

## Lessons from reviews

- Run lengthy checks and plan work in background jobs so polling, cancellation and bounded requests remain responsive. <!-- 2026-12-11 -->
- Make recovery idempotent by checking durable ownership and existing successors before collecting results or launching more work. <!-- 2026-12-11 -->
- Separate connection, stream-idle and overall deadlines, and reset idle timers on received bytes. <!-- 2026-12-11 -->
- Classify failures by their source and preserve provider or CLI diagnostics when deciding fallback or capability. <!-- 2026-12-11 -->
- Verify CLI argument parsing and minimum supported versions before relying on new flags. <!-- 2026-12-11 -->
- Handle optional briefing and review-fix failures without failing or stalling otherwise valid tasks and plans. <!-- 2026-12-11 -->
