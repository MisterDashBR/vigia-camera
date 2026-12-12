// IndexedDB: metadados separados dos arquivos, para listar rápido sem carregar vídeo.
// segments {id=start, start, end, size, mime, motion}   blobs {id, blob}
// events   {id=ts, ts, end, type, peak}                 thumbs {id, blob}
const NAME = 'vigia';
const VERSION = 1;
let dbp = null;

function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(NAME, VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const s of ['segments', 'blobs', 'events', 'thumbs']) {
          if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'id' });
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbp;
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function store(name, mode = 'readonly') {
  const d = await open();
  return d.transaction(name, mode).objectStore(name);
}

export const put = async (s, v) => req((await store(s, 'readwrite')).put(v));
export const get = async (s, k) => req((await store(s)).get(k));
export const del = async (s, k) => req((await store(s, 'readwrite')).delete(k));
export const all = async (s) => req((await store(s)).getAll());
export const range = async (s, from, to) => req((await store(s)).getAll(IDBKeyRange.bound(from, to)));
export const count = async (s) => req((await store(s)).count());
