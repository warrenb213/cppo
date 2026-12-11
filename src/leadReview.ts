import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import type { ReviewResponse } from './agentTasks';
import type { TaskView } from './handoff';
import { diffSummary } from './taskDiff';

function git(repo: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args,
      { cwd: repo, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`Git review diff failed: ${stderr.trim() || err.message}`));
        else resolve(stdout);
      });
    child.stdin?.end();
  });
}

export function reviewPaths(paths: unknown): string[] | undefined {
  if (paths === undefined) return undefined;
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string' || !p || p.includes('\0') ||
      p.includes('\\') || path.posix.isAbsolute(p) || /^[a-z]:/i.test(p) || p.split('/').includes('..'))) {
    throw new Error('paths must be repo-relative paths without .. or backslashes.');
  }
  return paths.map((p: string) => path.posix.normalize(p).replace(/\/$/, '') || '.');
}

export async function leadReviewDiff(repo: string, base: 'HEAD' | 'staged', paths?: string[]): Promise<{ diff: string; stat: string; skipped: string[] }> {
  const specs = paths?.map((p) => `:(literal)${p}`) ?? [];
  let revision = 'HEAD';
  if (base === 'HEAD') {
    try { await git(repo, ['rev-parse', '--verify', 'HEAD']); }
    catch { revision = (await git(repo, ['hash-object', '-t', 'tree', '--stdin'])).trim(); }
  }
  const [tracked, untracked] = await Promise.all([
    git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
      ...(base === 'staged' ? ['--cached'] : [revision]), '--', ...specs]),
    git(repo, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  let diff = tracked;
  const skipped: string[] = [];
  for (const name of untracked.split('\0').filter(Boolean)) {
    if (paths?.length && !paths.some((p) => p === '.' || name === p || name.startsWith(p + '/'))) continue;
    const file = path.join(repo, name);
    try {
      const stat = await fs.promises.lstat(file);
      // Never follow untracked links into private files outside the repo.
      if (!stat.isFile() || stat.size > 1024 * 1024) { skipped.push(`${name} (${stat.isSymbolicLink() ? 'symlink' : stat.size > 1024 * 1024 ? 'over 1 MB' : 'not a regular file'})`); continue; }
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let data: Buffer;
      try {
        const buffer = Buffer.alloc(1024 * 1024 + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        data = buffer.subarray(0, offset);
      } finally { await handle.close(); }
      if (data.length > 1024 * 1024 || data.includes(0)) { skipped.push(`${name} (${data.length > 1024 * 1024 ? 'over 1 MB' : 'binary'})`); continue; }
      const text = data.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(data)) { skipped.push(`${name} (binary or non-UTF-8)`); continue; }
      const lines = text ? text.replace(/\n$/, '').split('\n') : [];
      const quoted = (p: string) => /[^\x20-\x7e]|["\\]/.test(p) ? '"' + [...Buffer.from(p)].map((byte) =>
        byte < 32 || byte >= 127 ? '\\' + byte.toString(8).padStart(3, '0') : byte === 34 || byte === 92 ? '\\' + String.fromCharCode(byte) : String.fromCharCode(byte)).join('') + '"' : p;
      diff += `diff --git ${quoted('a/' + name)} ${quoted('b/' + name)}\nnew file mode ${stat.mode & 0o111 ? '100755' : '100644'}\n--- /dev/null\n+++ ${quoted('b/' + name)}\n`;
      if (lines.length) diff += `@@ -0,0 +1,${lines.length} @@\n` + lines.map((line) => '+' + line + '\n').join('') + (text.endsWith('\n') ? '' : '\\ No newline at end of file\n');
    } catch (err) { skipped.push(`${name} (could not read: ${(err as Error).message})`); }
  }
  return { diff, stat: diffSummary(diff), skipped };
}

interface LeadReview {
  id: string; repo: string; purpose: string; started: number; ended?: number; owner: number;
  status: 'running' | 'done' | 'failed'; result?: ReviewResponse; deliveredAt?: number; waiterSeenAt?: number;
}

/** Persist compact results without saving workspace diffs. */
export class LeadReviews {
  private readonly records = new Map<string, LeadReview>();
  private readonly active = new Map<string, number>();
  constructor(private readonly root: string) {}

  private file(id: string): string { return path.join(this.root, id + '.json'); }
  private save(r: LeadReview): void {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const tmp = this.file(r.id) + '.' + randomUUID() + '.tmp';
    try {
      try {
        const previous = JSON.parse(fs.readFileSync(this.file(r.id), 'utf8')) as LeadReview;
        r.deliveredAt = Math.max(r.deliveredAt ?? 0, previous.deliveredAt ?? 0) || undefined;
        r.waiterSeenAt = Math.max(r.waiterSeenAt ?? 0, previous.waiterSeenAt ?? 0) || undefined;
      } catch { /* First write. */ }
      fs.writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
      fs.renameSync(tmp, this.file(r.id));
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  private get(id: string): LeadReview | undefined {
    if (!/^r[a-z0-9]{9,}$/.test(id)) return undefined;
    let r = this.records.get(id);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as LeadReview;
      if (saved.id === id) {
        if (!r || r.owner !== process.pid) r = { ...saved, waiterSeenAt: Math.max(r?.waiterSeenAt ?? 0, saved.waiterSeenAt ?? 0) || undefined };
        else {
          r.deliveredAt = Math.max(r.deliveredAt ?? 0, saved.deliveredAt ?? 0) || undefined;
          r.waiterSeenAt = Math.max(r.waiterSeenAt ?? 0, saved.waiterSeenAt ?? 0) || undefined;
        }
      }
    } catch { /* The in-memory result still works if persistence is unavailable. */ }
    if (!r) return undefined;
    if (r.ended && r.ended < Date.now() - 86_400_000) {
      this.records.delete(id);
      try { fs.rmSync(this.file(id), { force: true }); } catch { /* Expired in memory either way. */ }
      return undefined;
    }
    if (r.status === 'running' && r.owner !== process.pid) {
      try { process.kill(r.owner, 0); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          r.status = 'failed'; r.ended = Date.now();
          r.result = { error: 'Review interrupted by an extension host restart. Start review_changes again.', notes: [] };
          this.save(r);
        }
      }
    }
    this.records.set(id, r); return r;
  }

  start(repo: string, purpose: string, run: (id: string) => Promise<ReviewResponse>, finished?: (r: LeadReview) => void): string {
    // Prune expired finished results without touching tasks or other hosts' running work.
    try { for (const name of fs.readdirSync(this.root)) if (/^r[a-z0-9]{9,}\.json$/.test(name)) this.get(name.slice(0, -5)); } catch { /* First review. */ }
    const id = 'r' + randomUUID().replace(/-/g, '');
    const r: LeadReview = { id, repo, purpose, started: Date.now(), owner: process.pid, status: 'running' };
    this.save(r); this.records.set(id, r);
    // Yield before reading the workspace or consulting providers so MCP answers at once.
    setImmediate(() => void (async () => {
      let result: ReviewResponse;
      try { result = await run(id); }
      catch (err) { result = { error: (err as Error).message, notes: [] }; }
      if (r.status !== 'running') return;
      r.result = result;
      r.status = 'error' in r.result ? 'failed' : 'done'; r.ended = Date.now();
      try { this.save(r); } catch { /* Keep the finished result in memory. */ }
      try { finished?.(r); } catch { /* Optional lesson capture cannot fail a review. */ }
    })());
    return id;
  }

  dispose(): void {
    for (const r of this.records.values()) if (r.owner === process.pid && r.status === 'running') {
      r.status = 'failed'; r.ended = Date.now();
      r.result = { error: 'Review interrupted by an extension host restart. Start review_changes again.', notes: [] };
      try { this.save(r); } catch { /* Best effort during shutdown. */ }
    }
  }

  view(id: string): TaskView | undefined {
    const r = this.get(id);
    return r && { id, worker: r.result && 'reviewer' in r.result ? r.result.reviewer : 'reviewer', status: r.status,
      minutes: Math.round(((r.ended ?? Date.now()) - r.started) / 60_000), turns: 0, files: 0, applied: false,
      deliveredAt: r.deliveredAt, waiterSeenAt: r.waiterSeenAt, waiterActive: this.active.has(id), lastAction: 'reviewing changes' };
  }

  beginWaiter(ids: string[]): () => void {
    for (const id of ids) {
      this.active.set(id, (this.active.get(id) ?? 0) + 1);
      const r = this.get(id);
      if (r) {
        r.waiterSeenAt = Date.now();
        // A watching host must never overwrite the owner's in-flight result.
        if (r.owner === process.pid || r.status !== 'running') {
          try { this.save(r); } catch { /* Keep the live waiter in memory. */ }
        }
      }
    }
    return () => { for (const id of ids) {
      const count = (this.active.get(id) ?? 1) - 1;
      if (count) this.active.set(id, count); else this.active.delete(id);
    } };
  }

  markDelivered(id: string): void {
    const r = this.get(id);
    if (r && r.status !== 'running') {
      r.deliveredAt = Date.now(); try { this.save(r); } catch { /* Keep the delivery receipt in memory. */ }
    }
  }

  async wait(id: string, seconds: number, signal?: AbortSignal, deliver = true): Promise<{ text: string; isError?: boolean }> {
    const deadline = Date.now() + Math.min(240, Math.max(0, seconds)) * 1000;
    let r = this.get(id);
    if (!r) return { text: `Unknown review ${id}.`, isError: true };
    while (r.status === 'running' && Date.now() < deadline && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, Math.min(250, Math.max(0, deadline - Date.now())));
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
      });
      r = this.get(id) ?? r;
    }
    if (r.status === 'running') return { text: `Review ${id} is still running. Use the background waiter or call wait_review again.` };
    if (deliver) this.markDelivered(id);
    const result = r.result;
    const duration = Math.round(((r.ended ?? Date.now()) - r.started) / 1000);
    return { text: `Review ${id}: ${r.status}\n` + (!result ? 'No result.' : 'error' in result ? result.error :
      `${result.text}\nVerdict: ${result.verdict}.\nReviewer: ${result.reviewer} (${result.sameProvider ? 'same provider — no other provider could review' : 'other provider'}).`) +
      `\nDuration: ${duration} s.` + (result?.notes.length ? '\n' + result.notes.join('\n') : '') };
  }
}
