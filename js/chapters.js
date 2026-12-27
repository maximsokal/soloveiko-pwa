import {t as tr} from './locale.js';
export function normalizeTitle(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

function uniqueId(base, used) {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const match = base.match(/^(.*)#(\d+)$/);
  const stem = match ? match[1] : base;
  let suffix = match ? Number(match[2]) + 1 : 2;
  let id = `${stem}#${suffix}`;
  while (used.has(id)) {
    suffix += 1;
    id = `${stem}#${suffix}`;
  }
  used.add(id);
  return id;
}

// Preserve existing keys. A generated title/occurrence ID only identifies
// a chapter inside this revision; keep provenance separate from the ID.
export function assignChapterIds(chapters, { keepExisting = false } = {}) {
  const used = new Set();
  if (keepExisting) {
    for (const chapter of chapters) {
      if (chapter.chapterId == null) continue;
      const id = String(chapter.chapterId).trim();
      if (!id) throw new Error(tr('chapterId не може бути порожнім'));
      if (used.has(id)) throw new Error(`${tr('Повторюваний chapterId: ')}${id}`);
      used.add(id);
    }
  }
  const seen = new Map();
  return chapters.map((chapter, index) => {
    let chapterId;
    const supplied = keepExisting && chapter.chapterId != null;
    if (supplied) {
      chapterId = String(chapter.chapterId).trim();
    } else {
      const base = normalizeTitle(chapter.title) || `${tr('Глава ')}${index + 1}`;
      const occurrence = (seen.get(base) || 0) + 1;
      seen.set(base, occurrence);
      chapterId = uniqueId(occurrence === 1 ? base : `${base}#${occurrence}`, used);
    }
    return { ...chapter, index, chapterId, chapterIdSource: supplied ? 'source' : 'generated' };
  });
}

// Validates monotonic, non-overlapping chapter bounds and fills missing ends.
// Duration 0/unknown skips the upper-bound checks (metadata is the authority).
export function normalizeChapters(chapters, durationSec = 0) {
  if (!Array.isArray(chapters)) throw new Error(tr('Глави: очікується масив'));
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  for (let index = 1; index < chapters.length; index += 1) {
    const previous = Number(chapters[index - 1]?.startSec);
    const current = Number(chapters[index]?.startSec);
    if (Number.isFinite(previous) && Number.isFinite(current) && current < previous) {
      throw new Error(tr('Глави: порядок початків не монотонний'));
    }
  }
  const result = [];
  for (let index = 0; index < chapters.length; index += 1) {
    const raw = chapters[index] || {};
    const start = raw.startSec;
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
      throw new Error(`${tr('Глава ')}${index + 1}${tr(': невалідний початок')}`);
    }
    if (duration && start > duration) throw new Error(`${tr('Глава ')}${index + 1}${tr(': початок поза тривалістю')}`);
    const hasEnd = raw.endSec != null;
    let end;
    if (hasEnd) {
      end = raw.endSec;
      if (typeof end !== 'number' || !Number.isFinite(end) || end <= start) {
        throw new Error(`${tr('Глава ')}${index + 1}${tr(': невалідний кінець')}`);
      }
    } else if (index + 1 < chapters.length) {
      end = chapters[index + 1]?.startSec;
      if (typeof end !== 'number' || !Number.isFinite(end) || end <= start) {
        throw new Error(`${tr('Глава ')}${index + 1}${tr(': невалідна наступна межа')}`);
      }
    } else if (duration) {
      end = duration;
    } else {
      throw new Error(`${tr('Глава ')}${index + 1}${tr(': кінець невідомий без тривалості')}`);
    }
    if (duration && end > duration) throw new Error(`${tr('Глава ')}${index + 1}${tr(': кінець поза тривалістю')}`);
    if (index + 1 < chapters.length) {
      const nextStart = Number(chapters[index + 1]?.startSec);
      if (Number.isFinite(nextStart) && end > nextStart) throw new Error(tr('Глави: межі перекриваються'));
    }
    result.push({ ...raw, startSec: start, endSec: end });
  }
  return result;
}

export function chapterAt(timeSec, chapters) {
  if (!chapters.length) return -1;
  let low = 0;
  let high = chapters.length - 1;
  let found = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (chapters[mid].startSec <= timeSec) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

export function chapterById(chapterId, chapters) {
  return chapters.findIndex((chapter) => chapter.chapterId === chapterId);
}

export function clampToChapter(positionSec, chapter) {
  if (!chapter) return Math.max(0, positionSec);
  const max = Math.max(chapter.startSec, chapter.endSec - 0.25);
  return Math.min(Math.max(positionSec, chapter.startSec), max);
}
