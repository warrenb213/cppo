import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { ClientRequest } from 'http';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { reserveHostLock } from './hostLock';

/** No VS Code dependency: parsing, public requests and host-wide bookkeeping. */
export type ClientKind = 'codex' | 'google';
export const CLIENTS = {
  codex: {
    name: 'Codex',
    latest: 'https://registry.npmjs.org/@openai/codex/latest',
    notes: 'https://github.com/openai/codex/releases',
  },
  google: {
    name: 'Antigravity',
    latest: 'https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md',
    notes: 'https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md',
  },
} as const;
export const CLIENT_CHECK_TTL = 24 * 60 * 60 * 1000;
const MAX_RESPONSE = 1024 * 1024;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

function semver(value: string): { core: number[]; pre: string[] } | undefined {
  if (value.length > 128) return undefined;
  const m = SEMVER.exec(value);
  if (!m) return undefined;
  const core = m.slice(1, 4).map(Number);
  const pre = m[4]?.split('.') ?? [];
  if (!core.every(Number.isSafeInteger) || pre.some((s) => /^\d+$/.test(s) && (s.length > 1 && s[0] === '0'))) return undefined;
  return { core, pre };
}

/** Accept only the CLI's version line, never an unrelated number in diagnostics. */
export function parseClientVersion(output: string): string | undefined {
  const value = output.trim().replace(/^codex-cli\s+/, '').replace(/^v/, '');
  return semver(value) ? value : undefined;
}

/** Semver precedence, including preview installs; build metadata has no precedence. */
export function compareVersions(a: string, b: string): number | undefined {
  const av = semver(a), bv = semver(b);
  if (!av || !bv) return undefined;
  for (let i = 0; i < 3; i++) if (av.core[i] !== bv.core[i]) return av.core[i] > bv.core[i] ? 1 : -1;
  if (!av.pre.length || !bv.pre.length) return av.pre.length === bv.pre.length ? 0 : av.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(av.pre.length, bv.pre.length); i++) {
    const x = av.pre[i], y = bv.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn !== yn) return xn ? -1 : 1;
    // Numeric identifiers may exceed JS's integer precision.
    if (xn && x.length !== y.length) return x.length > y.length ? 1 : -1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function stableVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = semver(value);
  return v && !v.pre.length ? value : undefined;
}

/** Ignore preview headings, and take the first release rather than sorting the changelog. */
export function firstChangelogVersion(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = /^##\s+(\S+)/.exec(line);
    const v = m && stableVersion(m[1]);
    if (v) return v;
  }
  return undefined;
}

export interface ClientVersion {
  checkedAt?: number;
  generation?: number;
  installed?: string;
  latest?: string;
  /** Monotonic watermarks also suppress old versions if a source rolls back. */
  notified?: string;
  skipped?: string;
}
type CachedClient = Omit<ClientVersion, 'installed'> & { installedByBinary?: Record<string, string> };
type Cache = Partial<Record<ClientKind, CachedClient>>;

function binaryKey(realPath: string): string {
  return createHash('sha256').update(realPath).digest('hex');
}

function versionFor(v: CachedClient | undefined, realPath: string): ClientVersion {
  if (!v) return {};
  const { installedByBinary, ...release } = v;
  return { ...release, installed: installedByBinary?.[binaryKey(realPath)] };
}

function recordInstalled(v: CachedClient, realPath: string, version: string): void {
  const readings = v.installedByBinary ??= {};
  const key = binaryKey(realPath);
  delete readings[key];
  readings[key] = version;
  // Bound the cache as installations are replaced or removed.
  const keys = Object.keys(readings);
  for (const old of keys.slice(0, Math.max(0, keys.length - 32))) delete readings[old];
}

export function updateAvailable(v: ClientVersion): boolean {
  return Boolean(v.installed && stableVersion(v.latest) && compareVersions(v.latest!, v.installed) === 1);
}

export function shouldNotify(v: ClientVersion): boolean {
  return updateAvailable(v) && (!v.notified || compareVersions(v.latest!, v.notified) === 1) &&
    (!v.skipped || compareVersions(v.latest!, v.skipped) === 1);
}

export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export type UpdateCommand = { method: 'npm' | 'homebrew' | 'agy'; command: string };

/** The caller supplies fs.realpath(bin), so symlinks don't disguise the install method. */
export function chooseUpdateCommand(kind: ClientKind, bin: string, realPath: string, latest: string): UpdateCommand | undefined {
  if (!stableVersion(latest)) return undefined;
  if (kind === 'google') return { method: 'agy', command: `${quoteShell(bin)} update` };
  const brew = /^(?:\/opt\/homebrew\/|\/usr\/local\/(?:Cellar|Homebrew)\/|\/home\/linuxbrew\/\.linuxbrew\/)|\/\.linuxbrew\//.test(realPath);
  const npm = /^(.*)\/lib\/node_modules\/@openai\/codex(?:\/|$)/.exec(realPath);
  if (npm && !(brew && /\/(?:Cellar|Caskroom)\//.test(realPath))) {
    // An nvm install must use its own npm/node, even if the terminal's default changed.
    const prefix = npm[1] || '/';
    const prefixNpm = path.join(prefix, 'bin', 'npm');
    let executable = false;
    try {
      fs.accessSync(prefixNpm, fs.constants.X_OK);
      executable = fs.statSync(prefixNpm).isFile();
    } catch { /* custom prefixes can have Codex without npm */ }
    const runner = executable ? `PATH=${quoteShell(path.join(prefix, 'bin'))}:"$PATH" ${quoteShell(prefixNpm)}` : 'npm';
    return { method: 'npm', command: `${runner} install -g @openai/codex@${latest} --prefix ${quoteShell(prefix)}` };
  }
  if (brew) {
    const prefix = realPath.startsWith('/opt/homebrew/') ? '/opt/homebrew' : realPath.includes('/.linuxbrew/') ? realPath.split('/.linuxbrew/')[0] + '/.linuxbrew' : '/usr/local';
    return { method: 'homebrew', command: `${quoteShell(path.join(prefix, 'bin', 'brew'))} upgrade codex` };
  }
  return undefined;
}

/** The terminal owns the lock, including across extension-host reloads. */
export function lockedUpdateScript(root: string, realPath: string, command: string, statusFile: string, recheck?: { bin: string; latest: string }): string {
  const lock = quoteShell(path.join(root, `client-update-${binaryKey(realPath)}.lock`));
  const status = quoteShell(statusFile);
  // Another window may have finished this update while this one waited for confirmation: check again under the lock.
  const already = recheck && stableVersion(recheck.latest)
    // Exact match on a successful, bounded probe, with Antigravity's own auto-updater kept out of it (as in the daily probe).
    ? [`if cppo_cur=$(AGY_CLI_DISABLE_AUTO_UPDATE=true timeout 10 ${quoteShell(recheck.bin)} --version 2>/dev/null) && [ "$(printf '%s\\n' "$cppo_cur" | head -n 1 | sed -e 's/^codex-cli //' -e 's/^v//' -e 's/[[:space:]]*$//')" = ${quoteShell(recheck.latest)} ]; then printf '%s\\n' ${quoteShell(`Already at ${recheck.latest}; nothing to do.`)}; printf '%s\\n' 0 > ${status}; exit 0; fi`]
    : [];
  const update = [
    ...already,
    `printf '%s\\n' running > ${status}`,
    `printf '%s\\n' ${quoteShell(command)}`,
    command,
    'cppo_status=$?',
    `printf '%s\\n' "$cppo_status" > ${status}`,
    'exit "$cppo_status"',
  ].join('; ');
  // Keep the inode for subsequent runs. The kernel releases the lock when its holders exit.
  return `umask 077; flock -n -E 75 ${lock} /bin/bash -c ${quoteShell(update)}; ` +
    'cppo_status=$?; ' +
    `if [ ! -s ${status} ]; then ` +
    `if [ "$cppo_status" -eq 75 ]; then printf '%s\\n' busy > ${status}; ` +
    `else printf '%s\\n' lock-error > ${status}; fi; exit "$cppo_status"; fi; ` +
    'printf \'\\nUpdate finished (exit %s). Press Enter to close this terminal.\\n\' "$cppo_status"; ' +
    'read -r cppo_update_done; exit "$cppo_status"';
}

/** Fixed public URLs only: no proxy credentials, cookies, identifiers or redirects. */
export function fetchLatestVersion(kind: ClientKind, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // VS Code wraps http(s).get/request with authenticated proxy resolution. The
    // public request constructor and an HTTPS agent make this GET directly instead.
    const agent = new https.Agent({ keepAlive: false });
    let request: ClientRequest | undefined;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      agent.destroy();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
      request?.destroy();
      cleanup();
    };
    const abort = () => fail(new Error('Version request cancelled'));
    // Reject independently of socket assignment or any extension-host transport hooks.
    const timer = setTimeout(() => fail(new Error('Version request timed out after 10 s')), 10_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try {
      const url = new URL(CLIENTS[kind].latest);
      request = new ClientRequest({
        protocol: 'https:', hostname: url.hostname, port: 443, path: url.pathname,
        method: 'GET', headers: { 'User-Agent': 'cppo' }, agent,
      }, (response) => {
        response.on('error', fail);
        if (response.statusCode !== 200) {
          response.destroy();
          fail(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) fail(new Error('Version response exceeds 1 MB'));
          else chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          try {
            const body = Buffer.concat(chunks).toString('utf8');
            const version = kind === 'codex' ? stableVersion(JSON.parse(body).version) : firstChangelogVersion(body);
            if (!version) throw new Error('No stable release version in response');
            settled = true;
            resolve(version);
            cleanup();
          } catch (err) { fail(err as Error); }
        });
      });
      request.on('error', fail);
      request.end();
    } catch (err) { fail(err as Error); }
  });
}

export function installedClientVersion(bin: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('CLI version check cancelled')); return; }
    // agy has a background self-updater, even on passive invocations.
    const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
    const child = spawn(bin, ['--version'], { cwd: os.homedir(), env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (err?: Error, version?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (err) {
        // npm's Codex launcher can have a native child: bound the whole probe, not only its wrapper.
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        }
        reject(err);
      } else resolve(version!);
    };
    const abort = () => finish(new Error('CLI version check cancelled'));
    const timer = setTimeout(() => finish(new Error('CLI version timed out after 4 s')), 4000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > 16 * 1024) finish(new Error('CLI version output exceeds 16 KB'));
      else chunks.push(chunk);
    });
    child.stdout.once('error', (err) => finish(err));
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      const version = code === 0 && parseClientVersion(Buffer.concat(chunks).toString('utf8'));
      finish(version ? undefined : new Error(code === 0 ? 'Unrecognized CLI version' : `CLI version exited with status ${code}`), version || undefined);
    });
  });
}

/** Small, private cache shared by every window/account on this host. */
export class ClientVersionCache {
  constructor(readonly file: string, private readonly log: (message: string) => void = () => undefined) {}

  private read(): Cache {
    try {
      if (fs.statSync(this.file).size > 16 * 1024) throw new Error('Version cache exceeds 16 KB');
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const cache: Cache = {};
      for (const kind of ['codex', 'google'] as const) {
        const v = raw?.[kind];
        if (!v || typeof v !== 'object') continue;
        cache[kind] = {
          checkedAt: typeof v.checkedAt === 'number' && Number.isFinite(v.checkedAt) ? v.checkedAt : undefined,
          generation: Number.isSafeInteger(v.generation) && v.generation >= 0 ? v.generation : undefined,
          installedByBinary: Object.fromEntries(Object.entries(v.installedByBinary ?? {}).flatMap(([key, value]) => {
            const version = typeof value === 'string' ? parseClientVersion(value) : undefined;
            return /^[a-f0-9]{64}$/.test(key) && version ? [[key, version]] : [];
          }).slice(-32)),
          latest: stableVersion(v.latest), notified: stableVersion(v.notified), skipped: stableVersion(v.skipped),
        };
      }
      return cache;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`client versions: reading cache failed — ${err}`);
      return {};
    }
  }

  version(kind: ClientKind, realPath: string): ClientVersion {
    return versionFor(this.read()[kind], realPath);
  }

  /** Short transactions only. Reserve requests and notices before releasing the lock. */
  private async change<T>(fn: (cache: Cache) => T): Promise<T> {
    const lock = reserveHostLock(`${this.file}.locks`);
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    const deadline = Date.now() + 5000;
    try {
      while (!lock.ready()) {
        if (Date.now() >= deadline) throw new Error('Version cache is busy');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const cache = this.read();
      const result = fn(cache);
      await fs.promises.writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
      await fs.promises.chmod(tmp, 0o600);
      await fs.promises.rename(tmp, this.file);
      return result;
    } finally {
      lock.release();
      await fs.promises.unlink(tmp).catch(() => undefined);
    }
  }

  async check(kind: ClientKind, bin: string, force = false, signal?: AbortSignal): Promise<ClientVersion> {
    const realPath = await fs.promises.realpath(bin);
    let installed: string | undefined;
    try { installed = await installedClientVersion(realPath, signal); }
    catch (err) { this.log(`client versions: ${CLIENTS[kind].name} version failed — ${err}`); }
    signal?.throwIfAborted();
    const generation = await this.change((cache) => {
      const v = cache[kind] ??= {};
      if (installed) recordInstalled(v, realPath, installed);
      const due = force || !v.checkedAt || v.checkedAt > Date.now() || Date.now() - v.checkedAt >= CLIENT_CHECK_TTL;
      if (!due) return undefined;
      v.checkedAt = Date.now(); // failed requests also count toward the daily limit
      return v.generation = (v.generation ?? 0) + 1;
    });
    if (generation !== undefined) {
      try {
        const latest = await fetchLatestVersion(kind, signal);
        await this.change((cache) => {
          const v = cache[kind];
          if (v?.generation === generation) v.latest = latest;
        });
      } catch (err) { this.log(`client versions: ${CLIENTS[kind].name} latest version failed — ${err}`); }
    }
    return this.version(kind, realPath);
  }

  async claimNotice(kind: ClientKind, realPath: string, expectedLatest?: string): Promise<ClientVersion | undefined> {
    return this.change((cache) => {
      const v = cache[kind];
      const reading = versionFor(v, realPath);
      if (!v || (expectedLatest && v.latest !== expectedLatest) || !shouldNotify(reading)) return undefined;
      v.notified = v.latest;
      return reading;
    });
  }

  async skip(kind: ClientKind, version: string): Promise<void> {
    if (!stableVersion(version)) return;
    await this.change((cache) => {
      const v = cache[kind] ??= {};
      if (!v.skipped || compareVersions(version, v.skipped) === 1) v.skipped = version;
    });
  }

  async rereadInstalled(kind: ClientKind, bin: string): Promise<string> {
    const realPath = await fs.promises.realpath(bin);
    const installed = await installedClientVersion(realPath);
    await this.change((cache) => { recordInstalled(cache[kind] ??= {}, realPath, installed); });
    return installed;
  }
}
