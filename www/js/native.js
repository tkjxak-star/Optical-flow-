// Android bridge (Capacitor). On the web every call is a no-op or falls back.
//  - BackgroundTask (our own native plugin): foreground service + status-bar
//    progress notification + wake lock, so exports keep running when the user
//    switches apps and Android does not kill the process.
//  - Filesystem / Share: save the result and open the share sheet.

const C = window.Capacitor;
export const isNative = !!(C && C.isNativePlatform && C.isNativePlatform());
const reg = (name) => { try { return C.registerPlugin ? C.registerPlugin(name) : (C.Plugins && C.Plugins[name]); } catch (e) { return null; } };
const BG = isNative ? reg('BackgroundTask') : null;
export const Filesystem = isNative ? reg('Filesystem') : null;
export const Share = isNative ? reg('Share') : null;

export const bg = {
  async start(title, text) {
    if (!BG) return;
    try { await BG.requestNotifications(); } catch (e) { /* user may refuse; service still runs */ }
    try { await BG.start({ title, text }); } catch (e) { console.warn('bg start', e); }
  },
  update(progress, max, text) { if (BG) BG.update({ progress, max, text }).catch(() => {}); },
  async stop(title, text) { if (!BG) return; try { await BG.stop({ title: title || '', text: text || '' }); } catch (e) { /* ignore */ } }
};

function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
export async function writeBlob(path, directory, blob, onProgress) {
  const STEP = 3 * 1024 * 1024;
  for (let o = 0; o < blob.size; o += STEP) {
    const part = new Uint8Array(await blob.slice(o, o + STEP).arrayBuffer());
    if (o === 0) await Filesystem.writeFile({ path, data: b64(part), directory, recursive: true });
    else await Filesystem.appendFile({ path, data: b64(part), directory });
    if (onProgress) onProgress(Math.min(1, (o + STEP) / blob.size));
  }
}
/** Save into Movies/InterpolatorFPS (shows in Gallery), else Documents. Returns {directory, path, label}. */
export async function saveToDevice(name, blob, onProgress) {
  try { await Filesystem.requestPermissions(); } catch (e) { /* not needed on Android 11+ */ }
  const tries = [
    { directory: 'EXTERNAL_STORAGE', path: `Movies/InterpolatorFPS/${name}`, label: `Movies/InterpolatorFPS/${name}` },
    { directory: 'DOCUMENTS', path: `InterpolatorFPS/${name}`, label: `Documents/InterpolatorFPS/${name}` }
  ];
  let last;
  for (const t of tries) {
    try { await writeBlob(t.path, t.directory, blob, onProgress); return t; } catch (e) { last = e; }
  }
  throw last;
}
export async function shareFile(loc, name, blob) {
  let uri;
  if (loc) { try { uri = (await Filesystem.getUri({ path: loc.path, directory: loc.directory })).uri; } catch (e) { uri = null; } }
  if (!uri) {
    if (!blob) throw new Error('File tidak ditemukan.');
    await writeBlob(name, 'CACHE', blob);
    uri = (await Filesystem.getUri({ path: name, directory: 'CACHE' })).uri;
  }
  await Share.share({ title: name, files: [uri], dialogTitle: 'Simpan atau bagikan video' });
}
export function downloadBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
