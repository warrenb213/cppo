import * as fs from 'fs';
import * as path from 'path';

export const MAX_IMAGES = 8;
export const MAX_IMAGE_BYTES = 5 * 1024 ** 2;
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 ** 2;

export interface ConsultImageInfo {
  name: string;
  size: number;
}

/** Snapshot once, so validation and every fallback send the same bytes. Never kept in records. */
export interface ConsultImage extends ConsultImageInfo {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: Buffer;
}

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Agent roots and the opened file's identity are checked after resolving symlinks. */
export function readConsultImages(value: unknown, root?: string, allowedRoots?: string[]): ConsultImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('images must be an array of file paths.');
  if (value.length > MAX_IMAGES) throw new Error(`Too many images: ${value.length} (limit ${MAX_IMAGES}).`);
  let total = 0;
  return value.map((file: unknown, index) => {
    if (typeof file !== 'string' || !file.trim()) throw new Error(`Image ${index + 1}: expected a nonempty file path.`);
    const fail = (reason: string): never => { throw new Error(`Image "${file}": ${reason}`); };
    const ext = path.extname(file).toLowerCase();
    const expected = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext];
    if (!expected) return fail('use a .png, .jpg/.jpeg, .webp or .gif file.');
    if (!path.isAbsolute(file) && !root) return fail('a relative path needs a workspace repo root; use an absolute path.');
    let fd: number | undefined;
    try {
      const resolved = fs.realpathSync(path.resolve(root ?? '', file));
      const roots = allowedRoots?.map((r) => fs.realpathSync(r));
      if (roots && !roots.some((r) => within(r, resolved))) {
        return fail('must be inside this task\'s worktree or scratch directory (including symlink targets).');
      }
      // Reject special files and a final symlink swapped in after realpath.
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return fail('not a regular file.');
      if (roots) {
        // A parent directory can become a symlink between realpath and open.
        const opened = process.platform === 'linux'
          ? fs.realpathSync.native(`/proc/self/fd/${fd}`)
          : fs.realpathSync(resolved);
        if (!roots.some((r) => within(r, opened))) {
          return fail('must be inside this task\'s worktree or scratch directory (including symlink targets).');
        }
        const checked = fs.statSync(opened);
        if (checked.dev !== stat.dev || checked.ino !== stat.ino) return fail('changed while being opened; try again.');
      }
      if (stat.size > MAX_IMAGE_BYTES) return fail('exceeds 5 MB.');
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const n = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!n) break;
        length += n;
      }
      if (length > stat.size) return fail('changed while being read; try again.');
      const data = bytes.subarray(0, length);
      total += length;
      if (total > MAX_TOTAL_IMAGE_BYTES) return fail('images exceed 20 MB in total.');
      const mediaType = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
        : data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255 ? 'image/jpeg'
        : data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
        : /^(GIF87a|GIF89a)$/.test(data.toString('latin1', 0, 6)) ? 'image/gif' : undefined;
      if (!mediaType || mediaType !== expected) return fail('magic bytes do not match its image extension.');
      return { name: path.basename(file), size: length, mediaType, data };
    } catch (err) {
      if ((err as Error).message.startsWith(`Image "${file}":`)) throw err;
      return fail(`cannot read file (${(err as NodeJS.ErrnoException).code ?? 'read failed'}).`);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  });
}

export function labelImages(task: string, images: ConsultImageInfo[]): string {
  return images.length ? `${task}\n\n${images.map((im, i) => `Image ${i + 1}: ${im.name}`).join('\n')}` : task;
}

/** Native Messages/Claude input; text-only content stays a string. */
export function imageContent(text: string, images: ConsultImage[] = []) {
  return images.length ? [
    { type: 'text' as const, text },
    ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mediaType, data: im.data.toString('base64') } })),
  ] : text;
}

export function imageUserMessage(text: string, images: ConsultImage[]): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: imageContent(text, images) } }) + '\n';
}

export function imageSummary(images: ConsultImageInfo[]): string {
  return images.map((im) => `${im.name} (${Math.max(1, Math.round(im.size / 1024))} KB)`).join(', ');
}
