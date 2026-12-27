import {t as tr} from './locale.js';
// Validates the optional book.json sidecar produced by Audiobook Maker.
// It is untrusted input: ids become OPFS path segments and revision strings
// become directory names, so both are restricted here.
import { OLD_BOOK_SCHEMA } from './rename.js';

const REVISION = /^[A-Za-z0-9._-]{1,64}$/;
const BOOK_ID = /^[0-9a-f]{32}$/i;
const SCHEMA = 'soloveiko.audiobook.v1';
const SHA256 = /^[0-9a-f]{64}$/i;
const BOOKS_M4B_REVISION = /^m4b-[1-9]\d*$/;

function str(value, label, { required = false, max = 4096 } = {}) {
  if (value == null) {
    if (required) throw new Error(`book.json: ${label}${tr(' обов\'язкове')}`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`book.json: ${label}${tr(' має бути рядком')}`);
  const text = value.trim();
  if (!text) {
    if (required) throw new Error(`book.json: ${label}${tr(' не може бути порожнім')}`);
    return undefined;
  }
  if (text.length > max) throw new Error(`book.json: ${label}${tr(' задовге')}`);
  return text;
}

// An export of some chapters lists them by their number in the source book.
function selectedChapters(raw) {
  if (raw.selection == null) return undefined;
  const total = raw.selection.source_chapter_count;
  const numbers = Array.isArray(raw.selection.chapters) ? raw.selection.chapters.map((chapter) => chapter?.number) : [];
  if (raw.partial !== true || !Number.isSafeInteger(total) || !numbers.length
    || numbers.some((n, i) => !Number.isSafeInteger(n) || n <= (i ? numbers[i - 1] : 0) || n > total)) {
    throw new Error(tr('book.json: невалідна selection'));
  }
  return { total, numbers };
}

export function chapterRanges(numbers) {
  const runs = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last && last[1] === n - 1) last[1] = n; else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(', ');
}

export function validateBookJson(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(tr('book.json: очікується об’єкт'));

  const booksM4b = Object.hasOwn(raw, 'books_m4b_sidecar');
  if (booksM4b && (raw.books_m4b_sidecar !== 1 || Object.hasOwn(raw, 'schema'))) {
    throw new Error(tr('book.json: непідтримувані метадані Books M4B'));
  }

  let id;
  if (raw.id != null) {
    id = str(raw.id, 'id', { required: true, max: 64 });
    if (!BOOK_ID.test(id)) throw new Error(tr('book.json: id має бути 32-символьним hex'));
    id = id.toLowerCase();
  }

  let revision;
  if (raw.revision != null) {
    revision = str(raw.revision, 'revision', { required: true, max: 64 });
    if (!REVISION.test(revision) || revision === '.' || revision === '..') {
      throw new Error(tr('book.json: невалідна revision'));
    }
  }

  const declared = raw.schema == null ? undefined : str(raw.schema, 'schema', { required: true, max: 200 });
  const schema = declared === OLD_BOOK_SCHEMA ? SCHEMA : declared;
  if (schema && schema !== SCHEMA) throw new Error(`${tr('book.json: невідома schema ')}${schema}`);
  if (schema === SCHEMA) {
    if (!id) throw new Error(tr('book.json: id обов’язкове для soloveiko.audiobook.v1'));
    if (!revision || !/^\d+$/.test(revision) || Number(revision) < 1) {
      throw new Error(tr('book.json: revision має бути додатним цілим рядком'));
    }
  }

  let durationSec;
  if (raw.durationSec != null) {
    if (typeof raw.durationSec !== 'number') throw new Error(tr('book.json: durationSec має бути числом'));
    durationSec = raw.durationSec;
  }
  if (durationSec !== undefined && (!Number.isFinite(durationSec) || durationSec <= 0)) {
    throw new Error(tr('book.json: невалідна durationSec'));
  }
  if (raw.partial != null && typeof raw.partial !== 'boolean') {
    throw new Error(tr('book.json: partial має бути логічним значенням'));
  }
  const selection = selectedChapters(raw);

  if (booksM4b && (!id || !BOOKS_M4B_REVISION.test(revision || '') || durationSec === undefined
    || typeof raw.audio_sha256 !== 'string' || !SHA256.test(raw.audio_sha256))) {
    throw new Error(tr('book.json: для Books M4B потрібні id, revision, durationSec та audio_sha256'));
  }

  const chapters = [];
  if (raw.chapters != null) {
    if (!Array.isArray(raw.chapters)) throw new Error(tr('book.json: chapters має бути масивом'));
    if (raw.chapters.length > 10000) throw new Error(tr('book.json: забагато глав'));
    const ids = new Set();
    let previousStart = -1;
    let previousEnd = -1;
    let boundedCount = 0;
    for (const [index, entry] of raw.chapters.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(' має бути об’єктом')}`);
      const title = str(entry.title, `${tr('глава ')}${index + 1}: title`) || '';
      let text;
      if (entry.text != null) {
        if (typeof entry.text !== 'string' || entry.text.length > 10_000_000) {
          throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': невалідний text')}`);
        }
        text = entry.text;
      }
      const chapterId = entry.id == null ? undefined : str(entry.id, `${tr('глава ')}${index + 1}: id`, { required: true, max: 200 });
      if ((schema === SCHEMA || booksM4b) && !chapterId) throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': id обов’язкове')}`);
      if (chapterId != null) {
        if (ids.has(chapterId)) throw new Error(`${tr('book.json: повторюваний id глави: ')}${chapterId}`);
        ids.add(chapterId);
      }

      if ((schema === SCHEMA || booksM4b) && !title) throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': title обов’язкове')}`);
      if (entry.audio != null) str(entry.audio, `${tr('глава ')}${index + 1}: audio`, { required: true, max: 4096 });
      for (const hashField of ['audio_sha256', 'text_sha256']) {
        if (entry[hashField] != null && (typeof entry[hashField] !== 'string' || !SHA256.test(entry[hashField]))) {
          throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': невалідна ')}${hashField}`);
        }
      }
      for (const numberField of ['audio_bytes', 'duration_ms']) {
        if (entry[numberField] != null && (!Number.isSafeInteger(entry[numberField]) || entry[numberField] <= 0)) {
          throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': невалідне ')}${numberField}`);
        }
      }

      const startRaw = entry.startSec ?? entry.start;
      const endRaw = entry.endSec ?? entry.end;
      let startSec;
      let endSec;
      const hasStart = startRaw != null;
      const hasEnd = endRaw != null;
      if (hasStart !== hasEnd) throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': часові межі мають бути задані парою')}`);
      if (booksM4b && (entry.startSec == null || entry.endSec == null)) {
        throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': для Books M4B потрібні startSec та endSec')}`);
      }
      if (hasStart) {
        if (typeof startRaw !== 'number' || !Number.isFinite(startRaw) || startRaw < 0) {
          throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': невалідний початок')}`);
        }
        if (typeof endRaw !== 'number' || !Number.isFinite(endRaw) || endRaw <= startRaw) {
          throw new Error(`${tr('book.json: глава ')}${index + 1}${tr(': невалідний кінець')}`);
        }
        startSec = startRaw;
        endSec = endRaw;
        if (startSec < previousStart) throw new Error(tr('book.json: глави не впорядковані за початком'));
        if (startSec < previousEnd) throw new Error(tr('book.json: часові межі глав перекриваються'));
        if (durationSec !== undefined && (startSec > durationSec || endSec > durationSec)) {
          throw new Error(`${tr('book.json: межі глави ')}${index + 1}${tr(' поза тривалістю')}`);
        }
        previousStart = startSec;
        previousEnd = endSec;
        boundedCount += 1;
      }
      chapters.push({ title, text, chapterId, startSec, endSec });
    }
    if (boundedCount > 0 && boundedCount !== chapters.length) {
      throw new Error(tr('book.json: часові межі мають бути для кожної глави або жодної'));
    }
    if (schema === SCHEMA && chapters.length === 0) throw new Error(tr('book.json: немає глав'));
  }
  if (booksM4b && (chapters.length === 0 || chapters.length > 255)) {
    throw new Error(tr('book.json: для Books M4B потрібні від 1 до 255 глав'));
  }

  return {
    title: str(raw.title, 'title'),
    author: str(raw.author, 'author') || str(raw.creator, 'creator'),
    language: str(raw.language, 'language', { max: 35 }),
    ...(selection && { selection }),
    booksM4b,
    schema,
    id,
    revision,
    durationSec,
    chapters
  };
}
