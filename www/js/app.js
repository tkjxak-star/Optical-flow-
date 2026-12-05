import { Renderer } from './gl.js';
import { VideoSource } from './source.js';
import { Engine } from './engine.js';
import { makeMp4, makeWebm } from './mux.js';

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- State ---------------- */
const DEF_P = { ratio: 'src', short: 1080, fps: 60, pvRes: 0.25, fit: 'contain', quality: 0.15, audio: 1, abr: 320000 };
const DEF_L = { interp: { on: true, usage: 'mix', blending: 'blend', hd: false, dedupe: false, sens: 0.7 }, speed: 1 };
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ? { ...d, ...v, ...(d.interp ? { interp: { ...d.interp, ...(v.interp || {}) } } : {}) } : structuredClone(d); } catch (e) { return structuredClone(d); } };
const P = load('ifps.project', DEF_P);
const L = load('ifps.layer', DEF_L);
const persist = () => { try { localStorage.setItem('ifps.project', JSON.stringify(P)); localStorage.setItem('ifps.layer', JSON.stringify(L)); } catch (e) { /* storage unavailable */ } };

let src = null, engine = null, hasVideo = false;
let selected = 'root';
let T = 0;                // current source time (s)
let eye = false;          // compare: show original
let mode = 'still';       // 'still' | 'native' | 'loop'
const vs = new VideoSource();

/* ---------------- Renderers & view ---------------- */
const view = $('#view'), vctx = view.getContext('2d');
let pvR, exR;
try { pvR = new Renderer(document.createElement('canvas')); exR = new Renderer(document.createElement('canvas')); }
catch (e) { toast('Perangkat tidak mendukung WebGL2, interpolasi tidak bisa berjalan.', 6000); }

function sizeView() {
  const r = view.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
  view.width = Math.max(1, Math.round(r.width * d)); view.height = Math.max(1, Math.round(r.height * d));
}
function outDims() {
  let ar;
  if (P.ratio === 'src') ar = hasVideo ? vs.w / vs.h : 9 / 16;
  else { const [a, b] = P.ratio.split(':').map(Number); ar = a / b; }
  let w, h;
  if (ar >= 1) { h = P.short; w = Math.round(P.short * ar); } else { w = P.short; h = Math.round(P.short / ar); }
  return [Math.max(2, w & ~1), Math.max(2, h & ~1)];
}
function pvDims() {
  const [w, h] = outDims();
  let s = P.pvRes; const long = Math.max(w, h) * s;
  if (long > 720) s *= 720 / long;
  if (Math.max(w, h) * s < 200) s = 200 / Math.max(w, h);
  return [Math.max(2, Math.round(w * s) & ~1), Math.max(2, Math.round(h * s) & ~1)];
}
/** Draw an output-aspect image centered in the stage. */
function present(img, iw, ih) {
  vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height);
  const s = Math.min(view.width / iw, view.height / ih), w = iw * s, h = ih * s;
  vctx.drawImage(img, (view.width - w) / 2, (view.height - h) / 2, w, h);
}
/** Draw the raw <video> into the stage with the project's framing (for native playback). */
function presentVideoFramed() {
  const [ow, oh] = outDims();
  const s = Math.min(view.width / ow, view.height / oh), fw = ow * s, fh = oh * s, fx = (view.width - fw) / 2, fy = (view.height - fh) / 2;
  vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height);
  const va = vs.w / vs.h, fa = fw / fh;
  let dw = fw, dh = fh;
  if ((P.fit === 'cover') === (va > fa)) dw = fh * va; else dh = fw / va;
  vctx.save(); vctx.beginPath(); vctx.rect(fx, fy, fw, fh); vctx.clip();
  vctx.drawImage(vs.v, fx + (fw - dw) / 2, fy + (fh - dh) / 2, dw, dh);
  vctx.restore();
}

/* ---------------- Job lock (one user of the decoder at a time) ---------------- */
let chain = Promise.resolve();
const lock = (fn) => (chain = chain.then(fn, fn));
let gen = 0; // bump to cancel running preview jobs

/* ---------------- UI helpers ---------------- */
let toastT;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
function busy(text) { $('#busy').hidden = !text; if (text) $('#busyText').textContent = text; }
const tc = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60), x = Math.floor(s % 60), f = Math.floor((s % 1) * 100); return `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}:${String(f).padStart(2, '0')}`; };
const fmtNum = (v) => String(Math.round(v * 1000) / 1000).replace('.', ',');
const interpLabel = () => L.interp.on ? `Optical Flow X · ${L.interp.usage === 'blur' ? 'Motion Blur' : 'Frame Mix'}` : 'Off';

function refreshUI() {
  const [w, h] = outDims();
  $('#ratio').value = P.ratio; $('#resShort').value = String(P.short); $('#fps').value = String(P.fps);
  $('#pvRes').value = String(P.pvRes); $('#fitMode').value = P.fit;
  $('#resOut').textContent = `${w} × ${h}`;
  $('#fpsWarn').hidden = P.fps <= 60;
  $('#tbFps').textContent = `${P.fps} fps`;
  $('#interpVal').textContent = interpLabel();
  $('#miInterpText').textContent = `Time Interpolation (${L.interp.on ? 'On' : 'Off'})`;
  $('#speed').value = String(L.speed);
  $('#quality').value = String(P.quality); $('#audioOn').value = String(P.audio); $('#abr').value = String(P.abr);
  $('#exRes').textContent = `${w} × ${h}`; $('#exFps').textContent = `${P.fps}`;
  if (hasVideo) {
    $('#srcFps').value = fmtNum(vs.fps).replace(',', '.');
    $('#srcRes').textContent = `${vs.w} × ${vs.h}`;
    $('#srcDur').textContent = `${vs.duration.toFixed(2)} s`;
    const K = engine.outCount(P.fps, L.speed);
    $('#outInfo').textContent = `${P.fps} fps · ${(vs.duration / L.speed).toFixed(1)} s · ${K} frame`;
    $('#tEnd').textContent = tc(vs.duration);
    $('#tStart').textContent = tc(0);
  }
  $('#tCur').textContent = tc(T);
  const audioPossible = L.speed === 1;
  $('#exNote').textContent = !hasVideo ? 'Tambahkan video dulu.' :
    (audioPossible ? '' : 'Audio tidak disertakan saat kecepatan diubah (slow-mo). ') +
    `Hasil: ${P.fps} fps, ${(vs.duration / L.speed).toFixed(1)} detik. Biarkan aplikasi tetap terbuka selama proses.`;
  $('#badge').hidden = !hasVideo;
  $('#badge').textContent = eye ? 'ASLI' : (L.interp.on ? `${P.fps} fps · Optical Flow X` : `${P.fps} fps · tanpa interpolasi`);
}
function select(which) {
  selected = which;
  $('#nodeRoot').setAttribute('aria-selected', String(which === 'root'));
  $('#nodeVideo').setAttribute('aria-selected', String(which === 'video'));
  $('#pRoot').hidden = which !== 'root';
  $('#pVideo').hidden = which !== 'video';
  $('#tbName').textContent = which === 'root' ? 'Root' : 'Video';
}

/* ---------------- Still frame at T ---------------- */
let stillTimer = null;
function requestStill(delay = 60) {
  if (!hasVideo || !pvR) return;
  clearTimeout(stillTimer);
  stillTimer = setTimeout(() => {
    const my = ++gen;
    lock(async () => {
      if (my !== gen) return;
      const [pw, ph] = pvDims(); pvR.size(pw, ph);
      const interp = eye ? { ...L.interp, on: false } : L.interp;
      await engine.run(pvR, { outFps: P.fps, speed: 1, t0: T, count: 1, interp, fitMode: P.fit, cancelled: () => my !== gen });
      if (my !== gen) return;
      present(pvR.c, pw, ph);
    });
  }, delay);
}

/* ---------------- Smooth preview (render 2 s, then loop) ---------------- */
const loop = { frames: [], orig: new Map(), map: [], fps: 60, start: 0, raf: 0, t0: 0 };
function stopAll() {
  gen++;
  cancelAnimationFrame(loop.raf); loop.raf = 0;
  if (mode === 'native') { vs.v.pause(); }
  mode = 'still'; setPlayIcon(false); busy('');
}
async function smoothPreview() {
  if (!hasVideo || !pvR) return;
  stopAll();
  const my = ++gen;
  const end = (vs.count - 1) / vs.fps;
  if (T >= end - 0.05) T = 0;
  const span = Math.min(2 * L.speed, end - T);
  const K = engine.outCount(P.fps, L.speed, T, T + span);
  const [pw, ph] = pvDims(); pvR.size(pw, ph);
  loop.frames = []; loop.orig = new Map(); loop.map = []; loop.fps = P.fps; loop.start = T;
  mode = 'loop'; setPlayIcon(true);
  await lock(async () => {
    if (my !== gen) return;
    busy('Merender pratinjau 0%');
    const ok = await engine.run(pvR, {
      outFps: P.fps, speed: L.speed, t0: T, count: K, interp: L.interp, fitMode: P.fit,
      cancelled: () => my !== gen,
      onFrame: async (k, Tk, info) => {
        loop.frames[k] = await createImageBitmap(pvR.c);
        const oi = info.t >= 1 - 1e-6 ? info.b : info.a;
        loop.map[k] = { oi, T: Tk };
        if (k % 4 === 0) { busy(`Merender pratinjau ${Math.round((k + 1) / K * 100)}%`); present(pvR.c, pw, ph); }
        if (k % 8 === 0) await sleep(0);
      }
    });
    busy('');
    if (!ok || my !== gen) return;
    // Originals for the compare (eye) view: one bitmap per source frame used.
    const need = [...new Set(loop.map.map((m) => m.oi))];
    for (const oi of need) {
      if (my !== gen) return;
      const img = await vs.frame(oi);
      pvR.upload(0, img, oi); pvR.fit(vs.w, vs.h, P.fit); pvR.draw(0, 0, 0, 0);
      loop.orig.set(oi, await createImageBitmap(pvR.c));
    }
    pvR.slot = [null, null];
  });
  if (my !== gen) return;
  loop.t0 = performance.now();
  const tick = (now) => {
    if (my !== gen) return;
    const n = loop.frames.length; if (!n) return;
    const k = Math.floor(((now - loop.t0) / 1000) * loop.fps) % n;
    const m = loop.map[k];
    const img = eye ? loop.orig.get(m.oi) : loop.frames[k];
    if (img) present(img, pw, ph);
    T = m.T; $('#scrub').value = String(T); $('#tCur').textContent = tc(T);
    $('#badge2').hidden = false; $('#badge2').textContent = eye ? `frame asli ${m.oi}` : `frame ${k + 1}/${n}`;
    loop.raf = requestAnimationFrame(tick);
  };
  loop.raf = requestAnimationFrame(tick);
}

/* ---------------- Native playback (interpolation off) ---------------- */
function nativePlay() {
  stopAll();
  const my = ++gen;
  mode = 'native'; setPlayIcon(true);
  lock(async () => {
    if (my !== gen) return;
    await vs.seek(T);
    vs.v.playbackRate = L.speed;
    try { await vs.v.play(); } catch (e) { stopAll(); return; }
    await new Promise((res) => {
      const tick = () => {
        if (my !== gen || vs.v.paused || vs.v.ended) { vs.v.pause(); res(); return; }
        presentVideoFramed(); T = vs.v.currentTime; $('#scrub').value = String(T); $('#tCur').textContent = tc(T);
        loop.raf = requestAnimationFrame(tick);
      };
      loop.raf = requestAnimationFrame(tick);
    });
    if (my === gen) { mode = 'still'; setPlayIcon(false); }
  });
}
function setPlayIcon(playing) {
  $('#playIcon').innerHTML = playing ? '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>' : '<path d="M7 5l12 7-12 7z"/>';
  $('#trPlay').setAttribute('aria-label', playing ? 'Jeda' : 'Putar');
}

/* ---------------- Loading video ---------------- */
async function openFile(file) {
  stopAll();
  busy('Memuat video…');
  await lock(async () => {
    try {
      await vs.open(file);
      src = vs; engine = new Engine(vs); hasVideo = true;
      T = 0;
      $('#empty').hidden = true; $('#nodeVideo').hidden = false;
      $('#scrub').max = String(Math.max(0.01, (vs.count - 1) / vs.fps)); $('#scrub').value = '0';
      const th = $('#thumb').getContext('2d'); await vs.frame(0);
      th.drawImage(vs.v, 0, 0, 96, 64);
      select('video');
      toast(`Video dimuat: ${vs.w}×${vs.h}, ${fmtNum(vs.fps)} fps`);
    } catch (e) { toast(e.message || String(e), 5000); }
  });
  busy(''); sizeView(); refreshUI(); requestStill(0);
}

/* ---------------- Export ---------------- */
let exRunning = false, exCancel = false, result = null;
async function pickVideoConfig(w, h, fps, bitrate) {
  const lists = [['mp4', ['avc1.640034', 'avc1.640033', 'avc1.64002a', 'avc1.640028', 'avc1.4d0028', 'avc1.42e01f']], ['webm', ['vp09.00.41.08', 'vp09.00.40.08', 'vp8']]];
  for (const [fmt, codecs] of lists) for (const codec of codecs) {
    const cfg = { codec, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality' };
    if (fmt === 'mp4') cfg.avc = { format: 'avc' };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return { fmt, cfg }; } catch (e) { /* next */ }
  }
  return null;
}
function makeASC(sr, ch) {
  const idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(sr);
  const f = idx < 0 ? 3 : idx;
  return new Uint8Array([(2 << 3) | (f >> 1), ((f & 1) << 7) | (ch << 3)]);
}
async function encodeAudio(buf, dur, bitrate) {
  if (typeof AudioEncoder === 'undefined' || !buf) return null;
  const ch = Math.min(2, buf.numberOfChannels), sr = buf.sampleRate;
  // AAC first (plays everywhere); Opus-in-MP4 as fallback on devices without an AAC encoder.
  let cfg = null, codec = null;
  for (const [c, name] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
    const t = { codec: c, sampleRate: sr, numberOfChannels: ch, bitrate: name === 'opus' ? Math.min(bitrate, 256000) : bitrate };
    try { if ((await AudioEncoder.isConfigSupported(t)).supported) { cfg = t; codec = name; break; } } catch (e) { /* next */ }
  }
  if (!cfg) return null;
  const chunks = []; let asc = null, err = null;
  const enc = new AudioEncoder({
    output: (c, m) => {
      const x = m && m.decoderConfig && m.decoderConfig.description;
      if (x && !asc) asc = ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice() : new Uint8Array(x).slice();
      const d = new Uint8Array(c.byteLength); c.copyTo(d);
      chunks.push({ d, dur: codec === 'aac' ? 1024 : Math.max(1, Math.round((c.duration || 20000) * sr / 1e6)) });
    },
    error: (e) => { err = e; }
  });
  enc.configure(cfg);
  const total = Math.min(buf.length, Math.round(dur * sr)), F = 4096;
  const data = [...Array(ch)].map((_, i) => buf.getChannelData(i));
  for (let o = 0; o < total; o += F) {
    const n = Math.min(F, total - o), d = new Float32Array(n * ch);
    for (let c = 0; c < ch; c++) d.set(data[c].subarray(o, o + n), c * n);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: ch, timestamp: Math.round(o / sr * 1e6), data: d });
    enc.encode(ad); ad.close();
    if (enc.encodeQueueSize > 16) await sleep(1);
  }
  await enc.flush(); enc.close();
  if (err || !chunks.length) return null;
  if (codec === 'opus') {
    // OpusHead (little-endian) from the encoder, if given, carries pre-skip and input rate.
    let preSkip = 312, inputRate = sr;
    if (asc && asc.length >= 16 && String.fromCharCode(...asc.subarray(0, 8)) === 'OpusHead') { preSkip = asc[10] | (asc[11] << 8); inputRate = asc[12] | (asc[13] << 8) | (asc[14] << 16) | (asc[15] << 24); }
    return { codec, chunks, sampleRate: 48000, channels: ch, bitrate: cfg.bitrate, preSkip, inputRate };
  }
  return { codec, chunks, asc: asc || makeASC(sr, ch), sampleRate: sr, channels: ch, bitrate };
}
function exMsg(t, kind) { const m = $('#exMsg'); m.hidden = !t; m.textContent = t || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
async function startExport() {
  if (exRunning) return;
  if (!hasVideo) { exMsg('Tambahkan video dulu dengan tombol +.', 'err'); return; }
  if (typeof VideoEncoder === 'undefined') { exMsg('Perangkat ini belum mendukung encoder video (WebCodecs). Perbarui Android System WebView / Chrome.', 'err'); return; }
  stopAll();
  const [w, h] = outDims(), fps = P.fps, speed = L.speed;
  const bitrate = Math.min(150e6, Math.max(1e6, Math.round(w * h * fps * P.quality)));
  const pick = await pickVideoConfig(w, h, fps, bitrate);
  if (!pick) { exMsg(`Encoder untuk ${w}×${h} @ ${fps} fps tidak tersedia di perangkat ini. Turunkan resolusi atau FPS.`, 'err'); return; }
  exRunning = true; exCancel = false; result = null;
  $('#exStart').disabled = true; $('#exStop').disabled = false; $('#exDone').hidden = true; $('#exProg').hidden = false; exMsg('');
  try { wake = await navigator.wakeLock?.request('screen'); } catch (e) { wake = null; }
  const K = engine.outCount(fps, speed);
  const outDur = K / fps;
  try {
    await lock(async () => {
      let audio = null;
      if (pick.fmt === 'mp4' && P.audio && speed === 1) {
        $('#exFrame').textContent = 'audio…';
        audio = await encodeAudio(await vs.audio(), outDur, P.abr);
      }
      exR.size(w, h);
      const chunks = []; let desc = null, encErr = null;
      const enc = new VideoEncoder({
        output: (chunk, meta) => {
          const x = meta && meta.decoderConfig && meta.decoderConfig.description;
          if (x && !desc) desc = ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice() : new Uint8Array(x).slice();
          const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d);
          chunks.push({ d, ts: chunk.timestamp, key: chunk.type === 'key' });
        },
        error: (e) => { encErr = e; }
      });
      enc.configure(pick.cfg);
      const gop = Math.max(1, Math.round(fps * 2)), t0 = performance.now(); let lastUi = 0;
      const ok = await engine.run(exR, {
        outFps: fps, speed, t0: 0, count: K, interp: L.interp, fitMode: P.fit,
        cancelled: () => exCancel || !!encErr,
        onFrame: async (k) => {
          const fr = new VideoFrame(exR.c, { timestamp: Math.round(k * 1e6 / fps), duration: Math.round(1e6 / fps) });
          enc.encode(fr, { keyFrame: k % gop === 0 }); fr.close();
          while (enc.encodeQueueSize > 6) await sleep(2);
          const now = performance.now();
          if (now - lastUi > 300 || k === K - 1) {
            lastUi = now;
            const el = (now - t0) / 1000, rate = (k + 1) / el;
            $('#exBar').style.width = ((k + 1) / K * 100).toFixed(1) + '%';
            $('#exFrame').textContent = `${k + 1}/${K}`;
            $('#exSpeed').textContent = `${rate.toFixed(1)} fps`;
            const rem = (K - k - 1) / rate; $('#exEta').textContent = `${Math.floor(rem / 60)}:${String(Math.round(rem % 60)).padStart(2, '0')}`;
            if (k % 3 === 0) { const [pw, ph] = [w, h]; present(exR.c, pw, ph); }
            await sleep(0);
          }
        }
      });
      if (!ok) { try { enc.close(); } catch (e) { /* closed */ } if (encErr) throw encErr; exMsg('Export dihentikan.'); return; }
      await enc.flush(); enc.close();
      if (encErr) throw encErr;
      let blob;
      if (pick.fmt === 'mp4') {
        if (!desc) throw new Error('Encoder tidak memberikan konfigurasi H.264.');
        blob = makeMp4({ chunks, desc, w, h, fps }, audio);
      } else blob = makeWebm(chunks, pick.cfg.codec, w, h, fps);
      const base = (vs.name || 'video').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim() || 'video';
      const name = `${base}_${fps}fps${speed < 1 ? '_slowmo' : ''}.${pick.fmt}`;
      result = { blob, name };
      const secs = (performance.now() - t0) / 1000;
      exMsg(`Selesai: ${name} (${(blob.size / 1048576).toFixed(1)} MB${audio ? `, audio ${audio.codec === 'aac' ? 'AAC' : 'Opus'}` : ''}) dalam ${Math.round(secs)} detik.`, 'ok');
      $('#exDone').hidden = false;
    });
  } catch (e) {
    exMsg('Export gagal: ' + (e && e.message || e), 'err');
  } finally {
    exRunning = false; $('#exStart').disabled = false; $('#exStop').disabled = true;
    try { wake && wake.release(); } catch (e) { /* ignore */ } wake = null;
    pvR && (pvR.slot = [null, null]);
  }
}
let wake = null;

/* ---------------- Saving (Android via Capacitor, browser via download) ---------------- */
function nativeApi() { const C = window.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() ? C.Plugins : null; }
function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
async function writeBlob(FS, path, directory, blob) {
  const STEP = 3 * 1024 * 1024;
  for (let o = 0; o < blob.size; o += STEP) {
    const part = new Uint8Array(await blob.slice(o, o + STEP).arrayBuffer());
    if (o === 0) await FS.writeFile({ path, data: b64(part), directory, recursive: true });
    else await FS.appendFile({ path, data: b64(part), directory });
  }
}
async function save(share) {
  if (!result) return;
  const api = nativeApi();
  if (!api) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(result.blob); a.download = result.name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return;
  }
  const { Filesystem, Share } = api;
  try {
    if (!share) {
      exMsg('Menyimpan…');
      try { await Filesystem.requestPermissions(); } catch (e) { /* not needed on new Android */ }
      await writeBlob(Filesystem, `InterpolatorFPS/${result.name}`, 'DOCUMENTS', result.blob);
      exMsg(`Tersimpan di Documents/InterpolatorFPS/${result.name}`, 'ok');
      return;
    }
    exMsg('Menyiapkan file…');
    await writeBlob(Filesystem, result.name, 'CACHE', result.blob);
    const { uri } = await Filesystem.getUri({ path: result.name, directory: 'CACHE' });
    exMsg('');
    await Share.share({ title: result.name, files: [uri], dialogTitle: 'Simpan atau bagikan video' });
  } catch (e) {
    const m = String(e && e.message || e);
    if (/cancel/i.test(m)) { exMsg(''); return; }
    if (!share) { exMsg('Tidak bisa menulis ke Documents. Gunakan "Bagikan…" lalu pilih Simpan ke Files/Drive.', 'err'); return; }
    exMsg('Gagal membagikan: ' + m, 'err');
  }
}

/* ---------------- Optical Flow X dialog ---------------- */
function openOfx() {
  closeMenu();
  const set = (name, v) => { const r = document.querySelector(`input[name="${name}"][value="${v}"]`); if (r) r.checked = true; };
  set('usage', L.interp.usage); set('blending', L.interp.blending); set('hd', L.interp.hd ? 1 : 0); set('dedupe', L.interp.dedupe ? 1 : 0);
  $('#sens').value = String(L.interp.sens); $('#sensOut').textContent = fmtNum(L.interp.sens);
  $('#dlgScrim').hidden = false; $('#ofx').hidden = false;
  $('#ofxEnable').focus();
}
function closeOfx() { $('#dlgScrim').hidden = true; $('#ofx').hidden = true; }
function readOfx(on) {
  const get = (n) => document.querySelector(`input[name="${n}"]:checked`).value;
  L.interp = { on, usage: get('usage'), blending: get('blending'), hd: get('hd') === '1', dedupe: get('dedupe') === '1', sens: +$('#sens').value };
  persist(); closeOfx(); refreshUI(); stopAll(); requestStill(0);
  toast(on ? 'Optical Flow X aktif' : 'Time Interpolation dimatikan');
}

/* ---------------- Menu ---------------- */
function openMenu() {
  if (!hasVideo) { toast('Tambahkan video dulu dengan tombol +'); return; }
  select('video');
  const r = $('#tbMenu').getBoundingClientRect(), m = $('#layerMenu');
  m.hidden = false; $('#menuScrim').hidden = false;
  const left = Math.min(window.innerWidth - m.offsetWidth - 8, Math.max(8, r.left));
  m.style.left = left + 'px';
  m.style.top = Math.max(8, r.top - m.offsetHeight - 6) + 'px';
  $('#miInterp').focus();
}
function closeMenu() { $('#layerMenu').hidden = true; $('#menuScrim').hidden = true; }

/* ---------------- Wiring ---------------- */
$('#fileIn').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); });
$('#nodeRoot').addEventListener('click', () => select('root'));
$('#nodeVideo').addEventListener('click', () => select('video'));
$('#tbRoot').addEventListener('click', () => select('root'));
$('#tbMenu').addEventListener('click', openMenu);
$('#menuScrim').addEventListener('click', closeMenu);
$('#miInterp').addEventListener('click', openOfx);
$('#rowInterp').addEventListener('click', openOfx);
$('#miReplace').addEventListener('click', () => { closeMenu(); $('#fileIn').click(); });
$('#miDelete').addEventListener('click', () => {
  closeMenu(); stopAll(); hasVideo = false; src = null; engine = null;
  $('#nodeVideo').hidden = true; $('#empty').hidden = false; $('#badge').hidden = true; $('#badge2').hidden = true;
  vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height); select('root'); refreshUI();
});
$('#dlgScrim').addEventListener('click', closeOfx);
$('#ofxEnable').addEventListener('click', () => readOfx(true));
$('#ofxDisable').addEventListener('click', () => readOfx(false));
$('#sens').addEventListener('input', (e) => { $('#sensOut').textContent = fmtNum(+e.target.value); });
$('#tbEye').addEventListener('click', () => {
  eye = !eye; $('#tbEye').setAttribute('aria-pressed', String(eye)); refreshUI();
  if (mode === 'still') requestStill(0);
});
const onProject = () => { persist(); refreshUI(); if (mode !== 'native') { stopAll(); requestStill(0); } };
$('#ratio').addEventListener('change', (e) => { P.ratio = e.target.value; onProject(); });
$('#resShort').addEventListener('change', (e) => { P.short = +e.target.value; onProject(); });
$('#fps').addEventListener('change', (e) => { P.fps = +e.target.value; onProject(); });
$('#pvRes').addEventListener('change', (e) => { P.pvRes = +e.target.value; onProject(); });
$('#fitMode').addEventListener('change', (e) => { P.fit = e.target.value; onProject(); });
$('#speed').addEventListener('change', (e) => { L.speed = +e.target.value; persist(); refreshUI(); stopAll(); });
$('#srcFps').addEventListener('change', (e) => {
  const v = +String(e.target.value).replace(',', '.');
  if (!hasVideo || !(v >= 1 && v <= 240)) { refreshUI(); return; }
  vs.fps = v; engine = new Engine(vs);
  $('#scrub').max = String(Math.max(0.01, (vs.count - 1) / vs.fps));
  refreshUI(); stopAll(); requestStill(0);
});
$('#quality').addEventListener('change', (e) => { P.quality = +e.target.value; persist(); });
$('#audioOn').addEventListener('change', (e) => { P.audio = +e.target.value; persist(); });
$('#abr').addEventListener('change', (e) => { P.abr = +e.target.value; persist(); });
$('#scrub').addEventListener('input', (e) => {
  if (mode !== 'still') stopAll();
  T = +e.target.value; $('#tCur').textContent = tc(T); $('#badge2').hidden = true;
  requestStill(90);
});
$('#trPlay').addEventListener('click', () => {
  if (!hasVideo) { toast('Tambahkan video dulu dengan tombol +'); return; }
  if (mode !== 'still') { stopAll(); requestStill(0); return; }
  if (L.interp.on && !eye) smoothPreview(); else nativePlay();
});
$('#smoothPreview').addEventListener('click', () => { if (!hasVideo) return; if (!L.interp.on) toast('Time Interpolation sedang Off, pratinjau tanpa interpolasi.'); smoothPreview(); });
const step = (d) => {
  if (!hasVideo) return; stopAll();
  const end = (vs.count - 1) / vs.fps;
  T = Math.max(0, Math.min(end, T + d * L.speed / P.fps)); $('#scrub').value = String(T); $('#tCur').textContent = tc(T);
  requestStill(0);
};
$('#trPrev').addEventListener('click', () => step(-1));
$('#trNext').addEventListener('click', () => step(1));
const openExport = () => { stopAll(); refreshUI(); $('#exportSheet').hidden = false; };
$('#trExport').addEventListener('click', openExport);
$('#openExport').addEventListener('click', openExport);
$('#exBack').addEventListener('click', () => { if (exRunning) { toast('Hentikan export dulu (tombol ■).'); return; } $('#exportSheet').hidden = true; requestStill(0); });
$('#exStart').addEventListener('click', startExport);
$('#exStop').addEventListener('click', () => { exCancel = true; });
$('#exSave').addEventListener('click', () => save(false));
$('#exShare').addEventListener('click', () => save(true));
$('#trHelp').addEventListener('click', () => { $('#helpSheet').hidden = false; });
$('#helpBack').addEventListener('click', () => { $('#helpSheet').hidden = true; });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#ofx').hidden) closeOfx(); else if (!$('#layerMenu').hidden) closeMenu();
  else if (!$('#helpSheet').hidden) $('#helpSheet').hidden = true;
});
window.addEventListener('resize', () => { sizeView(); if (mode === 'still') requestStill(0); });
document.addEventListener('visibilitychange', () => { if (document.hidden && mode !== 'still' && !exRunning) stopAll(); });

if (!nativeApi()) $('#exSave').textContent = 'Unduh video';

sizeView(); select('root'); refreshUI();
vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height);
window.__app = { P, L, get T() { return T; }, openFile, startExport, smoothPreview, get result() { return result; } };
