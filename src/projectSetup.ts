import * as fs from 'fs';
import * as path from 'path';
import { clipBriefing, readRepoFile, repoFile } from './briefing';

export interface CheckCandidate {
  label: string;
  command: string;
  reason: string;
}

/** Detection reads bounded project files only; it never loads VS Code or runs project code. */
export function detectProjectChecks(repo: string): CheckCandidate[] {
  const candidates: Array<CheckCandidate & { rank: number }> = [];
  const has = (file: string) => Boolean(repoFile(repo, file));
  const read = (file: string) => readRepoFile(repo, file, 128 * 1024) ?? '';
  const add = (rank: number, label: string, command: string, reason: string) => candidates.push({ rank, label, command, reason });
  try {
    const pkg = JSON.parse(read('package.json'));
    const scripts = pkg.scripts ?? {};
    const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn'
      : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';
    const names = ['check-types', 'typecheck', 'lint', 'test', 'build'].filter((name) =>
      typeof scripts[name] === 'string' && scripts[name].trim() && !/no test specified/i.test(scripts[name]));
    const command = (name: string) => `${manager} run ${name}`;
    const ranks: Record<string, number> = { 'check-types': 100, typecheck: 99, lint: 90, test: 85, build: 80 };
    for (const name of names) add(ranks[name], name, command(name), `package.json scripts.${name}; ${manager} lockfile${manager === 'npm' && !has('package-lock.json') && !has('npm-shrinkwrap.json') ? ' not found, npm default' : ''}`);
    const types = names.find((name) => name === 'check-types' || name === 'typecheck');
    if (types && names.includes('test')) add(95, `${types} + test`, `${command(types)} && ${command('test')}`, 'Type checking followed by tests');
  } catch { /* Missing or incomplete package.json must not hide other ecosystems. */ }

  if (has('CMakeLists.txt')) {
    const tests = cmakeHasTests(repo);
    add(92, tests ? 'CMake build + tests' : 'CMake build',
      'cmake -S "$CPPO_WORKTREE" -B "$CPPO_CHECK_CACHE/build" && cmake --build "$CPPO_CHECK_CACHE/build" -j' +
        (tests ? ' && ctest --test-dir "$CPPO_CHECK_CACHE/build" --output-on-failure' : ''),
      tests ? 'CMake project with testing enabled' : 'CMake project; no test declarations found');
  }
  if (has('Cargo.toml')) {
    const cargo = 'CARGO_TARGET_DIR="$CPPO_CHECK_CACHE/target" cargo';
    add(94, 'Cargo check', `${cargo} check`, 'Cargo.toml; reuse compiled dependencies in the check cache');
    add(86, 'Cargo test', `${cargo} test`, 'Compile and run Rust tests');
    add(89, 'Cargo check + test', `${cargo} check && ${cargo} test`, 'Check Rust code, then run tests');
  }
  if (has('go.mod')) add(93, 'Go vet + test', 'go vet ./... && go test ./...', 'go.mod; vet and test all packages');
  if (['pyproject.toml', 'setup.cfg', 'tox.ini', 'pytest.ini'].some(has)) {
    const tox = has('tox.ini') || /^\s*\[tool\.tox(?:\]|\.)/m.test(read('pyproject.toml')) || /^\s*\[tox\]/m.test(read('setup.cfg'));
    add(88, tox ? 'tox' : 'pytest', tox ? 'tox' : 'pytest -q', tox ? 'tox configuration found' : 'Python project or pytest configuration found');
  }
  const makefile = ['Makefile', 'makefile', 'GNUmakefile'].find(has);
  if (makefile) {
    const targets = [...read(makefile).matchAll(/^([^\s#:=][^:\r\n]*):(?!=)/gm)].flatMap((m) => m[1].trim().split(/\s+/));
    for (const target of ['check', 'test']) if (targets.includes(target)) {
      add(target === 'check' ? 87 : 84, `make ${target}`, `make ${target}`, `${makefile} defines a ${target} target`);
    }
  }
  if (['gradlew', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some(has)) {
    add(91, 'Gradle check', './gradlew check', 'Gradle project; use its wrapper to run checks');
  }
  if (has('pom.xml')) add(91, 'Maven verify', 'mvn -q verify', 'pom.xml; build and verify the project');
  return candidates.sort((a, b) => b.rank - a.rank).slice(0, 6).map(({ rank, ...candidate }) => candidate);
}

function cmakeHasTests(repo: string): boolean {
  let remaining = 300;
  const skip = new Set(['node_modules', 'vendor', 'build', 'dist', 'target', '.venv', 'venv']);
  const declaresTests = (relative: string): boolean => {
    const text = (readRepoFile(repo, relative, 128 * 1024) ?? '').replace(/#\[(=*)\[[\s\S]*?\]\1\]/g, '').replace(/#[^\n]*/g, '');
    return /\b(?:enable_testing|add_test)\s*\(/i.test(text);
  };
  if (declaresTests('CMakeLists.txt')) return true;
  const scan = (dir: string, depth: number): boolean => {
    if (depth > 4 || remaining <= 0) return false;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(repo, dir), { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (--remaining < 0) break;
      const relative = path.join(dir, entry.name);
      if (entry.isFile() && (entry.name === 'CMakeLists.txt' || entry.name.endsWith('.cmake'))) {
        if (declaresTests(relative)) return true;
      }
    }
    return entries.some((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !skip.has(entry.name) && scan(path.join(dir, entry.name), depth + 1));
  };
  return scan('', 0);
}

export function projectSetupContext(repo: string, candidates: CheckCandidate[], chosen: string): string {
  const files = ['README.md', 'README.rst', 'README', 'readme.md'];
  const readme = files.find((name) => repoFile(repo, name));
  const sections: string[] = [];
  for (const name of [...(readme ? [readme] : []), 'CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) {
    const limit = name === readme ? 12 * 1024 : 8 * 1024;
    const content = readRepoFile(repo, name, limit);
    if (content?.trim()) sections.push(`## ${name}\n\n${clipBriefing(content, limit)}`);
  }
  const entries = fs.readdirSync(repo, { withFileTypes: true }).filter((e) => e.name !== '.git');
  sections.push(`## Top-level files\n\n${entries.slice(0, 100).map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n')}${entries.length > 100 ? '\n[File list clipped]' : ''}`);
  sections.push(`## Checks\n\nChosen command: ${clipBriefing(chosen || '(no checks)', 1024)}\nDetected candidates:\n${candidates.map((c) => `- ${clipBriefing(c.command, 512)} (${c.label})`).join('\n') || '(none)'}`);
  return sections.join('\n\n');
}

export function projectBriefingTemplate(candidates: CheckCandidate[], chosen: string): string {
  return clipBriefing(`# Project briefing

## Project and layout
<!-- Describe the project, its entry points, and the main source folders. -->

## Conventions
<!-- Naming, style, and patterns workers should follow. -->

## Build & check
${chosen ? `Configured checks: \`${clipBriefing(chosen, 1024)}\`.` : 'No project checks configured.'}
${candidates.length ? '\nDetected commands to confirm:\n' + candidates.map((c) => `- \`${clipBriefing(c.command, 256)}\``).join('\n') + '\n' : ''}
<!-- Add prerequisites and explain which commands to use. -->

## Don’t touch
<!-- Files, generated output, or behavior workers should leave alone. Keep secrets out. -->
`, 3 * 1024);
}
