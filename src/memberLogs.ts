import * as fs from 'fs';
import * as path from 'path';

const MEMBER_LOG_MAX = 5 * 1024 * 1024;

/** Member IDs are filenames, never paths from a runner's output. */
export function memberLogPath(dir: string, id: string): string | undefined {
  return /^[\w-]+$/.test(id) ? path.join(dir, 'members', `${id}.jsonl`) : undefined;
}

/** Keep a bounded, atomic snapshot before the runner removes its private logs. */
export function saveMemberLog(dir: string, id: string, source: string): boolean {
  const dest = memberLogPath(dir, id);
  if (!dest) return false;
  const tmp = `${dest}.${process.pid}.tmp`;
  let fd: number | undefined;
  try {
    if (fs.existsSync(dest)) return fs.statSync(dest).isFile(); // a previous finish already saved it
    fd = fs.openSync(source, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, MEMBER_LOG_MAX));
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (!n) break;
      read += n;
    }
    let data = buf.subarray(0, read);
    if (size > MEMBER_LOG_MAX) {
      // Drop the partial last JSON line; the note remains a parseable event.
      data = data.subarray(0, data.lastIndexOf(10) + 1);
      const note = JSON.stringify({ type: 'cppo_truncated', content: 'Member log truncated at 5 MB; later events omitted.' });
      data = Buffer.concat([data, Buffer.from(`${note}\n`)]);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, dest);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Saved logs win; an active member may only have a live log so far. */
export function readMemberLog(dir: string, id: string, live?: string): string | undefined {
  for (const file of [memberLogPath(dir, id), live]) {
    if (!file) continue;
    try { return fs.readFileSync(file, 'utf8'); } catch { /* absent or still being created */ }
  }
  return undefined;
}

/** Logs can end mid-write. Only complete JSON objects are useful to a renderer. */
export function jsonLines<T>(text: string): T[] {
  const events: T[] = [];
  for (const line of text.split('\n')) {
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && !Array.isArray(ev)) events.push(ev as T);
    } catch { /* partial or diagnostic line */ }
  }
  return events;
}
