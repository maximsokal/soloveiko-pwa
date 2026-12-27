import {t as tr,locale,translatePage,bindLocaleSelect} from './locale.js';
translatePage();bindLocaleSelect(document.getElementById('locale'));
import * as db from './db.js';
import { createBookmarks } from './bookmarks.js';
import { createReader } from './reader.js';
import * as opfs from './opfs.js';
import { importFiles } from './import.js';
import { chapterRanges } from './book-json.js';
import { parseM4b } from './m4b.js';
import { Player } from './player.js';
import { assignChapterIds, chapterAt, normalizeChapters } from './chapters.js';
import { shouldSave, resolveRestore, makeProgressRecord, pickLatest } from './progress.js';
import { hashFile } from './hash.js';
import { ask } from './ask.js';
import { setupMediaSession, updatePosition, setPlaybackState, clearMediaSession } from './media-session.js';

const $ = (selector) => document.querySelector(selector);

const ui = {
  library: $('#library-view'),
  player: $('#player-view'),
  fileInput: $('#file-input'),
  directInput: $('#direct-input'),
  directBtn: $('#direct-btn'),
  installBtn: $('#install-btn'),
  storage: $('#storage-info'),
  storageNote: $('#storage-note'),
  importStatus: $('#import-status'),
  cancelImport: $('#cancel-import'),
  bookList: $('#book-list'),
  directList: $('#direct-list'),
  directHeading: $('#direct-heading'),
  empty: $('#empty'),
  back: $('#back-btn'),
  title: $('#book-title'),
  author: $('#book-author'),
  seek: $('#seek'),
  pos: $('#pos'),
  dur: $('#dur'),
  play: $('#play'),
  back15: $('#back15'),
  fwd30: $('#fwd30'),
  chapterPrev: $('#chapter-prev'),
  chapterNext: $('#chapter-next'),
  rate: $('#rate'),
  rateValue: $('#rate-value'),
  sleep: $('#sleep'),
  sleepValue: $('#sleep-value'),
  sleepStatus: $('#sleep-status'),
  chapters: $('#chapter-list'),
  theme: $('#theme-toggle'),
  toast: $('#toast')
};

const state = {
  books: [],
  directBooks: [],
  current: null,
  chapters: [],
  chapterIndex: -1,
  lastSaved: 0,
  lastPositionState: 0,
  restoring: false,
  loadToken: 0
};

const player = new Player();
const reader = createReader(state, player);
const bookmarks = createBookmarks(state,player,reader,fmt);
let installPrompt = null;
let persistenceAsked = false;
let activeImport = null;
let libraryRefresh = 0;

function fmt(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function toast(message, error = false) {
  ui.toast.textContent = message;
  ui.toast.className = error ? 'error show' : 'show';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { ui.toast.className = ''; }, error ? 6000 : 3000);
}

async function reconcile() {
  if (!navigator.storage || !navigator.storage.getDirectory) return;
  const onStatus = (text) => { ui.importStatus.textContent = text; };
  const renamed = await opfs.migrateRenamedRoot({ onStatus });
  // Reconciling before the books are moved would mark them all incomplete.
  if (!renamed) return;
  const migration = await opfs.migrateLegacyRoot({ onStatus });
  const conflicts = renamed.conflicts.length + (migration?.conflicts.length || 0);
  if (conflicts) {
    toast(`${tr('Міграція сховища: ')}${conflicts}${tr(' конфлікт(ів) залишено без змін')}`, true);
  }
  ui.importStatus.textContent = '';
  await opfs.reconcileCatalog((complete) => db.reconcileOpfs(complete));
}

const plural = new Intl.PluralRules('uk');

function partialText(book) {
  if (!book.partial) return '';
  if (!book.selection) return tr('неповна книга');
  const { numbers, total } = book.selection;
  return `${numbers.length === 1 ? tr('лише глава ') : tr('лише глави ')}${chapterRanges(numbers)}${tr(' із ')}${total}`;
}

function bookMetaText(book, showRevision) {
  const count = (book.chapters || []).length;
  const chapters = `${count} ${{ one: tr('глава'), few: tr('глави') }[locale() === 'en' ? (count === 1 ? 'one' : 'other') : plural.select(count)] || tr('глав')}`;
  return [book.author || tr('Без автора'), chapters, fmt(book.durationSec), partialText(book), showRevision ? `${tr('ревізія ')}${book.revision}` : '']
    .filter(Boolean).join(' · ');
}

function button(text, onClick, kind = 'ghost') {
  const node = document.createElement('button');
  node.className = `small ${kind}`;
  node.type = 'button';
  node.textContent = text;
  node.addEventListener('click', () => onClick().catch((error) => toast(error.message, true)));
  return node;
}

function menu(items) {
  const node = document.createElement('details');
  node.className = 'menu';
  const summary = document.createElement('summary');
  summary.dataset.glyph = 'more';
  summary.setAttribute('aria-label', tr('Дії з книгою'));
  const list = document.createElement('div');
  list.append(...items);
  node.append(summary, list);
  return node;
}

function listItem(book, { open, items, percent = 0, showRevision = false }) {
  const li = document.createElement('li');
  const info = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = book.title;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = bookMetaText(book, showRevision);
  info.append(title, meta);
  if (percent) {
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = percent;
    bar.setAttribute('aria-label', tr('Прослухано'));
    const label = document.createElement('div');
    label.className = 'meta';
    label.textContent = `${tr('Прослухано ')}${percent}%`;
    info.append(bar, label);
  }
  const controls = document.createElement('div');
  controls.className = 'actions';
  controls.append(open, menu(items));
  li.dataset.initial = Array.from(String(book.title || '').trim())[0]?.toUpperCase() || '♪';
  li.append(info, controls);
  return li;
}

// Скільки відсотків прослухано саме цієї ревізії; 0, якщо ще не починали.
function listenedPercent(book, latest) {
  if (!latest || !(latest.positionSec >= 1) || !book.durationSec) return 0;
  return Math.min(100, Math.max(1, Math.round((latest.positionSec / book.durationSec) * 100)));
}

async function refreshLibrary() {
  const refresh = ++libraryRefresh;
  const catalog = await db.listBooks();
  const all = catalog.filter(book => book.complete !== false);
  all.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  const revisionCounts = new Map();
  for (const book of all) revisionCounts.set(book.bookId, (revisionCounts.get(book.bookId) || 0) + 1);
  const progressByBook = new Map(await Promise.all([...revisionCounts.keys()].map(async (id) => {
    const latest = new Map();
    for (const record of await db.listProgressForBook(id)) {
      latest.set(record.revision, pickLatest(latest.get(record.revision), record));
    }
    return [id, latest];
  })));
  if (refresh !== libraryRefresh) return;
  state.books = all.filter((book) => !book.direct);
  state.directBooks = all.filter((book) => book.direct);

  ui.bookList.replaceChildren();
  ui.directList.replaceChildren();
  all.forEach((book) => {
    const percent = listenedPercent(book, progressByBook.get(book.bookId)?.get(book.revision));
    const label = percent ? tr('Продовжити') : tr('Відкрити');
    if (book.direct) {
      ui.directList.append(listItem(book, {
        percent,
        open: button(label, () => openDirect(book), 'primary'),
        items: [button(tr('Видалити'), () => removeBookCompletely(book))]
      }));
      return;
    }
    ui.bookList.append(listItem(book, {
      percent,
      showRevision: book.revision !== '0' || revisionCounts.get(book.bookId) > 1,
      open: button(label, () => openBook(book), 'primary'),
      items: [
        button(tr('Видалити ревізію'), () => removeRevision(book)),
        button(tr('Видалити книгу повністю'), () => removeBookCompletely(book))
      ]
    }));
  });
  // Explicit cleanup remains possible after OPFS removal followed by IDB abort.
  document.getElementById('cleanup-revisions')?.remove();
  const cleanup = document.createElement('div');
  cleanup.id = 'cleanup-revisions';
  ui.bookList.after(cleanup);
  for (const book of catalog.filter(b => b.complete === false && !b.direct)) {
    cleanup.append(button(tr('Видалити неповну ревізію · ') + book.title, () => removeRevision(book)));
  }
  ui.directHeading.hidden = state.directBooks.length === 0;
  ui.empty.hidden = all.length > 0;
}

function formatSize(bytes) {
  const gigabytes = bytes >= 1024 ** 3;
  const value = bytes / (gigabytes ? 1024 ** 3 : 1024 ** 2);
  return `${value.toLocaleString(locale(), { maximumFractionDigits: 1 })} ${gigabytes ? tr('ГБ') : tr('МБ')}`;
}

async function updateStorageInfo() {
  if (!navigator.storage || !navigator.storage.estimate) {
    ui.storage.textContent = tr('Браузер не повідомляє обсяг сховища');
    return;
  }
  const { usage = 0, quota = 0 } = await navigator.storage.estimate();
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : true;
  ui.storage.textContent = `${tr('Книги займають ')}${formatSize(usage)}${tr(' · вільно ')}${formatSize(Math.max(0, quota - usage))}`;
  // Спокійна примітка в бібліотеці замість червоного повідомлення поверх плеєра.
  ui.storageNote.hidden = persisted || state.books.length === 0;
}

// Asked once, in a user-visible context (after a successful import). A refusal
// never blocks importing or playback; it only changes the warning text.
async function ensurePersistence() {
  if (persistenceAsked || !navigator.storage || !navigator.storage.persist) return;
  persistenceAsked = true;
  try {
    if (await navigator.storage.persisted()) return;
    const granted = await navigator.storage.persist();
    if (granted) toast(tr('Сховище захищене від автоматичного очищення'));
    else await updateStorageInfo();
  } catch {
    // Persistence is best effort.
  }
}

async function removeRevision(book) {
  if (!await ask(`${tr('Видалити ревізію ')}${book.revision}${tr(' книги «')}${book.title}${tr('»? Інші ревізії, прогрес і доступ до файлу залишаться.')}`, { ok: tr('Видалити'), cancel: tr('Скасувати'), danger: true })) return;
  await opfs.removeBook(book.bookId, book.revision, {
    onRemoved: ({remaining}) => db.removeCatalog(book.bookId,book.revision,remaining)
  });
  bookmarks.removed(book.bookId);
  if (state.current && state.current.bookId === book.bookId && state.current.revision === book.revision) showLibrary();
  await refreshLibrary();
  await updateStorageInfo();
}

async function removeBookCompletely(book) {
  const label = book.direct ? `${tr('доступ до файлу «')}${book.title}»` : `${tr('всі ревізії книги «')}${book.title}${tr('», прогрес і доступ до файлу')}`;
  if (!await ask(`${tr('Видалити повністю: ')}${label}?`, { ok: tr('Видалити'), cancel: tr('Скасувати'), danger: true })) return;
  const remove = () => db.removeCatalog(book.bookId);
  if (book.direct) await remove();
  else await opfs.removeAllBookRevisions(book.bookId, { onRemoved:remove });
  bookmarks.removed(book.bookId);
  if (state.current && state.current.bookId === book.bookId) showLibrary();
  await refreshLibrary();
  await updateStorageInfo();
}

function applyRestore(restore, token, generation) {
  if (!restore || token !== state.loadToken || generation !== player.generation) return;
  player.seekTo(restore.positionSec);
  state.restoring = false;
  reader.refresh();
  if (!restore.revisionMatched) toast(tr('Позицію відновлено з іншої ревізії; зміст або озвучення могли змінитися.'), true);
  else if (restore.mode === 'fraction') toast(tr('Позицію відновлено за часткою глави'));
  else if (restore.mode === 'absolute') toast(tr('Позицію відновлено за абсолютним часом зі старого запису'));
  else toast(`${tr('Продовжено з ')}${fmt(restore.positionSec)}`);
}

function scheduleRestore(restore, token, generation, sequence) {
  bookmarks.start();
  if (!restore) return;
  const audio = player.audio;
  const apply = () => {
    if (token !== state.loadToken || generation !== player.generation) return;
    if (sequence === player.sequence) applyRestore(restore, token, generation);
    else state.restoring = false;
  };
  if (audio.readyState >= 1) apply();
  else audio.addEventListener('loadedmetadata', apply, { once: true });
}

async function openBook(book) {
  const token = ++state.loadToken;
  const chapterFiles = book.audioKind === 'chapters'
    ? await opfs.readChapterFiles(book.bookId, book.revision, book.audioFiles)
    : null;
  const file = chapterFiles ? null : await opfs.readBookFile(book.bookId, book.revision);
  if (token !== state.loadToken) return;
  const chapters = book.chapters || [];
  // Read progress before loading audio: loadedmetadata can fire while the
  // IndexedDB read is still pending, and a late listener would miss it.
  const progressList = await db.listProgressForBook(book.bookId);
  if (token !== state.loadToken) return;
  const chapterIds = new Set(chapters.map((chapter) => chapter.chapterId));
  const otherRevisions = new Set(progressList
    .filter((row) => row.revision !== book.revision && chapterIds.has(row.chapterId))
    .map((row) => row.revision));
  const chaptersByRevision = new Map(await Promise.all([...otherRevisions].map(async (revision) => {
    const previous = await db.getBook(book.bookId, revision);
    return [revision, previous?.chapters];
  })));
  if (token !== state.loadToken) return;
  const restore = resolveRestore(progressList, chapters, book.revision, chaptersByRevision);
  state.current = book;
  state.restoring = Boolean(restore);
  state.chapters = chapters;
  state.chapterIndex = -1;
  state.lastSaved = 0;
  const generation = chapterFiles
    ? player.loadChapters(chapterFiles, chapters)
    : player.load(file, chapters);
  const sequence = player.sequence;
  showPlayer();
  ui.title.textContent = book.title;
  ui.author.textContent = book.author || '';
  renderChapters();
  highlightChapter(chapterAt(restore?.positionSec ?? player.currentTime, chapters));
  scheduleRestore(restore, token, generation, sequence);
  setupMediaSession({
    title: book.title,
    artist: book.author,
    onPlay: () => player.play().catch((error) => toast(error.message, true)),
    onPause: () => player.pause(),
    onSeekBackward: (details) => player.seekBy(-(details?.seekOffset || 15)),
    onSeekForward: (details) => player.seekBy(details?.seekOffset || 30),
    onSeekTo: (details) => player.seekTo(details.seekTime),
    onPrev: () => goChapter(-1),
    onNext: () => goChapter(1)
  });
}

async function playDirect(file, handle, { expectedBookId, loadToken } = {}) {
  const token = loadToken ?? ++state.loadToken;
  ui.importStatus.textContent = tr('Перевірка файлу…');
  try {
    const parsed = await parseM4b(file);
    if (token !== state.loadToken) return;
    const sha256 = await hashFile(file);
    if (token !== state.loadToken) return;
    const bookId = `direct:${sha256}`;
    if (expectedBookId && expectedBookId !== bookId) {
      toast(tr('Файл змінено: відкрито як іншу книгу. Прогрес попередньої книги збережено.'), true);
    }
    let chapters = normalizeChapters(parsed.chapters, parsed.durationSec);
    if (!chapters.length) chapters = [{ title: parsed.title || file.name, startSec: 0, endSec: Math.max(parsed.durationSec, 0.001) }];
    chapters = assignChapterIds(chapters);
    const book = {
      bookId,
      revision: '0',
      title: parsed.title || file.name.replace(/\.m4b$/i, ''),
      author: parsed.artist || '',
      chapters,
      durationSec: parsed.durationSec,
      size: file.size,
      sha256,
      direct: true,
      complete: true,
      importedAt: Date.now()
    };
    const progressList = await db.listProgressForBook(bookId);
    if (token !== state.loadToken) return;
    const restore = resolveRestore(progressList, chapters, '0');
    state.current = book;
    state.restoring = Boolean(restore);
    state.chapters = chapters;
    state.chapterIndex = -1;
    state.lastSaved = 0;
    const generation = player.load(file, chapters);
    const sequence = player.sequence;
    showPlayer();
    ui.title.textContent = book.title;
    ui.author.textContent = book.author || '';
    renderChapters();
    await db.putBook(book);
    if (token !== state.loadToken) return;
    if (handle) await db.putHandle(bookId, handle);
    if (token !== state.loadToken) return;
    scheduleRestore(restore, token, generation, sequence);
    setupMediaSession({
      title: book.title,
      artist: book.author,
      onPlay: () => player.play().catch((error) => toast(error.message, true)),
      onPause: () => player.pause(),
      onSeekBackward: () => player.seekBy(-15),
      onSeekForward: () => player.seekBy(30),
      onSeekTo: (details) => player.seekTo(details.seekTime),
      onPrev: () => goChapter(-1),
      onNext: () => goChapter(1)
    });
  } finally {
    if (token === state.loadToken) ui.importStatus.textContent = '';
  }
}

async function openDirect(book) {
  const token = ++state.loadToken;
  const record = await db.getHandle(book.bookId);
  if (token !== state.loadToken) return;
  if (!record || !record.handle) {
    toast(tr('Файл недоступний: виберіть книгу повторно. Прогрес збережено.'), true);
    return;
  }
  const handle = record.handle;
  let permission = handle.queryPermission ? await handle.queryPermission({ mode: 'read' }) : 'granted';
  if (token !== state.loadToken) return;
  if (permission !== 'granted' && handle.requestPermission) {
    permission = await handle.requestPermission({ mode: 'read' });
  }
  if (token !== state.loadToken) return;
  if (permission !== 'granted') {
    toast(tr('Немає дозволу на файл. Прогрес збережено.'), true);
    return;
  }
  try {
    const file = await handle.getFile();
    if (token !== state.loadToken) return;
    await playDirect(file, handle, { expectedBookId: book.bookId, loadToken: token });
  } catch {
    toast(tr('Файл переміщено, змінено або видалено. Прогрес збережено; виберіть книгу повторно.'), true);
  }
}

function showPlayer() {
  bookmarks.reset();
  reader.reset();
  ui.library.hidden = true;
  ui.player.hidden = false;
}

function showLibrary() {
  bookmarks.reset();
  reader.reset();
  state.loadToken += 1;
  // Свіжа позиція одразу видна на картці. Нуль не пишемо: відновлення могло ще не відбутися.
  const saved = player.currentTime >= 1 ? saveProgress(true).catch(() => {}) : Promise.resolve();
  player.unload();
  clearMediaSession();
  state.current = null;
  state.restoring = false;
  resetSleep();
  ui.sleepStatus.textContent = '';
  state.chapters = [];
  state.chapterIndex = -1;
  ui.player.hidden = true;
  ui.library.hidden = false;
  saved.then(refreshLibrary).then(updateStorageInfo).catch(() => {});
}

function renderChapters() {
  ui.chapters.replaceChildren();
  state.chapters.forEach((chapter, index) => {
    const li = document.createElement('li');
    li.dataset.index = String(index);
    // A position event may have picked this chapter before the list existed.
    li.classList.toggle('active', index === state.chapterIndex);
    const title = document.createElement('span');
    title.textContent = `${index + 1}. ${chapter.title}`;
    const duration = document.createElement('span');
    duration.className = 'd';
    duration.textContent = fmt(chapter.endSec - chapter.startSec);
    li.append(title, duration);
    li.addEventListener('click', () => {
      player.seekTo(chapter.startSec);
      if (player.paused) player.play().catch(() => {});
    });
    ui.chapters.append(li);
  });
}

function highlightChapter(index) {
  if (index === state.chapterIndex) return;
  state.chapterIndex = index;
  reader.update();
  for (const li of ui.chapters.children) {
    li.classList.toggle('active', Number(li.dataset.index) === index);
  }
}

function goChapter(delta) {
  const current = state.chapterIndex < 0 ? chapterAt(player.currentTime, state.chapters) : state.chapterIndex;
  const next = Math.min(Math.max(current + delta, 0), state.chapters.length - 1);
  if (next >= 0) player.seekTo(state.chapters[next].startSec);
}

async function saveProgress(force = false) {
  // Регулярне збереження чекає, доки глава завантажиться й перемотка скінчиться. Примусове (вихід, пауза)
  // пише й позицію, куди плеєр ще прямує: інакше вихід одразу після зміни глави її губить.
  const ready = force ? player.knowsPosition : player.audio.readyState >= 1 && !player.audio.seeking;
  if (!state.current || state.restoring || !ready) return;
  const now = Date.now();
  if (!force && !shouldSave(state.lastSaved, now)) return;
  state.lastSaved = now;
  const index = player.chapterFiles ? player.segmentIndex : chapterAt(player.currentTime, state.chapters);
  const chapter = state.chapters[index];
  if (!chapter) return;
  await db.putProgress(makeProgressRecord({
    bookId: state.current.bookId,
    revision: state.current.revision,
    chapter,
    chapterIndex: index,
    positionSec: player.currentTime,
    bookDurationSec: player.duration,
    now
  }));
}

// Прослухана частина шкали: Chrome і Edge не мають власного псевдоелемента для заливки.
function paintSeek() {
  ui.seek.style.setProperty('--played', `${ui.seek.value}%`);
}

// Position label and slider. A chapter loaded while paused sends no timeupdate,
// so position events paint them too.
function paintPosition() {
  const duration = player.duration;
  const position = player.currentTime;
  ui.pos.textContent = fmt(position);
  ui.dur.textContent = fmt(duration);
  // Лише поки повзунок тягнуть: після кліку він лишається у фокусі, а шкала має рухатися далі.
  if (!ui.seek.matches(':active') && duration) {
    ui.seek.value = String((position / duration) * 100);
    paintSeek();
  }
}

function onTime() {
  const duration = player.duration;
  const position = player.currentTime;
  paintPosition();
  highlightChapter(player.chapterFiles ? player.segmentIndex : chapterAt(position, state.chapters));
  reader.refresh();
  saveProgress().catch(() => {});
  const now = Date.now();
  if (now - state.lastPositionState > 1000) {
    state.lastPositionState = now;
    updatePosition({ duration, position, rate: player.rate });
  }
}

async function importBooks(files) {
  if (!files || !files.length) return;
  if (activeImport) {
    toast(tr('Дочекайтеся завершення або скасуйте поточний імпорт.'), true);
    return;
  }
  const controller = new AbortController();
  activeImport = controller;
  ui.cancelImport.disabled = false;
  ui.cancelImport.hidden = false;
  ui.importStatus.textContent = tr('Імпорт…');
  try {
    const meta = await importFiles(files, {
      signal: controller.signal,
      onStatus: (text) => { ui.importStatus.textContent = text; },
      onProgress: (done, total) => { ui.importStatus.textContent = `${tr('Запис ')}${Math.round((done / total) * 100)}%`; },
      onMeasure: (name, durationMs) => {
        if (typeof window.__soloveiko?.onMeasure === 'function') window.__soloveiko.onMeasure(name, durationMs);
      },
      onPublished: (book) => db.putBook(book)
    });
    ui.importStatus.textContent = `${tr('Імпортовано: ')}${meta.title}`;
    await refreshLibrary();
    await updateStorageInfo();
    await ensurePersistence();
  } catch (error) {
    if (error?.name === 'AbortError') ui.importStatus.textContent = tr('Імпорт скасовано.');
    else {
      ui.importStatus.textContent = '';
      toast(error.message, true);
    }
  } finally {
    activeImport = null;
    ui.cancelImport.hidden = true;
  }
}

function bindFileDrop() {
  const overlay = document.createElement('div');
  overlay.className = 'drop-overlay';
  overlay.hidden = true;
  overlay.append(document.createElement('p'));
  overlay.firstChild.textContent = tr('Відпустіть, щоб додати книгу');
  document.body.append(overlay);
  const isFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files') && !document.querySelector('dialog[open]');
  window.addEventListener('dragover', (event) => {
    if (!isFiles(event)) return;
    event.preventDefault();
    overlay.hidden = false;
  });
  window.addEventListener('dragleave', (event) => { if (!event.relatedTarget) overlay.hidden = true; });
  window.addEventListener('drop', (event) => {
    if (!isFiles(event)) return;
    event.preventDefault();
    overlay.hidden = true;
    const files = [...event.dataTransfer.files];
    if (!ui.player.hidden) showLibrary();
    void importBooks(files);
  });
}

// Повзунки швидкості й таймера сну: значення поруч із підписом і заливка шкали.
function paintSlider(input, output, text) {
  const { value, min, max } = input;
  output.textContent = text;
  input.setAttribute('aria-valuetext', text);
  input.style.setProperty('--played', `${((value - min) / (max - min)) * 100}%`);
}
const paintRate = () => paintSlider(ui.rate, ui.rateValue, `${ui.rate.value}×`);
const paintSleep = () => paintSlider(ui.sleep, ui.sleepValue, ui.sleep.value === '0' ? tr('Вимк.') : `${ui.sleep.value}${tr(' хв')}`);

function resetSleep() {
  ui.sleep.value = '0';
  paintSleep();
}

function bindUi() {
  bindFileDrop();
  // Меню книги закривається натисканням будь-де поза ним.
  document.addEventListener('click', (event) => {
    for (const node of document.querySelectorAll('.menu[open]')) if (!node.contains(event.target)) node.open = false;
  });
  ui.fileInput.addEventListener('change', async () => {
    const files = [...ui.fileInput.files];
    ui.fileInput.value = '';
    await importBooks(files);
  });

  ui.cancelImport.addEventListener('click', () => {
    ui.cancelImport.disabled = true;
    activeImport?.abort();
  });

  ui.directBtn.addEventListener('click', async () => {
    const token = ++state.loadToken;
    try {
      if (window.showOpenFilePicker) {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: 'M4B', accept: { 'audio/mp4': ['.m4b'] } }]
        });
        if (token !== state.loadToken) return;
        if (!handle) return;
        if (handle.requestPermission) {
          const permission = await handle.requestPermission({ mode: 'read' });
          if (token !== state.loadToken) return;
          if (permission !== 'granted') throw new Error(tr('Доступ до файлу не надано'));
        }
        const file = await handle.getFile();
        if (token === state.loadToken) await playDirect(file, handle, { loadToken: token });
      } else {
        ui.directInput.click();
      }
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message, true);
    }
  });

  ui.directInput.addEventListener('change', async () => {
    const file = ui.directInput.files[0];
    ui.directInput.value = '';
    if (!file) return;
    try {
      await playDirect(file, null, { loadToken: ++state.loadToken });
    } catch (error) {
      toast(error.message, true);
    }
  });

  ui.back.addEventListener('click', showLibrary);
  ui.play.addEventListener('click', () => {
    if (player.paused) player.play().catch((error) => toast(error.message, true));
    else player.pause();
  });
  ui.back15.addEventListener('click', () => player.seekBy(-15));
  ui.fwd30.addEventListener('click', () => player.seekBy(30));
  ui.chapterPrev.addEventListener('click', () => goChapter(-1));
  ui.chapterNext.addEventListener('click', () => goChapter(1));
  ui.seek.addEventListener('input', () => {
    paintSeek();
    if (player.duration) player.seekTo((Number(ui.seek.value) / 100) * player.duration);
  });
  ui.rate.addEventListener('input', () => {
    paintRate();
    player.setRate(ui.rate.value);
  });
  ui.rate.addEventListener('change', () => {
    db.setSetting('rate', ui.rate.value).catch(() => {});
  });
  ui.sleep.addEventListener('input', paintSleep);
  ui.sleep.addEventListener('change', () => {
    const minutes = Number(ui.sleep.value);
    if (!minutes) {
      player.cancelSleepTimer();
      ui.sleepStatus.textContent = '';
      return;
    }
    player.startSleepTimer(minutes, () => {
      resetSleep();
      ui.sleepStatus.textContent = '';
      toast(tr('Таймер сну: відтворення зупинено'));
    });
  });
  ui.theme.addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await db.setSetting('theme', next);
  });
  ui.installBtn.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    ui.installBtn.hidden = true;
  });

  player.on('position', () => {
    if (!state.current || state.restoring) return;
    paintPosition();
    highlightChapter(player.chapterFiles ? player.segmentIndex : chapterAt(player.audio.currentTime, state.chapters));
    reader.refresh();
  });
  player.on('miss', () => toast(tr('Не вдалося перейти до фрагмента'), true));
  player.on('time', onTime);
  player.on('state', () => {
    ui.play.classList.toggle('playing', !player.paused);
    ui.play.setAttribute('aria-label', player.paused ? tr('Грати') : tr('Пауза'));
    document.querySelector('#cover-wave').classList.toggle('live', !player.paused);
    setPlaybackState(player.paused ? 'paused' : 'playing');
    if (player.paused) saveProgress(true).catch(() => {});
  });
  player.on('sleep', ({ remainingSec }) => {
    ui.sleepStatus.textContent = remainingSec ? `${tr('Залишилось ')}${fmt(remainingSec)}` : '';
  });
  player.on('ended', () => saveProgress(true).catch(() => {}));
  player.on('loaded', () => {
    ui.dur.textContent = fmt(player.duration);
    updatePosition({ duration: player.duration, position: player.currentTime, rate: player.rate });
  });
  player.on('error', () => toast(tr('Не вдалося відтворити файл'), true));

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    ui.installBtn.hidden = false;
  });
  window.addEventListener('pagehide', () => { saveProgress(true).catch(() => {}); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveProgress(true).catch(() => {});
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--c-bg').trim();
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.register('./sw.js');
    const updateToast = () => toast(tr('Доступне оновлення. Перезапустіть застосунок.'));
    if (registration.waiting && navigator.serviceWorker.controller) updateToast();
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          updateToast();
        }
      });
    });
  } catch (error) {
    console.warn('SW registration failed', error);
  }
}

async function init() {
  applyTheme(await db.getSetting('theme', 'dark'));
  const rate = await db.getSetting('rate', '1');
  ui.rate.value = rate;
  paintRate();
  player.setRate(ui.rate.value);
  bindUi();
  try {
    await reconcile();
  } catch (error) {
    toast(`${tr('Сховище недоступне: ')}${error.message}`, true);
  }
  await refreshLibrary().catch(() => {});
  await updateStorageInfo().catch(() => {});
  registerServiceWorker();
  if (new URLSearchParams(location.search).has('test')) {
    window.__soloveiko = { player, state, db, opfs, importFiles, hashFile };
  }
}

init();
