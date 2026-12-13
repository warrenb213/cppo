import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFile, spawn, ChildProcess } from 'child_process';
import { distantReset, type TaskView } from './handoff';
import { compactDiff, diffPage, filterDiff, inlineDiff } from './taskDiff';
import { workingRoot } from './workdir';
import { WorkerHistory, taskRecord } from './workerStats';
import { ReviewLessonHistory } from './reviewLessons';
import { log } from './log';
import { INTERNAL_CALL_TIMEOUT_MS, MCP_CALL_TIMEOUT_MS } from './delegate';
import { claudeShellArgs } from './cli';
import { fence, details, clip } from './transcripts';
import { AgyContext, AgyModel, AgyEvent, AgyDenied, agyAgentArgs, agyConfinedSettings, agyTranscriptPath, agyPromptArgs, agyRunEnv, agySlug, collectAgyImages, collectAgyUsage, deniedOf, describeDenied, parseAgyLine, removeAgyMcpConfig, writeAgyMcpConfig, writeAgySettings } from './agy';
import { AGENT_DISABLED, CodexContext, CodexEvent, CodexTeamUsage, codexShellArgs, collectCodexTeamUsage, findCodexTeamRollouts } from './codex';
import { clampEffort, Effort } from './roles';
import { jsonLines, readMemberLog, saveMemberLog } from './memberLogs';
import { killSession, LIMIT_SNIPPET, processStarted, sessionPids } from './proc';
import { CheckResult, linkDependencies, runTaskChecks } from './taskChecks';
import { VisualCheckConfig, VisualReviewer, visualCheckConfig, visualCheckReport, visualRegressions } from './taskVisualChecks';
import { BriefingSummary, briefingSummary, clipBriefing } from './briefing';
import { projectBriefing, projectConfiguration, projectSetupHints, workspaceRepoRoot } from './projectRepo';
import { planSteps, PlanStep } from './taskPlans';
import { git, IDENTITY, retainCommit, deleteRefs, mergeTree, mergeCommits, treeCommit, conflictMarkers, requireMergeTree } from './taskGit';
import { findingCounts, findingsAnswer, needsReviewFix, previousReviews, reviewFixPrompt, reviewHistory, type PreviousReviewRound, type ReviewMode, type ReviewRound, type TaskReview } from './reviewFix';

/**
 * Agent tasks: a worker that does real work, not just answers.
 *
 * Each task is a headless `claude -p` on the worker's provider (e.g. GLM on
 * Z.ai), in auto mode, inside a git worktree made from a snapshot of the
 * user's repo — HEAD plus uncommitted changes (untracked files included,
 * .gitignore respected), built with a temporary index so the user's own index
 * is never touched. The run gets a fresh config: none of the user's login,
 * plugins or MCP servers, and the provider key only in its process
 * environment. When it ends, the worktree's changes are collected as a patch
 * against the snapshot and the worktree is removed; the lead reviews the patch
 * and, if it wants, applies it to the working tree (never the index).
 *
 * Auto mode checks each consequential action (commands, network) with a
 * classifier on the worker's own model — about 35K tokens per check on Z.ai.
 *
 * A task survives its extension host. The run is a DETACHED process in its own
 * session, its stream redirected to <dir>/log.jsonl (no pipes that a host exit
 * would break), wrapped so `timeout` ends it at its wall even with no host
 * watching. Its state is mirrored to <dir>/task.json after every change, and
 * the window that owns it (keyed by owner, the window's working dir) re-adopts
 * a still-running task — or collects one that finished while no host was up —
 * when the host comes back after a reload, a crash or an SSH reconnect. The
 * lead can still wait_task/apply_task_changes it by id; dispose() kills
 * nothing, so the next host always finds the work.
 */

export interface AgentRunSpec {
  /** Who runs the task: Claude Code (default), Codex itself, or Google AI (edit-only). */
  runner?: 'claude' | 'codex' | 'google';
  /** Codex only: how to run it. */
  codex?: CodexContext;
  /** Google AI only: its CLI context and real model families. */
  google?: { ctx: AgyContext; models: AgyModel[]; allowed: string[] };
  /** The model id the runner should use, as the provider names it (e.g. "glm-5.3[1m]", "gpt-6.1-sol"). */
  runModel: string;
  /** Reasoning levels supported by this worker's model. */
  efforts?: string[];
  /** settings.json for the run — no secrets. */
  settings: Record<string, unknown>;
  /** Secret env (the provider key), passed to the process only. */
  secretEnv: Record<string, string>;
  /** Approve an ANTHROPIC_API_KEY for the run's config (Claude Code asks about custom keys). */
  approveKeyTail?: string;
}

export interface QuotaHooks {
  /** Google errors first read usage to identify exhausted scopes; explicit scopes target proactive stops. */
  exhausted(workerId: string, until: number | undefined, why: string, scopes?: string[]): Promise<{ until: number; scopes: string[] }>;
  /** Why this worker's plan is blocked now, including its reset time. */
  blocked(workerId: string): string | undefined;
  /** Role-chain order, excluding tried, blocked and unavailable workers. */
  next(role: string, exclude: string[]): Promise<{ worker: string; effort?: Effort; note: string } | undefined>;
  /** Forced usage read of this provider alone; the fullest matching plan window. */
  pressure(workerId: string, scopes?: string[]): Promise<{ pct: number; label: string; resetsAt?: number; scope?: string } | undefined>;
  /** Re-run routing after a plan reset (not a cached worker choice). */
  routeTask(args: { role?: string; worker?: string }): Promise<{ worker?: string; effort?: Effort; role?: string; waitUntil?: number; waitReason?: string; error?: string }>;
  /** Review the finished continuation line through the review role. */
  reviewChange(req: ReviewRequest): Promise<ReviewResponse>;
  /** Time allowed for a review, including sequential worker fallbacks. */
  reviewTimeoutMs?(parts?: number): number;
  reviewVisual?: VisualReviewer;
}

export interface ReviewRequest {
  worker: string;
  lead?: boolean;
  effort?: Effort;
  onParts?: (parts: number) => void;
  /** Every worker that contributed to the change, including continuations. */
  authors?: string[];
  task: string;
  /** What the lead gave the worker besides the task (requirements, code to use). */
  context?: string;
  report?: string;
  checks?: string;
  stat: string;
  diff: string;
  taskId: string;
  previousRounds?: PreviousReviewRound[];
}

export type ReviewResponse = {
  reviewer: string; provider?: string; sameProvider: boolean;
  verdict: 'clean' | 'issues' | 'unclear'; text: string; ms: number; notes: string[];
} | { error: string; notes: string[] };

const REVIEW_HOLD = 'Hold: apply_task_changes will refuse until you pass accept_review: true after weighing these findings.';

/** Plan exhaustion, rather than a transient request/minute rate limit. Only trust relative resets. */
export function quotaInfo(text: string, now = Date.now()): { until?: number } | undefined {
  if (/per[ -]minute|\b[rt]pm\b/i.test(text) && !/usage[ _-]?limit|\b1308\b|subscription|\bplan\b|\d+\s*(?:hours?|hrs?|h\b)/i.test(text)) return undefined;
  if (!/quota\s+(?:reached|exceeded|exhausted)|usage[ _-]?limit|hit your (?:usage )?limit|resource.?exhausted|\b1308\b|insufficient (?:balance|quota)|limit (?:reached|exceeded) for \d+ ?hour/i.test(text)) return undefined;
  const duration = text.match(/\bin\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i)?.[1];
  if (!duration) return {};
  let ms = 0;
  for (const part of duration.matchAll(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi)) {
    ms += Number(part[1]) * (part[2][0].toLowerCase() === 'h' ? 3_600_000 : part[2][0].toLowerCase() === 'm' ? 60_000 : 1000);
  }
  return { until: now + ms };
}

function resetTime(until: number): string {
  return new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function pressureDescription(message: string): string {
  return message.replace(/^(.*) at ([\d.]+)%$/, '$2% of $1');
}

function continueOnQuota(): boolean {
  return vscode.workspace.getConfiguration('cppo').get<string>('agentTasks.onQuota', 'continue') === 'continue';
}

type Status = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
type LineReason = 'quota' | 'checks' | 'review' | 'resolve' | 'integration';
interface CheckConfig { command: string; rounds: number; minutes: number; visual?: VisualCheckConfig }
interface Supervisor { supervisor: number; supervisorStarted?: number; legacyAlive?: boolean }
interface HostWatch extends Supervisor {
  json?: string; killedPid?: number; cancelAt?: number; cancelled?: boolean; hadSupervisor?: boolean;
  stalledRun?: { since: number; stamp: string };
}
export class TaskStartValidationError extends Error {}

interface ApplyCheckJob {
  ids: string; tree: string; result: string; command: string; started: number;
  configKey: string;
  cancelled: boolean; child?: ChildProcess; verdict?: CheckResult; done: Promise<void>;
}

interface ApplyTarget {
  id: string; repo: string; base: string; result: string; parts: Task[]; plan?: Plan;
}

export interface StartOptions {
  context?: string; after?: string | string[]; include?: string[]; minutes?: number; maxTurns?: number;
  role?: string; effort?: Effort; explicitEffort?: Effort; team?: boolean; consented?: boolean;
  tried?: string[]; handedOffFrom?: string; handoffNote?: string; lineReason?: LineReason;
  checks?: boolean; checkConfig?: CheckConfig; review?: boolean;
  visualInputs?: string[];
  briefingDraft?: boolean;
  waitUntil?: number; waitReason?: string; routeWorker?: string;
  id?: string; repo?: string; base?: string; overlay?: string; resolves?: string[]; conflictNote?: string; conflictedFiles?: string[]; snapshotNote?: string;
  planId?: string; planKey?: string; planKind?: 'step' | 'integration' | 'checks' | 'review';
}

interface Plan {
  id: string; owner: string; repo: string; title: string; context?: string; steps: PlanStep[];
  base: string; result?: string; started: number; ended?: number; snapshotNote?: string;
  status: 'running' | 'integrating' | 'checking' | 'reviewing' | 'done' | 'failed' | 'cancelled';
  reviewEnabled: boolean; review?: TaskReview; checks?: CheckResult; checkConfig: CheckConfig;
  workTask?: string; workKind?: 'integration' | 'checks' | 'review'; fixRound: number;
  reviewRounds?: ReviewRound[];
  reviewParts?: number;
  reviewWorker?: string;
  notes: string[]; error?: string; applied?: boolean; taskIds: string[];
  deliveredAt?: number;
  waiterSeenAt?: number;
  supervisor?: number; supervisorStarted?: number; checkPid?: number; integrationTasks?: string[]; conflictedFiles?: string[];
}
export type TaskStarter = (args: Record<string, unknown>, opts?: StartOptions) => Promise<{ id: string }>;

interface Task {
  id: string;
  /** The window (working dir) that owns this task — only it restores the task after a restart. */
  owner?: string;
  worker: string;
  task: string;
  context?: string;
  /** Explicitly allowed to coordinate several agents on the same plan and worktree. */
  team?: boolean;
  teamMembers?: number;
  /** Metadata for the exact prompt background saved in dir/briefing.md. */
  briefing?: BriefingSummary;
  /** Persisted so a re-adopted Codex team can collect usage and remove its rollouts. */
  codexHome?: string;
  codexThreadId?: string;
  /** Checkpointed before removing rollouts, in case the host restarts during finish. */
  codexTeamUsage?: CodexTeamUsage;
  /** Google home is needed to find member logs even without a live CLI context. */
  agyHome?: string;
  /** Builds on this task's result (chained tasks). */
  after?: string | string[];
  resolves?: string[];
  planId?: string;
  planKey?: string;
  planKind?: 'step' | 'integration' | 'checks' | 'review';
  overlay?: string;
  conflictNote?: string;
  conflictedFiles?: string[];
  /** Commit of the task's included changes on top of `base` — what a chained task starts from. */
  result?: string;
  status: Status;
  deliveredAt?: number;
  waiterSeenAt?: number;
  dir: string;
  repo: string;
  base: string;
  worktree: string;
  started: number;
  /** Actual launch time; null means never launched, undefined is a legacy record. */
  launched?: number | null;
  ended?: number;
  child?: ChildProcess;
  /** Session leader of the run (the exec'd trampoline): what kill() and liveness use. */
  pid?: number;
  /** The extension host process currently managing the run; cleared when it goes away. */
  supervisor?: number;
  supervisorStarted?: number;
  turns: number;
  toolUses: number;
  lastAction?: string;
  report?: string;
  error?: string;
  runnerError?: string;
  quota?: { message: string; until?: number; at: number; proactive: boolean; scopes?: string[] };
  handedOffTo?: string;
  handedOffFrom?: string;
  /** Why this successor was started; older saved successors were quota hand-offs. */
  lineReason?: LineReason;
  /** Setup consumes this result in its own accept/edit flow, without applying the patch. */
  briefingDraft?: boolean;
  skipChecks?: boolean;
  skipReview?: boolean;
  checkConfig?: CheckConfig;
  phase?: 'checking' | 'reviewing';
  checks?: CheckResult;
  visualInputs?: string[];
  review?: TaskReview;
  reviewRounds?: ReviewRound[];
  reviewParts?: number;
  /** Created by a review fix round (or a quota continuation of one): its checks are not a first try. */
  afterReview?: boolean;
  /** Persist the gap between recording findings or failed checks and linking a fix. */
  checkFixPending?: boolean;
  fixReason?: 'checks' | 'review';
  tried?: string[];
  handoffNote?: string;
  costUsd?: number;
  inTok?: number;
  outTok?: number;
  patchFile?: string;
  stat?: string;
  files?: string[];
  /** Files the worker wrote with its file tools (worktree-relative). New files only land if listed here. */
  written: Set<string>;
  /** New files that only appeared as side effects of commands (build output, caches) — left out of the patch. */
  sideEffects?: string[];
  /** Dependency folders linked into the worktree by linkDependencies(). */
  links?: string[];
  /** What the snapshot left out (untracked over budget, LFS files), for the worker and the lead. */
  snapshotNote?: string;
  minutes: number;
  maxTurns: number;
  /** The worker's latest message — what a follow-up to a stopped run is told it was doing. */
  lastText?: string;
  lastOutput?: number;
  cancelling?: boolean;
  /** Who ran it — Claude Code, Codex or Google AI — and on which model. */
  runner?: 'claude' | 'codex' | 'google';
  model?: string;
  /** Google stream state and the temporary consulting config owned by this run. */
  google?: { ctx: AgyContext; mcp: boolean; mcpOriginal?: string; servers?: string[]; slug?: string; promptDir?: string };
  conversationId?: string;
  /** Google swarm members and invoke_subagent conversations (unique; excludes the lead). */
  memberConversationIds?: string[];
  /** Swarm policy and current membership survive log replay and extension restarts. */
  swarmAllowed?: string[];
  swarmMembers?: Record<string, string>;
  /** Allowed slug to quota group, plus the lead's own group. */
  swarmScopes?: Record<string, string>;
  googleScope?: string;
  offModel?: Array<{ name: string; model: string; display?: string; at: number }>;
  offModelWarned?: boolean;
  denied?: AgyDenied[];
  continuations?: number;
  refusedActions?: AgyDenied[];
  outsideWrites?: string[];
  googleResult?: boolean;
  googleText?: Map<number, string>;
  /** Started for a role (roles.ts), at this effort. */
  role?: string;
  effort?: Effort;
  /** The lead's override survives routing and continuations. */
  explicitEffort?: Effort;
  applied?: boolean;
  recorded?: boolean;
  waitUntil?: number;
  waitReason?: string;
  resetWaits?: number;
  routeWorker?: string;
  /** Reset elapsed, but routing may still be waiting on a predecessor or slot. */
  resetRoutePending?: boolean;
  /** The run ended; its continuation/check decision is not yet durable. */
  outcomePending?: boolean;
  waiters: Array<() => void>;
  // ── Runtime-only (never in task.json) ─────────────────────────────────────
  /** Live Codex rollout discovery is shared by successive transcript refreshes. */
  codexMemberLogs?: { scanned: number; paths: Map<string, string> };
  /** The log tailer: open fd, byte offset, partial line, and its poll timer. */
  tail?: { fd: number; offset: number; buf: string; timer?: NodeJS.Timeout };
  wall?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
  quotaWatch?: NodeJS.Timeout;
  cancelPoll?: NodeJS.Timeout;
  resetTimer?: NodeJS.Timeout;
  quotaChecking?: boolean;
  handoffPending?: boolean;
  /** Stop Google's idle swarm monitor after a result, without cancelling the task. */
  googleResultStop?: NodeJS.Timeout;
  /** For a re-adopted run with no child handle: polls the session for liveness. */
  poll?: NodeJS.Timeout;
  /** The runner's own terminal event was seen (Claude `result`, Codex `turn.completed`, Google `result`). */
  sawResult?: boolean;
  /** kill() was asked for while replaying a log; applied after the replay. */
  killPending?: boolean;
  /** Last task.json written, so unchanged saves are free. */
  savedJson?: string;
  /** Serializes process-close and re-adoption completion handling. */
  ending?: boolean;
}

/**
 * How many agent tasks run at once in this window (setting `cppo.agentTasks.maxRunning`,
 * default 3, 1–8); the rest wait in the queue. Each running task has its own worktree
 * and processes — builds and tests compete for CPU and memory — and tasks on one plan
 * share its usage windows, so this stays a small number.
 */
export function maxRunningTasks(): number {
  const n = vscode.workspace.getConfiguration('cppo').get<number>('agentTasks.maxRunning', 3);
  return Number.isInteger(n) ? Math.min(8, Math.max(1, n)) : 3;
}
/**
 * Each run's limits. Real work (a C++ build, then fixing what it reports) runs
 * well past half an hour — two GLM runs were cut off at a 30-minute limit
 * mid-build with ~900 and ~1,900 lines written. The lead can set its own per
 * task within the bounds; a run silent for IDLE_MS is taken as stuck. IDLE_MS
 * is generous on purpose: a run emits nothing while one long command runs (a
 * build, a test loop — Codex's shell commands have no short cap either).
 */
export const TASK_LIMITS = {
  minutes: { default: 120, min: 5, max: 480 },
  turns: { default: 300, min: 10, max: 1000 },
};
const IDLE_MS = 45 * 60_000;
const KEEP_DAYS = 7;

/**
 * Snapshot budgets. A repo's untracked content can be anything — one project
 * had 162 GB of scratch data in an un-ignored `.temp`, and `git add -A` began
 * hashing all of it into the repo's object store, once per task. So untracked
 * files are taken one by one within these limits; the rest is left out and
 * reported, and LFS-managed files are never added (their content would be
 * copied into LFS storage).
 */
const UNTRACKED_FILE_MAX = 5 * 1024 * 1024;
const UNTRACKED_TOTAL_MAX = 100 * 1024 * 1024;
const UNTRACKED_COUNT_MAX = 2_000;
/** How many untracked paths to look at before giving up counting. */
const UNTRACKED_SCAN_MAX = 200_000;
/** A worktree checks HEAD out in full: refuse repos whose tracked files exceed this. */
const CHECKOUT_MAX_BYTES = 5 * 1024 ** 3;
const SNAPSHOT_GIT_TIMEOUT_MS = 120_000;
/**
 * Paths copied in by name even though the rules above leave them out — a
 * gitignored scratch file the task needs, say. Their own budget, the same
 * size limit a file.
 */
const INCLUDE_TOTAL_MAX = 100 * 1024 * 1024;
const INCLUDE_COUNT_MAX = 2_000;

/**
 * Dependency folders a worktree lacks — they're gitignored, so a snapshot
 * leaves them out — linked in from the user's repo so an agent can build and
 * test (GLM couldn't typecheck this very repo without node_modules). Top-level
 * only; each link is removed again before the changes are collected.
 */
/** New files that are caches or build output, never the work — for runners that create files through the shell. */
const CACHE_LIKE = /(^|\/)(__pycache__|node_modules|\.cache|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.turbo|\.venv|venv|dist|build|target|coverage)\/|\.(pyc|pyo|o|obj|class|log|tmp|swp|orig|rej)$|~$/i;

/** The workers MCP server, as agent runs see it (restricted token: consult tools only). */
const CONSULT_SERVER = 'cppo';
const CONSULT_TOOLS = ['delegate', 'list_roles', 'list_workers', 'provider_usage'];
const CONSULT_INSTRUCTIONS =
  ' You can consult other models with the `delegate` tool (answers only — paste in what they need), ' +
  "e.g. Claude on the user's subscription for a second opinion on a tricky change. `list_workers` shows who " +
  'is available, `provider_usage` how much of each plan is left; consult when it helps, not for every step.';

/**
 * Files under the repo that `text` names by absolute path ("/repo/.temp/Plan v2.md").
 * Names may hold spaces, so each mention is tried from its longest reading down.
 * Files only: a folder named in passing can be anything (one was 162 GB).
 */
function mentionedFiles(repo: string, text: string): string[] {
  const found = new Set<string>();
  const prefix = repo + '/';
  for (let i = text.indexOf(prefix); i >= 0; i = text.indexOf(prefix, i + 1)) {
    let candidate = text.slice(i + prefix.length, i + prefix.length + 400).split(/[\n`'"<>|*]/)[0];
    for (let tries = 0; candidate && tries < 40; tries++) {
      const rel = path.normalize(candidate.replace(/[\s).,;:\]]+$/, ''));
      try {
        if (rel && !rel.startsWith('..') && fs.statSync(path.join(repo, rel)).isFile()) {
          found.add(rel.split(path.sep).join('/'));
          break;
        }
      } catch {
        /* not this reading */
      }
      const cut = candidate.search(/\s\S*$/);
      if (cut <= 0) break;
      candidate = candidate.slice(0, cut);
    }
  }
  return [...found];
}

/** Follow existing parents too, so attempts to create files through dependency links are audited. */
function realWritePath(file: string): string {
  try { return fs.realpathSync(file); } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realWritePath(parent), path.basename(file));
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Lists NUL-separated paths from a git command, streaming (an untracked tree can be huge), up to `max`. */
function gitPaths(cwd: string, args: string[], max: number, env?: NodeJS.ProcessEnv): Promise<{ paths: string[]; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), SNAPSHOT_GIT_TIMEOUT_MS);
    const paths: string[] = [];
    let buf = '';
    let truncated = false;
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\0')) >= 0) {
        if (paths.length >= max) {
          truncated = true;
          child.kill('SIGKILL');
          return;
        }
        paths.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !truncated) reject(new Error(`git ${args[0]} could not list files (exit ${code ?? 'signal'})`));
      else resolve({ paths, truncated });
    });
  });
}

/** For a task built on one that didn't finish: where that run stopped. */
function continuation(pred: Task | undefined, successor?: Task): string {
  if (!pred || pred.status === 'done') return '';
  const memberQuota = pred.runner === 'google' && pred.googleScope && pred.quota?.scopes?.length && !pred.quota.scopes.includes(pred.googleScope);
  return (
    (pred.quota
      ? (memberQuota
        ? ` The previous run stopped because ${quotaGroups(pred.quota.scopes!)} quota ${pred.quota.proactive ? 'reached the hand-off threshold' : 'ran out'}, not this worker's. `
        : ` The previous worker ${pred.worker} ${pred.quota.proactive ? `was stopped at ${pressureDescription(pred.quota.message)} so you could take over before its plan ran out` : "ran out of its plan's quota"}. `) +
        'Its changes so far are in this copy and may be half-done; an edit may have been cut off. Check the state first (build/tests if you can run commands), then finish the task, reporting what you found and did.'
      : '') +
    ` This continues task ${pred.id}, which ended before it finished (${pred.error ?? pred.status}); its changes are already ` +
    'in this copy.' +
    (pred.lastText ? ` Its last message:\n<previous_run>\n${pred.lastText.slice(0, 4000)}\n</previous_run>` : '') +
    (successor?.runner === 'google' && successor.team ? swarmModelList(successor.swarmAllowed) : '')
  );
}

function quotaGroups(scopes: string[]): string {
  return scopes.map((s) => s === 'third-party' ? "the third-party (Claude/GPT) models'" : s === 'gemini' ? "the Gemini models'" : s).join(' and ');
}

function swarmAllowedModels(google: NonNullable<AgentRunSpec['google']>, lead: string): string[] {
  return [...new Set(google.models.filter((m) => m.id === lead || google.allowed.includes(m.id)).flatMap((m) => Object.values(m.slugs)))];
}

function swarmModelList(allowed: string[] | undefined): string {
  return allowed ? ` Put workers only on these models: ${allowed.join(', ')}; pick the level that fits each part.` : '';
}

function swarmInstructions(allowed: string[] | undefined, models: AgyModel[]): string {
  if (!allowed) return ''; // Tasks saved before the worker policy was recorded.
  const excluded = models.filter((m) => !Object.values(m.slugs).some((s) => allowed.includes(s)));
  const vendors = [excluded.some((m) => m.vendor === 'claude') ? 'Claude' : '', excluded.some((m) => m.vendor === 'gpt') ? 'GPT' : ''].filter(Boolean);
  return swarmModelList(allowed) +
    ` Don't use other models that swarm lists${vendors.length ? ` (such as ${vendors.join(' or ')} models)` : ''}: the user hasn't enabled them as workers, and they may draw on a separate quota.`;
}

/** Only enabled members can make a healthy lead stop for another quota group. */
function swarmQuotaScopes(t: Task): string[] | undefined {
  if (t.runner !== 'google' || !t.team || !t.googleScope) return undefined;
  return [...new Set([t.googleScope, ...Object.values(t.swarmMembers ?? {})
    .filter((slug) => t.swarmAllowed?.includes(slug))
    .map((slug) => t.swarmScopes?.[slug]).filter((scope): scope is string => !!scope)])];
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
}

interface TranscriptMember {
  id: string;
  n: number;
  name?: string;
  model?: string;
  parent?: string;
  available?: boolean;
  blocks: string[];
  end?: string;
}

function transcriptMember(members: Map<string, TranscriptMember>, id: string): TranscriptMember {
  let member = members.get(id);
  if (!member) {
    member = { id, n: members.size + 1, blocks: [] };
    members.set(id, member);
  }
  return member;
}

/** Names and descriptions must stay on one Markdown line. */
function memberLabel(m: TranscriptMember): string {
  return (m.name ?? [m.model, m.id.slice(0, 8)].filter(Boolean).join(' · ')).replace(/[\r\n]+/g, ' ').slice(0, 160);
}

function memberMarker(m: TranscriptMember): string {
  return `→ **Team member ${m.n}** · ${memberLabel(m)} — see below`;
}

function teamTranscript(members: Map<string, TranscriptMember>): string[] {
  if (!members.size) return [];
  return ['## Team', ...[...members.values()].flatMap((m) => {
    const parent = m.parent ? members.get(m.parent) : undefined;
    return [
      `### Member ${m.n} · ${memberLabel(m)}${m.name && m.model ? ` · ${m.model}` : ''}${parent ? ` (started by member ${parent.n})` : ''}`,
      ...(m.available ? m.blocks.length ? m.blocks : ['_No output yet._'] : ['_Member log is not available._']),
      m.end ?? '',
    ];
  })];
}

interface ClaudeBlock {
  type?: string; id?: string; text?: string; thinking?: string; name?: string;
  input?: Record<string, unknown>; content?: unknown; is_error?: boolean;
}

interface ClaudeTranscriptEvent {
  type?: string; subtype?: string; model?: string; permissionMode?: string; claude_code_version?: string;
  parent_tool_use_id?: string | null; tool_use_id?: string; description?: string; subagent_type?: string;
  message?: { model?: string; content?: ClaudeBlock[] | string };
  result?: string; num_turns?: number; status?: string;
  usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
}

/** Discover all Claude members before rendering, including starts whose metadata arrives later. */
function claudeMembers(events: ClaudeTranscriptEvent[]): Map<string, TranscriptMember> {
  const members = new Map<string, TranscriptMember>();
  for (const ev of events) {
    if ((ev.type === 'assistant' || ev.type === 'user') && ev.parent_tool_use_id) {
      const m = transcriptMember(members, ev.parent_tool_use_id);
      m.available = true;
      m.model = ev.message?.model ?? m.model;
    }
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c.type !== 'tool_use' || !c.id || !/^(Agent|Task)$/.test(c.name ?? '')) continue;
        const m = transcriptMember(members, c.id);
        const input = c.input ?? {};
        m.name = typeof input.description === 'string' ? input.description : typeof input.subagent_type === 'string' ? input.subagent_type : m.name;
        m.model = typeof input.model === 'string' ? input.model : m.model;
        m.parent = ev.parent_tool_use_id ?? undefined;
      }
    }
    if (ev.type === 'system' && ev.tool_use_id && (ev.subtype === 'task_started' || ev.subtype === 'task_notification')) {
      const m = transcriptMember(members, ev.tool_use_id);
      m.name = ev.description ?? ev.subagent_type ?? m.name;
      m.model = ev.model ?? m.model;
      m.parent ??= ev.parent_tool_use_id ?? undefined;
      if (ev.subtype === 'task_notification') {
        const u = ev.usage;
        m.end = `_${[
          `Status: ${ev.status ?? '?'}`,
          u?.total_tokens !== undefined ? `${u.total_tokens.toLocaleString('en-US')} tokens` : '',
          u?.tool_uses !== undefined ? `${u.tool_uses} tool uses` : '',
          u?.duration_ms !== undefined ? `${(u.duration_ms / 1000).toFixed(1)} s` : '',
        ].filter(Boolean).join(' · ')}_`;
      }
    }
  }
  return members;
}

/** Claude's lead and members share the same block rendering. */
function claudeTranscript(ev: ClaudeTranscriptEvent, members: Map<string, TranscriptMember>): string[] {
  const out: string[] = [];
  if (ev.type === 'system' && ev.subtype === 'init') {
    out.push(`_Claude Code ${ev.claude_code_version ?? '?'} · ${ev.model ?? '?'} · ${ev.permissionMode ?? '?'} mode_`);
  } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
    for (const c of ev.message.content) {
      if (c.type === 'text' && c.text?.trim()) out.push(c.text.trim());
      else if (c.type === 'thinking' && c.thinking?.trim()) out.push(details('Thinking', fence(clip(c.thinking.trim(), 4000))));
      else if (c.type === 'tool_use') {
        const m = c.id ? members.get(c.id) : undefined;
        out.push(m ? memberMarker(m) : `**${c.name}**${toolHead(c.input ?? {})}`, toolBody(c.name ?? '', c.input ?? {}));
      }
    }
  } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
    for (const c of ev.message.content) {
      if (c.type === 'text' && ev.parent_tool_use_id && c.text?.trim()) {
        out.push(details('Message', fence(clip(c.text, 3000))));
      }
      if (c.type !== 'tool_result') continue;
      const text = typeof c.content === 'string'
        ? c.content
        : Array.isArray(c.content)
          ? (c.content as ClaudeBlock[]).map((x) => (x.type === 'text' ? x.text ?? '' : `[${x.type}]`)).join('\n')
          : '';
      const lines = text.split('\n').length;
      out.push(details(`${c.is_error ? 'Error' : 'Result'} · ${lines} line${lines === 1 ? '' : 's'}`, fence(clip(text, 3000))));
    }
  } else if (ev.type === 'user' && ev.parent_tool_use_id && typeof ev.message?.content === 'string') {
    out.push(details('Message', fence(clip(ev.message.content, 3000))));
  } else if (ev.type === 'result') {
    out.push(`_Run ended: ${ev.subtype ?? '?'} after ${ev.num_turns ?? '?'} turns._`);
  }
  return out;
}

/** A Codex `exec --json` event as transcript blocks (completed items carry everything). */
function codexTranscript(ev: CodexEvent, members = new Map<string, TranscriptMember>()): string[] {
  const it = ev.item;
  if (ev.type === 'thread.started') return ['_Codex run started._'];
  if (ev.type === 'turn.completed') {
    const u = ev.usage ?? {};
    return [`_Turn ended: ${(u.input_tokens ?? 0).toLocaleString('en-US')} in (${(u.cached_input_tokens ?? 0).toLocaleString('en-US')} cached) / ${((u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0)).toLocaleString('en-US')} out tokens._`];
  }
  if (ev.type === 'turn.failed') return [`**Failed:** ${ev.error?.message ?? 'the run failed'}`];
  if (!it || (ev.type !== 'item.completed' && !(ev.type === 'item.started' && it.type === 'collab_tool_call'))) return [];
  switch (it.type) {
    case 'agent_message':
      return it.text?.trim() ? [it.text.trim()] : [];
    case 'reasoning':
      return it.text?.trim() ? [details('Thinking', fence(clip(it.text.trim(), 4000)))] : [];
    case 'command_execution': {
      const output = it.aggregated_output ?? '';
      const lines = output ? output.split('\n').length : 0;
      return [
        '**Shell**',
        fence(clip(it.command ?? '', 3000), 'sh'),
        details(`${it.exit_code ? `Exit ${it.exit_code}` : 'Result'} · ${lines} line${lines === 1 ? '' : 's'}`, fence(clip(output, 3000))),
      ];
    }
    case 'file_change':
      return [`**Edit** · ${(it.changes ?? []).map((c) => `\`${(c.path ?? '?').replace(/`/g, "'")}\` (${c.kind ?? 'change'})`).join(', ')}`];
    case 'mcp_tool_call':
      return [
        `**${it.server ?? 'mcp'}.${it.tool ?? '?'}**`,
        it.arguments !== undefined ? fence(clip(JSON.stringify(it.arguments, null, 2), 2000), 'json') : '',
        it.result !== undefined ? details('Result', fence(clip(typeof it.result === 'string' ? it.result : JSON.stringify(it.result, null, 2), 3000))) : '',
      ];
    case 'web_search':
      return [`**Web search** · ${it.query ?? ''}`];
    case 'collab_tool_call': {
      const receivers = (it.receiver_thread_ids ?? []).map((id) => members.get(id));
      if (it.tool === 'wait') {
        const states = Object.entries(it.agents_states ?? {}).map(([id, state]) => {
          const m = members.get(id);
          return `${m ? `member ${m.n}` : id.slice(0, 8)}: ${typeof state === 'string' ? state : state?.status ?? '?'}`;
        });
        return [`_Team wait: ${states.join(' · ') || it.status || 'waiting'}._`];
      }
      return [
        ...(it.tool === 'spawn_agent' ? receivers.filter((m): m is TranscriptMember => !!m).map(memberMarker) : []),
        it.tool !== 'spawn_agent' || !receivers.some(Boolean)
          ? [`**Team ${it.tool ?? 'call'}**`, receivers.filter((m): m is TranscriptMember => !!m).map((m) => `member ${m.n}`).join(', '), it.status].filter(Boolean).join(' · ')
          : '',
        it.prompt ? details('Message', fence(clip(it.prompt, 3000))) : '',
      ];
    }
    case 'todo_list':
      return [(it.items ?? []).map((x) => `- [${x.completed ? 'x' : ' '}] ${x.text ?? ''}`).join('\n')];
    default:
      return [];
  }
}

/** Google's stream-json log as tool calls, completed agent messages and the result. */
function googleTranscript(ev: AgyEvent, text: Map<number, string>, members = new Map<string, TranscriptMember>(), allowed?: string[]): string[] {
  if (ev.event === 'init') return [`_Google AI run started · ${ev.init?.model ?? '?'} · edit-only._`];
  const step = ev.step_update;
  if (ev.event === 'step_update' && step) {
    const index = step.step_index ?? 0;
    const message = (text.get(index) ?? '') + (step.text_delta ?? '');
    text.set(index, message);
    if (step.step_type === 'agent_response') return step.state === 'DONE' && message.trim() ? [message.trim()] : [];
    if (step.state === 'DONE' && step.step_type === 'tool') {
      const added = googleSwarmAdded(ev);
      const member = added ? members.get(added.conversation_id) : undefined;
      return [
        `**${step.tool_name ?? step.tool_info?.name ?? 'tool'}**`,
        fence(clip(JSON.stringify(step.tool_info?.parameters ?? {}, null, 2), 2000), 'json'),
        member ? memberMarker(member) : '',
        step.tool_info?.output ? details('Result', fence(clip(step.tool_info.output, 3000))) : '',
        // Only where a member is added or switched; status snapshots would repeat it.
        ...(Array.isArray(googleSwarmOutput(ev)?.members) ? [] : googleSwarmMembers(ev)).filter((m) => allowed && !allowed.includes(m.model))
          .map((m) => `⚠ ${m.name} is on ${m.model}, which isn't an enabled worker.`),
      ];
    }
  }
  if (ev.event === 'result') {
    const result = ev.result ?? ev;
    const u = result.usage;
    const denied = deniedOf(ev);
    return [result.response ?? '', `_Run ended: ${result.status ?? '?'} · ${u?.input_tokens ?? 0} in / ${(u?.output_tokens ?? 0) + (u?.thinking_tokens ?? 0)} out tokens._`,
      ...(denied.length ? [`**Refused actions:** ${denied.map(describeDenied).join(', ')}`] : [])];
  }
  return [];
}

function googleSwarmOutput(ev: AgyEvent): Record<string, unknown> | undefined {
  const step = ev.step_update;
  if (step?.step_type !== 'tool' || (step.tool_name ?? step.tool_info?.name) !== 'swarm' || !step.tool_info?.output) return undefined;
  try {
    const output = JSON.parse(step.tool_info.output);
    return output && typeof output === 'object' && !Array.isArray(output) ? output : undefined;
  } catch { return undefined; }
}

function googleSwarmAdded(ev: AgyEvent): { conversation_id: string; [key: string]: unknown } | undefined {
  const output = googleSwarmOutput(ev);
  return output?.status === 'added' && typeof output.conversation_id === 'string' && output.conversation_id
    ? output as { conversation_id: string; [key: string]: unknown } : undefined;
}

/** Successful add/model calls and status snapshots all carry the actual selected slug. */
function googleSwarmMembers(ev: AgyEvent): Array<{ name: string; model: string; display?: string }> {
  const output = googleSwarmOutput(ev);
  const entries = output?.status === 'added' || output?.status === 'switched' ? [output] : Array.isArray(output?.members) ? output.members : [];
  // A status snapshot lists the lead itself as the "coordinator": it isn't a member.
  return entries.filter((m) => m && typeof m.name === 'string' && typeof m.model === 'string' && m.role !== 'lead' && m.role !== 'coordinator')
    .map((m) => ({ name: m.name, model: m.model, display: typeof m.model_display_name === 'string' ? m.model_display_name : undefined }));
}

/** Swarm versions use both TitleCase and snake_case argument names. */
function memberField(input: Record<string, unknown>, fields: string[]): string | undefined {
  for (const field of fields) {
    const value = Object.entries(input).find(([key]) => key.replace(/_/g, '').toLowerCase() === field)?.[1];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

interface GoogleMemberEvent {
  type?: string; source?: string; content?: string; model?: string; thinking?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

/** Google's full member logs carry complete planner responses rather than stream deltas. */
function googleMemberTranscript(ev: GoogleMemberEvent, lead?: string): string[] {
  if (ev.type === 'cppo_truncated') return [`_${ev.content}_`];
  if (ev.type === 'SYSTEM_MESSAGE' || ev.source === 'USER') {
    if (!ev.content) return [];
    // Swarm messages arrive wrapped: "<SYSTEM_MESSAGE> [Message] … sender=<id> … content=<text> </SYSTEM_MESSAGE>".
    const m = /\[Message\][^\n]*?\bsender=(\S+)[^\n]*?\bcontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(ev.content);
    if (!m) return [details('Message', fence(clip(ev.content, 3000)))];
    const from = m[1] === 'system' ? 'the swarm' : m[1] === lead ? 'the lead' : m[1].slice(0, 8);
    const text = m[2].trim();
    return [text.includes('\n') || text.length > 160 ? details(`Message from ${from}`, fence(clip(text, 3000))) : `_Message from ${from}: ${text.replace(/[*_`]/g, '')}_`];
  }
  if (ev.type === 'GENERIC') return ev.content ? [details('Result', fence(clip(ev.content, 3000)))] : [];
  if (ev.type !== 'PLANNER_RESPONSE') return [];
  const out: string[] = [];
  if (ev.thinking?.trim()) out.push(details('Thinking', fence(clip(ev.thinking.trim(), 4000))));
  if (ev.content?.trim()) out.push(ev.content.trim());
  for (const call of ev.tool_calls ?? []) {
    const args = call.args ?? {};
    out.push(`**${call.name ?? 'tool'}**`);
    const content = args.Content ?? args.content;
    if (call.name === 'write_file' && typeof content === 'string') {
      const rest = { ...args };
      delete rest.Content;
      delete rest.content;
      if (Object.keys(rest).length) out.push(fence(clip(JSON.stringify(rest, null, 2), 2000), 'json'));
      out.push(details(`Content · ${content.split('\n').length} lines`, fence(clip(content, 3000))));
    } else out.push(fence(clip(JSON.stringify(args, null, 2), 2000), 'json'));
  }
  return out;
}

function googleMembers(t: Task, events: AgyEvent[]): Map<string, TranscriptMember> {
  const members = new Map<string, TranscriptMember>();
  for (const id of t.memberConversationIds ?? []) if (id !== t.conversationId) transcriptMember(members, id);
  for (const ev of events) {
    const added = googleSwarmAdded(ev);
    if (!added || added.conversation_id === t.conversationId) continue;
    const m = transcriptMember(members, added.conversation_id);
    const args = ev.step_update?.tool_info?.parameters ?? {};
    const names = ['name', 'membername', 'agentname'];
    const descriptions = ['role', 'agentrole', 'description', 'assignment'];
    m.name = memberField(added, names) ?? memberField(args, names) ?? memberField(added, descriptions) ?? memberField(args, descriptions) ?? m.name;
    m.model = memberField(added, ['model', 'modelid']) ?? memberField(args, ['model', 'modelid']) ?? m.model;
  }
  for (const m of members.values()) {
    const log = readMemberLog(t.dir, m.id, agyTranscriptPath(t.agyHome ?? t.google?.ctx.home, m.id));
    m.available = log !== undefined;
    for (const ev of jsonLines<GoogleMemberEvent>(log ?? '')) {
      m.model = ev.model ?? m.model;
      m.blocks.push(...googleMemberTranscript(ev, t.conversationId));
    }
  }
  return members;
}

interface CodexRolloutEvent {
  type?: string;
  content?: string;
  ordinal?: number;
  payload?: {
    type?: string; role?: string; name?: string; model?: string; id?: string;
    agent_nickname?: string; agent_role?: string; agent_path?: string; subagent_history_start_ordinal?: number;
    author?: string; recipient?: string;
    content?: Array<{ type?: string; text?: string }>;
    summary?: Array<{ text?: string }>;
    arguments?: string | Record<string, unknown>; input?: string; output?: unknown;
    action?: { type?: string; query?: string; queries?: string[]; url?: string };
  };
}

function transcriptValue(value: unknown): string {
  // Tool output is often a list of text parts: show their text, not the JSON around it.
  if (Array.isArray(value) && value.every((c) => c && typeof c === 'object' && typeof (c as { type?: unknown }).type === 'string')) {
    return value.map((c: { type: string; text?: unknown }) => (typeof c.text === 'string' ? c.text : `[${c.type}]`)).join('\n');
  }
  return typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2);
}

/** Member rollouts contain response items; event_msg duplicates their text and tool results. */
function codexMemberTranscript(ev: CodexRolloutEvent): string[] {
  if (ev.type === 'cppo_truncated') return [`_${ev.content}_`];
  const p = ev.payload;
  if (ev.type !== 'response_item' || !p) return [];
  switch (p.type) {
    case 'agent_message': {
      // A message between agents, e.g. the lead's assignment; Codex may keep its text encrypted.
      const parts = p.content ?? [];
      const text = parts.filter((c) => c.type === 'input_text' || c.type === 'output_text').map((c) => c.text ?? '').join('\n').trim();
      const from = p.author === '/root' ? 'the lead' : p.author ?? 'another agent';
      // Encrypted: only Codex's envelope ("Message Type: NEW_TASK, Task name: …") is readable.
      if (parts.some((c) => c.type === 'encrypted_content')) {
        const kind = /Message Type: NEW_TASK/.test(text) ? 'Task' : 'Message';
        const job = /Task name: (\S+)/.exec(text)?.[1]?.split('/').pop();
        return [`_${kind} from ${from}${job ? ` (${job})` : ''}; Codex keeps its text encrypted in its log._`];
      }
      return text ? [details(`Message from ${from}`, fence(clip(text, 3000)))] : [];
    }
    case 'message': {
      if (p.role !== 'assistant' && p.role !== 'user') return [];
      const text = (p.content ?? []).filter((c) => c.type === 'output_text' || c.type === 'input_text').map((c) => c.text ?? '').join('\n').trim();
      // Codex's own setup messages (environment, AGENTS.md) aren't the member's assignment.
      if (!text || (p.role === 'user' && /^(<environment_context>|<user_instructions>|# AGENTS\.md)/.test(text))) return [];
      return p.role === 'user' ? [details('Message', fence(clip(text, 3000)))] : [text];
    }
    case 'reasoning': {
      const text = (p.summary ?? []).map((c) => c.text ?? '').join('\n').trim();
      return text ? [details('Thinking', fence(clip(text, 4000)))] : [];
    }
    case 'function_call': {
      let args = p.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* show raw arguments */ }
      }
      const command = args && typeof args === 'object' ? args.cmd ?? args.command : undefined;
      return [`**${p.name ?? 'tool'}**`, typeof command === 'string' ? fence(clip(command, 3000), 'sh') : fence(clip(transcriptValue(args), 2000), 'json')];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      return [details('Result', fence(clip(transcriptValue(p.output), 3000)))];
    case 'custom_tool_call':
      return [`**${p.name ?? 'tool'}**`, fence(clip(p.input ?? '', 3000), p.name?.endsWith('apply_patch') ? 'diff' : '')];
    case 'web_search_call':
      return ['**Web search**', p.action ? fence(clip(JSON.stringify(p.action, null, 2), 2000), 'json') : ''];
    default:
      return [];
  }
}

/** Cache directory scans, but read the discovered live files afresh on every refresh. */
function codexMembers(t: Task, events: CodexEvent[]): Map<string, TranscriptMember> {
  const members = new Map<string, TranscriptMember>();
  if (!t.team) return members;
  for (const ev of events) {
    const it = ev.item;
    if (it?.type !== 'collab_tool_call') continue;
    for (const id of [...(it.receiver_thread_ids ?? []), ...Object.keys(it.agents_states ?? {})]) {
      if (id === t.codexThreadId) continue;
      const m = transcriptMember(members, id);
      if (it.tool === 'spawn_agent' && it.prompt?.trim()) m.name ??= it.prompt.trim().split('\n')[0].slice(0, 120);
    }
  }
  const now = Date.now();
  if (t.codexHome && t.codexThreadId && (!t.codexMemberLogs || (t.status === 'running' && now - t.codexMemberLogs.scanned >= 10_000))) {
    const paths = t.codexMemberLogs?.paths ?? new Map<string, string>();
    for (const found of findCodexTeamRollouts(t.codexHome, t.codexThreadId, t.launched ?? t.started)) {
      if (found.id !== t.codexThreadId) paths.set(found.id, found.file);
    }
    t.codexMemberLogs = { scanned: now, paths };
  }
  for (const id of t.codexMemberLogs?.paths.keys() ?? []) transcriptMember(members, id);
  try {
    for (const name of fs.readdirSync(path.join(t.dir, 'members')).sort()) {
      if (/^[\w-]+\.jsonl$/.test(name)) transcriptMember(members, name.slice(0, -6));
    }
  } catch { /* no saved members yet */ }
  for (const m of members.values()) {
    const log = readMemberLog(t.dir, m.id, t.codexMemberLogs?.paths.get(m.id));
    m.available = log !== undefined;
    // A sub-agent's rollout starts with the history it inherited from the lead: skip to its own.
    let start = 0;
    for (const ev of jsonLines<CodexRolloutEvent>(log ?? '')) {
      if (ev.type === 'session_meta' && ev.payload?.id === m.id) {
        const job = ev.payload.agent_path?.split('/').pop();
        m.name = [ev.payload.agent_nickname ?? ev.payload.agent_role, job].filter(Boolean).join(' · ') || m.name;
        start = typeof ev.payload.subagent_history_start_ordinal === 'number' ? ev.payload.subagent_history_start_ordinal : 0;
      }
      if (ev.type === 'turn_context' || ev.type === 'session_meta') m.model = ev.payload?.model ?? m.model;
      if (typeof ev.ordinal === 'number' && ev.ordinal < start) continue;
      m.blocks.push(...codexMemberTranscript(ev));
    }
  }
  return members;
}

/** A tool call's one-line heading in a transcript: what it acts on. */
function toolHead(input: Record<string, unknown>): string {
  const target = input.file_path ?? input.notebook_path ?? input.path ?? input.pattern ?? input.url ?? input.description;
  return typeof target === 'string' ? ` · \`${target.replace(/`/g, "'").slice(0, 160)}\`` : '';
}

/** A tool call's input in a transcript: the command, the edit, or the arguments. */
function toolBody(name: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return fence(clip(input.command, 3000), 'sh');
  if (name === 'Edit' && typeof input.old_string === 'string') {
    const diff = [
      ...String(input.old_string).split('\n').map((l) => `- ${l}`),
      ...String(input.new_string ?? '').split('\n').map((l) => `+ ${l}`),
    ].join('\n');
    return fence(clip(diff, 3000), 'diff');
  }
  if (name === 'Write' && typeof input.content === 'string') return details(`Content · ${input.content.split('\n').length} lines`, fence(clip(input.content, 3000)));
  const rest = { ...input };
  for (const k of ['file_path', 'notebook_path', 'path', 'pattern', 'url', 'description']) delete rest[k];
  return Object.keys(rest).length ? fence(clip(JSON.stringify(rest, null, 2), 2000), 'json') : '';
}

const RUN_INSTRUCTIONS =
  "You are a worker agent. You are in a scratch git worktree: a copy of the user's repository, made for this " +
  'task alone. Make the changes the task needs here, and verify them (build, tests) where it makes sense. ' +
  'Do not commit, push, or touch anything outside this directory; paths to the user\'s repository in the task ' +
  "already point at this copy, and nothing outside it is available — if the task needs a file you don't have, " +
  'say so in your report instead of working around it. Dependency folders such as node_modules ' +
  "or .venv may be links to the user's own copies: use them to build and test, but don't install into or " +
  'modify them. Another AI (the lead) will review your ' +
  'changes as a diff before anything reaches the user. Finish with a short report: what you changed and why, ' +
  'what you ran to verify it and the results, and anything left open.';

/** What ran for a check: the checks command, the capture command, or visual checks alone. */
function checkLabel(c: { command?: string; captureCommand?: string }): string {
  return [c.command, c.captureCommand].filter(Boolean).join(' && ') || '(visual checks)';
}

export class AgentTasks implements vscode.Disposable {
  private readonly tasks = new Map<string, Task>();
  private readonly plans = new Map<string, Plan>();
  private starter?: TaskStarter;
  private readonly planRuns = new Map<string, Promise<void>>();
  private readonly planDirty = new Set<string>();
  private readonly watchedTasks = new Map<string, HostWatch>();
  private readonly watchedPlans = new Map<string, HostWatch>();
  private readonly discoveredTasks = new Map<string, { stamp: string; task?: Task }>();
  private readonly hostStarted = processStarted(process.pid) ?? Date.now();
  private readonly legacyIdle = new Map<string, { since: number; stamp: string }>();
  private hostHeartbeat?: NodeJS.Timeout;
  private lastHostPoll = Date.now();
  private heartbeatGraceUntil = 0;
  private watchTimer?: NodeJS.Timeout;
  private cancelRequestTimer?: NodeJS.Timeout;
  private watchPolling = false;
  private disposed = false;
  private restoring = true;
  private readonly recovery: Promise<void>;

  setTaskStarter(starter: TaskStarter): void {
    this.starter = starter;
    void Promise.resolve().then(() => this.advancePlans());
  }

  private afterIds(after: string | string[] | undefined): string[] {
    return typeof after === 'string' ? after ? [after] : [] : after ?? [];
  }
  /** Fires when any task changes — the account's status bar item shows them (statusBar.ts). */
  readonly onDidChange = new vscode.EventEmitter<void>();
  /** Above 0 while a saved log is replayed: render() and kill() are held back until it ends. */
  private replaying = 0;
  private checksHintShown = false;
  private readonly history = new WorkerHistory(workingRoot());
  private readonly lessonHistory = new ReviewLessonHistory(workingRoot());
  /** Raising the limit starts queued tasks at once. */
  private readonly configWatch = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('cppo.agentTasks.maxRunning')) void this.promote();
  });

  constructor(
    /** This window's stable identity (its working dir, workdir.ts): only its own tasks are restored to it. */
    private readonly owner: string,
    private readonly spec: (workerId: string) => Promise<AgentRunSpec | undefined>,
    /** The workers server for runs (restricted token), when it is up. */
    private readonly access?: (taskId?: string) => { url: string; token: string } | undefined,
    /** Called when a task ends: worker, input and output tokens (for the usage book). */
    private readonly onTaskDone?: (worker: string, inTok: number, outTok: number) => void,
    private readonly quota?: QuotaHooks
  ) {
    this.startHostHeartbeat();
    try { this.history.backfill(this.root()); } catch (err) { log(`worker history: ${err}`); }
    try { this.lessonHistory.backfill(this.root()); } catch { log('review lessons: could not import review history'); }
    this.restorePlans();
    this.restore();
    this.recovery = Promise.resolve().then(() => this.reconcileRestored())
      .catch((err) => log(`agent tasks: restoring after a restart failed — ${(err as Error).message}`))
      .finally(() => { this.restoring = false; this.advancePlans(); });
    void this.prune().catch((err) => log(`agent tasks: pruning failed — ${err}`));
  }

  private readonly activeWaiters = new Map<string, number>();

  view(id: string): TaskView | undefined {
    const p = this.plans.get(id);
    if (p) return { id, worker: 'plan', status: this.planFinished(p) && !this.planRuns.has(id) && !this.planCheckChildren.has(id) && !this.planTasks(p).some((t) => this.taskBusy(t)) ? p.status as Status : 'running',
      minutes: Math.round(((p.ended ?? Date.now()) - p.started) / 60_000), turns: 0,
      lastAction: p.status, files: 0, applied: !!p.applied, managedBy: this.watchedPlans.get(id)?.supervisor,
      deliveredAt: p.deliveredAt, waiterSeenAt: p.waiterSeenAt, waiterActive: this.activeWaiters.has(id) };
    const original = this.tasks.get(id);
    const t = original && this.latest(original);
    if (!t) return undefined;
    return {
      id, worker: t.worker, status: this.pendingOutcome(t) ? 'running' : t.status,
      minutes: Math.round(((t.ended ?? Date.now()) - (t.launched ?? t.started)) / 60_000),
      ...this.resetWait(t),
      turns: t.turns, lastAction: t.lastAction, files: t.files?.length ?? 0, applied: Boolean(t.applied),
      managedBy: this.watchedTasks.get(t.id)?.supervisor,
      deliveredAt: t.deliveredAt,
      waiterSeenAt: Math.max(...this.continuationLine(t).map((part) => part.waiterSeenAt ?? 0)) || undefined,
      waiterActive: this.continuationLine(t).some((part) => this.activeWaiters.has(part.id)),
    };
  }

  /** A live HTTP waiter lets the lead end its turn without losing the wake-up. */
  beginWaiter(ids: string[]): () => void {
    for (const id of ids) {
      this.activeWaiters.set(id, (this.activeWaiters.get(id) ?? 0) + 1);
      const p = this.plans.get(id);
      if (p) p.waiterSeenAt = Date.now();
      const t = this.tasks.get(id);
      if (t) for (const part of this.continuationLine(t)) part.waiterSeenAt = Date.now();
    }
    return () => {
      for (const id of ids) {
        const count = (this.activeWaiters.get(id) ?? 1) - 1;
        if (count) this.activeWaiters.set(id, count);
        else this.activeWaiters.delete(id);
      }
    };
  }

  private terminal(id: string): boolean {
    const view = this.view(id);
    return !!view && view.status !== 'running' && view.status !== 'queued';
  }

  /** Receipts belong to the whole continuation line, including ids read separately. */
  markDelivered(id: string): void {
    if (!this.terminal(id)) return;
    const now = Date.now();
    const deliver = (t: Task) => {
      t.deliveredAt = now;
      if (this.watchedTasks.has(t.id)) this.saveReceipt(path.join(t.dir, 'task.json'), { deliveredAt: now });
      else this.save(t);
    };
    const p = this.plans.get(id);
    if (p) {
      p.deliveredAt = now;
      if (this.watchedPlans.has(id)) this.saveReceipt(this.planFile(id), { deliveredAt: now });
      else this.savePlan(p);
      for (const t of this.planTasks(p)) deliver(t);
      return;
    }
    for (const part of this.continuationLine(this.tasks.get(id)!)) deliver(part);
  }

  /** A watcher must not overwrite a different host's progress just to record delivery. */
  private saveReceipt(file: string, patch: { deliveredAt: number; applied?: boolean }): void {
    try {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const tmp = `${file}.${process.pid}.receipt.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...state, ...patch }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* keep the in-memory receipt if the other host is updating the record */ }
  }

  private mergedReceipt(saved: { ended?: number; deliveredAt?: number }, local?: number): number | undefined {
    const receipt = Math.max(local ?? 0, saved.deliveredAt ?? 0);
    // Retrying a plan clears ended; the previous run's receipt must stay cleared.
    return saved.ended !== undefined && receipt >= saved.ended ? receipt : undefined;
  }

  async showDiff(id: string, paths?: string[], offset = 0, maxChars = 40_000): Promise<{ text: string; isError?: boolean }> {
    const p = this.plans.get(id);
    const original = this.tasks.get(id);
    if (!p && !original) return { text: this.unknownId(id), isError: true };
    const validPath = (p: string) => !!p && !path.posix.isAbsolute(p) && !path.win32.isAbsolute(p) && !p.split(/[\\/]/).includes('..');
    if (paths?.some((p) => !validPath(p))) return { text: 'paths must be repo-relative file paths without "..".', isError: true };
    if (!this.terminal(id)) return { text: `${p ? 'Plan' : 'Task'} ${id} is still running; wait for its collected changes first.` };
    let diff = '';
    if (p) {
      if (p.result) diff = filterDiff(await git(p.repo, ['diff', '--binary', p.base, p.result]), paths);
    } else {
      const t = this.latest(original!);
      const parts = this.chain(t);
      if (parts.length > 1 && t.result && parts.every((part) => !!part.result) && !parts.every((part) => part.applied)) {
        const target = { id, repo: t.repo, base: parts[0].base, result: t.result, parts };
        const included = new Set(parts.filter((part) => part.applied).map((part) => part.id));
        let combined: string | undefined;
        try {
          const base = await this.includedBase(target, included, `refs/cppo/tasks/${t.id}/show-diff`);
          if (!base.conflicts.length) combined = filterDiff(await git(t.repo, ['diff', '--binary', base.commit, t.result]), paths);
        } catch { /* Saved part patches remain readable if the combined tree is unavailable. */ }
        diff = combined ?? this.partDiffs(parts, paths);
      } else diff = this.partDiffs(this.continuationLine(original!), paths);
    }
    this.markDelivered(id);
    return { text: diff.trim() ? diffPage(diff, offset, maxChars) : paths?.length ? `No changes in ${id} match those paths.` : `No file changes for ${id}.` };
  }

  /** Read only the regular-file draft from the collected commit; never apply any task changes. */
  async readBriefingDraft(id: string): Promise<string | undefined> {
    const original = this.tasks.get(id);
    const t = original && this.latest(original);
    if (!t?.briefingDraft || !this.terminal(id) || t.status !== 'done' || t.error || !t.result) return undefined;
    const file = '.cppo/briefing-draft.md';
    if (!this.continuationLine(t).some((part) => part.files?.includes(file))) return undefined;
    const entry = await git(t.repo, ['ls-tree', t.result, '--', file], undefined, { timeoutMs: 5_000 });
    if (!/^100(?:644|755) blob /.test(entry)) return undefined;
    return new Promise((resolve) => {
      execFile('git', ['show', `${t.result}:${file}`], { cwd: t.repo, timeout: 5_000, maxBuffer: 64 * 1024 },
        (err, stdout) => resolve(err || !stdout.trim() ? undefined : clipBriefing(stdout, 12 * 1024)));
    });
  }

  private partDiffs(parts: Task[], paths?: string[]): string {
    return parts.map((part) => {
      const diff = part.patchFile ? filterDiff(fs.readFileSync(part.patchFile, 'utf8'), paths) : '';
      return diff.trim() ? (parts.length > 1 ? `Task ${part.id} on ${part.worker}:\n` : '') + diff : '';
    }).filter(Boolean).join('\n');
  }

  private root(): string {
    return path.join(workingRoot(), 'agent-tasks');
  }

  /** Updates replace a shared CLI: include tasks owned by other windows and detached runs. */
  async hasRunningClient(runner: 'codex' | 'google'): Promise<boolean> {
    if ([...this.tasks.values()].some((t) => t.runner === runner && t.status === 'running')) return true;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(this.root(), { withFileTypes: true }); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const state = JSON.parse(await fs.promises.readFile(path.join(this.root(), entry.name, 'task.json'), 'utf8'));
        if (state.runner !== runner || state.status !== 'running') continue;
        if (typeof state.pid === 'number' && Number.isSafeInteger(state.pid) && state.pid > 0) {
          try { process.kill(state.pid, 0); }
          catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') continue; }
        }
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return false;
  }

  private handoffLine(t: Task): Task[] {
    const line = [t];
    const seen = new Set([t.id]);
    while (t.handedOffTo) {
      const next = this.tasks.get(t.handedOffTo);
      if (!next || seen.has(next.id)) break;
      line.push(next);
      seen.add(next.id);
      t = next;
    }
    return line;
  }

  private latest(t: Task): Task {
    const line = this.handoffLine(t);
    return line[line.length - 1];
  }

  /** Include the current tail of each predecessor while a task is queued behind it. */
  private waitChain(t: Task): Task[] {
    const chain: Task[] = [];
    const seen = new Set<string>();
    const visit = (part: Task) => {
      if (seen.has(part.id)) return;
      seen.add(part.id);
      chain.push(part);
      if (part.status === 'queued') for (const id of this.afterIds(part.after)) {
        const pred = this.tasks.get(id);
        if (pred) visit(this.latest(pred));
      }
    };
    visit(t);
    return chain;
  }

  private resetWait(t: Task): Pick<TaskView, 'waitUntil' | 'waitReason'> {
    const waiting = this.waitChain(t).filter((part) => part.status === 'queued' && part.waitUntil && part.waitUntil > Date.now())
      .sort((a, b) => b.waitUntil! - a.waitUntil!)[0];
    return waiting ? {
      waitUntil: waiting.waitUntil,
      waitReason: (waiting.id !== t.id ? `waiting for task ${waiting.id}: ` : '') + (waiting.waitReason ?? 'plan quota reset'),
    } : {};
  }

  /** Repair the crash gap after saving a successor but before linking its predecessor. */
  private linkSuccessor(t: Task): boolean {
    const id = t.handedOffTo ?? [...this.tasks.values()].find((part) => part.handedOffFrom === t.id)?.id;
    if (!id) return false;
    t.handedOffTo = id;
    t.outcomePending = false;
    this.save(t);
    return true;
  }

  /** The entire automatic continuation line, even when called with its last part. */
  private continuationLine(t: Task): Task[] {
    const seen = new Set<string>();
    while (t.handedOffFrom && !seen.has(t.id)) {
      seen.add(t.id);
      const parent = this.tasks.get(t.handedOffFrom);
      if (!parent) break;
      t = parent;
    }
    return this.handoffLine(t);
  }

  private handoffLabel(t: Task): string {
    return (t.handedOffTo ? ` → handed off to ${t.handedOffTo}` : '') +
      (t.handedOffFrom ? ` ← from ${t.handedOffFrom} (${t.lineReason ?? 'quota'})` : '') +
      (t.handoffNote ? ` · ${t.handoffNote}` : '');
  }

  private quotaDescription(t: Task): string {
    if (t.quota?.proactive) return `reached ${pressureDescription(t.quota.message)} quota`;
    if (t.runner === 'google' && t.quota?.scopes?.length) return `ran out of ${quotaGroups(t.quota.scopes)} quota`;
    const provider = this.quota?.blocked(t.worker)?.split(' quota used up')[0] ??
      (t.runner === 'google' ? 'Google AI' : t.runner === 'codex' ? 'Codex' : t.worker.split('/')[0]);
    return `ran out of ${provider} quota`;
  }

  // ── Durable state: task.json ─────────────────────────────────────────────────

  /** The task as it goes into task.json — everything but runtime-only fields; no secrets. */
  private stateOf(t: Task): Record<string, unknown> {
    return {
      v: 1,
      id: t.id, owner: t.owner, worker: t.worker, task: t.task, context: t.context, after: t.after, result: t.result,
      resolves: t.resolves, planId: t.planId, planKey: t.planKey, planKind: t.planKind, overlay: t.overlay, conflictNote: t.conflictNote, conflictedFiles: t.conflictedFiles,
      team: t.team, teamMembers: t.teamMembers, briefing: t.briefing, codexHome: t.codexHome, codexThreadId: t.codexThreadId,
      codexTeamUsage: t.codexTeamUsage,
      status: t.status, repo: t.repo, base: t.base, worktree: t.worktree, started: t.started, launched: t.launched, ended: t.ended,
      minutes: t.minutes, maxTurns: t.maxTurns, role: t.role, effort: t.effort, explicitEffort: t.explicitEffort, runner: t.runner, model: t.model,
      pid: t.pid, supervisor: t.supervisor, supervisorStarted: t.supervisorStarted, links: t.links, snapshotNote: t.snapshotNote, error: t.error,
      runnerError: t.runnerError, quota: t.quota, handedOffTo: t.handedOffTo, handedOffFrom: t.handedOffFrom,
      tried: t.tried, handoffNote: t.handoffNote, lineReason: t.lineReason,
      skipChecks: t.skipChecks, checkConfig: t.checkConfig, phase: t.phase, checks: t.checks, checkFixPending: t.checkFixPending,
      visualInputs: t.visualInputs,
      briefingDraft: t.briefingDraft, skipReview: t.skipReview, review: t.review, reviewRounds: t.reviewRounds, reviewParts: t.reviewParts, afterReview: t.afterReview, fixReason: t.fixReason,
      recorded: t.recorded, waitUntil: t.waitUntil, waitReason: t.waitReason, resetWaits: t.resetWaits, routeWorker: t.routeWorker,
      resetRoutePending: t.resetRoutePending, outcomePending: t.outcomePending,
      deliveredAt: t.deliveredAt,
      cancelling: t.cancelling, applied: t.applied, report: t.report, files: t.files, stat: t.stat,
      sideEffects: t.sideEffects, patchFile: t.patchFile, costUsd: t.costUsd, inTok: t.inTok, outTok: t.outTok,
      turns: t.turns, toolUses: t.toolUses, lastText: t.lastText, lastAction: t.lastAction,
      denied: t.denied, conversationId: t.conversationId, continuations: t.continuations,
      memberConversationIds: t.memberConversationIds, agyHome: t.agyHome ?? t.google?.ctx.home,
      swarmAllowed: t.swarmAllowed, swarmMembers: t.swarmMembers, swarmScopes: t.swarmScopes, googleScope: t.googleScope,
      offModel: t.offModel, offModelWarned: t.offModelWarned,
      refusedActions: t.refusedActions, outsideWrites: t.outsideWrites,
      google: t.google,
      written: [...t.written],
    };
  }

  /** task.json, atomically (tmp + rename), 0o600. Written when queued, at launch, on every status change and at finish. */
  private save(t: Task): void {
    if (this.watchedTasks.has(t.id)) return;
    if (t.status !== 'running' && this.taskBusy(t)) this.armCancelRequests();
    const json = JSON.stringify(this.stateOf(t));
    if (json === t.savedJson) return;
    t.savedJson = json;
    try {
      const tmp = path.join(t.dir, `task.json.${process.pid}.tmp`);
      fs.writeFileSync(tmp, json, { mode: 0o600 });
      fs.renameSync(tmp, path.join(t.dir, 'task.json'));
      this.lessonHistory.capture(t);
    } catch {
      /* best effort — the in-memory task and log.jsonl are the truth while it runs */
    }
  }

  /** Reads a task dir's task.json; undefined when there is none (pre-restart-survival tasks) or it is unreadable. */
  private readState(dir: string): Record<string, unknown> | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf-8'));
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  private hostFile(pid = process.pid): string {
    return path.join(this.root(), 'hosts', `${pid}.json`);
  }

  private startHostHeartbeat(): void {
    const file = this.hostFile();
    const refresh = (initial = false) => {
      try {
        if (initial || !fs.existsSync(file)) {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          const tmp = file + '.tmp';
          fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: this.hostStarted, owner: this.owner }), { mode: 0o600 });
          fs.renameSync(tmp, file);
        } else {
          // Keep the identity readable while another host checks ownership.
          const now = new Date();
          fs.utimesSync(file, now, now);
        }
      } catch (err) { log(`agent tasks: host heartbeat failed — ${err}`); }
    };
    refresh(true);
    this.hostHeartbeat = setInterval(() => refresh(), 30_000);
  }

  private hostAlive(host: Supervisor | undefined): boolean {
    if (!host || !host.supervisor || host.supervisor === process.pid) return false;
    const pid = host.supervisor;
    try { process.kill(pid, 0); } catch { return false; }
    let st: fs.Stats;
    try { st = fs.statSync(this.hostFile(pid)); }
    catch (err) {
      // Legacy hosts need time to collect results or move between steps without a run pid.
      return (err as NodeJS.ErrnoException).code === 'ENOENT' && host.supervisorStarted === undefined && !!host.legacyAlive;
    }
    try {
      const saved = JSON.parse(fs.readFileSync(this.hostFile(pid), 'utf8'));
      return (Date.now() - st.mtimeMs < 2 * 60_000 || Date.now() < this.heartbeatGraceUntil) && saved.pid === pid && saved.owner === this.owner &&
        typeof saved.startedAt === 'number' && (host.supervisorStarted === undefined || host.supervisorStarted === saved.startedAt) &&
        (process.platform !== 'linux' || processStarted(pid) === saved.startedAt);
    } catch { return false; }
  }

  private runAlive(t: Task): boolean {
    return t.status === 'running' && !!t.pid && fs.existsSync(t.worktree) && sessionPids(t.pid).length > 0;
  }

  private fileStamp(file: string): string {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    } catch { return 'missing'; }
  }

  private taskStamp(t: Task): string[] {
    return [t.id, ...['task.json', 'log.jsonl'].map((name) => this.fileStamp(path.join(t.dir, name)))];
  }

  private legacyActive(key: string, running: boolean, stamp: unknown, idleMs: number, waitUntil: number): boolean {
    if (running) {
      this.legacyIdle.delete(key);
      return true;
    }
    const json = JSON.stringify(stamp);
    if (this.legacyIdle.get(key)?.stamp !== json) this.legacyIdle.set(key, { since: Date.now(), stamp: json });
    return Date.now() < Math.max(this.legacyIdle.get(key)!.since + idleMs, waitUntil + 5 * 60_000);
  }

  private legacyIdleMs(tasks: Task[], plan?: Plan): number {
    const phaseTimeout = (phase: string | undefined, config: CheckConfig | undefined, parts = 1) =>
      phase === 'checking' ? (config?.minutes ?? 20) * 60_000 :
        phase === 'reviewing' ? this.quota?.reviewTimeoutMs?.(parts) ?? INTERNAL_CALL_TIMEOUT_MS * (parts > 1 ? Math.ceil(Math.min(8, parts) / 2) + 1 : 1) : 0;
    // Quiet checks and reviewer fallbacks can outlast the ordinary collection grace.
    return 5 * 60_000 + Math.max(phaseTimeout(plan?.status, plan?.checkConfig, plan?.reviewParts),
      ...tasks.map((t) => phaseTimeout(t.phase, t.checkConfig, t.reviewParts)));
  }

  private legacyWaitUntil(tasks: Task[]): number {
    return Math.max(0, ...tasks.map((t) => t.status === 'queued' ? t.waitUntil ?? 0 : 0));
  }

  private legacyTaskAlive(t: Task, supervisor: number): boolean {
    if (!this.taskBusy(t)) return false;
    // A legacy queue entry may only know its host through a predecessor or slot sibling.
    const related = t.status === 'queued' ? [...this.tasks.values()].filter((part) =>
      part.id !== t.id && part.owner === t.owner && part.supervisor === supervisor) : [];
    const tasks = [t, ...related];
    const plan = t.status === 'queued' && t.planId ? this.plans.get(t.planId) : undefined;
    return this.legacyActive(`task:${t.id}:${supervisor}`, tasks.some((part) => this.runAlive(part)) ||
      (!!plan?.checkPid && sessionPids(plan.checkPid).length > 0),
      [tasks.map((part) => this.taskStamp(part)), plan && this.fileStamp(this.planFile(plan.id))],
      this.legacyIdleMs(tasks, plan), this.legacyWaitUntil(tasks));
  }

  private legacyPlanAlive(p: Plan): boolean {
    const tasks = this.planTasks(p);
    return this.legacyActive(`plan:${p.id}:${p.supervisor}`, tasks.some((t) => this.runAlive(t)) ||
      (!!p.checkPid && sessionPids(p.checkPid).length > 0),
      [this.fileStamp(this.planFile(p.id)), tasks.map((t) => this.taskStamp(t))],
      this.legacyIdleMs(tasks, p), this.legacyWaitUntil(tasks));
  }

  private planSupervisor(p: Plan): Supervisor | undefined {
    return p.supervisor === undefined ? undefined : { supervisor: p.supervisor, supervisorStarted: p.supervisorStarted,
      legacyAlive: p.supervisorStarted === undefined && this.legacyPlanAlive(p) };
  }

  private taskSupervisor(t: Task, seen = new Set<string>()): Supervisor | undefined {
    if (t.supervisor !== undefined) return { supervisor: t.supervisor, supervisorStarted: t.supervisorStarted,
      legacyAlive: t.supervisorStarted === undefined && this.legacyTaskAlive(t, t.supervisor) };
    if (t.status !== 'queued' || seen.has(t.id)) return undefined;
    seen.add(t.id);
    const plan = t.planId && this.plans.get(t.planId);
    if (plan && plan.supervisor !== undefined) return this.planSupervisor(plan);
    // Older queued records did not save an owner, including ordinary after/slot waits.
    const predecessors = [t.handedOffFrom, ...this.afterIds(t.after)].filter((id): id is string => !!id);
    for (const id of predecessors) {
      const pred = this.tasks.get(id);
      if (!pred) continue;
      // Borrowing a legacy predecessor's host: judge it by this waiting task (its waitUntil), not the finished predecessor.
      const host = pred.supervisor !== undefined && pred.supervisorStarted === undefined
        ? { supervisor: pred.supervisor, supervisorStarted: undefined, legacyAlive: this.legacyTaskAlive(t, pred.supervisor) }
        : this.taskSupervisor(pred, seen);
      if (this.hostAlive(host)) return host;
    }
    if (!t.planId && !predecessors.length) {
      // Legacy slot waits have no links or supervisor, but share their running siblings' host.
      for (const sibling of this.tasks.values()) {
        if (sibling.owner !== t.owner || sibling.status !== 'running' || this.missingRun(sibling)) continue;
        const host = this.taskSupervisor(sibling, seen);
        if (this.hostAlive(host)) return host;
      }
    }
    return undefined;
  }

  private missingRun(t: Task): boolean {
    return t.status === 'running' && !t.phase && !t.checkFixPending && !t.outcomePending &&
      (!t.pid || !fs.existsSync(t.worktree) || !sessionPids(t.pid).length);
  }

  private otherSupervisor(t: Task): Supervisor | undefined {
    const host = this.taskSupervisor(t);
    return this.hostAlive(host) ? host : undefined;
  }

  private watchedRunStalled(t: Task, watch: HostWatch): boolean {
    if (!this.missingRun(t)) {
      watch.stalledRun = undefined;
      return false;
    }
    // A live host can spend time collecting an exited run. Recover only after both
    // durable files stay idle for minutes, including when cancellation is pending.
    const files = this.taskStamp(t);
    const stamp = JSON.stringify([watch.supervisor, t.pid, watch.json, ...files]);
    if (watch.stalledRun?.stamp !== stamp) watch.stalledRun = { since: Date.now(), stamp };
    return Date.now() - watch.stalledRun.since >= 5 * 60_000;
  }

  private watchTask(t: Task, supervisor = this.otherSupervisor(t)): void {
    if (!supervisor || this.disposed || this.watchedTasks.has(t.id)) return;
    this.watchedTasks.set(t.id, { supervisor: supervisor.supervisor, supervisorStarted: supervisor.supervisorStarted, hadSupervisor: t.supervisor !== undefined });
    this.armHostWatch();
  }

  private watchPlan(p: Plan): void {
    if (this.disposed || this.watchedPlans.has(p.id) || !this.hostAlive(this.planSupervisor(p))) return;
    this.watchedPlans.set(p.id, { supervisor: p.supervisor!, supervisorStarted: p.supervisorStarted });
    this.armHostWatch();
  }

  private armHostWatch(): void {
    if (!this.watchTimer && !this.disposed) {
      this.lastHostPoll = Date.now();
      this.watchTimer = setInterval(() => {
        void this.pollWatched().catch((err) => log(`agent tasks: watching another extension host failed — ${err}`));
      }, 3000);
    }
  }

  private stopHostWatchIfEmpty(): void {
    if (this.watchedTasks.size || this.watchedPlans.size) return;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = undefined;
  }

  private managedBy(id: string): string {
    const watch = this.watchedTasks.get(id) ?? this.watchedPlans.get(id);
    return watch ? ` · managed by another extension host (pid ${watch.supervisor})` : '';
  }

  /** Discover continuations and plan steps saved by the supervisor since our restore. */
  private loadWatchedTasks(): boolean {
    let names: string[];
    try { names = fs.readdirSync(this.root()); } catch { return false; }
    let changed = false;
    for (const t of this.tasks.values()) {
      const pred = t.handedOffFrom && this.tasks.get(t.handedOffFrom);
      if (pred && this.watchedTasks.has(pred.id) && !pred.handedOffTo) {
        pred.handedOffTo = t.id;
        changed = true;
      }
    }
    const pending = names.filter((id) => !this.tasks.has(id)).flatMap((id) => {
      const dir = path.join(this.root(), id);
      let stamp = '';
      try { const st = fs.statSync(path.join(dir, 'task.json')); stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`; } catch { /* not a task yet */ }
      let cached = this.discoveredTasks.get(id);
      if (!cached || cached.stamp !== stamp) {
        const j = stamp ? this.readState(dir) : undefined;
        cached = { stamp, task: j ? this.parseTask(dir, j) : undefined };
        this.discoveredTasks.set(id, cached);
      }
      const t = cached.task;
      return t ? [t] : [];
    });
    const followed = new Set([...this.watchedTasks.keys()].flatMap((id) => this.handoffLine(this.tasks.get(id)!).map((t) => t.id)));
    let added = true;
    while (added) {
      added = false;
      for (const t of pending) {
        if (this.tasks.has(t.id)) continue;
        const pred = t.handedOffFrom && this.tasks.get(t.handedOffFrom);
        const plan = t.planId && this.plans.get(t.planId);
        const linked = [...followed].some((id) => this.tasks.get(id)?.handedOffTo === t.id);
        if (!linked && !(pred && followed.has(pred.id)) && !(plan && this.watchedPlans.has(plan.id))) continue;
        this.tasks.set(t.id, t);
        followed.add(t.id);
        this.watchTask(t, this.otherSupervisor(t) ??
          (pred ? this.watchedTasks.get(pred.id) : undefined) ?? (plan ? this.watchedPlans.get(plan.id) : undefined));
        if (pred && !pred.handedOffTo) pred.handedOffTo = t.id;
        added = true;
        changed = true;
      }
    }
    return changed;
  }

  /** One poller follows every record whose writer is another extension host. */
  private async pollWatched(): Promise<void> {
    const now = Date.now();
    const gap = now - this.lastHostPoll;
    this.lastHostPoll = now;
    if (this.disposed) return;
    // Before the busy check: a resume during a poll or restore must still get its heartbeat grace.
    if (gap > 60_000) {
      // On resume, let live hosts refresh before judging old heartbeats or idle state.
      this.heartbeatGraceUntil = now + 35_000;
      for (const idle of this.legacyIdle.values()) idle.since = Math.min(now, idle.since + gap);
      for (const watch of [...this.watchedTasks.values(), ...this.watchedPlans.values()]) {
        if (watch.stalledRun) watch.stalledRun.since = Math.min(now, watch.stalledRun.since + gap);
      }
    }
    if (this.restoring || this.watchPolling) return;
    this.watchPolling = true;
    let changed = false;
    try {
      for (const [id, watch] of this.watchedPlans) {
        const p = this.plans.get(id)!;
        const saved = this.readPlan(id);
        const json = saved && JSON.stringify(saved);
        if (saved && saved.owner === this.owner) {
          const deliveredAt = p.deliveredAt, waiterSeenAt = p.waiterSeenAt;
          for (const key of Object.keys(p)) delete (p as unknown as Record<string, unknown>)[key];
          Object.assign(p, saved, { deliveredAt: this.mergedReceipt(saved, deliveredAt), waiterSeenAt });
          changed = json !== watch.json || changed;
          watch.json = json;
        }
        if (p.supervisor && p.supervisor !== process.pid) {
          watch.supervisor = p.supervisor;
          watch.supervisorStarted = p.supervisorStarted;
        }
      }
      // Refresh links before discovering new tasks, then keep the same objects and runtime handles.
      for (const [id, watch] of this.watchedTasks) {
        const t = this.tasks.get(id)!;
        const j = this.readState(t.dir);
        const json = j && JSON.stringify(j);
        if (j) {
          const saved = this.parseTask(t.dir, j);
          if (saved) {
            // Reapply durable state even after a local cancellation overlay; runtime handles stay ours.
            const { waiters, googleText, lastOutput, ...state } = saved;
            Object.assign(t, state, { deliveredAt: this.mergedReceipt(saved, t.deliveredAt) });
            changed = json !== watch.json || changed;
            watch.json = json;
          }
        }
        if (t.supervisor && t.supervisor !== process.pid) {
          watch.supervisor = t.supervisor;
          watch.supervisorStarted = t.supervisorStarted;
          watch.hadSupervisor = true;
        }
      }
      changed = this.loadWatchedTasks() || changed;
      // Keep the original deadline across every continuation, including ones an older host starts after a kill.
      for (const [id, watch] of this.watchedPlans) {
        const p = this.plans.get(id)!;
        watch.cancelAt ??= this.cancelRequestedAt({ dir: this.planDir(p) });
        if (watch.cancelAt !== undefined) for (const t of this.planTasks(p)) this.forwardCancelRequest(t, watch.cancelAt);
      }
      for (const [id, watch] of this.watchedTasks) {
        const t = this.tasks.get(id)!;
        watch.cancelAt ??= this.cancelRequestedAt(t);
        if (watch.cancelAt !== undefined) for (const part of this.handoffLine(t).slice(1)) this.forwardCancelRequest(part, watch.cancelAt);
      }
      const busy = new Map([...this.tasks.values()].map((t) => [t.id, this.taskBusy(t)]));
      for (const [id, watch] of this.watchedTasks) {
        const t = this.tasks.get(id)!;
        const cancelAt = watch.cancelAt;
        const line = this.handoffLine(t);
        const lineBusy = line.some((part) => busy.get(part.id) || (part.handedOffTo && !this.tasks.has(part.handedOffTo)));
        const timedOut = cancelAt !== undefined && Date.now() - cancelAt >= 20_000;
        const host = { ...watch, legacyAlive: watch.supervisorStarted === undefined && this.legacyTaskAlive(t, watch.supervisor) };
        if (busy.get(id) && (!this.hostAlive(host) || (watch.hadSupervisor && t.supervisor === undefined) || t.supervisor === process.pid ||
            this.watchedRunStalled(t, watch))) {
          this.watchedTasks.delete(id); // adoption can now save and arm local watchers, exactly once
          if (cancelAt !== undefined) this.writeCancelRequest(t.dir, cancelAt);
          await this.adoptRestored(t);
          for (const wake of t.waiters.splice(0)) wake();
          changed = true;
          continue;
        }
        if (timedOut && t.status === 'running' && t.pid && watch.killedPid !== t.pid) {
          watch.killedPid = t.pid;
          this.kill(t);
        }
        if (timedOut && t.status === 'queued') watch.cancelled = true;
        if (cancelAt !== undefined && (!busy.get(id) || watch.cancelled)) {
          // Keep watching a cancelled queue entry: an older host may still launch its in-memory copy.
          this.cancelledView(t);
          for (const wake of t.waiters.splice(0)) wake();
          changed = true;
        }
        if (!busy.get(id) && (!t.handedOffTo || this.tasks.has(t.handedOffTo)) && (cancelAt === undefined || !lineBusy)) {
          if (cancelAt !== undefined) for (const part of line) this.removeCancelRequest(part);
          this.watchedTasks.delete(id);
          for (const wake of t.waiters.splice(0)) wake();
          changed = true;
          continue;
        }
        if (t.handedOffTo && this.tasks.has(t.handedOffTo)) for (const wake of t.waiters.splice(0)) wake();
      }
      for (const [id, watch] of this.watchedPlans) {
        const p = this.plans.get(id)!;
        const finished = this.planFinished(p) && !this.planTasks(p).some((t) => busy.get(t.id));
        const host = { ...watch, legacyAlive: watch.supervisorStarted === undefined && this.legacyPlanAlive(p) };
        if (!this.hostAlive(host) || p.supervisor === undefined || p.supervisor === process.pid) {
          this.watchedPlans.delete(id);
          this.honourPlanCancelRequest(p);
          void this.advancePlan(p).catch((err) => log(`agent plan ${id}: recovery failed — ${err}`));
          changed = true;
          continue;
        }
        if (watch.cancelAt !== undefined && (finished || Date.now() - watch.cancelAt >= 20_000)) {
          if (p.checkPid && watch.killedPid !== p.checkPid) {
            watch.killedPid = p.checkPid;
            killSession(p.checkPid, 'SIGKILL');
          }
          p.status = 'cancelled'; p.error = 'stopped by the lead'; p.ended ??= Date.now();
          changed = true;
        }
        if (finished) {
          if (watch.cancelAt !== undefined) this.removeCancelRequest({ dir: this.planDir(p) });
          this.watchedPlans.delete(id);
          changed = true;
        }
      }
      if (changed && !this.disposed) {
        this.render();
        void this.promote().catch((err) => log(`agent tasks: promoting after a host refresh failed — ${err}`));
      }
    } finally {
      this.watchPolling = false;
      this.stopHostWatchIfEmpty();
    }
  }

  /** Restore and cross-host refresh use exactly the same durable fields. */
  private parseTask(dir: string, j: Record<string, unknown>): Task | undefined {
    const name = path.basename(dir);
    if (j.owner !== this.owner) return undefined;
    const started = typeof j.started === 'number' ? j.started : 0;
    const launched = typeof j.launched === 'number' ? j.launched : j.launched === null || j.status === 'queued' ? null : undefined;
    const status = (['queued', 'running', 'done', 'failed', 'cancelled'] as const).includes(j.status as Status) ? (j.status as Status) : 'failed';
    if (status === 'queued' || status === 'running') {
      if (typeof j.repo !== 'string' || typeof j.base !== 'string' || typeof j.worktree !== 'string' || typeof j.minutes !== 'number') return undefined;
    }
    const t: Task = {
      id: typeof j.id === 'string' ? j.id : name,
      owner: this.owner,
      worker: typeof j.worker === 'string' ? j.worker : '?',
      task: typeof j.task === 'string' ? j.task : '',
      context: typeof j.context === 'string' ? j.context : undefined,
      team: j.team === true,
      teamMembers: typeof j.teamMembers === 'number' ? j.teamMembers : undefined,
      codexHome: typeof j.codexHome === 'string' ? j.codexHome : undefined,
      codexThreadId: typeof j.codexThreadId === 'string' ? j.codexThreadId : undefined,
      codexTeamUsage: j.codexTeamUsage && typeof j.codexTeamUsage === 'object' &&
        typeof (j.codexTeamUsage as CodexTeamUsage).inTok === 'number' && typeof (j.codexTeamUsage as CodexTeamUsage).outTok === 'number' &&
        typeof (j.codexTeamUsage as CodexTeamUsage).members === 'number' ? j.codexTeamUsage as CodexTeamUsage : undefined,
      after: typeof j.after === 'string' ? j.after : Array.isArray(j.after) ? j.after.filter((x): x is string => typeof x === 'string') : undefined,
      resolves: Array.isArray(j.resolves) ? j.resolves.filter((x): x is string => typeof x === 'string') : undefined,
      planId: typeof j.planId === 'string' ? j.planId : undefined,
      planKey: typeof j.planKey === 'string' ? j.planKey : undefined,
      planKind: j.planKind === 'step' || j.planKind === 'integration' || j.planKind === 'checks' || j.planKind === 'review' ? j.planKind : undefined,
      overlay: typeof j.overlay === 'string' ? j.overlay : undefined,
      conflictNote: typeof j.conflictNote === 'string' ? j.conflictNote : undefined,
      conflictedFiles: Array.isArray(j.conflictedFiles) ? j.conflictedFiles.filter((x): x is string => typeof x === 'string') : undefined,
      result: typeof j.result === 'string' ? j.result : undefined,
      status,
      dir, repo: typeof j.repo === 'string' ? j.repo : '',
      base: typeof j.base === 'string' ? j.base : '',
      worktree: typeof j.worktree === 'string' ? j.worktree : '',
      started: started || Date.now(),
      launched,
      ended: typeof j.ended === 'number' ? j.ended : undefined,
      deliveredAt: typeof j.deliveredAt === 'number' ? j.deliveredAt : undefined,
      pid: typeof j.pid === 'number' ? j.pid : undefined,
      supervisor: typeof j.supervisor === 'number' ? j.supervisor : undefined,
      supervisorStarted: typeof j.supervisorStarted === 'number' ? j.supervisorStarted : undefined,
      turns: typeof j.turns === 'number' ? j.turns : 0,
      toolUses: typeof j.toolUses === 'number' ? j.toolUses : 0,
      lastAction: typeof j.lastAction === 'string' ? j.lastAction : undefined,
      report: typeof j.report === 'string' ? j.report : undefined,
      error: typeof j.error === 'string' ? j.error : undefined,
      runnerError: typeof j.runnerError === 'string' ? j.runnerError : undefined,
      quota: j.quota && typeof j.quota === 'object' && typeof (j.quota as Task['quota'])?.message === 'string' &&
        typeof (j.quota as Task['quota'])?.at === 'number' ? j.quota as Task['quota'] : undefined,
      handedOffTo: typeof j.handedOffTo === 'string' ? j.handedOffTo : undefined,
      handedOffFrom: typeof j.handedOffFrom === 'string' ? j.handedOffFrom : undefined,
      lineReason: ['checks', 'review', 'resolve', 'integration'].includes(String(j.lineReason)) ? j.lineReason as LineReason : j.handedOffFrom ? 'quota' : undefined,
      briefingDraft: j.briefingDraft === true,
      skipChecks: j.skipChecks === true,
      skipReview: j.skipReview === true,
      checkConfig: j.checkConfig && typeof (j.checkConfig as CheckConfig).command === 'string' ? j.checkConfig as CheckConfig : undefined,
      phase: j.phase === 'checking' || j.phase === 'reviewing' ? j.phase : undefined,
      checks: j.checks && typeof (j.checks as CheckResult).command === 'string' && typeof (j.checks as CheckResult).passed === 'boolean' ? j.checks as CheckResult : undefined,
      visualInputs: Array.isArray(j.visualInputs) ? j.visualInputs.filter((x): x is string => typeof x === 'string') : undefined,
      review: j.review && ['on', 'hold', 'fix'].includes((j.review as TaskReview).mode) && typeof (j.review as TaskReview).ms === 'number' && typeof (j.review as TaskReview).at === 'number' ? j.review as TaskReview : undefined,
      reviewParts: typeof j.reviewParts === 'number' ? j.reviewParts : undefined,
      reviewRounds: Array.isArray(j.reviewRounds) ? j.reviewRounds as ReviewRound[] : undefined,
      afterReview: j.afterReview === true || undefined,
      fixReason: j.fixReason === 'review' ? 'review' : undefined,
      checkFixPending: j.checkFixPending === true,
      tried: Array.isArray(j.tried) ? j.tried.filter((x): x is string => typeof x === 'string') : undefined,
      handoffNote: typeof j.handoffNote === 'string' ? j.handoffNote : undefined,
      costUsd: typeof j.costUsd === 'number' ? j.costUsd : undefined,
      inTok: typeof j.inTok === 'number' ? j.inTok : undefined,
      outTok: typeof j.outTok === 'number' ? j.outTok : undefined,
      patchFile: typeof j.patchFile === 'string' ? j.patchFile : undefined,
      stat: typeof j.stat === 'string' ? j.stat : undefined,
      files: Array.isArray(j.files) ? j.files.filter((x): x is string => typeof x === 'string') : undefined,
      written: new Set(Array.isArray(j.written) ? j.written.filter((x): x is string => typeof x === 'string') : []),
      sideEffects: Array.isArray(j.sideEffects) ? j.sideEffects.filter((x): x is string => typeof x === 'string') : undefined,
      links: Array.isArray(j.links) ? j.links.filter((x): x is string => typeof x === 'string') : undefined,
      snapshotNote: typeof j.snapshotNote === 'string' ? j.snapshotNote : undefined,
      minutes: typeof j.minutes === 'number' ? j.minutes : TASK_LIMITS.minutes.default,
      maxTurns: typeof j.maxTurns === 'number' ? j.maxTurns : TASK_LIMITS.turns.default,
      lastText: typeof j.lastText === 'string' ? j.lastText : undefined,
      lastOutput: typeof j.lastOutput === 'number' ? j.lastOutput : undefined,
      cancelling: j.cancelling === true,
      runner: typeof j.runner === 'string' && (['claude', 'codex', 'google'] as const).includes(j.runner as 'claude' | 'codex' | 'google') ? (j.runner as Task['runner']) : undefined,
      model: typeof j.model === 'string' ? j.model : undefined,
      google: j.google && typeof j.google === 'object' && (j.google as { ctx?: AgyContext }).ctx
        ? j.google as Task['google']
        : undefined,
      agyHome: typeof j.agyHome === 'string' ? j.agyHome : undefined,
      conversationId: typeof j.conversationId === 'string' ? j.conversationId : undefined,
      memberConversationIds: Array.isArray(j.memberConversationIds) ? j.memberConversationIds.filter((x): x is string => typeof x === 'string') : undefined,
      swarmAllowed: Array.isArray(j.swarmAllowed) ? j.swarmAllowed.filter((x): x is string => typeof x === 'string') : undefined,
      swarmMembers: stringRecord(j.swarmMembers), swarmScopes: stringRecord(j.swarmScopes),
      googleScope: typeof j.googleScope === 'string' ? j.googleScope : undefined,
      offModel: Array.isArray(j.offModel) ? j.offModel.filter((x) => x && typeof x.name === 'string' && typeof x.model === 'string' && typeof x.at === 'number') : undefined,
      offModelWarned: j.offModelWarned === true,
      denied: Array.isArray(j.denied) ? (j.denied as AgyDenied[]) : undefined,
      continuations: typeof j.continuations === 'number' ? j.continuations : 0,
      refusedActions: Array.isArray(j.refusedActions) ? j.refusedActions as AgyDenied[] : undefined,
      outsideWrites: Array.isArray(j.outsideWrites) ? j.outsideWrites.filter((x): x is string => typeof x === 'string') : undefined,
      googleText: new Map(),
      role: typeof j.role === 'string' ? j.role : undefined,
      effort: typeof j.effort === 'string' ? (j.effort as Effort) : undefined,
      explicitEffort: typeof j.explicitEffort === 'string' ? (j.explicitEffort as Effort) : undefined,
      applied: j.applied === true,
      briefing: this.readBriefingSummary(j.briefing),
      recorded: j.recorded === true,
      waitUntil: typeof j.waitUntil === 'number' ? j.waitUntil : undefined,
      waitReason: typeof j.waitReason === 'string' ? j.waitReason : undefined,
      resetWaits: typeof j.resetWaits === 'number' ? j.resetWaits : undefined,
      routeWorker: typeof j.routeWorker === 'string' ? j.routeWorker : undefined,
      resetRoutePending: j.resetRoutePending === true,
      outcomePending: j.outcomePending === true,
      waiters: [],
    };
    return t;
  }

  /** Loads this window's not-too-old tasks from disk, so wait/apply/list see them at once. */
  private restore(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.root());
    } catch {
      return;
    }
    const keep = this.neededByQueued();
    for (const name of names) {
      const dir = path.join(this.root(), name);
      const j = this.readState(dir);
      if (!j) continue;
      // Another window's task, an unknown shape or a task older than KEEP_DAYS: not ours to load.
      if (j.owner !== this.owner) continue;
      const t = this.parseTask(dir, j);
      if (!t) continue;
      if (Date.now() - (t.launched ?? (typeof j.started === 'number' ? j.started : 0)) > KEEP_DAYS * 86_400_000 && t.status !== 'queued' && !keep.has(name)) continue;
      t.savedJson = JSON.stringify(this.stateOf(t));
      this.tasks.set(t.id, t);
    }
    for (const t of this.tasks.values()) {
      if (this.taskBusy(t) || this.cancelRequestedAt(t) !== undefined) this.watchTask(t);
      if (!this.watchedTasks.has(t.id)) t.handoffPending = t.checkFixPending;
    }
    // start() saves the successor before its predecessor's link. Repair that small restart gap.
    for (const t of this.tasks.values()) {
      const pred = t.handedOffFrom ? this.tasks.get(t.handedOffFrom) : undefined;
      if (pred) this.linkSuccessor(pred);
    }
  }

  /**
   * Brings the restored tasks in step with reality. Finished ones just need
   * their patch checked; queued ones can start now; a running one belongs to
   * another live host (left alone), or is taken over: its log is replayed to
   * rebuild the live counters, then it is watched again — or, if the run has
   * already ended, its result is collected from the worktree it left behind.
   */
  private async reconcileRestored(): Promise<void> {
    for (const t of [...this.tasks.values()]) {
      try {
        if (t.base) await retainCommit(t.repo, `refs/cppo/tasks/${t.id}/base`, t.base);
        if (t.result) await retainCommit(t.repo, `refs/cppo/tasks/${t.id}/result`, t.result);
      } catch (err) { log(`agent task ${t.id}: retaining saved commits failed — ${err}`); }
      // Task state survives a host restart; restore its still-live plan block as well.
      if (t.quota?.until && t.quota.until > Date.now()) await this.quota?.exhausted(t.worker, t.quota.until, t.quota.message, t.quota.scopes);
      if (this.watchedTasks.has(t.id)) continue;
      if (this.otherSupervisor(t) && this.taskBusy(t)) this.watchTask(t);
      else await this.adoptRestored(t);
    }
    await this.promote();
  }

  /** The same recovery path is used at startup and after a watched supervisor dies. */
  private async adoptRestored(t: Task): Promise<void> {
    if (this.disposed) return;
    t.handoffPending = t.checkFixPending;
    if (this.honourCancelRequest(t) && t.status !== 'running') return;
    if (t.phase === 'checking' || t.phase === 'reviewing' || t.checkFixPending) {
      // A previous check may still be alive, including its children. Stop it before removing its checkout.
      if (t.pid) killSession(t.pid, 'SIGKILL');
      t.pid = undefined;
      t.supervisor = process.pid;
      t.supervisorStarted = this.hostStarted;
      if (t.phase === 'reviewing') void this.runReview(t, t.review?.mode ?? 'on').catch((err) => log(`agent task ${t.id}: review recovery failed — ${err}`));
      else if (t.phase === 'checking') void this.runChecks(t).catch((err) => log(`agent task ${t.id}: checks recovery failed — ${err}`));
      else if (t.fixReason === 'review') void this.completeReview(t);
      else void this.completeChecks(t);
      return;
    }
    if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') {
      if (t.outcomePending) {
        t.supervisor = process.pid;
        t.supervisorStarted = this.hostStarted;
        void this.completeRun(t).catch((err) => log(`agent task ${t.id}: finish recovery failed — ${err}`));
        return;
      }
      this.recordFinal(t);
      if (t.patchFile && !fs.existsSync(t.patchFile)) {
        t.patchFile = undefined;
        t.result = t.base || t.result;
        this.save(t);
      }
      return;
    }
    if (t.status === 'queued') {
      t.supervisor = process.pid;
      t.supervisorStarted = this.hostStarted;
      this.save(t);
      if (t.waitUntil) this.armReset(t);
      return; // promote() starts it
    }
    if (!t.pid || !fs.existsSync(t.worktree)) {
      // A task from before runs survived restarts: its worktree went with the old host.
      t.status = t.cancelling ? 'cancelled' : 'failed';
      t.error ??= 'its worktree is gone — the extension host stopped before agent tasks survived restarts';
      t.ended = Date.now();
      this.save(t);
      this.recordFinal(t);
      log(`agent task ${t.id}: not re-attached — ${t.error}`);
      return;
    }
    t.supervisor = process.pid;
    t.supervisorStarted = this.hostStarted;
    const offset = this.replay(t);
    try {
      t.tail = { fd: fs.openSync(path.join(t.dir, 'log.jsonl'), 'r'), offset, buf: '' };
    } catch {
      t.tail = { fd: -1, offset, buf: '' }; // no log yet; pump tolerates it
    }
    if (sessionPids(t.pid).length > 0) {
      // Still running: re-arm its limits for the time that is left.
      log(`agent task ${t.id}: re-attached after a restart — running, ${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'} so far`);
      try {
        t.lastOutput = fs.statSync(path.join(t.dir, 'log.jsonl')).mtimeMs; // idle counts from the log, not the restart
      } catch {
        /* no log yet */
      }
      if (!(t.runner === 'google' && t.team && t.googleResult)) this.armWatchers(t, (t.launched ?? t.started) + t.minutes * 60_000 - Date.now());
      this.watch(t);
      this.stopGoogleAfterResult(t);
      // The old host may have exited between saving a proactive stop and killing its runner.
      if (t.quota?.proactive) this.kill(t);
    } else {
      log(`agent task ${t.id}: re-attached after a restart — it finished while the window was away`);
      void this.endRun(t, null);
    }
    this.save(t);
  }

  /**
   * Feeds the whole saved log through the event handlers (render and kill held
   * back) so turns, tool uses, written files, the report and tokens are right
   * again, and returns the log's size in bytes — the tailer starts there.
   */
  private replay(t: Task): number {
    let text = '';
    try {
      text = fs.readFileSync(path.join(t.dir, 'log.jsonl'), 'utf-8');
    } catch {
      /* no log yet */
    }
    this.replaying++;
    try {
      if (t.runner === 'google') {
        t.turns = 0;
        t.toolUses = 0;
        t.continuations = 0;
        t.refusedActions = [];
        t.outsideWrites = [];
        this.resetGoogleSegment(t);
      } else if (t.runner === 'codex') {
        // Replay rebuilds the lead's additive turn usage; don't add it to the saved totals again.
        t.turns = 0;
        t.toolUses = 0;
        t.inTok = undefined;
        t.outTok = undefined;
        t.sawResult = false;
      }
      for (const line of text.split('\n')) {
        if (line.trim()) this.onLine(t, line);
      }
      if (t.killPending && t.pid && sessionPids(t.pid).length > 0) {
        t.killPending = undefined;
        this.kill(t); // the run passed a limit while no host was watching
      } else {
        t.killPending = undefined;
      }
    } finally {
      this.replaying--;
    }
    return Buffer.byteLength(text, 'utf-8');
  }

  /**
   * Tasks a queued task still builds on (its `after` and `handedOffFrom`, transitively): a task
   * waiting for a weekly reset needs its finished predecessor's result and line beyond KEEP_DAYS.
   */
  private neededByQueued(): Set<string> {
    const states = new Map<string, Record<string, unknown>>();
    try {
      for (const name of fs.readdirSync(this.root())) {
        const j = this.readState(path.join(this.root(), name));
        if (j) states.set(name, j);
      }
    } catch { /* nothing yet */ }
    const keep = new Set<string>();
    const visit = (id: unknown) => {
      if (Array.isArray(id)) { id.forEach(visit); return; }
      if (typeof id !== 'string' || keep.has(id) || !states.has(id)) return;
      keep.add(id);
      const j = states.get(id)!;
      visit(j.after);
      visit(j.handedOffFrom);
      visit(j.resolves);
    };
    for (const j of states.values()) if (j.status === 'queued' || j.status === 'running') { visit(j.after); visit(j.handedOffFrom); visit(j.resolves); }
    for (const p of this.plans.values()) for (const id of p.taskIds) visit(id);
    // Other windows' plans protect their task records too.
    try {
      for (const name of fs.readdirSync(path.join(this.root(), 'plans'))) {
        try {
          const p = JSON.parse(fs.readFileSync(path.join(this.root(), 'plans', name), 'utf8')) as Plan;
          for (const id of p.taskIds ?? []) visit(id);
        } catch { /* unrelated file */ }
      }
    } catch { /* no plans */ }
    return keep;
  }

  /** Old task folders go, except queued tasks and the tasks they build on (dependents of weekly reset waits). */
  private async prune(): Promise<void> {
    try {
      const plans = new Map([...this.savedPlans(), ...this.plans.values()].map((p) => [p.id, p]));
      const states = new Map<string, Record<string, unknown>>();
      for (const name of fs.readdirSync(this.root())) {
        const j = this.readState(path.join(this.root(), name));
        if (j) states.set(name, j);
      }
      for (const t of this.tasks.values()) states.set(t.id, this.stateOf(t));
      for (const p of plans.values()) {
        const ids = new Set([...p.taskIds, ...[...states].filter(([, j]) => j.planId === p.id).map(([id]) => id)]);
        const busy = [...ids].some((id) => { const j = states.get(id); return j?.status === 'running' || j?.status === 'queued' || j?.outcomePending || j?.checkFixPending; });
        if (!this.planFinished(p) || busy || Date.now() - (p.ended ?? p.started) <= KEEP_DAYS * 86_400_000) continue;
        const depends = (id: string, seen = new Set<string>()): boolean => {
          if (id === p.id || ids.has(id)) return true;
          if (seen.has(id)) return false;
          seen.add(id);
          const j = states.get(id);
          if (!j) return false;
          return [j.after, j.handedOffFrom, j.resolves].flatMap((value) => typeof value === 'string' ? [value] : Array.isArray(value) ? value : [])
            .some((key) => typeof key === 'string' && depends(key, seen));
        };
        // Another window's queued work can still need this plan's records.
        const external = [...states].some(([id, j]) => !ids.has(id) && (j.status === 'queued' || j.status === 'running') && depends(id)) ||
          [...plans.values()].some((other) => other.id !== p.id && other.taskIds.some((id) => ids.has(id)));
        if (external) continue;
        for (const id of ids) {
          const t = this.tasks.get(id);
          if (t && (t.status === 'running' || t.status === 'queued')) continue;
          await this.pruneTaskRecord(p.repo, id);
        }
        await this.removeRecordWorktrees(p.repo, this.planDir(p));
        try { await deleteRefs(p.repo, `refs/cppo/plans/${p.id}`); }
        catch (err) { log(`agent plan ${p.id}: pruning refs failed — ${err}`); }
        fs.rmSync(this.planFile(p.id), { force: true });
        fs.rmSync(this.planDir(p), { recursive: true, force: true });
        this.plans.delete(p.id);
      }
      const keep = this.neededByQueued();
      for (const name of fs.readdirSync(this.root())) {
        if (name === 'plans' || name === 'hosts' || name === 'reviews') continue;
        const dir = path.join(this.root(), name);
        const j = this.readState(dir);
        const ageFrom = typeof j?.launched === 'number' ? j.launched : fs.statSync(dir).mtimeMs;
        if (Date.now() - ageFrom > KEEP_DAYS * 86_400_000) {
          // A worktree the old dispose() would have removed: take it out of the
          // user's repo before the task dir that names it disappears.
          if (j?.status === 'queued' || j?.status === 'running' || keep.has(name)) continue;
          const repo = typeof j?.repo === 'string' ? j.repo : undefined;
          if (repo) await this.pruneTaskRecord(repo, name);
          else fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    } catch {
      /* nothing yet */
    }
  }

  private async removeRecordWorktrees(repo: string, dir: string): Promise<void> {
    for (const worktree of [path.join(dir, 'worktree'), path.join(dir, 'check')]) {
      if (!fs.existsSync(worktree)) continue;
      try { await git(repo, ['worktree', 'remove', '--force', worktree], undefined, { timeoutMs: 60_000 }); }
      catch (err) { log(`agent tasks: removing old worktree failed — ${err}`); }
    }
  }

  private async pruneTaskRecord(repo: string, id: string): Promise<void> {
    const dir = path.join(this.root(), id);
    await this.removeRecordWorktrees(repo, dir);
    try { await deleteRefs(repo, `refs/cppo/tasks/${id}`); }
    catch (err) { log(`agent task ${id}: pruning refs failed — ${err}`); }
    fs.rmSync(dir, { recursive: true, force: true });
    this.tasks.delete(id);
  }

  private render(): void {
    if (!this.disposed) this.advancePlans();
    if (this.replaying > 0) return; // a replayed log paints no intermediate states
    // Internal setup results are handled by the draft dialog, including failures and cancellations.
    for (const t of this.tasks.values()) {
      if (t.briefingDraft && !t.applied && this.terminal(t.id)) this.markApplied(this.continuationLine(t));
    }
    this.onDidChange.fire();
  }

  /**
   * For the account's hover card: how many tasks are active, and a line per
   * recent task (newest first) — worker, state, progress, and what it changed.
   */
  summary(max = 5): { active: number; lines: string[] } {
    const md = (s: string) => s.replace(/[\\`*_[\]<>|]/g, (c) => `\\${c}`);
    const all = [...this.tasks.values()].sort((a, b) => b.started - a.started);
    const active = all.filter((t) => t.status === 'running' || t.status === 'queued').length;
    const lines = all.slice(0, max).map((t) => {
      const name = `[${md(t.worker.split('/').pop() ?? t.worker)}](command:cppo.showAgentTaskTranscript?${encodeURIComponent(JSON.stringify([t.id]))} "Open its transcript")`;
      const what = md(t.task.length > 70 ? `${t.task.slice(0, 70)}…` : t.task) + md(this.handoffLabel(t));
      const secs = Math.round(((t.ended ?? Date.now()) - (t.launched ?? t.started)) / 1000);
      const time = secs < 120 ? `${secs} s` : `${Math.round(secs / 60)} min`;
      switch (t.status) {
        case 'queued':
          return `$(clock) **${name}** · ${this.waiting(t) || 'queued'}${t.after ? ` after ${t.after}` : ''} — ${what}`;
        case 'running':
          return `$(sync~spin) **${name}** · ${t.phase ? `${t.phase} · ` : ''}${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'} · ${time}${t.lastAction ? ` · \`${t.lastAction.slice(0, 60).replace(/`/g, "'")}\`` : ''} — ${what}`;
        case 'done':
          return `$(check) **${name}** · done in ${time} · ${t.files?.length ?? 0} file${t.files?.length === 1 ? '' : 's'} changed${t.applied ? ' · **applied**' : t.files?.length ? ' · not applied' : ''} — ${what}`;
        default:
          return t.result && t.files?.length
            ? `$(debug-pause) **${name}** · ${md(t.error ?? t.status)} · ${t.files.length} file${t.files.length === 1 ? '' : 's'} changed${t.applied ? ' · **applied**' : ' · not applied'} — ${what}`
            : `$(error) **${name}** · ${t.status}${t.error ? `: ${md(t.error.slice(0, 80))}` : ''} — ${what}`;
      }
    });
    if (all.length > max) lines.push(`_…and ${all.length - max} earlier_`);
    const plans = this.plansList();
    lines.unshift(...plans.slice(0, max).map((p) => `[Plan ${md(p.title)}](command:cppo.showAgentTaskTranscript?${encodeURIComponent(JSON.stringify([p.id]))}) · ${p.done}/${p.total} steps · ${p.status}${p.applied ? ' · applied' : ''}`));
    return { active: active + plans.filter((p) => !['done', 'failed', 'cancelled'].includes(p.status)).length, lines };
  }

  /** This window's tasks, newest first (the transcript pickers). */
  list(): Array<{ id: string; worker: string; status: Status; task: string; started: number; files: number; applied: boolean; team: boolean; waitUntil?: number; waitReason?: string }> {
    return [...this.tasks.values()]
      .sort((a, b) => b.started - a.started)
      .map((t) => ({ id: t.id, worker: t.worker, status: t.status, waitUntil: t.waitUntil, waitReason: t.waitReason, task: t.task, started: t.started, files: t.files?.length ?? 0, applied: Boolean(t.applied), team: Boolean(t.team) }));
  }

  /** Only the task identified by its consulting connection may supply image files. */
  consultImageScope(id: string): { root: string; allowedRoots: string[] } | undefined {
    const t = this.tasks.get(id);
    return t?.status === 'running' ? { root: t.worktree, allowedRoots: [t.worktree, t.dir, ...this.visualInputRoots(t)] } : undefined;
  }

  /** Fix workers may inspect only the durable visual artifacts of their own task line/plan. */
  private visualInputRoots(t: Task): string[] {
    const checks = this.chain(t).map((part) => part.checks);
    if (t.planId) checks.push(this.plans.get(t.planId)?.checks);
    return [...new Set([...this.chain(t).flatMap((part) => part.visualInputs ?? []),
      ...checks.flatMap((check) => check?.visualOut && fs.existsSync(check.visualOut) ? [path.dirname(check.visualOut)] : [])])]
      .filter((dir) => fs.existsSync(dir));
  }

  /**
   * list_tasks: this window's tasks on at most 30 lines — running/queued first
   * (oldest first), then finished newest first — so a lead that lost track of
   * its tasks (a host restart, a reset of its context) finds them again.
   */
  listText(filter?: string): string {
    const all = [...this.tasks.values()].sort((a, b) => a.started - b.started);
    const rows = [
      ...all.filter((t) => t.status === 'running' || t.status === 'queued'),
      ...all.filter((t) => t.status !== 'running' && t.status !== 'queued').sort((a, b) => b.started - a.started),
    ]
      .filter((t) => !filter || t.status === filter)
      .slice(0, 30)
      .map((t) => {
        const steps = t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns';
        const ago = Math.max(0, Math.round((Date.now() - (t.launched ?? t.started)) / 60_000));
        const ended = t.status !== 'running' && t.status !== 'queued';
        const applied = ended && t.files?.length ? (t.applied ? ' · applied' : ' · not applied') : '';
        return `${t.id} · ${t.worker}${t.team ? ' · team' : ''} · ${this.pendingOutcome(t) ? 'running' : this.waiting(t) || t.status}${t.phase ? ` · ${t.phase}` : ''}${this.handoffLabel(t)}${this.managedBy(t.id)} · started ${ago} min ago · ${t.turns} ${steps} · ${t.files?.length ?? 0} files${applied} — "${t.task.slice(0, 80).replace(/\s+/g, ' ')}"`;
      });
    if (!rows.length && !this.plans.size) return filter ? `No ${filter} tasks in this window.` : 'No tasks in this window yet — start_task begins one.';
    const plans = this.plansList().map((p) => `${p.id} · ${p.title} · ${p.done}/${p.total} steps · ${p.status}${this.managedBy(p.id)}${p.applied ? ' · applied' : ''}`);
    return [...plans, ...rows].join('\n') + '\n(running: call wait_task; finished and not applied: review with wait_task, then apply_task_changes)';
  }

  /** A task's run as a readable Markdown transcript, from its log; undefined for an unknown task. */
  transcript(id: string): string | undefined {
    const p = this.plans.get(id);
    if (p) return this.planTranscript(p);
    const t = this.tasks.get(id);
    if (!t) return undefined;
    const secs = Math.round(((t.ended ?? Date.now()) - (t.launched ?? t.started)) / 1000);
    const out: string[] = [
      `# Agent task ${t.id} · ${t.worker}`,
      [
        `**Status:** ${this.pendingOutcome(t) ? 'running' : this.waiting(t) || t.status}${t.phase ? ` · ${t.phase}` : ''}${t.applied ? ' (applied)' : ''}`,
        `**Started:** ${new Date(t.launched ?? t.started).toLocaleString()} · ${secs < 120 ? `${secs} s` : `${Math.round(secs / 60)} min`}`,
        t.model ? `**Run by:** ${t.runner === 'google' ? 'Google AI (Antigravity, edit-only)' : t.runner === 'codex' ? 'Codex' : 'Claude Code'} on ${t.model}${t.effort ? `, effort ${t.effort}` : ''}${t.role ? ` · role ${t.role}` : ''}${t.team ? ' · team' : ''}` : '',
        `**Limits:** ${t.minutes} min, ${t.maxTurns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'}`,
        `**${t.runner === 'codex' || t.runner === 'google' ? 'Steps' : 'Turns'}:** ${t.turns} · **tool uses:** ${t.toolUses}${t.inTok !== undefined ? ` · **tokens:** ${t.inTok.toLocaleString('en-US')} in / ${(t.outTok ?? 0).toLocaleString('en-US')} out` : ''}`,
        t.after ? `**Built on:** ${t.after}` : '',
        t.error ? `**Error:** ${t.error}` : '',
      ].filter(Boolean).join('  \n'),
      '## Task',
      fence(t.task),
      t.context ? details('Context', fence(t.context)) : '',
      t.snapshotNote ? `_${t.snapshotNote}_` : '',
      ...this.briefingTranscript(t),
      '## Run',
    ];
    let log = '';
    try {
      log = fs.readFileSync(path.join(t.dir, 'log.jsonl'), 'utf-8');
    } catch {
      out.push(t.status === 'queued' ? '_Not started yet._' : '_No log._');
    }
    const other: string[] = [];
    const events = jsonLines<ClaudeTranscriptEvent>(log);
    const members = t.runner === 'google' ? googleMembers(t, events as unknown as AgyEvent[])
      : t.runner === 'codex' ? codexMembers(t, events as CodexEvent[])
        : claudeMembers(events);
    const googleText = new Map<number, string>();
    const completedItems = new Set((events as CodexEvent[]).filter((ev) => ev.type === 'item.completed').map((ev) => ev.item?.id));
    for (const line of log.split('\n')) {
      if (!line.trim()) continue;
      let ev: ClaudeTranscriptEvent;
      try {
        ev = JSON.parse(line);
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      } catch {
        other.push(line);
        continue;
      }
      if (t.runner === 'google') {
        out.push(...googleTranscript(ev as unknown as AgyEvent, googleText, members, t.swarmAllowed));
      } else if (t.runner === 'codex') {
        const codex = ev as CodexEvent;
        if (codex.type !== 'item.started' || (codex.item?.id && !completedItems.has(codex.item.id))) out.push(...codexTranscript(codex, members));
      } else {
        const member = ev.parent_tool_use_id && (ev.type === 'assistant' || ev.type === 'user') ? members.get(ev.parent_tool_use_id) : undefined;
        (member?.blocks ?? out).push(...claudeTranscript(ev, members));
      }
    }
    if (other.length) out.push(details('Other output', fence(clip(other.join('\n'), 3000))));
    out.push(...teamTranscript(members));
    if (t.report) out.push('## Report', t.report.trim());
    if (t.phase === 'checking' || t.checks) out.push('## Checks',
      fence(t.checks?.command ?? t.checkConfig?.command ?? '', 'sh'),
      t.phase === 'checking' ? '_Checking…_' : this.checkSummary(t),
      t.checks ? `Duration: ${Math.round(t.checks.ms / 1000)} s · fix round ${t.checks.round}` : '',
      t.checks?.tail ? details('Output (last part)', fence(t.checks.tail)) : '');
    if (t.checks?.visual) out.push(visualCheckReport(t.checks.visual));
    const reviewed = t.review ? t : this.latest(t);
    if (reviewed.phase === 'reviewing' || reviewed.review) out.push('## Cross-review',
      reviewed.phase === 'reviewing' ? '_Reviewing…_' : this.reviewReport(reviewed),
      reviewed.phase !== 'reviewing' && reviewed.review ? `Duration: ${Math.round(reviewed.review.ms / 1000)} s` : '');
    if (t.stat) out.push('## Changes', fence(t.stat), t.patchFile ? `Patch: \`${t.patchFile}\`` : '');
    if (t.sideEffects?.length) out.push(`_Left out as side effects of commands: ${t.sideEffects.slice(0, 20).join(', ')}${t.sideEffects.length > 20 ? ', …' : ''}_`);
    if (t.status === 'running') out.push('---', '_Still running — this view updates as it goes._');
    return out.filter(Boolean).join('\n\n') + '\n';
  }

  private readBriefingSummary(value: unknown): BriefingSummary | undefined {
    const b = value as BriefingSummary | undefined;
    return b && Number.isFinite(b.bytes) && Array.isArray(b.parts) &&
      b.parts.every((p) => p && typeof p.name === 'string' && Number.isFinite(p.bytes)) ? b : undefined;
  }

  private briefingTranscript(t: Task): string[] {
    if (!t.briefing) return [];
    let text = '';
    try { text = fs.readFileSync(path.join(t.dir, 'briefing.md'), 'utf8'); } catch { /* Metadata still shows what was sent. */ }
    return ['## Briefing', details(`${(t.briefing.bytes / 1024).toFixed(1)} KB of project background`,
      t.briefing.parts.map((p) => `- ${p.name}: ${p.bytes} bytes`).join('\n') + '\n\n' + fence(clipBriefing(text, 4 * 1024)))];
  }

  /** Also called at launch: queued tasks and every continuation pick up the latest working-tree notes. */
  private prepareBriefing(t: Task, local: (s: string) => string = (s) => s): string {
    const file = path.join(t.dir, 'briefing.md');
    try {
      const built = projectBriefing(t.repo, t.runner, {
        checks: t.skipChecks ? '' : t.checkConfig?.command,
        // Before the first save, the new record isn't on disk yet; seed with its predecessor.
        excludeTaskId: t.handedOffFrom ?? (typeof t.after === 'string' ? t.after : undefined) ?? t.id,
      });
      if (!built.text) {
        if (t.briefing) fs.rmSync(file, { force: true });
        t.briefing = undefined;
        return '';
      }
      // The saved copy and its recorded size are what the worker is sent, worktree paths included.
      const text = local(built.text);
      fs.writeFileSync(file, text, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      t.briefing = briefingSummary({ ...built, text });
      return text;
    } catch (e) {
      // Background only: a briefing that can't be built never stops the task.
      log(`briefing for task ${t.id} skipped: ${e instanceof Error ? e.message : String(e)}`);
      try { fs.rmSync(file, { force: true }); } catch {}
      t.briefing = undefined;
      return '';
    }
  }

  /** One snapshot at a time per repository: three tasks at once must not triple the work. */
  private readonly snapshotLocks = new Map<string, Promise<unknown>>();

  private readonly setupChecks = new Set<ChildProcess>();

  setupHints(id: string): string[] {
    const task = this.tasks.get(id);
    return task ? projectSetupHints(task.repo) : [];
  }

  /** Setup trials use the same snapshot, cache and runner as finished task results. */
  async tryProjectChecks(repo: string, command: string, token: vscode.CancellationToken): Promise<CheckResult & { snapshotNote?: string }> {
    if (!vscode.workspace.isTrusted) throw new Error('Project checks are unavailable in Restricted Mode.');
    const root = path.join(workingRoot(), 'project-setup');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(root, 'checks-'));
    const id = path.basename(dir);
    const ref = `refs/cppo/setup/${id}`;
    let child: ChildProcess | undefined;
    const cancelled = () => token.isCancellationRequested || this.disposed;
    const stop = () => { if (child?.pid) killSession(child.pid, 'SIGKILL'); };
    const cancellation = token.onCancellationRequested(stop);
    const started = Date.now();
    try {
      if (cancelled()) throw new Error('Project checks cancelled.');
      const snapshot = await this.snapshot(repo, dir, [], `${ref}/base`);
      const result = await runTaskChecks({
        id, repo, result: snapshot.commit, dir, command, round: 0,
        cacheRoot: path.join(workingRoot(), 'check-cache'),
        timeoutMs: this.checkSettings(repo).minutes * 60_000, cancelled,
        onSpawn: (spawned) => {
          child = spawned;
          this.setupChecks.add(spawned);
          if (cancelled()) stop();
        },
      });
      return { ...result, snapshotNote: snapshot.note };
    } catch (err) {
      return { command, passed: false, exitCode: null, timedOut: false, ms: Date.now() - started,
        tail: (err as Error).message, error: (err as Error).message, round: 0 };
    } finally {
      cancellation.dispose();
      if (child) this.setupChecks.delete(child);
      try {
        await this.removeRecordWorktrees(repo, dir);
        await deleteRefs(repo, ref);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err) { log(`project setup: check cleanup failed — ${(err as Error).message}`); }
    }
  }

  /**
   * HEAD + uncommitted changes, without touching the user's index: tracked
   * changes (except LFS-managed files) and untracked files within the budgets
   * above (.gitignore respected). Returns the commit and a note of what was left
   * out.
   */
  private async snapshot(repo: string, dir: string, include: string[], ref = `refs/cppo/tasks/${path.basename(dir)}/base`): Promise<{ commit: string; note?: string; copied?: string }> {
    const prev = this.snapshotLocks.get(repo) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.snapshotNow(repo, dir, include, ref));
    this.snapshotLocks.set(repo, run);
    try {
      return await run;
    } finally {
      if (this.snapshotLocks.get(repo) === run) this.snapshotLocks.delete(repo);
    }
  }

  private async snapshotNow(repo: string, dir: string, include: string[], ref = `refs/cppo/tasks/${path.basename(dir)}/base`): Promise<{ commit: string; note?: string; copied?: string }> {
    const T = { timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS };
    const head = (await git(repo, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
    if (!head) throw new Error('The repository has no commits yet — agent tasks start from one.');
    // Every worktree is a full checkout of HEAD (LFS files stay pointers): refuse a huge one.
    const sizes = await git(repo, ['ls-tree', '-r', '-l', '-z', 'HEAD'], undefined, T);
    let checkout = 0;
    for (const entry of sizes.split('\0')) {
      const n = Number(entry.split(/\s+/)[3]);
      if (Number.isFinite(n)) checkout += n;
    }
    if (checkout > CHECKOUT_MAX_BYTES) {
      throw new Error(`A checkout of this repository's tracked files is ${(checkout / 1024 ** 3).toFixed(1)} GB — too big to copy for an agent task (limit ${CHECKOUT_MAX_BYTES / 1024 ** 3} GB).`);
    }
    const index = path.join(dir, 'index');
    fs.rmSync(index, { force: true });
    const real = path.resolve(repo, (await git(repo, ['rev-parse', '--git-path', 'index'])).trim());
    if (fs.existsSync(real)) {
      const stat = fs.statSync(real);
      fs.copyFileSync(real, index);
      // Preserve Git's racy-index detection when copying the stat cache.
      fs.utimesSync(index, stat.atime, stat.mtime);
    }
    else await git(repo, ['read-tree', head], { GIT_INDEX_FILE: index }, T);
    const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1', ...IDENTITY };
    const lfs = async (paths: string[]): Promise<Set<string>> => {
      if (paths.length === 0) return new Set();
      const out = await git(repo, ['check-attr', '-z', '--stdin', 'filter'], undefined, { ...T, input: paths.join('\0') + '\0' });
      const parts = out.split('\0');
      const hit = new Set<string>();
      for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] === 'lfs') hit.add(parts[i]);
      return hit;
    };
    const addPaths = async (paths: string[], force = false) => {
      for (let i = 0; i < paths.length; i += 500) {
        await git(repo, ['add', '-A', ...(force ? ['-f'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'], env, { ...T, input: paths.slice(i, i + 500).join('\0') });
      }
    };
    const notes: string[] = [];

    // Tracked changes (modified, deleted), minus LFS-managed files.
    const changed = (await gitPaths(repo, ['diff', '--name-only', '-z', 'HEAD'], 100_000, env)).paths;
    const lfsChanged = await lfs(changed);
    await addPaths(changed.filter((p) => !lfsChanged.has(p)));
    if (lfsChanged.size) notes.push(`${lfsChanged.size} modified Git LFS file(s) (e.g. ${[...lfsChanged][0]}) — the copy has their committed version`);

    // Untracked files, by top-level group (a folder, or a file at the root), smallest
    // groups first, each taken whole or not at all — a scratch folder full of files
    // must not crowd out the few that matter, nor be half-copied.
    const scan = await gitPaths(repo, ['ls-files', '-z', '--others', '--exclude-standard'], UNTRACKED_SCAN_MAX);
    const lfsUntracked = await lfs(scan.paths.slice(0, 20_000));
    const groups = new Map<string, { files: string[]; bytes: number }>();
    let dropped = 0;
    let droppedBytes = 0;
    for (const p of scan.paths) {
      let size = 0;
      try {
        size = fs.lstatSync(path.join(repo, p)).size;
      } catch {
        continue;
      }
      if (lfsUntracked.has(p) || size > UNTRACKED_FILE_MAX) {
        dropped++;
        droppedBytes += size;
        continue;
      }
      const key = p.includes('/') ? `${p.split('/')[0]}/` : p;
      const g = groups.get(key) ?? { files: [], bytes: 0 };
      g.files.push(p);
      g.bytes += size;
      groups.set(key, g);
    }
    const take: string[] = [];
    let total = 0;
    const left: Array<[string, number, number]> = [];
    for (const [key, g] of [...groups.entries()].sort((a, b) => a[1].bytes - b[1].bytes || a[1].files.length - b[1].files.length)) {
      if (total + g.bytes <= UNTRACKED_TOTAL_MAX && take.length + g.files.length <= UNTRACKED_COUNT_MAX) {
        take.push(...g.files);
        total += g.bytes;
      } else {
        left.push([key, g.files.length, g.bytes]);
      }
    }
    await addPaths(take);
    if (dropped || left.length || scan.truncated) {
      const parts: string[] = [];
      if (left.length) {
        parts.push(
          left
            .sort((a, b) => b[2] - a[2])
            .slice(0, 4)
            .map(([k, n, b]) => `${k} (${n.toLocaleString('en-US')} file${n === 1 ? '' : 's'}, ${(b / 1024 ** 2).toFixed(1)} MB)`)
            .join(', ') + (left.length > 4 ? ` and ${left.length - 4} more` : '')
        );
      }
      if (dropped) parts.push(`${dropped} large or LFS file(s), ${(droppedBytes / 1024 ** 3).toFixed(droppedBytes > 1024 ** 3 ? 1 : 3)} GB`);
      if (scan.truncated) parts.push(`and more — over ${UNTRACKED_SCAN_MAX.toLocaleString('en-US')} untracked paths, the rest not looked at`);
      notes.push(
        `untracked ${parts.join('; ')} — over the snapshot budget (${UNTRACKED_FILE_MAX / 1024 ** 2} MB a file, ` +
          `${UNTRACKED_TOTAL_MAX / 1024 ** 2} MB and ${UNTRACKED_COUNT_MAX.toLocaleString('en-US')} files in all); gitignore scratch data to keep it out`
      );
    }
    // Paths asked for by name, gitignored or not: each taken whole within its own budget, or not at all.
    let copied: string | undefined;
    if (include.length) {
      const files: string[] = [];
      let bytes = 0;
      const refused: string[] = [];
      for (const rel of include) {
        const found: string[] = [];
        let size = 0;
        let over = false;
        const walk = (r: string): void => {
          if (over) return;
          const st = fs.lstatSync(path.join(repo, r));
          if (st.isDirectory()) {
            if (path.basename(r) !== '.git') for (const name of fs.readdirSync(path.join(repo, r))) walk(path.join(r, name));
          } else if (st.size > UNTRACKED_FILE_MAX) {
            over = true;
          } else {
            found.push(r.split(path.sep).join('/'));
            size += st.size;
            over = files.length + found.length > INCLUDE_COUNT_MAX || bytes + size > INCLUDE_TOTAL_MAX;
          }
        };
        try {
          walk(rel);
        } catch {
          refused.push(`${rel} (not readable)`);
          continue;
        }
        if (over) refused.push(`${rel} (over the budget)`);
        else {
          files.push(...found);
          bytes += size;
        }
      }
      const lfsIncluded = await lfs(files);
      const take = files.filter((f) => !lfsIncluded.has(f));
      await addPaths(take, true);
      const size = bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
      if (take.length) copied = `Copied in by name: ${take.length} file${take.length === 1 ? '' : 's'}, ${size}`;
      if (lfsIncluded.size) refused.push(`${lfsIncluded.size} Git LFS file(s)`);
      if (refused.length) {
        notes.push(
          `asked-for paths ${refused.join(', ')} — ${UNTRACKED_FILE_MAX / 1024 ** 2} MB a file, ` +
            `${INCLUDE_TOTAL_MAX / 1024 ** 2} MB and ${INCLUDE_COUNT_MAX.toLocaleString('en-US')} files in all; name the files that matter`
        );
      }
    }
    const tree = (await git(repo, ['write-tree'], env, T)).trim();
    const commit = (await git(repo, ['commit-tree', tree, '-p', head, '-m', 'agent task base (HEAD + uncommitted changes)'], env, T)).trim();
    await retainCommit(repo, ref, commit);
    fs.rmSync(index, { force: true });
    return { commit, note: notes.length ? `Left out of the worker's copy: ${notes.join('; ')}.` : undefined, copied };
  }

  /**
   * Creates a task. With `after`, it builds on that task's result (its tree,
   * not the user's) and waits for it if it is still running; otherwise it starts
   * from a snapshot of the user's repo. Starts at once when a slot is free.
   */
  async start(
    worker: string,
    task: string,
    opts: StartOptions = {}
  ): Promise<{ id: string; queued: boolean; note?: string; waitUntil?: number; waitReason?: string; briefing?: BriefingSummary }> {
    if (opts.id && this.tasks.has(opts.id)) {
      const t = this.tasks.get(opts.id)!;
      return { id: t.id, queued: t.status === 'queued', briefing: t.briefing, ...this.resetWait(t) };
    }
    const predecessor = opts.handedOffFrom ? this.tasks.get(opts.handedOffFrom) : undefined;
    const existing = () => {
      if (!predecessor || !this.linkSuccessor(predecessor)) return undefined;
      const successor = this.tasks.get(predecessor.handedOffTo!);
      return { id: predecessor.handedOffTo!, queued: successor?.status === 'queued', briefing: successor?.briefing, ...(successor ? this.resetWait(successor) : {}) };
    };
    const linked = existing();
    if (linked) return linked;
    if (opts.team && !opts.consented) {
      const config = vscode.workspace.getConfiguration('cppo');
      const mode = config.get<string>('agentTasks.teamMode', 'ask');
      if (mode === 'off') throw new Error('Team mode is off (setting cppo.agentTasks.teamMode) — start the task without team, or ask the user to allow it.');
      if (mode !== 'allow') {
        const choice = await vscode.window.showWarningMessage(
          `Allow ${worker} to run this task in team mode? It runs several agents at once on the same plan, uses its quota several times faster, and all agents edit the same worktree.`,
          { modal: true }, 'Allow this task', 'Always allow'
        );
        if (choice === 'Always allow') await config.update('agentTasks.teamMode', 'allow', vscode.ConfigurationTarget.Global);
        else if (choice !== 'Allow this task') throw new Error("The user didn't allow team mode for this task. Start it without team, or ask them first.");
      }
    }
    const { context, include = [] } = opts;
    const after = this.afterIds(opts.after).length ? opts.after : undefined;
    const bound = (v: number | undefined, l: { default: number; min: number; max: number }) =>
      Math.round(Math.min(Math.max(Number.isFinite(v) ? v! : l.default, l.min), l.max));
    const initialSpec = await this.spec(worker);
    if (opts.id && this.tasks.has(opts.id)) return { id: opts.id, queued: this.tasks.get(opts.id)!.status === 'queued' };
    const recovered = existing();
    if (recovered) return recovered;
    if (!initialSpec) throw new TaskStartValidationError(`"${worker}" is not enabled for agent tasks.`);
    if (after && include.length) throw new Error('`include` is for tasks that start from the repo; a chained task has what the task before it had.');
    const ids = this.afterIds(after);
    const maxAfter = 6;
    if (Array.isArray(after) && (ids.length < 1 || ids.length > maxAfter || new Set(ids).size !== ids.length)) throw new Error(`after needs 1–${maxAfter} different task ids.`);
    const predecessors = ids.map((id) => {
      const p = this.tasks.get(id);
      if (!p) throw new Error(this.unknownId(id));
      if (opts.handedOffFrom && p.cancelling) throw new Error(`Task ${id}'s continuation was cancelled by the lead.`);
      const tail = this.latest(p);
      if ((tail.status === 'failed' || tail.status === 'cancelled') && !tail.result) throw new Error(`Task ${id} ${tail.status} before it changed anything — nothing to build on.`);
      return p;
    });
    const pred = predecessors[0];
    if (predecessors.some((p) => p.repo !== pred.repo)) throw new Error('All predecessors must use the same repository.');
    const id = opts.id ?? `t${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const dir = path.join(this.root(), id);
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true, mode: 0o700 });
    const repo = opts.repo ?? (pred ? pred.repo : await workspaceRepoRoot());
    if (pred && pred.repo !== repo) throw new Error('All predecessors must use the same repository.');
    const t: Task = {
      id, owner: this.owner, worker, task, context, after,
      resolves: opts.resolves ?? predecessor?.resolves, planId: opts.planId ?? predecessor?.planId,
      planKey: opts.planKey ?? predecessor?.planKey, planKind: opts.planKind ?? predecessor?.planKind,
      overlay: opts.overlay, conflictNote: opts.conflictNote, conflictedFiles: opts.conflictedFiles ?? predecessor?.conflictedFiles,
      status: 'queued', supervisor: process.pid, supervisorStarted: this.hostStarted, dir, repo, base: '', worktree: path.join(dir, 'worktree'),
      started: Date.now(), launched: null, turns: 0, toolUses: 0, written: new Set(), waiters: [],
      minutes: bound(opts.minutes, TASK_LIMITS.minutes), maxTurns: bound(opts.maxTurns, TASK_LIMITS.turns),
      waitUntil: opts.waitUntil, waitReason: opts.waitReason, resetWaits: opts.waitUntil ? 1 : 0, routeWorker: opts.routeWorker,
      runner: initialSpec.runner ?? 'claude', model: initialSpec.runModel,
      role: opts.role, effort: clampEffort(opts.explicitEffort ?? opts.effort, initialSpec.efforts) as Effort | undefined, explicitEffort: opts.explicitEffort, team: opts.team === true,
      tried: opts.tried ?? [worker], handedOffFrom: opts.handedOffFrom, handoffNote: opts.handoffNote,
      briefingDraft: opts.briefingDraft ?? predecessor?.briefingDraft,
      lineReason: opts.lineReason, skipChecks: opts.checks === false, checkConfig: opts.checkConfig ?? this.checkSettings(repo),
      visualInputs: opts.visualInputs ?? predecessor?.visualInputs,
      skipReview: opts.review === false || Boolean(opts.handedOffFrom && pred?.skipReview),
      reviewRounds: opts.handedOffFrom ? predecessor?.reviewRounds?.map((r) => ({ ...r })) : undefined,
      afterReview: opts.lineReason === 'review' || Boolean(opts.handedOffFrom && predecessor?.afterReview) || undefined,
    };
    const notes: string[] = [];
    const refused: string[] = [];
    if (opts.base) {
      t.base = opts.base;
      t.snapshotNote = opts.snapshotNote;
    } else if (!pred) {
      // Asked for by name, plus files the task names by absolute path (often gitignored scratch).
      const wanted = new Set<string>();
      for (const entry of include) {
        const rel = path.relative(repo, path.resolve(repo, entry));
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) refused.push(`${entry} (outside the repository)`);
        else if (!fs.existsSync(path.join(repo, rel))) refused.push(`${entry} (not found)`);
        else wanted.add(rel);
      }
      for (const rel of mentionedFiles(repo, `${task}\n${context ?? ''}`)) wanted.add(rel);
      const snap = await this.snapshot(repo, dir, [...wanted]);
      t.base = snap.commit;
      t.snapshotNote = snap.note;
      if (refused.length) notes.push(`Not copied: ${refused.join(', ')}.`);
      if (snap.copied) notes.push(`${snap.copied}.`);
      if (snap.note) {
        notes.push(snap.note);
        log(`agent task ${id}: ${snap.note}`);
      }
    } else {
      t.snapshotNote = pred.snapshotNote;
    }
    if (t.base) await retainCommit(repo, `refs/cppo/tasks/${id}/base`, t.base);
    if (t.overlay) await retainCommit(repo, `refs/cppo/tasks/${id}/overlay`, t.overlay);
    this.tasks.set(id, t);
    this.prepareBriefing(t);
    this.save(t);
    if (t.waitUntil) this.armReset(t);
    if (opts.handedOffFrom && pred?.id === opts.handedOffFrom) {
      this.linkSuccessor(pred);
    }
    // Cancellation may arrive while the continuation's base commit is being retained.
    if (opts.handedOffFrom && predecessor?.cancelling) this.forwardCancelRequest(t, Date.now());
    log(`agent task ${id}: queued on ${worker}${after ? ` after ${after}` : ''}`);
    await this.promote();
    if (t.handoffNote) notes.push(t.handoffNote);
    return { id, waitUntil: t.waitUntil, waitReason: t.waitReason, queued: t.status === 'queued', briefing: t.briefing, note: notes.length ? notes.join(' ') : undefined };
  }

  /** Starts queued tasks whose predecessor is done, while slots are free; fails those whose predecessor didn't finish. */
  private promotion?: Promise<void>;
  private promoteAgain = false;

  private promote(): Promise<void> {
    this.promoteAgain = true;
    if (!this.promotion) this.promotion = (async () => {
      do {
        this.promoteAgain = false;
        await this.promoteQueued();
      } while (this.promoteAgain);
    })().finally(() => { this.promotion = undefined; });
    return this.promotion;
  }

  private async promoteQueued(): Promise<void> {
    if (this.disposed) return;
    for (const t of [...this.tasks.values()].filter((x) => x.status === 'queued' && !this.watchedTasks.has(x.id)).sort((a, b) => a.started - b.started)) {
      if (this.honourCancelRequest(t)) continue;
      if (t.waitUntil && t.waitUntil > Date.now()) { this.armReset(t); continue; }
      if (t.waitUntil !== undefined) {
        t.waitUntil = undefined;
        t.waitReason = undefined;
        t.resetRoutePending = !t.handedOffFrom;
        if (t.resetTimer) clearTimeout(t.resetTimer);
        t.resetTimer = undefined;
        this.save(t);
      }
      const preds = this.afterIds(t.after).map((id) => this.tasks.get(id)).filter((p): p is Task => !!p)
        .map((p) => t.handedOffFrom === p.id ? p : this.latest(p));
      if (preds.some((p) => p.status === 'running' || p.status === 'queued' ||
        (p.id !== t.handedOffFrom && (p.handoffPending || p.checkFixPending || p.outcomePending)))) continue;
      // A plan step builds only on finished steps; a chain may build on a run stopped with partial changes.
      const failed = preds.find((p) => (t.planId || !p.result) && (p.status === 'failed' || p.status === 'cancelled'));
      if (failed) {
        t.status = t.planId ? 'cancelled' : 'failed';
        t.error = `its predecessor ${failed.id} ${failed.status}`;
        t.ended = Date.now();
        this.recordFinal(t);
        this.save(t);
        for (const w of t.waiters.splice(0)) w();
        continue;
      }
      if (preds.length && !t.base) {
        t.after = Array.isArray(t.after) ? preds.map((p) => p.id) : preds[0].id;
        if (preds.length === 1) t.base = preds[0].result ?? preds[0].base;
        else {
          try {
            const merged = await mergeCommits(t.repo, preds.map((p) => p.result ?? p.base), `refs/cppo/tasks/${t.id}/base`);
            t.base = merged.commit;
            t.conflictedFiles = [...new Set([...(t.conflictedFiles ?? []), ...merged.conflicts])];
            if (merged.conflicts.length) t.conflictNote = `Your starting files contain merge conflicts between tasks ${preds.map((p) => p.id).join(' and ')} in: ${merged.conflicts.join(', ')}; resolve them first, keeping both intents.`;
          } catch (err) {
            t.status = 'failed'; t.error = (err as Error).message; t.ended = Date.now();
            this.save(t); this.recordFinal(t);
            for (const w of t.waiters.splice(0)) w();
            continue;
          }
        }
        await retainCommit(t.repo, `refs/cppo/tasks/${t.id}/base`, t.base);
        this.save(t);
      }
      if ([...this.tasks.values()].filter((x) => x.status === 'running').length >= maxRunningTasks()) continue;
      try {
        // Only tasks returning from a reset wait re-run their original routing request.
        if (this.quota && t.resetRoutePending && !t.handedOffFrom) {
          const routed = await this.quota.routeTask(t.routeWorker ? { worker: t.routeWorker } : t.role ? { role: t.role } : { worker: t.worker });
          if (t.status !== 'queued') continue;
          if (routed.error) throw new Error(routed.error);
          if (routed.waitUntil) {
            if ((t.resetWaits ?? 0) >= 3) throw new Error(`Plans still used up after 3 reset waits: ${routed.waitReason}`);
            t.waitUntil = routed.waitUntil;
            t.waitReason = routed.waitReason;
            t.resetWaits = (t.resetWaits ?? 0) + 1;
            this.save(t);
            this.armReset(t);
            for (const w of t.waiters.splice(0)) w();
            continue;
          }
          if (routed.worker) {
            t.effort = clampEffort(t.explicitEffort ?? routed.effort, (await this.spec(routed.worker))?.efforts) as Effort | undefined;
            if (t.status !== 'queued') continue;
            t.worker = routed.worker;
            t.role = routed.role ?? t.role;
            t.tried = [t.worker];
          }
          t.resetRoutePending = false;
          this.save(t);
        }
        let blocked = this.quota?.blocked(t.worker);
        while (blocked) {
          const previous = t.worker;
          const tried = [...new Set([...(t.tried ?? []), previous])];
          const next = continueOnQuota() ? await this.quota?.next(t.role ?? 'implement', tried) : undefined;
          if (t.status !== 'queued') break; // cancelled while selecting a replacement
          if (!next) throw new Error(`${previous}: ${blocked}${continueOnQuota() ? '; no other worker with usage left could take over' : ''}`);
          const spec = await this.spec(next.worker);
          if (t.status !== 'queued') break;
          t.worker = next.worker;
          t.effort = clampEffort(t.explicitEffort ?? next.effort, spec?.efforts) as Effort | undefined;
          t.tried = [...tried, next.worker];
          t.handoffNote = `Started on ${next.worker}: ${previous}'s plan is used up — ${blocked}`;
          this.save(t);
          blocked = this.quota?.blocked(t.worker);
        }
        if (t.status !== 'queued') continue;
        await this.launch(t);
      } catch (err) {
        if (t.google?.mcp) removeAgyMcpConfig(t.worktree, t.google.mcpOriginal);
        this.removeGoogleFiles(t);
        t.status = 'failed';
        t.error = (err as Error).message;
        t.ended = Date.now();
        this.save(t);
        this.recordFinal(t);
        log(`agent task ${t.id}: could not start — ${t.error}`);
        for (const w of t.waiters.splice(0)) w();
      }
    }
    this.render();
  }

  private armReset(t: Task): void {
    if (t.resetTimer) clearTimeout(t.resetTimer);
    t.resetTimer = setTimeout(() => {
      t.resetTimer = undefined;
      void this.promote().catch((err) => log(`agent task ${t.id}: reset routing failed — ${err}`));
    }, Math.max(1, Math.min(2_147_483_647, (t.waitUntil ?? Date.now()) - Date.now())));
  }

  private waiting(t: Task): string {
    return t.status === 'queued' && t.waitUntil ? `waiting for a reset until ${resetTime(t.waitUntil)}` : '';
  }

  private async prepareWorktree(t: Task): Promise<void> {
    // LFS files stay pointers: a checkout must not copy their content (10,861 of them in one repo).
    await git(t.repo, ['worktree', 'add', '--detach', t.worktree, t.base], { GIT_LFS_SKIP_SMUDGE: '1' }, { timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS });
    if (t.overlay) {
      // Use only the scratch worktree's index; leave the overlay uncommitted.
      await git(t.worktree, ['read-tree', '--reset', '-u', t.overlay]);
      await git(t.worktree, ['read-tree', t.base]);
      const files = (await git(t.repo, ['diff', '--name-only', '-z', t.base, t.overlay])).split('\0').filter(Boolean);
      files.forEach((file) => t.written.add(file));
    }
    t.links = await linkDependencies(t.repo, t.worktree);
    if (t.links.length) log(`agent task ${t.id}: linked ${t.links.join(', ')} from the repo`);
  }

  private async launch(t: Task): Promise<void> {
    const spec = await this.spec(t.worker);
    if (!spec) throw new Error(`"${t.worker}" is no longer enabled for agent tasks.`);
    if (t.status !== 'queued' || this.honourCancelRequest(t)) return;
    const config = path.join(t.dir, 'config');
    t.runner = spec.runner === 'google' && spec.google ? 'google' : spec.runner === 'codex' && spec.codex ? 'codex' : 'claude';
    t.model = spec.runModel;
    t.effort = clampEffort(t.explicitEffort ?? t.effort, spec.efforts) as Effort | undefined;
    await this.prepareWorktree(t);
    if (t.status !== 'queued' || this.honourCancelRequest(t)) return;
    // Each task's connection scopes image reads to its worktree and scratch. Tokens survive restarts;
    // a changed server port can still leave a re-adopted run's consulting connection unavailable.
    let access = this.access?.(t.id);
    if (t.runner === 'google') {
      const mcp = writeAgyMcpConfig(t.worktree, t.dir, path.join(__dirname, 'agyFiles.js'), access);
      t.agyHome = spec.google!.ctx.home;
      t.google = { ctx: spec.google!.ctx, mcp: mcp.created || Boolean(mcp.original), mcpOriginal: mcp.original, servers: mcp.servers };
      t.swarmAllowed = swarmAllowedModels(spec.google!, spec.runModel);
      t.swarmScopes = Object.fromEntries(spec.google!.models.flatMap((m) => Object.values(m.slugs)
        .filter((slug) => t.swarmAllowed!.includes(slug)).map((slug) => [slug, m.usageScope])));
      t.googleScope = spec.google!.models.find((m) => m.id === spec.runModel)?.usageScope;
      this.save(t);
      if (!mcp.servers.includes(CONSULT_SERVER)) access = undefined;
    }
    if (t.runner === 'claude') {
      fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify(spec.settings, null, 2), { mode: 0o600 });
      fs.writeFileSync(
        path.join(config, '.claude.json'),
        JSON.stringify({
          hasCompletedOnboarding: true,
          projects: { [t.worktree]: { hasTrustDialogAccepted: true } },
          ...(spec.approveKeyTail && { customApiKeyResponses: { approved: [spec.approveKeyTail], rejected: [] } }),
          ...(access && {
            mcpServers: {
              [CONSULT_SERVER]: { type: 'http', url: access.url, headers: { Authorization: `Bearer ${access.token}` }, timeout: MCP_CALL_TIMEOUT_MS },
            },
          }),
        }),
        { mode: 0o600 }
      );
    }
    t.status = 'running';
    t.launched = Date.now();
    // The lead names files by their real paths; the worker must read and edit its copy.
    const repoPath = new RegExp(`${escapeRegExp(t.repo)}(?=[/\\s\`'")\\]]|$)`, 'g');
    const local = (s: string) => s.replace(repoPath, t.worktree);
    const briefing = this.prepareBriefing(t, local);
    const prompt =
      `${RUN_INSTRUCTIONS}${access ? CONSULT_INSTRUCTIONS : ''}` +
      (t.runner === 'google' ? ' Shell commands are refused. Nothing outside this worktree, nor its .git folder, can be read or written; those attempts are refused.' +
        (t.google?.servers?.includes('cppo-files')
          ? ' To search the code and its history, use the cppo-files tools: search_files, find_files, list_dir, git_log, git_show, git_diff.'
          : ' Search is not available in this run; read files by their exact path.') +
        (t.team
          ? ' This is a team task: you coordinate a swarm. Keep it small (2–4 workers).' + swarmInstructions(t.swarmAllowed, spec.google!.models) +
            ' Workers can only read and edit files by exact path: they have no search, no shell and no MCP tools — ' +
            (t.google?.servers?.includes('cppo-files')
              ? 'find what each needs with the cppo-files tools first and give them exact file paths'
              : "give them exact paths you've read") +
            ", and tell them the run's limits (no shell; nothing outside this worktree). When they are done, check their edits yourself and end with the report."
          : ' Do the work yourself in this conversation rather than in subagents, which have the same limits.') +
        ' Edit files only; do not try to build or test — say in your report which checks the lead should run.' : '') +
      (t.team && t.runner === 'codex'
        ? ' This is a team task: split it into independent parts and run them in parallel with sub-agents (2–4), wait for all of them, then check their changes yourself and report what each did.'
        : t.team && t.runner === 'claude'
        ? ' This is a team task: split it into independent parts and run them in parallel with your Agent tool (subagents) — or the Workflow tool for a larger fan-out — keeping it to a few agents; then check their results yourself and report what each did.'
        : '') +
      (t.team && briefing ? ' Pass the project briefing below to each member along with its task.' : '') +
      ' Git LFS files in this copy are pointer files, not their content.' +
      (t.snapshotNote ? ` ${t.snapshotNote}` : '') +
      ` You have ${t.minutes} minutes and ${t.maxTurns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'}. Your changes so far are kept if you run out, ` +
      'but your report is not: if you might, stop in time and report what is done and what is left.' +
      this.continuation(t) +
      (t.role === '2d-art' && t.runner === 'google'
        ? " Generate each image with your image generation tool. The image tool saves its files in its own folder, outside this worktree, and you can't copy them — they are collected for you afterwards: give each image a descriptive name and list the names (and what each shows) in your report."
        : t.role === '2d-art'
        ? ' Generate the images with your image generation tool, then save each one as a file in this worktree — at ' +
          'the path the task gives, else under assets/generated/ — and list the paths in your report.'
        : '') +
      (briefing ? `\n\nThis is background from the user's project; follow its conventions, and let the task text win on conflict.\n<project_briefing>\n${briefing}\n</project_briefing>` : '') +
      `\n\n<task>\n${t.conflictNote ? local(t.conflictNote) + '\n\n' : ''}${local(t.task)}\n</task>` +
      (t.context ? `\n\n<context>\n${local(t.context)}\n</context>` : '');
    // The run is detached (its own session) with its stream going straight into
    // log.jsonl — no pipe that a host exit would break — and wrapped in a hard
    // wall (proc.ts LIMIT_SNIPPET) so it ends at its limit even with no host
    // watching. This host then only TAILS the log.
    const logFd = fs.openSync(path.join(t.dir, 'log.jsonl'), 'a', 0o600);
    t.lastOutput = Date.now();
    let child: ChildProcess;
    try {
      child =
        t.runner === 'google' ? await this.spawnGoogle(t, spec.google!, spec.runModel, prompt, logFd) :
        t.runner === 'codex' ? this.spawnCodex(t, spec.codex!, spec.runModel, prompt, access, logFd) :
        this.spawnClaude(t, spec, prompt, access, config, logFd);
    } catch (err) {
      fs.closeSync(logFd);
      throw err;
    }
    fs.closeSync(logFd); // the child holds its own duplicates
    t.child = child;
    t.pid = child.pid;
    t.supervisor = process.pid;
    t.supervisorStarted = this.hostStarted;
    child.unref(); // the run must outlive this host
    child.on('error', (err) => {
      t.error = err.message;
      this.save(t);
    });
    child.on('close', (code) => {
      void this.endRun(t, code);
    });
    t.tail = { fd: fs.openSync(path.join(t.dir, 'log.jsonl'), 'r'), offset: 0, buf: '' };
    this.armWatchers(t, t.minutes * 60_000);
    this.watch(t);
    this.save(t);
    log(`agent task ${t.id}: started on ${t.worker} (${t.runner === 'google' ? 'Google AI (Antigravity, edit-only)' : t.runner === 'codex' ? 'Codex' : 'Claude Code'}, ${spec.runModel}) in ${t.worktree}`);
    this.render();
  }

  /** The wall clock and the idle watcher. `remainMs <= 0` — a re-adopted task already past its limit — ends the run now. */
  private armWatchers(t: Task, remainMs: number): void {
    if (remainMs <= 0) {
      t.error ??= `stopped at its ${t.minutes}-minute limit`;
      this.save(t);
      this.kill(t);
      return;
    }
    t.wall = setTimeout(() => {
      t.error ??= `stopped at its ${t.minutes}-minute limit`;
      this.save(t);
      this.kill(t);
    }, remainMs);
    t.idle = setInterval(() => {
      if (Date.now() - (t.lastOutput ?? t.launched ?? t.started) < IDLE_MS) return;
      t.error ??= `stopped: no output for ${IDLE_MS / 60_000} minutes`;
      this.save(t);
      this.kill(t);
    }, 60_000);
  }

  private armQuotaWatch(t: Task): void {
    if (!this.quota || t.quotaWatch || this.replaying || t.status !== 'running') return;
    const check = async () => {
      if (t.status !== 'running' || t.ending || t.cancelling || t.quota || (t.runner === 'google' && t.googleResult)) return;
      const threshold = vscode.workspace.getConfiguration('cppo').get<number>('agentTasks.handoffAtPct', 97);
      if (!continueOnQuota() || threshold >= 100 || this.replaying || t.quotaChecking) return;
      t.quotaChecking = true;
      try {
        const pressure = await this.quota!.pressure(t.worker, swarmQuotaScopes(t));
        if (!t.quotaWatch || t.status !== 'running' || t.ending || t.cancelling || t.quota ||
            (t.runner === 'google' && t.googleResult) || !continueOnQuota() || !pressure) return;
        const limit = vscode.workspace.getConfiguration('cppo').get<number>('agentTasks.handoffAtPct', 97);
        if (limit >= 100 || pressure.pct < limit) return;
        t.quota = { message: `${pressure.label} at ${pressure.pct}%`, until: pressure.resetsAt, at: Date.now(), proactive: true,
          scopes: t.runner === 'google' && pressure.scope ? [pressure.scope] : undefined };
        t.error = `stopped at ${pressure.pct}% of ${pressure.label} so another worker can take over`;
        this.save(t);
        this.kill(t);
      } catch (err) {
        log(`agent task ${t.id}: reading quota pressure failed — ${(err as Error).message}`);
      } finally {
        t.quotaChecking = false;
      }
    };
    const tick = () => {
      // Keep the timer set while the async read runs, so stopWatchers also invalidates its result.
      t.quotaWatch = setTimeout(tick, 10 * 60_000);
      void check();
    };
    t.quotaWatch = setTimeout(tick, Math.max(0, (t.launched ?? t.started) + 10 * 60_000 - Date.now()));
  }

  /** The log tailer (500 ms) and, for a run this host didn't spawn, the liveness poll (1 s). */
  private watch(t: Task): void {
    this.armQuotaWatch(t);
    if (!t.tail) return;
    t.tail.timer ??= setInterval(() => this.pump(t), 500);
    if (!t.child && t.pid) {
      t.poll ??= setInterval(() => {
        if (sessionPids(t.pid!).length > 0) return;
        void this.endRun(t, null); // how it ended is in the log, not an exit code
      }, 1000);
    }
  }

  /** Reads whatever new bytes landed in log.jsonl and feeds complete lines to the event handlers. */
  private pump(t: Task): void {
    this.honourCancelRequest(t);
    const tail = t.tail;
    if (!tail) return;
    let size = 0;
    try {
      size = fs.fstatSync(tail.fd).size;
    } catch {
      return;
    }
    if (size <= tail.offset) return;
    const fresh = Buffer.alloc(size - tail.offset);
    try {
      fs.readSync(tail.fd, fresh, 0, fresh.length, tail.offset);
    } catch {
      return;
    }
    tail.offset += fresh.length;
    t.lastOutput = Date.now();
    tail.buf += fresh.toString();
    let nl: number;
    while ((nl = tail.buf.indexOf('\n')) >= 0) {
      this.onLine(t, tail.buf.slice(0, nl));
      tail.buf = tail.buf.slice(nl + 1);
    }
    this.save(t); // counters, report and errors trail the log by at most one poll
  }

  /** The last pump, then a trailing line without its newline. */
  private pumpFinal(t: Task): void {
    this.pump(t);
    if (t.tail?.buf.trim()) this.onLine(t, t.tail.buf);
    if (t.tail) t.tail.buf = '';
  }

  private onLine(t: Task, line: string): void {
    if (t.runner === 'google') this.onGoogleEvent(t, line);
    else if (t.runner === 'codex') this.onCodexEvent(t, line);
    else this.onEvent(t, line);
  }

  private stopWatchers(t: Task): void {
    if (t.cancelPoll) clearInterval(t.cancelPoll);
    t.cancelPoll = undefined;
    if (t.resetTimer) clearTimeout(t.resetTimer);
    t.resetTimer = undefined;
    if (t.quotaWatch) clearTimeout(t.quotaWatch);
    t.quotaWatch = undefined;
    if (t.googleResultStop) clearTimeout(t.googleResultStop);
    t.googleResultStop = undefined;
    if (t.wall) clearTimeout(t.wall);
    t.wall = undefined;
    if (t.idle) clearInterval(t.idle);
    t.idle = undefined;
    if (t.tail?.timer) clearInterval(t.tail.timer);
    if (t.tail) {
      try {
        fs.closeSync(t.tail.fd);
      } catch {
        /* already closed */
      }
      t.tail = undefined;
    }
    if (t.poll) clearInterval(t.poll);
    t.poll = undefined;
  }

  /** Claude Code on the worker's provider: its own config dir, auto mode, stream-json. Detached, into log.jsonl. */
  private spawnClaude(t: Task, spec: AgentRunSpec, prompt: string, access: { url: string; token: string } | undefined, config: string, logFd: number): ChildProcess {
    const args = [
      '-p', prompt, '--model', spec.runModel, '--permission-mode', 'auto',
      ...(t.effort ? ['--effort', t.effort] : []),
      '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--max-turns', String(t.maxTurns),
      // Consulting is answers-only and already consented to: no classifier check per call.
      ...(access ? ['--allowedTools', ...CONSULT_TOOLS.map((n) => `mcp__${CONSULT_SERVER}__${n}`)] : []),
    ];
    // Only the run's own config and provider: none of this window's account or provider leaks in.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CONFIG_DIR') delete env[k];
    Object.assign(env, spec.secretEnv, { CLAUDE_CONFIG_DIR: config, PYTHONDONTWRITEBYTECODE: '1', CPPO_LIMIT_S: String(t.minutes * 60 + 120) });
    if (t.team) delete env.CLAUDE_CODE_DISABLE_WORKFLOWS;
    else env.CLAUDE_CODE_DISABLE_WORKFLOWS = '1';
    // The Claude Code extension's binary, through a login shell (see cli.ts).
    return spawn(process.env.SHELL || '/bin/bash', claudeShellArgs(args, t.minutes * 60 + 120), {
      cwd: t.worktree,
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
  }

  /**
   * Codex itself on its model: `codex exec` in the worktree, its sandbox limited
   * to writing there (no network for commands), approval requests reviewed
   * automatically, the user's Codex config and rules not loaded (its sign-in
   * still is). Team sessions stay on disk until finish collects their usage and removes them.
   * The workers server comes in as an MCP server
   * with the restricted token, from the environment. The prompt — on stdin
   * before, which would tie the run to this host — goes in through
   * <dir>/prompt.txt, deleted once the run ends. Detached, into log.jsonl.
   */
  private spawnCodex(t: Task, ctx: CodexContext, model: string, prompt: string, access: { url: string; token: string } | undefined, logFd: number): ChildProcess {
    t.codexHome = ctx.home;
    const mcp = `mcp_servers.${CONSULT_SERVER}`;
    const args = [
      'exec', '--json', ...(t.team ? [] : ['--ephemeral']), '--ignore-user-config', '--ignore-rules',
      // --approve-for-me is the workspace-write sandbox with automatic review (it refuses --sandbox alongside).
      '--approve-for-me', '-m', model, '-C', t.worktree,
      ...(t.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(clampEffort(t.effort, ctx.efforts?.[model]))}`] : []),
      ...AGENT_DISABLED.filter((f) => !t.team || f !== 'multi_agent').flatMap((f) => ['--disable', f]),
      ...(access
        ? ['-c', `${mcp}.url=${JSON.stringify(access.url)}`, '-c', `${mcp}.bearer_token_env_var="CPPO_WORKERS_TOKEN"`, '-c', `${mcp}.tool_timeout_sec=${Math.floor(MCP_CALL_TIMEOUT_MS / 1000)}`]
        : []),
      '-',
    ];
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CONFIG_DIR' || k === 'OPENAI_API_KEY' || k === 'CODEX_API_KEY') delete env[k];
    Object.assign(env, ctx.env, { CODEX_HOME: ctx.home, PYTHONDONTWRITEBYTECODE: '1', CPPO_LIMIT_S: String(t.minutes * 60 + 120) }, access ? { CPPO_WORKERS_TOKEN: access.token } : {});
    const promptFile = path.join(t.dir, 'prompt.txt');
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
    const inFd = fs.openSync(promptFile, 'r');
    try {
      return spawn(process.env.SHELL || '/bin/bash', codexShellArgs(ctx.bin, args, t.minutes * 60 + 120), { cwd: t.worktree, env, detached: true, stdio: [inFd, logFd, logFd] });
    } finally {
      fs.closeSync(inFd); // the child holds its own duplicate
    }
  }

  /**
   * agy edits workspace files only; shell and URL actions are always refused.
   * Through the same /bin/sh limit trampoline as the other runners, detached,
   * into log.jsonl.
   */
  private async spawnGoogle(t: Task, google: NonNullable<AgentRunSpec['google']>, modelId: string, prompt: string, logFd: number): Promise<ChildProcess> {
    const model = google.models.find((m) => m.id === modelId);
    if (!model) throw new Error(`Google AI model ${modelId} isn't available`);
    t.google!.slug = agySlug(model, t.effort);
    const files = agyPromptArgs(prompt, t.dir, t.team ? '/swarm ' : '');
    t.google!.promptDir = files.spillDir;
    try {
      const settingsFile = path.join(t.dir, 'agy-settings.json');
      // It must exist during enumeration: otherwise this new sibling of the
      // worktree/prompt directory would have no explicit file-tool deny.
      writeAgySettings(settingsFile, {});
      writeAgySettings(settingsFile, agyConfinedSettings({
        read: [t.worktree, ...this.visualInputRoots(t), ...(t.links ?? []).map((name) => path.join(t.worktree, name)), ...(files.spillDir ? [files.spillDir] : [])],
        write: [t.worktree], workspace: t.worktree, mcpServers: t.google?.servers,
      }));
      this.save(t);
      return await this.spawnGoogleSegment(t, files.args, t.minutes * 60, logFd);
    } catch (err) {
      files.cleanup();
      throw err;
    }
  }

  private async spawnGoogleSegment(t: Task, promptArgs: string[], timeoutSec: number, logFd: number, conversationId?: string): Promise<ChildProcess> {
    const google = t.google!;
    const env = await agyRunEnv(google.ctx, { CPPO_LIMIT_S: String(timeoutSec + 120) });
    if (conversationId) {
      // Write before spawning: a fast CLI must not put its result before the
      // boundary that clears the previous segment during restart recovery.
      fs.writeSync(logFd, JSON.stringify({ event: 'cppo_continuation' }) + '\n');
    }
    return spawn('/bin/sh', ['-c', LIMIT_SNIPPET, google.ctx.bin,
      ...(conversationId ? ['--conversation', conversationId] : []),
      ...agyAgentArgs({ slug: google.slug!, settings: path.join(t.dir, 'agy-settings.json'), promptArgs, timeoutSec }),
    ], { cwd: t.worktree, env, detached: true, stdio: ['ignore', logFd, logFd] });
  }

  private resetGoogleSegment(t: Task): void {
    if (t.googleResultStop) clearTimeout(t.googleResultStop);
    t.googleResultStop = undefined;
    t.denied = [];
    t.googleResult = false;
    t.sawResult = false;
    t.googleText = new Map();
    t.report = undefined;
  }

  /** One exit decision for a child close, a liveness poll, or restart recovery. */
  private async endRun(t: Task, code: number | null): Promise<void> {
    if (t.ending || t.status !== 'running') return;
    t.ending = true;
    this.pumpFinal(t);
    const offset = t.tail?.offset ?? 0;
    this.stopWatchers(t);
    try {
      const remaining = Math.floor(((t.launched ?? t.started) + t.minutes * 60_000 - Date.now()) / 1000);
      if (t.runner === 'google' && t.googleResult && t.denied?.length && t.conversationId && t.google?.slug &&
          !t.cancelling && !t.error && t.turns < t.maxTurns && remaining >= 120 && (t.continuations ?? 0) < 3 &&
          fs.existsSync(path.join(t.dir, 'agy-settings.json'))) {
        const refused = t.denied.map(describeDenied).join(', ');
        const prompt = `Your previous turn was stopped because this action was refused: ${refused}. ` +
          "That isn't available in this run: no shell, nothing outside this worktree, not its .git folder" +
          (t.google.servers?.includes('cppo-files') ? '; use the cppo-files tools to search the code and git history' : '; search is unavailable, so read files by their exact path') +
          '. Carry on with the task from where you stopped, without that action, ' +
          (t.team ? 'coordinate your existing swarm, check their edits yourself' : 'do the work yourself in this conversation') +
          ', and end with your report.' + (t.team ? swarmModelList(t.swarmAllowed) : '');
        const logFd = fs.openSync(path.join(t.dir, 'log.jsonl'), 'a', 0o600);
        try {
          const child = await this.spawnGoogleSegment(t, [`-p=${prompt}`], remaining, logFd, t.conversationId);
          t.continuations = (t.continuations ?? 0) + 1;
          this.resetGoogleSegment(t);
          t.child = child;
          t.pid = child.pid;
          t.supervisor = process.pid;
          t.supervisorStarted = this.hostStarted;
          t.lastOutput = Date.now();
          child.unref();
          child.on('error', (err) => { t.error = err.message; this.save(t); });
          child.on('close', (nextCode) => { void this.endRun(t, nextCode); });
          t.tail = { fd: fs.openSync(path.join(t.dir, 'log.jsonl'), 'r'), offset, buf: '' };
          this.armWatchers(t, (t.launched ?? t.started) + t.minutes * 60_000 - Date.now());
          this.watch(t);
          this.save(t);
          log(`agent task ${t.id}: continuing after a refused action (${t.continuations}/3)`);
          this.render();
          return;
        } catch (err) {
          t.error ??= `continuing Google AI failed: ${(err as Error).message}`;
        } finally {
          fs.closeSync(logFd);
        }
      }
      await this.finish(t, code);
    } finally {
      t.ending = false;
    }
  }

  private removeGoogleFiles(t: Task): void {
    if (t.runner !== 'google') return;
    fs.rmSync(path.join(t.dir, 'agy-settings.json'), { force: true });
    if (t.google?.promptDir) fs.rmSync(t.google.promptDir, { recursive: true, force: true });
  }

  /** A swarm's monitor can outlive its final result by minutes. This is normal completion. */
  private stopGoogleAfterResult(t: Task): void {
    if (this.replaying > 0 || t.runner !== 'google' || !t.team || !t.googleResult || t.googleResultStop || !t.pid) return;
    // This segment has ended; the monitor's idle time mustn't turn a completed run into a limit error.
    if (t.wall) clearTimeout(t.wall);
    t.wall = undefined;
    if (t.idle) clearInterval(t.idle);
    t.idle = undefined;
    const pid = t.pid;
    t.googleResultStop = setTimeout(() => {
      t.googleResultStop = undefined;
      if (t.status === 'running' && t.pid === pid && t.googleResult && sessionPids(pid).length > 0) killSession(pid, 'SIGTERM');
    }, 5000);
  }

  private onGoogleEvent(t: Task, line: string): void {
    const ev = parseAgyLine(line);
    if (!ev) return;
    if (ev.event === 'cppo_continuation') {
      if (this.replaying > 0) t.continuations = (t.continuations ?? 0) + 1;
      this.resetGoogleSegment(t);
      return;
    }
    const step = ev.step_update;
    t.conversationId = ev.conversation_id ?? ev.result?.conversation_id ?? step?.conversation_id ?? t.conversationId;
    if (ev.event === 'init') {
      t.model = ev.init?.model ?? t.model;
      t.conversationId = (ev.init as { conversation_id?: string } | undefined)?.conversation_id ?? t.conversationId;
    }
    if (ev.event === 'step_update' && step) {
      const members = [...(step.subagent_info?.subagents ?? [])];
      const added = googleSwarmAdded(ev);
      if (added) members.push(added);
      const swarm = googleSwarmOutput(ev);
      if (Array.isArray(swarm?.members)) t.swarmMembers = {}; // A status response describes current membership.
      if (swarm?.status === 'removed' && typeof swarm.name === 'string') delete t.swarmMembers?.[swarm.name];
      for (const member of googleSwarmMembers(ev)) {
        t.swarmMembers ??= {};
        t.swarmMembers[member.name] = member.model;
        if (!t.swarmAllowed || t.swarmAllowed.includes(member.model)) continue;
        t.offModel ??= [];
        const previous = t.offModel.find((m) => m.name === member.name && m.model === member.model);
        if (previous) {
          previous.display ??= member.display;
          continue;
        }
        t.offModel.push({ ...member, at: Date.now() });
        const warning = `Task ${t.id}: the Google AI lead put swarm member ${member.name} on ${member.display ?? member.model}, which isn't an enabled worker.`;
        log(warning);
        if (!this.replaying && !t.offModelWarned) {
          t.offModelWarned = true;
          void vscode.window.showWarningMessage(warning);
        }
      }
      for (const member of members) {
        const id = member.conversation_id;
        if (typeof id !== 'string' || !id || id === t.conversationId) continue;
        t.memberConversationIds ??= [];
        if (!t.memberConversationIds.includes(id)) t.memberConversationIds.push(id);
      }
      if (step.step_type === 'agent_response') {
        t.googleText ??= new Map();
        const index = step.step_index ?? 0;
        const text = (t.googleText.get(index) ?? '') + (step.text_delta ?? '');
        t.googleText.set(index, text);
        if (step.state === 'DONE') t.lastText = text;
      }
      if (step.state === 'DONE' && step.step_type === 'tool') {
        t.toolUses++;
        t.turns++;
        const name = step.tool_name ?? step.tool_info?.name ?? 'tool';
        const params = step.tool_info?.parameters ?? {};
        const arg = Object.values(params).find((v) => typeof v === 'string');
        t.lastAction = `${name} ${typeof arg === 'string' ? arg.slice(0, 80) : ''}`.trim();
        if (/write|edit|replace|create/i.test(name)) {
          for (const [key, value] of Object.entries(params)) {
            if (typeof value !== 'string' || !/path|file/i.test(key)) continue;
            const file = realWritePath(path.resolve(t.worktree, value));
            const rel = path.relative(fs.realpathSync(t.worktree), file);
            if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) t.written.add(rel.split(path.sep).join('/'));
            else if (rel) {
              t.outsideWrites ??= [];
              if (!t.outsideWrites.includes(file)) t.outsideWrites.push(file);
            }
          }
        }
        if (t.turns > t.maxTurns && !t.error) {
          t.error = `stopped at its ${t.maxTurns}-step limit`;
          this.kill(t);
        }
      }
      this.render();
    }
    if (ev.event === 'result') {
      const result = ev.result ?? ev;
      t.googleResult = true;
      t.sawResult = true;
      t.report = result.response;
      t.inTok = result.usage?.input_tokens;
      t.outTok = result.usage ? (result.usage.output_tokens ?? 0) + (result.usage.thinking_tokens ?? 0) : undefined;
      t.denied = deniedOf(ev);
      t.refusedActions = [...(t.refusedActions ?? []), ...t.denied];
      if (result.status !== 'SUCCESS') {
        const error = (result as typeof result & { error?: unknown }).error;
        t.runnerError = typeof error === 'string' ? error : undefined;
        t.error ??= `Google AI run failed: ${t.runnerError || result.status || 'unknown status'}`;
      }
      this.stopGoogleAfterResult(t);
    }
  }

  /** Codex's `exec --json` events: items (messages, commands, file changes, MCP calls) and turn usage. */
  private onCodexEvent(t: Task, line: string): void {
    let ev: CodexEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    const it = ev.item;
    if (ev.type === 'thread.started' && ev.thread_id) {
      t.codexThreadId = ev.thread_id;
    } else if (ev.type === 'item.started' && it) {
      if (it.type === 'command_execution' && it.command) t.lastAction = `$ ${it.command.slice(0, 80)}`;
      else if (it.type === 'mcp_tool_call') t.lastAction = `${it.server ?? 'mcp'}.${it.tool ?? '?'}`;
      this.render();
    } else if (ev.type === 'item.completed' && it) {
      t.turns++;
      if (it.type === 'agent_message' && it.text?.trim()) t.lastText = it.text.trim();
      if (it.type === 'command_execution' || it.type === 'mcp_tool_call') t.toolUses++;
      if (it.type === 'file_change') {
        t.toolUses++;
        const files: string[] = [];
        for (const c of it.changes ?? []) {
          if (!c.path) continue;
          const rel = path.relative(t.worktree, path.resolve(t.worktree, c.path));
          if (rel.startsWith('..')) continue;
          files.push(rel.split(path.sep).join('/'));
          if (c.kind !== 'delete') t.written.add(rel.split(path.sep).join('/'));
        }
        t.lastAction = `edit ${files.join(', ').slice(0, 80)}`;
      }
      if (t.turns > t.maxTurns && !t.error) {
        t.error = `stopped at its ${t.maxTurns}-step limit`;
        this.kill(t);
      }
      this.render();
    } else if (ev.type === 'turn.completed') {
      t.sawResult = true;
      t.inTok = (t.inTok ?? 0) + (ev.usage?.input_tokens ?? 0);
      t.outTok = (t.outTok ?? 0) + (ev.usage?.output_tokens ?? 0) + (ev.usage?.reasoning_output_tokens ?? 0);
      t.report = t.lastText;
    } else if (ev.type === 'turn.failed') {
      // `error` events are often retries ("Reconnecting... 2/5"); a failed turn is final.
      t.runnerError = ev.error?.message ?? t.runnerError;
      t.error ??= t.runnerError ?? 'the run failed';
    } else if (ev.type === 'error') {
      t.runnerError = ev.message ?? ev.error?.message ?? t.runnerError;
    }
  }

  private onEvent(t: Task, line: string): void {
    let ev: { type?: string; subtype?: string; permissionMode?: string; claude_code_version?: string; message?: { content?: Array<{ type?: string; text?: string; name?: string; input?: Record<string, unknown> }> }; result?: string; is_error?: boolean; num_turns?: number; total_cost_usd?: number; usage?: { input_tokens?: number; output_tokens?: number }; modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }> };
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.type === 'system' && ev.subtype === 'init' && ev.permissionMode !== 'auto') {
      // Headless, nobody can approve anything: outside auto mode every edit is denied
      // and the run only burns turns. Some versions fall back to "default" quietly.
      t.error =
        `Claude Code ${ev.claude_code_version ?? '(unknown version)'} started the run in "${ev.permissionMode ?? '?'}" ` +
        'permission mode, not auto, so it could not edit anything. Update Claude Code (the Claude Code extension, ' +
        "or the `claude` on PATH where that extension isn't installed).";
      log(`agent task ${t.id}: ${t.error}`);
      this.kill(t);
      return;
    }
    if (ev.type === 'assistant') {
      t.turns++;
      for (const c of ev.message?.content ?? []) {
        if (c.type === 'text' && c.text?.trim()) t.lastText = c.text.trim();
        if (c.type === 'tool_use') {
          t.toolUses++;
          const arg = c.input?.command ?? c.input?.file_path ?? c.input?.pattern ?? '';
          t.lastAction = `${c.name} ${String(arg).slice(0, 80)}`.trim();
          const file = c.input?.file_path ?? c.input?.notebook_path;
          if (typeof file === 'string' && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(c.name ?? '')) {
            const rel = path.relative(t.worktree, path.resolve(t.worktree, file));
            if (!rel.startsWith('..')) t.written.add(rel.split(path.sep).join('/'));
          }
        }
      }
      this.render();
    } else if (ev.type === 'result') {
      t.sawResult = true;
      t.report = ev.result;
      t.costUsd = ev.total_cost_usd;
      // `usage` covers only the lead agent of the run; `modelUsage` adds up every
      // API call in the session, its subagents' included.
      const models = ev.modelUsage && Object.values(ev.modelUsage);
      t.inTok = models?.length ? models.reduce((n, m) => n + (m.inputTokens ?? 0), 0) : ev.usage?.input_tokens;
      t.outTok = models?.length ? models.reduce((n, m) => n + (m.outputTokens ?? 0), 0) : ev.usage?.output_tokens;
      if (ev.subtype === 'error_max_turns' && !t.error) t.error = `stopped at its ${t.maxTurns}-turn limit`;
      if (ev.is_error) {
        t.runnerError = ev.result;
        t.error ??= `the run ended with an error${t.runnerError ? `: ${t.runnerError}` : ''}`;
      }
    }
  }

  private async finish(t: Task, code: number | null): Promise<void> {
    this.stopWatchers(t);
    if (t.runner === 'google') {
      const members = [...new Set(t.memberConversationIds ?? [])].filter((id) => id !== t.conversationId);
      t.memberConversationIds = members;
      t.teamMembers = members.length;
      const home = t.agyHome ?? t.google?.ctx.home;
      for (const id of members) {
        const file = agyTranscriptPath(home, id);
        if (file) saveMemberLog(t.dir, id, file);
      }
      for (const usage of await Promise.all(members.map((id) => collectAgyUsage(home, id)))) {
        if (!usage) continue;
        t.inTok = (t.inTok ?? 0) + (usage.input_tokens ?? 0);
        t.outTok = (t.outTok ?? 0) + (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0);
      }
    } else if (t.runner === 'codex' && t.team && t.codexHome && t.codexThreadId) {
      await collectCodexTeamUsage(t.codexHome, t.codexThreadId, t.launched ?? t.started, (usage) => {
        t.codexTeamUsage ??= usage;
        this.save(t);
      }, t.dir);
      const usage = t.codexTeamUsage!;
      t.inTok = (t.inTok ?? 0) + usage.inTok;
      t.outTok = (t.outTok ?? 0) + usage.outTok;
      t.teamMembers = usage.members;
    }
    fs.rmSync(path.join(t.dir, 'prompt.txt'), { force: true }); // the run's prompt (Codex stdin), no longer needed
    this.removeGoogleFiles(t);
    // The dependency links go first: they're the user's folders, never the task's changes.
    for (const name of t.links ?? []) {
      try {
        const link = path.join(t.worktree, name);
        if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
      } catch {
        /* already gone */
      }
    }
    try {
      if (t.runner === 'google') {
        if (t.google?.mcp) removeAgyMcpConfig(t.worktree, t.google.mcpOriginal);
        // `code === null` means this host never saw the process end (a re-adopted
        // run): success is then decided by the log's own terminal event below.
        if (code === 0 && !t.googleResult && !t.error) t.error = 'Google AI ended without a result';
        if (t.role === '2d-art' && t.google && t.conversationId) {
          const copied: string[] = [];
          const conversations = [t.conversationId, ...(t.memberConversationIds ?? [])];
          for (const file of conversations.flatMap((id) => collectAgyImages(t.google!.ctx.home, id, (t.launched ?? t.started) - 5000))) {
            const rel = `assets/generated/${path.basename(file)}`;
            const dest = path.join(t.worktree, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            try { fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL); }
            catch (err) { if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue; throw err; }
            copied.push(rel);
            t.written.add(rel);
          }
          if (copied.length) t.report = `${t.report ?? ''}\n\nCollected images: ${copied.join(', ')}.\nGoogle AI's image tool returns 1024×1024 JPEGs and can't make real transparency (any checkerboard is painted into the picture) — resize/cut out as needed.`;
        }
      }
      await git(t.worktree, ['add', '-A']);
      // The draft is an internal artifact even when .cppo is ignored or written with a shell redirect.
      if (t.briefingDraft) {
        const draft = path.join(t.worktree, '.cppo', 'briefing-draft.md');
        try {
          if (fs.lstatSync(draft).isFile()) {
            await git(t.worktree, ['add', '-f', '--', '.cppo/briefing-draft.md']);
            t.written.add('.cppo/briefing-draft.md');
          }
        } catch { /* A missing draft falls back to a consultation in setup. */ }
      }
      // Changes to files that existed land; new files only if the worker wrote
      // them with its file tools — a cache or build output from its own checks
      // (e.g. __pycache__) is reported, not applied.
      const status = (await git(t.worktree, ['diff', '--cached', '--name-status', '--no-renames', t.base])).trim().split('\n').filter(Boolean);
      const included: string[] = [];
      t.sideEffects = [];
      for (const line of status) {
        const [code, file] = line.split('\t');
        // 2D art: images come from the image tool and get copied in by command — they ARE the work.
        const art = t.role === '2d-art' && /\.(png|jpe?g|webp|gif|svg)$/i.test(file);
        // Codex creates most files with shell heredocs and redirects, which never show up as edits — a
        // new source file it made that way is the work (a task lost its whole new module this way). Its
        // build output and caches are gitignored or match CACHE_LIKE; everything else new is kept.
        // Google's edit-only runner also keeps new files: its tools may use unrecognized path parameters.
        // Team members' edits needn't appear in the lead's stream (including Claude's Agent tool).
        const shellMade = (t.runner === 'codex' || t.runner === 'google' || t.team) && !CACHE_LIKE.test(file);
        if (code === 'A' && !t.written.has(file) && !art && !shellMade) t.sideEffects.push(file);
        else included.push(file);
      }
      t.files = included;
      const spec = included.length > 0 ? ['--', ...included] : null;
      const patch = spec ? await git(t.worktree, ['diff', '--cached', '--binary', '--no-renames', t.base, ...spec]) : '';
      t.stat = spec ? (await git(t.worktree, ['diff', '--cached', '--stat', '--no-renames', t.base, ...spec])).trim() : '';
      if (patch.trim()) {
        t.patchFile = path.join(t.dir, 'changes.patch');
        fs.writeFileSync(t.patchFile, patch, { mode: 0o600 });
        // The result as a commit (base + included changes only), for tasks chained after this one.
        const index = path.join(t.dir, 'result-index');
        const env = { GIT_INDEX_FILE: index, ...IDENTITY };
        await git(t.repo, ['read-tree', t.base], env);
        await git(t.repo, ['apply', '--cached', '--binary', t.patchFile], env);
        const tree = (await git(t.repo, ['write-tree'], env)).trim();
        t.result = (await git(t.repo, ['commit-tree', tree, '-p', t.base, '-m', `agent task ${t.id} result`], env)).trim();
        await retainCommit(t.repo, `refs/cppo/tasks/${t.id}/result`, t.result);
        fs.rmSync(index, { force: true });
      } else {
        t.result = t.base;
      }
    } catch (err) {
      t.error = t.error ?? `collecting changes failed: ${(err as Error).message}`;
    }
    if (t.result) await retainCommit(t.repo, `refs/cppo/tasks/${t.id}/result`, t.result);
    if (t.denied?.length) {
      if (t.files?.length === 0 && !t.report?.trim() && !t.error) t.error = "Google AI tried an action it isn't allowed to and changed nothing";
      t.report = `${t.report ?? ''}\n\n**Incomplete work notice:** Google AI was refused ${t.denied.length} action(s) it tried (${t.denied.map(describeDenied).join(', ')}): the work may be incomplete.`;
    } else if (t.continuations) {
      t.report = `${t.report ?? ''}\n\nGoogle AI's run was stopped ${t.continuations} time(s) by a refused action (${(t.refusedActions ?? []).map(describeDenied).join(', ')}) and continued.`;
    }
    if (t.outsideWrites?.length) t.report = `${t.report ?? ''}\n\n**Tried to write outside its worktree:** ${t.outsideWrites.join(', ')}`;
    try {
      await git(t.repo, ['worktree', 'remove', '--force', t.worktree]);
    } catch (err) {
      log(`agent task ${t.id}: worktree removal failed — ${(err as Error).message}`);
    }
    fs.rmSync(path.join(t.dir, 'config'), { recursive: true, force: true }); // the run's settings
    fs.rmSync(path.join(t.dir, 'index'), { force: true });
    // With no exit code of our own (this host re-adopted the run), the log decides:
    // the runner's own terminal event, or at least a report, counts as success.
    if (code === null && !t.error && !t.report && !t.sawResult) t.error = 'the run ended without reporting';
    if (!t.sawResult && t.runnerError && quotaInfo(t.runnerError)) t.error ??= t.runnerError;
    if (t.status === 'running') {
      const ok = !t.error && (code === 0 || Boolean(t.report) || ((code === null || (t.runner === 'google' && t.team)) && t.sawResult));
      t.status = t.cancelling ? 'cancelled' : ok ? 'done' : 'failed';
    }
    if (t.status !== 'done' && !t.cancelling && !t.quota) {
      const message = t.runnerError ?? t.error ?? '';
      const info = quotaInfo(message);
      if (info) t.quota = { message, until: info.until, at: Date.now(), proactive: false };
    }
    if (t.team) {
      t.report = `${t.report ?? ''}\n\nTeam mode: ${t.teamMembers !== undefined ? `${t.teamMembers} agents besides the lead (their tokens are included).` : 'subagents/workflows (their tokens are included).'}`;
    }
    if (t.offModel?.length) {
      t.report = `${t.report ?? ''}\n\nSwarm members on models that aren't enabled workers: ` + t.offModel.map((m) => {
        const current = t.swarmMembers?.[m.name];
        return `${m.name} on ${m.display ?? m.model}${current && current !== m.model ? ` (later moved to ${current})` : ''}`;
      }).join(', ') + '.';
    }
    t.ended = Date.now();
    t.child = undefined;
    log(`agent task ${t.id}: ${t.status}${t.error && t.status !== 'done' ? ` (${t.error})` : ''} in ${Math.round((t.ended - (t.launched ?? t.started)) / 1000)} s, ${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'}, ${t.files?.length ?? 0} files changed`);
    this.onTaskDone?.(t.worker, t.inTok ?? 0, t.outTok ?? 0);
    t.checkConfig ??= this.checkSettings(t.repo);
    t.outcomePending = true;
    this.save(t);
    await this.completeRun(t);
  }

  /** Decide continuations before recording a terminal part, including after a restart. */
  private async completeRun(t: Task): Promise<void> {
    t.checkConfig ??= this.checkSettings(t.repo);
    t.handoffPending = Boolean(t.quota && !t.cancelling && continueOnQuota());
    try {
      await this.handoff(t);
    } catch (err) {
      t.report = `${t.report ?? ''}\n\nQuota hand-off failed: ${(err as Error).message}`;
      log(`agent task ${t.id}: quota hand-off failed — ${(err as Error).message}`);
      this.save(t);
    } finally {
      t.handoffPending = false;
    }
    t.outcomePending = false;
    if (t.status === 'done' && !t.cancelling && !t.handedOffTo && t.result && this.chain(t).some((part) => part.files?.length) && !t.skipChecks && (t.checkConfig.command || t.checkConfig.visual)) {
      await this.runChecks(t);
      return;
    }
    if (await this.reviewIfReady(t)) return;
    await this.settle(t);
  }

  private async handoff(t: Task): Promise<void> {
    if (this.linkSuccessor(t)) return;
    if (!t.quota || t.cancelling || !this.quota) return;
    const blocked = await this.quota.exhausted(t.worker, t.quota.until, t.quota.message, t.quota.scopes);
    t.quota.until = blocked.until;
    t.quota.scopes = blocked.scopes;
    this.save(t);
    // Setup has a bounded exploration window and falls back to a consultation on failure.
    if (t.briefingDraft || !continueOnQuota() || t.handedOffTo) return;
    const leadUsable = t.runner === 'google' && t.googleScope && !blocked.scopes.includes(t.googleScope);
    const tried = leadUsable
      ? (t.tried ?? []).filter((worker) => worker !== t.worker)
      : [...new Set([...(t.tried ?? []), t.worker])];
    const count = this.lineCount(t, 'quota');
    const next = count < 3 && t.result ? await this.quota.next(t.role ?? 'implement', tried) : undefined;
    if (t.cancelling) return; // the lead may have cancelled while usage was being read
    if (!next) {
      const reason = count >= 3 ? 'the limit of 3 hand-offs was reached' : !t.result ? 'its changes could not be collected' : `no runnable entry in role ${t.role ?? 'implement'} remains (tried ${tried.join(', ')})`;
      t.report = `${t.report ?? ''}\n\nOut of quota (resets ${resetTime(t.quota.until)}) and no other worker with usage left could take over: ${reason}.`;
      this.save(t);
      return;
    }
    const remaining = t.minutes - ((t.ended ?? Date.now()) - (t.launched ?? t.started)) / 60_000;
    const successor = await this.start(next.worker, t.task, {
      context: t.context, after: t.id, role: t.role, effort: t.explicitEffort ?? next.effort, explicitEffort: t.explicitEffort, team: t.team, consented: true,
      minutes: Math.max(30, remaining), maxTurns: t.maxTurns, tried: [...tried, next.worker], handedOffFrom: t.id,
      handoffNote: next.note || undefined, lineReason: 'quota', checks: !t.skipChecks, checkConfig: t.checkConfig,
      review: !t.skipReview,
    });
    const message = `${t.model ?? t.worker} ${this.quotaDescription(t)} (resets ${resetTime(t.quota.until)}) — task ${t.id} continues on ${this.tasks.get(successor.id)?.worker ?? next.worker}.`;
    log(message);
    void vscode.window.showInformationMessage(message);
  }

  private checkSettings(repo: string): CheckConfig {
    const cfg = projectConfiguration(repo);
    const bounded = (name: string, fallback: number, min: number, max: number) => {
      const value = cfg.get<number>(name, fallback);
      return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
    };
    return {
      command: cfg.get<string>('agentTasks.checks', '').trim(),
      rounds: bounded('agentTasks.checkRounds', 2, 0, 5),
      minutes: bounded('agentTasks.checkMinutes', 20, 1, 120),
      visual: visualCheckConfig(cfg.get<unknown>('agentTasks.visualChecks')),
    };
  }

  /** Count incoming hops by reason, so check fixes don't consume quota hand-offs. */
  private lineCount(t: Task, reason: LineReason): number {
    let count = 0;
    const seen = new Set<string>();
    while (t.handedOffFrom && !seen.has(t.id)) {
      seen.add(t.id);
      if (reason === 'checks' && t.lineReason === 'review') break;
      if ((t.lineReason ?? 'quota') === reason) count++;
      const parent = this.tasks.get(t.handedOffFrom);
      if (!parent) break;
      t = parent;
    }
    return count;
  }

  private checkSummary(t: Task): string {
    const c = t.checks;
    if (!c) return '';
    const shellCommand = checkLabel(c);
    const ticks = '`'.repeat(1 + Math.max(0, ...(shellCommand.match(/`+/g) ?? []).map((s) => s.length)));
    const pad = ticks.length > 1 ? ' ' : '';
    const command = `${ticks}${pad}${shellCommand}${pad}${ticks}`;
    if (c.error) return `Checks could not run: ${command} — ${c.error}`;
    if (visualRegressions(c.visual)) return `Checks failed: visual regression${t.handedOffTo && this.tasks.get(t.handedOffTo)?.lineReason === 'checks' ? ` — sent back to the worker (task ${t.handedOffTo})` : ''}.`;
    return c.passed
      ? `Checks passed: ${command} (${Math.round(c.ms / 1000)} s)`
      : `Checks failed${c.round ? ` after ${c.round} fix round${c.round === 1 ? '' : 's'}` : ''}: ${command} exited ${c.exitCode ?? 'without an exit code'}${c.timedOut ? ' (timed out)' : ''}${t.handedOffTo && this.tasks.get(t.handedOffTo)?.lineReason === 'checks' ? ` — sent back to the worker (task ${t.handedOffTo})` : ''}:`;
  }

  private checkReport(t: Task): string {
    return t.checks ? [this.checkSummary(t), !t.checks.passed && t.checks.tail ? fence(t.checks.tail) : '',
      visualCheckReport(t.checks.visual)].filter(Boolean).join('\n') : '';
  }

  private checkHint(t: Task): string {
    if (this.checksHintShown || (t.checkConfig ?? this.checkSettings(t.repo)).command) return '';
    this.checksHintShown = true;
    return 'Tip: set cppo.agentTasks.checks to have CPPO build/test each result before you review it.';
  }

  private async runChecks(t: Task): Promise<void> {
    const config = t.checkConfig ??= this.checkSettings(t.repo);
    t.status = 'running';
    t.phase = 'checking';
    t.ended = undefined;
    t.pid = undefined;
    t.child = undefined;
    t.supervisor = process.pid;
    t.supervisorStarted = this.hostStarted;
    t.lastAction = `checking: ${config.command}`;
    t.checks = undefined;
    this.save(t);
    this.render();
    this.watchCancelRequests(t);
    const started = Date.now();
    const round = this.lineCount(t, 'checks');
    let checks: CheckResult;
    try {
      checks = await runTaskChecks({
        id: t.id, repo: t.repo, result: t.result!, dir: t.dir,
        cacheRoot: path.join(workingRoot(), 'check-cache'),
        command: config.command, timeoutMs: config.minutes * 60_000, round,
        visual: config.visual, task: t.task, reviewVisual: this.quota?.reviewVisual,
        cancelled: () => { this.honourCancelRequest(t); return Boolean(t.cancelling || this.disposed); },
        onSpawn: (child) => {
          t.child = child;
          t.pid = child.pid;
          this.save(t);
          child.once('close', () => {
            if (t.child !== child) return;
            t.child = undefined; t.pid = undefined;
            this.save(t);
          });
          if (t.cancelling) this.kill(t);
        },
      });
    } catch (err) {
      checks = { command: config.command, passed: false, exitCode: null, timedOut: false,
        ms: Date.now() - started, tail: `Checks could not run: ${(err as Error).message}`, round, error: (err as Error).message };
    }
    // Shutdown aborts checks; leave them pending so the next host reruns them.
    if (this.disposed) return;
    t.checks = checks;
    t.pid = undefined;
    t.child = undefined;
    // Keep phase=checking until the result is durable. A restart here rechecks the same commit.
    this.save(t);
    await this.completeChecks(t);
  }

  private async completeChecks(t: Task): Promise<void> {
    if (t.cancelPoll) clearInterval(t.cancelPoll);
    t.cancelPoll = undefined;
    t.phase = undefined;
    t.status = t.cancelling ? 'cancelled' : 'done';
    t.ended = Date.now();
    if (this.linkSuccessor(t)) {
      t.checkFixPending = false;
      t.handoffPending = false;
      await this.settle(t);
      return;
    }
    const c = t.checks;
    const rounds = t.checkConfig?.rounds ?? 2;
    // A check that couldn't run (c.error) isn't the worker's to fix: report it instead.
    if (c && !c.passed && !c.error && c.round < rounds && !t.cancelling && !t.handedOffTo) {
      const task = `${t.task}\n\n${this.checkReport(t)}\n` +
        (c.visual ? 'You can inspect the reference and new images at the paths above, including through delegate with images.\n' : '') +
        'Fix the cause (not the checks), keep the intended change, and report what you changed.';
      await this.startFix(t, 'checks', task, c.round + 1, rounds);
    } else {
      t.checkFixPending = false;
      t.handoffPending = false;
      if (!await this.reviewIfReady(t)) await this.settle(t);
    }
  }

  /** Checks and reviews share the same durable hand-off, wait and cancellation plumbing. */
  private async startFix(t: Task, reason: 'checks' | 'review', task: string, round: number, rounds: number): Promise<void> {
    t.fixReason = reason;
    t.checkFixPending = true;
    t.handoffPending = true;
    t.lastAction = `${reason} fix round ${round} of ${rounds}`;
    this.save(t);
    try {
      if (!t.cancelling && !this.linkSuccessor(t)) {
        const next = await this.start(t.worker, task, {
          context: t.context, after: t.id, consented: true, handedOffFrom: t.id, lineReason: reason,
          role: t.role, effort: t.effort, explicitEffort: t.explicitEffort, team: t.team, minutes: t.minutes, maxTurns: t.maxTurns,
          tried: t.tried, checks: !t.skipChecks, checkConfig: t.checkConfig,
          review: !t.skipReview,
          handoffNote: `${reason === 'checks' ? 'check' : 'review'} fix round ${round} of ${rounds}`,
        });
        const message = `Task ${t.id}: ${reason === 'checks' ? 'checks failed' : 'review findings'} — round ${round} of ${rounds} on ${this.tasks.get(next.id)?.worker ?? t.worker}`;
        log(message);
        void vscode.window.showInformationMessage(message);
      }
    } catch (err) {
      const label = reason === 'checks' ? 'Check' : 'Review';
      t.report = `${t.report ?? ''}\n\n${label} fix could not start: ${(err as Error).message}`;
      if (reason === 'review' && t.reviewRounds?.length && !t.handedOffTo) t.reviewRounds[t.reviewRounds.length - 1].fix = false;
      log(`agent task ${t.id}: ${label.toLowerCase()} fix could not start — ${(err as Error).message}`);
    } finally {
      t.checkFixPending = false;
      t.handoffPending = false;
      t.fixReason = undefined;
      if (!await this.reviewIfReady(t)) await this.settle(t);
    }
  }

  private reviewMode(repo: string): ReviewMode {
    const mode = projectConfiguration(repo).get<string>('agentTasks.review', 'off');
    return mode === 'on' || mode === 'hold' || mode === 'fix' ? mode : 'off';
  }

  private reviewFixRounds(repo: string): number {
    const value = projectConfiguration(repo).get<number>('agentTasks.reviewFixRounds', 2);
    return Number.isFinite(value) ? Math.max(1, Math.min(3, Math.round(value))) : 2;
  }

  /** Include answers from check/quota continuations of each review-fix worker. */
  private lineReviewRounds(t: Task): ReviewRound[] {
    const line = this.continuationLine(t);
    return (t.reviewRounds ?? []).map((r) => {
      if (!r.fix) return { ...r };
      const index = line.findIndex((part) => part.reviewRounds?.length === r.round && part.review);
      const answers: string[] = [];
      for (const part of line.slice(index + 1)) {
        if (part === t || part.review) {
          if (part.report) answers.push(findingsAnswer(part.report));
          break;
        }
        if (part.report) answers.push(findingsAnswer(part.report));
      }
      return { ...r, answer: clip(answers.join('\n\n') || r.answer || '(no worker answer)', 8 * 1024) };
    });
  }

  /** Only the finished tail reviews: quota hand-offs and check fixes form one change. */
  private async reviewIfReady(t: Task): Promise<boolean> {
    if (t.status !== 'done' || t.cancelling || t.handedOffTo || t.handoffPending || t.checkFixPending || !t.result || t.review) return false;
    const line = this.continuationLine(t);
    if (line.some((part) => part.skipReview || part.role === '2d-art' || part.role === 'vector-art') || !line.some((part) => part.files?.length)) return false;
    const mode = this.reviewMode(t.repo);
    if (mode === 'off') return false;
    await this.runReview(t, mode);
    return true;
  }

  private async runReview(t: Task, mode: Exclude<ReviewMode, 'off'>): Promise<void> {
    t.status = 'running';
    t.phase = 'reviewing';
    t.ended = undefined;
    t.pid = undefined;
    t.child = undefined;
    t.supervisor = process.pid;
    t.supervisorStarted = this.hostStarted;
    if (mode === 'fix' || t.reviewRounds?.length) t.reviewRounds = this.lineReviewRounds(t);
    t.lastAction = t.reviewRounds?.length ? `cross-review round ${t.reviewRounds.length + 1}` : 'cross-review';
    t.review = { mode, ms: 0, at: Date.now() };
    this.save(t);
    this.render();
    this.watchCancelRequests(t);
    const started = Date.now();
    let review: TaskReview | undefined;
    try {
      const line = this.continuationLine(t);
      const range = `${line[0].base}..${t.result!}`;
      const [stat, diff] = await Promise.all([
        git(t.repo, ['diff', '--stat', '--no-renames', range]),
        git(t.repo, ['diff', '--no-renames', range]),
      ]);
      // A line may have reverted all of an earlier part's edits.
      if ((diff.trim() || t.reviewRounds?.length) && !t.cancelling) {
        const result = this.quota ? await this.quota.reviewChange({
          worker: t.worker, authors: [...new Set(line.map((part) => part.worker))], task: line[0].task, context: line[0].context,
          report: t.report,
          checks: this.checkSummary(t) || undefined, stat: stat.trim(), diff, taskId: line[0].id,
          previousRounds: previousReviews(t.reviewRounds),
          onParts: (parts) => { t.reviewParts = parts; this.save(t); },
        }) : { error: 'No review worker is available.', notes: [] };
        review = { mode, ms: Date.now() - started, at: Date.now(), ...result };
      }
    } catch (err) {
      review = { mode, error: (err as Error).message, ms: Date.now() - started, at: Date.now() };
    } finally {
      if (t.cancelPoll) clearInterval(t.cancelPoll);
      t.cancelPoll = undefined;
    }
    // Cancelling releases waiters immediately; the consultation may finish in the background.
    if (t.cancelling) return;
    t.review = review;
    t.phase = undefined;
    t.status = 'done';
    t.ended = Date.now();
    await this.completeReview(t);
  }

  private async completeReview(t: Task): Promise<void> {
    if (this.linkSuccessor(t)) {
      t.checkFixPending = false; t.handoffPending = false; t.fixReason = undefined;
      await this.settle(t);
      return;
    }
    const count = this.lineCount(t, 'review');
    const limit = t.review?.mode === 'fix' ? this.reviewFixRounds(t.repo) : 0;
    const fix = needsReviewFix(t.review, count, limit, Boolean(t.cancelling));
    if (t.review && (t.review.mode === 'fix' || t.reviewRounds?.length) && (t.reviewRounds?.length ?? 0) <= count) {
      (t.reviewRounds ??= []).push({ ...t.review, round: count + 1, ...findingCounts(t.review.text), fix });
    }
    const round = t.reviewRounds?.[t.reviewRounds.length - 1];
    if (round?.round === count + 1) round.fix = fix;
    if (fix) {
      const original = this.continuationLine(t)[0].task;
      await this.startFix(t, 'review', reviewFixPrompt(original, t.review!.text ?? ''), count + 1, limit);
    } else {
      t.checkFixPending = false; t.handoffPending = false; t.fixReason = undefined;
      await this.settle(t);
    }
  }

  private reviewReport(t: Pick<Task, 'review' | 'reviewRounds'>): string {
    const r = t.review;
    const history = reviewHistory(t.reviewRounds);
    if (!r) return history;
    let text = r.error ? `Cross-review couldn't run: ${r.error}` :
      `Cross-review by ${r.reviewer} (${r.provider ?? r.reviewer?.split('/')[0] ?? 'unknown provider'}, ${r.sameProvider ? 'same provider — no other provider could review' : 'other provider'}): ` +
      (r.verdict === 'clean' ? 'clean' : `${r.verdict === 'issues' ? 'found issues' : 'unclear verdict'}:\n${clip(r.text ?? '', 6 * 1024)}`);
    if (r.notes?.length) text += `\n(${r.notes.join('; ')})`;
    if (r.mode === 'hold' && r.verdict === 'issues') text += `\n${REVIEW_HOLD}`;
    return [history, text].filter(Boolean).join('\n');
  }

  private recordFinal(t: Task): void {
    if (t.recorded || t.outcomePending || t.handoffPending || t.checkFixPending || t.phase) return;
    const record = taskRecord(t);
    if (!record) return;
    try { this.history.append(record); t.recorded = true; this.save(t); }
    catch (err) { log(`worker history: ${err}`); }
  }

  private async settle(t: Task): Promise<void> {
    this.recordFinal(t);
    this.save(t);
    this.render();
    for (const w of t.waiters.splice(0)) w();
    await this.promote();
  }

  /**
   * Ends a run: SIGTERM to every process in its session, then SIGKILL five
   * seconds later if any survived (a tool may trap TERM). The session — not the
   * leader's process group — because `timeout` moves the runner to a group of
   * its own and a shell command may spawn further groups or sessions.
   */
  private kill(t: Task): void {
    if (this.replaying > 0) {
      t.killPending = true; // the log is history, not now; act on it after the replay
      return;
    }
    const pid = t.pid ?? t.child?.pid;
    if (!pid) return;
    killSession(pid, 'SIGTERM');
    setTimeout(() => {
      if (sessionPids(pid).length > 0) killSession(pid, 'SIGKILL');
    }, 5000);
  }

  cancel(id: string): string {
    return this.cancelTask(id);
  }

  private cancelTask(id: string): string {
    const p = this.plans.get(id);
    if (p) {
      if (this.planFinished(p) && !this.planTasks(p).some((t) => this.taskBusy(t))) return `Plan ${id} already ${p.status}.`;
      const watch = this.watchedPlans.get(id);
      if (watch) return this.requestHostCancel(id, this.planDir(p), watch);
      return this.cancelPlanLocal(p);
    }
    const original = this.tasks.get(id);
    const t = original && this.latest(original);
    if (!t) return `No task ${id}.`;
    const watch = this.watchedTasks.get(t.id);
    if (watch && this.taskBusy(t)) {
      return this.requestHostCancel(id, t.dir, watch);
    }
    return this.cancelLocal(t, id);
  }

  private requestHostCancel(id: string, dir: string, watch: HostWatch): string {
    try {
      this.writeCancelRequest(dir, Date.now());
      watch.cancelAt ??= this.cancelRequestedAt({ dir });
    } catch (err) { return `Could not request cancellation of ${id}: ${(err as Error).message}`; }
    return `Cancelling ${id} (managed by another VS Code window's extension host, pid ${watch.supervisor}).`;
  }

  private writeCancelRequest(dir: string, at: number): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(path.join(dir, 'cancel-request'), String(at), { mode: 0o600, flag: 'wx' }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }

  private forwardCancelRequest(t: Task, at: number): void {
    const watch = this.watchedTasks.get(t.id);
    if (watch) watch.cancelAt = Math.min(at, watch.cancelAt ?? at);
    if (this.taskBusy(t)) {
      this.writeCancelRequest(t.dir, at);
      if (!watch) this.honourCancelRequest(t);
    }
  }

  private cancelRequestedAt(t: { dir: string }): number | undefined {
    try {
      const text = fs.readFileSync(path.join(t.dir, 'cancel-request'), 'utf8').trim();
      const at = Number(text);
      return text && Number.isFinite(at) ? at : undefined;
    } catch { return undefined; }
  }

  private removeCancelRequest(t: { dir: string }): void {
    try { fs.unlinkSync(path.join(t.dir, 'cancel-request')); } catch { /* already consumed */ }
  }

  private honourCancelRequest(t: Task): boolean {
    if (this.disposed || this.watchedTasks.has(t.id) || this.cancelRequestedAt(t) === undefined) return false;
    this.removeCancelRequest(t); // cancel may pump the last log bytes again
    if (!this.taskBusy(t)) return false;
    if (t.status === 'running' || t.status === 'queued') {
      t.error = 'stopped by the lead';
      this.cancelLocal(t, t.id);
    } else {
      // A saved outcome may still be about to start checks, review or a continuation.
      this.cancelledView(t);
      this.save(t);
      this.recordFinal(t);
      this.render();
      for (const wake of t.waiters.splice(0)) wake();
      void this.promote();
    }
    if (t.handedOffTo) {
      const next = this.tasks.get(t.handedOffTo);
      if (next) this.cancel(next.id);
    }
    return true;
  }

  private cancelledView(t: Task): void {
    t.status = 'cancelled'; t.cancelling = true; t.error = 'stopped by the lead'; t.ended ??= Date.now();
    t.phase = undefined; t.outcomePending = false; t.handoffPending = false; t.checkFixPending = false; t.fixReason = undefined;
  }

  private cancelPlanLocal(p: Plan): string {
    p.status = 'cancelled'; p.error = 'stopped by the lead'; p.ended = Date.now(); this.savePlan(p);
    const pid = this.planCheckChildren.get(p.id)?.pid ?? p.checkPid;
    if (pid) killSession(pid, 'SIGKILL');
    for (const t of this.planTasks(p)) if (this.taskBusy(t)) this.cancel(t.id);
    return `Cancelled plan ${p.id}; its collected changes are kept.`;
  }

  private honourPlanCancelRequest(p: Plan): boolean {
    const request = { dir: this.planDir(p) };
    if (this.disposed || this.watchedPlans.has(p.id) || this.cancelRequestedAt(request) === undefined) return false;
    this.removeCancelRequest(request);
    this.cancelPlanLocal(p);
    return true;
  }

  /** Queued tasks, pending outcomes and plans may have no log tail or other periodic activity. */
  private armCancelRequests(): void {
    if (!this.cancelRequestTimer && !this.disposed) this.cancelRequestTimer = setInterval(() => {
      try { this.pollCancelRequests(); } catch (err) { log(`agent tasks: cancellation poll failed — ${err}`); }
    }, 1000);
  }

  private pollCancelRequests(): void {
    if (this.disposed || this.restoring) return;
    for (const p of this.plans.values()) if (!this.watchedPlans.has(p.id)) this.honourPlanCancelRequest(p);
    for (const t of this.tasks.values()) if (t.status !== 'running' && this.taskBusy(t) && !this.watchedTasks.has(t.id)) this.honourCancelRequest(t);
    if ([...this.plans.values()].some((p) => !this.watchedPlans.has(p.id) && !this.planFinished(p)) ||
        [...this.tasks.values()].some((t) => !this.watchedTasks.has(t.id) && t.status !== 'running' && this.taskBusy(t))) return;
    if (this.cancelRequestTimer) clearInterval(this.cancelRequestTimer);
    this.cancelRequestTimer = undefined;
  }

  private watchCancelRequests(t: Task): void {
    t.cancelPoll ??= setInterval(() => this.honourCancelRequest(t), 500);
  }

  private cancelLocal(t: Task, id: string): string {
    if (t.status === 'queued') {
      t.status = 'cancelled';
      t.ended = Date.now();
      if (t.resetTimer) clearTimeout(t.resetTimer);
      this.recordFinal(t);
      this.save(t);
      this.render();
      for (const w of t.waiters.splice(0)) w();
      void this.promote(); // tasks chained on it fail now
      return `Cancelled ${id} before it started.`;
    }
    if (t.status !== 'running') {
      if (!this.taskBusy(t)) return `Task ${id} already ${t.status}.`;
      t.cancelling = true;
      this.save(t);
      return `Cancelled ${id}'s pending continuation; its changes so far are kept.`;
    }
    // Stays "running" until finish() has collected the changes, so wait_task waits for them.
    t.cancelling = true;
    t.error ??= 'stopped by the lead';
    if (t.phase === 'reviewing') {
      if (t.cancelPoll) clearInterval(t.cancelPoll);
      t.cancelPoll = undefined;
      t.phase = undefined;
      t.review = undefined;
      t.status = 'cancelled';
      t.ended = Date.now();
      void this.settle(t);
      return `Cancelled ${id} during cross-review; its changes so far are kept.`;
    }
    this.save(t);
    this.kill(t);
    return `Cancelling ${id}; its changes so far are still collected.`;
  }

  /** Why an unknown id is unknown — and where to look instead. */
  private unknownId(id: string): string {
    const dir = path.join(this.root(), id);
    if (fs.existsSync(dir)) {
      const j = this.readState(dir);
      if (j) {
        if (typeof j.owner === 'string' && j.owner !== this.owner) return `Task ${id} belongs to another VS Code window. Call list_tasks for this window's tasks.`;
      } else {
        return `Task ${id} was started by an older CPPO and lost when its window restarted (its log is in ${dir}). Call list_tasks for this window's tasks.`;
      }
    }
    return `Task ${id} isn't known to this window (it may be from another window, or older than ${KEEP_DAYS} days). Call list_tasks for this window's tasks.`;
  }

  /** Waits up to `seconds` for the task to end; then reports where it is. */
  async wait(id: string, seconds: number, signal?: AbortSignal, deliver = true): Promise<{ text: string; isError?: boolean }> {
    const t = this.tasks.get(id);
    if (!t) return { text: this.unknownId(id), isError: true };
    const deadline = Date.now() + Math.min(Math.max(seconds, 1), 240) * 1000;
    let current = this.latest(t);
    while (!distantReset({ status: current.status, ...this.resetWait(current) }) && (current.status === 'running' || current.status === 'queued' || this.pendingOutcome(current)) && !signal?.aborted && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const chain = this.waitChain(current);
        const wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', wake);
          for (const part of chain) {
            const index = part.waiters.indexOf(wake);
            if (index >= 0) part.waiters.splice(index, 1);
          }
          resolve();
        };
        const timer = setTimeout(wake, Math.max(1, deadline - Date.now()));
        for (const part of chain) part.waiters.push(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
      current = this.latest(t);
    }
    if (current.status === 'queued' && this.resetWait(current).waitUntil) return this.taskResult(current, id);
    if (deliver) this.markDelivered(id);
    const line = this.continuationLine(t);
    if (line.length > 1) {
      if (current.status === 'running' || current.status === 'queued' || this.pendingOutcome(current)) {
        const checks = line.filter((part) => part.checks).map((part) => `${part.id} on ${part.worker}: ${this.checkReport(part)}`).join('\n\n');
        return { text: `Task ${id} was handed off to ${current.id} on ${current.worker} (${current.phase ?? current.handoffNote ?? current.status})${this.managedBy(current.id)}; still running — call wait_task("${id}") again now.` + (checks ? `\n\n${checks}` : '') };
      }
      const header = line.slice(0, -1).map((part, i) => {
        const minutes = Math.round(((part.ended ?? Date.now()) - (part.launched ?? part.started)) / 60_000);
        return `${part.id} on ${part.worker}: ${line[i + 1].lineReason === 'checks' ? 'checks failed' : line[i + 1].lineReason === 'review' ? 'review findings' : this.quotaDescription(part)} after ${minutes} min${part.quota?.until ? ` (resets ${resetTime(part.quota.until)})` : ''} → ${line[i + 1].id} on ${line[i + 1].worker}`;
      }).join('\n');
      const includeDiff = inlineDiff(line.map((part) => part.patchFile ? fs.readFileSync(part.patchFile, 'utf8') : ''));
      return {
        text: `Task ${id}: ${current.status} — continuation line.\n${header}\n\n` + line.map((part) => this.taskResult(part, id, true, includeDiff).text).join('\n\n') +
          `\n\n${this.reviewReport(current)}\n` +
          `\nReview the diffs (read them with show_diff before applying); if they should land, call apply_task_changes with task_id "${id}".`,
        isError: current.status === 'failed' && !current.result,
      };
    }
    return this.taskResult(t, id);
  }

  private taskResult(t: Task, id: string, handedOff = false, includeDiff?: boolean): { text: string; isError?: boolean } {
    const secs = Math.round(((t.ended ?? Date.now()) - (t.launched ?? t.started)) / 1000);
    if (t.status === 'queued') {
      const reset = this.resetWait(t);
      if (reset.waitUntil) return { text: `Task ${id} is queued${this.managedBy(t.id)} — waiting for a reset until ${resetTime(reset.waitUntil)}: ${reset.waitReason}. CPPO will re-route automatically. ${distantReset({ status: t.status, ...reset }) ? "You don't need to keep waiting." : 'Call wait_task again now and keep waiting.'}` };
      return { text: `Task ${id} is queued${this.managedBy(t.id)}${t.after ? ` — it starts when ${t.after} is done` : ' — waiting for a free slot'} — call wait_task again now.` };
    }
    if (t.status === 'running' || this.pendingOutcome(t)) {
      return { text: `Task ${id} is still running${this.managedBy(t.id)}${t.phase ? ` — ${t.phase}` : ''} (${secs} s, ${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'}, ${t.toolUses} tool calls; last: ${t.lastAction ?? '—'}). Still running — call wait_task again now; don't report to the user yet.` };
    }
    let diff = '';
    if (t.patchFile) {
      const full = fs.readFileSync(t.patchFile, 'utf-8');
      diff = compactDiff(full, id, t.patchFile, includeDiff ?? inlineDiff([full]));
    }
    const stopped = t.status !== 'done' && Boolean(t.result);
    return {
      text: [
        `Task ${t.id}: ${t.status}${this.managedBy(t.id)}${t.error ? ` (${t.error})` : ''} — ${t.worker}, ${secs} s, ${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'}${t.costUsd !== undefined ? `, ~$${t.costUsd.toFixed(3)} by Claude Code's estimate` : ''}.` +
          (t.after ? ` Built on ${t.after}.` : '') + (t.handoffNote ? ` ${t.handoffNote}.` : '') +
          (t.snapshotNote ? `\n${t.snapshotNote}` : ''),
        `\nWorker's report:\n${t.report ?? '(none)'}`,
        this.checkReport(t),
        this.checkHint(t),
        t.patchFile
          ? `\nChanges (against ${t.after ? `the result of ${t.after}` : "HEAD + the user's uncommitted changes at start"}):\n${diff}`
          : '\nNo file changes.',
        t.sideEffects?.length
          ? `\nCreated by commands, NOT included (build output, caches…): ${t.sideEffects.slice(0, 20).join(', ')}${t.sideEffects.length > 20 ? ` and ${t.sideEffects.length - 20} more` : ''}.`
          : '',
        stopped && !t.report && t.lastText ? `\nIts last message before it was stopped:\n${t.lastText.slice(0, 3000)}` : '',
        !handedOff ? this.reviewReport(t) : '',
        !handedOff && t.patchFile ? `\nReview the diff (read it with show_diff before applying); if it should land, call apply_task_changes with task_id "${id}".` : '',
        stopped && !handedOff
          ? `\nIt didn't finish, but its changes so far are kept: apply them, or continue with start_task and after: "${id}" ` +
            '(the follow-up starts from them and is told where this run stopped).'
          : '',
      ].join('\n'),
      isError: t.status === 'failed' && !t.result,
    };
  }

  /** The chain ending at `t`, oldest first. */
  private chain(t: Task): Task[] {
    const out: Task[] = [];
    const seen = new Set<string>();
    const visit = (part: Task) => {
      if (seen.has(part.id)) return;
      seen.add(part.id);
      for (const id of this.afterIds(part.after)) {
        const prev = this.tasks.get(id);
        if (prev) visit(prev);
      }
      out.push(part);
    };
    visit(t);
    return out;
  }

  private rootBases(parts: Task[]): string[] {
    // A part whose predecessors aren't in the line (none, or their records were pruned) starts from its own base.
    const ids = new Set(parts.map((part) => part.id));
    return [...new Set(parts.filter((part) => !this.afterIds(part.after).some((id) => ids.has(id))).map((part) => part.base))];
  }

  private async includedBase(target: ApplyTarget, included: Set<string>, ref: string): Promise<{ commit: string; conflicts: string[] }> {
    // Keep applied ancestors when finding roots; their results also belong in the base.
    const roots = target.plan ? [target.plan.base] : this.rootBases(target.parts);
    const base = await mergeCommits(target.repo, roots, `${ref}/roots/${target.id}`);
    const present = target.parts.filter((part) => included.has(part.id));
    const ancestors = new Set(present.flatMap((part) => this.chain(part).filter((prev) => prev.id !== part.id).map((prev) => prev.id)));
    const maximal = present.filter((part) => !ancestors.has(part.id));
    const merged = await mergeCommits(target.repo, [base.commit, ...maximal.map((part) => part.result!)], `${ref}/base/${target.id}`);
    return { commit: merged.commit, conflicts: [...new Set([...base.conflicts, ...merged.conflicts])] };
  }

  private continuation(t: Task): string {
    const preds = this.afterIds(t.after).map((id) => this.tasks.get(id)).filter((p): p is Task => !!p);
    if (preds.length === 1) return continuation(preds[0], t);
    return preds.filter((p) => p.status !== 'done').map((p) =>
      `\nPredecessor ${p.id} (${p.worker}) stopped before finishing (${p.error ?? p.status}); its changes so far are in this copy.\n` +
      (p.lastText ? `Last message: ${clip(p.lastText, 1000)}\n` : '')).join('');
  }

  private readonly applyCheckJobs = new Map<string, ApplyCheckJob>();

  private stopApplyCheck(job: ApplyCheckJob): void {
    job.cancelled = true;
    if (job.child?.pid) killSession(job.child.pid, 'SIGKILL');
  }

  private async combinedChecks(repo: string, ids: string[], result: string, dir: string, ref: string, config: CheckConfig): Promise<ApplyCheckJob> {
    const key = [...ids].sort().join(',');
    const tree = (await git(repo, ['rev-parse', `${result}^{tree}`])).trim();
    let job = this.applyCheckJobs.get(repo);
    let previous: ApplyCheckJob | undefined;
    if (job && (job.ids !== key || job.tree !== tree || job.configKey !== JSON.stringify(config))) {
      this.stopApplyCheck(job);
      previous = job;
      job = undefined;
    }
    if (!job) {
      const checkDir = fs.mkdtempSync(path.join(dir, 'combined-'));
      await retainCommit(repo, `${ref}-checks/${path.basename(checkDir)}`, result);
      job = { ids: key, tree, result, command: config.command, configKey: JSON.stringify(config), started: Date.now(), cancelled: false, done: Promise.resolve() };
      const running = job;
      this.applyCheckJobs.set(repo, running);
      // Replacement cleanup is part of the job, so it cannot hold the apply queue past the wait limit.
      running.done = (previous?.done ?? Promise.resolve()).then(() => runTaskChecks({ id: key, repo, result, dir: checkDir,
        cacheRoot: path.join(workingRoot(), 'check-cache'), command: config.command,
        timeoutMs: config.minutes * 60_000, round: 0,
        visual: config.visual, task: `Combined result of ${ids.join(', ')}.\n` + ids.map((id) => this.tasks.get(id)?.task ?? this.plans.get(id)?.title ?? '').join('\n'),
        reviewVisual: this.quota?.reviewVisual,
        cancelled: () => running.cancelled || this.disposed,
        onSpawn: (child) => {
          running.child = child;
          child.once('close', () => { if (running.child === child) running.child = undefined; });
          if (running.cancelled || this.disposed) this.stopApplyCheck(running);
        },
      })).then((verdict) => { running.verdict = verdict; }).catch((err) => {
        running.verdict = { command: config.command, passed: false, exitCode: null, timedOut: false,
          ms: Date.now() - running.started, round: 0, tail: (err as Error).message, error: (err as Error).message };
      }).finally(() => {
        running.child = undefined;
        try {
          // Captures referenced by the verdict must survive until task cleanup.
          if (!running.verdict?.visualOut) fs.rmSync(checkDir, { recursive: true, force: true });
        }
        catch (err) { log(`agent apply checks: cleanup failed — ${err}`); }
      });
    }
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([job.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, 200_000); })]); }
    finally { if (timer) clearTimeout(timer); }
    // Deliver a failed verdict once, then allow a retry of the same tree and command.
    if (job.verdict && !job.verdict.passed && this.applyCheckJobs.get(repo) === job) this.applyCheckJobs.delete(repo);
    return job;
  }

  /**
   * Applies a finished task's changes to the user's working tree (not the
   * index), after a dry run. For a chained task, everything in its chain that
   * isn't applied yet comes along — its own diff alone builds on changes the
   * tree doesn't have.
   */
  private applying: Promise<unknown> = Promise.resolve();

  apply(id: string | string[], acceptReview = false, resolve = false, checks = true): Promise<{ text: string; isError?: boolean }> {
    const run = this.applying.catch(() => undefined).then(() => this.applyNow(id, acceptReview, resolve, checks));
    this.applying = run;
    return run;
  }

  private async applyNow(id: string | string[], acceptReview: boolean, resolve: boolean, checks: boolean): Promise<{ text: string; isError?: boolean }> {
    const combined = Array.isArray(id);
    const ids = typeof id === 'string' ? [id] : id;
    if (!ids.length || ids.some((key) => typeof key !== 'string' || !key) || new Set(ids).size !== ids.length) return { text: 'Pass task_id or a nonempty list of different task_ids.', isError: true };
    const targets: ApplyTarget[] = [];
    for (const key of ids) {
      const p = this.plans.get(key);
      if (p) {
        if (p.status !== 'done' || this.planTasks(p).some((t) => this.taskBusy(t)) || !p.result) return { text: `Plan ${key} is ${p.status}; wait for it to finish first.`, isError: true };
        if (p.applied) { this.markDelivered(key); return { text: `Plan ${key} was already applied.`, isError: true }; }
        targets.push({ id: key, repo: p.repo, base: p.base, result: p.result, parts: this.currentPlanTasks(p), plan: p });
        continue;
      }
      const original = this.tasks.get(key);
      const t = original && this.latest(original);
      if (!t) return { text: this.unknownId(key), isError: true };
      const parts = this.chain(t);
      const active = parts.find((part) => part.status === 'running' || part.status === 'queued' || part.handoffPending || part.outcomePending);
      if (active) return { text: `Task ${active.id} is still running; wait for it to end first.`, isError: true };
      if (!t.result) return { text: `Task ${key} ${t.status} before it changed anything.`, isError: true };
      if (t.applied) { this.markDelivered(key); return { text: `Task ${key} was already applied.`, isError: true }; }
      const missing = parts.find((part) => !part.result);
      if (missing) return { text: `Task ${missing.id} has no collected result; it can't be applied.`, isError: true };
      targets.push({ id: key, repo: t.repo, base: parts[0].base, result: t.result, parts });
    }
    const repo = targets[0].repo;
    if (targets.some((target) => target.repo !== repo)) return { text: 'All tasks must use the same repository.', isError: true };
    if (combined || targets.some((target) => target.plan)) await requireMergeTree(repo);
    const parts = [...new Map(targets.flatMap((target) => target.parts).map((part) => [part.id, part])).values()].filter((part) => !part.applied);
    const held = parts.find((part) => part.review?.mode === 'hold' && part.review.verdict === 'issues');
    const heldPlan = targets.find((target) => target.plan?.review?.mode === 'hold' && target.plan.review.verdict === 'issues');
    if (!acceptReview && (held || heldPlan)) return { text: `${heldPlan ? 'Plan ' + heldPlan.id : 'Task ' + held!.id}: ${REVIEW_HOLD}`, isError: true };
    const first = targets[0];
    const dir = first.plan ? this.planDir(first.plan) : this.tasks.get(first.id)!.dir;
    const ref = first.plan ? `refs/cppo/plans/${first.id}/apply` : `refs/cppo/tasks/${first.id}/apply`;
    for (const target of targets) {
      const unresolved = await conflictMarkers(repo, target.result,
        [...(target.plan?.conflictedFiles ?? []), ...target.parts.flatMap((part) => part.conflictedFiles ?? [])]);
      if (unresolved.length) return { text: `Unresolved conflict markers in ${target.id}: ${unresolved.join(', ')}; nothing applied.`, isError: true };
    }
    const file = path.join(dir, 'apply.patch');
    let patch = '';
    let usedMerge = combined;
    let snapshot: string | undefined;
    let result = first.result;
    let conflictText = '';
    const conflictedFiles = new Set<string>();
    const conflictReply = () => ({ text: `The merge has conflicts; nothing applied.\n${conflictText}pass resolve: true to have a worker merge it onto your current files`, isError: true });
    const included = new Set(targets.flatMap((target) => target.parts).filter((part) => part.applied).map((part) => part.id));
    const baseFor = async (target: ApplyTarget) => {
      const base = await this.includedBase(target, included, ref);
      target.base = base.commit;
      if (base.conflicts.length) {
        base.conflicts.forEach((file) => conflictedFiles.add(file));
        conflictText += `${target.id}: starting snapshots or included ancestors conflict in ${base.conflicts.join(', ')}\n`;
      }
      return base.conflicts.length > 0;
    };
    // Keep the established exact-patch path for one task or plan.
    if (!usedMerge) {
      if (await baseFor(first)) {
        if (!resolve) return conflictReply();
        usedMerge = true;
      }
      patch = await git(repo, ['diff', '--binary', first.base, result]);
      fs.writeFileSync(file, patch, { mode: 0o600 });
      if (patch.trim()) {
        try { await git(repo, ['apply', '--check', '--whitespace=nowarn', file]); }
        catch { usedMerge = true; }
      }
    }
    if (usedMerge) {
      await requireMergeTree(repo);
      const snapDir = fs.mkdtempSync(path.join(dir, 'apply-'));
      try { snapshot = (await this.snapshot(repo, snapDir, [], ref + '-current')).commit; }
      finally { fs.rmSync(snapDir, { recursive: true, force: true }); }
      result = snapshot;
      for (const target of targets) {
        if (combined && await baseFor(target) && !resolve) return conflictReply();
        const merged = await mergeTree(repo, result, target.result, target.base, ref);
        merged.conflicts.forEach((file) => conflictedFiles.add(file));
        if (merged.conflicts.length) conflictText += `${target.id}: ${merged.conflicts.join(', ')}\n`;
        result = await treeCommit(repo, merged.tree, [result, target.result], ref + '-merged', 'agent task combined apply');
        target.parts.forEach((part) => included.add(part.id));
      }
      if (conflictText) {
        if (resolve) return this.resolveApply(ids, targets, snapshot, result, conflictText, [...conflictedFiles]);
        return conflictReply();
      }
      patch = await git(repo, ['diff', '--binary', snapshot, result]);
      fs.writeFileSync(file, patch, { mode: 0o600 });
    }
    let combinedCheckReport = '';
    if ((combined || first.plan) && checks && (this.checkSettings(repo).command || this.checkSettings(repo).visual)) {
      const config = this.checkSettings(repo);
      const checkCommand = config.command || config.visual?.command || 'visual checks';
      const checkDir = fs.mkdtempSync(path.join(dir, 'apply-'));
      try {
        if (!usedMerge) {
          snapshot = (await this.snapshot(repo, checkDir, [], ref + '-current')).commit;
          const env = { GIT_INDEX_FILE: path.join(checkDir, 'apply-index') };
          await git(repo, ['read-tree', snapshot], env);
          if (patch.trim()) await git(repo, ['apply', '--cached', '--binary', file], env);
          const tree = (await git(repo, ['write-tree'], env)).trim();
          result = await treeCommit(repo, tree, [snapshot, first.result], ref + '-merged', 'agent plan combined apply');
        }
      } finally { fs.rmSync(checkDir, { recursive: true, force: true }); }
      const currentTree = (await git(repo, ['rev-parse', `${snapshot}^{tree}`])).trim();
      const planChecked = targets.length === 1 && first.plan?.checks?.passed && JSON.stringify(first.plan.checkConfig) === JSON.stringify(config) &&
        currentTree === (await git(repo, ['rev-parse', `${first.base}^{tree}`])).trim();
      let visualReport = visualCheckReport(first.plan?.checks?.visual);
      if (!planChecked) {
        const job = await this.combinedChecks(repo, ids, result, dir, ref, config);
        if (this.disposed || job.cancelled) return { text: 'Combined checks stopped; nothing applied. Call apply_task_changes again.', isError: true };
        if (!job.verdict) return { text: `Checking the combined result (\`${checkCommand}\`, ${Math.floor((Date.now() - job.started) / 1000)} s so far); call apply_task_changes again with the same arguments to apply when it passes.` };
        if (!job.verdict.passed) {
          if (resolve) return this.resolveApply(ids, targets, snapshot!, result, `Combined checks failed: ${job.verdict.command || checkCommand}\n${job.verdict.tail}\n${visualCheckReport(job.verdict.visual)}`, [],
            job.verdict.visualOut ? [path.dirname(job.verdict.visualOut)] : []);
          return { text: `Combined checks failed; nothing applied.\n${job.verdict.tail}\n${visualCheckReport(job.verdict.visual)}\nPass resolve: true to have a worker fix the combined result, or checks: false to apply anyway.`, isError: true };
        }
        visualReport = visualCheckReport(job.verdict.visual);
        const verifyDir = fs.mkdtempSync(path.join(dir, 'apply-'));
        let latestTree: string;
        try {
          const latest = (await this.snapshot(repo, verifyDir, [], ref + '-current')).commit;
          latestTree = (await git(repo, ['rev-parse', `${latest}^{tree}`])).trim();
        } finally { fs.rmSync(verifyDir, { recursive: true, force: true }); }
        if (latestTree !== currentTree) return { text: 'Your files changed during combined checks; nothing applied. Call apply_task_changes again with the same arguments to check the updated result.' };
      }
      combinedCheckReport = ' Combined checks passed.' + (visualReport ? '\n\n' + visualReport : '');
    }
    if (patch.trim()) {
      try {
        await git(repo, ['apply', '--check', '--whitespace=nowarn', file]);
        await git(repo, ['apply', '--whitespace=nowarn', file]);
      } catch (err) {
        return { text: `The changes no longer apply cleanly (the files changed since the task started): ${(err as Error).message}\nThe patch is at ${file}.`, isError: true };
      }
    }
    this.markApplied(parts);
    for (const key of ids) this.markDelivered(key);
    for (const target of targets) if (target.plan) {
      target.plan.applied = true;
      if (this.watchedPlans.has(target.id)) this.saveReceipt(this.planFile(target.id), { deliveredAt: Date.now(), applied: true });
      else this.savePlan(target.plan);
    }
    this.render();
    if (!patch.trim()) return { text: `Nothing to apply: ${[...new Set([...ids, ...parts.map((part) => part.id)])].join(', ')} changed no files.${usedMerge ? ' Used a 3-way merge.' : ''}${combinedCheckReport}` };
    const files = (await git(repo, ['diff', '--name-only', usedMerge ? snapshot! : first.base, usedMerge ? result : first.result])).trim().split('\n').filter(Boolean);
    log(`agent task ${ids.join(', ')}: applied to ${repo} (${parts.map((part) => part.id).join(' → ')}, ${files.length} files)`);
    return { text: `Applied ${ids.length > 1 ? 'tasks ' + ids.join(', ') : first.plan ? 'plan ' + first.id : parts.length > 1 ? 'the chain ' + parts.map((part) => part.id).join(' → ') : 'task ' + first.id} to the working tree (not staged): ${files.join(', ')}.${usedMerge ? ' Used a 3-way merge.' : ''}${combinedCheckReport}` };
  }

  private markApplied(parts: Task[], seen = new Set<string>()): void {
    for (const part of parts) {
      if (seen.has(part.id)) continue;
      seen.add(part.id);
      part.deliveredAt = Date.now();
      if (!part.applied) { part.applied = true; this.recordApplied(part); }
      if (this.watchedTasks.has(part.id)) this.saveReceipt(path.join(part.dir, 'task.json'), { deliveredAt: part.deliveredAt, applied: true });
      else this.save(part);
      for (const id of part.resolves ?? []) {
        const p = this.plans.get(id);
        if (p) {
          p.applied = true; p.deliveredAt = Date.now();
          if (this.watchedPlans.has(id)) this.saveReceipt(this.planFile(id), { deliveredAt: p.deliveredAt, applied: true });
          else this.savePlan(p);
          this.markApplied(this.currentPlanTasks(p), seen);
        }
        const original = this.tasks.get(id);
        if (original) this.markApplied(this.chain(this.latest(original)), seen);
      }
    }
  }

  private async resolveApply(ids: string[], targets: Array<{ id: string; repo: string; parts: Task[]; plan?: Plan }>, base: string, overlay: string, issue: string, conflictedFiles: string[] = [], visualInputs?: string[]): Promise<{ text: string; isError?: boolean }> {
    const parts = [...new Map(targets.flatMap((target) => target.parts).map((part) => [part.id, part])).values()];
    const author = parts[parts.length - 1];
    const task = 'Merge these tasks onto the user\'s current files; resolve every conflict marker keeping both sides\' intent; the user\'s side is their current files; build/verify as usual.\n\n' +
      issue + '\n\n' + targets.map((target) => `Task ${target.id}:\n` + target.parts.map((part) => `${clip(part.task, 6000)}\nOriginal report (${part.worker}): ${clip(part.report ?? '(none)', 3000)}`).join('\n\n')).join('\n\n');
    const next = await this.startRepair(clip(task, 90_000), author?.worker, { id: this.newTaskId(), repo: targets[0].repo, base, overlay, resolves: ids, conflictedFiles, visualInputs, lineReason: 'resolve', role: author?.role ?? 'implement' });
    const t = this.tasks.get(next.id)!;
    return { text: `${t.status === 'queued' ? 'Queued' : 'Started'} task ${next.id} on ${t.worker} to resolve ${ids.join(', ')}; nothing applied. Call wait_task with task_id "${next.id}".` };
  }

  private async startRepair(task: string, worker: string | undefined, opts: StartOptions): Promise<{ id: string }> {
    if (!this.starter) throw new Error('The task router is not ready.');
    // A disabled worker can be replaced through the normal implement role and its fallbacks.
    if (worker) {
      try { return await this.starter({ task, worker }, opts); }
      catch (err) {
        if (opts.id && this.tasks.has(opts.id)) return { id: opts.id };
        log(`agent task repair: ${worker} unavailable — ${(err as Error).message}`);
      }
    }
    return this.starter({ task, role: 'implement' }, opts);
  }

  private planFile(id: string): string { return path.join(this.root(), 'plans', `${id}.json`); }
  private planDir(p: Plan): string { return path.join(this.root(), 'plans', p.id); }
  private planCancelled(p: Plan): boolean { return p.status === 'cancelled'; }
  private planFinished(p: Plan): boolean { return ['done', 'failed', 'cancelled'].includes(p.status); }

  private savePlan(p: Plan): void {
    if (this.watchedPlans.has(p.id)) return;
    if (!this.planFinished(p)) this.armCancelRequests();
    fs.mkdirSync(this.planDir(p), { recursive: true, mode: 0o700 });
    const tmp = this.planFile(p.id) + `.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
    fs.renameSync(tmp, this.planFile(p.id));
    try { this.lessonHistory.capture(p); } catch { log('review lessons: could not save plan review'); }
    this.onDidChange.fire();
  }

  private savedPlans(): Plan[] {
    const plans: Plan[] = [];
    try {
      for (const name of fs.readdirSync(path.join(this.root(), 'plans'))) {
        if (!/^p[a-z0-9]+\.json$/.test(name)) continue;
        const p = this.readPlan(name.slice(0, -5));
        if (p) plans.push(p);
      }
    } catch { /* no plans */ }
    return plans;
  }

  private readPlan(id: string): Plan | undefined {
    try {
      const p = JSON.parse(fs.readFileSync(this.planFile(id), 'utf8')) as Plan;
      if (Array.isArray(p.steps) && Array.isArray(p.taskIds) && p.base && p.repo && p.id === id) return p;
    } catch { /* unfinished or unrelated record */ }
    return undefined;
  }

  private restorePlans(): void {
    for (const p of this.savedPlans()) if (p.owner === this.owner) {
      this.plans.set(p.id, p);
      if (!this.planFinished(p)) this.watchPlan(p);
    }
  }

  async startPlan(args: { title?: string; context?: string; steps: unknown; review?: boolean }): Promise<{ id: string }> {
    const steps = planSteps(args.steps);
    await this.recovery;
    if (!this.starter) throw new Error('The task router is not ready.');
    const repo = await workspaceRepoRoot();
    await requireMergeTree(repo);
    const id = `p${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const dir = path.join(this.root(), 'plans', id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mentioned = mentionedFiles(repo, [args.context, ...steps.flatMap((step) => [step.task, step.context])].filter(Boolean).join('\n'));
    const snap = await this.snapshot(repo, dir, mentioned, `refs/cppo/plans/${id}/base`);
    const p: Plan = { id, owner: this.owner, repo, title: args.title?.trim() || 'Agent plan', context: args.context,
      steps, base: snap.commit, snapshotNote: snap.note, started: Date.now(), status: 'running', supervisor: process.pid, supervisorStarted: this.hostStarted, reviewEnabled: args.review !== false,
      checkConfig: this.checkSettings(repo), fixRound: 0, notes: [snap.copied, snap.note].filter((note): note is string => !!note), taskIds: [] };
    this.plans.set(id, p);
    this.savePlan(p);
    try { await this.advancePlan(p, true); }
    catch (err) {
      this.plans.delete(id);
      try { await deleteRefs(repo, `refs/cppo/plans/${id}`); }
      catch (cleanup) { log(`agent plan ${id}: removing rejected plan refs failed — ${cleanup}`); }
      fs.rmSync(this.planFile(id), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    return { id };
  }

  private planTasks(p: Plan): Task[] {
    return [...this.tasks.values()].filter((t) => t.planId === p.id);
  }

  private currentPlanTasks(p: Plan): Task[] {
    const ids = [...p.steps.map((step) => step.taskId), ...(p.integrationTasks ?? this.planTasks(p).filter((t) => t.planKind !== 'step').map((t) => t.id))];
    const parts = ids.flatMap((id) => {
      const t = id && this.tasks.get(id);
      return t ? this.chain(this.latest(t)) : [];
    });
    return [...new Map(parts.map((t) => [t.id, t])).values()];
  }

  private syncPlan(p: Plan): void {
    for (const t of this.planTasks(p)) if (!p.taskIds.includes(t.id)) p.taskIds.push(t.id);
    for (const step of p.steps) {
      const t = step.taskId && this.tasks.get(step.taskId);
      if (t) step.taskId = this.latest(t).id;
    }
    if (p.workTask) {
      const t = this.tasks.get(p.workTask);
      if (t) p.workTask = this.latest(t).id;
    }
    this.savePlan(p);
  }

  private advancePlans(): void {
    if (!this.starter || this.disposed || this.restoring) return;
    for (const p of this.plans.values()) if (!this.planFinished(p)) void this.advancePlan(p);
  }

  private advancePlan(p: Plan, initialStart = false): Promise<void> {
    const existing = this.planRuns.get(p.id);
    if (existing) { this.planDirty.add(p.id); return existing; }
    const run = Promise.resolve().then(() => this.drivePlan(p, initialStart)).catch((err) => {
      if (initialStart && err instanceof TaskStartValidationError && !this.planTasks(p).length) throw err;
      if (this.planCancelled(p) || this.disposed) return;
      p.status = 'failed'; p.ended = Date.now(); p.error = (err as Error).message;
      this.savePlan(p);
    }).finally(() => {
      this.planRuns.delete(p.id);
      if (this.planDirty.delete(p.id) && !this.planFinished(p) && !this.disposed) void this.advancePlan(p);
    });
    this.planRuns.set(p.id, run);
    return run;
  }

  private pendingOutcome(t: Task): boolean {
    return this.watchedTasks.has(t.id) ? !!t.checkFixPending || !!t.outcomePending : !!t.handoffPending;
  }

  private taskBusy(t: Task): boolean {
    return t.status === 'queued' || t.status === 'running' || this.pendingOutcome(t) || !!t.checkFixPending || !!t.outcomePending;
  }

  private newTaskId(): string { return `t${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`; }

  private async startPlanStep(p: Plan, step: PlanStep): Promise<void> {
    if (!step.taskId) {
      step.taskId = this.newTaskId();
      p.taskIds.push(step.taskId);
      this.savePlan(p); // Reserve the id before start() can launch or persist a process.
    }
    const predecessors = (step.after ?? []).map((key) => p.steps.find((s) => s.key === key)!.taskId!);
    await this.starter!({ ...step, context: [p.context, step.context].filter(Boolean).join('\n\n') || undefined, review: false,
      after: predecessors.length ? predecessors : undefined }, {
      id: step.taskId, repo: p.repo, base: predecessors.length ? undefined : p.base, snapshotNote: p.snapshotNote,
      planId: p.id, planKey: step.key, planKind: 'step', review: false,
    });
    // Cancellation can arrive while team consent or routing is waiting.
    if (p.status === 'cancelled') this.cancel(step.taskId);
  }

  private async startPlanWork(p: Plan, kind: 'integration' | 'checks' | 'review', task: string, base: string, worker?: string): Promise<void> {
    if (!p.workTask) {
      p.workTask = this.newTaskId(); p.workKind = kind;
      (p.integrationTasks ??= []).push(p.workTask);
      p.taskIds.push(p.workTask); this.savePlan(p);
    }
    try {
      await this.startRepair(task, worker, { id: p.workTask, repo: p.repo, base,
        planId: p.id, planKind: kind, role: kind === 'checks' ? 'test-and-fix' : 'implement',
        conflictedFiles: p.conflictedFiles,
        lineReason: kind, checks: false, review: false, context: p.context ? clip(p.context, 24_000) : undefined });
    } catch (err) {
      if (kind !== 'review') throw err;
      const never = p.workTask && !this.tasks.has(p.workTask) ? p.workTask : undefined;
      if (never) { p.taskIds = p.taskIds.filter((x) => x !== never); p.integrationTasks = (p.integrationTasks ?? []).filter((x) => x !== never); }
      if (!this.planCancelled(p) && !this.disposed) this.finishPlanReviewFix(p, 'start', (err as Error).message);
      return;
    }
    if (p.status === 'cancelled') this.cancel(p.workTask);
  }

  private finishPlanReviewFix(p: Plan, action: 'start' | 'finish', reason: string): void {
    const round = p.reviewRounds?.[p.reviewRounds.length - 1];
    if (round) round.fix = false;
    // The checked result and its review remain valid when an optional fix fails.
    p.notes.push(`review fix could not ${action}: ${reason}`);
    p.workTask = undefined; p.workKind = undefined;
    p.status = 'done'; p.ended = Date.now();
    this.savePlan(p);
  }

  private async drivePlan(p: Plan, initialStart = false): Promise<void> {
    if (this.planFinished(p) || this.disposed || this.restoring || !this.starter) return;
    if (this.hostAlive(this.planSupervisor(p))) { this.watchPlan(p); return; }
    p.supervisor = process.pid;
    p.supervisorStarted = this.hostStarted;
    if (this.honourPlanCancelRequest(p)) return;
    if (p.checkPid) { killSession(p.checkPid, 'SIGKILL'); p.checkPid = undefined; }
    this.syncPlan(p);
    // Launch in graph order; queued tasks use the ordinary slot and predecessor rules.
    let progress = true;
    let attempted = p.taskIds.length > 0 || p.steps.some((step) => !!step.error);
    while (progress) {
      progress = false;
      for (const step of p.steps) {
        if (this.planCancelled(p) || this.disposed) return;
        if (step.error || (step.taskId && this.tasks.has(step.taskId))) continue;
        if ((step.after ?? []).some((key) => {
          const pred = p.steps.find((s) => s.key === key)!;
          const t = pred.taskId && this.tasks.get(pred.taskId);
          return !!pred.error || !t || (!this.taskBusy(this.latest(t)) && this.latest(t).status !== 'done');
        })) continue;
        const firstAttempt = !attempted;
        attempted = true;
        try { await this.startPlanStep(p, step); }
        catch (err) {
          if (initialStart && firstAttempt && err instanceof TaskStartValidationError) throw err;
          step.error = (err as Error).message;
          if (step.taskId && !this.tasks.has(step.taskId)) {
            p.taskIds = p.taskIds.filter((id) => id !== step.taskId);
            step.taskId = undefined;
          }
          this.savePlan(p);
        }
        progress = true;
      }
    }
    this.syncPlan(p);
    const tasks = p.steps.map((step) => step.taskId && this.tasks.get(step.taskId)).filter((t): t is Task => !!t);
    const failures = p.steps.filter((step) => {
      const t = step.taskId && this.tasks.get(step.taskId);
      return step.error || (t && !this.taskBusy(t) && t.status !== 'done');
    });
    if (failures.length) {
      p.error = failures.map((step) => `Step ${step.key}: ${step.error ?? `${this.tasks.get(step.taskId!)!.status}${this.tasks.get(step.taskId!)!.result ? ' before finishing' : ' without a result'}; retry it with retry_plan_step.`}`).join('\n');
      const dependents = new Set(failures.map((step) => step.key));
      let changed = true;
      while (changed) {
        changed = false;
        for (const step of p.steps) if (!dependents.has(step.key) && step.after?.some((key) => dependents.has(key))) { dependents.add(step.key); changed = true; }
      }
      for (const step of p.steps) if (!failures.includes(step) && dependents.has(step.key)) {
        if (step.taskId) this.cancel(step.taskId);
        else step.error = 'Cancelled because a predecessor failed.';
      }
      if (!tasks.some((t) => this.taskBusy(t))) { p.status = 'failed'; p.ended = Date.now(); }
      this.savePlan(p); return;
    }
    if (tasks.length !== p.steps.length || tasks.some((t) => this.taskBusy(t))) return;
    const leaves = p.steps.filter((step) => !p.steps.some((other) => other.after?.includes(step.key)));
    const leafTasks = leaves.map((step) => this.tasks.get(step.taskId!)!);
    const last = [...leafTasks].sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))[0];
    if (p.workTask) {
      const t = this.tasks.get(p.workTask);
      if (!t) {
        // Recovery after reserving the id: recreate the same work from the persisted result.
        if (p.workKind === 'checks') await this.startPlanWork(p, 'checks', this.planFixPrompt(p), p.result!, last?.worker);
        else if (p.workKind === 'review') await this.startPlanWork(p, 'review', this.planReviewFixPrompt(p), p.result!, last?.worker);
        else await this.startPlanWork(p, 'integration', this.planIntegrationPrompt(p), p.result!);
        return;
      }
      if (this.taskBusy(t)) return;
      try {
        if (t.result) {
          const unresolved = await conflictMarkers(p.repo, t.result, p.conflictedFiles ?? []);
          if (unresolved.length) throw new Error(`Unresolved conflict markers in plan ${p.id}: ${unresolved.join(', ')}.`);
        }
        if (!t.result || t.status !== 'done') throw new Error(`Plan ${p.workKind} task ${t.id} ${t.status}: ${t.error ?? 'did not finish'}`);
      } catch (err) {
        if (p.workKind !== 'review') throw err;
        if (this.planCancelled(p) || this.disposed) return;
        this.finishPlanReviewFix(p, 'finish', (err as Error).message);
        return;
      }
      p.result = t.result;
      await retainCommit(p.repo, `refs/cppo/plans/${p.id}/result`, p.result);
      if (this.planCancelled(p) || this.disposed) return;
      p.notes.push(`${p.workKind === 'checks' ? 'Check fix' : p.workKind === 'review' ? 'Review fix' : 'Integration'} by ${t.worker}: ${t.id}. ${clip(t.report ?? '', 1500)}`);
      if (p.workKind === 'review') {
        const round = p.reviewRounds?.[p.reviewRounds.length - 1];
        if (round) round.answer = clip(this.continuationLine(t).map((part) => findingsAnswer(part.report)).filter(Boolean).join('\n\n'), 8 * 1024);
        p.review = undefined;
        p.fixRound = 0;
      }
      if (this.reviewMode(p.repo) === 'fix' || p.reviewRounds?.length) p.reviewWorker = t.worker;
      p.workTask = undefined; p.workKind = undefined; p.checks = undefined; p.status = 'checking';
      this.savePlan(p);
    }
    if (!p.result) {
      p.status = 'integrating'; this.savePlan(p);
      const merged = await mergeCommits(p.repo, leafTasks.map((t) => t.result!), `refs/cppo/plans/${p.id}/integration`);
      if (this.planCancelled(p) || this.disposed) return;
      p.result = merged.commit;
      p.conflictedFiles = [...new Set([...this.currentPlanTasks(p).flatMap((t) => t.conflictedFiles ?? []), ...merged.conflicts])];
      await retainCommit(p.repo, `refs/cppo/plans/${p.id}/result`, p.result);
      if (this.planCancelled(p) || this.disposed) return;
      if (merged.conflicts.length) {
        p.notes.push(`Merge conflicts in: ${merged.conflicts.join(', ')}.`);
        p.workTask = this.newTaskId(); p.workKind = 'integration'; p.taskIds.push(p.workTask); (p.integrationTasks ??= []).push(p.workTask);
        this.savePlan(p);
        await this.startPlanWork(p, 'integration', this.planIntegrationPrompt(p), p.result);
        return;
      }
      p.notes.push(`Integrated ${leaves.map((step) => step.key).join(', ')} cleanly.`);
      p.status = 'checking'; this.savePlan(p);
    }
    const unresolved = await conflictMarkers(p.repo, p.result, p.conflictedFiles ?? []);
    if (unresolved.length) throw new Error(`Unresolved conflict markers in plan ${p.id}: ${unresolved.join(', ')}.`);
    if ((p.checkConfig.command || p.checkConfig.visual) && !p.checks) {
      p.status = 'checking'; this.savePlan(p);
      p.checks = await runTaskChecks({ id: p.id, repo: p.repo, result: p.result, dir: this.planDir(p),
        cacheRoot: path.join(workingRoot(), 'check-cache'), command: p.checkConfig.command,
        timeoutMs: p.checkConfig.minutes * 60_000, round: p.fixRound,
        visual: p.checkConfig.visual, task: p.title + '\n\n' + p.steps.map((step) => `${step.key}: ${step.task}`).join('\n'),
        reviewVisual: this.quota?.reviewVisual,
        cancelled: () => p.status === 'cancelled' || this.disposed,
        onSpawn: (child) => {
          this.planCheckChildren.set(p.id, child);
          p.checkPid = child.pid; this.savePlan(p);
          child.once('close', () => {
            if (this.planCheckChildren.get(p.id) !== child) return;
            this.planCheckChildren.delete(p.id);
            p.checkPid = undefined; this.savePlan(p);
          });
          if ((p.status === 'cancelled' || this.disposed) && child.pid) killSession(child.pid, 'SIGKILL');
        } });
      this.planCheckChildren.delete(p.id);
      p.checkPid = undefined;
      if (this.planCancelled(p) || this.disposed) return;
      this.savePlan(p);
    }
    if (p.checks && !p.checks.passed) {
      if (!p.checks.error && p.fixRound < p.checkConfig.rounds) {
        p.fixRound++;
        await this.startPlanWork(p, 'checks', this.planFixPrompt(p), p.result, last?.worker);
        return;
      }
      p.status = 'failed'; p.error = 'Plan checks failed.'; p.ended = Date.now(); this.savePlan(p); return;
    }
    const mode = this.reviewMode(p.repo);
    if (p.reviewEnabled && mode !== 'off' && !p.review) {
      p.status = 'reviewing'; this.savePlan(p);
      const [stat, diff] = await Promise.all([
        git(p.repo, ['diff', '--stat', p.base, p.result]), git(p.repo, ['diff', p.base, p.result]),
      ]);
      if (this.planCancelled(p) || this.disposed) return;
      if (diff.trim() || p.reviewRounds?.length) {
        const started = Date.now();
        try {
          const review = this.quota ? await this.quota.reviewChange({ worker: mode === 'fix' || p.reviewRounds?.length ? p.reviewWorker ?? last.worker : last.worker, task: p.title + '\n\n' + p.steps.map((step) => `${step.key}: ${step.task}`).join('\n'),
            authors: [...new Set([...this.currentPlanTasks(p), ...[...p.taskIds, ...(p.integrationTasks ?? [])].map((id) => this.tasks.get(id)).filter((x): x is Task => !!x).flatMap((x) => this.continuationLine(x))].map((part) => part.worker))],
            context: p.context, report: tasks.map((t) => `${t.id}: ${clip(t.report ?? '', 1500)}`).join('\n'),
            checks: p.checks ? `${checkLabel(p.checks)}: ${p.checks.passed ? 'passed' : 'failed'}` : undefined,
            stat, diff, taskId: p.id, previousRounds: previousReviews(p.reviewRounds),
            onParts: (parts) => { p.reviewParts = parts; this.savePlan(p); } }) : { error: 'No review worker is available.', notes: [] };
          if (this.planCancelled(p) || this.disposed) return;
          p.review = { mode, ms: Date.now() - started, at: Date.now(), ...review };
        } catch (err) { p.review = { mode, ms: Date.now() - started, at: Date.now(), error: (err as Error).message }; }
        if (mode === 'fix' || p.reviewRounds?.length) (p.reviewRounds ??= []).push({ ...p.review!, round: (p.reviewRounds?.length ?? 0) + 1, ...findingCounts(p.review?.text) });
        this.savePlan(p);
      }
    }
    if (this.planCancelled(p) || this.disposed) return;
    const rounds = p.reviewRounds?.filter((r) => r.fix).length ?? 0;
    if (p.review?.mode === 'fix' && needsReviewFix(p.review, rounds, this.reviewFixRounds(p.repo))) {
      p.reviewRounds![p.reviewRounds!.length - 1].fix = true;
      p.status = 'reviewing';
      await this.startPlanWork(p, 'review', this.planReviewFixPrompt(p), p.result, last?.worker);
      return;
    }
    p.status = 'done'; p.ended = Date.now(); this.savePlan(p);
  }

  private readonly planCheckChildren = new Map<string, ChildProcess>();

  private planIntegrationPrompt(p: Plan): string {
    return `Your starting files ARE the combined plan result, containing conflict markers in: ${(p.conflictedFiles ?? []).join(', ')}.\n` +
      `Resolve every conflict marker keeping both sides’ intent; build/verify as usual. Integrate plan ${p.id}: ${p.title}.\n` +
      p.notes.join('\n') + '\n\n' + p.steps.map((step) => {
        const t = step.taskId && this.tasks.get(step.taskId);
        return `${step.key} (${step.taskId}): ${clip(step.task, 4000)}\nReport: ${clip(t ? t.report ?? '(none)' : '(none)', 1500)}`;
      }).join('\n\n');
  }

  private planFixPrompt(p: Plan): string {
    return `Your starting files ARE the combined plan result.\nFix the cause of the failed combined checks for plan ${p.id}: ${p.title}. Keep every step’s intended change. Build/verify as usual.\n` +
      p.steps.map((step) => `${step.key}: ${clip(step.task, 2000)}`).join('\n') +
      `\n\nChecks: ${p.checks ? checkLabel(p.checks) : ''}\n${p.checks?.tail ?? ''}\n${visualCheckReport(p.checks?.visual)}` +
      (p.checks?.visual ? '\nYou can inspect the reference and new images at the paths above, including through delegate with images.' : '');
  }

  private planReviewFixPrompt(p: Plan): string {
    return reviewFixPrompt(`Your starting files ARE the combined plan result. Keep every step's intended change.\nPlan ${p.id}: ${p.title}\n\n` +
      p.steps.map((step) => `${step.key}: ${clip(step.task, 4000)}`).join('\n'), p.review?.text ?? '');
  }

  async retryPlanStep(id: string, key: string, changes: { task?: string; role?: string; worker?: string }): Promise<{ text: string; isError?: boolean }> {
    const p = this.plans.get(id);
    if (!p) return { text: `No plan ${id}.`, isError: true };
    if (!this.planFinished(p) || p.applied) return { text: `Plan ${id} must be finished and unapplied before retrying a step.`, isError: true };
    const step = p.steps.find((s) => s.key === key);
    if (!step) return { text: `Plan ${id} has no step ${key}.`, isError: true };
    const reset = new Set([key]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of p.steps) if (!reset.has(s.key) && s.after?.some((k) => reset.has(k))) { reset.add(s.key); changed = true; }
    }
    // A cancellation may still be collecting its result; wait before replacing its record.
    if (this.planRuns.has(id) || this.planCheckChildren.has(id) || this.planTasks(p).some((t) => this.taskBusy(t))) return { text: `Plan ${id} still has work stopping; call wait_plan first.`, isError: true };
    if (changes.task !== undefined) {
      if (!changes.task.trim()) return { text: 'A replacement task must not be empty.', isError: true };
      step.task = changes.task.trim();
    }
    if (changes.role) { step.role = changes.role; step.worker = undefined; }
    else if (changes.worker) { step.worker = changes.worker; step.role = undefined; }
    for (const s of p.steps) if (reset.has(s.key)) { s.taskId = undefined; s.error = undefined; }
    p.status = 'running'; p.result = undefined; p.checks = undefined; p.review = undefined; p.workTask = undefined; p.workKind = undefined;
    p.integrationTasks = []; p.conflictedFiles = undefined; p.fixRound = 0; p.ended = undefined; p.error = undefined; p.supervisor = undefined; p.supervisorStarted = undefined;
    p.deliveredAt = undefined;
    p.reviewRounds = undefined;
    p.reviewWorker = undefined;
    p.notes.push(`Retrying ${key} and its dependents.`); this.savePlan(p);
    await this.advancePlan(p);
    return { text: `Started plan ${id} again: ${p.status} — retrying ${key} and its dependents. Call wait_plan.` };
  }

  plansList(): Array<{ id: string; title: string; status: Plan['status']; done: number; total: number; applied: boolean }> {
    return [...this.plans.values()].sort((a, b) => b.started - a.started).map((p) => ({ id: p.id, title: p.title,
      status: p.status, done: p.steps.filter((s) => { const t = s.taskId && this.tasks.get(s.taskId); return s.error || (t && !this.taskBusy(t)); }).length,
      total: p.steps.length, applied: !!p.applied }));
  }

  async waitPlan(id: string, seconds: number, signal?: AbortSignal, deliver = true): Promise<{ text: string; isError?: boolean }> {
    const p = this.plans.get(id);
    if (!p) return { text: `No plan ${id}.`, isError: true };
    const deadline = Date.now() + Math.min(240, Math.max(1, seconds)) * 1000;
    while ((!this.planFinished(p) || this.planRuns.has(id) || this.planCheckChildren.has(id) || this.planTasks(p).some((t) => this.taskBusy(t))) && !signal?.aborted && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); sub.dispose(); signal?.removeEventListener('abort', wake); resolve(); };
        const sub = this.onDidChange.event(wake);
        const timer = setTimeout(wake, Math.min(1000, deadline - Date.now()));
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
    if (deliver) this.markDelivered(id);
    const rows = p.steps.map((step) => {
      const t = step.taskId && this.tasks.get(step.taskId);
      return `${step.key} · ${step.taskId ?? 'pending'} · ${t ? t.worker : step.role ?? step.worker} · ${step.error ? `failed: ${step.error}` : t ? t.phase ?? t.status : this.planFinished(p) ? 'cancelled' : 'pending'} · ${t ? t.files?.length ?? 0 : 0} files${t && t.checks ? ` · checks ${t.checks.passed ? 'passed' : 'failed'}` : ''}`;
    });
    let diff = '';
    if (this.planFinished(p) && p.result) {
      const full = await git(p.repo, ['diff', '--binary', p.base, p.result]);
      const file = path.join(this.planDir(p), 'changes.patch');
      fs.writeFileSync(file, full, { mode: 0o600 });
      diff = compactDiff(full, id, file);
    }
    const reports = this.planFinished(p) ? p.steps.map((step) => {
      const t = step.taskId && this.tasks.get(step.taskId);
      return `${step.key} — ${t ? t.worker : step.role ?? step.worker}:\n${clip(t ? t.report ?? '(none)' : '(not started)', 1500)}`;
    }).join('\n\n') : '';
    const review = this.reviewReport({ review: p.review, reviewRounds: p.reviewRounds });
    return { text: `Plan ${id}: ${p.status}${this.managedBy(id)}${p.applied ? ' (applied)' : ''} — ${p.title}${p.error ? '\n' + p.error : ''}\n${rows.join('\n')}` +
      (reports ? `\n\n${reports}` : '') + (p.notes.length ? `\n\nIntegration: ${p.notes.join('\n')}` : '') +
      (p.checks ? `\n\nChecks ${p.checks.passed ? 'passed' : 'failed'}: ${checkLabel(p.checks)} (round ${p.checks.round})${p.checks.passed ? '' : '\n' + p.checks.tail}` : '') +
      (p.checks?.visual ? '\n' + visualCheckReport(p.checks.visual) : '') +
      (review ? '\n\n' + review : '') + (diff ? '\n\nCombined changes:\n' + diff : '') +
      (diff && p.status === 'done' && !p.applied ? `\nReview the diffs (read them with show_diff before applying); if they should land, call apply_task_changes with task_id "${id}".` : '') +
      (!this.planFinished(p) ? `\nCall wait_plan with plan_id "${id}" again.` : ''), isError: p.status === 'failed' };
  }

  private planTranscript(p: Plan): string {
    return [`# Plan ${p.id} · ${p.title}`, `**Phase:** ${p.status}${p.applied ? ' (applied)' : ''}`, p.error ?? '',
      '## Steps', ...p.steps.map((step) => {
        const t = step.taskId && this.tasks.get(step.taskId);
        const link = step.taskId ? `[${step.taskId}](command:cppo.showAgentTaskTranscript?${encodeURIComponent(JSON.stringify([step.taskId]))})` : 'pending';
        return `### ${step.key} · ${link}\n\n${t ? t.worker + ' · ' + t.status : step.role ?? step.worker}\n\n${fence(step.task)}\n\n${t ? this.continuationLine(t).map((part) => part.report ?? '').join('\n\n') : ''}`;
      }), '## Integration', p.notes.join('\n\n'),
      ...this.planTasks(p).filter((t) => t.planKind !== 'step').map((t) => `Task ${t.id} · ${t.worker} · ${t.planKind} · ${t.status}`),
      '## Checks', p.checks ? `${checkLabel(p.checks)}: ${p.checks.passed ? 'passed' : 'failed'}\n\n${fence(p.checks.tail)}` : p.status === 'checking' ? 'Checking…' : 'No checks yet.',
      visualCheckReport(p.checks?.visual),
      '## Cross-review', ...((p.reviewRounds?.length ?? 0) > 0
        ? [reviewHistory(p.reviewRounds), ...p.reviewRounds!.map((r) => `### Round ${r.round}\n\n${this.reviewReport({ review: r })}${r.answer ? `\n\nWorker's answer:\n${r.answer}` : ''}`)]
        : [p.review ? this.reviewReport({ review: p.review }) : p.status === 'reviewing' ? 'Reviewing…' : 'No review yet.']),
    ].filter(Boolean).join('\n\n') + '\n';
  }

  private recordApplied(t: Task): void {
    try { this.history.append({ v: 1, kind: 'applied', id: t.id, at: Date.now() }); }
    catch (err) { log(`worker history: ${err}`); }
  }

  /** For the status bar's menu. */
  async showInteractive(): Promise<void> {
    const all = [...this.tasks.values()].sort((a, b) => b.started - a.started);
    if (all.length === 0 && !this.plans.size) {
      vscode.window.showInformationMessage('No agent tasks in this window.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      [...this.plansList().map((p) => ({ label: `$(list-tree) ${p.id} · ${p.title}`, description: `${p.done}/${p.total} · ${p.status}${p.applied ? ', applied' : ''}`, detail: 'Plan', t: undefined as Task | undefined, plan: p.id })), ...all.map((t) => ({
        label: `${t.status === 'running' ? '$(sync~spin)' : t.status === 'queued' ? '$(clock)' : t.status === 'done' ? '$(check)' : '$(error)'} ${t.id} · ${t.worker}`,
        description: `${this.waiting(t) || t.status}${t.applied ? ', applied' : ''} · ${t.turns} ${t.runner === 'codex' || t.runner === 'google' ? 'steps' : 'turns'} · ${t.files?.length ?? 0} files`,
        detail: t.task.slice(0, 140),
        t, plan: undefined as string | undefined,
      }))],
      { title: 'Agent tasks in this window' }
    );
    if (!pick) return;
    if (pick.plan) {
      const action = await vscode.window.showQuickPick(['Open transcript', 'Cancel plan'], { title: pick.plan });
      if (action === 'Open transcript') await vscode.commands.executeCommand('cppo.showAgentTaskTranscript', pick.plan);
      else if (action === 'Cancel plan') vscode.window.showInformationMessage(this.cancel(pick.plan));
      return;
    }
    if (!pick.t) return;
    const action = await vscode.window.showQuickPick(
      [
        { label: '$(book) Open transcript', a: 'transcript' },
        { label: '$(output) Open raw log', a: 'log' },
        ...(pick.t.patchFile ? [{ label: '$(diff) Open patch', a: 'patch' }] : []),
        ...(pick.t.status === 'running' || pick.t.status === 'queued' ? [{ label: '$(stop) Cancel', a: 'cancel' }] : []),
      ],
      { title: pick.t.id }
    );
    if (action?.a === 'cancel') vscode.window.showInformationMessage(this.cancel(pick.t.id));
    else if (action?.a === 'transcript') await vscode.commands.executeCommand('cppo.showAgentTaskTranscript', pick.t.id);
    else if (action) {
      const file = action.a === 'log' ? path.join(pick.t.dir, 'log.jsonl') : pick.t.patchFile!;
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: true });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.hostHeartbeat) clearInterval(this.hostHeartbeat);
    this.hostHeartbeat = undefined;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = undefined;
    if (this.cancelRequestTimer) clearInterval(this.cancelRequestTimer);
    this.cancelRequestTimer = undefined;
    for (const job of this.applyCheckJobs.values()) this.stopApplyCheck(job);
    for (const child of this.setupChecks) if (child.pid) killSession(child.pid, 'SIGKILL');
    for (const child of this.planCheckChildren.values()) if (child.pid) killSession(child.pid, 'SIGKILL');
    this.configWatch.dispose();
    for (const p of this.plans.values()) if (!this.watchedPlans.has(p.id) && !this.planFinished(p)) { p.supervisor = undefined; p.supervisorStarted = undefined; this.savePlan(p); }
    // The window is going away — its running tasks are NOT stopped. Each run is
    // detached with a hard wall of its own and its state is on disk: the next
    // host of this window re-adopts it (or collects its finished result), and
    // the lead can still wait_task/apply_task_changes it by id. Killing here is
    // exactly what used to throw an hour of work away on every reload.
    for (const t of this.tasks.values()) {
      if (this.watchedTasks.has(t.id)) continue;
      this.stopWatchers(t);
      if (this.taskBusy(t)) {
        t.supervisor = undefined; t.supervisorStarted = undefined; // no one is managing it until a host takes over
        t.child = undefined;
        this.save(t);
      }
    }
    this.watchedTasks.clear();
    this.watchedPlans.clear();
    this.discoveredTasks.clear();
    this.legacyIdle.clear();
    this.onDidChange.dispose();
    try { fs.unlinkSync(this.hostFile()); } catch { /* already removed */ }
  }
}
