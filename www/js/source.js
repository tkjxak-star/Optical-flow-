// Video sources.
//  - DecoderSource: demuxes MP4/MOV and decodes with WebCodecs VideoDecoder.
//    Sequential, frame-exact, uses real timestamps (handles variable frame rate),
//    keeps working while the app is in the background, recovers if the
//    system reclaims the decoder.
//  - ElementSource: <video> + seeking, fallback for other containers/codecs.
// Both expose: w, h, fps, count, duration, name, time(i), indexAt(t), endTime,
// frame(i) -> drawable valid until the next frame() call, audioTrack, close().

import { demuxMp4 } from './demux.js';

const yieldTask = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });

export async function openSource(blob, name) {
  if (typeof VideoDecoder !== 'undefined') {
    try { const s = new DecoderSource(); await s.open(blob, name); return s; }
    catch (e) { console.warn('Decoder path unavailable, falling back:', e && e.message); }
  }
  const s = new ElementSource(); await s.open(blob, name); return s;
}

export class DecoderSource {
  async open(blob, name) {
    const d = await demuxMp4(blob);
    const v = d.video;
    if (!v || !v.codec) throw new Error('Codec video tidak dikenali.');
    const cfg = { codec: v.codec, codedWidth: v.codedWidth, codedHeight: v.codedHeight };
    if (v.description) cfg.description = v.description;
    const sup = await VideoDecoder.isConfigSupported(cfg);
    if (!sup.supported) throw new Error('Codec ' + v.codec + ' tidak didukung decoder.');
    this.kind = 'decoder';
    this.blob = blob; this.name = name || 'video'; this.cfg = cfg; this.v = v;
    const n = v.n;
    // presentation order
    let minC = Infinity; for (let i = 0; i < n; i++) if (v.cts[i] < minC) minC = v.cts[i];
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => v.cts[a] - v.cts[b]);
    this.p2d = Int32Array.from(order);
    this.d2p = new Int32Array(n); order.forEach((di, pi) => { this.d2p[di] = pi; });
    this.t = new Float64Array(n);
    this.us = new Float64Array(n); // decoder timestamps (µs) per decode index
    for (let pi = 0; pi < n; pi++) { const di = order[pi]; this.t[pi] = (v.cts[di] - minC) / v.timescale; }
    for (let di = 0; di < n; di++) this.us[di] = Math.round((v.cts[di] - minC) / v.timescale * 1e6);
    this.tsMap = new Map(); for (let di = 0; di < n; di++) this.tsMap.set(this.us[di], this.d2p[di]);
    this.count = n;
    const lastDur = v.dur[order[n - 1]] / v.timescale || (n > 1 ? this.t[n - 1] - this.t[n - 2] : 1 / 30);
    this.duration = this.t[n - 1] + lastDur;
    this.fps = n > 1 ? Math.round((n - 1) / (this.t[n - 1] - this.t[0] || 1) * 100) / 100 : 30;
    this.rot = v.rotation;
    const sw = v.codedWidth, sh = v.codedHeight;
    this.w = this.rot % 180 ? sh : sw; this.h = this.rot % 180 ? sw : sh;
    this.audioTrack = d.audio && d.audio.aac ? d.audio : null;
    this.audioAny = !!d.audio;
    this.out = new Map(); this.dec = null; this.err = null; this.served = -1; this.last = null;
    if (this.rot) { this.rc = document.createElement('canvas'); this.rc.width = this.w; this.rc.height = this.h; this.rctx = this.rc.getContext('2d'); }
    // probe the first frame so failures surface now, not mid-export
    await this.frame(0);
  }
  get endTime() { return this.t[this.count - 1]; }
  time(i) { return this.t[Math.max(0, Math.min(this.count - 1, i))]; }
  indexAt(T) {
    let lo = 0, hi = this.count - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.t[m] <= T + 1e-6) lo = m; else hi = m - 1; }
    return lo;
  }
  _wake() { const w = this._w; this._w = null; if (w) w(); }
  _reset(fromD) {
    try { if (this.dec && this.dec.state !== 'closed') this.dec.close(); } catch (e) { /* already closed */ }
    for (const f of this.out.values()) f.close();
    this.out.clear();
    this.err = null;
    this.dec = new VideoDecoder({
      output: (f) => {
        const pi = this.tsMap.get(f.timestamp);
        if (pi === undefined || pi < this.want) f.close(); else { const old = this.out.get(pi); if (old) old.close(); this.out.set(pi, f); }
        this._wake();
      },
      error: (e) => { this.err = e; this._wake(); }
    });
    this.dec.ondequeue = () => this._wake();
    this.dec.configure(this.cfg);
    this.dPos = fromD; this.flushed = false;
  }
  _keyBefore(di) { const k = this.v.key; while (di > 0 && !k[di]) di--; return di; }
  async _feed() {
    const v = this.v, di = this.dPos++;
    const buf = await this.blob.slice(v.offset[di], v.offset[di] + v.sizes[di]).arrayBuffer();
    if (!this.dec || this.dec.state === 'closed') return;
    this.dec.decode(new EncodedVideoChunk({ type: v.key[di] ? 'key' : 'delta', timestamp: this.us[di], duration: Math.round(v.dur[di] / v.timescale * 1e6), data: buf }));
  }
  async _pump(i) {
    for (let guard = 0; !this.out.has(i); guard++) {
      if (this.err) throw this.err;
      if (this.dPos < this.count) {
        if (this.dec.decodeQueueSize < 6) { await this._feed(); continue; }
        await Promise.race([new Promise((r) => { this._w = r; }), new Promise((r) => setTimeout(r, 40))]);
      } else if (!this.flushed) { this.flushed = true; await this.dec.flush(); }
      else throw new Error('Frame ' + i + ' tidak ditemukan.');
      if (guard % 64 === 63) await yieldTask();
    }
  }
  async frame(i) {
    i = Math.max(0, Math.min(this.count - 1, i));
    if (this.last) { this.last.close(); this.last = null; }
    this.want = i;
    for (const [k, f] of this.out) if (k < i) { f.close(); this.out.delete(k); }
    if (!this.out.has(i)) {
      const di = this.p2d[i];
      const broken = !this.dec || this.dec.state === 'closed' || this.err;
      const far = i <= this.served || i - this.served > 90 || this.dPos <= this._keyBefore(di) - 1;
      if (broken || far) this._reset(this._keyBefore(di));
      try { await this._pump(i); }
      catch (e) {
        // decoder lost (e.g. reclaimed in background): rebuild once and retry
        this._reset(this._keyBefore(di));
        await this._pump(i);
      }
    }
    const f = this.out.get(i); this.out.delete(i); this.served = i;
    if (!this.rot) { this.last = f; return f; }
    const c = this.rctx, W = this.w, H = this.h;
    c.save(); c.translate(W / 2, H / 2); c.rotate(this.rot * Math.PI / 180);
    const fw = f.displayWidth, fh = f.displayHeight;
    c.drawImage(f, -fw / 2, -fh / 2, fw, fh); c.restore();
    f.close();
    return this.rc;
  }
  /** Audio samples of the source as Blob slices (AAC only), trimmed to `until` seconds. */
  audioCopy(until) {
    const a = this.audioTrack; if (!a) return null;
    const chunks = [], parts = [];
    for (let i = 0; i < a.n; i++) {
      if (a.dts[i] / a.timescale >= until) break;
      chunks.push({ size: a.sizes[i], dur: a.dur[i] });
      parts.push(this.blob.slice(a.offset[i], a.offset[i] + a.sizes[i]));
    }
    return { codec: 'aac', chunks, parts, asc: a.asc, sampleRate: a.sampleRate, timescale: a.timescale, channels: a.channels, bitrate: 128000 };
  }
  close() {
    try { if (this.dec && this.dec.state !== 'closed') this.dec.close(); } catch (e) { /* closed */ }
    for (const f of this.out.values()) f.close(); this.out.clear();
    if (this.last) { this.last.close(); this.last = null; }
  }
}

export class ElementSource {
  constructor() {
    const v = this.v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
    document.body.appendChild(v);
    this.kind = 'element';
  }
  get count() { return Math.max(2, Math.floor(this.duration * this.fps + 1e-3)); }
  get endTime() { return (this.count - 1) / this.fps; }
  time(i) { return Math.max(0, Math.min(this.count - 1, i)) / this.fps; }
  indexAt(T) { return Math.max(0, Math.min(this.count - 1, Math.floor(T * this.fps + 1e-6))); }
  async open(blob, name) {
    const v = this.v;
    this.blob = blob; this.name = name || 'video'; this.url = URL.createObjectURL(blob);
    v.src = this.url;
    await new Promise((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error('Video ini tidak bisa dibaca. Coba MP4 (H.264/HEVC) atau WebM.'));
    });
    let dur = v.duration;
    if (!isFinite(dur)) { v.currentTime = 1e9; await new Promise((r) => v.addEventListener('seeked', r, { once: true })); dur = v.duration; }
    this.w = v.videoWidth; this.h = v.videoHeight; this.duration = dur;
    await this.seek(0);
    this.fps = (await this.detectFps()) || 30;
    await this.seek(0);
    this.audioTrack = null; this.audioAny = true;
  }
  seek(t) {
    const v = this.v;
    return new Promise((res) => {
      if (Math.abs(v.currentTime - t) < 1e-6 && v.readyState >= 2) return res();
      let done = false;
      const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); clearTimeout(to); res(); };
      const to = setTimeout(fin, 4000);
      v.addEventListener('seeked', fin);
      v.currentTime = t;
    });
  }
  async frame(i) {
    await this.seek(Math.min((Math.max(0, i) + 0.5) / this.fps, this.duration - 0.001));
    return this.v;
  }
  detectFps() {
    const v = this.v;
    return new Promise((res) => {
      if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return res(null);
      const times = []; let done = false;
      const fin = () => {
        if (done) return; done = true; v.pause();
        const d = []; for (let i = 1; i < times.length; i++) { const x = times[i] - times[i - 1]; if (x > 1e-4) d.push(x); }
        if (d.length < 4) return res(null);
        d.sort((a, b) => a - b);
        const f = 1 / d[Math.floor(d.length * 0.25)];
        let bestC = 0, bestE = 0.03;
        for (const c of [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 144, 240]) { const e = Math.abs(f - c) / c; if (e < bestE) { bestE = e; bestC = c; } }
        res(bestC || Math.round(f * 100) / 100);
      };
      const cb = (now, meta) => { times.push(meta.mediaTime); if (times.length < 30 && !v.ended) v.requestVideoFrameCallback(cb); else fin(); };
      v.requestVideoFrameCallback(cb);
      v.play().catch(() => fin());
      setTimeout(fin, 3000);
    });
  }
  audioCopy() { return null; }
  close() { try { this.v.pause(); this.v.removeAttribute('src'); this.v.load(); this.v.remove(); } catch (e) { /* ignore */ } if (this.url) URL.revokeObjectURL(this.url); }
}

/** Decode the whole soundtrack (fallback when the audio cannot be copied). */
export async function decodeAudio(blob) {
  try {
    if (blob.size > 250 * 1048576) return null; // avoid running out of memory on huge files
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
    const ctx = new AC({ sampleRate: 48000 });
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close && ctx.close();
    return buf && buf.length ? buf : null;
  } catch (e) { return null; }
}

const gcan = document.createElement('canvas');
const gctx = gcan.getContext('2d', { willReadFrequently: true });
export function workDims(w, h, work) {
  const gw = Math.max(64, Math.round(Math.min(work, w) / 8) * 8);
  const gh = Math.max(40, Math.round(gw * h / w / 8) * 8);
  return [gw, gh];
}
export function grayOf(src, gw, gh) {
  if (gcan.width !== gw) gcan.width = gw;
  if (gcan.height !== gh) gcan.height = gh;
  gctx.drawImage(src, 0, 0, gw, gh);
  const d = gctx.getImageData(0, 0, gw, gh).data, g = new Float32Array(gw * gh);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  return g;
}
export function meanDiff(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }
export { yieldTask };
