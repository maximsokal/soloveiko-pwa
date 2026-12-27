import {t as tr} from './locale.js';
import * as db from './db.js';
import { hashFile } from './hash.js';
import { chapterAt } from './chapters.js';
import { bindSearch } from './search.js';

function media(book,index) {
  const chapter = book.chapters[index];
  if (book.audioKind === 'chapters') return { representation:'mp3', audioSha256:book.audioFiles[index]?.sha256 };
  return { representation:book.direct ? 'direct' : 'm4b', audioSha256:book.sha256,
    origin:chapter.startSec, endSec:chapter.endSec };
}

export function resolveMark(book, mark, text) {
  if (book.bookId !== mark.bookId || !mark.chapterId
      || (book.revision !== mark.revision && mark.chapterIdSource !== 'source')) return -1;
  const i = book.chapters.findIndex(c => c.chapterId === mark.chapterId && c.chapterIdSource === mark.chapterIdSource);
  if (i < 0) return -1;
  if (mark.kind === 'text') return text?.sha && text.sha === mark.textSha256
    && Number.isSafeInteger(mark.start) && Number.isSafeInteger(mark.end)
    && mark.start >= 0 && mark.start < mark.end && mark.end <= text.length ? i : -1;
  const proof = media(book,i);
  if (!proof.audioSha256 || !Object.keys(proof).every(k => proof[k] === mark[k])) return -1;
  return Number.isFinite(mark.localSec) && mark.localSec >= 0 &&
    (proof.representation === 'mp3' || mark.localSec < proof.endSec-proof.origin) ? i : -1;
}

function summary(row,mark) {
  let length = 0, snippet = '';
  for (const point of row.text) {
    if (length >= mark.start && length < Math.min(mark.end,mark.start+80)) snippet += point;
    length++;
  }
  return {sha:row.sha,length,snippet};
}

export function createBookmarks(state,player,reader,fmt) {
  const el = id => document.getElementById(id);
  const panel = el('marks'), list = el('mark-list'), dialog = el('mark-dialog');
  const note = el('reading-status'), listen = el('listen-hit');
  const channel = new BroadcastChannel('soloveiko-bookmarks');
  let session, action = 0, listing = 0, captured, playback = 0;
  function current() {
    const {current:book,loadToken} = state;
    const generation = player.generation;
    return () => book && book === state.current && loadToken === state.loadToken && generation === player.generation;
  }
  function invalidate() { action++; playback++; listen.hidden = true; note.textContent = ''; }
  async function verified(index,valid) {
    const book = state.current;
    const file = player.chapterFiles?.[index] ?? player.mediaFile;
    const expected = media(book,index).audioSha256;
    if (!file || !expected || !session) return false;
    const {cache,controller} = session;
    try {
      if (!cache.has(file)) {
        if (!book.direct) note.textContent = tr('Перевіряємо аудіо…');
        cache.set(file, book.direct ? book.sha256 : hashFile(file,{signal:controller.signal}));
      }
      if (await cache.get(file) !== expected) throw new Error();
      if (!valid()) return false;
      note.textContent = '';
      return true;
    } catch {
      cache.delete(file);
      if (valid()) note.textContent = tr('Аудіо не пройшло перевірку');
      return false;
    }
  }
  async function listenFrom(index,cue,group,valid) {
    const seq = player.sequence, attempt = ++playback;
    const ok = () => valid() && playback === attempt && player.sequence === seq;
    if (cue && await verified(index,ok) && ok()) player.seekCue(index,cue,group);
  }
  reader.onPinnedCue(listenFrom);

  async function browse(hit) {
    invalidate();
    const id = action, alive = current();
    const valid = () => alive() && action === id;
    const row = await reader.read(hit.index);
    if (!valid() || !row.sha) return;
    await reader.browse(hit,valid);
    if (!valid()) return;
    const cue = row.group?.cues.find(c => c.text_start <= hit.start && hit.start < c.text_end);
    listen.hidden = !cue;
    listen.onclick = () => listenFrom(hit.index,cue,row.group,valid);
  }
  bindSearch(state,player,reader,browse,invalidate);
  el('reader').addEventListener('follow',invalidate);
  function ready() {
    if (session && !state.restoring && !player.positionPending && !player.audio.seeking) return true;
    note.textContent = tr('Зачекайте на завершення завантаження');
    return false;
  }
  async function go(mark,index) {
    if (!ready()) return;
    if (mark.kind === 'text') return browse({...mark,index});
    const seq = player.sequence, id = ++playback, alive = current();
    const ok = () => alive() && id === playback && player.sequence === seq;
    if (await verified(index,ok) && ok()) {
      el('follow-audio').click();
      player.seekBookmark(index, mark.localSec);
    }
  }
  async function refresh() {
    if (!session || !state.current) return;
    const book = state.current, alive = current(), id = ++listing;
    const ok = () => alive() && listing === id;
    try {
      const rows = await db.listMarks(book.bookId);
      if (!ok()) return;
      const fragment = document.createDocumentFragment(), saved = [];
      for (const mark of rows.sort((a,b) => b.createdAt-a.createdAt)) {
        let text;
        if (mark.kind === 'text') {
          const i = book.chapters.findIndex(c => c.chapterId === mark.chapterId);
          if (i >= 0) text = summary(await reader.read(i),mark);
          if (!ok()) return;
        }
        const index = resolveMark(book,mark,text);
        const li = document.createElement('li');
        li.className = 'reading-row';
        function button(label,click) {
          const b = document.createElement('button');
          b.textContent = label;
          b.onclick = () => { if (ok()) click(); };
          li.append(b);
          return b;
        }
        const detail = index < 0 ? tr('Недоступна') : book.chapters[index].title + ' · ' +
          (text ? text.snippet : fmt(mark.localSec));
        button(mark.name+' · '+detail, () => go(mark,index)).disabled = index < 0;
        button(tr('Перейменувати'), () => edit(mark,'rename'));
        button(tr('Видалити'), () => change(mark,'delete'));
        if (text && index >= 0) saved.push({...mark,index});
        fragment.append(li);
      }
      if (!rows.length) fragment.append(tr('Закладок ще немає'));
      list.replaceChildren(fragment);
      reader.saved(saved);
    } catch { if (ok()) note.textContent = tr('Не вдалося прочитати закладки'); }
  }
  async function change(mark,op) {
    const alive = current();
    try {
      await db.changeMark(state.current,mark,op);
      channel.postMessage(mark.bookId);
      if (alive()) {
        note.textContent = op === 'delete' ? tr('Закладку видалено') : tr('Закладку збережено');
        refresh();
      }
    } catch { if (alive()) { note.textContent = tr('Не вдалося змінити закладку'); refresh(); } }
  }
  function edit(mark,op) {
    const alive = current(), input = el('mark-name');
    input.value = mark.name;
    dialog.returnValue = '';
    dialog.onclose = () => {
      if (alive() && dialog.returnValue === 'save') change({...mark,name:input.value.trim().slice(0,120)||mark.name},op);
    };
    dialog.showModal();
    input.select();
  }
  async function add(kind) {
    if (!ready()) return;
    const book = state.current, alive = current(), seq = player.sequence, id = ++playback;
    const ok = () => alive() && id === playback && (kind === 'text' || seq === player.sequence);
    let index, anchor;
    if (kind === 'text') {
      const hit = captured || reader.selection();
      captured = null;
      if (!hit) { note.textContent = tr('Виділіть текст або виберіть збіг'); return; }
      index = hit.index;
      const row = await reader.read(index);
      if (!ok() || !row.sha) return;
      anchor = {start:hit.start,end:hit.end,textSha256:row.sha};
    } else {
      const time = player.audio.currentTime;
      index = player.chapterFiles ? player.segmentIndex : chapterAt(time,state.chapters);
      if (player.audio.readyState < 1) return;
      const chapter = book.chapters[index];
      if (!chapter || !(time >= 0 && time < player.audio.duration)
          || (!player.chapterFiles && !(time >= chapter.startSec && time < chapter.endSec))) {
        note.textContent = tr('Позиція поза межами глави. Виберіть місце в межах глави.');
        return;
      }
      const proof = media(book,index);
      anchor = {...proof,localSec:time-(proof.origin ?? 0)};
      if (!await verified(index,ok) || !ok()) return;
    }
    const {chapterId,chapterIdSource,title} = book.chapters[index];
    const now = Date.now();
    edit({ id:crypto.randomUUID(),bookId:book.bookId,revision:book.revision,chapterId,chapterIdSource,
      kind,...anchor,name:title.slice(0,120),createdAt:now,updatedAt:now },'add');
  }
  for (const id of ['mark-text','save-selection']) {
    el(id).onpointerdown = () => { captured = reader.selection(); };
    el(id).onclick = () => add('text');
  }
  el('mark-audio').onclick = () => add('audio');
  el('marks-btn').onclick = () => {
    panel.hidden = !panel.hidden;
    el('marks-btn').setAttribute('aria-expanded',String(!panel.hidden));
    if (!panel.hidden) refresh();
  };
  channel.onmessage = e => { if (e.data === state.current?.bookId) refresh(); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  return {
    start() {
      session = { cache:new WeakMap(),controller:new AbortController() };
      refresh();
    },
    removed(bookId) { channel.postMessage(bookId); },
    reset() {
      invalidate();
      listing++;
      session?.controller.abort();
      session = captured = null;
      dialog.close();
      panel.hidden = true;
      el('marks-btn').setAttribute('aria-expanded','false');
      list.replaceChildren();
    }
  };
}
