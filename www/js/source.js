// Video source: loading, frame-rate detection, frame-accurate seeking,
// downscaled gray frames for flow, and audio decoding.

export class VideoSource {
  constructor() {
    const v = this.v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
    document.body.appendChild(v);
    this.file = null; this.url = null;
    this.w = 0; this.h = 0; this.fps = 30; this.duration = 0;
  }
  get count() { return Math.max(2, Math.floor(this.duration * this.fps + 1e-3)); }

  async open(file) {
    const v = this.v;
    if (this.url) URL.revokeObjectURL(this.url);
    this.file = file; this.url = URL.createObjectURL(file);
    v.src = this.url;
    await new Promise((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error('Video ini tidak bisa dibaca. Coba MP4 (H.264) atau WebM.'));
    });
    let dur = v.duration;
    if (!isFinite(dur)) { v.currentTime = 1e9; await new Promise((r) => v.addEventListener('seeked', r, { once: true })); dur = v.duration; }
    this.w = v.videoWidth; this.h = v.videoHeight; this.duration = dur;
    await this.seek(0);
    this.fps = (await this.detectFps()) || 30;
    await this.seek(0);
    this.name = file.name || 'video';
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

  /** Seek to source frame i; resolves to the <video> element showing it. */
  async frame(i) {
    await this.seek(Math.min((i + 0.5) / this.fps, this.duration - 0.001));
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
        let f = 1 / d[Math.floor(d.length * 0.25)];
        let bestC = 0, bestE = 0.03;
        for (const c of [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 144, 240]) {
          const e = Math.abs(f - c) / c; if (e < bestE) { bestE = e; bestC = c; }
        }
        res(bestC || Math.round(f * 100) / 100);
      };
      const cb = (now, meta) => { times.push(meta.mediaTime); if (times.length < 30 && !v.ended) v.requestVideoFrameCallback(cb); else fin(); };
      v.requestVideoFrameCallback(cb);
      v.play().catch(() => fin());
      setTimeout(fin, 3000);
    });
  }

  /** Decode the soundtrack to an AudioBuffer (null when there is none). */
  async audio() {
    if (!this.file) return null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      const ctx = new AC({ sampleRate: 48000 });
      const buf = await ctx.decodeAudioData(await this.file.arrayBuffer());
      ctx.close && ctx.close();
      return buf && buf.length ? buf : null;
    } catch (e) { return null; }
  }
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
