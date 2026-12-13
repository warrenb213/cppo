import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name can contain spaces and parentheses. Field 22 follows it.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : fields[19];
  } catch { return undefined; }
}

/** Bakery lock for short host file transactions. Each owner has its own record. */
export function reserveHostLock(dir: string): { ready(): boolean; release(): void } {
  const start = processStart(process.pid);
  if (!start) throw new Error('Could not identify the host lock owner');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `${process.pid}-${start}-${randomUUID()}`;
  const own = path.join(dir, id);
  const tmp = own + '.tmp';

  const contenders = (): Array<{ id: string; ticket: number }> => {
    const found: Array<{ id: string; ticket: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      const match = /^(\d+)-(\d+-)?[\da-f-]{36}$/.exec(name);
      if (!match) continue;
      const file = path.join(dir, name);
      if (!match[2] || processStart(Number(match[1])) !== match[2].slice(0, -1)) {
        // Legacy records lack a process identity. Unique names make stale cleanup safe.
        fs.rmSync(file, { force: true });
        fs.rmSync(file + '.tmp', { force: true });
        continue;
      }
      try {
        const ticket = Number(fs.readFileSync(file, 'utf8'));
        found.push({ id: name, ticket: Number.isSafeInteger(ticket) && ticket > 0 ? ticket : 0 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return found;
  };
  const release = () => {
    fs.rmSync(own, { force: true });
    fs.rmSync(tmp, { force: true });
  };

  try {
    // Announce that we're choosing before reading tickets. Publish the ticket atomically.
    fs.writeFileSync(own, '', { flag: 'wx', mode: 0o600 });
    const ticket = Math.max(0, ...contenders().map((c) => c.ticket)) + 1;
    fs.writeFileSync(tmp, String(ticket), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, own);
    return {
      ready: () => !contenders().some((c) => c.id !== id &&
        (!c.ticket || c.ticket < ticket || (c.ticket === ticket && c.id < id))),
      release,
    };
  } catch (err) {
    release();
    throw err;
  }
}
