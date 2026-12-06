// Project storage in IndexedDB. Video files are stored as Blobs (kept on disk by
// the WebView), so projects survive app restarts and can be reopened anytime.

const DB_NAME = 'interpolator-fps', VER = 1;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('media')) d.createObjectStore('media');
      if (!d.objectStoreNames.contains('exports')) d.createObjectStore('exports', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode), s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Penyimpanan dibatalkan (ruang penyimpanan penuh?)'));
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const projects = {
  all: () => tx('projects', 'readonly', (s) => req(s.getAll())),
  get: (id) => tx('projects', 'readonly', (s) => req(s.get(id))),
  put: (p) => tx('projects', 'readwrite', (s) => { s.put(p); }),
  async remove(id) {
    const p = await projects.get(id);
    await tx('projects', 'readwrite', (s) => { s.delete(id); });
    if (p && p.mediaId) {
      const others = (await projects.all()).some((x) => x.mediaId === p.mediaId);
      if (!others) await media.remove(p.mediaId);
    }
  }
};
export const media = {
  put: async (blob) => { const id = uid(); await tx('media', 'readwrite', (s) => { s.put(blob, id); }); return id; },
  get: (id) => tx('media', 'readonly', (s) => req(s.get(id))),
  remove: (id) => tx('media', 'readwrite', (s) => { s.delete(id); })
};
export const exportsDb = {
  all: () => tx('exports', 'readonly', (s) => req(s.getAll())),
  put: (e) => tx('exports', 'readwrite', (s) => { s.put(e); }),
  remove: (id) => tx('exports', 'readwrite', (s) => { s.delete(id); })
};
export async function persistStorage() { try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* optional */ } }
