import { fileDiffs, type FileDiff } from './taskDiff';
import { parseReviewFindings } from './reviewLessons';

export interface ReviewPart { diff: string; paths: string[] }

/** Repeat file headers and keep consecutive hunks together. Huge hunks get valid continuation headers. */
function splitFile(text: string, budget: number): string[] | undefined {
  if (text.length <= budget) return [text];
  const start = text.search(/^@@ /m);
  if (start < 0) return undefined;
  const header = text.slice(0, start);
  const pieces: string[] = [];
  for (const hunk of text.slice(start).split(/(?=^@@ )/m)) {
    if (header.length + hunk.length <= budget) { pieces.push(hunk); continue; }
    const lines = hunk.split(/(?<=\n)/);
    const match = lines.shift()?.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (!match) return undefined;
    let old = Number(match[1]), next = Number(match[2]);
    let chunk = '', removed = 0, added = 0;
    const flush = () => {
      pieces.push(`@@ -${old},${removed} +${next},${added} @@\n${chunk}`);
      old += removed; next += added; chunk = ''; removed = added = 0;
    };
    for (const line of lines) {
      // Leave room for the generated hunk header, including large line numbers.
      if (header.length + line.length + 100 > budget) return undefined;
      if (chunk && header.length + chunk.length + line.length + 100 > budget && !line.startsWith('\\')) flush();
      chunk += line;
      if (line.startsWith('-') || line.startsWith(' ')) removed++;
      if (line.startsWith('+') || line.startsWith(' ')) added++;
    }
    if (chunk) flush();
  }
  const parts: string[] = [];
  let current = header;
  for (const piece of pieces) {
    if (current.length > header.length && current.length + piece.length > budget) { parts.push(current); current = header; }
    if (current.length + piece.length > budget) return undefined;
    current += piece;
  }
  if (current.length > header.length) parts.push(current);
  return parts;
}

export function reviewParts(diff: string, budget: number, limit = 8): { parts: ReviewPart[]; unreviewed: string[] } {
  const parts: ReviewPart[] = [], unreviewed = new Set<string>();
  // Keep a whole directory together when it fits, then related stems within large directories.
  const related = (p: string) => p.replace(/\.[^/.]+$/, '').replace(/[.-](?:test|spec)$/, '');
  const files = fileDiffs(diff).sort((a, b) => related(a.paths[0] ?? '').localeCompare(related(b.paths[0] ?? '')));
  const directories = new Map<string, FileDiff[]>();
  for (const file of files) {
    const name = file.paths[0] ?? '';
    const dir = name.slice(0, name.lastIndexOf('/') + 1);
    const group = directories.get(dir) ?? [];
    group.push(file); directories.set(dir, group);
  }
  const combine = (group: FileDiff[]): ReviewPart => ({ diff: group.map((f) => f.text).join(''), paths: [...new Set(group.flatMap((f) => f.paths))] });
  const fits = (part: ReviewPart) => part.diff.length + part.paths.join(', ').length + 2 <= budget;
  const emit = (part: ReviewPart, append = true) => {
    const last = parts[parts.length - 1];
    const paths = [...new Set([...(last?.paths ?? []), ...part.paths])];
    if (append && last && fits({ diff: last.diff + part.diff, paths })) {
      last.diff += part.diff; last.paths = paths;
    } else if (parts.length < limit) parts.push(part);
    else part.paths.forEach((p) => unreviewed.add(p));
  };
  for (const directory of directories.values()) {
    const whole = combine(directory);
    if (fits(whole)) { emit(whole); continue; }
    const stems = new Map<string, FileDiff[]>();
    for (const file of directory) {
      const key = related(file.paths[0] ?? '');
      const group = stems.get(key) ?? [];
      group.push(file); stems.set(key, group);
    }
    for (const group of stems.values()) {
      const siblings = combine(group);
      if (fits(siblings)) { emit(siblings); continue; }
      for (const file of group) {
        const chunks = splitFile(file.text, budget - file.paths.join(', ').length - 2);
        if (!chunks) { file.paths.forEach((p) => unreviewed.add(p)); continue; }
        for (const chunk of chunks) emit({ diff: chunk, paths: file.paths }, chunks.length === 1);
      }
    }
  }
  return { parts, unreviewed: [...unreviewed] };
}

export function reviewVerdict(text: string): 'clean' | 'issues' | 'unclear' {
  const first = text.split(/\r?\n/).find((line) => line.trim())?.replace(/[*`_#>]/g, '').trim();
  return first?.match(/^VERDICT:\s*(clean|issues)\b/i)?.[1].toLowerCase() as 'clean' | 'issues' | undefined ?? 'unclear';
}

export function incompleteReviewText(text: string): string {
  return 'Incomplete review: some files or parts were not reviewed; a clean verdict cannot be confirmed.\n\n' + text;
}

/** Synthesis is optional: preserve verdicts and severity even when that call fails. */
export function mergeReviewFindings(texts: string[]): string {
  const rank = { high: 0, medium: 1, low: 2 };
  const findings = texts.flatMap(parseReviewFindings).sort((a, b) => rank[a.severity] - rank[b.severity]);
  const seen = new Set<string>();
  const unique = findings.filter((f) => {
    const key = f.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0, 10);
  const issues = texts.some((t) => reviewVerdict(t) === 'issues') || unique.length > 0;
  return `VERDICT: ${issues ? 'issues' : 'clean'}` + unique.map((f, i) => `\n${i + 1}. [${f.severity}] ${f.text}`).join('');
}
