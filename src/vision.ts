import { randomInt } from 'crypto';
import { deflateSync } from 'zlib';
import type { ConsultImage } from './consultImages';

export type VisionSource = 'override' | 'catalog' | 'tested' | 'name' | 'unchecked';
export type VisionOverride = 'yes' | 'no';
export interface VisionCheck { sees: boolean; at: number; note?: string }
export interface VisionSettings {
  kind?: 'anthropic' | 'codex' | 'google';
  codexModels?: { id: string; vision?: boolean }[];
  visionChecks?: Record<string, VisionCheck>;
  visionOverride?: Record<string, VisionOverride>;
  /** Retry metadata only: inconclusive attempts never become capability results. */
  visionAttempts?: Record<string, number>;
}

export function modelVision(p: VisionSettings, model: string): { vision: boolean; visionSource: VisionSource } {
  const override = p.visionOverride?.[model];
  if (override === 'yes' || override === 'no') return { vision: override === 'yes', visionSource: 'override' };
  const catalog = p.kind === 'codex' ? p.codexModels?.find((m) => m.id === model)?.vision : undefined;
  if (typeof catalog === 'boolean') return { vision: catalog, visionSource: 'catalog' };
  const check = p.visionChecks?.[model];
  if (typeof check?.sees === 'boolean') return { vision: check.sees, visionSource: 'tested' };
  const named = p.kind === 'google' ? /gemini|claude/i.test(model) : p.kind !== 'codex' && (p.kind === 'anthropic' || /claude/i.test(model));
  return { vision: named, visionSource: named ? 'name' : 'unchecked' };
}

const DAY = 86_400_000;
export function visionCheckDue(p: VisionSettings, model: string, now = Date.now()): boolean {
  const source = modelVision(p, model).visionSource;
  if (source === 'override' || source === 'catalog') return false;
  const check = p.visionChecks?.[model];
  if (typeof check?.sees === 'boolean' && Number.isFinite(check.at) && now - check.at < 30 * DAY) return false;
  const attempted = p.visionAttempts?.[model];
  return !Number.isFinite(attempted) || now - attempted! >= DAY;
}

const COLOURS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0] };
type Colour = keyof typeof COLOURS;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, crc]);
}

/** RGB, no filtering or ancillary chunks; the attachment name reveals no answer. */
export function visionProbe(): { image: ConsultImage; left: Colour; right: Colour } {
  const colours = Object.keys(COLOURS) as Colour[];
  const left = colours.splice(randomInt(colours.length), 1)[0];
  const right = colours[randomInt(colours.length)];
  const width = 96, height = 48;
  const pixels = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const colour = COLOURS[x < width / 2 ? left : right];
      for (let c = 0; c < 3; c++) pixels[y * (1 + width * 3) + 1 + x * 3 + c] = colour[c];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const data = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return { image: { name: 'image-check.png', mediaType: 'image/png', size: data.length, data }, left, right };
}

export function visionAnswerMatches(answer: string, left: string, right: string): boolean {
  const words = answer.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length === 2 && words[0] === left && words[1] === right;
}

export function visionRefusal(w: { id: string; visionSource?: VisionSource }): string {
  return w.visionSource === 'unchecked'
    ? `Worker ${w.id} hasn't been checked for images yet — run CPPO: Check Image Support or set Sees images to Always.`
    : `Worker ${w.id} can't see images.`;
}
