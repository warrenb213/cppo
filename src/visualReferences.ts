import * as fs from 'fs';
import * as path from 'path';
import type { VisualPair } from './taskVisualChecks';

export interface CaptureRun {
  id: string;
  title: string;
  kind: 'task' | 'plan';
  date: number;
  pairs: VisualPair[];
  directory: string;
}

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function referenceName(name: string): boolean {
  return Boolean(name) && !name.includes('\\') && !path.posix.isAbsolute(name) &&
    name.split('/').every((part) => part && part !== '.' && part !== '..') && /\.(png|jpe?g|webp|gif)$/i.test(name);
}

/** Only durable captures belonging to this task/plan may be copied, never record-supplied arbitrary files. */
export async function captureFile(directory: string, produced: string): Promise<string | undefined> {
  try {
    if (!(await fs.promises.lstat(produced)).isFile()) return undefined;
    const [root, file] = await Promise.all([fs.promises.realpath(directory), fs.promises.realpath(produced)]);
    return within(root, file) ? file : undefined;
  } catch { return undefined; }
}

/** Read host-wide records, including plans and results owned by another window. */
export async function recentCaptureRuns(taskRoot: string, repo: string): Promise<CaptureRun[]> {
  const runs: CaptureRun[] = [];
  const records: Array<{ file: string; directory: string; kind: 'task' | 'plan' }> = [];
  try {
    for (const entry of await fs.promises.readdir(taskRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && !['plans', 'hosts', 'reviews'].includes(entry.name)) {
        const directory = path.join(taskRoot, entry.name);
        records.push({ file: path.join(directory, 'task.json'), directory, kind: 'task' });
      }
    }
  } catch { /* No tasks yet. */ }
  try {
    for (const entry of await fs.promises.readdir(path.join(taskRoot, 'plans'), { withFileTypes: true })) {
      if (entry.isFile() && /^p[a-z0-9]+\.json$/.test(entry.name)) records.push({
        file: path.join(taskRoot, 'plans', entry.name), directory: path.join(taskRoot, 'plans', entry.name.slice(0, -5)), kind: 'plan',
      });
    }
  } catch { /* No plans yet. */ }
  for (const record of records) {
    try {
      if ((await fs.promises.stat(record.file)).size > 2 * 1024 * 1024) continue;
      const value = JSON.parse(await fs.promises.readFile(record.file, 'utf8'));
      if (value.repo !== repo || typeof value.id !== 'string' || !Number.isFinite(value.started) || !Array.isArray(value.checks?.visual?.pairs)) continue;
      const pairs: VisualPair[] = [];
      const names = new Set<string>();
      for (const pair of value.checks.visual.pairs) {
        if (typeof pair?.name !== 'string' || typeof pair.produced !== 'string' || !referenceName(pair.name)) continue;
        if (!names.has(pair.name) && await captureFile(record.directory, pair.produced)) {
          pairs.push(pair);
          names.add(pair.name);
        }
      }
      if (pairs.length) runs.push({ id: value.id, title: String(value.title ?? value.task ?? '').split(/\r?\n/)[0].slice(0, 160),
        kind: record.kind, date: Number.isFinite(value.ended) ? value.ended : value.started, pairs, directory: record.directory });
    } catch { /* Incomplete records or cleaned-up captures do not hide other runs. */ }
  }
  return runs.sort((a, b) => b.date - a.date);
}

/** Reject symlink parents before copying, and recheck after creating missing directories. */
export async function referenceTarget(root: string, name: string, create = false): Promise<string> {
  if (!referenceName(name)) throw new Error(`Invalid reference name: ${name}`);
  if (create) await fs.promises.mkdir(root, { recursive: true });
  const target = path.join(root, ...name.split('/'));
  let parent = root;
  for (const part of name.split('/')) {
    parent = path.join(parent, part);
    try {
      const stat = await fs.promises.lstat(parent);
      if (stat.isSymbolicLink()) throw new Error(`Reference path is a symbolic link: ${parent}`);
      if (parent !== target && !stat.isDirectory()) throw new Error(`Reference parent is not a directory: ${parent}`);
      if (parent === target && !stat.isFile()) throw new Error(`Reference target is not a file: ${parent}`);
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
  if (create) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    return referenceTarget(root, name);
  }
  return target;
}
