/** Git quotes unusual paths as C strings, including octal UTF-8 bytes. */
function gitPath(value: string): string {
  if (!value.startsWith('"')) return value;
  const bytes: number[] = [];
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  for (let i = 1; i < value.length - 1; i++) {
    if (value[i] !== '\\') { bytes.push(...Buffer.from(value[i])); continue; }
    const octal = value.slice(i + 1).match(/^[0-7]{1,3}/)?.[0];
    if (octal) { bytes.push(parseInt(octal, 8)); i += octal.length; }
    else { i++; bytes.push(...Buffer.from(escapes[value[i]] ?? value[i])); }
  }
  return Buffer.from(bytes).toString('utf8');
}

export interface FileDiff { text: string; paths: string[]; added: number; removed: number; binary: boolean }

export function fileDiffs(diff: string): FileDiff[] {
  return diff.split(/(?=^diff --git )/m).filter((text) => text.startsWith('diff --git ')).map((text) => {
    const lines = text.split('\n');
    const header = lines[0].slice('diff --git '.length);
    const pair = header.match(/^("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
    let before = pair ? gitPath(pair[1]).replace(/^a\//, '') : '';
    let after = pair ? gitPath(pair[2]).replace(/^b\//, '') : '';
    // Without hunks (binary or mode changes), a name containing " b/" is ambiguous.
    const middle = (header.length - 1) / 2;
    if (Number.isInteger(middle) && header.startsWith('a/') && header[middle] === ' ' &&
        header.slice(middle + 1) === 'b/' + header.slice(2, middle)) before = after = header.slice(2, middle);
    let added = 0, removed = 0, inHunk = false;
    for (const line of lines.slice(1)) {
      if (line.startsWith('@@ ')) { inHunk = true; continue; }
      if (inHunk) {
        if (line.startsWith('+')) added++;
        if (line.startsWith('-')) removed++;
      } else if (line.startsWith('--- ')) before = gitPath(line.slice(4)).replace(/^a\//, '');
      else if (line.startsWith('+++ ')) after = gitPath(line.slice(4)).replace(/^b\//, '');
      else if (line.startsWith('rename from ')) before = gitPath(line.slice(12));
      else if (line.startsWith('rename to ')) after = gitPath(line.slice(10));
    }
    return { text, paths: [...new Set([before, after].filter((p) => p && p !== '/dev/null'))], added, removed,
      binary: /^GIT binary patch$|^Binary files /m.test(text) };
  });
}

export function diffSummary(diff: string): string {
  return fileDiffs(diff).map((file) => `${file.paths.join(' → ')}: +${file.added}/−${file.removed}${file.binary ? ' (binary)' : ''}`).join('\n');
}

export function inlineDiff(diffs: string[]): boolean {
  return diffs.reduce((n, diff) => n + Buffer.byteLength(diff, 'utf8'), 0) <= 8 * 1024;
}

export function compactDiff(diff: string, id: string, file: string, inline = inlineDiff([diff])): string {
  if (!diff.trim()) return 'No file changes.';
  return `${diffSummary(diff)}\n\n${inline ? diff : `Full diff: call show_diff with task_id "${id}" (optionally paths), or read ${file}`}`;
}

export function filterDiff(diff: string, paths?: string[]): string {
  if (!paths?.length) return diff;
  const wanted = new Set(paths);
  return fileDiffs(diff).filter((file) => file.paths.some((p) => wanted.has(p))).map((file) => file.text).join('');
}

export function diffPage(diff: string, offset = 0, maxChars = 40_000): string {
  const start = Math.max(0, Math.floor(offset));
  const end = Math.min(diff.length, start + Math.min(45_000, Math.max(1, Math.floor(maxChars))));
  if (start >= diff.length) return 'No more diff text.';
  return diff.slice(start, end) + (end < diff.length ? `\n… (more: call show_diff again with offset ${end})` : '');
}
