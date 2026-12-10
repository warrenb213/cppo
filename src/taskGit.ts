import { execFile } from 'child_process';
import { randomBytes } from 'crypto';

export const IDENTITY = {
  GIT_AUTHOR_NAME: 'CPPO', GIT_AUTHOR_EMAIL: 'agent-task@localhost',
  GIT_COMMITTER_NAME: 'CPPO', GIT_COMMITTER_EMAIL: 'agent-task@localhost',
};

export class GitError extends Error {
  constructor(message: string, readonly code: number | string | undefined, readonly stdout: string) { super(message); }
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, opts: { timeoutMs?: number; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = opts.timeoutMs ?? 120_000;
    const child = execFile('git', args, {
      cwd, env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024, timeout, killSignal: 'SIGKILL',
    }, (err, stdout, stderr) => {
      if (err) reject(new GitError(err.killed
        ? `git ${args[0]} took longer than ${Math.round(timeout / 1000)} s and was stopped`
        : `git ${args[0]}: ${(stderr || err.message).toString().trim().split('\n').slice(-2).join(' ')}`, err.code ?? undefined, stdout.toString()));
      else resolve(stdout.toString());
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export async function retainCommit(repo: string, ref: string, commit: string): Promise<void> {
  await git(repo, ['update-ref', '--no-deref', ref, commit]);
}

export async function deleteRefs(repo: string, prefix: string): Promise<void> {
  const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', prefix + '/'])).trim().split('\n').filter(Boolean);
  if (refs.length) await git(repo, ['update-ref', '--no-deref', '--stdin'], undefined, { input: refs.map((ref) => `delete ${ref}\n`).join('') });
}

let gitFeatures: Promise<{ mergeTree: boolean; explicitBase: boolean }> | undefined;

export async function requireMergeTree(repo: string): Promise<{ explicitBase: boolean }> {
  gitFeatures ??= git(repo, ['--version']).then((output) => {
    const version = /\b(\d+)\.(\d+)/.exec(output);
    if (!version) throw new Error('Could not determine the Git version.');
    const major = Number(version[1]), minor = Number(version[2]);
    return { mergeTree: major > 2 || (major === 2 && minor >= 38), explicitBase: major > 2 || (major === 2 && minor >= 40) };
  }).catch((err) => { gitFeatures = undefined; throw err; }); // a transient failure must not stick until reload
  const features = await gitFeatures;
  if (!features.mergeTree) throw new Error('This operation needs git 2.38 or newer.');
  return features;
}

/** Exit 1 still supplies a complete tree, containing conflict markers. */
export async function mergeTree(repo: string, left: string, right: string, base?: string, ref?: string): Promise<{ tree: string; conflicts: string[] }> {
  const features = await requireMergeTree(repo);
  if (base && !features.explicitBase) {
    if (!ref) throw new Error('An apply ref is required to merge with an explicit base.');
    const temporary = `${ref}/explicit-base-${randomBytes(8).toString('hex')}`;
    try {
      // Git 2.38/2.39 can select this base through ordinary commit ancestry.
      const leftTree = (await git(repo, ['rev-parse', `${left}^{tree}`])).trim();
      const rightTree = (await git(repo, ['rev-parse', `${right}^{tree}`])).trim();
      const syntheticLeft = await treeCommit(repo, leftTree, [base], `${temporary}/left`, 'agent apply left');
      const syntheticRight = await treeCommit(repo, rightTree, [base], `${temporary}/right`, 'agent apply right');
      return await mergeTree(repo, syntheticLeft, syntheticRight);
    } finally { await deleteRefs(repo, temporary); }
  }
  let output: string;
  try { output = await git(repo, ['merge-tree', '--write-tree', '--name-only', '-z', ...(base ? [`--merge-base=${base}`] : []), left, right]); }
  catch (err) {
    if (!(err instanceof GitError) || err.code !== 1) throw err;
    output = err.stdout;
  }
  const [tree, ...rest] = output.split('\0');
  if (!/^[a-f0-9]{40,64}$/.test(tree)) throw new Error('Git did not return a merged tree.');
  const end = rest.indexOf('');
  return { tree, conflicts: end < 0 ? [] : [...new Set(rest.slice(0, end))] };
}

export async function treeCommit(repo: string, tree: string, parents: string[], ref: string, message: string): Promise<string> {
  const commit = (await git(repo, ['commit-tree', tree, ...[...new Set(parents)].flatMap((p) => ['-p', p]), '-m', message], IDENTITY)).trim();
  await retainCommit(repo, ref, commit);
  return commit;
}

async function isAncestor(repo: string, ancestor: string, commit: string): Promise<boolean> {
  try { await git(repo, ['merge-base', '--is-ancestor', ancestor, commit]); return true; }
  catch (err) {
    if (err instanceof GitError && err.code === 1) return false;
    throw err;
  }
}

/** Each intermediate commit keeps the previous merge's ancestry for the next merge. */
export async function mergeCommits(repo: string, commits: string[], ref: string): Promise<{ commit: string; conflicts: string[] }> {
  if (!commits.length) throw new Error('No task results to merge.');
  let commit = commits[0];
  const conflicts = new Set<string>();
  for (const next of [...new Set(commits)].slice(1)) {
    if (await isAncestor(repo, commit, next)) { commit = next; continue; }
    if (await isAncestor(repo, next, commit)) continue;
    const merged = await mergeTree(repo, commit, next);
    merged.conflicts.forEach((file) => conflicts.add(file));
    commit = await treeCommit(repo, merged.tree, [commit, next], ref, 'agent task integration');
  }
  // The final base has exactly the predecessor results as parents.
  if (commits.length > 1) commit = await treeCommit(repo, (await git(repo, ['rev-parse', `${commit}^{tree}`])).trim(), commits, ref, 'agent task fan-in base');
  else await retainCommit(repo, ref, commit);
  return { commit, conflicts: [...conflicts] };
}

/** Only inspect files known to have conflicted; deleted files count as resolved. */
export async function conflictMarkers(repo: string, commit: string, files: string[]): Promise<string[]> {
  const unresolved: string[] = [];
  for (const file of new Set(files)) {
    const entry = await git(repo, ['ls-tree', '-z', commit, '--', file], { GIT_LITERAL_PATHSPECS: '1' });
    if (!entry) continue;
    const content = await git(repo, ['show', `${commit}:${file}`]);
    if (/^<<<<<<< .*\r?\n[\s\S]*?^=======\r?\n[\s\S]*?^>>>>>>> /m.test(content)) unresolved.push(file);
  }
  return unresolved;
}
