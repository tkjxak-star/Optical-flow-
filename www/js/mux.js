// Minimal MP4 (H.264 + optional AAC) and WebM (VP9/VP8) muxers for WebCodecs output.

function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let k = 0;
  for (const p of parts) { o.set(p, k); k += p.length; }
  return o;
}
const B = (arr) => new Uint8Array(arr);
const u32 = (v) => B([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u16 = (v) => B([(v >> 8) & 255, v & 255]);
const str = (s) => B([...s].map((c) => c.charCodeAt(0)));
const zero = (k) => new Uint8Array(k);
const box = (type, ...parts) => { const body = concat(parts); return concat([u32(body.length + 8), str(type), body]); };
const MATRIX = concat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32));
const be32 = (vals) => { const o = new Uint8Array(vals.length * 4); const d = new DataView(o.buffer); vals.forEach((v, i) => d.setUint32(i * 4, v)); return o; };

function sampleTables(chunks, delta, off) {
  const n = chunks.length;
  const keys = []; chunks.forEach((c, i) => { if (c.key) keys.push(i + 1); });
  // run-length time-to-sample table (per-sample durations when given)
  const runs = [];
  for (const c of chunks) { const d = c.dur || delta; if (runs.length && runs[runs.length - 1][1] === d) runs[runs.length - 1][0]++; else runs.push([1, d]); }
  return [
    box('stts', u32(0), u32(runs.length), be32(runs.flat())),
    ...(keys.length && keys.length < n ? [box('stss', u32(0), u32(keys.length), be32(keys))] : []),
    box('stsc', u32(0), u32(1), u32(1), u32(n), u32(1)),
    box('stsz', u32(0), u32(0), u32(n), be32(chunks.map((c) => c.size != null ? c.size : c.d.length))),
    box('stco', u32(0), u32(1), u32(off))
  ];
}
function esds(asc, bitrate) {
  const dsi = concat([B([0x05, asc.length]), asc]);
  const dcd = concat([B([0x04, 13 + dsi.length, 0x40, 0x15, 0, 0, 0]), u32(bitrate), u32(bitrate), dsi]);
  const sl = B([0x06, 1, 0x02]);
  const es = concat([B([0x03, 3 + dcd.length + sl.length, 0, 2, 0]), dcd, sl]);
  return box('esds', u32(0), es);
}

function audioEntry(a) {
  const head = [zero(6), u16(1), zero(8), u16(a.channels), u16(16), u16(0), u16(0), u32(a.sampleRate * 65536 >>> 0)];
  if (a.codec === 'opus') {
    // dOps (big-endian): version, channels, pre-skip, input rate, gain, mapping family
    const dops = concat([B([0, a.channels]), u16(a.preSkip || 312), u32(a.inputRate || a.sampleRate), u16(0), B([0])]);
    return box('Opus', ...head, box('dOps', dops));
  }
  return box('mp4a', ...head, esds(a.asc, a.bitrate));
}

/**
 * video: {chunks:[{size,key}], parts:[Blob|Uint8Array...] (sample data in order), desc, w, h, fps}
 *        (or chunks:[{d,key}] without parts)
 * audio: null | {codec:'aac'|'opus', chunks:[{size|d, dur}], parts?, asc, sampleRate, timescale?, channels, bitrate, preSkip}
 */
export function makeMp4(video, audio) {
  const VTS = 90000, vDelta = Math.round(VTS / video.fps), vn = video.chunks.length;
  const vDurMs = Math.round(vn / video.fps * 1000);
  const aTs = audio ? (audio.timescale || audio.sampleRate) : 1;
  const aSamples = audio ? audio.chunks.reduce((a, c) => a + (c.dur || 1024), 0) : 0;
  const aDurMs = audio ? Math.round(aSamples / aTs * 1000) : 0;
  const durMs = Math.max(vDurMs, aDurMs);
  const sz = (c) => (c.size != null ? c.size : c.d.length);
  let vBytes = 0; for (const c of video.chunks) vBytes += sz(c);
  let aBytes = 0; if (audio) for (const c of audio.chunks) aBytes += sz(c);

  const moov = (vOff, aOff) => box('moov',
    box('mvhd', u32(0), u32(0), u32(0), u32(1000), u32(durMs), u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), MATRIX, zero(24), u32(audio ? 3 : 2)),
    box('trak',
      box('tkhd', u32(3), u32(0), u32(0), u32(1), u32(0), u32(vDurMs), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(video.w * 65536), u32(video.h * 65536)),
      box('mdia',
        box('mdhd', u32(0), u32(0), u32(0), u32(VTS), u32(vDelta * vn), u16(0x55c4), u16(0)),
        box('hdlr', u32(0), u32(0), str('vide'), zero(12), str('VideoHandler'), zero(1)),
        box('minf',
          box('vmhd', u32(1), zero(8)),
          box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))),
          box('stbl',
            box('stsd', u32(0), u32(1),
              box('avc1', zero(6), u16(1), zero(16), u16(video.w), u16(video.h), u32(0x00480000), u32(0x00480000), u32(0), u16(1), zero(32), u16(0x18), u16(0xffff),
                box('avcC', video.desc))),
            ...sampleTables(video.chunks, vDelta, vOff))))),
    ...(audio ? [box('trak',
      box('tkhd', u32(3), u32(0), u32(0), u32(2), u32(0), u32(aDurMs), u32(0), u32(0), u16(0), u16(1), u16(0x0100), u16(0), MATRIX, u32(0), u32(0)),
      box('mdia',
        box('mdhd', u32(0), u32(0), u32(0), u32(aTs), u32(aSamples), u16(0x55c4), u16(0)),
        box('hdlr', u32(0), u32(0), str('soun'), zero(12), str('SoundHandler'), zero(1)),
        box('minf',
          box('smhd', u32(0), u16(0), u16(0)),
          box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))),
          box('stbl',
            box('stsd', u32(0), u32(1),
              audioEntry(audio)),
            ...sampleTables(audio.chunks, 1024, aOff)))))] : []));

  const ftyp = box('ftyp', str('isom'), u32(512), str('isom'), str('iso2'), str('avc1'), str('mp41'));
  const m0 = moov(0, 0);
  const vOff = ftyp.length + m0.length + 8;
  const mv = moov(vOff, vOff + vBytes);
  const parts = [ftyp, mv, u32(vBytes + aBytes + 8), str('mdat'), ...(video.parts || video.chunks.map((c) => c.d))];
  if (audio) parts.push(...(audio.parts || audio.chunks.map((c) => c.d)));
  return new Blob(parts, { type: 'video/mp4' });
}

export function makeWebm(chunks, codec, w, h, fps) {
  const idB = (id) => { const a = []; while (id > 0) { a.unshift(id & 255); id = Math.floor(id / 256); } return new Uint8Array(a); };
  const vint = (n) => { for (let len = 1; len <= 8; len++) { if (n < Math.pow(2, 7 * len) - 1) { const b = new Uint8Array(len); let v = n; for (let i = len - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); } b[0] |= 1 << (8 - len); return b; } } throw new Error('size'); };
  const uint = (v) => { const a = []; do { a.unshift(v % 256); v = Math.floor(v / 256); } while (v > 0); return new Uint8Array(a); };
  const f64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return b; };
  const s = (t) => new TextEncoder().encode(t);
  const len = (parts) => parts.reduce((a, p) => a + p.length, 0);
  const E = (id, parts) => { if (!Array.isArray(parts)) parts = [parts]; return [idB(id), vint(len(parts)), ...parts]; };
  const ebml = E(0x1A45DFA3, [...E(0x4286, uint(1)), ...E(0x42F7, uint(1)), ...E(0x42F2, uint(4)), ...E(0x42F3, uint(8)), ...E(0x4282, s('webm')), ...E(0x4287, uint(4)), ...E(0x4285, uint(2))]);
  const info = E(0x1549A966, [...E(0x2AD7B1, uint(1000000)), ...E(0x4D80, s('Interpolator FPS')), ...E(0x5741, s('Interpolator FPS')), ...E(0x4489, f64(chunks.length / fps * 1000))]);
  const tracks = E(0x1654AE6B, E(0xAE, [...E(0xD7, uint(1)), ...E(0x73C5, uint(1)), ...E(0x83, uint(1)), ...E(0x9C, uint(0)), ...E(0x86, s(codec.startsWith('vp09') ? 'V_VP9' : 'V_VP8')), ...E(0x23E383, uint(Math.round(1e9 / fps))), ...E(0xE0, [...E(0xB0, uint(w)), ...E(0xBA, uint(h))])]));
  const clusters = []; let cur = null, base = 0;
  for (const c of chunks) {
    const ms = Math.round(c.ts / 1000);
    if (!cur || c.key || ms - base > 30000) { if (cur) clusters.push(...E(0x1F43B675, cur)); base = ms; cur = [...E(0xE7, uint(ms))]; }
    const rel = ms - base;
    cur.push(...E(0xA3, [new Uint8Array([0x81, (rel >> 8) & 255, rel & 255, c.key ? 0x80 : 0]), c.d]));
  }
  if (cur) clusters.push(...E(0x1F43B675, cur));
  const seg = E(0x18538067, [...info, ...tracks, ...clusters]);
  return new Blob([...ebml, ...seg], { type: 'video/webm' });
}
