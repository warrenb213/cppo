import * as fs from 'fs';
import * as path from 'path';
import { inflate } from 'zlib';
import { promisify } from 'util';
import { ConsultImage, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, readConsultImages } from './consultImages';

const inflateAsync = promisify(inflate);
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
export const DEFAULT_VISUAL_IMAGES = '**/*.{png,jpg,jpeg,webp}';

export interface VisualCheckConfig {
  images: string;
  references: string;
  command?: string;
  instructions?: string;
  maxPairs: number;
  pixelTolerance: number;
}

export function visualCheckConfig(value: unknown): VisualCheckConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.references !== 'string' || !v.references.trim()) return undefined;
  const bounded = (n: unknown, fallback: number, max: number) => typeof n === 'number' && Number.isFinite(n)
    ? Math.max(0, Math.min(max, Math.round(n))) : fallback;
  return {
    references: v.references.trim(), images: typeof v.images === 'string' && v.images.trim() ? v.images.trim() : DEFAULT_VISUAL_IMAGES,
    command: typeof v.command === 'string' ? v.command.trim() : undefined,
    instructions: typeof v.instructions === 'string' ? v.instructions.trim() : undefined,
    maxPairs: Math.max(1, bounded(v.maxPairs, 12, 40)),
    pixelTolerance: typeof v.pixelTolerance === 'number' && Number.isFinite(v.pixelTolerance)
      ? Math.max(0, Math.min(255, v.pixelTolerance)) : 0,
  };
}

export type VisualVerdict = 'same' | 'intended' | 'regression' | 'unclear' | 'new' | 'not compared';
export interface VisualPair {
  name: string;
  produced: string;
  reference?: string;
  verdict: VisualVerdict;
  description: string;
  reviewer?: string;
  maxDiff?: number;
}
export interface VisualCheckResult { pairs: VisualPair[]; notes: string[] }
export interface VisualReviewRequest {
  task: string;
  instructions?: string;
  names: string[];
  images: ConsultImage[];
  timeoutMs: number;
  signal: AbortSignal;
}
export type VisualReviewResponse = { reviewer: string; text: string; notes?: string[] } | { error: string; notes?: string[] };
export type VisualReviewer = (req: VisualReviewRequest) => Promise<VisualReviewResponse>;

/** Keep optional work bounded even if routing or a provider's setup stops responding. */
export function visualBounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(new Error(signal.reason instanceof Error ? signal.reason.message : 'Visual checks cancelled.')); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

function alive(signal?: AbortSignal): void { signal?.throwIfAborted(); }

/** Globs use *, **, ?, character classes and brace alternatives; never invoke a shell. */
export function visualGlob(glob: string): RegExp {
  let source = '', braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (c === '?') source += '[^/]';
    else if (c === '{') { braces++; source += '(?:'; }
    else if (c === '}' && braces) { braces--; source += ')'; }
    else if (c === ',' && braces) source += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end < 0) throw new Error('Unclosed character class in image glob.');
      const part = glob.slice(i + 1, end).replace(/^!/, '^');
      source += `[${part.replace(/\\/g, '\\\\')}]`; i = end;
    } else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  if (braces) throw new Error('Unclosed brace in image glob.');
  return new RegExp(`^${source}$`);
}

/** Do not follow captures' symlinks into unrelated files or recurse into cycles. */
async function filesUnder(root: string, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  const dirs = [''];
  while (dirs.length) {
    alive(signal);
    const rel = dirs.pop()!;
    const reading = fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
    const entries = await (signal ? visualBounded(reading, signal) : reading);
    for (const entry of entries) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) dirs.push(name);
      else if (entry.isFile()) files.push(name);
    }
  }
  return files.sort();
}

/** Exact relative paths win; an ambiguous basename is never guessed. */
export function pairVisualPaths(produced: string[], references: string[]): Array<{ name: string; reference?: string; ambiguous?: boolean }> {
  const exact = new Set(references);
  const names = new Map<string, string[]>();
  for (const ref of references) {
    const name = path.posix.basename(ref);
    names.set(name, [...(names.get(name) ?? []), ref]);
  }
  return produced.map((name) => {
    if (exact.has(name)) return { name, reference: name };
    const matches = names.get(path.posix.basename(name)) ?? [];
    return { name, reference: matches.length === 1 ? matches[0] : undefined, ambiguous: matches.length > 1 };
  });
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes: Buffer): number {
  let n = 0xffffffff;
  for (const b of bytes) n = crcTable[(n ^ b) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}

interface DecodedPng { width: number; height: number; channels: number; pixels: Buffer }

/** Unsupported or damaged PNGs go to the reviewer, rather than becoming false matches. */
export async function decodeVisualPng(data: Buffer, signal?: AbortSignal): Promise<DecodedPng | undefined> {
  try {
    if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
    let width = 0, height = 0, channels = 0, ended = false, header = false;
    const parts: Buffer[] = [];
    for (let offset = 8; offset + 12 <= data.length;) {
      alive(signal);
      const length = data.readUInt32BE(offset);
      if (length > data.length - offset - 12) return undefined;
      const type = data.toString('ascii', offset + 4, offset + 8);
      const chunk = data.subarray(offset + 8, offset + 8 + length);
      if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) return undefined;
      if (!header && type !== 'IHDR') return undefined;
      if (type === 'IHDR') {
        if (header || length !== 13) return undefined;
        header = true;
        width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4);
        channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[chunk[9]];
        if (!width || !height || chunk[8] !== 8 || !channels || chunk[10] || chunk[11] || chunk[12]) return undefined;
        // Bound decompression bombs and per-pair memory on the extension host.
        if ((width * channels + 1) * height > 64 * 1024 ** 2) return undefined;
      } else if (type === 'IDAT') parts.push(chunk);
      else if (type === 'IEND') { ended = length === 0; break; }
      // Colour metadata changes how the same samples look: leave those pairs to the image reviewer.
      else if (type === 'tRNS' || type === 'acTL' || /^(?:gAMA|cHRM|sRGB|iCCP|sBIT|cICP|mDCv|cLLi)$/.test(type) || /^[A-Z]/.test(type)) return undefined;
      offset += length + 12;
      await nextTurn();
    }
    if (!ended || !parts.length) return undefined;
    const stride = width * channels;
    const raw = await inflateAsync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * height });
    alive(signal);
    if (raw.length !== (stride + 1) * height) return undefined;
    const pixels = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      if (filter > 4) return undefined;
      for (let x = 0; x < stride; x++) {
        const at = y * stride + x;
        const a = x >= channels ? pixels[at - channels] : 0;
        const b = y ? pixels[at - stride] : 0;
        const c = y && x >= channels ? pixels[at - stride - channels] : 0;
        let predictor = 0;
        if (filter === 1) predictor = a;
        else if (filter === 2) predictor = b;
        else if (filter === 3) predictor = Math.floor((a + b) / 2);
        else if (filter === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        pixels[at] = raw[y * (stride + 1) + x + 1] + predictor;
      }
      if (y % 16 === 0) { await nextTurn(); alive(signal); }
    }
    return { width, height, channels, pixels };
  } catch (err) { alive(signal); return undefined; }
}

/** Normalize gray and implicit alpha so equivalent RGB/RGBA/gray captures compare equally. */
export async function pngPixelDiff(left: Buffer, right: Buffer, signal?: AbortSignal): Promise<number | undefined> {
  const a = await decodeVisualPng(left, signal), b = await decodeVisualPng(right, signal);
  if (!a || !b || a.width !== b.width || a.height !== b.height) return undefined;
  let max = 0;
  const channel = (png: DecodedPng, pixel: number, c: number) => c === 3
    ? png.channels === 2 || png.channels === 4 ? png.pixels[pixel * png.channels + png.channels - 1] : 255
    : png.pixels[pixel * png.channels + (png.channels < 3 ? 0 : c)];
  for (let i = 0; i < a.width * a.height; i++) {
    for (let c = 0; c < 4; c++) max = Math.max(max, Math.abs(channel(a, i, c) - channel(b, i, c)));
    if (i % 65536 === 0) { await nextTurn(); alive(signal); }
  }
  return max;
}

/** Only attach a verdict to an explicitly named pair; prose and missing lines stay unclear. */
export function parseVisualReply(text: string, names: string[]): Array<{ verdict: 'same' | 'intended' | 'regression' | 'unclear'; description: string }> {
  const found = new Map<string, Array<{ verdict: 'same' | 'intended' | 'regression'; description: string }>>();
  const cleanName = (s: string) => s.trim().replace(/^[`"']+|[`"':]+$/g, '').trim();
  for (const line of text.split(/\r?\n/)) {
    const match = line.replace(/\*\*/g, '').replace(/^\s*(?:[-*>]\s*|\d+[.)]\s*)?/, '').replace(/^`+|`+\s*$/g, '')
      .match(/^\[\s*(same|intended|regression)\s*\]\s*(.+?)\s*(?:[—–]|:\s+|\s+-\s+)\s*(.+)$/i);
    if (!match) continue;
    const name = cleanName(match[2]).replace(/^<|>$/g, '');
    const exact = names.includes(name) ? name : names.filter((n) => path.posix.basename(n) === name);
    const key = typeof exact === 'string' ? exact : exact.length === 1 ? exact[0] : undefined;
    if (!key) continue;
    const row = { verdict: match[1].toLowerCase() as 'same' | 'intended' | 'regression', description: match[3].trim().slice(0, 2000) };
    found.set(key, [...(found.get(key) ?? []), row]);
  }
  return names.map((name) => {
    const rows = found.get(name) ?? [];
    if (rows.length && rows.every((row) => row.verdict === rows[0].verdict)) return rows[0];
    return { verdict: 'unclear', description: rows.length ? 'Worker returned conflicting verdicts.' : 'Worker did not return a readable verdict for this pair.' };
  });
}

export function visualRegressions(result?: VisualCheckResult): boolean {
  return !!result?.pairs.some((pair) => pair.verdict === 'regression');
}

export function visualCheckReport(result?: VisualCheckResult): string {
  if (!result) return '';
  const verdicts: VisualVerdict[] = ['same', 'intended', 'regression', 'unclear', 'new', 'not compared'];
  const max = Math.max(0, ...result.pairs.flatMap((p) => p.maxDiff === undefined ? [] : [p.maxDiff]));
  return ['Visual checks: ' + verdicts.map((v) => `${result.pairs.filter((p) => p.verdict === v).length} ${v}`).join(', '),
    ...(result.pairs.some((p) => p.maxDiff !== undefined) ? [`PNG max channel diff: ${max}.`] : []),
    ...[...new Set(result.pairs.flatMap((p) => p.reviewer ? [p.reviewer] : []))].map((reviewer) => `Visual reviewer: ${reviewer}.`),
    ...result.notes,
    ...result.pairs.filter((p) => p.verdict !== 'same').map((p) => `[${p.verdict}] ${p.name} — ${p.description}${p.maxDiff === undefined ? '' : ` PNG max channel diff: ${p.maxDiff}.`} Reference: ${p.reference ?? '(none)'}; new: ${p.produced}; reviewer: ${p.reviewer ?? '(none)'}.`),
  ].join('\n');
}

export async function runVisualChecks(opts: {
  config: VisualCheckConfig; out: string; references: string; dir: string; task: string;
  deadline: number; cancelled?: () => boolean; review?: VisualReviewer;
}): Promise<VisualCheckResult> {
  const result: VisualCheckResult = { pairs: [], notes: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Visual checks skipped: check time limit reached.')), Math.max(0, opts.deadline - Date.now()));
  const poll = setInterval(() => {
    if (opts.cancelled?.()) controller.abort(new Error('Visual checks cancelled.'));
  }, 100);
  const signal = controller.signal;
  const bounded = <T>(work: Promise<T>) => visualBounded(work, signal);
  try {
    if (opts.cancelled?.()) controller.abort(new Error('Visual checks cancelled.'));
    const matcher = visualGlob(opts.config.images);
    const produced = (await filesUnder(opts.out, signal)).filter((name) => matcher.test(name));
    if (!produced.length) result.notes.push(`No produced images matched ${opts.config.images}.`);
    let references: string[] = [];
    try { references = await filesUnder(opts.references, signal); }
    catch (err) { alive(signal); result.notes.push(`Reference directory unavailable: ${(err as Error).message}`); }
    const paired = pairVisualPaths(produced, references);
    const pending: VisualPair[] = [];
    let compared = 0;
    for (const entry of paired) {
      alive(signal);
      const pair: VisualPair = { name: entry.name, produced: path.join(opts.out, entry.name),
        reference: entry.reference ? path.join(opts.references, entry.reference) : undefined,
        verdict: 'not compared', description: '' };
      result.pairs.push(pair);
      if (!pair.reference) {
        pair.verdict = 'new'; pair.description = entry.ambiguous ? 'Ambiguous reference file name; no reference selected.' : 'No reference image.';
        continue;
      }
      try {
        const paths = [pair.reference, pair.produced];
        const stats = await bounded(Promise.all(paths.map((file) => fs.promises.lstat(file))));
        if (stats.some((stat) => !stat.isFile())) { pair.description = 'Image is not a regular file; skipped.'; continue; }
        // Limits first: don't copy references that won't be compared.
        if (compared++ >= opts.config.maxPairs) { pair.description = `Beyond maxPairs (${opts.config.maxPairs}).`; continue; }
        if (stats.some((stat) => stat.size > MAX_IMAGE_BYTES)) { pair.description = 'Image exceeds 5 MB; skipped without resizing.'; continue; }
        // References in the check copy disappear on cleanup. Keep exactly what was reviewed.
        const saved = path.join(opts.dir, 'references', entry.name);
        await bounded(fs.promises.mkdir(path.dirname(saved), { recursive: true, mode: 0o700 }));
        await bounded(fs.promises.copyFile(pair.reference, saved, fs.constants.COPYFILE_FICLONE));
        await bounded(fs.promises.chmod(saved, 0o600));
        pair.reference = saved;
        const [reference, capture] = await bounded(Promise.all([fs.promises.readFile(saved, { signal }), fs.promises.readFile(pair.produced, { signal })]));
        if (reference.equals(capture)) {
          pair.verdict = 'same'; pair.description = 'Byte-identical.';
          if (path.extname(entry.name).toLowerCase() === '.png') pair.maxDiff = 0;
          continue;
        }
        if (path.extname(entry.name).toLowerCase() === '.png') {
          pair.maxDiff = await pngPixelDiff(reference, capture, signal);
          if (pair.maxDiff !== undefined && pair.maxDiff <= opts.config.pixelTolerance) {
            pair.verdict = 'same'; pair.description = `PNG max channel diff ${pair.maxDiff} (tolerance ${opts.config.pixelTolerance}).`; continue;
          }
        }
        pending.push(pair);
      } catch (err) { alive(signal); pair.description = `Could not compare images: ${(err as Error).message}`; }
    }
    while (pending.length) {
      alive(signal);
      const batch: Array<{ pair: VisualPair; images: ConsultImage[] }> = [];
      let size = 0;
      while (pending.length && batch.length < 4) {
        const pair = pending[0];
        try {
          const images = readConsultImages([pair.reference!, pair.produced]);
          const bytes = images.reduce((sum, image) => sum + image.size, 0);
          if (size + bytes > MAX_TOTAL_IMAGE_BYTES) break;
          images[0].name = `Reference: ${pair.name}`; images[1].name = `New: ${pair.name}`;
          size += bytes; batch.push({ pair, images }); pending.shift();
        } catch (err) { pair.description = `Could not read images: ${(err as Error).message}`; pending.shift(); }
      }
      if (!batch.length) continue;
      const review = opts.review ? await visualBounded(opts.review({ task: opts.task, instructions: opts.config.instructions,
        names: batch.map(({ pair }) => pair.name), images: batch.flatMap((b) => b.images),
        timeoutMs: Math.max(1, opts.deadline - Date.now()), signal }), signal)
        : { error: 'visual checks skipped: no image-capable worker' };
      result.notes.push(...(review.notes ?? []));
      if ('error' in review) {
        result.notes.push(review.error);
        for (const pair of [...batch.map((b) => b.pair), ...pending]) pair.description = review.error;
        break;
      }
      const parsed = parseVisualReply(review.text, batch.map(({ pair }) => pair.name));
      if (parsed.some((pair) => pair.verdict === 'unclear')) result.notes.push(`Unclear reply from ${review.reviewer}: ${review.text.trim().slice(0, 2000) || '(empty)'}`);
      batch.forEach(({ pair }, i) => Object.assign(pair, parsed[i], { reviewer: review.reviewer }));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Visual checks skipped.';
    result.notes.push(message);
    for (const pair of result.pairs) if (pair.verdict === 'not compared' && !pair.description) pair.description = message;
  } finally { clearTimeout(timer); clearInterval(poll); }
  return result;
}
