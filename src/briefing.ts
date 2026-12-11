import * as fs from 'fs';
import * as path from 'path';

export type BriefingRunner = 'claude' | 'codex' | 'google' | 'answer';
export interface BriefingPart { name: string; bytes: number }
export interface Briefing { text: string; parts: BriefingPart[] }
export interface BriefingSummary { bytes: number; parts: BriefingPart[] }

/** The small subset of task.json used here, including links needed to exclude our own line. */
export interface RecentTask {
  id: string;
  repo: string;
  worker: string;
  status: string;
  started: number;
  ended?: number;
  applied?: boolean;
  task: string;
  files?: string[];
  report?: string;
  after?: string;
  handedOffFrom?: string;
  handedOffTo?: string;
}

export interface BriefingLimits {
  fileBytes?: number;
  recentBytes?: number;
  totalBytes?: number;
  recentTasks?: number;
}

const KB = 1024;
const CLIPPED = '\n\n[Clipped to fit the project briefing limit.]';
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const cap = (n: number | undefined, max: number) => Number.isFinite(n) ? Math.max(0, Math.min(max, Math.floor(n!))) : max;

/** A UTF-8 prefix without half of a code point (or a replacement character at the boundary). */
function prefix(text: string, limit: number): string {
  const buf = Buffer.from(text);
  let end = Math.max(0, Math.min(buf.length, Math.floor(limit)));
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

export function clipBriefing(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  if (limit < bytes(CLIPPED)) return prefix(CLIPPED.trimStart(), limit);
  return prefix(text, limit - bytes(CLIPPED)) + CLIPPED;
}

/** Resolve before opening: root files and .cppo itself may be symlinks. */
export function repoFile(repo: string, relative: string): string | undefined {
  try {
    const root = fs.realpathSync(repo);
    const file = fs.realpathSync(path.join(root, relative));
    const rel = path.relative(root, file);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
    return file;
  } catch { return undefined; }
}

export function readRepoFile(repo: string, relative: string, limit: number): string | undefined {
  const file = repoFile(repo, relative);
  if (!file) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return undefined;
    // One extra byte lets clipBriefing detect truncation without reading an unbounded file.
    const buf = Buffer.alloc(limit + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return undefined; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Host-wide task dirs, rather than the current window's in-memory tasks. Unreadable records yield. */
export function readRecentTasks(taskRoot: string): RecentTask[] {
  const tasks: RecentTask[] = [];
  try {
    for (const entry of fs.readdirSync(taskRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(taskRoot, entry.name, 'task.json'), 'utf8'));
        if (!j || typeof j.id !== 'string' || typeof j.repo !== 'string' || typeof j.worker !== 'string' ||
          typeof j.task !== 'string' || typeof j.status !== 'string' || !Number.isFinite(j.started)) continue;
        tasks.push({
          id: j.id, repo: j.repo, worker: j.worker, task: j.task, status: j.status, started: j.started,
          ended: Number.isFinite(j.ended) ? j.ended : undefined, applied: j.applied === true,
          files: Array.isArray(j.files) ? j.files.filter((f: unknown): f is string => typeof f === 'string') : undefined,
          report: typeof j.report === 'string' ? j.report : undefined,
          after: typeof j.after === 'string' ? j.after : undefined,
          handedOffFrom: typeof j.handedOffFrom === 'string' ? j.handedOffFrom : undefined,
          handedOffTo: typeof j.handedOffTo === 'string' ? j.handedOffTo : undefined,
        });
      } catch { /* Old, incomplete or unreadable task dirs do not prevent a run. */ }
    }
  } catch { /* No history yet. */ }
  return tasks;
}

export function selectRecentTasks(repo: string, recent: RecentTask[], count: number, excludeTaskId?: string): RecentTask[] {
  const sameRepo = recent.filter((t) => t.repo === repo);
  const excluded = new Set(excludeTaskId ? [excludeTaskId] : []);
  // Include unfinished records while finding the line: they may link two finished parts.
  let grew = true;
  while (grew && excluded.size) {
    grew = false;
    for (const t of sameRepo) {
      const line = [t.id, t.after, t.handedOffFrom, t.handedOffTo].filter((id): id is string => Boolean(id));
      if (!line.some((id) => excluded.has(id))) continue;
      for (const id of line) if (!excluded.has(id)) { excluded.add(id); grew = true; }
    }
  }
  const newest = (a: RecentTask, b: RecentTask) => (b.ended ?? b.started) - (a.ended ?? a.started) || b.id.localeCompare(a.id);
  return sameRepo.filter((t) => (t.status === 'done' || t.status === 'failed') && !excluded.has(t.id))
    .sort((a, b) => Number(b.applied || b.status === 'done') - Number(a.applied || a.status === 'done') || newest(a, b))
    .slice(0, cap(count, 10)).sort(newest);
}

/** Consultations get a short briefing, wrapper included. */
export const CONSULTATION_BRIEFING_BYTES = 6 * KB;
const CONSULTATION_HEADING = '## Project briefing\n\nBackground from the user\'s project; follow its conventions. The task and supplied context take precedence.\n\n';

const mapDefined = <T, R>(value: T | undefined, fn: (value: T) => R): R | undefined => value === undefined ? undefined : fn(value);

/**
 * Fit a long briefing into a consultation's small budget by section: lessons from reviews, then conventions and
 * what not to touch, then the definition of done, then the project summary. Reading indexes and layout go last.
 * Kept sections are sent most important first, so trimming from the end (e.g. for a large context) loses the least.
 */
export function condenseBriefing(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const parts = text.split(/\n(?=## )/);
  const title = parts[0].startsWith('## ') ? '' : parts.shift()!.split('\n')[0];
  const rank = (section: string) => {
    const heading = section.split('\n', 1)[0].toLowerCase();
    if (/lessons from reviews/.test(heading)) return 0;
    if (/convention|touch|style|rule|invariant|security|privacy/.test(heading)) return 1;
    if (/definition of done|gate|check|build|test|verif/.test(heading)) return 2;
    if (/project|overview|summary|phase|status|what/.test(heading)) return 3;
    return 4;
  };
  const note = '\n\n[Condensed for this question. The reading index, layout and other sections are in .cppo/briefing.md.]';
  let room = limit - bytes(note) - (title ? bytes(title) + 2 : 0);
  const keep = new Map<number, string>();
  // The reading index and layout matter when working in the repo, not for a question about one change.
  const candidates = parts.map((section, i) => [i, section.trim()] as const)
    .filter(([, section]) => !/^##\s+(?:where to read|layout|reading)/i.test(section));
  for (const [i, section] of candidates.sort((a, b) => rank(a[1]) - rank(b[1]) || a[0] - b[0])) {
    if (room < 256) break;
    const piece = clipBriefing(section, room - 2);
    keep.set(i, piece);
    room -= bytes(piece) + 2;
  }
  return clipBriefing([title, ...keep.values()].filter(Boolean).join('\n\n') + note, limit);
}

/** Reads the working tree, never git, so the lead's unsaved-to-git notes take effect immediately. */
export function buildBriefing({ repo, runner = 'claude', checks, recent, limits = {}, excludeTaskId }: {
  repo: string; runner?: BriefingRunner; checks?: string; recent: RecentTask[]; limits?: BriefingLimits; excludeTaskId?: string;
}): Briefing {
  const answer = runner === 'answer';
  const totalLimit = cap(limits.totalBytes, answer ? CONSULTATION_BRIEFING_BYTES - bytes(CONSULTATION_HEADING) - 2 : 24 * KB);
  if (!totalLimit) return { text: '', parts: [] };
  const fileLimit = cap(limits.fileBytes, answer ? CONSULTATION_BRIEFING_BYTES - bytes(CONSULTATION_HEADING) - 2 : 12 * KB);
  // Checks and recent work are short and bounded; they keep their room when large files overflow the total.
  const sections: Array<{ name: string; text: string; reserve?: boolean }> = [];
  const add = (name: string, heading: string, content: string, limit: number, reserve = false) => {
    if (content.trim() && limit) sections.push({ name, text: clipBriefing(`## ${heading}\n\n${content.trim()}`, limit), reserve });
  };
  // The same file under two names (e.g. CLAUDE.md -> AGENTS.md) is sent once, and never when the runner reads it natively.
  const seen = new Set<string>();
  const file = (name: string) => {
    const real = repoFile(repo, name);
    if (!real || seen.has(real)) return;
    seen.add(real);
    // Consultations get the briefing's most useful sections rather than its first few KB.
    const content = answer && name === '.cppo/briefing.md'
      ? mapDefined(readRepoFile(repo, name, 12 * KB), (text) => condenseBriefing(text, fileLimit - bytes(`## ${name}\n\n`)))
      : readRepoFile(repo, name, fileLimit);
    // Keep a full 12 KB project file; its delivery heading does not consume the file budget.
    if (content !== undefined) {
      const limit = !answer && name === '.cppo/briefing.md' ? fileLimit + bytes(`## ${name}\n\n`) : fileLimit;
      add(name, name, clipBriefing(content, fileLimit), limit);
    }
  };
  file('.cppo/briefing.md');
  if (!answer) {
    // agy.ts does not override instruction discovery. Assume agy reads GEMINI.md,
    // not CLAUDE.md or AGENTS.md; include those explicitly for Google workers.
    const native = { claude: 'CLAUDE.md', codex: 'AGENTS.md', google: 'GEMINI.md' }[runner];
    const nativeReal = repoFile(repo, native);
    if (nativeReal) seen.add(nativeReal);
    for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) if (name !== native) file(name);
    if (checks?.trim()) add('checks', 'Checks', `Checks: \`${checks.trim()}\` — CPPO runs this on your result after you finish; failures come back to you.`, fileLimit, true);
    const tasks = selectRecentTasks(repo, recent, limits.recentTasks ?? 5, excludeTaskId);
    if (tasks.length) add(`recent work: ${tasks.length} task${tasks.length === 1 ? '' : 's'}`, 'Recent work in this repo', tasks.map((t) => [
      `- ${new Date(t.ended ?? t.started).toISOString().slice(0, 10)} · ${t.worker} · ${t.status}${t.applied ? ' / applied' : ' / not applied'}`,
      `  Task: ${t.task.split(/\r?\n/, 1)[0].slice(0, 160)}`,
      `  Changed files: ${t.files?.slice(0, 12).join(', ') || '(none)'}${(t.files?.length ?? 0) > 12 ? ', …' : ''}`,
      t.report ? `  Report: ${t.report.slice(0, 400).replace(/\s+/g, ' ')}` : '',
    ].filter(Boolean).join('\n')).join('\n\n'), cap(limits.recentBytes, 6 * KB), true);
  }
  const full = sections.map((s) => s.text).join('\n\n');
  if (bytes(full) <= totalLimit) return { text: full, parts: sections.map((s) => ({ name: s.name, bytes: bytes(s.text) })) };
  // Reserve an explicit notice even when an earlier file fills the entire total budget.
  const notice = clipBriefing('## Clipping\n\n[Later project briefing content clipped to fit the total limit.]', totalLimit);
  const sent: typeof sections = [];
  let room = totalLimit - bytes(notice) - 2;
  const reservedBytes = sections.filter((s) => s.reserve).reduce((n, s) => n + bytes(s.text) + 2, 0);
  // Only when the reserved parts fit with room to spare; otherwise fall back to filling in order.
  const reserving = reservedBytes < room;
  if (reserving) room -= reservedBytes;
  let filled = false;
  for (const s of sections) {
    if (reserving && s.reserve) { sent.push(s); continue; }
    if (filled) continue;
    const available = room - (sent.length ? 2 : 0);
    if (available <= bytes(`## ${s.name}\n\n`)) { filled = true; continue; }
    const text = prefix(s.text, available);
    sent.push({ name: s.name, text });
    room -= bytes(text) + (sent.length > 1 ? 2 : 0);
    if (text !== s.text) filled = true;
  }
  sent.push({ name: 'clipping', text: notice });
  return { text: sent.map((s) => s.text).join('\n\n'), parts: sent.map((s) => ({ name: s.name, bytes: bytes(s.text) })) };
}

export function briefingSummary(briefing: Briefing): BriefingSummary {
  return { bytes: bytes(briefing.text), parts: briefing.parts };
}

export function describeBriefing(summary: BriefingSummary): string {
  return `Briefing: ${(summary.bytes / KB).toFixed(1)} KB (${summary.parts.map((p) => p.name === '.cppo/briefing.md' ? 'briefing.md' : p.name).join(', ') || 'empty'})`;
}

/** The caller's task/context owns the budget. Only the added briefing may be clipped or omitted. */
export function prependConsultationBriefing(context: string | undefined, task: string, briefing: string, maxChars: number): string | undefined {
  if (!briefing) return context;
  const heading = CONSULTATION_HEADING;
  const separator = context ? '\n\n' : '';
  const room = maxChars - task.length - (context?.length ?? 0) - heading.length - separator.length;
  // Include the wrapper in the short briefing's byte cap. A byte budget no larger
  // than the remaining character budget also fits MAX_CONTEXT_CHARS for Unicode.
  const bodyLimit = Math.min(room, CONSULTATION_BRIEFING_BYTES - bytes(heading + separator));
  if (bodyLimit < bytes(CLIPPED) + 1) return context;
  const text = clipBriefing(briefing, bodyLimit);
  return heading + text + separator + (context ?? '');
}
