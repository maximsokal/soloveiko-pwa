import {t as tr} from './locale.js';
import { hashFile } from './hash.js';

const MiB = 1024 * 1024;
function requireValid(ok) {
  if (!ok) throw new Error(tr('Пошкоджені дані ілюстрацій'));
}

async function sha(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('');
}

// Optional extension. Keep the identity of every older audio-only delivery intact.
export async function validateIllustrations(raw, archive = null) {
  if (!raw || !Object.hasOwn(raw, 'illustrations')) return null;
  const art = raw.illustrations;
  requireValid(art?.version === 1 && art.offset_unit === 'unicode-code-point'
    && Array.isArray(art.resources) && art.resources.length > 0 && art.resources.length <= 1000
    && Array.isArray(art.placements) && art.placements.length > 0 && art.placements.length <= 5000);
  const images = new Map();
  const groups = new Map();
  let total = 0;
  for (const row of art.resources) {
    const { sha256, path, mime, bytes, width, height } = row;
    const ext = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : null;
    requireValid(ext && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256)
      && !images.has(sha256) && path === 'assets/book/images/' + sha256 + '.' + ext
      && [bytes, width, height].every(n => Number.isSafeInteger(n) && n > 0)
      && bytes <= 16 * MiB && width <= 8192 && height <= 8192 && width * height <= 16000000);
    total += bytes;
    requireValid(total <= 100 * MiB);
    if (archive) {
      const entry = archive.entries.get(path);
      requireValid(entry?.method === 0 && entry.compressedSize === bytes && entry.uncompressedSize === bytes);
    }
    images.set(sha256, { ...row, name: 'img-' + sha256 + '.' + ext });
  }
  const chapters = new Map(raw.chapters.map((chapter, i) => [chapter.id, i]));
  requireValid(chapters.size === raw.chapters.length);
  const used = new Set();
  let last = -1, position = 0, length = 0;
  const placements = [];
  for (const { chapter_id: id, sha256, offset, alt } of art.placements) {
    const index = chapters.get(id);
    requireValid(typeof id === 'string' && id && index >= last && images.has(sha256) && typeof alt === 'string');
    if (index !== last) {
      const chapter = raw.chapters[index];
      requireValid(typeof chapter.text === 'string' && chapter.text.length > 0
        && await sha(chapter.text) === chapter.text_sha256?.toLowerCase());
      length = 0;
      for (const _ of chapter.text) length++;
      position = 0;
      last = index;
      groups.set(id, []);
    }
    requireValid(Number.isSafeInteger(offset) && offset >= position && offset <= length);
    position = offset;
    placements.push([id, offset, sha256, alt]);
    groups.get(id).push({ offset, alt, resource: images.get(sha256) });
    used.add(sha256);
  }
  requireValid(used.size === images.size);
  const resources = [...images.keys()].sort().map(key => images.get(key));
  const tuples = resources.map(r => [r.sha256, r.path, r.mime, r.bytes, r.width, r.height]);
  const digest = await sha(JSON.stringify([1, art.offset_unit, tuples, placements]));
  const imageFiles = resources.map(r => ({ name: r.name, size: r.bytes, sha256: r.sha256 }));
  async function* openImages(signal, only = null) {
    for (const resource of resources) {
      signal?.throwIfAborted();
      if (only && !only.has(resource.name)) continue;
      const { blob } = await archive.get(resource.path, { signal, type: resource.mime });
      await verifyImage(blob, resource, signal, true);
      yield { resource, blob };
    }
  }
  return { total, digest, groups, imageFiles, openImages };
}

function checkHeader(data, r) {
  const view = new DataView(data);
  if (r.mime === 'image/png') {
    requireValid(view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
      && view.getUint32(16) === r.width && view.getUint32(20) === r.height);
    for (let pos = 8; pos + 12 <= data.byteLength;) {
      const kind = view.getUint32(pos + 4);
      requireValid(kind !== 0x6163544c);
      pos += 12 + view.getUint32(pos);
      if (kind === 0x49454e44 && pos === data.byteLength) return;
    }
  } else {
    requireValid(view.getUint16(0) === 0xffd8 && view.getUint16(data.byteLength - 2) === 0xffd9);
    for (let pos = 2; pos + 4 < data.byteLength && view.getUint8(pos) === 255;) {
      const marker = view.getUint8(++pos);
      if (marker === 255) continue;
      const size = view.getUint16(pos + 1);
      requireValid(size >= 2 && marker !== 0xda && pos + size < data.byteLength);
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        requireValid(size >= 8 && view.getUint16(pos + 4) === r.height && view.getUint16(pos + 6) === r.width);
        return;
      }
      pos += size + 1;
    }
  }
  requireValid(false);
}

export async function verifyImage(blob, resource, signal, decode = false) {
  requireValid(blob.size === resource.bytes && await hashFile(blob, { signal }) === resource.sha256);
  if (decode) {
    checkHeader(await blob.arrayBuffer(), resource);
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'none' });
    try { requireValid(bitmap.width === resource.width && bitmap.height === resource.height); }
    finally { bitmap.close(); }
  }
}

export async function savedImages(raw, meta) {
  const art = await validateIllustrations(raw);
  requireValid(art?.digest === meta.illustrationDigest);
  return art;
}
