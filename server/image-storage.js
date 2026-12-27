import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function decodeDataImage(source) {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/]+={0,2})$/i.exec(source);
  if (!match) throw new Error('图片编码无效。');
  const data = Buffer.from(match[1], 'base64');
  return { data, mimeType: detectImageType(data) };
}

export function detectImageType(data) {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data.length >= 4 && data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (data.length >= 16 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.length >= 14 && /^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.length >= 16 && data.toString('ascii', 4, 12) === 'ftypavif') return 'image/avif';
  throw new Error('图片内容无效或格式不受支持。');
}

function imagePath(directory, key) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('图片标识无效。');
  return join(directory, key);
}

export function saveImage(directory, data) {
  const key = createHash('sha256').update(data).digest('hex');
  mkdirSync(directory, { recursive: true });
  const destination = imagePath(directory, key);
  if (existsSync(destination)) return key;
  const temporary = destination + '.tmp';
  try {
    writeFileSync(temporary, data, { mode: 0o600 });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
  return key;
}

export function readImage(directory, key) {
  const data = readFileSync(imagePath(directory, key));
  return { data, mimeType: detectImageType(data) };
}

export function removeUnusedImages(directory, removed, remaining) {
  const keys = (jobs) => jobs.flatMap((job) => [job.imageKey, ...(job.inputImages || []).map((image) => image.imageKey)]).filter(Boolean);
  const used = new Set(keys(remaining));
  for (const key of new Set(keys(removed))) {
    if (used.has(key)) continue;
    try {
      rmSync(imagePath(directory, key), { force: true });
    } catch (error) {
      console.error('清理图片失败', error.message);
    }
  }
}
