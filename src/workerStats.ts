import * as fs from 'fs';
import * as path from 'path';
import type { ReviewRound } from './reviewFix';

export interface TaskRecord {
  v: 1; kind: 'task'; id: string; at: number; worker: string; provider: string; model: string;
  role?: string; effort?: string; runner: string; team: boolean;
  status: 'done' | 'failed' | 'cancelled'; ms: number; inTok?: number; outTok?: number;
  files: number; lineReason?: string; handedOff: boolean; quota: boolean;
  checks?: { passed: boolean; round: number; error?: string; afterReview?: boolean };
  review?: { verdict?: string; error?: string; reviewer?: string; round?: number; fixRounds?: number; lowOnly?: boolean };
}
export interface AppliedRecord { v: 1; kind: 'applied'; id: string; at: number }
export interface ConsultRecord {
  v: 1; kind: 'consult'; at: number; worker: string; provider: string; model: string;
  role?: string; effort?: string; caller: string; ok: boolean; ms?: number; inTok?: number; outTok?: number; review?: true;
}
export type HistoryRecord = TaskRecord | AppliedRecord | ConsultRecord;

/** Only outcome metadata; task prompts, code, reports and credentials never enter the ledger. */
export function taskRecord(t: {
  id: string; worker: string; provider?: string; model?: string; role?: string; effort?: string; runner?: string;
  team?: boolean; status: string; started: number; launched?: number | null; ended?: number; inTok?: number; outTok?: number;
  files?: string[]; lineReason?: string; handedOffTo?: string; quota?: unknown; afterReview?: boolean;
  checks?: TaskRecord['checks']; review?: TaskRecord['review'];
  reviewRounds?: ReviewRound[];
}): TaskRecord | undefined {
  if (!['done', 'failed', 'cancelled'].includes(t.status)) return undefined;
  return {
    v: 1, kind: 'task', id: t.id, at: t.ended ?? t.started, worker: t.worker,
    provider: t.provider ?? t.worker.split('/')[0], model: t.model ?? t.worker.slice(t.worker.indexOf('/') + 1),
    role: t.role, effort: t.effort, runner: t.runner ?? 'claude', team: Boolean(t.team),
    // null marks a modern task that never launched; missing launch time is legacy history.
    status: t.status as TaskRecord['status'], ms: t.launched === null ? 0 : Math.max(0, (t.ended ?? t.launched ?? t.started) - (t.launched ?? t.started)),
    inTok: t.inTok, outTok: t.outTok, files: t.files?.length ?? 0, lineReason: t.lineReason,
    handedOff: Boolean(t.handedOffTo), quota: Boolean(t.quota),
    checks: t.checks && { passed: t.checks.passed, round: t.checks.round, error: t.checks.error,
      afterReview: t.afterReview || t.lineReason === 'review' || undefined },
    review: t.review && { verdict: t.review.verdict, error: t.review.error, reviewer: t.review.reviewer,
      round: t.reviewRounds?.length || undefined,
      fixRounds: t.reviewRounds?.filter((r) => r.fix).length || undefined,
      lowOnly: t.reviewRounds?.length ? t.reviewRounds[t.reviewRounds.length - 1].low > 0 &&
        t.reviewRounds[t.reviewRounds.length - 1].high + t.reviewRounds[t.reviewRounds.length - 1].medium === 0 : undefined },
  };
}

const DAY = 86_400_000;
const MAX_BYTES = 8 * 1024 * 1024;
function parse(text: string): HistoryRecord[] {
  return text.split('\n').flatMap((line) => {
    try {
      const r = JSON.parse(line);
      return r?.v === 1 && ['task', 'applied', 'consult'].includes(r.kind) && Number.isFinite(r.at) ? [r as HistoryRecord] : [];
    } catch { return []; }
  });
}

export class WorkerHistory {
  readonly file: string;
  constructor(root: string) { this.file = path.join(root, 'worker-history.jsonl'); }
  read(): HistoryRecord[] {
    try { return parse(fs.readFileSync(this.file, 'utf8')); } catch { return []; }
  }

  /** Writers share the rotation lock so no append can land in an inode just replaced by rename. */
  private locked<T>(run: () => T): T {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.file + '.lock';
    const deadline = Date.now() + 3000;
    for (;;) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); break; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8'));
          if (!Number.isInteger(pid) || pid <= 0) throw new Error('Missing lock owner');
          try { process.kill(pid, 0); } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ESRCH') { fs.rmSync(lock, { recursive: true, force: true }); continue; }
          }
        } catch {
          try {
            if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
          } catch { continue; }
        }
        if (Date.now() >= deadline) throw new Error('Worker history is busy');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try { fs.writeFileSync(path.join(lock, 'pid'), String(process.pid), { mode: 0o600 }); return run(); }
    finally { fs.rmSync(lock, { recursive: true, force: true }); }
  }

  /** Called on activation before old task dirs are pruned. Other windows initialise only once. */
  backfill(tasksRoot: string): void {
    this.locked(() => {
      if (fs.existsSync(this.file)) return;
      const records: HistoryRecord[] = [];
      let names: string[] = [];
      try { names = fs.readdirSync(tasksRoot); } catch { /* first activation */ }
      for (const name of names) {
        try {
          const t = JSON.parse(fs.readFileSync(path.join(tasksRoot, name, 'task.json'), 'utf8'));
          if (!t || typeof t.id !== 'string' || typeof t.worker !== 'string' || typeof t.started !== 'number' || t.phase || t.checkFixPending || t.outcomePending) continue;
          const r = taskRecord(t);
          if (r) {
            records.push(r);
            if (t.applied) records.push({ v: 1, kind: 'applied', id: t.id, at: t.ended ?? t.started });
          }
        } catch { /* unrelated or incomplete task */ }
      }
      records.sort((a, b) => a.at - b.at);
      this.replace(records.map((r) => JSON.stringify(r) + '\n').join(''));
      this.rotateUnlocked();
    });
  }

  /** Task/applied ids also deduplicate the crash gap between append and saving task.json. */
  append(record: HistoryRecord): void {
    this.locked(() => {
      if (record.kind !== 'consult' && this.read().some((r) => r.kind === record.kind && 'id' in r && r.id === record.id)) return;
      fs.appendFileSync(this.file, JSON.stringify(record) + '\n', { mode: 0o600 });
      this.rotateUnlocked();
    });
  }

  rotate(now = Date.now()): void { this.locked(() => this.rotateUnlocked(now)); }
  private rotateUnlocked(now = Date.now()): void {
    if (!fs.existsSync(this.file) || fs.statSync(this.file).size <= MAX_BYTES) return;
    // Re-read under the same lock used by appends immediately before the atomic replacement.
    this.replace(this.read().filter((r) => r.at >= now - 120 * DAY).map((r) => JSON.stringify(r) + '\n').join(''));
  }
  private replace(text: string): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, this.file); }
    finally { fs.rmSync(tmp, { force: true }); }
  }
}

export interface Rate { n: number; total: number; value?: number }
export interface LessonReviewOutcome { repo: string; id: string; at: number; round: number; verdict: string }

/** Count each change once, including first-round issues later fixed by a continuation. */
export function lessonReviewRates(reviews: LessonReviewOutcome[], repo: string, firstAcceptedAt: number, now = Date.now()): { before: Rate; since: Rate } {
  const first = new Map<string, LessonReviewOutcome>();
  for (const r of reviews) {
    if (r.repo !== repo || r.at > now || r.round !== 1) continue;
    if (!first.has(r.id) || r.at < first.get(r.id)!.at) first.set(r.id, r);
  }
  const reviewed = [...first.values()].filter((r) => r.verdict === 'clean' || r.verdict === 'issues');
  const before = reviewed.filter((r) => r.at < firstAcceptedAt);
  const since = reviewed.filter((r) => r.at >= firstAcceptedAt);
  return { before: rate(before.filter((r) => r.verdict === 'clean').length, before.length),
    since: rate(since.filter((r) => r.verdict === 'clean').length, since.length) };
}

export function lessonReviewLine(rates: { before: Rate; since: Rate }): string {
  const percent = (r: Rate) => r.value === undefined ? '—' : `${Math.round(r.value * 100)}%`;
  return `Review clean first try: ${percent(rates.before)} before lessons (${rates.before.total} tasks), ${percent(rates.since)} since (${rates.since.total} tasks)`;
}

export interface Scorecard {
  worker: string; role?: string; tasks: number; done: Rate; applied: Rate; checksFirst: Rate; checksEventual: Rate; reviewClean: Rate; reviewAfterFixes: Rate;
  medianMinutes?: number; medianTokens?: number; quotaHits: number; handoffs: number; lastUsed: number;
  consults: { count: number; errors: Rate; medianSeconds?: number };
}
const rate = (n: number, total: number): Rate => ({ n, total, value: total ? n / total : undefined });
function median(values: number[]): number | undefined {
  values.sort((a, b) => a - b);
  const i = Math.floor(values.length / 2);
  return values.length ? values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2 : undefined;
}

/** The last ten substantial, successful consultations in the persisted ledger. */
export function outputTokensPerSecond(records: HistoryRecord[], worker: string, now = Date.now()): number | undefined {
  const samples = records.filter((r): r is ConsultRecord => r.kind === 'consult' && r.worker === worker && r.ok &&
    r.at >= now - 30 * DAY && r.at <= now && Number.isFinite(r.ms) && r.ms! > 0 &&
    Number.isFinite(r.outTok) && r.outTok! >= 500);
  return median(samples.sort((a, b) => b.at - a.at).slice(0, 10).map((r) => r.outTok! * 1000 / r.ms!));
}

/** One overall card and one per recorded role. Cancelled parts don't enter done-rate denominators.
 * Eventual checks use terminal attempts: a failed check handed back for a fix isn't a final failure. */
export function scorecards(records: HistoryRecord[], { days = 30, now = Date.now() }: { days?: number; now?: number } = {}): Scorecard[] {
  const recent = records.filter((r) => r.at >= now - days * DAY && r.at <= now);
  const applied = new Set(records.filter((r) => r.kind === 'applied' && r.at <= now).map((r) => (r as AppliedRecord).id));
  const groups = new Map<string, { worker: string; role?: string; tasks: TaskRecord[]; consults: ConsultRecord[] }>();
  const seen = new Set<string>();
  for (const r of recent) {
    if (r.kind === 'applied' || (r.kind === 'consult' && r.role === 'image-check')) continue;
    if (r.kind === 'task') { if (seen.has(r.id)) continue; seen.add(r.id); }
    for (const role of r.role ? [undefined, r.role] : [undefined]) {
      const key = JSON.stringify([r.worker, role]);
      let g = groups.get(key);
      if (!g) { g = { worker: r.worker, role, tasks: [], consults: [] }; groups.set(key, g); }
      if (r.kind === 'task') g.tasks.push(r); else g.consults.push(r);
    }
  }
  return [...groups.values()].map(({ worker, role, tasks: ts, consults: cs }) => {
    const done = ts.filter((t) => t.status === 'done');
    const files = done.filter((t) => t.files > 0);
    const checked = ts.filter((t) => t.checks && !t.checks.error);
    // Review fixes reset the check budget, but don't add a first-try sample.
    const first = checked.filter((t) => t.checks!.round === 0 && t.lineReason !== 'review' && !t.checks!.afterReview);
    const eventual = checked.filter((t) => !t.handedOff);
    const reviewed = ts.filter((t) => !t.review?.error && ['clean', 'issues'].includes(t.review?.verdict ?? ''));
    const reviewedFirst = reviewed.filter((t) => (t.review!.round ?? 1) === 1);
    const reviewedAfterFixes = reviewed.filter((t) => !t.handedOff && (t.review!.fixRounds ?? 0) > 0);
    return {
      worker, role, tasks: ts.length, done: rate(done.length, ts.filter((t) => t.status !== 'cancelled').length),
      applied: rate(files.filter((t) => applied.has(t.id)).length, files.length),
      checksFirst: rate(first.filter((t) => t.checks!.passed).length, first.length),
      checksEventual: rate(eventual.filter((t) => t.checks!.passed).length, eventual.length),
      reviewClean: rate(reviewedFirst.filter((t) => t.review!.verdict === 'clean').length, reviewedFirst.length),
      reviewAfterFixes: rate(reviewedAfterFixes.filter((t) => t.review!.verdict === 'clean' || t.review!.lowOnly).length, reviewedAfterFixes.length),
      medianMinutes: median(ts.filter((t) => t.ms > 0).map((t) => t.ms / 60_000)),
      medianTokens: median(ts.filter((t) => t.inTok !== undefined || t.outTok !== undefined).map((t) => (t.inTok ?? 0) + (t.outTok ?? 0))),
      quotaHits: ts.filter((t) => t.quota).length, handoffs: ts.filter((t) => t.handedOff).length,
      lastUsed: Math.max(...ts.map((t) => t.at), ...cs.map((c) => c.at)),
      consults: { count: cs.length, errors: rate(cs.filter((c) => !c.ok).length, cs.length), medianSeconds: median(cs.filter((c) => c.ms !== undefined).map((c) => c.ms! / 1000)) },
    };
  });
}

export function formatRate(r: Rate): string {
  return !r.total ? '—' : r.total < 5 ? `(${r.n}/${r.total})` : `${Math.round(r.value! * 100)}%`;
}
export function formatScorecard(s?: Scorecard): string {
  if (!s) return 'No history in 30 days';
  const parts: string[] = [];
  if (s.tasks) parts.push(s.tasks < 5 ? `(${s.tasks} tasks)` : `${s.tasks} tasks`);
  for (const [label, r] of [['done', s.done], ['applied', s.applied], ['checks first try', s.checksFirst], ['checks eventual', s.checksEventual], ['review clean', s.reviewClean], ['clean after fixes', s.reviewAfterFixes]] as const) {
    if (r.total && s.tasks >= 5) parts.push(`${label} ${formatRate(r)}`);
  }
  if (s.medianMinutes !== undefined) parts.push(`${Math.round(s.medianMinutes)} min`);
  if (s.consults.count) parts.push(`${s.consults.count} consults`, `errors ${formatRate(s.consults.errors)}`,
    ...(s.consults.medianSeconds === undefined ? [] : [`${Math.round(s.consults.medianSeconds)} s`]));
  return parts.join(' · ');
}
export function roleScorecard(cards: Scorecard[], worker: string, role?: string): { card?: Scorecard; allRoles: boolean; weak: boolean } {
  const own = role ? cards.find((s) => s.worker === worker && s.role === role) : undefined;
  const card = own && own.tasks >= 5 ? own : cards.find((s) => s.worker === worker && !s.role);
  return { card, allRoles: Boolean(role && card !== own), weak: Boolean(own && own.tasks >= 5 &&
    ((own.done.value ?? 1) < .5 || (own.checksFirst.value ?? 1) < .3 || (own.reviewClean.value ?? 1) < .3)) };
}
export function roleStatsLine(cards: Scorecard[], worker: string, role?: string): string {
  const s = roleScorecard(cards, worker, role);
  return `${s.weak ? '⚠ weak record · ' : ''}${s.allRoles ? 'all roles: ' : ''}${formatScorecard(s.card)}`;
}
