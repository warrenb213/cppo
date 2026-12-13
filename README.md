# CPPO — Claude Parallel Profile Orchestration

[**Install CPPO from the VS Code Marketplace**](https://marketplace.visualstudio.com/items?itemName=BeboutItSolutions.cppo&ssr=false#overview)
[![Release](https://img.shields.io/github/v/release/warrenb213/cppo?label=release)](https://github.com/warrenb213/cppo/releases/latest)
[![Platform: Linux](https://img.shields.io/badge/platform-Linux%20%7C%20WSL%20%7C%20SSH-orange.svg)](#requirements)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Donate](https://img.shields.io/badge/donate-PayPal-00457C.svg?logo=paypal)](https://paypal.me/beboutit503) [![Scan to donate through PayPal: paypal.me/beboutit503](docs/support/paypal-qr.png)](https://paypal.me/beboutit503)

**Make Claude Code the lead of a multi-model team.** The Claude in your chat hands focused questions and real, sandboxed coding work to the other models you use — GLM on Z.ai, GPT through OpenAI Codex, Gemini through Google AI, Claude on your own plan — routes each kind of work by rules you set once, and reviews every change before it reaches your code. Underneath: a different Claude account in each VS Code window, with one shared conversation history.

It's a **companion** for the [Claude Code extension for VS Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code), not a replacement: Claude Code must be installed, and stays the tool you work in.

> **About CPPO.** CPPO began as a fork of [Claude Parallel Accounts](https://github.com/DercasDrol/claude-parallel-profiles) by DercasDrol (MIT), which provides the per-window accounts and shared history; providers, workers, agent tasks and orchestration are CPPO's own, and it is now a separate project. Install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=BeboutItSolutions.cppo&ssr=false#overview) (or from a `.vsix` on [GitHub Releases](https://github.com/warrenb213/cppo/releases)) — see [Install](#install). Coming from Claude Parallel Accounts, or an earlier CPPO? See [Moving from an earlier copy](#moving-from-an-earlier-copy).

> **A personal project — keep personal and work separate.** CPPO is built and shared in a personal capacity; it isn't affiliated with or endorsed by any employer. It's useful for personal projects and, where your organization allows it, for work — but **don't mix the two on one machine**: keep personal accounts, API keys and subscriptions off work equipment, and work accounts, code and credentials off personal equipment. On a work machine, check your organization's policies on AI tools and on sending code to outside providers first. See [Terms of service](#terms-of-service).

> **Linux only (for now).** Desktop Linux, **WSL**, **Remote-SSH** to a Linux host, and dev containers. The check happens where the extension runs — in a WSL or SSH window that's the Linux *remote* — so a Windows or macOS desktop driving a Linux remote is fully supported. It's one universal package, so the Marketplace offers it on every platform; on macOS and native Windows it stays completely **inert**: no files read or written, no accounts touched; the status bar says why. (Claude Code stores credentials differently there, e.g. in the macOS Keychain, and guessing would be worse than declining.)

---

## Contents

- [Why it matters for agentic work](#why-it-matters-for-agentic-work) · [What each provider can do](#what-each-provider-can-do) · [A setup in practice](#a-setup-in-practice)
- [Architecture](#architecture) · [Requirements](#requirements) · [Install](#install)
- [Accounts](#accounts) · [One conversation history](#one-conversation-history)
- [Providers](#providers) · [Workers](#workers) · [Orchestration: roles and fallbacks](#orchestration-roles-and-fallbacks) · [Seeing what workers did](#seeing-what-workers-did)
- [Commands](#commands) · [Privacy & your data](#privacy--your-data) · [Terms of service](#terms-of-service) · [Uninstalling](#uninstalling) · [Limitations](#limitations)
- [How it works](#how-it-works) · [Development & releases](#development--releases) · [Support CPPO](#support-cppo)

---

## Why it matters for agentic work

- **One lead, a team of specialists.** Claude stays in charge of the conversation and delegates the rest: implementation and test-fixing to GLM, reviews and second opinions to GPT, the hardest questions to the strongest model you have, sprites and icons to Codex's image generation — each on a service you already use. [Workers →](#workers)
- **Real work, isolated.** An agent task runs headless in a scratch **git worktree** of your repo (HEAD plus your uncommitted changes), with a fresh config — none of your login, plugins or MCP servers — and your dependency folders linked in so it can build and run the tests. The run survives a reload or crash of VS Code's extension host and is picked up again afterwards. [Agent tasks →](#agent-tasks-real-work-reviewed-by-the-lead)
- **Nothing lands unreviewed.** Every task comes back as a report and a diff; only the lead applies it, to the working tree, unstaged — and a chain of tasks applies all of it or none of it.
- **Predictable routing, not model roulette.** You set once which models serve which kind of work — *review*, *implement*, *hard-reasoning*, *2d-art*… — in what order and at what effort. The lead asks by role; the extension picks the same way every time and says who served and what it passed over. [Orchestration →](#orchestration-roles-and-fallbacks)
- **Aware of every plan, without spending to check.** Each plan's 5-hour and weekly windows come from Claude Code's, Codex's and Antigravity's own reports (and Z.ai's monitor); when one service is near its threshold, work goes to the next service in the role's chain.
- **Long work that survives.** Tasks get hours, not minutes; a run stopped at a limit keeps its changes, and a follow-up continues where it left off. Pipelines — fix → test → docs — queue in one go.
- **Models that consult each other.** GLM can ask Claude for a second opinion in the middle of a task — answers only, through a token that can't start tasks of its own.
- **Everything visible.** Live transcripts of every run and consultation, one click from the status bar: each command, each edit, the report, the diff, and which model did it.
- **Your credentials stay yours.** Provider keys live in VS Code's secret storage; a subscription is only ever used by its own client (Claude Code, Codex, Antigravity); the servers involved listen on `127.0.0.1` only; no telemetry. [Privacy →](#privacy--your-data)

**The foundation: an account per window.**

- **Each window runs its own Claude account** — personal and work, or separate organizations, side by side — picked from the status bar; sign in as usual (`/login`) and it's saved by itself. Its terminals follow it.
- **One history across all of them.** Move between your accounts and your conversations come with you.
- **Each window picks who serves and bills its chat:** the account's Anthropic login (the default), an Anthropic API key, or a gateway such as Z.ai's GLM Coding Plan. Switching reloads the window, because Claude Code reads its account and provider once at start-up.
- **Forget really signs out, and uninstalling really cleans up:** your history goes back into the default `~/.claude`, and your last account stays signed in there.

---

## What each provider can do

| Provider | Chat window | Answers (`delegate`) | Agent tasks | 2D art | Plan usage |
| --- | --- | --- | --- | --- | --- |
| **Anthropic login** (default) | ✓ the account's own plan | ✓ haiku · sonnet · opus, as headless Claude Code with no tools | — | — | ✓ 5-hour, weekly, per-model weekly (Claude Code's own report) |
| **Anthropic API key** | ✓ per token | ✓ | ✓ Claude Code, auto mode | — | tokens only |
| **Z.ai GLM Coding Plan** | ✓ the newest GLM (5.4 today) in every slot, 1M context | ✓ every current GLM Z.ai lists (GLM-5.4, GLM-5.3-Flash…) | ✓ Claude Code on GLM, auto mode | — | ✓ Coding Plan windows (unofficial monitor) |
| **Poe** | ✓ its Claude models; others through the local proxy | ✓ Claude models | ✓ Claude models | — | — |
| **Custom gateway** | ✓ | ✓ | ✓ | — | — |
| **OpenAI Codex — ChatGPT plan** | — only Codex may use the plan | ✓ Codex, read-only, tools off | ✓ Codex itself, in its sandbox | ✓ Codex image generation | ✓ the plan's Codex windows (Codex's own report) |
| **OpenAI Codex — API key** | ✓ GPT through the local proxy, per token | ✓ | ✓ | ✓ if the account has it | tokens only |
| **Google AI plan** (Antigravity) | — only Antigravity may use the plan | ✓ the Gemini 4 models (Neon, Carbon, Hydrogen…) and the Claude models your plan includes, no tools | ✓ edit-only (no shell) | ✓ images, as 1024×1024 JPEGs | ✓ the plan's 5-hour and weekly windows, per model group (Antigravity's own report) |

**Effort** (thinking level): a call by role runs at the role's level (high for implementing, testing and art), or at a level set for that entry in *CPPO: Orchestration*; a call that names a worker runs at the worker's own level, set under *Edit or Remove a Provider → Workers* (only the levels each model takes). See [Orchestration](#orchestration-roles-and-fallbacks). Low → max, and reaches each runner its own way: Claude Code's `--effort`, Codex's reasoning effort (within what the model takes), a thinking budget on Messages-API workers (Z.ai, gateways). **Images as input** (reviewing art, screenshots): CPPO tests enabled workers, including GLM and gateway models, with a small generated image. Codex uses its catalog. Set **Sees images** under *Edit or Remove a Provider → Workers* to **Automatic (test)**, **Always** or **Never**.

## A setup in practice

One person, three subscriptions — **Claude Max** (Anthropic login), **Z.ai GLM Coding Plan**, **ChatGPT Pro** (Codex) — set up once:

1. Claude Max is each window's provider: it **leads**.
2. *Add a Provider → Z.ai GLM Coding Plan* and *→ OpenAI Codex → ChatGPT plan* (sign in to Codex when asked).
3. *CPPO: Orchestration → Suggest from all models → Save*: the template puts implementation and test-fixing on GLM, reviews and second opinions on Codex, hard questions on Opus or Astra, 2D art on Codex — each with fallbacks on another provider. Saving enables those models as workers after one confirmation.

Then, in any chat:

![A request flowing from you to Claude, out to GLM and Codex by role, with a review falling back from Codex to GLM](docs/diagrams/setup-in-practice.png)

Everything stays visible: the account's hover shows active tasks and links to each one's transcript; the orchestration panel shows what each plan has left and who would serve each role right now.

---

## Architecture

Every VS Code window runs its own extension host, so its environment is its own. This extension activates first and points that window's Claude Code at a private data directory (`CLAUDE_CONFIG_DIR`), which holds the window's account and provider settings. Everything else hangs off that.

![CPPO points the window's Claude Code at its own directory; Claude Code chats with Anthropic or a gateway and hands work by role to the workers MCP server, which reaches Anthropic, gateways and OpenAI](docs/diagrams/architecture.png)

| Part | Source | What it does |
| --- | --- | --- |
| Accounts | `accounts.ts`, `capture.ts`, `setupWizard.ts`, `reclaim.ts` | Discover, save, switch, forget and sign out accounts. |
| Window binding | `binding.ts`, `workdir.ts`, `accountWatcher.ts` | The window's working copy, its environment variable, and noticing sign-ins. |
| Shared history | `sharedHistory.ts` | One history store, linked from every data directory. |
| Status bar | `statusBar.ts` | The account item: its text, click action and hover card. |
| Providers | `providers.ts`, `modelCatalog.ts`, `litellm.ts`, `litellm/` | Per-window billing, gateway model lists, the optional LiteLLM proxy. |
| Workers | `delegate.ts`, `usage.ts` | The MCP server the lead uses: `delegate`, usage, agent task tools. |
| Orchestration | `roles.ts`, `orchestration.ts` | Roles, their fallback chains and effort; the panel that edits them. |
| OpenAI Codex | `codex.ts` | The Codex CLI as a worker: consultations, agent task runs, account, plan usage, models. |
| Google AI | `agy.ts`, `agyFiles.ts` | Antigravity's CLI (`agy`) as a worker: consultations, edit-only agent task runs and their confinement rules, sign-in homes, plan usage, models; `agyFiles.ts` is the read-only search and git-history tool server (`cppo-files`) a Google run gets. |
| Agent tasks | `agentTasks.ts`, `proc.ts`, `transcripts.ts` | Snapshots, worktrees, detached headless runs that survive host restarts, diffs, transcripts. |
| Host state | `hostState.ts` | `~/.claude-windows/.state.json`, shared by every window on the host. |
| Uninstall | `uninstall.js` | Hands back the account and history and removes the extension's folders. |

---

## Requirements

| Requirement | Notes |
| --- | --- |
| Linux environment | desktop Linux, WSL, Remote-SSH (Linux host), or a dev container |
| VS Code ≥ 1.85 | the extension installs into the (remote) Linux side |
| [Claude Code extension](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) | the thing being multiplied |
| `claude` CLI on `$PATH` | asked read-only (`claude auth status`) whether a directory is signed in |
| `git` | agent tasks only: they work on a worktree of the window's repository |
| `uv`, or Python 3.10–3.14 | non-Claude models only: installs the local LiteLLM proxy |
| Codex CLI | OpenAI Codex only: the OpenAI extension (`openai.chatgpt`), or `codex` on `$PATH` (`npm install -g @openai/codex`) |
| Antigravity CLI (`agy`) | Google AI only: `agy` on `$PATH` or at `~/.local/bin/agy` (`curl -fsSL https://antigravity.google/cli/install.sh \| bash`) — CPPO checks for `agy` and the installer's own needs (bash, curl or wget, tar, sha512sum, a 64-bit CPU), offers the command in a terminal and never runs it for you; it asks again whenever a Google AI provider finds `agy` missing |

---

## Install

1. **Install it from the Marketplace:** open the Extensions view, search for **CPPO** (publisher *BeboutItSolutions*) and click *Install* — or run `code --install-extension BeboutItSolutions.cppo`, or use the [Marketplace page](https://marketplace.visualstudio.com/items?itemName=BeboutItSolutions.cppo&ssr=false#overview). Install it **where the extension runs**: in a WSL or SSH window, install it in that window so it lands on the Linux remote. Reload the window.
2. **Or install a `.vsix`** — for an offline or locked-down host, or a build of your own: download `cppo-<version>.vsix` from the [latest GitHub release](https://github.com/warrenb213/cppo/releases/latest) (or build it: `npm ci && npm run package`, see [Development](#development--releases)), then *Extensions → ⋯ → Install from VSIX…* or `code --install-extension cppo-<version>.vsix`. Reload the window.
3. **You're probably already signed in.** The status bar shows your email; the account is saved automatically.
4. **Add another account:** in Claude Code, sign in as it (account menu, or `/login`). The extension saves it and reloads the window onto it; the previous account stays in the list.
5. **Give each window its account:** status bar → *Switch account*. Another window, another account — both run in parallel.

CPPO's extension ID is `BeboutItSolutions.cppo`. **Updates** arrive through VS Code's normal extension updates when you installed from the Marketplace; a `.vsix` install is updated by installing the next one. The extension itself never checks for updates or contacts anyone about them.

### Moving from an earlier copy

CPPO has shipped under earlier extension IDs — **Claude Parallel Accounts** (`DercasDrol.claude-parallel-accounts`: this project's earlier name, and the original it was built from), **CPPO from publisher `warrenb213`** (`warrenb213.cppo`, 1.16.0–1.16.1) and **CPPO from publisher `beboutit503`** (`beboutit503.cppo`, 1.17.0–1.17.1). VS Code sees each ID as a separate extension. Your accounts, providers, roles and history live in `~/.claude-*` and carry over; three things need care:

1. **Don't uninstall an older copy from VS Code's UI — and don't leave one uninstalled-but-pending.** VS Code runs an uninstalled extension's script at the *next server restart*, so an old copy's script can fire days later, when the only copy installed is one it has never heard of — which is how one host lost its saved state to a stale script after a reboot. (CPPO now keeps a backup of that state and restores it, but your Claude sign-ins in the account folders can't be restored.) Older versions don't know the new ID, and **their uninstaller deletes the account folders and history CPPO uses**. Instead, close VS Code and delete the old extension's folder (e.g. `~/.vscode-server/extensions/warrenb213.cppo-1.16.1`, or `dercasdrol.claude-parallel-accounts-*`) by hand. Until then, CPPO stays idle beside it and says so. The exception: **`beboutit503.cppo` 1.17.x is safe to uninstall normally** (it was a different extension ID, so it never updates to `BeboutItSolutions.cppo` by itself — install the new one from the Marketplace) — — from 1.17 on every copy carries a mark that makes this automatic: the newest runs, older marked copies step aside, and no uninstaller removes data another copy uses. Install the new one, reload, then uninstall `beboutit503.cppo` from the Extensions view.
2. **Provider keys:** VS Code keeps secrets per extension, so CPPO can't read an older copy's. It recovers the keys a window's settings still hold (gateways such as Z.ai, Anthropic API keys) and asks once for the rest (keys behind the local proxy, OpenAI API keys). Codex on a ChatGPT plan needs nothing: it's Codex's own sign-in.
3. **Each window's provider** is recognised from the window's settings; the workers server is named `cppo` (tools `mcp__cppo__…`), and Claude Parallel Accounts' old entry is removed from each window's Claude Code config. New Claude Code sessions pick it up.

---

## Accounts

**The status bar item** — `👤 you@example.com` is the account **this window** runs as, confirmed against the real token (`claude auth status`), not just a label. A provider other than Anthropic is named after it (`· Z.ai`), and active agent tasks are counted (`· ⟳ 2`).

- **Click** it for the one action that fits: switching when you have other accounts, picking one when the window is signed out, saving when this is your only account and it isn't saved yet.
- **Hover** it for the full card: the account and plan, the provider, workers and recent agent tasks, actions (*Save*, *Switch account*, *Switch provider*, *Agent tasks*, *Usage*, *Forget…*), and links to the extension page and its log.

**Switching** (*Switch account*) reloads the window; afterwards both the identity Claude Code shows and the token it bills are the ones you picked.

**Signing in as another account inside a window** (Claude Code's account menu, or `/login`) replaces only *that window's* account. The extension saves the new account, keeps the old one, and reloads the window so Claude Code actually switches; other windows are untouched.

![Signing in as another account inside a window: Claude Code writes the token, CPPO notices, saves the account, binds the window and reloads it](docs/diagrams/sign-in.png)

**Reopening a project** restores the account that folder used last (the tooltip says so).

**One account, one entry.** Saving the same email twice reuses the entry; lists show one row per account.

**Forgetting** (hover → *Forget…*) asks first, then:

![Forgetting an account: removed from the list, its sessions stopped, its token deleted everywhere, windows reloaded](docs/diagrams/forget.png)

History, settings and the folders stay; signing in again brings the account back.

**Signing out** (Claude Code's account menu, or `/logout`) revokes the token on Anthropic's side. The window shows *Claude: sign in* at once; the next time the window starts, the extension removes the account from the list and deletes the token's other copies, since switching to it could only fail.

---

## One conversation history

Claude Code keeps its history per *data directory*, and plain Claude Code has only one. This extension gives each window a directory of its own, so it puts the history back together in one store, `~/.claude-shared`, linked from every directory:

![Every Claude Code data directory links its projects folder to one shared history store](docs/diagrams/shared-history.png)

- Linked: `projects`, `sessions`, `session-env`, `shell-snapshots`, `file-history`, `plans`, `todos` and `history.jsonl`. **Credentials and identity never are** — those stay strictly per account.
- Existing history is merged in when a directory is first linked: identical files once, otherwise the newer wins and the older is kept in `~/.claude-shared/.merge-backup`; `history.jsonl` lines are combined.
- Transcripts stay keyed by workspace folder, exactly as Claude Code writes them.

There is nothing to configure: this is what keeps Claude Code's own behaviour intact. Uninstalling moves the store back into `~/.claude`.

---

## Providers

A window's **provider** decides where its requests go and who pays, without changing the account: same history, settings and project trust.

| Kind | What it is | How requests travel |
| --- | --- | --- |
| **Anthropic** (default) | The account's own login: a claude.ai plan (Pro, Max, Team, Enterprise) or a Console key from `/login`. The menu shows which, e.g. *Team plan · Acme*. | Claude Code → Anthropic, as without this extension. |
| **Anthropic API key** | A key from [console.anthropic.com](https://console.anthropic.com), billed per token, without signing the account in with it. | Claude Code → `api.anthropic.com` with that key. The extension pre-approves the key, so Claude Code's "Detected a custom API key" prompt (whose default, *No*, would silently fall back to the login) never appears. |
| **Gateway** | An Anthropic-compatible endpoint with a key. Presets: **Z.ai GLM Coding Plan** and **Poe**; **Custom** for anything else (`Authorization: Bearer` or `x-api-key`). | Claude Code → the gateway. Non-Claude models on gateways that only speak OpenAI's format go through a local LiteLLM proxy. |

![Where a window's requests go for each provider kind: Anthropic, an API key, a gateway, or non-Claude models through the local proxy](docs/diagrams/provider-routing.png)

**Switching** (hover → *Switch provider*, or *CPPO: Switch Provider for This Window*) writes the provider's settings into the window's own `settings.json` and reloads the window; terminals follow it. **To go back to Anthropic from anything else, pick *Anthropic*** — the settings the provider took over are restored as they were.

**Adding** (*CPPO: Add a Provider*) lists the presets first, so a preset asks only for a key. A new provider is tested right away with one tiny request, sent the way Claude Code sends it, so a wrong key or an empty balance shows up then rather than mid-chat; it's then offered for this window. *Edit or Remove a Provider* replaces a key, renames or removes a provider, runs the test again, and for gateways changes the URL, the default models, beta headers, non-Claude models and workers.

**Providers belong to one account on one host.** A provider is seen only by windows running that same Claude account on that same host; the same account on another host adds its own.

**OpenAI Codex** is a provider too (*Add a Provider → OpenAI Codex*), first of all for [workers](#openai-codex-as-a-worker). With an **OpenAI API key** it can also run chat windows on GPT: OpenAI isn't Anthropic-compatible, so the local LiteLLM proxy translates, as it does for non-Claude models on gateways (see [GPT in chat windows](#gpt-in-chat-windows-openai-api-key)). On a **ChatGPT plan** it stays workers-only — only Codex itself may use the plan — and isn't offered under *Switch provider*.

### Models on a gateway

- **Z.ai GLM Coding Plan** is set up as [Z.ai documents for Claude Code](https://docs.z.ai/devpack/tool/claude): GLM in the opus/sonnet/haiku slots (e.g. `glm-5.4[1m]` for opus and sonnet, `glm-5.3-flash[1m]` for haiku) with its 1M context window and a long request timeout. The lineup comes from Z.ai itself — its `/v1/models` list, read with your key when the provider is added and refreshed daily — so a new GLM release shows up without a CPPO update. *Model aliases* lets you pick each slot from that list (newest first, older models below, or any id by hand; the `[1m]` marker is added for you), and the same list feeds Z.ai's workers. *Refresh model list* re-reads it now and, when Z.ai lists a newer main GLM than your opus/sonnet slots use, offers to switch to it and to add it as a worker — it never changes your aliases or saved role chains on its own.
- **Gateways with a model list** (Poe, most custom ones): `/v1/models` is read when you add it, daily while a window uses it, and on *Refresh model list*. Only the Claude models it serves are kept, and Claude Code's model picker lists exactly those, each recognised as the model it is (thinking, effort levels, context window) and sent under the gateway's name for it (Poe's `claude-opus-4.8` is Anthropic's `claude-opus-4-8`). A model the gateway doesn't serve falls back to an allowed one instead of failing.
- **Auto mode on gateways.** A gateway can't run Anthropic's in-request safety checks, so the extension says so up front (`CLAUDE_CODE_AUTO_MODE_SERVER=0`): auto mode then runs its classifier as separate requests on the gateway, without first holding a request behind an "isn't eligible" notice.

### Non-Claude models (opt-in, per provider)

Many gateways also serve models such as Qwen, GLM or DeepSeek, but only in OpenAI's chat-completions format, which Claude Code doesn't speak. *Edit or Remove a Provider → Non-Claude models* lists the usable ones (text output, tool calling, at least a 200K context window — what Claude Code assumes for a model it doesn't know) and adds the ones you pick to the model picker. The first one asks to install a local [LiteLLM](https://github.com/BerriAI/litellm) proxy (about 600 MB, into `~/.claude-windows/litellm`):

- **Pinned by hash.** LiteLLM's PyPI package was hijacked in March 2026, and this proxy holds your gateway key, so it is never installed by name: every package is pinned by SHA-256 in the extension's lockfile and installed with `--require-hashes`.
- **Local only.** One proxy per provider per host, on `127.0.0.1`, behind a random key of its own. Windows hold only that key; the gateway key lives in the proxy's environment, never in a file. LiteLLM's start-up downloads of remote configuration are off.
- **Fixed for Claude Code.** A small callback rewrites tool schemas gateways reject (`prefixItems`) and holds back a gateway's early `finish_reason`, which otherwise cut off parallel tool calls.
- **Shared and stopped cleanly.** Windows on the same provider share the proxy; a window on an older extension version reuses a newer one's rather than fighting over it. Turning the models off, removing the provider, or uninstalling stops it. *Show proxy log* opens its log.

Claude Code is built for Claude; other models can use its tools, but less reliably.

---

## Workers

The window's Claude (the **lead**) can hand work to other models you've set up — Claude on your subscription leads and asks, say, GLM on Z.ai or GPT through Codex for a second opinion, a review or a whole change. Workers are off until you pick them, per provider (*Edit or Remove a Provider → Workers*), with a one-time confirmation of what leaves the machine. Claude on the account's own login can be a worker too (*Anthropic login (this account)*: haiku, sonnet, opus).

| | `delegate` (answers) | Agent tasks (real work) |
| --- | --- | --- |
| Opt-in | per worker model | a second opt-in per worker model |
| The worker gets | the task, what the lead pastes in, optional image attachments, and the optional short project briefing | a scratch copy of the repo, the project briefing, file tools and a shell (Google AI: edit-only) |
| What comes back | an answer | a report and a diff, applied only by the lead |
| The lead's tools | `list_workers`, `delegate`, `provider_usage` | `start_task`, `wait_task`, `show_diff`, `start_plan`, `wait_plan`, `list_tasks`, `cancel_task`, `apply_task_changes`, `get_briefing` |

![The lead calls the workers MCP server, which serves delegate calls on gateways, the login and Codex, and starts agent tasks that can consult back](docs/diagrams/workers.png)

**Image consultations.** Ask `delegate` with `role: "visual-review"`, `images: ["renders/before.png", "renders/after.png"]`, and a task saying what to compare or judge. Images are labelled in order, so the worker can refer to *Image 1* and *Image 2*. Paths may be absolute or relative to the workspace repo root; running agents use their own worktree as the root and can attach files from that worktree or their own scratch directory. Up to 8 PNG, JPEG, WebP or GIF files, 5 MB each and 20 MB total; CPPO checks the file signatures and resolves symlinks. Only workers marked *sees images* receive them; other role entries are skipped with a reason. Attachments go to the chosen provider; transcripts keep names and sizes, and usage shows image counts. The lead is guided to ask a worker first and read images itself only when the answer is unclear or the decision is high-stakes.

**Image support checks.** CPPO tests enabled models in the background when they are newly enabled, after a model list refresh and when a window starts. It sends a small generated PNG with two coloured halves and checks the answer through the same runner used by `delegate`. Checks run one at a time per provider, count toward normal usage as `image-check`, and do not enter scorecards' consultation error rates. Results are saved per model and checked again after 30 days. Quota, rate, connection and sign-in failures leave the result unchanged and retry at most once per day; blocked providers are skipped. *CPPO: Check Image Support* rechecks all enabled workers now and reports results in a notification and the CPPO log.

Under *Edit or Remove a Provider → Workers*, **Sees images** offers **Automatic (test)**, **Always** and **Never** per model. An override wins; otherwise Codex uses any known catalog fact, then stored test results apply. Manual check summaries show when an override or catalog fact still controls routing. Changing a provider's base URL clears its saved checks and retry times; results still arriving from its old URL are discarded. Rejected model IDs or runner options leave checks inconclusive. Until tested, Google's Gemini/Claude names, Claude-named gateway models and native Anthropic keep their existing support; other models show *images not checked yet*. Orchestration labels image support as *tested*, *catalog*, *override* or *name*. An unchecked worker can receive image consultations after it passes a check or you choose **Always**.

**How it's served.** A small MCP server inside the extension, on `127.0.0.1`, registered in the window's own Claude Code config (`.claude.json`) while some worker is enabled, and removed when none is or the window closes. Open sessions are told when workers change (`tools/list_changed`) and pick up the new tools without restarting. Each call reads the provider's key from VS Code's secret storage; the window's own provider is untouched.

**Time limits.** Lead and agent consultations share 270 seconds across workers and fallbacks to fit the 5-minute tool limit. Internal task and plan cross-reviews and image support checks get 10 minutes per worker. Messages API streams stop after 90 seconds without an event; gateways returning plain JSON use the overall time limit. Recent worker speeds help keep consultation thinking within the tool limit.

### Orchestration: roles and fallbacks

Instead of picking a model each time, the lead asks for a **role** — `delegate(role: "review")`, `start_task(role: "implement")` — and the extension decides who serves it, the same way every time, from chains you set in *CPPO: Orchestration* (also in the account's hover).

| Category | Role | Tool | For |
| --- | --- | --- | --- |
| Answers | `quick` | `delegate` | summaries, bulk rewriting, quick checks |
| | `second-opinion` | `delegate` | an independent take from another model family than the lead |
| | `review` | `delegate` | code review: bugs, risks, missing tests |
| | `visual-review` | `delegate` | compare screenshots, renders or diagrams, spot artifacts, check a UI |
| | `hard-reasoning` | `delegate` | algorithms, architecture, subtle bugs |
| Build | `implement` | `start_task` | a change in a scratch worktree, built and tested |
| | `test-and-fix` | `start_task` | run the tests, fix what fails |
| Art | `2d-art` | `start_task` | raster images (sprites, textures, concept art) from Codex's image generation, saved as files |
| | `vector-art` | `start_task` | SVG icons, diagrams, simple vector art |

![A role call walks its chain: an entry that can't run or is over its threshold is passed over; a failed call moves to the next entry](docs/diagrams/role-fallback.png)

- **Chains.** Each role has an ordered list of worker models. A **template** builds them from your enabled workers, subscriptions first — e.g. implement on GLM's Coding Plan, review and second opinions on Codex, hard reasoning on Opus on your login, 2D art on Codex. A role you change becomes *Custom* and is saved; the others stay *Template* and follow your workers as they change. *Use template* puts a custom role back.
- **Visual review.** Its template ranks vision-capable Gemini models first, then Codex vision models, then Claude, with subscriptions preferred within each group. The panel's role preview, *Add* and *Suggest from all models* use the *sees images* capability.
- **Thinking levels** (low → max: Claude Code's `--effort`, Codex's reasoning effort, Google AI's effort variant, a thinking budget on Messages-API workers). Each role has a level — quick low, second opinion and visual review medium, review high, hard reasoning max, implement, test-and-fix and both art roles high — and its entries run at it unless you set one for an entry, or set it to *worker's level*: the level chosen for that worker under *Edit or Remove a Provider*, which otherwise applies when the lead names the worker directly. The panel offers only the levels each model takes and shows the one each entry runs at.
- **Workers you turn off.** Turning a worker off (or its agent tasks) removes it from your custom roles, with a notice; a role left empty follows the template again. A model your provider no longer offers is marked *gone*, with *Replace with* its newer version when there is one. Any entry that still can't run is passed over, with the reason, and a custom role none of whose models is enabled uses the template's chain instead of serving no one.
- **Thresholds.** An entry whose plan has used more than 95% of a 5-hour window or 90% of a weekly one (yours to change) is passed over to the back of the chain; when every entry is past its threshold, the least-used still serves, including for agent tasks. Usage comes from Codex and Z.ai (read when older than five minutes) and, for the Anthropic login, from the usage report Claude Code itself caches as you work (what `/usage` shows) — read from the file, never fetched with your token.
- **Fallback.** A consultation that fails for a reason the next provider may not share — rate limit, used-up plan or balance, sign-in, outage, timeout — moves to the next entry; a malformed request doesn't. An agent task starts on the first entry that can run now (it isn't restarted mid-run).
- **Visible.** Each answer and task says who served it and what was passed over and why; transcripts record the role and effort. `list_roles` gives the lead the same picture.
- **The panel** shows every model your providers offer — enabled or not — with what each can do (*answers*, *agent tasks*, *images*, *sees images*) and its plan's usage with reset times; each role's chain to reorder, extend or switch off; the thresholds; and, live as you edit, who would serve each role. A role's *Add* list holds every model that can do that kind of work; one that isn't enabled yet is marked *enabled on save*, and saving enables what the roles use (as a worker, and for agent tasks where the role needs them) after one confirmation. *Suggest from all models* builds chains from everything available, strongest current model first and the first fallback on another provider.
- **Where capabilities come from.** Codex says which models it offers, which take images, and whether the account can generate them (`model/list`, `modelProvider/capabilities/read`); a gateway's model list says what it serves to Claude Code; agent tasks need a provider key or Codex, so models on the Anthropic login answer only.
- The window's own chat can't switch providers mid-conversation (that takes a reload); roles cover the work the lead hands off.
- **Chains are for different services.** They balance work across the services you use — your Anthropic plan, Z.ai, Codex. Chaining several accounts or keys of one service to stretch its limits may break that service's terms; see [Terms of service](#terms-of-service).

### Scorecards

*CPPO: Orchestration* shows the last 30 days of worker outcomes, both under each role entry and in a **Scorecards** table. `list_roles`, `list_workers` and direct `start_task(worker: ...)` results give the lead the same short stats: task completion, applied changes, checks on the first try and eventually, clean first cross-reviews, clean results after review fixes, typical duration and consultation outcomes. Cancelled parts are excluded from the done rate; applied rate counts only done parts with files. Checks first try counts round-zero attempts; eventual pass rate counts terminal check attempts after fixes. Check setup errors are excluded, and review clean rate uses the first review and excludes unclear verdicts and errors. Clean after fixes counts final clean or low-only reviews after at least one review fix round, excluding unclear verdicts and errors. Samples below five show counts instead of percentages. A role with fewer than five task parts uses the worker's overall scorecard, labelled *all roles*.

An entry with at least five task parts in that role is marked **⚠ weak record** if fewer than 50% finish, fewer than 30% pass checks first try, or fewer than 30% get a clean review. These are information for you and the lead: scorecards never reorder or skip workers.

After the first [briefing lesson](#project-briefing) is accepted, `list_workers` adds **Review clean first try: X% before lessons (n tasks), Y% since (m tasks)** for the current repo. It uses the last 30 days of task and plan reviews, counts each change once by its first review date, and excludes unclear verdicts and errors. Review fixes do not turn an initial failure into a first-try success; an empty sample shows a dash.

Outcome metadata is kept on this host in `~/.claude-windows/worker-history.jsonl` (private file permissions), independently of task directories' seven-day lifetime. It includes task parts, applies and consultations (cross-reviews are marked), without prompts, code or reports. Existing finished task files are imported once on upgrade. Above 8 MB the ledger is compacted to the last 120 days; multiple windows share it safely.

**Spread load** is off by default. Turn it on in the panel's **Thresholds** area and **Save roles** to try the least-full plan among workers below the usage thresholds; equal pressure keeps chain order, and entries over thresholds remain last. It is saved as `RolePolicy.spreadLoad` with the thresholds, per account and host, rather than as a VS Code setting.

### `delegate`: answers only

![A delegate call: the server checks limits, reads the key, makes one request to the worker and returns the answer](docs/diagrams/delegate.png)

- The worker gets the task and what the lead pastes in — nothing else. It can't read files, run commands or change anything.
- At most 120,000 characters sent and 8,192 tokens back per call, and 100 calls per window session. GLM gets extra room for its thinking, and is asked again without thinking if that used the whole budget.
- **Login workers** run Claude Code itself, headless, on the account's own directory (never a window's working copy, which may be set to a gateway), with no tools, no MCP servers and the session not saved. The extension never handles the subscription's token. Calls count toward the plan.
- **Codex workers** run Codex itself — see [OpenAI Codex as a worker](#openai-codex-as-a-worker).

### Agent tasks: real work, reviewed by the lead

A worker enabled for agent tasks runs **Claude Code headless on its own model** (e.g. GLM-5.4 on Z.ai), in **auto mode** — or, for a Codex worker, **Codex itself** in its sandbox, and for a Google AI worker **Antigravity's `agy`**, edit-only — inside a scratch **git worktree** of your repo. It edits files and runs builds and tests there (a Google run only edits, and names the checks to run); nothing reaches your working tree unless the lead reviews the diff and applies it.

![An agent task from start_task to apply: snapshot, worktree, headless run, collected diff, review, apply](docs/diagrams/agent-task-flow.png)

![Agent task states: queued, running, done, stopped, failed, cancelled, applied](docs/diagrams/agent-task-states.png)

*Stopped* shows as `failed` or `cancelled` with its changes kept. A done or stopped task can also be continued: `start_task(after: id)` queues a new task that starts from its changes.

- **The snapshot.** HEAD plus your uncommitted changes, built with a temporary index so yours is never touched. Untracked files come along within a budget — 5 MB a file, 100 MB and 2,000 files in all, `.gitignore` respected — by top-level folder, smallest first; a folder that doesn't fit is left out whole. Git LFS files are never copied (they stay pointers). A repository whose tracked files exceed 5 GB is refused. What was left out is told to the worker and the lead.
- **Gitignored files it needs.** The lead lists them in `include` (files or folders; 5 MB a file, 100 MB and 2,000 files in all), or names a file in the task by absolute path. Paths to your repo in the task are rewritten to the worker's copy.
- **Builds and tests.** Gitignored dependency folders at the top of the repo (`node_modules`, `.venv`, `venv`, `vendor`, …) are linked into the worktree. They're your copies, so the worker is told not to install into them, and the links are removed before its changes are collected.
- **Isolation.** A fresh Claude Code config: none of your login, plugins or MCP servers; the provider key only in the run's environment. (Codex runs: see [below](#openai-codex-as-a-worker).) It runs the Claude Code extension's own binary — the version your chats use — and `claude` on PATH only where that extension isn't installed. A run that doesn't start in auto mode (an older Claude Code may quietly fall back to "default", where every edit is denied) is stopped at once with that reason.
- **Safety checks.** Auto mode checks each consequential action with a classifier on the worker's own model (about 35K tokens a check on Z.ai).
- **What comes back.** The report and a per-file summary (path and added/removed line counts) against the snapshot: changes to existing files, and new files the worker wrote with its file tools. Files that only appeared as side effects of its commands (build output, caches, logs) are listed but left out — except for Codex, which creates most files through shell heredocs, so its new files are kept unless they look like caches or build output. Diffs up to 8 KB are included inline; larger diffs are read with `show_diff(task_id: id)` before applying, or from the absolute patch path in the result. For continuation lines the limit covers all parts together; for plans it covers the integrated diff. `show_diff` also accepts `paths: ["src/file.ts"]`, a character `offset`, and `max_chars` (40,000 by default, up to 45,000); its continuation hint gives the next offset. Keep the same paths on later pages. The patch, the run log and the task's saved state (`task.json`, no secrets, including when its result was delivered) stay under `~/.claude-windows/agent-tasks` for 7 days.
- **Applying.** `apply_task_changes` checks the patch first and applies it to the working tree only — never staged — with your usual Claude Code permission for that tool. If nearby edits prevent the exact patch, CPPO tries a 3-way merge against a snapshot of your current files (including untracked files within the snapshot budget), using the base of the task's diff so earlier uncommitted work you reverted stays reverted. A clean merge applies its diff and reports that it used a 3-way merge; conflicts apply nothing and list the files. Pass `resolve: true` to start a worker that merges the whole change onto your current files; `wait_task` returns its report and diff, and applying it marks the original tasks applied too. Resolve tasks get the usual checks and review. Results with markers remaining in known conflict files cannot be applied; the refusal names those files.
- **Applying several tasks.** Pass exactly one of `task_id` or `task_ids: [id1, id2, …]` to merge task or plan results onto your current files in that order. CPPO runs configured project checks on the combined result in a scratch worktree before applying anything. After about 200 seconds, a still-running check returns progress and applies nothing: call again with the same arguments when it passes. CPPO reuses the verdict only when the recomputed result has the same tree; edits to your files can require new checks. At most one combined check runs per repo; a different result replaces it, and closing the window stops it. Conflicts or failed checks leave your files alone; `resolve: true` starts one worker covering all the tasks, and `checks: false` allows applying a clean merge despite failed checks. Held reviews still require `accept_review: true`.
- **Commit retention.** Private `refs/cppo/tasks/<id>/…` and `refs/cppo/plans/<id>/…` keep snapshot, result and integration commits alive after worktree removal, including across Git garbage collection. They are deleted when the records are pruned. User branches, HEAD and index are never moved.
- **Limits.** 3 tasks at a time per window by default — set `cppo.agentTasks.maxRunning` (1–8); more are queued and start as one finishes. Each gets 2 hours and 300 turns unless the lead sets `minutes` (5–480) or `max_turns` (10–1000); a run with no output for 45 minutes is taken as stuck. Each run also sits inside a hard `timeout` wall of its own (its limit plus two minutes), so even with no one watching it can't outlive its limit. The worker is told its limits so it can stop in time to report.
- **Tasks survive a restart of the window.** Switching account or provider, *Reload Window*, an SSH reconnect and a crashed extension host all restart the extension host — which used to drop every running task (the lead then asked for ids that no longer existed) and discard the worktree. Now each run is a detached process in its own session, writing its stream straight to `log.jsonl`, with its state mirrored in a `task.json` beside it (no secrets). When the window's extension host comes back it **re-adopts** a task that is still running (replaying the log to restore its progress, then watching it again for its remaining time), **collects** one that finished while the window was away, and the lead can still `wait_task` / `apply_task_changes` it by id. The workers server also keeps its port and tokens across restarts (`cppo-endpoint.json` in the window's config folder, owner-only), so a Claude Code session that was already running reconnects to the same address, and a re-adopted run's consultations keep working. If the lead loses track of its ids (a restart, a reset of its context) it calls `list_tasks`. Because closing a window no longer kills its tasks, a task you don't want any more is stopped with *Show Agent Tasks → Cancel* (or the lead's `cancel_task`) — otherwise it runs to its end or its limit and is collected the next time the window opens. Tasks started before this version are not restored.
- **Stopped runs keep their work.** A run stopped at a limit or cancelled keeps the changes it made: the lead can apply them, or continue with `start_task(after: id)` — the follow-up starts from them and is told where the run stopped, with its last message.
- **Team mode (opt-in).** `start_task(team: true)` lets one worker split the task among several agents of its own, working in parallel in the same worktree:
  - **Google AI:** an agy swarm. The coordinator is told to put members only on models you've enabled for agent tasks on that provider, plus its own model; the allowed thinking-level slugs are listed explicitly. If it picks another model anyway, CPPO warns once and records the member, model and any later switch in the transcript and report. Members can only read and edit files by exact path, so the coordinator finds what each needs and briefs them. CPPO ends the run at the final report, instead of letting agy's idle monitor keep it open.
  - **Codex:** sub-agents. Team runs save sessions so sub-agents can start; CPPO deletes those sessions afterwards.
  - **Claude Code** (Anthropic login, API key, Z.ai, Poe, gateways): subagents, plus Claude Code's Workflow tool, which is off for tasks that aren't in team mode.

  The task's token count includes every member. A team uses the plan's quota several times faster, so `cppo.agentTasks.teamMode` decides: `ask` (default: a confirmation per task, with *Always allow*), `allow`, or `off`. It suits work that splits into independent parts, such as several modules or a review of several areas.
- **When a plan runs out, another worker takes over.** A run that hits its plan's limit (Google AI's "Individual quota reached… Resets in 2h20m", Codex's usage limit, Z.ai's 5-hour limit) used to just fail. Now CPPO:
  - notes that plan (for Google AI, its Gemini or third-party model group) as used up until it resets, so nothing is sent there meanwhile — role calls, tasks named by worker, consultations. A plan whose latest usage report already shows a window at the hand-off share (97%) is treated the same way: past its limit Google AI may go on serving on paid AI credits;
  - continues the task on the next worker of its role that has usage left (tasks started by worker name use `implement`'s chain), starting from the changes so far, with the task, the previous worker's last message, and a warning that an edit may have been cut off;
  - checks a running task's plan every 10 minutes and hands off at 97% of a window (`cppo.agentTasks.handoffAtPct`), before it stops mid-edit — swarms use a plan fastest;
  - keeps the lead on the original id: `wait_task` and the background waiter follow the hand-offs and return every part's report and compact changes summary, `apply_task_changes` applies them all, `cancel_task` stops whichever part is running. Up to 3 hand-offs per task; team mode carries over.

  Google AI errors refresh usage first to identify the full model groups: a Claude/GPT member running out doesn't block Gemini, and a healthy Gemini lead can continue the task again. The 10-minute watch checks the lead's group and the groups of current swarm members on enabled models; an off-list member is reported and doesn't trigger a proactive hand-off of its own.

  If a new task cannot start solely because every candidate is blocked by exhausted quota or `handoffAtPct`, `cppo.agentTasks.whenPlansUsedUp: wait` (default) queues it until the earliest known reset. CPPO re-routes at the reset, waiting again if needed, up to three reset waits, then fails with the reasons. Missing sign-ins/keys or unknown reset times produce an error instead. `fail` opts out. The queue survives restarts; lists, hover and transcripts show “waiting for a reset until HH:MM”. For a reset more than 10 minutes away, `wait_task` returns immediately and tells the lead it needn't keep waiting, and the Stop hook lets the lead stop. Resets within 10 minutes follow ordinary queued-task behavior: `wait_task` waits up to `seconds`, and the Stop hook requires a live background waiter or continued waiting.

  `cppo.agentTasks.onQuota: stop` keeps the old behaviour (the run stops, its changes are kept).
- **Checks.** Run *CPPO: Set Up This Project* for four explained steps: **Checks**, **Review mode**, **Project briefing**, and optional **Visual checks**. Checks are a build, type-check or test command CPPO runs on every task result in a fresh copy, before you or the lead see it; failures and their output go back to the worker to fix. Setup suggests commands from Node, CMake, Cargo, Go, Python, Make, Gradle and Maven projects, including subdirectories up to three levels deep, plus repository check scripts and simple CI steps. Suggestions show the tools found in your login shell (or PATH on Windows), with versions for known build and test tools; missing tools stay visible with installation hints, and setup warns before you use one. You can edit or combine commands and try one before saving. The trial uses a fresh copy of HEAD plus saved, uncommitted changes, with progress and cancellation; it reports the duration and the last output on failure, and lets you keep, edit or drop the command. Setup also saves your cross-review mode. Settings stay in the selected workspace/folder, including remote windows. You can also set `cppo.agentTasks.checks` in your workspace's `.vscode/settings.json` directly, for example `"npm run compile"`. After a worker finishes, CPPO runs it with `bash -lc` in a fresh worktree of the included result, with the same dependency links. The task stays running, with a *checking* phase. Failures go back to the worker to fix before the lead reviews; `cppo.agentTasks.checkRounds` allows 2 fix rounds by default (0 = report only), and `cppo.agentTasks.checkMinutes` limits each check to 20 minutes. The original task id follows every fix, and its result and transcript show the checks, duration and last output for each part. The lead can pass `checks: false` for a task, such as docs-only work.

  Checks are off until you configure a command or visual checks. **The command runs the worker's code on this machine, like testing it yourself would.** It gets `CPPO_TASK_ID`, `CPPO_REPO` (your repo), `CPPO_WORKTREE` (the check copy), `CPPO_CHECK_CACHE` (a persistent, private cache directory for this repo), and `CPPO_VISUAL_OUT` (an empty, private directory for this run's captured images). Use the cache for incremental builds, for example `cmake -S "$CPPO_WORKTREE" -B "$CPPO_CHECK_CACHE/build" && cmake --build "$CPPO_CHECK_CACHE/build" -j && ctest --test-dir "$CPPO_CHECK_CACHE/build"`. Check output is kept in the task's `checks.log` (up to 2 MB); check worktrees are removed afterwards. Cancelling stops a running check; after an extension-host restart it reruns from scratch.

- **Visual checks.** *Set Up This Project* explains reference pictures (how things should look), then suggests folders containing PNG, JPEG or WebP images, favouring names like golden, baseline or screenshots. It also suggests capture scripts from the repository and reminds you to write images into `$CPPO_VISUAL_OUT`; pairs are matched by file name. You can browse for another folder, create `.cppo/visual-references` empty for now, or skip visual setup. Hash files alone are not reference pictures. Or configure a workspace/folder setting:

  ```json
  "cppo.agentTasks.visualChecks": {
    "references": "devtools/bench/golden",
    "command": "devtools/bench/capture.sh --out \"$CPPO_VISUAL_OUT\"",
    "instructions": "Flag missing geometry and lighting changes.",
    "pixelTolerance": 1,
    "maxPairs": 12
  }
  ```

  **No reference pictures yet?** Choose *Create .cppo/visual-references (empty for now)* during setup; a `.gitkeep` lets you commit the empty folder. Then run a task with a capture command. Run *CPPO: Save Captures as References*, choose a recent task or plan (newest first, with image and verdict counts), and select which captures to keep. All are selected initially, with each verdict shown. CPPO confirms the copy and asks before replacing existing files, preserves relative names, and creates the configured folder as needed. Commit the reference pictures so later task copies have them.

  The checks command and/or the optional capture command write images to `$CPPO_VISUAL_OUT`. Capture runs only after passing checks, in the same copy with the same environment; a capture failure uses the normal check fix rounds. References are repo-relative (read from the checked result) or absolute. `images` defaults to `**/*.{png,jpg,jpeg,webp}` relative to the output directory. Matching uses relative paths first, then a unique file name; ambiguous names are reported without guessing. Byte-identical images pass locally. Equal-size, 8-bit non-interlaced RGB/RGBA/gray PNGs also pass when every channel is within `pixelTolerance` (default 0); results report the maximum channel difference. Other PNG encodings go to the reviewer.

  Other pairs go to the **visual-review** role, reference then new, in batches of up to four pairs within the existing 8-image/20 MB limits. Images over 5 MB are skipped without resizing. `maxPairs` defaults to 12 (maximum 40); extra pairs are listed as not compared. A **regression** goes back to the same worker under `checkRounds`; **intended**, **unclear** and images without a reference pass and are reported to the lead. `wait_task`, `wait_plan` and transcripts show a **Visual checks:** block with counts, non-same pairs, paths and the reviewer. Captures and reviewed references stay in the private task folder until task cleanup so fix workers can inspect them. Integrated plans run visual checks too. Optional visual review shares the check deadline and cancellation; if no image-capable worker is available, it passes with `visual checks skipped: no image-capable worker`. The lead only needs to inspect unclear lines. Omit `visualChecks` to turn this off; `checks: false` also skips it.

- **Cross-review.** Set `cppo.agentTasks.review` to `"on"` in your workspace/folder settings to have a worker from another provider review the combined change after all quota hand-offs and check fixes finish. CPPO uses the `review` role's chain, tries other providers first, and falls back to a different model on the same provider only if needed (the result says so). The task stays running in a *reviewing* phase; findings come with `wait_task` and appear in the transcript. Set `"hold"` to refuse `apply_task_changes` when the reviewer finds issues until the lead weighs them and passes `accept_review: true`. A failed review or an unclear verdict is reported and doesn't hold the result. Cross-review is off by default; `review: false` skips it for a task and its continuations, and art roles skip it. After a host restart an interrupted review reruns; cancelling keeps the changes and ignores the review's eventual answer.

  Large diffs are grouped by directory and related file names, with large files split at hunks (and huge hunks split into consecutive ranges). CPPO reviews up to eight parts, two at a time, then deduplicates the findings in one synthesis call. If synthesis fails, findings are merged by severity. Every result records the part count, reviewer per part and any files not reviewed because of the limit or a failure; incomplete coverage is never reported as a clean verdict. Re-reviews and plans use the same path.

  Set `"fix"` to send high and medium findings back to the same worker to fix or dispute, then check and review again. `cppo.agentTasks.reviewFixRounds` allows 1–3 fix rounds (default 2). Re-reviews prefer the previous reviewer and include earlier findings and the worker's `## Findings` answers. Results show the round history; transcripts keep each review in its task part. Clean, low-only, unclear or failed reviews stop the loop, as does the round limit; the final result is reported without holding apply. Pending fixes survive a restart; cancellation stops the continuation line.
- **Reviewing the lead's edits.** Before saying hand-written changes are ready to commit, the lead calls `review_changes(purpose: "what the change should do")`. It returns `Started review r…` at once. Run the returned `cppo-wait r…` command in the background, or call `wait_review(review_id: "r…", seconds: 120)` (up to 240 seconds), to read the verdict, findings, reviewers, coverage notes and duration. The Stop hook blocks an ending turn while a review runs without a live waiter or finishes unread, just as for tasks. This works with answer-only reviewers; agent tasks need not be enabled.
  - By default it reviews `git diff HEAD` in the workspace repo plus untracked, non-ignored text files. Pass `base: "staged"` for the staged diff plus untracked files, `paths: ["src/file.ts", "docs"]` to limit files, or `effort` to set reviewer effort. Untracked binary or non-UTF-8 files, untracked files over 1 MB and untracked symlinks are skipped and listed. Gitignored files stay out. Reviews prefer another provider from the `review` role, using the login worker's provider as the lead's provider; same-provider fallback is identified in the result.
  - Review results survive reloads for 24 hours; an interrupted running review reports failure and can be started again. Each finished review also contributes its findings as a separate change to briefing-lesson history.
- **Chains and fan-in.** `after` also builds pipelines: a task starts from another's result (waiting for it if it's still running), so fix → test → docs can be queued at once. Pass `after: [id1, id2]` for up to six predecessors from the same repo; an empty string or array starts from the repo. CPPO follows their hand-offs and check fixes and merges their results into a base with their ancestry. If they conflict, the worker's starting files contain markers and its prompt names the files to resolve first. Workers are told where unfinished predecessors stopped, including fan-in predecessors. `include` is refused with `after`. Applying a descendant applies and marks every unapplied ancestor once, including both branches of a fan-in; hold reviews cover all of them.
- **Plans.** `start_plan` accepts an optional `title`, shared `context`, `review` flag, and 1–12 `steps`: each has a unique lowercase `key` (letters, digits and hyphens, up to 24 characters), `task`, and `role` or `worker`. Prefer roles for normal routing and fallbacks. Steps may name up to six predecessor keys in `after`, and use the usual `context`, `effort`, `team`, `minutes`, `max_turns` and `checks` options. Unknown keys, duplicates and cycles are refused. All roots share one snapshot taken at plan start; dependents fan in their predecessors and use the usual running-task limit. Briefings reach each task normally.
  - Per-step checks run normally (`checks: false` skips them), while cross-review runs on the complete plan. Once every step finishes, CPPO integrates the leaf results, starts an `implement` worker for integration conflicts, runs combined project checks with `checkRounds` fix attempts, then reviews the whole diff. The fix worker prefers the last-finished leaf's worker, with `implement` routing as fallback. `review: false` skips plan review; workspace `review: hold` holds applying the plan when findings need acceptance. In `fix` mode, high and medium plan findings go to a fix worker, followed by combined checks and re-review, up to `reviewFixRounds`. The plan keeps each review and the worker's answers across restarts.
  - `wait_plan(plan_id: id)` waits up to 240 seconds and reports each step, the current phase, reports, integration notes, checks, review and compact combined changes. The background waiter also follows plans through integration; prefer it to repeated polling. `list_tasks` shows plans above tasks, and *Show Agent Tasks* and *Show Agent Task Transcript* open the plan page with links to task transcripts. `apply_task_changes(task_id: planId)` reuses the plan's checks when your current files match its base snapshot, otherwise checks the combined result with the same call-again behavior as combined applies (`checks: false` skips this). Applying marks the plan and its steps applied; `cancel_task(task_id: planId)` cancels its steps and integration.
  - Plans are saved owner-only under `agent-tasks/plans/<id>.json` and resume after a restart without launching a step twice. A step counts only when it finishes: one that is cancelled, fails or stops at its limit (even with partial changes) fails the plan, as does one that cannot start; its dependents are cancelled; independent steps keep running, and the plan fails once they finish. Invalid routing on the very first step rejects `start_plan` and removes the unused plan. `retry_plan_step(plan_id: id, key: key)` replaces a failed step and requeues its dependents, with optional `task`, `role` or `worker` overrides. An integration worker that leaves conflict markers fails the plan with the file names; retrying a step creates a new integration attempt. Unfinished plans retain their tasks; finished plans and their tasks are pruned together after seven days.
- **Background waiting.** `start_task` and `start_plan` return an absolute `cppo-wait <id>` command. The lead runs it with Bash's `run_in_background`, then keeps working or ends its turn; Claude Code delivers its output when the command exits. One command can wait for several task or plan ids, with `--any` to wake after the first finishes. The owner-only wrapper sits beside `cppo-endpoint.json` in the window's config folder, uses the lead's local connection, and is refreshed on each server start. It retries a disconnected window every 5 seconds for up to 10 minutes, re-reading the endpoint each time, and stops after 8 hours overall. `wait_task` and `wait_plan` remain available.
- **The lead reads finished results.** CPPO's Claude Code **Stop hook** (`stop_check`) blocks ending a turn with running tasks that have no live background waiter, or finished tasks whose results are unread. An open waiter request or a poll within the last 5 minutes lets the lead end its turn. Delivered terminal results are saved on tasks and plans, including every continuation part, so large tool results saved to files do not cause repeated waits. The hook also checks the session transcript, only tracks tasks this session started, allows distant reset waits, does not fire on Esc, and gives up after 60 blocks in a row. Needs a recent Claude Code (checked on 2.1.303); the hook is removed when no agent worker is enabled.
- **Workers can consult.** A run can call `delegate` itself — GLM asking Claude on your subscription for a second opinion mid-task, say — plus `list_workers` and `provider_usage`. It can't start tasks: runs reach the workers server with a token limited to those three tools.

### Project briefing

Keep shared conventions, architecture notes, build commands and things workers must leave alone in **`.cppo/briefing.md`** at the repo root. *CPPO: Edit Project Briefing* opens it, creating a short template if needed; the account hover links to it too. The lead should keep these notes current instead of repeating conventions in every task. CPPO reads the user's working tree, so uncommitted edits count.

*CPPO: Set Up This Project* can draft a missing briefing or redraft an existing one. **Explore the repository (recommended)** uses an agent worker from your `implement` role, falling back to another enabled agent worker. It reads the repository and follows its documentation and recent history for up to 20 minutes, with cancellable progress. It does not run builds or checks. The agent writes only a draft in its scratch copy; CPPO reads the collected draft without applying the task’s changes and marks the task handled. If exploration fails or produces no draft, setup automatically tries **Quick draft (one answer, about a minute)**. With no available agent worker, it uses the quick draft directly.

The quick draft asks the `second-opinion` role, then other enabled workers if needed. It receives the README (12 KB), up to eight linked in-repo Markdown documents (6 KB each), up to eight planning/status/design files within three folder levels (4 KB each), a documentation index of up to 150 Markdown paths and first headings under `doc/`, `docs/`, `design/` and `notes/`, and the latest 30 commit subjects. It also gets `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` (8 KB each), top-level names and detected/chosen checks. Excerpts share an 80 KB total budget, so larger inputs are clipped with notices.

Both modes draft up to **12 KB** covering current phase/status, the definition of done and documented gates, an area-to-document reading index, layout, conventions, things not to touch and unknowns. The selected check command is authoritative. You see a diff before accepting or editing; only **Accept** writes `.cppo/briefing.md`, and a redraft preserves **Lessons from reviews** within the draft budget. If no worker answers, setup offers a template to fill in.

If Claude Code project memory exists in a CPPO profile or the default `~/.claude`, setup offers to include your saved notes and rulings, **off by default**. Closing the prompt continues without notes. The prompt names the drafting worker/provider and possible fallbacks. Only this project’s `memory/*.md` files are read after you opt in, up to 32 KB total (the MEMORY.md index first, then rulings and decisions); profile credentials and other files are excluded. Keep secrets and personal data out of source documents, saved notes and the briefing. A repo with workers enabled and neither checks nor a briefing gets a one-time setup invitation; `start_task` points out either missing piece.

**Learn from reviews.** Run *CPPO: Suggest Briefing Lessons*, or choose **Review** on the reminder after ten new reviews in this repo. A worker in your **second-opinion** role receives up to 60 KB of the newest findings from this repo's last 30 days of task and plan reviews (including every fix round), the current briefing (up to 16 KB), and previously rejected lessons. It suggests up to five short instructions for problems seen in at least two different tasks. Select any to append as dated bullets under **Lessons from reviews**; the section stays within 2 KB by dropping the oldest bullets. Unselected suggestions are remembered per repo on this host (up to 100, in `~/.claude-windows/.state.json`) and filtered out on later runs; cancelling the picker makes no selection. **Later** defers the reminder until ten more reviews arrive. Compact review records are kept on this host for 30 days, separate from seven-day task cleanup; an upgrade imports reviews still on disk, but cannot recover already-pruned reviews. `list_workers` compares clean first reviews before and since the first accepted lesson.

Every agent task gets, in order:

1. `.cppo/briefing.md`.
2. Root instruction files its runner doesn't read natively: `AGENTS.md` and `GEMINI.md` for Claude Code; `CLAUDE.md` and `GEMINI.md` for Codex; `CLAUDE.md` and `AGENTS.md` for Google AI. CPPO assumes agy reads `GEMINI.md` natively; its launcher doesn't override instruction discovery.
3. The configured checks command, unless the lead skipped checks for that task.
4. Recent finished tasks for this exact repo path on this host, across windows: date, worker, status/applied, task, changed files and a report excerpt. Defaults to 5 (0–10); prefers done/applied work, skips cancelled tasks and the task's own continuation line, and presents the selected work newest first.

File parts are limited to **12 KB each** (a full 12 KB `.cppo/briefing.md` fits, with its heading added separately), recent work to **6 KB**, and the whole agent briefing to **24 KB**, with clipping notices. Missing or unreadable files are skipped, and symlinks outside the repo are refused. Quota hand-offs and check fixes get a fresh briefing. It is project background; the task text wins on conflict.

`start_task` reports the briefing's size and parts. Each task saves its copy as owner-only `briefing.md` in its task directory and shows a collapsed **Briefing** transcript section (text preview up to 4 KB). The lead's `get_briefing(runner: "claude" | "codex" | "google")` previews what that runner would get; workers' restricted tokens cannot call it.

**Consultations and cross-reviews** get only `.cppo/briefing.md`, up to **6 KB**, prepended to the context. A longer briefing is condensed by section: lessons from reviews, then conventions and what not to touch, then the definition of done, then the project summary; the reading index and layout are left out. The briefing yields to the lead's context under the context limit and is silently skipped without a workspace repo. This short briefing is sent to the provider like any other context, so **keep secrets out of it**. `cppo.briefing.consultations` turns that off; `cppo.briefing.enabled` turns off all briefing delivery. Both default to on and, like `cppo.briefing.recentTasks`, are workspace/folder settings. Briefings are unavailable in Restricted Mode.

### Seeing what workers did

The account's hover card lists the workers and the recent tasks: worker, progress and current action while running; files changed and whether applied when done; why it stopped.

- **Transcripts.** A task's worker name in the hover opens that task's transcript; a worker under *Workers* (with a count) lists its tasks and consultations in this window. Transcripts open in the Markdown preview. A task's shows its run — messages, each tool call with its command or edit, results and thinking collapsed, the report and changes — and follows along while it runs. For a team task, each member (a Google AI swarm member, a Codex sub-agent, a Claude Code subagent) gets its own part under *Team*, and the lead's run marks where it started each one; a consultation's shows the question, context and answer. Also *CPPO: Show Worker Transcripts*. Consultations are kept in memory only, the latest 50.
- **Usage.** `provider_usage` (for the lead and for runs) and *CPPO: Show Provider Usage* report how much of each plan is used, so work can be balanced across the different services you use: the Anthropic login's 5-hour, weekly and per-model weekly windows (from the usage report Claude Code caches in this account's windows — just a file read — and its rate-limit reports on login-worker calls), the ChatGPT plan's Codex windows (from Codex itself, without sending a message), the Google AI plan's windows (from `agy`'s `/usage`, no model call), Z.ai's Coding Plan windows (from its quota monitor — unofficial, may change), and this window's calls, tasks and tokens per worker.

### OpenAI Codex as a worker

*Add a Provider → OpenAI Codex* adds GPT models (e.g. `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-luna` — whatever Codex lists for your account) as workers. Everything runs through the **Codex CLI itself**: the OpenAI extension's bundled `codex`, or `codex` on PATH.

![Codex as a worker: read-only consultations, agent tasks in the worktree, plan usage from codex app-server](docs/diagrams/codex.png)

- **Signing in.** *ChatGPT plan* uses Codex's own sign-in; the extension never reads or sends its tokens. Each provider gets **a sign-in of its own** by default (a Codex home at `~/.claude-windows/codex/<id>`): adding it opens a terminal running `codex login` for the ChatGPT account you want *there* (`--device-auth` in a remote window, where the browser is on another machine), and shows who it ended up signed in as. That matters because this host has only **one** Codex sign-in, `~/.codex`, shared by every Claude account on the same Linux user — a work account's provider must not quietly ride on a personal ChatGPT account, or the reverse. Using the host's sign-in is an explicit choice (it names the account Codex is signed in as and who else uses it), and *Edit or Remove a Provider* switches either way. If a Codex sign-in is left on the host by a provider that no longer exists (a lost state file, say), adding a Codex provider offers to **reuse it**, showing which ChatGPT account it belongs to, so you can avoid attaching a work sign-in to a personal Claude account. If two Claude accounts' providers on a host both still use `~/.codex`, CPPO says so once and offers each its own sign-in; it never changes one by itself. *OpenAI API key* is billed per token: the key stays in VS Code's secret storage and reaches each run as `CODEX_API_KEY`, with a Codex home of its own, so it never touches any Codex sign-in or config.
- **Consultations** run `codex exec` read-only, in an empty temporary folder, with the shell and other tools off and your Codex config and rules not loaded — the task and the lead's material, nothing else.
- **Agent tasks** run Codex in the worktree with `--approve-for-me`: its workspace-write sandbox (writes only inside the worktree; linked dependency folders can be read but not written; commands get no network), approval requests reviewed automatically, browser, desktop and plugins off, nothing kept on disk (`--ephemeral`) and sub-agents off — except in [team mode](#agent-tasks-real-work-reviewed-by-the-lead), where Codex has to save its sessions for sub-agents to start; CPPO copies the sub-agents' logs into the task's transcript, then deletes the sessions when the task ends. It can consult other workers through the workers MCP server with the restricted token. Its transcript shows each shell command, edit and consultation. Limits count Codex *steps* (each message, command or edit).
- **Usage.** On a ChatGPT plan, `provider_usage` shows the plan's Codex windows (5-hour and weekly, and any per-model limits) from Codex's own report, read without sending a message. On an API key, tokens only.
- **Test connection** asks Codex who it's signed in as (ChatGPT plan), or checks the key against OpenAI's model list (API key). *Refresh model list* re-reads what Codex offers.

#### GPT in chat windows (OpenAI API key)

### Google AI as a worker

*Add a Provider → Google AI (Antigravity)* adds the models **your Google AI plan** includes — whatever `agy models` lists for your account, e.g. Gemini 4 Neon, Carbon and Hydrogen and Claude Opus/Sonnet 5.5 on AI Ultra; re-read daily, so Google's changes show up — as workers. Everything runs through **Antigravity's own CLI** (`agy`); the extension never reads or sends its sign-in. A plan can't serve a chat window, and Gemini API keys are not offered here: they bill separately and the plan's quota doesn't apply to them.

- **Signing in.** Each provider gets **a sign-in of its own** by default: a private `HOME` (`~/.claude-windows/agy/<id>/home`) in which `agy` keeps its token as a file, with no D-Bus session — so a work provider and a personal one can't quietly ride on the same Google account. Adding it opens a terminal running `agy` for you to sign in (its browser may be a fresh profile); CPPO then checks with `agy models` — a signed-out `agy -p` doesn't fail, it opens a browser sign-in and hangs, so CPPO never sends a prompt without that check. Using the host's own sign-in (one per Linux user, possibly in the OS keyring) is an explicit choice, with the same one-time notice as Codex's when two Claude accounts share it. `AGY_ACCOUNT` isn't used: agy ignores a wrong value, so it can't pin an account.
- **Consultations** run `agy -p` in an empty temporary folder with shell and URL actions denied.
- **Agent tasks are edit-only and kept to their worktree.** `agy` lets a model retry a refused command *outside* its sandbox (`BypassSandbox`), and no setting turns that off, so CPPO never allows commands: the worker reads and edits files in the worktree and tells the lead which checks to run. That's why Google workers are skipped for `test-and-fix`.
  - **Confinement.** In a headless run `agy` doesn't hold a model to its workspace by itself, and anything that needs a confirmation (a protected path like `.git`, sometimes an edit) cancels the whole run. So each run gets its own settings file: reads and writes are allowed in the worktree and refused everywhere else (every existing path outside it, the worktree's `.git` and `.agents`, and sensitive names in your home such as `.ssh` or `.bashrc`, even before they exist). A refusal is an error the model works around, not the end of its run. Consultations get the same treatment in their empty folder. A write outside the worktree that still got through — `agy`'s rules can't name a file that doesn't exist yet in a folder above the worktree — is listed in the report.
  - **Search and history.** `agy`'s own search tools need the shell, so CPPO gives each run read-only tools of its own (`cppo-files`: `search_files`, `find_files`, `list_dir`, `git_log`, `git_show`, `git_diff`), confined to the worktree and run without a shell. A review of commits works from their real diffs.
  - **A refused action no longer ends the work.** If a run is still cut short by one, CPPO continues the same conversation (up to 3 times, while time is left), telling the model what was refused and what to use instead.
  - It can consult other workers through the workers MCP server. CPPO adds its servers to the worktree's `.agents/mcp_config.json` (merged into the repo's own, if it has one) and restores that file before the diff is taken. Refused actions are listed in the task's report; a run that changed nothing because of one is marked failed.
- **2D art.** `agy`'s image tool saves its pictures outside the worktree as 1024×1024 JPEGs with any checkerboard "transparency" painted in; CPPO copies them into `assets/generated/` and says so in the report. Codex ranks ahead of Google for `2d-art`.
- **Usage.** `provider_usage` shows the plan's 5-hour and weekly windows for each model group (Gemini; Claude and GPT) from `agy`'s built-in `/usage` report — free, no model call. A Gemini worker is passed over only when the Gemini group is near its threshold, and likewise for the other group.
- **Test connection** checks the sign-in and lists the models; it never sends a prompt.

An API-key Codex provider can also bill a whole chat window: *Edit or Remove a Provider → Codex → Chat-window models* (or *Set up chat windows* when adding it, or picking it under *Switch provider*) chooses which GPT models appear in Claude Code's model picker and which one is the default.

![GPT in a chat window: Claude Code talks to the local LiteLLM proxy, which calls OpenAI with your API key](docs/diagrams/gpt-chat-window.png)

- Claude Code's model slots get GPT models — sonnet (its default) your pick, opus and haiku the closest enabled match (e.g. `gpt-6-astra`, `gpt-6-luna`); haiku also runs Claude Code's titles and summaries. Only the enabled models are allowed, so a Claude model saved earlier falls back to one of them.
- Same proxy as for non-Claude gateway models: hash-pinned LiteLLM, `127.0.0.1` only, the key in its memory, stopped when the models are turned off or the provider removed.
- **Billed per token to the API key** — an OpenAI Platform key is separate from a ChatGPT plan, which includes Codex but not API usage. Codex workers on a ChatGPT plan keep counting toward the plan.
- Claude Code is built for Claude; GPT uses its tools, but less reliably.
- Not for a ChatGPT plan: tools that do this (LiteLLM's `chatgpt/` provider among them) sign in with the Codex CLI's own OAuth client and present themselves as Codex to ChatGPT's private backend. This extension doesn't — the plan is only ever used by Codex itself.

---

### Client versions and updates

Some providers offer new models only to newer clients. CPPO reads the installed Codex or Antigravity version with `--version` for clients used by enabled providers on this host. It checks for a newer stable release at startup and while the window stays open, at most once a day per client across all windows and accounts. *Refresh model list* on a Codex provider, or *Refresh models* on a Google AI provider, starts a background version check when the lookup finishes, bypassing the daily cache. The model lookup result or error appears independently of the version notice. CPPO keeps the last successful version reading for each resolved binary. Failed checks only go to the CPPO log.

A notice says which version is available and why updating can unlock more models. **Update now** runs visibly in a new terminal named *CPPO: Update Codex* or *CPPO: Update Antigravity*. It uses `npm install -g @openai/codex@<latest>` for a global npm Codex install, keeping its install prefix and using that prefix’s npm when available or npm on PATH otherwise, `brew upgrade codex` for Homebrew, or `<agy bin> update` for Antigravity. CPPO resolves the binary's real path first; for other Codex installs, including the OpenAI extension's bundled binary, it explains how it is installed and opens the releases page. It never installs or updates a client automatically. CPPO uses Linux’s `flock` to allow one update per resolved installation across windows. If agent tasks using that client are running anywhere on the host, CPPO asks before proceeding; those tasks keep their current process. When the update command exits, CPPO re-reads the version, reports what changed, and refreshes provider model lists. The terminal output stays open until you press Enter; **Done** checks whether the command has finished.

**What's new** opens [Codex releases](https://github.com/openai/codex/releases) or [Antigravity's changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md). **Skip this version** remembers your choice on this host; a later version can notify again. Each new release is announced once per host. The model refresh result includes **Update now** when an update is already known, including after **Skip this version**. Provider menus, the Orchestration panel, the account hover and `list_workers` show the installed version and `· <latest> available` when relevant.

Set **`cppo.clientUpdates.check`** to `false` to disable the entire feature, including checks on model refresh. It defaults to `true`, can only be set at machine scope, and works in Restricted Mode because it reads no workspace content. The only version requests are anonymous HTTPS GETs to [`registry.npmjs.org/@openai/codex/latest`](https://registry.npmjs.org/@openai/codex/latest) for Codex and [`raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md`](https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md) for Antigravity, only when the corresponding client is in use. These direct requests use the generic `User-Agent: cppo`, no cookies or identifiers, and carry no account, project, path or machine data. Results, timestamps and notification/skip choices stay in `~/.claude-windows/client-versions.json` on this host (mode `600`). Updates you explicitly start use the client's own updater or package manager.

## Commands

All under **CPPO** in the Command Palette; most are also in the status bar hover.

| Command | What it does |
| --- | --- |
| Switch Account for This Window | Pick a saved account; reloads the window. |
| Save Current Account | Save the account this window is signed in as (usually automatic). |
| Account Quick Action | The status bar click. |
| Forget a Saved Account | Remove an account and delete its token everywhere on this host. |
| Switch Provider for This Window | Anthropic, an API key, or a gateway; reloads the window. |
| Add a Provider | Presets (Z.ai, Poe), OpenAI Codex or Google AI (workers), an Anthropic API key, or a custom gateway. |
| Edit or Remove a Provider | Key, URL, models, connection test, non-Claude models, workers, thinking levels and Sees images overrides. |
| Check Image Support | Test all enabled workers now; report results in a notification and the log. |
| Show Agent Tasks | Open a task's transcript, log or patch, or cancel it. |
| Edit Project Briefing | Open or create `.cppo/briefing.md` in the workspace repo for notes shared with workers. |
| Set Up This Project | Explain and suggest checks with tool availability, choose review mode, review a project briefing, and optionally set up visual references and capture commands. |
| Save Captures as References | Choose captured pictures from a recent task or plan and save them as the project’s reference pictures. |
| Suggest Briefing Lessons | Review recurring findings and select lessons to add to `.cppo/briefing.md`. |
| Restart Extension | Restart this window's extensions (VS Code's extension host) when something is stuck — also in the account hover and on CPPO's error messages, and available even when CPPO failed to start. Claude Code reconnects; agent tasks keep running and are taken back. |
| Show Worker Transcripts | A worker's tasks and consultations in this window. |
| Show Provider Usage | How much of each plan is used. |
| Orchestration (Roles and Fallbacks) | Roles by category, their chains, effort and thresholds, and who serves each now. |
| Show Log | What the extension has been doing. |

**Settings.** Everything else is managed from the status bar and these commands.

| Setting | Default | What it does |
| --- | --- | --- |
| `cppo.agentTasks.maxRunning` | `3` | Agent tasks that may run at once in a window (1–8). More are queued; raising it starts queued tasks right away. |
| `cppo.briefing.enabled` | `true` | Send the shared project briefing to workers. Workspace/folder setting. |
| `cppo.briefing.recentTasks` | `5` | Recent finished tasks from this repo to include in agent briefings (0–10), across windows on this host. Workspace/folder setting. |
| `cppo.briefing.consultations` | `true` | Send up to 6 KB of `.cppo/briefing.md` to delegate consultations and cross-reviews; the lead's context gets priority. Workspace/folder setting. |
| `cppo.agentTasks.onQuota` | `continue` | When a task's plan runs out, or reaches `handoffAtPct`: `continue` on the next worker of its role with usage left, or `stop` (the run stops, its changes are kept). |
| `cppo.agentTasks.whenPlansUsedUp` | `wait` | Queue a new task when all candidates are blocked by exhausted quota or handoffAtPct and a reset is known; re-route at each reset, up to 3 waits. `fail` opts out. |
| Orchestration → Thresholds → Spread load (`RolePolicy.spreadLoad`) | `false` | Prefer the least-full plan below thresholds; chain order breaks ties. Saved with roles per account/host, not in VS Code settings. |
| `cppo.agentTasks.handoffAtPct` | `97` | A running task's plan is checked every 10 minutes; at this share of a usage window it is handed off (50–100; 100 = only when the plan runs out). |
| `cppo.agentTasks.checks` | `""` (off) | Project build/test shell command for each agent result, before review. Workspace/folder setting; runs the worker's code on this machine. |
| `cppo.agentTasks.visualChecks` | absent (off) | Reference directory, produced-image glob, optional capture command/instructions, `maxPairs` (12, up to 40), and PNG `pixelTolerance` (0–255, default 0). Workspace/folder setting; regressions use check fix rounds. |
| `cppo.agentTasks.review` | `"off"` | `on`: review each finished task line through the review role, preferring another provider; `hold`: also require `accept_review: true` to apply a result with issues; `fix`: send high and medium findings back to the worker to fix or dispute, then check and review again. Workspace/folder setting; `review: false` skips it per task. |
| `cppo.agentTasks.reviewFixRounds` | `2` | Review fix rounds (1–3), only in `review: "fix"` mode. Applies to tasks and plans. |
| `cppo.agentTasks.checkRounds` | `2` | Fix rounds after checks fail (0–5; 0 = report only). Workspace/folder setting. |
| `cppo.agentTasks.checkMinutes` | `20` | Time limit for each check run in minutes (1–120). Workspace/folder setting. |
| `cppo.agentTasks.teamMode` | `ask` | Whether a task may run in team mode (`start_task(team: true)`): `ask` (a confirmation per task, with *Always allow*), `allow`, or `off`. |

---

## Privacy & your data

This extension manages credentials, so it holds itself to a strict policy — each point verifiable in the source.

- **No telemetry or analytics.** The only update check is the optional, anonymous [client-version check](#client-versions-and-updates), controlled by `cppo.clientUpdates.check`. No runtime dependencies — your files, the `vscode` API and Node's standard library.
- **Network requests:**
  - optional client-version checks: anonymous HTTPS GETs to `https://registry.npmjs.org/@openai/codex/latest` and `https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md`, only for clients your enabled providers use, at most daily per host/client and in the background after a manual model refresh; no cookies, identifiers, account, project, path or machine data, only the generic `User-Agent: cppo`; turning off `cppo.clientUpdates.check` stops these checks entirely, including in Restricted Mode;
  - a gateway's model list (`GET /v1/models`), when added, daily while in use, and on *Refresh*;
  - a provider's connection test: one tiny request when it's added and on *Test connection*;
  - worker calls (`delegate`), to the worker's provider, with what the lead sends;
  - Z.ai's quota monitor, for usage reports (a plain GET with the Z.ai key);
  - with non-Claude models on, the hash-pinned LiteLLM install from PyPI, and the proxy's traffic to your gateway;
  - Claude Code runs it starts (login workers, agent tasks) talk to their provider like any Claude Code session;
  - Codex runs it starts (Codex workers and their agent tasks, usage and model lookups through `codex app-server`) talk to OpenAI like any Codex session, and an OpenAI API key's connection test reads `api.openai.com/v1/models`;
  - Google AI runs it starts (workers, agent tasks, `agy models` and `agy` `/usage`) talk to Google like any Antigravity session; CPPO sends no request of its own to Google.

  With no providers or workers added, it makes no requests at all.
- **Two small files live under `~/.config/cppo`** (owner-only), outside everything an older uninstall script removes: the usage lease (`in-use`: a timestamp, the extension ID and version) and a backup of the host state (`state.backup.json`: provider records, roles, account names and the host ID — no keys, tokens or conversation content). CPPO restores the state from the backup if its main file goes missing or unreadable, and says so.
- **Everything else stays in your home directory.** Accounts, working copies, the history store and host state live under `~/.claude*`, created owner-only (`700`/`600`). Credentials are only ever *copied between* Claude Code's own data directories on this host — never parsed beyond checking they exist, never displayed, never sent anywhere.
- **Provider keys** are kept in VS Code's secret storage on the computer running VS Code, under a name tied to the account and host. A window using a provider also gets a copy in its own `settings.json` (`600`), because that file is how Claude Code receives it; switching back to Anthropic, removing the provider, or uninstalling removes it. With non-Claude models on, the window gets the local proxy's key instead.
- **Workers send the lead's task/context and the enabled project briefing to the provider you enabled** — and, for a gateway such as Z.ai, to the model's maker — billed to its key or counted toward its plan (a ChatGPT plan, for Codex). Consultations go only to models you switched on. CPPO also sends those models a small generated image for automatic image support checks; these checks contain no project briefing or repository content. Consultations include up to 6 KB of `.cppo/briefing.md` by default; keep secrets out of it or turn off `cppo.briefing.consultations`.
- **Agent tasks read your repo.** A worker enabled for agent tasks reads a scratch copy of the repository as it works, so that content goes to its provider. Its run has no access to your login, plugins or MCP servers, and its changes stay in the copy unless the lead applies them.
- **History is moved, not read.** It is relinked, never parsed or sent; when two directories hold the same file it's compared byte for byte, and `history.jsonl` lines are merged.
- **Host state** (`~/.claude-windows/.state.json`) records your accounts, providers (without keys), and which account each folder used last — by the folder's path. Window working copies are named by a hash of the workspace path.
- **Elsewhere:** `claude auth status` is asked locally, read-only; the process list is scanned only during *Forget*, to stop `claude` processes on the token being deleted.
- **Restricted by its manifest:** disabled in virtual workspaces, and in Restricted Mode (untrusted folders) it never reads workspace content ([`capabilities`](package.json)).
- **Inert off Linux** — no operations at all; the uninstall hook is guarded the same way.

---

## Terms of service

Every account, key and plan you connect is governed by its provider's terms — Anthropic's, OpenAI's, Z.ai's, Poe's, your gateway's — and **you are responsible for following them**. This extension doesn't check, enforce or work around anyone's terms, and nothing in it is meant as a way to get around a provider's usage limits.

- **Several accounts with one service.** Many providers don't allow using more than one account or key to get around usage limits. Separate accounts for separate purposes — personal and work, or different organizations — are the reason this extension supports several. When you save a second Claude account, or add a provider of a service your *current Claude account* already has (a second Z.ai key, a second ChatGPT sign-in, a second Anthropic API key…), the extension says so and points to that service's terms. Providers in *other* Claude accounts on the host don't count — a work account and a personal one are separate purposes — and two Codex providers on the same host sign-in are one ChatGPT account, not two.
- **Subscriptions are used only by their own clients.** A Claude plan is only ever used by Claude Code, a ChatGPT plan only by Codex; the extension never reads, copies or sends their tokens, and doesn't route them through anything else (see [GPT in chat windows](#gpt-in-chat-windows-openai-api-key) for why a ChatGPT plan can't serve a chat window here).
- **What you send to a worker** goes to that provider under its terms and data policies — including your repository's content, for agent tasks. On work equipment that may be restricted by your organization's policies; ask before enabling workers there.
- **Personal and work stay separate.** CPPO can hold several accounts on one host, but that's no reason to mix them: use personal accounts, keys and subscriptions on personal equipment, and work ones on work equipment, within your organization's rules.

---

## Uninstalling

Removing the extension leaves Claude Code **signed in and working**, with your whole history.

**You stay signed in the whole time, not just at the end.** While the extension runs, it keeps Claude Code's default `~/.claude` signed in as the account you last used. So the instant the extension is gone — uninstalled, disabled, or not activated yet — plain Claude Code works. Nothing that matters waits on the uninstall script, which VS Code defers to its next restart and may skip.

**VS Code runs the uninstall script at the next server start, not when you click Uninstall** — possibly days later, when the world has moved on. That timing is why the script is cautious, and why CPPO keeps two guards beyond "is another copy installed?": a **usage lease** (any CPPO, under any extension ID, refreshes `~/.config/cppo/in-use` hourly while it runs; a lease fresher than 30 days makes the script touch nothing) and the copy mark described under [Development](#development--releases). When the script does run, it has a 4-second deadline (VS Code kills it at 5):

![Uninstall steps: do nothing if another copy is installed; otherwise stop proxies, hand back the account, move the history, then delete only what CPPO created](docs/diagrams/uninstall.png)

- Moving the history is a rename — instant, whatever its size.
- **A deliberate uninstall within 30 days of last use leaves CPPO's data in place** (accounts, providers, history, window copies); it's cleaned up only once CPPO hasn't run on the host for 30 days. To clean up sooner, move `~/.claude-shared`'s contents into `~/.claude` if you want to keep your history (Claude Code reads it there), then delete `~/.claude-windows`, `~/.config/cppo` and the `~/.claude-<name>` folders CPPO created.
- Your other accounts are signed out afterwards: plain Claude Code holds one account at a time.
- **Which account stores are deleted:** only the ones the extension created (they carry a `.claude-parallel-accounts` marker). A signed-in `~/.claude-<name>` folder that was already there when the extension found it is adopted as an account but stays yours: uninstall keeps it with its login and files, and only removes the history links it added — that history is in `~/.claude` now. (Stores saved before 1.14.2 were sorted once on upgrade: one named after its account's email, the way the extension names them, counts as created.)

---

## Limitations

- **Linux only for now.** macOS keeps credentials in the Keychain and native Windows is untested; on both the extension refuses to run rather than guess.
- **Loads at every VS Code start-up** (`*` activation) — required to win the race against Claude Code (see [How it works](#how-it-works)). The bundle is about 130 KB with no dependencies.
- **Switching reloads the window**, account or provider: Claude Code reads both once at start-up.
- **The same project in two windows shares one conversation list.** A folder and a `.code-workspace` containing it are two windows on one project; both see the same chats and could resume the same one under different accounts. The transcript is a tree, so this forks the conversation rather than corrupting it — but the two branches bill two accounts. Don't drive one chat from two windows at once.
- **Sign-out is tidied up at the next start.** After `/logout` the window shows *Claude: sign in* at once, but the account leaves the list when the window next starts.
- **Agent tasks need a git repository** with at least one commit, and `git` on the host.
- **Other models in Claude Code** use its tools less reliably than Claude, and auto mode's safety checks run on them too.
- **Unofficial usage data.** Z.ai's quota monitor isn't a documented API; the Anthropic plan's usage is as fresh as Claude Code's last fetch of it (its age is shown).
- **Not yet run end to end:** 2D art through Codex's image generation in a headless run, and GPT chat windows on an OpenAI API key. Their parts are tested up to the provider (sign-in, usage, models, capabilities, the proxy's route to OpenAI); a first real run may still turn up an issue. Codex consultations and Codex agent tasks (editing in a worktree, running its own checks, returning a diff for review) have been run for real — CPPO's own 1.18.2 changes were written that way.

---

## How it works

Claude Code resolves its data directory from the `CLAUDE_CONFIG_DIR` environment variable, and every VS Code window runs its own extension host, so `process.env` is per window — that's the isolation. Each **account** is a store (`~/.claude-<name>`); each **window** runs on a private working copy of the account it picked.

![Window start-up: CPPO activates first, sets CLAUDE_CONFIG_DIR, then Claude Code activates and reads it](docs/diagrams/window-startup.png)

The details that make it reliable — each one a bug found and fixed:

- **Activation order.** Claude Code reads `CLAUDE_CONFIG_DIR` the moment it activates and caches it, so this extension must get there first. It uses the `*` activation event, which VS Code's docs discourage because it loads at every start-up: a deliberate trade-off, since with any lazier activation the variable would be set after Claude Code read it. The variable is set synchronously before anything else; account discovery and history linking follow, and providers and workers start in the background.
- **A working copy per window** (`~/.claude-windows/<12 hex>`, from a hash of the workspace). A `/login` writes into the window's own copy, so it can only affect that window — "which window signed in?" is answered by construction.
- **No competing source of truth.** A machine-wide `CLAUDE_CONFIG_DIR` in `claudeCode.environmentVariables` or `terminal.integrated.env` would force every window onto one account; the extension removes it and keeps isolation in `process.env` only.
- **Terminals follow the window** through VS Code's environment-variable API. External terminals keep the default `~/.claude`.
- **Provider settings live in the working copy.** A provider is written into the window's own `settings.json` (environment and model settings Claude Code reads at start), and only the keys the extension manages; everything else in that file is left alone. Workers are registered in the window's own `.claude.json`.
- **Host-wide state, per-host keys.** Accounts, providers and folder memories are in `~/.claude-windows/.state.json`, shared by every window on the host; VS Code's own storage is shared across hosts by the client, so only secrets live there, under host-specific names.
- **Reload safety.** Automatic reloads go through a circuit breaker: state is corrected *before* reloading, and at most one automatic reload a minute — an edge case degrades to a message with a button, never a reload loop.
- **Survives its own absence.** The account you last used is mirrored into `~/.claude` on every sync, so Claude Code works the instant the extension is gone.
- **Found where it runs.** One universal package, not per-platform: in WSL and Remote-SSH it runs on the Linux remote, but the client that resolves extensions is often Windows or macOS. The Linux requirement is enforced at runtime instead (the inert mode above).

---

## Development & releases

```bash
npm ci            # install
npm run watch     # dev build with watch
npm run compile   # typecheck + build
npm run package   # build the .vsix (production bundle)
scripts/render-diagrams.sh   # README diagrams: docs/diagrams/*.mmd → .png
```

The README's diagrams are PNGs rendered from the Mermaid sources in `docs/diagrams/` — VS Code's extension page doesn't render Mermaid, and the packager refuses SVG images. Edit the `.mmd`, then run the script.

**Releases.** Each version is built with `npm run package`, published to the [Marketplace](https://marketplace.visualstudio.com/items?itemName=BeboutItSolutions.cppo&ssr=false#overview), and attached to a [GitHub Release](https://github.com/warrenb213/cppo/releases) as `cppo-<version>.vsix` (a `v<version>` tag, the version's `CHANGELOG.md` entry as its notes). It's done by hand: no workflow publishes anything — GitHub Actions are disabled on the repository, and the publish steps in the workflow files inherited from the original project ([`ci.yml`](.github/workflows/ci.yml), [`release.yml`](.github/workflows/release.yml)) only run in that project's repository. The Marketplace page shows the README packaged in the extension, so README changes reach it with the next version.

**Copies and generations.** `package.json` carries `"cppo": { "generation": N }` — 4 for `BeboutItSolutions.cppo` (3 was `beboutit503.cppo`). Every copy with the mark knows the others whatever their ID (`src/copies.ts`, `uninstall.js`): the newest generation runs, older ones step aside, and an uninstaller keeps the shared data while another copy is installed. A future change of publisher or name bumps the generation. Bridge builds for an earlier ID are the same code under that ID: `scripts/package-variant.py <publisher> <name> "<display name>" <generation> <version> <out.vsix>`.

---

## Support CPPO

CPPO is free and open source. If it saves you time, you can support its development through [PayPal](https://paypal.me/beboutit503) — or scan the code at the top of this page. Thank you.

---

## License

MIT License — see [LICENSE](LICENSE). CPPO is based on [Claude Parallel Accounts](https://github.com/DercasDrol/claude-parallel-profiles) by DercasDrol, whose per-window accounts and shared history it builds on; providers, workers, agent tasks and orchestration are CPPO's.
