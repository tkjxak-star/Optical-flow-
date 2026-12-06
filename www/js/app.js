import { Renderer } from './gl.js';
import { openSource, decodeAudio, yieldTask } from './source.js';
import { Engine } from './engine.js';
import { makeMp4, makeWebm } from './mux.js';
import { projects, media, exportsDb, uid, persistStorage } from './db.js';
import { isNative, bg, saveToDevice, shareFile, downloadBlob } from './native.js';

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================= State ================= */
const DEF_P = { ratio: 'src', short: 1080, fps: 60, pvRes: 0.25, fit: 'contain', quality: 0.15, audio: 1, abr: 320000 };
const DEF_L = { interp: { on: true, usage: 'mix', blending: 'blend', hd: false, dedupe: false, sens: 0.7 }, speed: 1 };
const clone = (o) => JSON.parse(JSON.stringify(o));
let P = clone(DEF_P), L = clone(DEF_L);
let project = null;          // current project record
let src = null, engine = null;
let T = 0, eye = false, mode = 'still';
const hasVideo = () => !!src;

/* ================= Small UI helpers ================= */
let toastT;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
function busy(text) { $('#busy').hidden = !text; if (text) $('#busyText').textContent = text; }
function gbusy(text) { $('#gbusy').hidden = !text; if (text) $('#gbusyText').textContent = text; }
const tc = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60), x = Math.floor(s % 60), f = Math.floor((s % 1) * 100); return `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}:${String(f).padStart(2, '0')}`; };
const fmtNum = (v) => String(Math.round(v * 1000) / 1000).replace('.', ',');
const fmtSize = (b) => b >= 1073741824 ? (b / 1073741824).toFixed(2).replace('.', ',') + 'G' : (b / 1048576).toFixed(1).replace('.', ',') + 'M';
const fmtDate = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}.${p(d.getMinutes())}`; };
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/* ================= Screens & back button ================= */
// Android back button goes back in WebView history; each overlay pushes a state.
const stack = [];
function pushLayer(name, close) { stack.push({ name, close }); history.pushState({ layer: name }, ''); }
let ignorePops = 0;
function popLayer(name) { const i = stack.map((s) => s.name).lastIndexOf(name); if (i >= 0) { stack.splice(i, 1); ignorePops++; history.back(); } }
window.addEventListener('popstate', () => {
  if (ignorePops > 0) { ignorePops--; return; }
  const top = stack.pop();
  if (!top) return;
  if (top.close() === false) { stack.push(top); history.pushState({ layer: top.name }, ''); }
});

/* ================= Renderers & view ================= */
const view = $('#view'), vctx = view.getContext('2d');
let pvR = null;
function previewRenderer() {
  if (!pvR || pvR.gl.isContextLost()) { try { pvR = new Renderer(document.createElement('canvas')); } catch (e) { toast('Perangkat tidak mendukung WebGL2.', 6000); pvR = null; } }
  return pvR;
}
function sizeView() {
  const r = view.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
  view.width = Math.max(1, Math.round(r.width * d)); view.height = Math.max(1, Math.round(r.height * d));
}
function outDims() {
  let ar;
  if (P.ratio === 'src') ar = hasVideo() ? src.w / src.h : 9 / 16;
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
function present(img, iw, ih) {
  vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height);
  const s = Math.min(view.width / iw, view.height / ih), w = iw * s, h = ih * s;
  vctx.drawImage(img, (view.width - w) / 2, (view.height - h) / 2, w, h);
}
function clearView() { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, view.width, view.height); }

/* one user of the decoder at a time */
let chain = Promise.resolve();
const lock = (fn) => (chain = chain.then(fn, fn));
let gen = 0;

/* ================= Project persistence ================= */
let saveT = null;
function persist(now) {
  if (!project) return;
  project.P = P; project.L = L; project.T = T; project.updated = Date.now();
  clearTimeout(saveT);
  const doSave = () => projects.put(clone(project)).catch((e) => toast('Gagal menyimpan proyek: ' + e.message, 4000));
  if (now) return doSave();
  saveT = setTimeout(doSave, 600);
}
function makeThumb() {
  const c = document.createElement('canvas'); c.width = 192; c.height = 192;
  const x = c.getContext('2d'), s = Math.max(192 / src.w, 192 / src.h);
  return { c, x, draw(img) { x.fillStyle = '#000'; x.fillRect(0, 0, 192, 192); x.drawImage(img, (192 - src.w * s) / 2, (192 - src.h * s) / 2, src.w * s, src.h * s); } };
}

/* ================= Home ================= */
let homeTab = 'proj', sortAsc = false, gridView = false, managing = false;
const selected = new Set();
try { gridView = localStorage.getItem('ifps.grid') === '1'; } catch (e) { /* ignore */ }

async function renderHome() {
  $('#plist').classList.toggle('grid', gridView);
  $('#elist').classList.toggle('grid', false);
  $('#plist').classList.toggle('managing', managing);
  $('#sortbar').classList.toggle('asc', sortAsc);
  $('#tabProj').setAttribute('aria-selected', String(homeTab === 'proj'));
  $('#tabExp').setAttribute('aria-selected', String(homeTab === 'exp'));
  $('#plist').hidden = homeTab !== 'proj'; $('#elist').hidden = homeTab !== 'exp';
  $('#manageBtn').hidden = homeTab !== 'proj'; $('#viewToggle').style.visibility = homeTab === 'proj' ? 'visible' : 'hidden';
  $('#managebar').hidden = !managing || homeTab !== 'proj';
  $('#selCount').textContent = `${selected.size} dipilih`;
  const empty = $('#emptyList');
  if (homeTab === 'proj') {
    const list = (await projects.all()).sort((a, b) => sortAsc ? a.updated - b.updated : b.updated - a.updated);
    const ul = $('#plist'); ul.replaceChildren();
    for (const p of list) {
      const li = document.createElement('li'); if (selected.has(p.id)) li.classList.add('sel');
      const main = document.createElement('button'); main.type = 'button'; main.className = 'main';
      main.setAttribute('aria-label', `Buka ${p.name}`);
      const th = document.createElement('span'); th.className = 'th';
      if (p.thumb) th.style.backgroundImage = `url(${p.thumb})`;
      const chk = document.createElement('span'); chk.className = 'chk'; th.append(chk);
      const tx = document.createElement('span'); tx.className = 'tx';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = p.name;
      const d1 = document.createElement('span'); d1.className = 'mt'; d1.textContent = fmtDate(p.updated);
      const d2 = document.createElement('span'); d2.className = 'mt';
      d2.textContent = p.mediaId ? `${fmtSize(p.size || 0)}${p.info ? ` · ${fmtDur(p.info.dur)} · ${fmtNum(p.info.fps)} fps` : ''}` : 'Kosong';
      tx.append(nm, d1, d2); main.append(th, tx);
      main.addEventListener('click', () => {
        if (managing) { if (selected.has(p.id)) selected.delete(p.id); else selected.add(p.id); renderHome(); }
        else openProject(p.id);
      });
      const more = document.createElement('button'); more.type = 'button'; more.className = 'more'; more.textContent = '•••';
      more.setAttribute('aria-label', `Opsi untuk ${p.name}`);
      more.addEventListener('click', () => openActions({ kind: 'proj', p }));
      li.append(main, more); ul.append(li);
    }
    empty.hidden = list.length > 0;
    empty.textContent = 'Belum ada proyek. Ketuk Baru untuk memulai, atau Import untuk langsung memilih video.';
  } else {
    const list = (await exportsDb.all()).sort((a, b) => b.date - a.date);
    const ul = $('#elist'); ul.replaceChildren();
    for (const e of list) {
      const li = document.createElement('li');
      const main = document.createElement('button'); main.type = 'button'; main.className = 'main';
      const th = document.createElement('span'); th.className = 'th'; if (e.thumb) th.style.backgroundImage = `url(${e.thumb})`;
      const tx = document.createElement('span'); tx.className = 'tx';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = e.name;
      const d1 = document.createElement('span'); d1.className = 'mt'; d1.textContent = `${fmtDate(e.date)} · ${fmtSize(e.size)}`;
      const d2 = document.createElement('span'); d2.className = 'mt'; d2.textContent = e.label || `${e.w}×${e.h} · ${e.fps} fps`;
      tx.append(nm, d1, d2); main.append(th, tx);
      main.addEventListener('click', () => openActions({ kind: 'exp', e }));
      const more = document.createElement('button'); more.type = 'button'; more.className = 'more'; more.textContent = '•••';
      more.setAttribute('aria-label', `Opsi untuk ${e.name}`);
      more.addEventListener('click', () => openActions({ kind: 'exp', e }));
      li.append(main, more); ul.append(li);
    }
    empty.hidden = list.length > 0;
    empty.textContent = 'Belum ada hasil ekspor.';
  }
  try {
    const est = await navigator.storage.estimate();
    $('#storage').textContent = `Penyimpanan aplikasi: ${fmtSize(est.usage || 0)} terpakai`;
  } catch (e) { $('#storage').textContent = ''; }
}

/* actions sheet */
let actCtx = null;
function openActions(ctx) {
  actCtx = ctx;
  $('#actTitle').textContent = ctx.kind === 'proj' ? ctx.p.name : ctx.e.name;
  const show = (act, on) => { $(`#actSheet [data-act="${act}"]`).hidden = !on; };
  show('open', ctx.kind === 'proj'); show('rename', ctx.kind === 'proj'); show('dup', ctx.kind === 'proj');
  show('share', ctx.kind === 'exp' && isNative);
  $('#actScrim').hidden = false; $('#actSheet').hidden = false;
  pushLayer('act', () => { closeActions(true); });
}
function closeActions(fromPop) { $('#actScrim').hidden = true; $('#actSheet').hidden = true; if (!fromPop) popLayer('act'); }
$('#actScrim').addEventListener('click', () => closeActions());
$('#actSheet').addEventListener('click', async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const act = b.dataset.act, ctx = actCtx; closeActions();
  if (act === 'cancel' || !ctx) return;
  if (ctx.kind === 'proj') {
    const p = ctx.p;
    if (act === 'open') openProject(p.id);
    if (act === 'rename') { const n = await askName(p.name); if (n) { p.name = n; await projects.put(p); renderHome(); } }
    if (act === 'dup') { const c = { ...clone(p), id: uid(), name: p.name + ' (salinan)', created: Date.now(), updated: Date.now() }; await projects.put(c); renderHome(); toast('Proyek diduplikat'); }
    if (act === 'delete') { if (await confirmBox(`Hapus "${p.name}"?`, 'Proyek dan salinan videonya di aplikasi akan dihapus. Hasil ekspor tidak ikut terhapus.')) { await projects.remove(p.id); renderHome(); toast('Proyek dihapus'); } }
  } else {
    const e = ctx.e;
    if (act === 'share') { try { await shareFile(e.loc, e.name, null); } catch (err) { toast('File tidak ditemukan. Mungkin sudah dipindah atau dihapus.', 4000); } }
    if (act === 'delete') { if (await confirmBox(`Hapus "${e.name}" dari daftar?`, 'File video di penyimpanan HP tidak ikut terhapus.')) { await exportsDb.remove(e.id); renderHome(); } }
  }
});

/* small dialogs */
function askName(cur) {
  return new Promise((res) => {
    $('#renameIn').value = cur; $('#smallScrim').hidden = false; $('#renameDlg').hidden = false; $('#renameIn').focus(); $('#renameIn').select();
    const done = (v) => { $('#smallScrim').hidden = true; $('#renameDlg').hidden = true; $('#renameOk').onclick = $('#renameCancel').onclick = $('#renameIn').onkeydown = null; res(v); };
    $('#renameOk').onclick = () => done($('#renameIn').value.trim().slice(0, 80) || null);
    $('#renameCancel').onclick = () => done(null);
    $('#renameIn').onkeydown = (e) => { if (e.key === 'Enter') $('#renameOk').onclick(); if (e.key === 'Escape') done(null); };
  });
}
function confirmBox(text, sub) {
  return new Promise((res) => {
    $('#confirmText').textContent = text; $('#confirmSub').textContent = sub || '';
    $('#smallScrim').hidden = false; $('#confirmDlg').hidden = false; $('#confirmNo').focus();
    const done = (v) => { $('#smallScrim').hidden = true; $('#confirmDlg').hidden = true; res(v); };
    $('#confirmYes').onclick = () => done(true); $('#confirmNo').onclick = () => done(false);
  });
}

/* manage mode */
$('#manageBtn').addEventListener('click', () => { managing = !managing; selected.clear(); renderHome(); });
$('#doneSel').addEventListener('click', () => { managing = false; selected.clear(); renderHome(); });
$('#selAll').addEventListener('click', async () => { (await projects.all()).forEach((p) => selected.add(p.id)); renderHome(); });
$('#delSel').addEventListener('click', async () => {
  if (!selected.size) return;
  if (!(await confirmBox(`Hapus ${selected.size} proyek?`, 'Salinan video di aplikasi juga dihapus.'))) return;
  gbusy('Menghapus…'); for (const id of selected) await projects.remove(id); gbusy('');
  selected.clear(); managing = false; renderHome();
});
$('#sortBtn').addEventListener('click', () => { sortAsc = !sortAsc; renderHome(); });
$('#viewToggle').addEventListener('click', () => { gridView = !gridView; try { localStorage.setItem('ifps.grid', gridView ? '1' : '0'); } catch (e) { /* ignore */ } renderHome(); });
$('#tabProj').addEventListener('click', () => { homeTab = 'proj'; renderHome(); });
$('#tabExp').addEventListener('click', () => { homeTab = 'exp'; managing = false; renderHome(); });
$('#homeHelp').addEventListener('click', openHelp);

/* new / import */
async function nextName() { const n = (await projects.all()).length + 1; return `Proyek ${n}`; }
$('#btnNew').addEventListener('click', async () => {
  const p = { id: uid(), name: await nextName(), created: Date.now(), updated: Date.now(), mediaId: null, P: clone(DEF_P), L: clone(DEF_L), T: 0 };
  await projects.put(p); openProject(p.id);
});
$('#importIn').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const p = { id: uid(), name: f.name.replace(/\.[^.]+$/, '').slice(0, 60) || (await nextName()), created: Date.now(), updated: Date.now(), mediaId: null, P: clone(DEF_P), L: clone(DEF_L), T: 0 };
  await projects.put(p);
  await openProject(p.id);
  await attachVideo(f);
});

/* ================= Editor: open / close ================= */
async function openProject(id) {
  const p = await projects.get(id); if (!p) { toast('Proyek tidak ditemukan.'); renderHome(); return; }
  project = p;
  P = { ...clone(DEF_P), ...(p.P || {}) }; L = { ...clone(DEF_L), ...(p.L || {}), interp: { ...DEF_L.interp, ...((p.L || {}).interp || {}) } };
  T = p.T || 0; eye = false; $('#tbEye').setAttribute('aria-pressed', 'false');
  $('#home').hidden = true; $('#app').hidden = false;
  pushLayer('editor', () => { closeProject(true); });
  sizeView(); clearView();
  src = null; engine = null;
  $('#empty').hidden = false; $('#nodeVideo').hidden = true; $('#badge').hidden = true; $('#badge2').hidden = true;
  select(p.mediaId ? 'video' : 'root'); refreshUI();
  if (p.mediaId) {
    gbusy('Membuka proyek…');
    try {
      const blob = await media.get(p.mediaId);
      if (!blob) throw new Error('Video proyek ini hilang dari penyimpanan. Tambahkan lagi dengan tombol +.');
      await loadSource(blob, p.mediaName || p.name);
    } catch (e) { toast(e.message || String(e), 5000); }
    gbusy('');
  }
}
function closeProject(fromPop) {
  if (exRunning) { toast('Ekspor sedang berjalan. Tunggu selesai atau hentikan dulu.'); return false; }
  stopAll();
  if (project) persist(true);
  if (src) { try { src.close(); } catch (e) { /* ignore */ } }
  src = null; engine = null; project = null;
  $('#app').hidden = true; $('#home').hidden = false;
  if (!fromPop) popLayer('editor');
  renderHome();
  return true;
}
$('#trHome').addEventListener('click', () => closeProject());

async function loadSource(blob, name) {
  stopAll();
  busy('Memuat video…');
  await lock(async () => {
    if (src) { try { src.close(); } catch (e) { /* ignore */ } src = null; }
    const s = await openSource(blob, name);
    src = s; engine = new Engine(s);
    $('#empty').hidden = true; $('#nodeVideo').hidden = false;
    $('#scrub').max = String(Math.max(0.01, s.endTime));
    T = Math.min(T, s.endTime); $('#scrub').value = String(T);
    const th = makeThumb(); th.draw(await s.frame(0));
    $('#thumb').getContext('2d').drawImage(th.c, 0, 32, 192, 128, 0, 0, 96, 64);
    if (project) {
      project.thumb = th.c.toDataURL('image/jpeg', 0.72);
      project.info = { w: s.w, h: s.h, fps: s.fps, dur: s.duration };
      persist(true);
    }
  }).catch((e) => { toast(e.message || String(e), 5000); });
  busy(''); sizeView(); refreshUI(); requestStill(0);
}
async function attachVideo(file) {
  if (!project) return;
  gbusy('Menyalin video ke proyek…');
  try {
    const old = project.mediaId;
    const id = await media.put(file);
    project.mediaId = id; project.mediaName = file.name; project.size = file.size;
    if (/^Proyek \d+$/.test(project.name)) project.name = file.name.replace(/\.[^.]+$/, '').slice(0, 60) || project.name;
    await persist(true);
    if (old && old !== id && !(await projects.all()).some((x) => x.mediaId === old)) await media.remove(old);
    gbusy('');
    T = 0;
    const blob = await media.get(id);
    await loadSource(blob || file, file.name);
    select('video');
    if (hasVideo()) toast(`Video dimuat: ${src.w}×${src.h}, ${fmtNum(src.fps)} fps`);
  } catch (e) {
    gbusy('');
    toast('Gagal menyimpan video: ' + (e.message || e) + '. Ruang penyimpanan mungkin penuh.', 6000);
  }
}

/* ================= Editor UI ================= */
let selectedNode = 'root';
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
  if (hasVideo()) {
    $('#srcFps').value = String(src.fps);
    $('#srcFps').readOnly = src.kind === 'decoder';
    $('#srcFps').title = src.kind === 'decoder' ? 'Dibaca dari file (rata-rata). Waktu tiap frame memakai timestamp asli.' : 'Koreksi jika salah';
    $('#srcRes').textContent = `${src.w} × ${src.h}`;
    $('#srcDur').textContent = `${src.duration.toFixed(2)} s`;
    const K = engine.outCount(P.fps, L.speed);
    $('#outInfo').textContent = `${P.fps} fps · ${(src.duration / L.speed).toFixed(1)} s · ${K} frame`;
    $('#tEnd').textContent = tc(src.endTime); $('#tStart').textContent = tc(0);
  }
  $('#tCur').textContent = tc(T);
  $('#exNote').textContent = !hasVideo() ? 'Tambahkan video dulu dengan tombol +.' :
    (L.speed === 1 ? '' : 'Audio tidak disertakan saat kecepatan diubah (slow-mo). ') +
    `Hasil: ${P.fps} fps, ${(src.duration / L.speed).toFixed(1)} detik. Anda boleh pindah ke aplikasi lain; progres tampil di status bar.`;
  $('#badge').hidden = !hasVideo();
  $('#badge').textContent = eye ? 'ASLI' : (L.interp.on ? `${P.fps} fps · Optical Flow X` : `${P.fps} fps · tanpa interpolasi`);
}
function select(which) {
  selectedNode = which;
  $('#nodeRoot').setAttribute('aria-selected', String(which === 'root'));
  $('#nodeVideo').setAttribute('aria-selected', String(which === 'video'));
  $('#pRoot').hidden = which !== 'root';
  $('#pVideo').hidden = which !== 'video';
  $('#tbName').textContent = which === 'root' ? 'Root' : 'Video';
}

/* ================= Still frame ================= */
let stillTimer = null;
function requestStill(delay = 60) {
  if (!hasVideo()) return;
  clearTimeout(stillTimer);
  stillTimer = setTimeout(() => {
    const my = ++gen;
    lock(async () => {
      if (my !== gen || !hasVideo()) return;
      const R = previewRenderer(); if (!R) return;
      const [pw, ph] = pvDims(); R.size(pw, ph);
      const interp = eye ? { ...L.interp, on: false } : L.interp;
      await engine.run(R, { outFps: P.fps, speed: 1, t0: T, count: 1, interp, fitMode: P.fit, cancelled: () => my !== gen });
      if (my !== gen) return;
      present(R.c, pw, ph);
    }).catch((e) => toast(e.message || String(e), 4000));
  }, delay);
}

/* ================= Smooth preview (render ~2 s, loop) ================= */
const loop = { frames: [], orig: new Map(), map: [], fps: 60, raf: 0, t0: 0 };
function stopAll() {
  gen++;
  cancelAnimationFrame(loop.raf); loop.raf = 0;
  for (const b of loop.frames) b && b.close && b.close();
  for (const b of loop.orig.values()) b && b.close && b.close();
  loop.frames = []; loop.orig = new Map();
  mode = 'still'; setPlayIcon(false); busy('');
}
async function smoothPreview() {
  if (!hasVideo()) return;
  stopAll();
  const my = ++gen;
  const end = src.endTime;
  if (T >= end - 0.05) T = 0;
  const span = Math.min(2 * L.speed, end - T);
  const K = engine.outCount(P.fps, L.speed, T, T + span);
  const [pw, ph] = pvDims();
  const R = previewRenderer(); if (!R) return;
  R.size(pw, ph);
  loop.map = []; loop.fps = P.fps;
  mode = 'loop'; setPlayIcon(true);
  const frames = [], orig = new Map();
  await lock(async () => {
    if (my !== gen) return;
    busy('Merender pratinjau 0%');
    const ok = await engine.run(R, {
      outFps: P.fps, speed: L.speed, t0: T, count: K, interp: L.interp, fitMode: P.fit,
      cancelled: () => my !== gen,
      onFrame: async (k, Tk, info) => {
        frames[k] = await createImageBitmap(R.c);
        loop.map[k] = { oi: info.t >= 1 - 1e-6 ? info.b : info.a, T: Tk };
        if (k % 4 === 0) { busy(`Merender pratinjau ${Math.round((k + 1) / K * 100)}%`); present(R.c, pw, ph); }
      }
    });
    busy('');
    if (!ok || my !== gen) return;
    const need = [...new Set(loop.map.map((m) => m.oi))].sort((a, b) => a - b);
    R.fit(src.w, src.h, P.fit);
    for (const oi of need) {
      if (my !== gen) return;
      R.upload(0, await src.frame(oi), oi); R.draw(0, 0, 0, 0);
      orig.set(oi, await createImageBitmap(R.c));
    }
    R.slot = [null, null];
  }).catch((e) => { toast(e.message || String(e), 4000); });
  if (my !== gen) { frames.forEach((b) => b && b.close()); orig.forEach((b) => b.close()); return; }
  loop.frames = frames; loop.orig = orig;
  loop.t0 = performance.now();
  const tick = (now) => {
    if (my !== gen) return;
    const n = loop.frames.length; if (!n) { stopAll(); return; }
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
function setPlayIcon(playing) {
  $('#playIcon').innerHTML = playing ? '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>' : '<path d="M7 5l12 7-12 7z"/>';
  $('#trPlay').setAttribute('aria-label', playing ? 'Jeda' : 'Putar');
}

/* ================= Export ================= */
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
    if (enc.encodeQueueSize > 16) await yieldTask();
  }
  await enc.flush(); enc.close();
  if (err || !chunks.length) return null;
  if (codec === 'opus') {
    let preSkip = 312, inputRate = sr;
    if (asc && asc.length >= 16 && String.fromCharCode(...asc.subarray(0, 8)) === 'OpusHead') { preSkip = asc[10] | (asc[11] << 8); inputRate = asc[12] | (asc[13] << 8) | (asc[14] << 16) | (asc[15] << 24); }
    return { codec, chunks, sampleRate: 48000, channels: ch, bitrate: cfg.bitrate, preSkip, inputRate };
  }
  return { codec, chunks, asc: asc || makeASC(sr, ch), sampleRate: sr, channels: ch, bitrate };
}
function exMsg(t, kind) { const m = $('#exMsg'); m.hidden = !t; m.textContent = t || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
const waitDequeue = (enc) => new Promise((r) => { let done = false; const fin = () => { if (!done) { done = true; enc.removeEventListener('dequeue', fin); r(); } }; enc.addEventListener('dequeue', fin); setTimeout(fin, 50); });

async function startExport() {
  if (exRunning) return;
  if (!hasVideo()) { exMsg('Tambahkan video dulu dengan tombol +.', 'err'); return; }
  if (typeof VideoEncoder === 'undefined') { exMsg('Perangkat ini belum mendukung encoder video (WebCodecs). Perbarui Android System WebView di Play Store.', 'err'); return; }
  stopAll();
  const [w, h] = outDims(), fps = P.fps, speed = L.speed;
  const bitrate = Math.min(150e6, Math.max(1e6, Math.round(w * h * fps * P.quality)));
  const pick = await pickVideoConfig(w, h, fps, bitrate);
  if (!pick) { exMsg(`Encoder untuk ${w}×${h} @ ${fps} fps tidak tersedia di perangkat ini. Turunkan resolusi atau FPS.`, 'err'); return; }
  exRunning = true; exCancel = false; result = null;
  $('#exStart').disabled = true; $('#exStop').disabled = false; $('#exDone').hidden = true; $('#exProg').hidden = false; exMsg('');
  $('#exBar').style.width = '0%';
  const K = engine.outCount(fps, speed);
  const outDur = K / fps;
  const title = project ? project.name : 'Video';
  await bg.start(`Mengekspor ${title}`, `${w}×${h} · ${fps} fps`);
  let wake = null; try { wake = await navigator.wakeLock?.request('screen'); } catch (e) { wake = null; }
  let ok = false, failMsg = '';
  try {
    await lock(async () => {
      // audio: copy AAC from the source when possible, otherwise re-encode
      let audio = null;
      if (pick.fmt === 'mp4' && P.audio && speed === 1) {
        audio = src.audioCopy(outDur);
        if (!audio && src.audioAny) { $('#exFrame').textContent = 'audio…'; audio = await encodeAudio(await decodeAudio(src.blob), outDur, P.abr); }
      }
      // encoded video is collected in ~4 MB Blob parts so memory stays low
      const meta = [], parts = []; let batch = [], batchBytes = 0, desc = null, encErr = null;
      const flushBatch = () => { if (batch.length) { parts.push(new Blob(batch)); batch = []; batchBytes = 0; } };
      const enc = new VideoEncoder({
        output: (chunk, m) => {
          const x = m && m.decoderConfig && m.decoderConfig.description;
          if (x && !desc) desc = ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice() : new Uint8Array(x).slice();
          const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d);
          meta.push({ size: d.length, key: chunk.type === 'key', ts: chunk.timestamp });
          if (pick.fmt === 'mp4') { batch.push(d); batchBytes += d.length; if (batchBytes > 4 * 1048576) flushBatch(); }
          else meta[meta.length - 1].d = d;
        },
        error: (e) => { encErr = e; }
      });
      enc.configure(pick.cfg);
      const gop = Math.max(1, Math.round(fps * 2)), t0 = performance.now();
      let lastUi = 0, lastBg = 0, k0 = 0, lostAt = null, retries = 0;
      let R = new Renderer(document.createElement('canvas'));
      while (true) {
        R.size(w, h); lostAt = null;
        const done = await engine.run(R, {
          outFps: fps, speed, t0: 0, count: K, k0, interp: L.interp, fitMode: P.fit,
          cancelled: () => exCancel || !!encErr,
          onFrame: async (k) => {
            if (R.gl.isContextLost()) { lostAt = k; return false; }
            const fr = new VideoFrame(R.c, { timestamp: Math.round(k * 1e6 / fps), duration: Math.round(1e6 / fps) });
            enc.encode(fr, { keyFrame: k % gop === 0 || k === k0 }); fr.close();
            while (enc.encodeQueueSize > 4) await waitDequeue(enc);
            const now = performance.now();
            if (now - lastUi > 300 || k === K - 1) {
              lastUi = now;
              const el = (now - t0) / 1000, rate = (k + 1 - 0) / el, rem = (K - k - 1) / Math.max(rate, 1e-3);
              const pct = Math.round((k + 1) / K * 100);
              $('#exBar').style.width = ((k + 1) / K * 100).toFixed(1) + '%';
              $('#exFrame').textContent = `${k + 1}/${K}`;
              $('#exSpeed').textContent = `${rate.toFixed(1)} fps`;
              $('#exEta').textContent = fmtDur(rem);
              if (!document.hidden && k % 3 === 0) present(R.c, w, h);
              if (now - lastBg > 1000) { lastBg = now; bg.update(k + 1, K, `${pct}% · ${k + 1}/${K} frame · sisa ${fmtDur(rem)}`); }
              await yieldTask();
            }
          }
        });
        if (done) break;
        if (lostAt != null && retries < 5 && !exCancel && !encErr) {
          // GPU context lost (app was in the background): rebuild and continue from this frame
          retries++; k0 = lostAt;
          await sleep(300);
          try { R = new Renderer(document.createElement('canvas')); } catch (e) { throw new Error('GPU tidak tersedia lagi. Coba ekspor ulang.'); }
          continue;
        }
        try { enc.close(); } catch (e) { /* closed */ }
        if (encErr) throw encErr;
        failMsg = 'Ekspor dihentikan.'; return;
      }
      await enc.flush(); enc.close(); flushBatch();
      if (encErr) throw encErr;
      bg.update(K, K, 'Menyusun file…');
      let blob;
      if (pick.fmt === 'mp4') {
        if (!desc) throw new Error('Encoder tidak memberikan konfigurasi H.264.');
        blob = makeMp4({ chunks: meta, parts, desc, w, h, fps }, audio);
      } else blob = makeWebm(meta, pick.cfg.codec, w, h, fps);
      const base = (title || 'video').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 60) || 'video';
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      const name = `${base}_${fps}fps${speed < 1 ? '_slowmo' : ''}_${stamp}.${pick.fmt}`;
      result = { blob, name, loc: null };
      const secs = (performance.now() - t0) / 1000;
      let where = '';
      if (isNative) {
        $('#exFrame').textContent = 'menyimpan…';
        bg.update(0, 0, 'Menyimpan ke penyimpanan HP…');
        try { result.loc = await saveToDevice(name, blob, (f) => { $('#exBar').style.width = (f * 100).toFixed(0) + '%'; }); where = ` Tersimpan di ${result.loc.label}.`; }
        catch (e) { where = ' Belum tersimpan otomatis, gunakan Bagikan.'; }
      }
      await exportsDb.put({ id: uid(), name, date: Date.now(), size: blob.size, w, h, fps, loc: result.loc, label: result.loc ? result.loc.label : `${w}×${h} · ${fps} fps`, thumb: project && project.thumb, projectId: project && project.id });
      exMsg(`Selesai: ${name} (${fmtSize(blob.size)}${audio ? ', dengan audio' : ''}) dalam ${fmtDur(secs)}.${where}`, 'ok');
      $('#exDone').hidden = false;
      ok = true;
    });
  } catch (e) {
    failMsg = 'Ekspor gagal: ' + (e && e.message || e);
  } finally {
    exRunning = false; $('#exStart').disabled = false; $('#exStop').disabled = true;
    try { wake && wake.release(); } catch (e) { /* ignore */ }
    if (failMsg) exMsg(failMsg, failMsg.includes('gagal') ? 'err' : '');
    await bg.stop(ok ? 'Ekspor selesai' : (failMsg.includes('gagal') ? 'Ekspor gagal' : ''), ok ? result.name : failMsg);
    if (pvR) pvR.slot = [null, null];
  }
}

$('#exSave').addEventListener('click', async () => {
  if (!result) return;
  if (!isNative) { downloadBlob(result.blob, result.name); return; }
  try { exMsg('Menyimpan…'); result.loc = await saveToDevice(result.name, result.blob); exMsg(`Tersimpan di ${result.loc.label}`, 'ok'); }
  catch (e) { exMsg('Tidak bisa menulis ke penyimpanan. Gunakan Bagikan lalu pilih Simpan ke Files/Drive.', 'err'); }
});
$('#exShare').addEventListener('click', async () => {
  if (!result) return;
  if (!isNative) { if (navigator.share && navigator.canShare && navigator.canShare({ files: [new File([result.blob], result.name)] })) { try { await navigator.share({ files: [new File([result.blob], result.name, { type: result.blob.type })] }); } catch (e) { /* cancelled */ } } else downloadBlob(result.blob, result.name); return; }
  try { await shareFile(result.loc, result.name, result.blob); } catch (e) { if (!/cancel/i.test(String(e && e.message))) exMsg('Gagal membagikan: ' + (e.message || e), 'err'); }
});

/* ================= Optical Flow X dialog & menu ================= */
function openOfx() {
  closeMenu();
  const set = (name, v) => { const r = document.querySelector(`input[name="${name}"][value="${v}"]`); if (r) r.checked = true; };
  set('usage', L.interp.usage); set('blending', L.interp.blending); set('hd', L.interp.hd ? 1 : 0); set('dedupe', L.interp.dedupe ? 1 : 0);
  $('#sens').value = String(L.interp.sens); $('#sensOut').textContent = fmtNum(L.interp.sens);
  $('#dlgScrim').hidden = false; $('#ofx').hidden = false; $('#ofxEnable').focus();
  pushLayer('ofx', () => { hideOfx(); });
}
function hideOfx() { $('#dlgScrim').hidden = true; $('#ofx').hidden = true; }
function closeOfx() { hideOfx(); popLayer('ofx'); }
function readOfx(on) {
  const get = (n) => document.querySelector(`input[name="${n}"]:checked`).value;
  L.interp = { on, usage: get('usage'), blending: get('blending'), hd: get('hd') === '1', dedupe: get('dedupe') === '1', sens: +$('#sens').value };
  persist(); closeOfx(); refreshUI(); stopAll(); requestStill(0);
  toast(on ? 'Optical Flow X aktif' : 'Time Interpolation dimatikan');
}
function openMenu() {
  if (!hasVideo()) { toast('Tambahkan video dulu dengan tombol +'); return; }
  select('video');
  const r = $('#tbMenu').getBoundingClientRect(), m = $('#layerMenu');
  m.hidden = false; $('#menuScrim').hidden = false;
  m.style.left = Math.min(window.innerWidth - m.offsetWidth - 8, Math.max(8, r.left)) + 'px';
  m.style.top = Math.max(8, r.top - m.offsetHeight - 6) + 'px';
  $('#miInterp').focus();
}
function closeMenu() { $('#layerMenu').hidden = true; $('#menuScrim').hidden = true; }
function openHelp() { $('#helpSheet').hidden = false; pushLayer('help', () => { $('#helpSheet').hidden = true; }); }
function openExport() { stopAll(); refreshUI(); $('#exportSheet').hidden = false; pushLayer('export', () => { if (exRunning) { toast('Ekspor berjalan. Hentikan dulu (■) untuk keluar.'); return false; } $('#exportSheet').hidden = true; requestStill(0); }); }

/* ================= Wiring ================= */
$('#fileIn').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) attachVideo(f); });
$('#nodeRoot').addEventListener('click', () => select('root'));
$('#nodeVideo').addEventListener('click', () => select('video'));
$('#tbRoot').addEventListener('click', () => select('root'));
$('#tbMenu').addEventListener('click', openMenu);
$('#menuScrim').addEventListener('click', closeMenu);
$('#miInterp').addEventListener('click', openOfx);
$('#rowInterp').addEventListener('click', openOfx);
$('#miReplace').addEventListener('click', () => { closeMenu(); $('#fileIn').click(); });
$('#miDelete').addEventListener('click', async () => {
  closeMenu();
  if (!(await confirmBox('Hapus video dari proyek?', 'Pengaturan proyek tetap disimpan.'))) return;
  stopAll(); if (src) src.close(); src = null; engine = null;
  if (project && project.mediaId) { const old = project.mediaId; project.mediaId = null; project.thumb = null; project.info = null; project.size = 0; await persist(true); if (!(await projects.all()).some((x) => x.mediaId === old)) await media.remove(old); }
  $('#nodeVideo').hidden = true; $('#empty').hidden = false; $('#badge').hidden = true; $('#badge2').hidden = true;
  clearView(); select('root'); refreshUI();
});
$('#dlgScrim').addEventListener('click', closeOfx);
$('#ofxEnable').addEventListener('click', () => readOfx(true));
$('#ofxDisable').addEventListener('click', () => readOfx(false));
$('#sens').addEventListener('input', (e) => { $('#sensOut').textContent = fmtNum(+e.target.value); });
$('#tbEye').addEventListener('click', () => {
  eye = !eye; $('#tbEye').setAttribute('aria-pressed', String(eye)); refreshUI();
  if (mode === 'still') requestStill(0);
});
const onProject = () => { persist(); refreshUI(); stopAll(); requestStill(0); };
$('#ratio').addEventListener('change', (e) => { P.ratio = e.target.value; onProject(); });
$('#resShort').addEventListener('change', (e) => { P.short = +e.target.value; onProject(); });
$('#fps').addEventListener('change', (e) => { P.fps = +e.target.value; onProject(); });
$('#pvRes').addEventListener('change', (e) => { P.pvRes = +e.target.value; onProject(); });
$('#fitMode').addEventListener('change', (e) => { P.fit = e.target.value; onProject(); });
$('#speed').addEventListener('change', (e) => { L.speed = +e.target.value; persist(); refreshUI(); stopAll(); });
$('#srcFps').addEventListener('change', (e) => {
  const v = +String(e.target.value).replace(',', '.');
  if (!hasVideo() || src.kind === 'decoder' || !(v >= 1 && v <= 240)) { refreshUI(); return; }
  src.fps = v; engine = new Engine(src);
  $('#scrub').max = String(Math.max(0.01, src.endTime));
  refreshUI(); stopAll(); requestStill(0);
});
$('#quality').addEventListener('change', (e) => { P.quality = +e.target.value; persist(); });
$('#audioOn').addEventListener('change', (e) => { P.audio = +e.target.value; persist(); });
$('#abr').addEventListener('change', (e) => { P.abr = +e.target.value; persist(); });
$('#scrub').addEventListener('input', (e) => {
  if (mode !== 'still') stopAll();
  T = +e.target.value; $('#tCur').textContent = tc(T); $('#badge2').hidden = true;
  persist(); requestStill(90);
});
$('#trPlay').addEventListener('click', () => {
  if (!hasVideo()) { toast('Tambahkan video dulu dengan tombol +'); return; }
  if (mode !== 'still') { stopAll(); requestStill(0); return; }
  smoothPreview();
});
$('#smoothPreview').addEventListener('click', () => { if (!hasVideo()) return; if (!L.interp.on) toast('Time Interpolation sedang Off, pratinjau tanpa interpolasi.'); smoothPreview(); });
const step = (d) => {
  if (!hasVideo()) return; stopAll();
  T = Math.max(0, Math.min(src.endTime, T + d * L.speed / P.fps)); $('#scrub').value = String(T); $('#tCur').textContent = tc(T);
  persist(); requestStill(0);
};
$('#trPrev').addEventListener('click', () => step(-1));
$('#trNext').addEventListener('click', () => step(1));
$('#trExport').addEventListener('click', openExport);
$('#openExport').addEventListener('click', openExport);
$('#exBack').addEventListener('click', () => { if (exRunning) { toast('Ekspor berjalan. Hentikan dulu (■) untuk keluar.'); return; } $('#exportSheet').hidden = true; popLayer('export'); requestStill(0); });
$('#exStart').addEventListener('click', startExport);
$('#exStop').addEventListener('click', () => { exCancel = true; });
$('#trHelp').addEventListener('click', openHelp);
$('#helpBack').addEventListener('click', () => { $('#helpSheet').hidden = true; popLayer('help'); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#ofx').hidden) closeOfx(); else if (!$('#layerMenu').hidden) closeMenu();
});
window.addEventListener('resize', () => { if ($('#app').hidden) return; sizeView(); if (mode === 'still') requestStill(0); });
document.addEventListener('visibilitychange', () => {
  // previews pause in the background; exports keep running
  if (document.hidden) { if (mode !== 'still' && !exRunning) stopAll(); if (project) persist(true); }
});
window.addEventListener('pagehide', () => { if (project) persist(true); });

if (!isNative) $('#exSave').textContent = 'Unduh video';
persistStorage();
renderHome();
window.__app = { get P() { return P; }, get L() { return L; }, get T() { return T; }, get src() { return src; }, get result() { return result; }, openProject, attachVideo, startExport, smoothPreview, renderHome };
