import {t as tr} from './locale.js';
import { OLD_STORE_NAME } from './rename.js';

const DB_NAME = 'soloveiko-pwa';
const IMPORTED_FLAG = 'renamedStoreImported';
const DB_VERSION = 2;
let dbPromise = null;

export function openDb() {
  if (!dbPromise) {
    let abandoned = false;
    const attempt = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('bookmarks')) {
          db.createObjectStore('bookmarks', { keyPath:'id' }).createIndex('byBook','bookId');
        }
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('progress')) {
          const store = db.createObjectStore('progress', { keyPath: 'key' });
          store.createIndex('byBook', 'bookId');
        }
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles', { keyPath: 'bookId' });
      };
      request.onsuccess = () => {
        const db = request.result;
        if (abandoned) { db.close(); return; }
        const clear = () => { if (dbPromise === attempt) dbPromise = null; };
        db.onversionchange = () => { clear(); db.close(); };
        db.onclose = clear;
        // A failed import leaves the old database in place and is retried next start.
        importRenamedDb(db).catch((error) => console.warn('Old library was not imported', error))
          .then(() => resolve(db));
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        abandoned = true;
        reject(new Error(tr('Закрийте інші вкладки Soloveiko, щоб відкрити сховище')));
      };
    });
    dbPromise = attempt;
    attempt.catch(() => { if (dbPromise === attempt) dbPromise = null; });
  }
  return dbPromise;
}

function openIfExists(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let missing = false;
    request.onupgradeneeded = () => { missing = true; request.transaction.abort(); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = (event) => {
      if (!missing) return reject(request.error);
      event.preventDefault();
      resolve(null);
    };
  });
}

function settled(transaction, result) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(result?.());
    transaction.onabort = () => reject(transaction.error);
  });
}

// Copies the library saved under the old name. A record that already exists wins,
// and the flag stops a delayed delete from bringing back books removed since.
async function importRenamedDb(db) {
  const old = await openIfExists(OLD_STORE_NAME);
  if (!old) return;
  try {
    const check = db.transaction('settings');
    const flag = check.objectStore('settings').get(IMPORTED_FLAG);
    if (!await settled(check, () => flag.result)) {
      const names = [...db.objectStoreNames].filter((name) => old.objectStoreNames.contains(name));
      let rows = [];
      if (names.length) {
        const read = old.transaction(names);
        const requests = names.map((name) => [name, read.objectStore(name).getAll()]);
        rows = await settled(read, () => requests.map(([name, all]) => [name, all.result]));
      }
      const write = db.transaction([...db.objectStoreNames], 'readwrite');
      for (const [name, records] of rows) {
        for (const record of records) {
          const added = write.objectStore(name).add(record);
          added.onerror = (event) => {
            if (added.error?.name !== 'ConstraintError') return;
            event.preventDefault();
            event.stopPropagation();
          };
        }
      }
      write.objectStore('settings').put({ key: IMPORTED_FLAG, value: true });
      await settled(write);
    }
  } finally {
    old.close();
  }
  indexedDB.deleteDatabase(OLD_STORE_NAME);
}

async function request(storeName, mode, fn, relatedStores = []) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName, ...relatedStores], mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = fn(store);
    } catch (error) {
      tx.abort();
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result && typeof result === 'object' && '__value' in result ? result.__value : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error(tr('Транзакція скасована')));
  });
}

function wrap(requestObject) {
  const holder = { __value: undefined };
  requestObject.onsuccess = () => { holder.__value = requestObject.result; };
  return holder;
}

export function bookKey(bookId, revision) {
  return `${bookId}:${revision}`;
}

export function putBook(book) {
  return request('books', 'readwrite', (store) => store.put({ ...book, key: bookKey(book.bookId, book.revision) }));
}

export function getBook(bookId, revision) {
  return request('books', 'readonly', (store) => wrap(store.get(bookKey(bookId, revision))));
}

export function listBooks() {
  return request('books', 'readonly', (store) => wrap(store.getAll()));
}

export function deleteBook(bookId, revision) {
  return request('books', 'readwrite', (store) => store.delete(bookKey(bookId, revision)));
}

export function putProgress(progress) {
  const record = { ...progress, key: `${progress.bookId}:${progress.revision}:${progress.chapterId}` };
  return request('progress', 'readwrite', (store) => {
    // Read and write in one transaction shared with catalog deletion.
    const book = store.transaction.objectStore('books').get(bookKey(record.bookId, record.revision));
    book.onsuccess = () => {
      if (!book.result?.complete) return;
      const previous = store.get(record.key);
      previous.onsuccess = () => {
        if (!previous.result || (record.updatedAt || 0) >= (previous.result.updatedAt || 0)) {
          store.put(record);
        }
      };
    };
  }, ['books']);
}

export function getProgress(bookId, revision, chapterId) {
  return request('progress', 'readonly', (store) => wrap(store.get(`${bookId}:${revision}:${chapterId}`)));
}

export function listProgressForBook(bookId) {
  return request('progress', 'readonly', (store) => wrap(store.index('byBook').getAll(bookId)));
}

export function deleteProgressForRevision(bookId, revision) {
  return request('progress', 'readwrite', (store) => {
    const index = store.index('byBook');
    const cursorRequest = index.openCursor(bookId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      if (cursor.value.revision === revision) cursor.delete();
      cursor.continue();
    };
  });
}

export function deleteProgressForBook(bookId) {
  return request('progress', 'readwrite', (store) => {
    const index = store.index('byBook');
    const cursorRequest = index.openCursor(bookId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
  });
}

export function getSetting(key, fallback = null) {
  return request('settings', 'readonly', (store) => wrap(store.get(key))).then((row) => (row ? row.value : fallback));
}

export function setSetting(key, value) {
  return request('settings', 'readwrite', (store) => store.put({ key, value }));
}

export function putHandle(bookId, handle) {
  return request('handles', 'readwrite', (store) => store.put({ bookId, handle }));
}

export function getHandle(bookId) {
  return request('handles', 'readonly', (store) => wrap(store.get(bookId)));
}

export function deleteHandle(bookId) {
  return request('handles', 'readwrite', (store) => store.delete(bookId));
}

// Reconciles the OPFS book directories with the IndexedDB catalog.
// completeBooks: metadata read from every complete.json (see opfs.listCompleteBooks).
export async function reconcileOpfs(completeBooks) {
  const all = await listBooks();
  const catalog = all.filter((book) => !book.direct);
  const byKey = new Map(catalog.map((book) => [book.key, book]));
  const completeKeys = new Set(completeBooks.map((book) => bookKey(book.bookId, book.revision)));
  const added = [];
  const incomplete = [];
  for (const book of completeBooks) {
    const key = bookKey(book.bookId, book.revision);
    const previous = byKey.get(key);
    if (!previous || Object.entries(book).some(([field, value]) => JSON.stringify(previous[field]) !== JSON.stringify(value))) {
      await putBook({ ...book, complete: true });
      if (!previous) added.push(key);
    }
  }
  for (const book of catalog) {
    if (book.complete && !completeKeys.has(book.key)) {
      await putBook({ ...book, complete: false });
      incomplete.push(book.key);
    }
  }
  return { added, incomplete };
}

export function listMarks(bookId) {
  return request('bookmarks','readonly', store => wrap(store.index('byBook').getAll(bookId)));
}

// Bind edits to the currently open catalog row, not the anchor's old revision.
export function changeMark(book, mark, action) {
  return request('bookmarks','readwrite', store => {
    const row = store.transaction.objectStore('books').get(bookKey(book.bookId,book.revision));
    row.onsuccess = () => {
      if (!row.result?.complete || mark.bookId !== book.bookId) return store.transaction.abort();
      if (action === 'add' && mark.revision === book.revision) return store.add(mark);
      const old = store.get(mark.id);
      old.onsuccess = () => {
        if (!old.result && action === 'delete') return;
        if (old.result?.bookId !== book.bookId) return store.transaction.abort();
        if (action === 'delete') store.delete(mark.id);
        else if (action === 'rename') store.put({ ...old.result, name:mark.name, updatedAt:Date.now() });
        else store.transaction.abort();
      };
    };
  }, ['books']);
}

export function removeCatalog(bookId, revision = null, remaining = []) {
  return request('books','readwrite', books => {
    const tx = books.transaction;
    const rows = books.getAll();
    rows.onsuccess = () => {
      let last = !remaining.length;
      for (const row of rows.result) {
        if (row.bookId !== bookId) continue;
        if (revision === null || row.revision === revision) books.delete(row.key);
        else last = false;
      }
      function remove(store) {
        const req = tx.objectStore(store).index('byBook').openCursor(bookId);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (last || cursor.value.revision === revision) cursor.delete();
          cursor.continue();
        };
      }
      remove('progress');
      if (last) {
        remove('bookmarks');
        tx.objectStore('handles').delete(bookId);
      }
    };
  }, ['progress','bookmarks','handles']);
}
