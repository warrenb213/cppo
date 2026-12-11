import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { repoFile } from './briefing';
import { CheckCandidate, CheckTool } from './projectSetup';

export interface ToolAvailability { tool: CheckTool; available: boolean; summary: string; unverified?: boolean }
const LOOKUP_TIMEOUT_MS = 8_000;
export interface CheckedCandidate extends CheckCandidate { availability: ToolAvailability[] }
const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
const installs: Record<string, string> = {
  cargo: 'install Rust (rustup)', cmake: 'install CMake', ctest: 'install CMake', ninja: 'install Ninja',
  npm: 'install Node.js and npm', node: 'install Node.js', pnpm: 'install pnpm', yarn: 'install Yarn', bun: 'install Bun',
  go: 'install Go', python: 'install Python', python3: 'install Python 3', pytest: 'install pytest', tox: 'install tox',
  make: 'install Make', mvn: 'install Maven', java: 'install a JDK',
};
const versionTools = new Set([...Object.keys(installs), 'sh', 'bash', 'gradle']);

interface ToolRun { value?: string; timedOut: boolean; ran: boolean }
function toolOutput(file: string, args: string[], timeout: number, cwd: string): Promise<string | undefined> {
  return toolRun(file, args, timeout, cwd).then((run) => run.value);
}

function toolRun(file: string, args: string[], timeout: number, cwd: string): Promise<ToolRun> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', done = false;
    const finish = (value?: string, timedOut = false, ran = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // On POSIX, also kill descendants holding inherited pipes open.
      if (child.pid) {
        try {
          if (process.platform === 'win32') child.kill();
          else process.kill(-child.pid, 'SIGKILL');
        } catch { /* Already exited. */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ value, timedOut, ran });
    };
    const timer = setTimeout(() => finish(undefined, true), timeout);
    child.stdout.on('data', (data: Buffer) => { stdout = (stdout + data.toString()).slice(0, 16 * 1024); });
    child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(0, 16 * 1024); });
    child.on('error', () => finish());
    child.on('close', (code) => finish(code === 0 ? (stdout || stderr).trim() : undefined, false, true));
  });
}

/** Use the checks' bash login shell so discovery agrees with the runtime PATH. */
function shellOutput(command: string, timeout: number, shell: string, cwd: string): Promise<string | undefined> {
  return toolOutput(shell, ['-lc', command], timeout, cwd);
}

/** Native Windows hosts may have no POSIX shell; PATH lookup must still work there. */
function pathTool(name: string, cwd: string): string | undefined {
  if (!/^[\w.+-]+$/.test(name)) return undefined;
  const extensions = process.platform === 'win32' ? ['', ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')] : [''];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const base = path.resolve(cwd, directory.replace(/^"|"$/g, ''), name);
    for (const extension of extensions) {
      const file = base + extension;
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch { /* Try the next PATH entry or executable extension. */ }
    }
  }
  return undefined;
}

/** Never execute repository scripts or wrappers merely to get a version. */
export async function resolveCheckTool(repo: string, tool: CheckTool, shell = 'bash'): Promise<ToolAvailability> {
  if (tool.file) {
    const file = repoFile(repo, tool.file);
    let present = false, available = false;
    try {
      present = Boolean(file && fs.statSync(file).isFile());
      if (present) { fs.accessSync(file!, fs.constants.X_OK); available = true; }
    } catch { /* Missing or not executable. */ }
    return { tool, available, summary: available ? `${tool.name} executable`
      : present ? `${tool.name} is not executable — chmod +x ${tool.name} or pick another`
      : `${tool.name} not found — add the script or wrapper or pick another` };
  }
  // Login shells that load nvm, pyenv or conda can take seconds to start; a slow shell is not a missing tool.
  const lookup = await toolRun(shell, ['-lc', `command -v ${quote(tool.name)}`], LOOKUP_TIMEOUT_MS, repo);
  const found = lookup.value;
  // The login shell runs the checks, so its answer wins. The plain PATH is only for hosts without that shell.
  const fallback = found || lookup.ran ? undefined : pathTool(tool.name, repo);
  if (!found && !fallback && lookup.timedOut) return { tool, available: true, unverified: true,
    summary: `${tool.name} not verified — your login shell took over ${LOOKUP_TIMEOUT_MS / 1000} s to start` };
  if (!found && !fallback) return { tool, available: false, summary: `${tool.name} not found — ${installs[tool.name] ?? `install ${tool.name}`} or pick another` };
  // CI steps can name arbitrary commands. Discovery must not run those commands.
  let version: string | undefined;
  if (versionTools.has(tool.name)) {
    version = found ? await shellOutput(`${quote(tool.name)} --version`, 3_000, shell, repo)
      : await toolOutput(fallback!, ['--version'], 3_000, repo);
  }
  const first = version?.split(/\r?\n/)[0].replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').slice(0, 120);
  const summary = first ? `${tool.name} ${first.replace(new RegExp(`^${tool.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(?:version\\s+)?`, 'i'), '')}` : `${tool.name} found (version unavailable)`;
  return { tool, available: true, summary: summary + (fallback ? ' (plain PATH only; login shell could not verify)' : '') };
}

export async function checkCandidateTools(repo: string, candidates: CheckCandidate[], shell?: string): Promise<CheckedCandidate[]> {
  const unique = new Map<string, CheckTool>();
  for (const candidate of candidates) for (const tool of candidate.tools) unique.set(JSON.stringify(tool), tool);
  const queue = [...unique];
  const results = new Map<string, ToolAvailability>();
  // Bound simultaneous shells and share results across candidates in this setup run.
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const [key, tool] = queue.shift()!;
      results.set(key, await resolveCheckTool(repo, tool, shell));
    }
  }));
  return candidates.map((candidate) => ({ ...candidate, availability: candidate.tools.map((tool) => results.get(JSON.stringify(tool))!) }))
    .sort((a, b) => Number(a.availability.some((tool) => !tool.available)) - Number(b.availability.some((tool) => !tool.available)));
}

export function availabilityDetail(candidate: CheckedCandidate): string {
  const available = candidate.availability.filter((tool) => tool.available && !tool.unverified).map((tool) => tool.summary);
  const unverified = candidate.availability.filter((tool) => tool.unverified).map((tool) => tool.summary);
  const missing = candidate.availability.filter((tool) => !tool.available).map((tool) => tool.summary);
  return [candidate.detail ?? candidate.reason, candidate.command, available.length ? `✓ ${available.join(', ')}` : '', unverified.length ? `? ${unverified.join('; ')}` : '', missing.length ? `⚠ ${missing.join('; ')}` : ''].filter(Boolean).join(' — ');
}
