import { chapterById, normalizeTitle } from './chapters.js';

export function clampPosition(positionSec, durationSec) {
  const max = Math.max(0, (durationSec || 0) - 0.25);
  if (!Number.isFinite(positionSec)) return 0;
  return Math.min(Math.max(0, positionSec), max);
}

export function shouldSave(lastSavedAt, now = Date.now(), intervalMs = 5000) {
  return now - lastSavedAt >= intervalMs;
}

export function pickLatest(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (a.updatedAt || 0) >= (b.updatedAt || 0) ? a : b;
}

function chapterDuration(chapter) {
  return Math.max(0, (chapter.endSec || 0) - (chapter.startSec || 0));
}

// A progress record stores both the absolute position and the position inside
// the chapter, so a reorder can restore the same place even when startSec moved.
export function makeProgressRecord({ bookId, revision, chapter, chapterIndex, positionSec, bookDurationSec, now = Date.now() }) {
  const duration = chapterDuration(chapter);
  const offsetSec = Math.min(Math.max(positionSec - chapter.startSec, 0), duration);
  return {
    bookId,
    revision,
    chapterId: chapter.chapterId,
    chapterIndex,
    positionSec,
    offsetSec,
    fraction: duration > 0 ? offsetSec / duration : 0,
    chapterDurationSec: duration,
    durationSec: bookDurationSec || 0,
    updatedAt: now
  };
}

function chapterTitle(chapter) {
  return normalizeTitle(chapter.title).normalize('NFC');
}

function uniqueTitle(title, chapters) {
  let found = false;
  for (const chapter of chapters) {
    if (chapterTitle(chapter) !== title) continue;
    if (found) return false;
    found = true;
  }
  return found;
}

function matchesAcrossRevisions(chapter, chapters, previousChapters) {
  const previous = previousChapters?.find((entry) => entry.chapterId === chapter.chapterId);
  if (!previous) return false;
  if (previous.chapterIdSource === 'source' && chapter.chapterIdSource === 'source') return true;
  // A legacy or generated ID is only usable when it matches an unambiguous
  // title on both sides. Position and duration don't identify the content.
  const title = chapterTitle(chapter);
  return Boolean(title) && chapterTitle(previous) === title
    && uniqueTitle(title, chapters) && uniqueTitle(title, previousChapters);
}

// Restores by chapterId, never by chapter index. Relative position is used when
// the chapter duration changed; legacy records without a recorded chapter
// duration are only reused when their absolute position fits the current
// chapter, because their old bounds are unknown.
export function resolveRestore(progressList, chapters, revision, chaptersByRevision = new Map()) {
  const sorted = [...(progressList || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const progress of sorted) {
    const index = chapterById(progress.chapterId, chapters);
    if (index < 0) continue;
    const chapter = chapters[index];
    const revisionMatched = progress.revision === revision;
    if (!revisionMatched && !matchesAcrossRevisions(chapter, chapters, chaptersByRevision.get(progress.revision))) continue;
    const duration = chapterDuration(chapter);
    const hasRelative = Number.isFinite(progress.chapterDurationSec)
      && progress.chapterDurationSec > 0
      && Number.isFinite(progress.fraction);
    let offsetSec = null;
    let fraction = null;
    let positionSec;
    let exact = false;
    let mode = 'absolute';
    if (hasRelative) {
      const sameDuration = Math.abs(progress.chapterDurationSec - duration) <= Math.max(1, duration * 0.005);
      if (sameDuration && Number.isFinite(progress.offsetSec)) {
        offsetSec = progress.offsetSec;
        exact = true;
        mode = 'offset';
      } else {
        offsetSec = progress.fraction * duration;
        exact = false;
        mode = 'fraction';
      }
      offsetSec = Math.min(Math.max(0, offsetSec), Math.max(0, duration - 0.25));
      fraction = duration > 0 ? offsetSec / duration : 0;
      positionSec = chapter.startSec + offsetSec;
    } else {
      // A legacy time is usable only within the chapter it names. After
      // a reorder it can point to another chapter or to a gap.
      const saved = progress.positionSec;
      if (!Number.isFinite(saved) || saved < chapter.startSec || saved >= chapter.endSec) continue;
      positionSec = saved;
    }
    return {
      chapterIndex: index,
      positionSec,
      offsetSec,
      fraction,
      revisionMatched,
      exact,
      mode
    };
  }
  return null;
}
