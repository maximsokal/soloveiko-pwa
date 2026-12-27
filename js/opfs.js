import {t as tr} from './locale.js';
const CHUNK = 4 * 1024 * 1024;
import { validateSync } from './sync.js';
import { hashFile } from './hash.js';
import { savedImages, verifyImage } from './illustrations.js';
import { OLD_STORE_NAME, OLD_OPFS_LOCK, OLD_BOOK_SCHEMA } from './rename.js';

// All Soloveiko PWA data lives under this OPFS root. GitHub Pages projects of
// the same user share one origin, so generic roots like "books" would collide.
export const APP_ROOT = 'soloveiko-pwa';
export const OPFS_LOCK = 'soloveiko-opfs';
const LEGACY_ROOTS = ['books', 'tmp'];

function reportMeasure(onMeasure, name, startedAt) {
  if (!onMeasure) return;
  try { onMeasure(name, performance.now() - startedAt); } catch { /* optional diagnostics */ }
}

function opfsRoot() {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error(tr('OPFS не підтримується цим браузером'));
  }
  return navigator.storage.getDirectory();
}

async function subdir(parent, name, create = false) {
  return parent.getDirectoryHandle(name, { create });
}

export async function appRoot(create = false) {
  return subdir(await opfsRoot(), APP_ROOT, create);
}

export async function booksRoot(create = false) {
  return subdir(await appRoot(create), 'books', create);
}

async function tmpRoot(create = false) {
  return subdir(await appRoot(create), 'tmp', create);
}

async function getPath(parts, create = false) {
  let dir = await appRoot(create);
  for (const part of parts) dir = await subdir(dir, part, create);
  return dir;
}

async function readJson(dir, name) {
  const handle = await dir.getFileHandle(name);
  const file = await handle.getFile();
  return JSON.parse(await file.text());
}

async function writeJson(dir, name, value) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(value));
  await writable.close();
}

async function isEmpty(dir) {
  for await (const _ of dir.entries()) return false;
  return true;
}

// Every mutation must run under a cross-window lock. Best-effort startup work
// can request ifAvailable and skip when another window owns the lock.
export async function withLock(name, callback, { ifAvailable = false, signal } = {}) {
  if (!navigator.locks || !navigator.locks.request) {
    if (ifAvailable) return undefined;
    throw new Error(tr('Web Locks API потрібен для безпечної зміни сховища'));
  }
  let ran = false;
  let result;
  const options = signal ? { signal } : { ifAvailable };
  await navigator.locks.request(name, options, async (lock) => {
    if (ifAvailable && !lock) return;
    signal?.throwIfAborted();
    ran = true;
    result = await callback(lock);
  });
  return ran ? result : undefined;
}

async function hashFileHandle(fileHandle, { signal } = {}) {
  return hashFile(await fileHandle.getFile(), { signal });
}

// Writes a File to OPFS in fixed-size chunks. onChunk receives each chunk so the
// caller can update an incremental hash without holding the whole file in memory.
export async function writeChunked(fileHandle, file, { onChunk, onProgress, signal } = {}) {
  const writable = await fileHandle.createWritable();
  try {
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      if (signal && signal.aborted) throw new DOMException(tr('Імпорт скасовано'), 'AbortError');
      const end = Math.min(offset + CHUNK, file.size);
      const buffer = await file.slice(offset, end).arrayBuffer();
      if (onChunk) onChunk(new Uint8Array(buffer));
      await writable.write(buffer);
      if (onProgress) onProgress(end, file.size);
    }
    signal?.throwIfAborted();
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch { /* already closed */ }
    throw error;
  }
}

async function copyFile(sourceHandle, targetHandle, { signal } = {}) {
  const file = await sourceHandle.getFile();
  await writeChunked(targetHandle, file, { signal });
}

export async function readBookFile(bookId, revision, name = 'audio.m4b') {
  const dir = await getPath(['books', bookId, revision]);
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

export async function readChapterFiles(bookId, revision, audioFiles) {
  if (!Array.isArray(audioFiles) || !audioFiles.length) throw new Error(tr('Некоректний список аудіо глав'));
  const dir = await getPath(['books', bookId, revision]);
  const result = [];
  for (const item of audioFiles) {
    if (!item || typeof item.name !== 'string' || !/^\d{4,}\.mp3$/.test(item.name)) {
      throw new Error(tr('Некоректний шлях до аудіо глави'));
    }
    result.push(await (await dir.getFileHandle(item.name)).getFile());
  }
  return result;
}

async function optionalHandle(open) {
  try {
    return await open();
  } catch (error) {
    if (error?.name === 'NotFoundError') return null;
    throw error;
  }
}

async function readCompletion(dir) {
  const handle = await optionalHandle(() => dir.getFileHandle('complete.json'));
  if (!handle) return null;
  const file = await handle.getFile();
  const meta = JSON.parse(await file.text());
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error(tr('Пошкоджені метадані ревізії (complete.json)'));
  }
  return meta;
}

export async function getRevisionMeta(bookId, revision) {
  const dir = await optionalHandle(() => getPath(['books', bookId, revision]));
  return dir ? readCompletion(dir) : null;
}

async function openEmptyRevision(bookDir, revision) {
  const existing = await optionalHandle(() => bookDir.getDirectoryHandle(revision));
  if (!existing) return subdir(bookDir, revision, true);
  if (await isEmpty(existing)) return existing;
  throw new Error(tr('Ревізія потребує відновлення: наявні файли залишено без змін'));
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
}

async function matchesSavedSidecar(dir, incoming, existing, meta) {
  if (!incoming) return true;
  const handle = await optionalHandle(() => dir.getFileHandle('book.json'));
  if (!handle) return false;
  const saved = JSON.parse(await (await handle.getFile()).text());
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return false;
  if (existing.syncDigest || meta.syncDigest || Object.hasOwn(saved, 'sync')) {
    if (!meta.syncDigest || meta.syncDigest !== existing.syncDigest || await validateSync(saved) !== meta.syncDigest) return false;
  }
  const details = (meta) => [
    meta.partial ?? false, meta.soundtrack_included ?? false,
    meta.sound_credits_schema ?? null, meta.sound_credits ?? [], meta.selection ?? null,
  ];
  return JSON.stringify(sortedJson(details(saved))) === JSON.stringify(sortedJson(details(incoming)));
}

export function chapterSignature(chapters) {
  return (chapters || [])
    .map((chapter) => [
      chapter.chapterId,
      chapter.title,
      chapter.startSec ?? chapter.start,
      chapter.endSec ?? chapter.end
    ].join('|'))
    .join('\n');
}

function schemaName(schema) {
  return schema === OLD_BOOK_SCHEMA ? 'soloveiko.audiobook.v1' : schema || '';
}

// Identity is audio content AND the metadata that maps it to the listener:
// same audio with different chapters is a different revision, not a duplicate.
export function sameRevisionIdentity(existing, identity) {
  if (!identity) return true;
  return (existing.title || '') === (identity.title || '')
    && (existing.author || '') === (identity.author || '')
    && schemaName(existing.schema) === schemaName(identity.schema)
    && (existing.revision || '') === (identity.revision || '')
    && (existing.sourceMetadataSha256 || null) === (identity.sourceMetadataSha256 || null)
    && Number(existing.durationSec || 0) === Number(identity.durationSec || 0)
    && chapterSignature(existing.chapters) === chapterSignature(identity.chapters);
}

async function ensureSpace(bytes) {
  if (!navigator.storage || !navigator.storage.estimate) return;
  const estimate = await navigator.storage.estimate();
  const free = (estimate.quota || 0) - (estimate.usage || 0);
  if (estimate.quota && free < bytes * 1.1) {
    throw new Error(`${tr('Недостатньо місця: потрібно ')}${Math.ceil((bytes * 1.1) / 1024 / 1024)}${tr(' МБ, вільно ')}${Math.floor(free / 1024 / 1024)}${tr(' МБ')}`);
  }
}

export async function readIllustration(bookId, revision, resource) {
  const file = await readBookFile(bookId, revision, resource.name);
  await verifyImage(file, resource);
  return file.slice(0, file.size, resource.mime);
}

async function writeImages(dir, images, signal, onProgress, audioBytes, only = null) {
  if (!images) return {};
  let done = audioBytes;
  for await (const { resource, blob } of images.openImages(signal, only)) {
    const handle = await dir.getFileHandle(resource.name, { create: true });
    await writeChunked(handle, blob, {
      signal, onProgress: bytes => onProgress?.(done + bytes, audioBytes + images.total)
    });
    await verifyImage(await handle.getFile(), resource, signal);
    done += resource.bytes;
  }
  return { illustrationDigest: images.digest, imageFiles: images.imageFiles };
}

async function repairImages(dir, meta, images, signal) {
  if (!images && !meta.illustrationDigest && !meta.sourceMetadataSha256) return;
  const handle = await optionalHandle(() => dir.getFileHandle('book.json'));
  if (!handle && !images && !meta.illustrationDigest) return;
  const raw = JSON.parse(await (await handle.getFile()).text());
  const saved = await savedImages(raw, meta);
  if (images?.digest !== saved?.digest) throw new Error(tr('Пошкоджено метадані ілюстрацій'));
  if (!images) return;

  // Validate the entire incoming set before changing a single damaged file.
  const damaged = new Set();
  let bytes = 0, largest = 0;
  for await (const { resource } of images.openImages(signal)) {
    try {
      const file = await (await dir.getFileHandle(resource.name)).getFile();
      await verifyImage(file, resource, signal);
    } catch (error) {
      signal?.throwIfAborted();
      damaged.add(resource.name);
      bytes += resource.bytes;
      largest = Math.max(largest, resource.bytes);
    }
  }
  if (damaged.size) {
    await ensureSpace(bytes + largest);
    await writeImages(dir, images, signal, null, 0, damaged);
  }
}

async function imagesDegraded(dir, meta) {
  if (!meta.illustrationDigest) return false;
  try {
    if (!Array.isArray(meta.imageFiles) || !meta.imageFiles.length || meta.imageFiles.length > 1000) return true;
    for (const row of meta.imageFiles) {
      if ((await (await dir.getFileHandle(row.name)).getFile()).size !== row.size) return true;
    }
  } catch { return true; }
  return false;
}

// Publishes one revision by streaming straight into its final directory.
// complete.json is written last, so a crash leaves an incomplete directory that
// is never shown. Startup only cleans scratch storage; existing revision files are preserved.
export async function publishBook({
  images, bookId, revision, audioFile, bookJson, meta, identity,
  trustedSha256, precomputedSha256, onChunk, onProgress, onPublished, onMeasure, signal
}) {
  return withLock(OPFS_LOCK, async () => {
    let existing = await getRevisionMeta(bookId, revision);
    if (existing) {
      if (existing.audioKind !== 'chapters' && precomputedSha256
        && (!existing.sha256 || existing.sha256 === precomputedSha256)
        && sameRevisionIdentity(existing, identity)) {
        const revisionDir = await getPath(['books', bookId, revision]);
        const handle = await optionalHandle(() => revisionDir.getFileHandle('audio.m4b'));
        const savedAudio = handle ? await handle.getFile() : null;
        const sidecar = await matchesSavedSidecar(revisionDir, bookJson, existing, meta);
        if (!sidecar || !savedAudio || savedAudio.size !== audioFile.size
          || await hashFile(savedAudio, { signal }) !== precomputedSha256) {
          throw new Error(tr('Ревізія потребує відновлення: аудіо або метадані відсутні чи пошкоджені'));
        }
        await repairImages(revisionDir, existing, images, signal);
        if (!existing.sha256) {
          existing = { ...existing, sha256: precomputedSha256 };
          await writeJson(revisionDir, 'complete.json', existing);
        }
        const reused = { ...existing, reused: true };
        if (onPublished) await onPublished(reused);
        return reused;
      }
      throw new Error(`${tr('Ревизія ')}${revision}${tr(' вже імпортована з іншим вмістом')}`);
    }

    await ensureSpace(audioFile.size + (images?.total || 0));
    const bookDir = await getPath(['books', bookId], true);
    const revDir = await openEmptyRevision(bookDir, revision);
    let completeWritten = false;
    try {
      const hash = globalThis.sha256.create();
      const audioHandle = await revDir.getFileHandle('audio.m4b', { create: true });
      const writeStartedAt = performance.now();
      await writeChunked(audioHandle, audioFile, {
        onChunk: (chunk) => { hash.update(chunk); if (onChunk) onChunk(chunk); },
        onProgress: images ? done => onProgress?.(done, audioFile.size + images.total) : onProgress,
        signal
      });
      reportMeasure(onMeasure, 'audioWriteMs', writeStartedAt);
      if (bookJson) await writeJson(revDir, 'book.json', bookJson);

      const written = await audioHandle.getFile();
      if (written.size !== audioFile.size) throw new Error(tr('Розмір записаного файлу не збігається з джерелом'));
      const writeSha = hash.hex();
      if (precomputedSha256 && writeSha !== precomputedSha256) {
        throw new Error(tr('Файл змінився під час імпорту'));
      }
      const readbackStartedAt = performance.now();
      const readSha = await hashFileHandle(audioHandle, { signal });
      reportMeasure(onMeasure, 'readbackHashMs', readbackStartedAt);
      if (readSha !== writeSha) throw new Error(tr('Контрольна сума не збігається після запису'));
      if (trustedSha256 && readSha !== trustedSha256) throw new Error(tr('Контрольна сума не збігається з наданою Audiobook Maker'));

      const assets = await writeImages(revDir, images, signal, onProgress, audioFile.size);
      const complete = { ...meta, ...assets, sha256: readSha };
      signal?.throwIfAborted();
      await writeJson(revDir, 'complete.json', complete);
      completeWritten = true;
      if (onPublished) await onPublished(complete);
      return complete;
    } catch (error) {
      if (!completeWritten) {
        await bookDir.removeEntry(revision, { recursive: true }).catch(() => {});
        if (await isEmpty(bookDir).catch(() => false)) {
          const books = await booksRoot().catch(() => null);
          if (books) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
        }
      }
      throw error;
    }
  }, { signal });
}

export async function publishChapterBook({
  images, bookId, revision, chapterFiles, bookJson, meta, identity,
  onProgress, onPublished, onMeasure, signal
}) {
  return withLock(OPFS_LOCK, async () => {
    const existing = await getRevisionMeta(bookId, revision);
    if (existing) {
      const expected = chapterFiles.map((item) => ({
        name: item.name, size: item.file.size, sha256: item.sha256
      }));
      if (existing.audioKind === 'chapters'
        && sameRevisionIdentity(existing, identity)
        && JSON.stringify(existing.audioFiles) === JSON.stringify(expected)) {
        const revisionDir = await getPath(['books', bookId, revision]);
        let matches = true;
        for (const item of expected) {
          const handle = await revisionDir.getFileHandle(item.name).catch(() => null);
          if (!handle) { matches = false; break; }
          const file = await handle.getFile();
          if (file.size !== item.size || await hashFile(file, { signal }) !== item.sha256) {
            matches = false;
            break;
          }
        }
        if (matches && await matchesSavedSidecar(revisionDir, bookJson, existing, meta)) {
          await repairImages(revisionDir, existing, images, signal);
          const reused = { ...existing, reused: true };
          if (onPublished) await onPublished(reused);
          return reused;
        }
      }
      throw new Error(`${tr('Ревізія ')}${revision}${tr(' вже імпортована з іншим вмістом')}`);
    }

    const totalBytes = chapterFiles.reduce((sum, item) => sum + item.file.size, 0);
    await ensureSpace(totalBytes + (images?.total || 0));
    const bookDir = await getPath(['books', bookId], true);
    const revDir = await openEmptyRevision(bookDir, revision);
    let completeWritten = false;
    let progressBytes = 0;
    try {
      const audioFiles = [];
      for (const item of chapterFiles) {
        if (signal?.aborted) throw new DOMException(tr('Імпорт скасовано'), 'AbortError');
        const writeDigest = globalThis.sha256.create();
        const handle = await revDir.getFileHandle(item.name, { create: true });
        const writeStartedAt = performance.now();
        await writeChunked(handle, item.file, {
          signal,
          onChunk: (chunk) => writeDigest.update(chunk),
          onProgress: (done) => {
            if (onProgress) onProgress(progressBytes + done, totalBytes + (images?.total || 0));
          }
        });
        reportMeasure(onMeasure, 'chapterWriteMs', writeStartedAt);
        const written = await handle.getFile();
        const writeSha = writeDigest.hex();
        if (written.size !== item.file.size || writeSha !== item.sha256) {
          throw new Error(`${tr('Глава ')}${item.name}${tr(' змінилася під час імпорту')}`);
        }
        const readbackStartedAt = performance.now();
        const readSha = await hashFile(written, { signal });
        reportMeasure(onMeasure, 'chapterReadbackHashMs', readbackStartedAt);
        if (readSha !== writeSha) throw new Error(`${tr('Глава ')}${item.name}${tr(' не пройшла перевірку після запису')}`);
        audioFiles.push({ name: item.name, size: written.size, sha256: readSha });
        progressBytes += item.file.size;
      }
      if (bookJson) await writeJson(revDir, 'book.json', bookJson);
      const assets = await writeImages(revDir, images, signal, onProgress, totalBytes);
      const complete = {
        ...meta, ...assets,
        audioKind: 'chapters',
        audioFiles,
        size: totalBytes,
        complete: true
      };
      signal?.throwIfAborted();
      await writeJson(revDir, 'complete.json', complete);
      completeWritten = true;
      if (onPublished) await onPublished(complete);
      return complete;
    } catch (error) {
      if (!completeWritten) {
        await bookDir.removeEntry(revision, { recursive: true }).catch(() => {});
        if (await isEmpty(bookDir).catch(() => false)) {
          const books = await booksRoot().catch(() => null);
          if (books) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
        }
      }
      throw error;
    }
  }, { signal });
}

async function hasRequiredAudio(dir, meta) {
  if (meta.complete !== true) return false;
  if (meta.sourceMetadataSha256 && !await optionalHandle(() => dir.getFileHandle('book.json'))) return false;
  const expected = meta.audioKind === 'chapters' ? meta.audioFiles : [{ name: 'audio.m4b', size: meta.size }];
  if (!Array.isArray(expected) || !expected.length) return false;
  for (const item of expected) {
    if (!item || typeof item.name !== 'string'
      || (meta.audioKind === 'chapters' && !/^\d{4,}\.mp3$/.test(item.name))) return false;
    const handle = await optionalHandle(() => dir.getFileHandle(item.name));
    if (!handle) return false;
    const file = await handle.getFile();
    if (file.size <= 0 || (item.size != null && file.size !== item.size)) return false;
  }
  return true;
}

export async function listCompleteBooks() {
  const booksDir = await optionalHandle(() => booksRoot());
  if (!booksDir) return [];
  const result = [];
  for await (const [bookId, bookHandle] of booksDir.entries()) {
    if (bookHandle.kind !== 'directory') continue;
    for await (const [revision, revHandle] of bookHandle.entries()) {
      if (revHandle.kind !== 'directory') continue;
      const meta = await readCompletion(revHandle);
      if (meta && await hasRequiredAudio(revHandle, meta)) {
        const entry = { ...meta, bookId, revision, complete: true };
        if (await imagesDegraded(revHandle, meta)) entry.imagesDegraded = true;
        result.push(entry);
      }
    }
  }
  return result;
}

async function cleanupIncompleteUnlocked() {
  // No marker does not prove a final revision directory is disposable.
  // Only temporary storage and files owned by a failed in-flight write are cleaned.
  const tmp = await tmpRoot().catch(() => null);
  if (tmp) {
    for await (const [name] of tmp.entries()) {
      await tmp.removeEntry(name, { recursive: true }).catch(() => {});
    }
  }
}

// Startup repair keeps the OPFS snapshot and IndexedDB catalog in one lock
// window. If another tab is publishing, it skips instead of reconciling a stale
// snapshot or deleting the active target.
export async function reconcileCatalog(reconcile) {
  if (typeof reconcile !== 'function') throw new TypeError(tr('reconcile має бути функцією'));
  return withLock(OPFS_LOCK, async () => {
    const complete = await listCompleteBooks();
    const result = await reconcile(complete);
    await cleanupIncompleteUnlocked();
    return result;
  }, { ifAvailable: true });
}

// Standalone startup cleanup also skips while another window owns the lock.
export async function cleanupIncomplete() {
  return withLock(OPFS_LOCK, cleanupIncompleteUnlocked, { ifAvailable: true });
}

async function sameLegacySidecar(sourceDir, targetDir, signal) {
  const source = await sourceDir.getFileHandle('book.json').catch(() => null);
  const target = await targetDir.getFileHandle('book.json').catch(() => null);
  if (Boolean(source) !== Boolean(target)) return false;
  if (!source) return true;
  const [sourceFile, targetFile] = await Promise.all([source.getFile(), target.getFile()]);
  if (sourceFile.size !== targetFile.size) return false;
  const [sourceSha, targetSha] = await Promise.all([
    hashFileHandle(source, { signal }),
    hashFileHandle(target, { signal })
  ]);
  return sourceSha === targetSha;
}

function isValidLegacyComplete(meta, bookId, revision, audioSize) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (meta.complete !== true || meta.bookId !== bookId || meta.revision !== revision) return false;
  if (typeof meta.title !== 'string' || !Array.isArray(meta.chapters)) return false;
  if (meta.author != null && typeof meta.author !== 'string') return false;
  if (meta.schema != null && typeof meta.schema !== 'string') return false;
  if (!Number.isSafeInteger(meta.size) || meta.size !== audioSize) return false;
  if (!Number.isFinite(meta.durationSec) || meta.durationSec <= 0) return false;
  const isSha256 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
  if (meta.sha256 != null && !isSha256(meta.sha256)) return false;
  if (meta.sourceMetadataSha256 != null && !isSha256(meta.sourceMetadataSha256)) return false;
  return meta.chapters.every((chapter) => {
    if (!chapter || typeof chapter !== 'object' || Array.isArray(chapter)) return false;
    if (typeof chapter.title !== 'string') return false;
    if (chapter.chapterId != null && typeof chapter.chapterId !== 'string') return false;
    if (chapter.id != null && typeof chapter.id !== 'string') return false;
    const startSec = chapter.startSec ?? chapter.start;
    const endSec = chapter.endSec ?? chapter.end;
    return Number.isFinite(startSec)
      && Number.isFinite(endSec)
      && startSec >= 0
      && endSec > startSec
      && endSec <= meta.durationSec;
  });
}

async function moveFile(source, name, targetDir) {
  const handle = await source.getFileHandle(name);
  await targetDir.removeEntry(name).catch(() => {});
  if (typeof handle.move === 'function') {
    try {
      await handle.move(targetDir, name);
      return;
    } catch { /* this browser cannot move here: copy instead */ }
  }
  const target = await targetDir.getFileHandle(name, { create: true });
  await copyFile(handle, target);
  if ((await target.getFile()).size !== (await handle.getFile()).size) {
    throw new Error(`${name}${tr(': копія неповна')}`);
  }
  await source.removeEntry(name);
}

async function moveRevision(source, target) {
  const names = [];
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === 'file') names.push(name);
  }
  const marker = await optionalHandle(() => target.getFileHandle('complete.json'));
  if (marker && (await marker.getFile()).size) {
    // Only an identical marker left behind by an interrupted copy may be dropped.
    const text = async (handle) => (await handle.getFile()).text();
    if (names.join() !== 'complete.json'
      || await text(await source.getFileHandle('complete.json')) !== await text(marker)) {
      throw new Error(tr('вже існує інша копія'));
    }
    await source.removeEntry('complete.json');
    return;
  }
  // complete.json goes last, so an interrupted run is resumed on the next start.
  names.sort((a, b) => (a === 'complete.json') - (b === 'complete.json'));
  for (const name of names) await moveFile(source, name, target);
}

// Moves the books saved under the old product name into APP_ROOT. Returns
// undefined when another window holds either lock.
export async function migrateRenamedRoot({ onStatus } = {}) {
  const run = async () => {
    const root = await opfsRoot();
    const old = await optionalHandle(() => root.getDirectoryHandle(OLD_STORE_NAME));
    const conflicts = [];
    if (!old) return { conflicts };
    onStatus?.(tr('Міграція сховища…'));
    const oldBooks = await optionalHandle(() => old.getDirectoryHandle('books'));
    if (oldBooks) {
      for await (const [bookId, bookHandle] of oldBooks.entries()) {
        if (bookHandle.kind !== 'directory') continue;
        for await (const [revision, revHandle] of bookHandle.entries()) {
          if (revHandle.kind !== 'directory') continue;
          try {
            await moveRevision(revHandle, await getPath(['books', bookId, revision], true));
            await bookHandle.removeEntry(revision);
          } catch (error) {
            conflicts.push(`${bookId}/${revision}: ${error.message}`);
          }
        }
        if (await isEmpty(bookHandle)) await oldBooks.removeEntry(bookId);
      }
      if (await isEmpty(oldBooks)) await old.removeEntry('books');
    }
    await old.removeEntry('tmp', { recursive: true }).catch(() => {});
    if (await isEmpty(old)) await root.removeEntry(OLD_STORE_NAME);
    return { conflicts };
  };
  return withLock(OPFS_LOCK, () => withLock(OLD_OPFS_LOCK, run, { ifAvailable: true }), { ifAvailable: true });
}

// BOOK-PWA.0 stored books directly under the origin OPFS root. Migrate them
// once, copying file by file and writing complete.json last. A legacy revision
// is deleted only after its audio, metadata, and sidecar have been verified;
// conflicts and incomplete legacy revisions stay untouched.
export async function migrateLegacyRoot({ onStatus, signal } = {}) {
  return withLock(OPFS_LOCK, async () => {
    const root = await opfsRoot();
    const legacyBooks = await root.getDirectoryHandle(LEGACY_ROOTS[0]).catch(() => null);
    if (!legacyBooks) return { migrated: 0, conflicts: [] };
    if (onStatus) onStatus(tr('Міграція сховища…'));
    const books = await booksRoot(true);
    let migrated = 0;
    const conflicts = [];
    for await (const [bookId, bookHandle] of legacyBooks.entries()) {
      if (bookHandle.kind !== 'directory') continue;
      for await (const [revision, revHandle] of bookHandle.entries()) {
        if (revHandle.kind !== 'directory') continue;
        let complete;
        try {
          complete = await readJson(revHandle, 'complete.json');
        } catch {
          continue; // incomplete legacy import: leave it, cleanup never touches legacy
        }
        try {
          const existing = await getRevisionMeta(bookId, revision);
          const legacyAudio = await revHandle.getFileHandle('audio.m4b').catch(() => null);
          if (!legacyAudio) {
            conflicts.push(`${bookId}/${revision}: legacy audio is missing`);
            continue;
          }
          const legacyAudioFile = await legacyAudio.getFile();
          if (!isValidLegacyComplete(complete, bookId, revision, legacyAudioFile.size)) {
            conflicts.push(`${bookId}/${revision}: legacy completion metadata is invalid`);
            continue;
          }
          const sourceSha = await hashFileHandle(legacyAudio, { signal });
          if (complete.sha256 && complete.sha256.toLowerCase() !== sourceSha) {
            conflicts.push(`${bookId}/${revision}: legacy audio does not match its saved hash`);
            continue;
          }
          if (existing) {
            const targetRev = await getPath(['books', bookId, revision]);
            const targetAudio = await targetRev.getFileHandle('audio.m4b').catch(() => null);
            const targetAudioFile = targetAudio ? await targetAudio.getFile() : null;
            const targetSha = targetAudio ? await hashFileHandle(targetAudio, { signal }) : null;
            const targetMetaValid = Boolean(targetAudioFile)
              && isValidLegacyComplete(existing, bookId, revision, targetAudioFile.size);
            const identityMatches = sameRevisionIdentity(existing, complete);
            const sidecarMatches = await sameLegacySidecar(revHandle, targetRev, signal);
            const sourceStillMatches = await hashFileHandle(legacyAudio, { signal }) === sourceSha;
            if (targetMetaValid
              && targetSha === sourceSha
              && (!existing.sha256 || existing.sha256.toLowerCase() === targetSha)
              && identityMatches
              && sidecarMatches
              && sourceStillMatches) {
              if (!existing.sha256) {
                await writeJson(targetRev, 'complete.json', { ...existing, sha256: targetSha });
              }
              await bookHandle.removeEntry(revision, { recursive: true });
            } else {
              conflicts.push(`${bookId}/${revision}`);
            }
            continue;
          }
          const targetBook = await subdir(books, bookId, true);
          const targetRev = await openEmptyRevision(targetBook, revision);
          let published = false;
          try {
            for await (const [name, handle] of revHandle.entries()) {
              if (name === 'complete.json' || handle.kind !== 'file') continue;
              await copyFile(handle, await targetRev.getFileHandle(name, { create: true }), { signal });
            }
            const copiedAudio = await targetRev.getFileHandle('audio.m4b').catch(() => null);
            if (!copiedAudio) throw new Error(tr('аудіо не скопійовано'));
            const copiedSha = await hashFileHandle(copiedAudio, { signal });
            if (copiedSha !== sourceSha) throw new Error(tr('хеш не збігається після копіювання'));
            if (await hashFileHandle(legacyAudio, { signal }) !== sourceSha) {
              throw new Error(tr('старе аудіо змінилося під час міграції'));
            }
            if (!await sameLegacySidecar(revHandle, targetRev, signal)) {
              throw new Error(tr('book.json не збігається після копіювання'));
            }
            await writeJson(targetRev, 'complete.json', { ...complete, sha256: sourceSha });
            published = true;
            await bookHandle.removeEntry(revision, { recursive: true });
            migrated += 1;
          } catch (error) {
            if (!published) await targetBook.removeEntry(revision, { recursive: true }).catch(() => {});
            conflicts.push(`${bookId}/${revision}: ${error.message}`);
          }
        } catch (error) {
          conflicts.push(`${bookId}/${revision}: ${error.message}`);
        }
      }
      if (await isEmpty(bookHandle)) await legacyBooks.removeEntry(bookId, { recursive: true }).catch(() => {});
    }
    if (await isEmpty(legacyBooks)) await root.removeEntry(LEGACY_ROOTS[0]).catch(() => {});
    // Legacy tmp is intentionally left alone: an old-version window may still
    // be writing to it and has no Web Lock to coordinate with.
    return { migrated, conflicts };
  }, { ifAvailable: true });
}

async function removeBookDirectories(bookId, revisions, onRemoved) {
  return withLock(OPFS_LOCK, async () => {
    const books = await booksRoot();
    const bookDir = await books.getDirectoryHandle(bookId).catch(() => null);
    const removed = [];
    if (bookDir) {
      const wanted = revisions ? new Set(revisions) : null;
      for await (const [name, handle] of bookDir.entries()) {
        if (handle.kind !== 'directory' || (wanted && !wanted.has(name))) continue;
        await bookDir.removeEntry(name, { recursive: true });
        removed.push(name);
      }
    }
    const remaining = [];
    if (bookDir) {
      for await (const [name, handle] of bookDir.entries()) {
        if (handle.kind === 'directory') remaining.push(name);
      }
      if (await isEmpty(bookDir)) await books.removeEntry(bookId, { recursive: true }).catch(() => {});
    }
    if (onRemoved) await onRemoved({ removed, remaining });
    return remaining;
  });
}

export async function removeBook(bookId, revision, { onRemoved } = {}) {
  return removeBookDirectories(bookId, [revision], onRemoved);
}

export async function removeAllBookRevisions(bookId, { onRemoved } = {}) {
  return removeBookDirectories(bookId, null, onRemoved);
}
