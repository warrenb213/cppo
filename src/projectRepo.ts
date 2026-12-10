import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { Briefing, BriefingRunner, buildBriefing, readRecentTasks, repoFile } from './briefing';
import { workingRoot } from './workdir';

/** Shared by agent tasks, consultations and the briefing editor: the first folder's git top level. */
export async function workspaceRepoRoot(): Promise<string> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) throw new Error('This window has no folder open.');
  return new Promise((resolve, reject) => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: folder, timeout: 30_000 }, (err, stdout) => {
      if (err) reject(new Error(`${folder} is not in a git repository — agent tasks work on a worktree of one.`));
      else resolve(stdout.trim());
    });
  });
}

export function projectBriefing(repo: string, runner: BriefingRunner = 'claude', opts: { checks?: string; excludeTaskId?: string } = {}): Briefing {
  if (!vscode.workspace.isTrusted) return { text: '', parts: [] };
  const cfg = vscode.workspace.getConfiguration('cppo', vscode.Uri.file(repo));
  if (!cfg.get<boolean>('briefing.enabled', true) || (runner === 'answer' && !cfg.get<boolean>('briefing.consultations', true))) {
    return { text: '', parts: [] };
  }
  const count = cfg.get<number>('briefing.recentTasks', 5);
  return buildBriefing({
    repo, runner, checks: opts.checks ?? cfg.get<string>('agentTasks.checks', ''),
    recent: runner === 'answer' || count === 0 ? [] : readRecentTasks(path.join(workingRoot(), 'agent-tasks')),
    limits: { recentTasks: count }, excludeTaskId: opts.excludeTaskId,
  });
}

const TEMPLATE = `# Project briefing

## Conventions
<!-- Naming, style, and patterns workers should follow. -->

## Architecture notes
<!-- Key modules, entry points, and how the pieces fit together. -->

## Build & test
<!-- Commands and prerequisites for verifying changes. -->

## Don't touch
<!-- Files, generated output, or behavior workers should leave alone. -->
`;

export async function editProjectBriefing(): Promise<void> {
  if (!vscode.workspace.isTrusted) throw new Error('Project briefings are unavailable in Restricted Mode.');
  const repo = await workspaceRepoRoot();
  const dir = path.join(repo, '.cppo');
  try { fs.mkdirSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  // The editor must not create or open a briefing through an escaping .cppo/file symlink either.
  if (!repoFile(repo, '.cppo')) throw new Error('.cppo must be a directory inside this repository.');
  const file = path.join(dir, 'briefing.md');
  try {
    fs.writeFileSync(file, TEMPLATE, { flag: 'wx', mode: 0o600 });
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  const safe = repoFile(repo, '.cppo/briefing.md');
  if (!safe || !fs.statSync(safe).isFile()) throw new Error('.cppo/briefing.md must be a file inside this repository.');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(safe)));
}
