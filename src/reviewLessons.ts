import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { clipBriefing } from './briefing';

const DAY = 86_400_000;
const SECTION = '## Lessons from reviews';
export interface ReviewFinding { severity: 'high' | 'medium' | 'low'; text: string }
export interface LessonReview {
  key: string; repo: string; id: string; at: number; round: number;
  /** The first task of the change this review belongs to: follow-ups built on it (`after`) are the same change. */
  change?: string;
  verdict: string; findings: ReviewFinding[];
}
interface ReviewText { at: number; text?: string; verdict?: string; reviewer?: string; error?: string }
interface ReviewSource {
  id: string; repo: string; started: number; handedOffFrom?: string;
  review?: ReviewText; reviewRounds?: ReviewText[];
}
export interface BriefingLesson { lesson: string; count: number; tasks: string[]; why: string }

export function repoIdentity(repo: string): string {
  try { return fs.realpathSync(repo); } catch { return path.resolve(repo); }
}

/** Markdown decoration belongs to the finding, rather than to the severity token. */
export function parseReviewFindings(text: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const line of text.split(/\r?\n/)) {
    const plain = line.replace(/^\s*(?:>\s*)+/, '');
    const match = plain.match(/^\s*(?:(?:\d+[.)]|[-+*])\s*)?[*`_]*\[(high|medium|low)\][*`_]*\s+(.+)/i);
    if (match) findings.push({ severity: match[1].toLowerCase() as ReviewFinding['severity'], text: match[2].trim() });
    else if (/^\s+\S/.test(line) && findings.length && !/^\s*(?:\d+[.)]|[-+]|#|```)/.test(plain)) {
      findings[findings.length - 1].text += ' ' + line.trim();
    }
  }
  return findings;
}

function reviewKey(repo: string, review: ReviewText, change?: string): string {
  return createHash('sha256').update(JSON.stringify([repo, review.at, review.reviewer, review.verdict, review.text, ...(change ? [change] : [])])).digest('hex');
}

function sourceReviews(source: ReviewSource, id = source.id): LessonReview[] {
  const repo = repoIdentity(source.repo);
  // Each lead review is a new change, even if identical results finish together.
  const key = (review: ReviewText) => reviewKey(repo, review, source.id.startsWith('r') ? source.id : undefined);
  const rounds = (source.reviewRounds ?? []).filter((r) => r && typeof r === 'object');
  const reviews = rounds.map((review, i) => ({ review, round: i + 1 }));
  if (source.review && !rounds.some((r) => key(r) === key(source.review!))) {
    reviews.push({ review: source.review, round: rounds.length + 1 });
  }
  return reviews.flatMap(({ review, round }) => !review.error && typeof review.text === 'string' && review.text &&
    ['clean', 'issues', 'unclear'].includes(review.verdict ?? '') && Number.isFinite(review.at)
    ? [{ key: key(review), repo, id, at: review.at, round, verdict: review.verdict!, findings: parseReviewFindings(review.text) }] : []);
}

/** Only task/plan metadata is opened; task configs and provider files are never read. */
function readSources(tasksRoot: string): ReviewSource[] {
  const sources: ReviewSource[] = [];
  const read = (file: string) => {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof j?.id === 'string' && typeof j.repo === 'string' && Number.isFinite(j.started)) {
        sources.push({ id: j.id, repo: j.repo, started: j.started, handedOffFrom: j.handedOffFrom,
          review: j.review, reviewRounds: Array.isArray(j.reviewRounds) ? j.reviewRounds.filter((r: unknown) => r && typeof r === 'object') : [] });
      }
    } catch { /* Missing or incomplete history does not block suggestions. */ }
  };
  try {
    for (const entry of fs.readdirSync(tasksRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'plans' && entry.name !== 'hosts') read(path.join(tasksRoot, entry.name, 'task.json'));
    }
  } catch { /* No tasks yet. */ }
  try {
    for (const entry of fs.readdirSync(path.join(tasksRoot, 'plans'), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) read(path.join(tasksRoot, 'plans', entry.name));
    }
  } catch { /* No plans yet. */ }
  return sources.sort((a, b) => a.started - b.started);
}

/** Compact records outlive the seven-day worktrees. One file per review lets windows append independently. */
export class ReviewLessonHistory {
  readonly root: string;
  constructor(root: string) { this.root = path.join(root, 'review-lessons'); }

  capture(source: ReviewSource, id?: string): void {
    const reviews = sourceReviews(source, id);
    if (!reviews.length) return;
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    // Fix continuations carry the earlier rounds. Keep their original task identity.
    try { id = JSON.parse(fs.readFileSync(path.join(this.root, reviews[0].key + '.json'), 'utf8')).id; } catch { /* First round. */ }
    for (const r of reviews) {
      if (r.at < Date.now() - 30 * DAY) continue;
      const file = path.join(this.root, r.key + '.json');
      if (fs.existsSync(file)) continue;
      const tmp = path.join(this.root, randomUUID() + '.tmp');
      try {
        fs.writeFileSync(tmp, JSON.stringify({ ...r, id: id ?? r.id }), { flag: 'wx', mode: 0o600 });
        // Publish complete JSON without replacing another window's copy of the same round.
        try { fs.linkSync(tmp, file); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
      } finally { fs.rmSync(tmp, { force: true }); }
    }
  }

  backfill(tasksRoot: string): void {
    const sources = readSources(tasksRoot);
    const byId = new Map(sources.map((s) => [s.id, s]));
    for (const source of sources) {
      let first = source;
      const seen = new Set([first.id]);
      while (first.handedOffFrom) {
        const parent = byId.get(first.handedOffFrom);
        if (!parent || parent.repo !== source.repo || seen.has(parent.id)) break;
        first = parent; seen.add(first.id);
      }
      this.capture(source, first.id);
    }
    this.read(undefined, Date.now(), true);
  }

  read(repo?: string, now = Date.now(), prune = false): LessonReview[] {
    const identity = repo === undefined ? undefined : repoIdentity(repo);
    const reviews: LessonReview[] = [];
    try {
      for (const name of fs.readdirSync(this.root)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        try {
          const file = path.join(this.root, name);
          const r = JSON.parse(fs.readFileSync(file, 'utf8')) as LessonReview;
          if (!Number.isFinite(r.at) || r.at < now - 30 * DAY) { if (prune) fs.rmSync(file, { force: true }); continue; }
          if (r.at <= now && (identity === undefined || r.repo === identity) && typeof r.id === 'string' && Array.isArray(r.findings)) reviews.push(r);
        } catch { /* Ignore partial records from another host. */ }
      }
    } catch { /* No reviews yet. */ }
    return reviews.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  }
}

export function normalizeLesson(text: string): string {
  return text.normalize('NFKC').replace(/<!--[^]*?-->/g, '').replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/[*`_]/g, '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Take complete JSON values even when a worker wraps them in fences or commentary. */
export function parseLessonReply(reply: string): unknown[] {
  const text = reply.replace(/^\s*```(?:json)?\s*$/gim, '');
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '[' && text[start] !== '{') continue;
    const stack: string[] = [];
    let quoted = false, escaped = false;
    for (let end = start; end < text.length; end++) {
      const c = text[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '[' || c === '{') stack.push(c);
      else if (c === ']' || c === '}') {
        if (stack.pop() !== (c === ']' ? '[' : '{')) break;
        if (!stack.length) {
          try {
            const value = JSON.parse(text.slice(start, end + 1));
            if (Array.isArray(value)) return value;
            if (Array.isArray(value?.lessons)) return value.lessons;
          } catch { /* Try the next JSON value. */ }
          break;
        }
      }
    }
  }
  return [];
}

export function filterLessons(candidates: unknown[], briefing: string, rejected: string[], reviews: LessonReview[]): BriefingLesson[] {
  const seen = new Set([...briefing.split(/\r?\n/), ...rejected].map(normalizeLesson));
  const known = new Set(reviews.filter((r) => r.findings.length).map((r) => r.id));
  const lessons: BriefingLesson[] = [];
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Partial<BriefingLesson>;
    if (typeof c.lesson !== 'string' || typeof c.why !== 'string' || !Number.isInteger(c.count) || c.count! < 2 || !Array.isArray(c.tasks)) continue;
    const lesson = c.lesson.trim();
    const normalized = normalizeLesson(lesson);
    const tasks = [...new Set(c.tasks.filter((id): id is string => typeof id === 'string' && known.has(id)))];
    // Fix rounds and follow-ups of one change repeat its findings; only separate changes show recurrence.
    const changes = new Set(tasks.map((id) => reviews.find((r) => r.id === id)?.change ?? id));
    if (!normalized || lesson.length > 160 || /[\r\n<>]/.test(lesson) || changes.size < 2 || seen.has(normalized)) continue;
    seen.add(normalized);
    lessons.push({ lesson, count: changes.size, tasks, why: c.why.replace(/\s+/g, ' ').slice(0, 300) });
    if (lessons.length === 5) break;
  }
  return lessons;
}

/** Complete findings only, in newest-first order; JSON escaping is included in the byte budget. */
export function lessonFindingsContext(reviews: LessonReview[], limit = 60 * 1024): { text: string; reviews: LessonReview[] } {
  const rows: string[] = [];
  const included: LessonReview[] = [];
  let bytes = 2;
  for (const r of [...reviews].sort((a, b) => b.at - a.at)) {
    const findings: ReviewFinding[] = [];
    for (const f of r.findings) {
      const row = JSON.stringify({ task: r.id, change: r.change ?? r.id, date: new Date(r.at).toISOString(), round: r.round, ...f });
      if (bytes + Buffer.byteLength(row) + (rows.length ? 1 : 0) > limit) return { text: '[' + rows.join(',') + ']', reviews: [...included, ...(findings.length ? [{ ...r, findings }] : [])] };
      bytes += Buffer.byteLength(row) + (rows.length ? 1 : 0);
      rows.push(row); findings.push(f);
    }
    if (findings.length) included.push({ ...r, findings });
  }
  return { text: '[' + rows.join(',') + ']', reviews: included };
}

export function appendBriefingLessons(briefing: string, lessons: string[], date: string): string {
  const normalized = new Set(briefing.split(/\r?\n/).map(normalizeLesson));
  const added = lessons.filter((lesson) => {
    const key = normalizeLesson(lesson);
    if (!key || normalized.has(key)) return false;
    normalized.add(key); return true;
  }).map((lesson) => `- ${lesson} <!-- ${date} -->`);
  if (!added.length) return briefing;
  const match = /^## Lessons from reviews[ \t]*\r?$/m.exec(briefing);
  const start = match?.index ?? briefing.length;
  const body = match ? start + match[0].length : start;
  const rest = briefing.slice(body);
  const next = match ? rest.search(/^#{1,2}[ \t]+/m) : -1;
  const end = next < 0 ? briefing.length : body + next;
  const existing = match ? briefing.slice(body, end).trim().split(/\r?\n/).filter((line) => line.trim()) : [];
  const lines = [...existing, ...added];
  // Respect date markers; stable same-day ties keep capped retries idempotent.
  const section = () => `${SECTION}\n\n${lines.join('\n')}\n`;
  while (Buffer.byteLength(section()) > 2 * 1024) {
    const bullets = lines.map((line, index) => ({ line, index, date: line.match(/<!--\s*(\d{4}-\d{2}-\d{2})\s*-->/)?.[1] ?? '' }))
      .filter(({ line }) => /^\s*[-*+]\s/.test(line))
      .sort((a, b) => a.date.localeCompare(b.date) || normalizeLesson(a.line).localeCompare(normalizeLesson(b.line)) || a.index - b.index);
    if (!bullets.length) throw new Error('The Lessons from reviews section has more than 2 KB of notes; shorten it before adding lessons.');
    const index = bullets[0].index;
    let count = 1;
    while (index + count < lines.length && /^\s+\S/.test(lines[index + count])) count++;
    lines.splice(index, count);
  }
  const before = briefing.slice(0, start);
  const after = briefing.slice(end);
  return before + (before && !before.endsWith('\n\n') ? before.endsWith('\n') ? '\n' : '\n\n' : '') + section() + (after ? '\n' + after : '');
}

/** The briefing's lessons: from their heading up to the next one, or its end. */
function lessonsSection(briefing: string): { text: string; index: number } | undefined {
  const match = /^## Lessons from reviews[ \t]*\r?$/m.exec(briefing);
  if (!match) return undefined;
  const body = match.index + match[0].length;
  const next = briefing.slice(body).search(/^#{1,2}[ \t]+/m);
  return { text: briefing.slice(match.index, next < 0 ? undefined : body + next).trimEnd(), index: match.index };
}

/** CPPO collects the lessons, so a redrafted briefing keeps them in place of any the worker wrote. */
export function keepReviewLessons(draft: string, previous: string | undefined): string {
  const lessons = previous ? lessonsSection(previous) : undefined;
  if (!lessons) return draft;
  const own = lessonsSection(draft);
  const head = (own ? draft.slice(0, own.index) + draft.slice(own.index + own.text.length) : draft).trimEnd();
  return head ? `${head}\n\n${lessons.text}\n` : `${lessons.text}\n`;
}

export function lessonPromptContext(findings: string, briefing: string, rejected: string[]): string {
  return `Current project briefing:\n${clipBriefing(briefing, 16 * 1024)}\n\nPreviously rejected lessons:\n${JSON.stringify(rejected)}\n\nReview findings (newest first):\n${findings}`;
}

/** The first task of a chain of follow-ups (`after`), read from the task records; fan-in tasks start their own change. */
export function changeRoot(tasksRoot: string, id: string): string {
  let current = id;
  for (let hops = 0; hops < 50; hops++) {
    let after: unknown;
    try { after = (JSON.parse(fs.readFileSync(path.join(tasksRoot, current, 'task.json'), 'utf8')) as { after?: unknown }).after; }
    catch { return current; }
    if (typeof after !== 'string' || !after || after === current) return current;
    current = after;
  }
  return current;
}
