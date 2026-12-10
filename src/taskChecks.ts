import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ChildProcess, execFile, spawn } from 'child_process';
import { killSession, LIMIT_SNIPPET } from './proc';

const DEP_DIRS = ['node_modules', '.venv', 'venv', '.virtualenv', 'vendor', '.bundle', 'bower_components', 'Pods', '.gradle'];
const LOG_BYTES = 2 * 1024 * 1024;
const TAIL_BYTES = 6 * 1024;

export interface CheckResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  ms: number;
  tail: string;
  /** Number of check-fix hops before this run (the first check is round 0). */
  round: number;
  /** The checks couldn't run (checkout or setup failed): not the worker's to fix. */
  error?: string;
}

function git(repo: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repo, ...args], {
      env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' }, timeout: 120_000,
    }, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout));
  });
}

/** Shared by worker and check worktrees: only ignored, existing dependency folders. */
export async function linkDependencies(repo: string, worktree: string): Promise<string[]> {
  const links: string[] = [];
  for (const name of DEP_DIRS) {
    const from = path.join(repo, name);
    const to = path.join(worktree, name);
    try {
      if (!fs.statSync(from).isDirectory() || fs.existsSync(to)) continue;
      await git(repo, ['check-ignore', '-q', name]);
      fs.symlinkSync(from, to, 'dir');
      links.push(name);
    } catch {
      /* not there, not ignored, or not linkable */
    }
  }
  return links;
}

/** Includes stale registrations whose checkout disappeared during a host restart. */
async function removeCheckWorktree(repo: string, worktree: string): Promise<void> {
  const registered = (await git(repo, ['worktree', 'list', '--porcelain'])).split('\n').includes(`worktree ${worktree}`);
  if (registered) await git(repo, ['worktree', 'remove', '--force', worktree]);
  // Our own leftover (e.g. git pruned it during a restart): just remove it.
  else if (fs.existsSync(worktree)) fs.rmSync(worktree, { recursive: true, force: true });
}

/** No VS Code dependency: exercise the actual runner with a temporary git repository. */
export async function runTaskChecks(opts: {
  id: string; repo: string; result: string; dir: string; cacheRoot: string;
  command: string; timeoutMs: number; round: number;
  onSpawn?: (child: ChildProcess) => void;
  cancelled?: () => boolean;
}): Promise<CheckResult> {
  const started = Date.now();
  const worktree = path.join(opts.dir, 'check');
  const cache = path.join(opts.cacheRoot, crypto.createHash('sha256').update(opts.repo).digest('hex'));
  let output = Buffer.alloc(0);
  let exitCode: number | null = null;
  let timedOut = false;
  let created = false;
  let error: string | undefined;
  const logFile = path.join(opts.dir, 'checks.log');
  fs.writeFileSync(logFile, '', { mode: 0o600 });
  // Keep the log and memory bounded even for a very noisy build; preserve the last output.
  let logged = 0;
  const capture = (chunk: Buffer) => {
    const keep = chunk.length > LOG_BYTES ? chunk.subarray(chunk.length - LOG_BYTES) : chunk;
    output = Buffer.concat([output.subarray(Math.max(0, output.length + keep.length - LOG_BYTES)), keep]);
    if (logged < LOG_BYTES) {
      const part = chunk.subarray(0, LOG_BYTES - logged);
      fs.appendFileSync(logFile, part);
      logged += part.length;
    }
  };
  try {
    await removeCheckWorktree(opts.repo, worktree);
    if (opts.cancelled?.()) throw new Error('Checks cancelled by the lead.');
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    fs.chmodSync(cache, 0o700);
    created = true;
    await git(opts.repo, ['worktree', 'add', '--detach', worktree, opts.result]);
    await linkDependencies(opts.repo, worktree);
    if (opts.cancelled?.()) throw new Error('Checks cancelled by the lead.');
    await new Promise<void>((resolve) => {
      const child = spawn('/bin/sh', ['-c', LIMIT_SNIPPET, 'bash', '-lc', opts.command], {
        cwd: worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env, CPPO_LIMIT_S: String(opts.timeoutMs / 1000),
          CPPO_TASK_ID: opts.id, CPPO_REPO: opts.repo, CPPO_WORKTREE: worktree, CPPO_CHECK_CACHE: cache,
        },
      });
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killSession(child.pid, 'SIGKILL');
      }, opts.timeoutMs);
      child.stdout!.on('data', capture);
      child.stderr!.on('data', capture);
      child.on('error', (err) => capture(Buffer.from(`\nCould not run checks: ${err.message}\n`)));
      child.on('close', (code) => {
        clearTimeout(timer);
        exitCode = code;
        timedOut ||= code === 124;
        // A command may leave background processes behind. They own no further work.
        if (child.pid) killSession(child.pid, 'SIGKILL');
        resolve();
      });
      opts.onSpawn?.(child);
    });
  } catch (err) {
    error = (err as Error).message;
    capture(Buffer.from(`\nChecks could not complete: ${error}\n`));
  } finally {
    if (created) {
      // The verdict stands: a cleanup problem is ours, not the result's.
      try { await removeCheckWorktree(opts.repo, worktree); }
      catch (err) {
        capture(Buffer.from(`\nRemoving check worktree failed: ${(err as Error).message}\n`));
      }
    }
    fs.writeFileSync(logFile, output, { mode: 0o600 });
  }
  return {
    command: opts.command, passed: !error && exitCode === 0 && !timedOut && !opts.cancelled?.(),
    exitCode, timedOut, ms: Date.now() - started, error,
    tail: output.subarray(Math.max(0, output.length - TAIL_BYTES)).toString('utf-8'), round: opts.round,
  };
}
