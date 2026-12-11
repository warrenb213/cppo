import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { clipBriefing, readRepoFile, repoFile } from './briefing';

export interface ProjectMemoryFile { folder: string; name: string }

export function claudeProjectKey(repo: string): string {
  return path.resolve(repo).replace(/[^a-z0-9]/gi, '-');
}

/** Only enumerate project memory folders; never open profile settings or credentials. */
export function discoverProjectMemory(repo: string, configDirs: string[], home = os.homedir()): ProjectMemoryFile[] {
  const profiles = new Set([...configDirs, path.join(home, '.claude')]);
  const found: ProjectMemoryFile[] = [];
  const seen = new Set<string>();
  for (const dir of profiles) {
    const folder = path.join(dir, 'projects', claudeProjectKey(repo), 'memory');
    try {
      // CPPO shares one projects folder across profiles through a link, so follow that one; refuse links below it.
      if (!fs.statSync(path.join(dir, 'projects')).isDirectory() ||
        [path.join('projects', claudeProjectKey(repo)), path.join('projects', claudeProjectKey(repo), 'memory')]
          .some((part) => !fs.lstatSync(path.join(dir, part)).isDirectory())) continue;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
        Number(b.name === 'MEMORY.md') - Number(a.name === 'MEMORY.md') || a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
        const real = repoFile(folder, entry.name);
        if (!real || seen.has(real)) continue;
        seen.add(real);
        found.push({ folder: fs.realpathSync(folder), name: entry.name });
      }
    } catch { /* Missing or unreadable optional notes do not prevent drafting. */ }
  }
  return found;
}

/** Called only after opt-in. The index (MEMORY.md) comes first and whole where it fits, then rulings and decisions, then the rest. */
export const PROJECT_MEMORY_BUDGET = 32 * 1024;
export function projectMemoryContext(files: ProjectMemoryFile[], budget = PROJECT_MEMORY_BUDGET): string {
  const sections = ['## Owner’s saved Claude Code notes and rulings\n\nThese are the owner’s saved project notes. MEMORY.md indexes them in one line each. Use relevant decisions as background; omit personal data and secrets.'];
  const rank = (name: string) => name === 'MEMORY.md' ? 0 : /^(?:ruling|decision|feedback)/i.test(name) ? 1 : 2;
  const ordered = [...files].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  for (const file of ordered) {
    // Discovery saved the canonical folder; do not follow a replacement link after consent.
    try { if (fs.realpathSync(file.folder) !== file.folder) continue; } catch { continue; }
    const used = Buffer.byteLength(sections.join('\n\n'));
    const limit = Math.min(file.name === 'MEMORY.md' ? 28 * 1024 : 4 * 1024, budget - used - 64);
    if (limit < 512) break;
    const content = readRepoFile(file.folder, file.name, limit);
    if (content?.trim()) sections.push(`### ${file.name}\n\n${clipBriefing(content, limit)}`);
  }
  return clipBriefing(sections.join('\n\n'), budget);
}
