import {t as tr} from './locale.js';
import { validateSync, bindSync, sampleAt, cueAt } from './sync.js';
import { parseM4b } from './m4b.js';
import { validateBookJson } from './book-json.js';
import { savedImages } from './illustrations.js';
import { readBookFile, readIllustration, getRevisionMeta } from './opfs.js';

const unavailable = { text: '', status: tr('Текст недоступний') };

export async function chapterText(entries, chapter) {
  if (chapter?.chapterIdSource !== 'source') return unavailable;
  const entry = entries.get(chapter.chapterId);
  if (!entry?.text) return unavailable;
  const { text, text_sha256: expected } = entry;
  if (!expected) return { text, status: tr('Текст не перевірено') };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expected.toLowerCase()) return { text: '', status: tr('Текст не пройшов перевірку цілісності') };
  return { text, status: '' };
}

async function readEntries(book) {
  const file = await readBookFile(book.bookId, book.revision, 'book.json');
  const raw = JSON.parse(await file.text());
  const validated = validateBookJson(raw);
  const chapters = new Map(validated.chapters.map(({ chapterId }, index) => [chapterId, raw.chapters[index]]));
  const result = { chapters };
  const meta = await getRevisionMeta(book.bookId, book.revision).catch(() => null);
  if (book.syncDigest || meta?.syncDigest || Object.hasOwn(raw, 'sync')) {
    try {
      if (!meta?.syncDigest || meta.syncDigest !== book.syncDigest || await validateSync(raw) !== meta.syncDigest) {
        throw new Error('sync digest');
      }
      let markers;
      if (meta.audioKind !== 'chapters' && raw.sync.m4b_sha256 === meta.sha256) {
        const audio = await readBookFile(book.bookId, book.revision);
        const parsed = (await parseM4b(audio)).chapters;
        markers = meta.syncAudio === meta.sha256 && JSON.stringify(meta.syncMarkers) === JSON.stringify(parsed)
          ? meta.syncMarkers : parsed;
      }
      result.groups = bindSync(raw, meta, markers);
    } catch {
      result.syncDamaged = true;
    }
  }
  if (book.illustrationDigest || meta?.illustrationDigest || Object.hasOwn(raw, 'illustrations')) {
    try { result.art = await savedImages(raw, meta); }
    catch { result.damaged = true; }
  }
  return result;
}

// Offsets count Unicode code points. DOM slices instead use UTF-16 units.
function render(body, text, placements, book, active, warn, cues, parts, seek) {
  const resources = new Map();
  const visible = new Set();
  let queue = Promise.resolve();
  let closed = false;
  function release(img) {
    if (!visible.delete(img)) return;
    img.removeAttribute('src');
    const slot = resources.get(img.dataset.digest);
    if (--slot.users === 0 && slot.url) {
      URL.revokeObjectURL(slot.url);
      slot.url = null;
    }
  }
  async function load(img) {
    if (closed || !active() || !visible.has(img)) return;
    const slot = resources.get(img.dataset.digest);
    try {
      if (!slot.url) {
        const blob = await readIllustration(book.bookId, book.revision, slot.resource);
        if (closed || !active() || !visible.has(img)) return;
        slot.url = URL.createObjectURL(blob);
      }
      img.src = slot.url;
      await img.decode();
    } catch {
      if (!closed && active() && visible.has(img)) {
        observer.unobserve(img);
        release(img);
        img.classList.add('missing');
        warn();
      }
    }
  }
  const observer = new IntersectionObserver(entries => {
    if (closed || !active()) return;
    for (const { target: img, isIntersecting } of entries) {
      if (!isIntersecting) release(img);
      else if (!visible.has(img)) {
        visible.add(img);
        resources.get(img.dataset.digest).users++;
        queue = queue.then(() => load(img));
      }
    }
  }, { root: body, rootMargin: '240px 0px' });
  const fragment = document.createDocumentFragment();
  let cursor = 0, points = 0, index = 0;
  function appendUntil(offset) {
    while (points < offset && cursor < text.length) {
      const cue = cues[index];
      const inside = cue && points >= cue.text_start;
      const limit = Math.min(offset, cue ? (inside ? cue.text_end : cue.text_start) : Infinity);
      const start = cursor;
      while (points < limit && cursor < text.length) {
        cursor += text.codePointAt(cursor) > 0xffff ? 2 : 1;
        points++;
      }
      const slice = text.slice(start, cursor);
      if (inside) {
        const part = document.createElement('span');
        const id = index;
        part.dataset.cue = String(id);
        part.textContent = slice;
        part.addEventListener('click', () => {
          if (active() && !window.getSelection()?.toString()) seek(id);
        });
        if (!parts[id].length) {
          part.tabIndex = 0;
          part.setAttribute('role', 'button');
          part.addEventListener('keydown', event => {
            if (active() && ['Enter', ' '].includes(event.key)) {
              event.preventDefault();
              seek(id);
            }
          });
        }
        parts[id].push(part);
        fragment.append(part);
      } else fragment.append(slice);
      if (cue && points === cue.text_end) index++;
    }
  }
  for (const { offset, alt, resource } of placements) {
    appendUntil(offset);
    const img = document.createElement('img');
    img.alt = alt;
    img.width = resource.width;
    img.height = resource.height;
    img.dataset.digest = resource.sha256;
    resources.set(resource.sha256, { resource, users: 0, url: null });
    fragment.append(img);
    observer.observe(img);
  }
  appendUntil(Infinity);
  body.replaceChildren(fragment);
  return () => {
    closed = true;
    observer.disconnect();
    for (const img of visible) release(img);
  };
}

// Sparse UTF-16 checkpoints avoid an integer array for every code point.
function textMap(body) {
  const nodes = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let length = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = node.data;
    if (!text) continue;
    const checkpoints = [];
    const start = length;
    for (let i = 0; i < text.length; length++) {
      if ((length-start) % 256 === 0) checkpoints.push(i);
      i += text.codePointAt(i) > 65535 ? 2 : 1;
    }
    nodes.push({node,start,end:length,checkpoints});
  }
  function locate(point, end) {
    const row = nodes.find(n => end ? n.end >= point : n.end > point);
    if (!row) throw new RangeError();
    const local = point - row.start;
    const block = Math.min(row.checkpoints.length-1, Math.floor(local/256));
    let u = row.checkpoints[block];
    for (let i=block*256; i<local; i++) u += row.node.data.codePointAt(u) > 65535 ? 2 : 1;
    return [row.node,u];
  }
  return (start,end) => {
    const range = document.createRange();
    range.setStart(...locate(start,false));
    range.setEnd(...locate(end,true));
    return range;
  };
}

export function createReader(state, player) {
  const button = document.querySelector('#read-btn');
  const panel = document.querySelector('#reader');
  const title = document.querySelector('#reader-title');
  const status = document.querySelector('#reader-status');
  const body = document.querySelector('#reader-text');
  let entries;
  let pinnedCue;
  let pinned = null, shown = -1, map, selected, saved = [];
  const follow = document.querySelector('#follow-audio');
  const listen = document.querySelector('#listen-hit');
  const highlights = globalThis.CSS?.highlights;
  function decorate() {
    highlights?.delete('found');
    highlights?.delete('saved');
    if (!map || !highlights) return;
    if (selected) highlights.set('found', new Highlight(map(selected.start,selected.end)));
    const ranges = saved.filter(m => m.index === shown).map(m => map(m.start,m.end));
    if (ranges.length) highlights.set('saved', new Highlight(...ranges));
  }

  async function read(index) {
    const book = state.current;
    const chapter = state.chapters[index];
    if (!book || book.direct || chapter?.chapterIdSource !== 'source') return unavailable;
    entries ??= readEntries(book);
    if (!results.has(chapter.chapterId)) {
      results.set(chapter.chapterId, entries.then(async ({ chapters, art, damaged, groups, syncDamaged }) => {
        const result = await chapterText(chapters,chapter);
        return {
          ...result, sha: !result.status ? chapters.get(chapter.chapterId).text_sha256.toLowerCase() : null,
          group: groups?.get(chapter.chapterId), syncDamaged,
          placements: art?.groups.get(chapter.chapterId), damaged
        };
      }).catch(() => unavailable));
    }
    return results.get(chapter.chapterId);
  }

  const results = new Map();
  let request = 0;
  let dispose;
  let clock, frame, wake;
  // A visible Chromium tab can go several seconds without an animation
  // frame. Wake once at the next boundary and re-read the media clock.
  // The timer never selects a cue or advances the playback position.
  function armBoundary(audio, group, index) {
    clearTimeout(wake);
    if (audio.paused || audio.ended || audio.seeking || player.positionPending || document.hidden) return;
    const local = audio.currentTime - group.origin;
    const sample = index < 0
      ? group.cues.find(cue => cue.start_sample > local * 24000)?.start_sample
      : group.cues[index].end_sample;
    if (sample === undefined) return;
    const delay = (sample / 24000 - local) * 1000 / audio.playbackRate;
    wake = setTimeout(() => refresh(true), Math.max(16, Math.ceil(delay)));
  }

  function tick() {
    frame = undefined;
    refresh(false);
  }

  function refresh(reschedule = true) {
    if (!clock || panel.hidden || !clock.active()) return;
    const { group, parts } = clock;
    const audio = player.audio;
    if (player.missedAt !== null && audio.currentTime !== player.missedAt) player.missedAt = null;
    const next = shown !== state.chapterIndex || audio.ended || audio.seeking || player.positionPending || player.missedAt !== null
      || (player.chapterFiles && player.segmentIndex !== state.chapterIndex) || audio.currentTime >= group.end
      ? -1 : cueAt(group.cues, sampleAt(audio.currentTime, group.origin));
    if (reschedule || next !== clock.index) armBoundary(audio, group, next);
    if (next !== clock.index) {
      for (const part of parts[clock.index] || []) part.classList.remove('speaking');
      for (const part of parts[next] || []) part.classList.add('speaking');
      clock.index = next;
    }
    if (shown !== state.chapterIndex || document.hidden || audio.paused || audio.ended) {
      clearTimeout(wake);
      cancelAnimationFrame(frame);
      frame = undefined;
    } else if (frame === undefined) {
      frame = requestAnimationFrame(tick);
    }
  }
  document.addEventListener('visibilitychange', refresh);


  function clear() {
    request++;
    shown = -1;
    map = selected = null;
    listen.hidden = true;
    decorate();
    clearTimeout(wake);
    cancelAnimationFrame(frame);
    frame = undefined;
    clock = null;
    dispose?.();
    dispose = null;
    title.textContent = status.textContent = body.textContent = '';
    body.scrollTop = 0;
  }

  async function update() {
    if (panel.hidden) return;
    const chapterIndex = pinned ?? state.chapterIndex;
    if (shown === chapterIndex) { refresh(); return; }
    clear();
    const serial = request;
    const { current: book, loadToken, chapters } = state;
    const generation = player.generation;
    const chapter = chapters[chapterIndex];
    title.textContent = chapter?.title || '';
    status.textContent = tr('Завантаження…');
    const result = await read(chapterIndex);
    const active = () => serial === request && state.loadToken === loadToken && player.generation === generation
      && state.current === book && (pinned ?? state.chapterIndex) === chapterIndex;
    if (!active()) return;
    shown = chapterIndex;
    const notes = new Set();
    const warn = () => {
      notes.add(tr('Деякі ілюстрації недоступні'));
      status.textContent = [...notes].join(' · ');
    };
    if (result.syncDamaged) notes.add(tr('Синхронізація недоступна'));
    status.textContent = result.status || [...notes].join(' · ');
    if (!result.status && (result.placements?.length || result.group)) {
      const { group } = result;
      const cues = group?.cues || [];
      const parts = cues.map(() => []);
      dispose = render(body, result.text, result.placements || [], book, active, warn, cues, parts,
        index => {
          if (pinned === null) player.seekCue(chapterIndex, cues[index], group);
          else pinnedCue(chapterIndex, cues[index], group, () => active() && pinned === chapterIndex);
        });
      if (group) {
        clock = { group, parts, active, index: -1 };
        refresh();
      }
    } else body.textContent = result.text;
    if (result.damaged && !result.status) warn();
    if (!result.status) {
      map = textMap(body);
      decorate();
    }
  }

  function toggle(open) {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? tr('Сховати текст') : tr('Читати');
    if (open) update();
    else {
      pinned = null;
      follow.hidden = true;
      clear();
      panel.dispatchEvent(new Event('readerclose'));
    }
  }

  follow.onclick = () => {
    pinned = selected = null;
    follow.hidden = listen.hidden = true;
    decorate();
    update();
    panel.dispatchEvent(new Event('follow'));
  };

  button.addEventListener('click', () => toggle(panel.hidden));
  return {
    update,
    refresh,
    read,
    onPinnedCue(handler) { pinnedCue = handler; },
    saved(marks) { saved = marks; decorate(); },
    clearHit() { selected = null; listen.hidden = true; decorate(); },
    selection() {
      if (!map) return null;
      const sel = window.getSelection();
      if (!sel?.rangeCount || sel.isCollapsed) return selected;
      const range = sel.getRangeAt(0);
      if (!body.contains(range.commonAncestorContainer)) return null;
      const before = document.createRange();
      before.selectNodeContents(body);
      before.setEnd(range.startContainer,range.startOffset);
      const count = str => { let n=0; for (const point of str) n++; return n; };
      const start = count(before.toString());
      const end = start + count(range.toString());
      return end > start ? {start,end,index:shown} : null;
    },
    async browse(hit, current) {
      pinned = hit.index;
      follow.hidden = false;
      if (panel.hidden) {
        panel.hidden = false;
        button.setAttribute('aria-expanded','true');
        button.textContent = tr('Сховати текст');
      }
      await update();
      if (!current() || !map || shown !== hit.index || pinned !== hit.index) return;
      selected = hit;
      decorate();
      const rect = map(hit.start,hit.end).getBoundingClientRect();
      body.scrollTop += rect.top - body.getBoundingClientRect().top - body.clientHeight/3;
      body.scrollIntoView({block:'nearest'});
    },
    reset() {
      saved = [];
      toggle(false);
      entries = undefined;
      results.clear();
    }
  };
}
