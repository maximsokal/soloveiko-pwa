import {t as tr} from './locale.js';
import { normalizeTitle } from './chapters.js';

const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const integer = Number.isSafeInteger;

function requireSync(ok) {
  if (!ok) throw new Error(tr('book.json: некоректна синхронізація'));
}

async function hash(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

export async function validateSync(raw) {
  if (!raw || !Object.hasOwn(raw, 'sync')) return null;
  const sync = raw.sync;
  requireSync(sync?.version === 1 && sync.sample_rate === 24000 && sync.offset_unit === 'unicode-code-point'
    && (!Object.hasOwn(sync, 'm4b_sha256') || sha(sync.m4b_sha256))
    && Array.isArray(sync.chapters) && sync.chapters.length && sync.chapters.length <= raw.chapters.length);
  let total = 0;
  for (const group of sync.chapters) {
    requireSync(Array.isArray(group?.cues) && group.cues.length && group.cues.length <= 4096);
    total += group.cues.length;
    requireSync(total <= 65536);
  }
  const ids = new Map(raw.chapters.map((c, i) => [c.id, i]));
  requireSync(ids.size === raw.chapters.length);
  const groups = [];
  let previous = -1, end = 0;
  for (const group of sync.chapters) {
    const { chapter_id: id, text_sha256: digest, samples, origin_samples: origin, mp3_sha256: mp3 } = group;
    const index = ids.get(id);
    const chapter = raw.chapters[index];
    requireSync(typeof id === 'string' && id && index > previous && sha(digest) && chapter.text_sha256 === digest
      && typeof chapter.text === 'string' && integer(samples) && samples > 0 && integer(origin) && origin >= end
      && integer(origin + samples) && (index !== 0 || origin === 0)
      && (!Object.hasOwn(group, 'mp3_sha256') || sha(mp3)) && (mp3 || sync.m4b_sha256));
    requireSync(await hash(chapter.text) === digest);
    previous = index;
    end = origin + samples;
    let length = 0;
    for (const point of chapter.text) length++;
    let text = 0, time = 0;
    const cues = group.cues.map(cue => {
      const { text_start: a, text_end: b, start_sample: c, end_sample: d, kind } = cue;
      requireSync([a,b,c,d].every(integer) && text <= a && a < b && b <= length
        && time <= c && c < d && d <= samples && ['fragment','paragraph'].includes(kind));
      text = b;
      time = d;
      return [a,b,c,d,kind];
    });
    groups.push([id,digest,samples,origin,mp3 ?? null,cues]);
  }
  return hash(JSON.stringify([1,24000,sync.offset_unit,sync.m4b_sha256 ?? null,groups]));
}

export function bindSync(raw, meta, markers) {
  const segmented = meta.audioKind === 'chapters';
  const title = value => normalizeTitle(value).normalize('NFC').toLowerCase();
  const groups = new Map();
  if (!segmented && (!sha(meta.sha256) || raw.sync.m4b_sha256 !== meta.sha256
    || markers?.length !== raw.chapters.length || !markers.every((m,i) =>
      title(m.title) === title(raw.chapters[i].title)
      && Number.isFinite(m.startSec) && Number.isFinite(m.endSec) && m.startSec < m.endSec))) return groups;
  const byId = new Map(raw.sync.chapters.map(g => [g.chapter_id,g]));
  raw.chapters.forEach(({ id }, i) => {
    const group = byId.get(id);
    if (!group || meta.chapters[i]?.chapterId !== id) return;
    if (segmented) {
      if (group.mp3_sha256 && group.mp3_sha256 === meta.audioFiles[i]?.sha256) groups.set(id, { ...group, origin: 0 });
    } else {
      const marker = markers[i];
      const origin = group.origin_samples / 24000;
      if (Math.abs(marker.startSec - origin) <= 0.002
        && Math.abs(marker.endSec - (origin + group.samples / 24000)) <= (i === markers.length - 1 ? 0.005 : 0.002)) {
        groups.set(id, { ...group, origin: marker.startSec, end: marker.endSec });
      }
    }
  });
  return groups;
}

export function sampleAt(seconds, origin) {
  const x = (seconds - origin) * 24000;
  const tolerance = Math.min(0.0001, 8 * Number.EPSILON * Math.max(1, Math.abs(seconds), Math.abs(origin)) * 24000);
  return Math.abs(x - Math.round(x)) <= tolerance ? Math.round(x) : Math.floor(x);
}

export function cueAt(cues, sample) {
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sample < cues[mid].start_sample) hi = mid;
    else if (sample >= cues[mid].end_sample) lo = mid + 1;
    else return mid;
  }
  return -1;
}
