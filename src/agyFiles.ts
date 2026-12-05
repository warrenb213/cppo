/** Read-only workspace tools for agy. Standalone Node MCP server: no extension APIs. */
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { spawn } from 'child_process';

const root = fs.realpathSync(process.argv[2]);
const OUTPUT_LIMIT = 100_000;
const TRUNCATED = '\n[truncated — narrow with path/max_results]';
type Args = Record<string, unknown>;
type GitOutput = { text: string; truncated: boolean };

function inside(file: string): boolean {
  const rel = path.relative(root, file);
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Resolve even historical/deleted paths through their nearest existing parent. */
function confinedPath(value: unknown = '.'): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('path must be a string without NUL characters');
  const file = path.resolve(root, value);
  let parent = file;
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  const real = path.resolve(fs.realpathSync(parent), path.relative(parent, file));
  if (!inside(file) || !inside(real)) throw new Error('Path is outside this worktree');
  if (path.relative(root, real).split(path.sep)[0] === '.git') throw new Error('The worktree .git folder is unavailable; use the git history tools');
  return real;
}

function bounded(text: string): string {
  if (Buffer.byteLength(text) <= OUTPUT_LIMIT) return text;
  const bytes = Buffer.from(text);
  let end = OUTPUT_LIMIT - Buffer.byteLength(TRUNCATED);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8') + TRUNCATED;
}

/** Fixed executable/arguments only; never invoke a shell, pager, textconv or external diff. */
function git(args: string[]): Promise<GitOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '--no-pager', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', (chunk: Buffer) => {
      const room = OUTPUT_LIMIT - size;
      if (chunk.length > room) truncated = true;
      if (room > 0) {
        const part = chunk.subarray(0, room);
        chunks.push(part);
        size += part.length;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(0, OUTPUT_LIMIT); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(stderr.trim() || `git ended with ${code}`));
      else resolve({ text: Buffer.concat(chunks).toString('utf8'), truncated });
    });
  });
}

function count(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error('Result limits must be positive integers');
  return Math.min(value, max);
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.length) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function revision(value: unknown): string {
  const rev = required(value, 'revision');
  if (rev.length > 200 || rev.startsWith('-') || !/^[A-Za-z0-9._\/~^@{}:+-]+$/.test(rev)) throw new Error('Invalid git revision');
  return rev;
}

function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** The useful path-glob subset, without dependencies or shell expansion. */
function globRegex(glob: string): RegExp {
  let source = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (ch === '?') source += '[^/]';
    else if (ch === '{') { braces++; source += '(?:'; }
    else if (ch === '}' && braces) { braces--; source += ')'; }
    else if (ch === ',' && braces) source += '|';
    else source += escapeRegex(ch);
  }
  if (braces) throw new Error('Unclosed brace in glob');
  return new RegExp(`^${source}$`);
}

function matchesGlob(glob: string, matcher: RegExp, rel: string): boolean {
  return matcher.test(glob.includes('/') ? rel : path.posix.basename(rel));
}

/** Git ignores apply; skip deleted files, symlinks (including escaping parents), and .git. */
async function filesUnder(value: unknown): Promise<{ files: Array<{ rel: string; file: string; size: number }>; truncated: boolean }> {
  const base = confinedPath(value);
  const relBase = path.relative(root, base).split(path.sep).join('/');
  const listing = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', ...(relBase ? ['--', `:(literal)${relBase}`] : [])]);
  const names = listing.text.split('\0');
  names.pop(); // last entry is empty, or incomplete when output was capped
  const files: Array<{ rel: string; file: string; size: number }> = [];
  for (const rel of new Set(names)) {
    try {
      const file = confinedPath(rel);
      const sub = path.relative(base, file);
      if (sub === '..' || sub.startsWith(`..${path.sep}`) || path.isAbsolute(sub)) continue;
      const stat = fs.lstatSync(path.join(root, rel));
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      files.push({ rel: rel.split(path.sep).join('/'), file, size: stat.size });
    } catch { /* deleted or inaccessible */ }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, truncated: listing.truncated };
}

const pathProperty = { type: 'string', description: 'Optional file or directory path relative to the worktree root. Paths outside the worktree and .git are refused.' };
const maxProperty = { type: 'integer', minimum: 1, maximum: 1000, default: 200 };
const definitions = [
  { name: 'search_files', description: 'Search text in worktree files with a JavaScript regular expression (or literal fixed_strings). Honors .gitignore, skips symlinks, binary files and files over 2 MB. Returns root-relative path:line: text. Narrow with path, glob or max_results.', inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: pathProperty, glob: { type: 'string', description: 'File glob: **, *, ?, {a,b}; without / matches basenames.' }, ignore_case: { type: 'boolean' }, fixed_strings: { type: 'boolean' }, max_results: maxProperty }, required: ['pattern'] } },
  { name: 'find_files', description: 'Find worktree files by glob (** directories, * and ?, {a,b} alternatives). Globs without / match basenames; paths are relative to the root. Honors .gitignore and skips symlinks and deleted files.', inputSchema: { type: 'object', properties: { glob: { type: 'string' }, path: pathProperty, max_results: maxProperty }, required: ['glob'] } },
  { name: 'list_dir', description: 'List one worktree directory, sorted; directories end in /, files include byte sizes. Skips .git and symlinks. Use this to discover paths before reading files.', inputSchema: { type: 'object', properties: { path: pathProperty } } },
  { name: 'git_log', description: 'Read commit history (short hash, date, author and subject), optionally for a worktree path or starting revision. Defaults to 30 commits, maximum 200. Read-only; no shell needed.', inputSchema: { type: 'object', properties: { path: pathProperty, rev: { type: 'string' }, max_count: { type: 'integer', minimum: 1, maximum: 200, default: 30 } } } },
  { name: 'git_show', description: 'Read a commit and its patch/stat, or a historical file using rev:path. Set stat_only for a short overview; narrow by path when output is truncated. No external diff or textconv.', inputSchema: { type: 'object', properties: { rev: { type: 'string' }, path: pathProperty, stat_only: { type: 'boolean' } }, required: ['rev'] } },
  { name: 'git_diff', description: 'Read a diff from a revision to another revision, or to the current worktree if to is omitted. Set stat_only for a summary or narrow by path. No external diff or textconv.', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, path: pathProperty, stat_only: { type: 'boolean' } }, required: ['from'] } },
];

async function callTool(name: string, args: Args): Promise<string> {
  if (name === 'search_files' || name === 'find_files') {
    const listing = await filesUnder(args.path);
    const max = count(args.max_results, 200, 1000);
    const glob = args.glob === undefined && name === 'search_files' ? undefined : required(args.glob, 'glob');
    const matcher = glob === undefined ? undefined : globRegex(glob);
    const pattern = name === 'search_files' ? required(args.pattern ?? args.query, 'pattern') : undefined;
    const regex = pattern === undefined ? undefined : new RegExp(args.fixed_strings ? escapeRegex(pattern) : pattern, args.ignore_case ? 'i' : '');
    const out: string[] = [];
    let bytes = 0;
    let truncated = listing.truncated;
    const add = (line: string) => {
      if (out.length >= max || bytes + Buffer.byteLength(line) + 1 > OUTPUT_LIMIT) { truncated = true; return false; }
      out.push(line);
      bytes += Buffer.byteLength(line) + 1;
      return true;
    };
    search: for (const entry of listing.files) {
      if (glob && matcher && !matchesGlob(glob, matcher, entry.rel)) continue;
      if (!regex) { if (!add(entry.rel)) break; continue; }
      if (entry.size > 2 * 1024 * 1024) continue;
      try {
        const buf = fs.readFileSync(entry.file);
        if (buf.subarray(0, 8192).includes(0)) continue;
        let line = 0;
        for (const text of buf.toString('utf8').split(/\r?\n/)) {
          line++;
          if (regex.test(text) && !add(`${entry.rel}:${line}: ${text.trim().slice(0, 300)}`)) break search;
        }
      } catch { /* disappeared while searching */ }
    }
    return bounded(out.join('\n') + (truncated ? TRUNCATED : ''));
  }
  if (name === 'list_dir') {
    const dir = confinedPath(args.path);
    const out: string[] = [];
    let bytes = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git' || entry.isSymbolicLink()) continue;
      let line: string;
      try {
        const file = confinedPath(path.join(dir, entry.name));
        line = entry.isDirectory() ? `${entry.name}/` : `${entry.name}\t${fs.statSync(file).size} bytes`;
      } catch { continue; }
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > OUTPUT_LIMIT) return bounded(out.join('\n') + TRUNCATED);
      out.push(line);
    }
    return bounded(out.join('\n'));
  }
  if (name === 'git_log' || name === 'git_show' || name === 'git_diff') {
    const paths = args.path === undefined ? [] : ['--', `:(literal)${path.relative(root, confinedPath(args.path)).split(path.sep).join('/') || '.'}`];
    let command: string[];
    const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--stat', ...(args.stat_only ? [] : ['--patch'])];
    if (name === 'git_log') command = ['log', '--format=%h %ad %an%x09%s', '--date=short', '-n', String(count(args.max_count, 30, 200)), ...(args.rev === undefined ? [] : ['--end-of-options', revision(args.rev)]), ...paths];
    else if (name === 'git_show') command = ['show', ...diffFlags, '--end-of-options', revision(args.rev), ...paths];
    else command = ['diff', ...diffFlags, '--end-of-options', revision(args.from), ...(args.to === undefined ? [] : [revision(args.to)]), ...paths];
    const result = await git(command);
    return bounded(result.text + (result.truncated ? TRUNCATED : ''));
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handle(value: unknown): Promise<void> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }) + '\n');
    return;
  }
  const message = value as { id?: unknown; method?: string; params?: Args };
  if (typeof message.method !== 'string') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, error: { code: -32600, message: 'Invalid request' } }) + '\n');
    return;
  }
  if (message.id === undefined || message.method?.startsWith('notifications/')) return;
  const respond = (result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
  switch (message.method) {
    case 'initialize': respond({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cppo-files', version: '1.0.0' } }); break;
    case 'ping': respond({}); break;
    case 'tools/list': respond({ tools: definitions }); break;
    case 'tools/call': {
      try {
        const text = await callTool(required(message.params?.name, 'tool name'), (message.params?.arguments ?? {}) as Args);
        respond({ content: [{ type: 'text', text }] });
      } catch (err) {
        respond({ content: [{ type: 'text', text: bounded((err as Error).message) }], isError: true });
      }
      break;
    }
    default: process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }) + '\n');
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  try { void handle(JSON.parse(line)); }
  catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
});
