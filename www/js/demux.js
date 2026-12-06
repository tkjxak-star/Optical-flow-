// Minimal MP4/MOV demuxer: reads only the moov box, builds sample tables for
// the first video and audio track, and returns codec configs for WebCodecs.
// Sample data is never loaded up front; callers slice the source Blob.

const fourcc = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
const hex2 = (v) => v.toString(16).padStart(2, '0');

function boxes(dv, start, end) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o); const type = fourcc(dv, o + 4); let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) break;
    out.push({ type, start: o + hdr, end: o + size, box: o });
    o += size;
  }
  return out;
}
const child = (dv, b, type) => b && boxes(dv, b.start, b.end).find((x) => x.type === type);
const path = (dv, b, ...types) => { for (const t of types) { b = child(dv, b, t); if (!b) return null; } return b; };

function readDescLen(dv, o) {
  let len = 0, n = 0, b;
  do { b = dv.getUint8(o + n); len = (len << 7) | (b & 0x7f); n++; } while (b & 0x80 && n < 4);
  return [len, n];
}
function parseEsds(dv, b) {
  // returns AudioSpecificConfig bytes and objectTypeIndication
  let o = b.start + 4; const end = b.end;
  let asc = null, oti = 0;
  while (o < end) {
    const tag = dv.getUint8(o); const [len, n] = readDescLen(dv, o + 1); const body = o + 1 + n;
    if (tag === 0x03) { let p = body + 3; const fl = dv.getUint8(body + 2); if (fl & 0x80) p += 2; if (fl & 0x40) p += 1 + dv.getUint8(p); if (fl & 0x20) p += 2; o = p; continue; }
    if (tag === 0x04) { oti = dv.getUint8(body); o = body + 13; continue; }
    if (tag === 0x05) { asc = new Uint8Array(dv.buffer, dv.byteOffset + body, len).slice(); break; }
    o = body + len;
  }
  return { asc, oti };
}
function reverseBits32(v) { let r = 0; for (let i = 0; i < 32; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r >>> 0; }
function codecString(dv, entry) {
  const t = entry.type, kids = boxes(dv, entry.start + 78, entry.end);
  const get = (n) => kids.find((k) => k.type === n);
  const bytes = (k) => new Uint8Array(dv.buffer, dv.byteOffset + k.start, k.end - k.start).slice();
  if (t === 'avc1' || t === 'avc3') {
    const c = get('avcC'); if (!c) return null;
    const d = bytes(c);
    return { codec: `${t}.${hex2(d[1])}${hex2(d[2])}${hex2(d[3])}`, description: d };
  }
  if (t === 'hvc1' || t === 'hev1') {
    const c = get('hvcC'); if (!c) return null;
    const d = bytes(c);
    const space = d[1] >> 6, tier = (d[1] >> 5) & 1, prof = d[1] & 31;
    const compat = ((d[2] << 24) | (d[3] << 16) | (d[4] << 8) | d[5]) >>> 0;
    const level = d[12];
    const cons = [d[6], d[7], d[8], d[9], d[10], d[11]];
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    const s = `${t}.${['', 'A', 'B', 'C'][space]}${prof}.${reverseBits32(compat).toString(16)}.${tier ? 'H' : 'L'}${level}${cons.map((x) => '.' + x.toString(16)).join('')}`;
    return { codec: s, description: d };
  }
  if (t === 'vp09') {
    const c = get('vpcC'); if (!c) return { codec: 'vp09.00.40.08' };
    const d = bytes(c);
    return { codec: `vp09.${String(d[4]).padStart(2, '0')}.${String(d[5]).padStart(2, '0')}.${String(d[6] >> 4).padStart(2, '0')}` };
  }
  if (t === 'av01') {
    const c = get('av1C'); if (!c) return null;
    const d = bytes(c);
    const prof = d[1] >> 5, lvl = d[1] & 31, tier = d[2] >> 7, hi = (d[2] >> 6) & 1, twelve = (d[2] >> 5) & 1;
    return { codec: `av01.${prof}.${String(lvl).padStart(2, '0')}${tier ? 'H' : 'M'}.${twelve ? '12' : hi ? '10' : '08'}` };
  }
  return null;
}

function sampleTable(dv, stbl) {
  const g = (t) => child(dv, stbl, t);
  // sizes
  let sizes;
  const stsz = g('stsz'), stz2 = g('stz2');
  if (stsz) {
    const fixed = dv.getUint32(stsz.start + 4), n = dv.getUint32(stsz.start + 8);
    sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);
  } else if (stz2) {
    const fs = dv.getUint8(stz2.start + 7), n = dv.getUint32(stz2.start + 8);
    sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      if (fs === 8) sizes[i] = dv.getUint8(stz2.start + 12 + i);
      else if (fs === 16) sizes[i] = dv.getUint16(stz2.start + 12 + i * 2);
      else { const b = dv.getUint8(stz2.start + 12 + (i >> 1)); sizes[i] = i & 1 ? b & 15 : b >> 4; }
    }
  } else return null;
  const n = sizes.length;
  // chunk offsets
  const stco = g('stco'), co64 = g('co64');
  let offs;
  if (stco) { const c = dv.getUint32(stco.start + 4); offs = new Float64Array(c); for (let i = 0; i < c; i++) offs[i] = dv.getUint32(stco.start + 8 + i * 4); }
  else if (co64) { const c = dv.getUint32(co64.start + 4); offs = new Float64Array(c); for (let i = 0; i < c; i++) offs[i] = Number(dv.getBigUint64(co64.start + 8 + i * 8)); }
  else return null;
  // sample -> chunk
  const stsc = g('stsc'); const sc = [];
  if (stsc) { const c = dv.getUint32(stsc.start + 4); for (let i = 0; i < c; i++) sc.push([dv.getUint32(stsc.start + 8 + i * 12), dv.getUint32(stsc.start + 12 + i * 12)]); }
  const offset = new Float64Array(n);
  let s = 0;
  for (let e = 0; e < sc.length && s < n; e++) {
    const first = sc[e][0], per = sc[e][1], last = e + 1 < sc.length ? sc[e + 1][0] - 1 : offs.length;
    for (let ch = first; ch <= last && s < n; ch++) {
      let o = offs[ch - 1];
      for (let k = 0; k < per && s < n; k++) { offset[s] = o; o += sizes[s]; s++; }
    }
  }
  // decode times
  const stts = g('stts'), dts = new Float64Array(n), dur = new Float64Array(n);
  if (stts) {
    const c = dv.getUint32(stts.start + 4); let i = 0, t = 0;
    for (let e = 0; e < c; e++) {
      const cnt = dv.getUint32(stts.start + 8 + e * 8), d = dv.getUint32(stts.start + 12 + e * 8);
      for (let k = 0; k < cnt && i < n; k++) { dts[i] = t; dur[i] = d; t += d; i++; }
    }
  }
  // composition offsets
  const cts = Float64Array.from(dts);
  const ctts = g('ctts');
  if (ctts) {
    const ver = dv.getUint8(ctts.start), c = dv.getUint32(ctts.start + 4); let i = 0;
    for (let e = 0; e < c; e++) {
      const cnt = dv.getUint32(ctts.start + 8 + e * 8);
      const off = ver ? dv.getInt32(ctts.start + 12 + e * 8) : dv.getUint32(ctts.start + 12 + e * 8);
      for (let k = 0; k < cnt && i < n; k++) { cts[i] += off; i++; }
    }
  }
  const stss = g('stss'); let key;
  if (stss) { key = new Uint8Array(n); const c = dv.getUint32(stss.start + 4); for (let i = 0; i < c; i++) { const x = dv.getUint32(stss.start + 8 + i * 4) - 1; if (x < n) key[x] = 1; } }
  else key = new Uint8Array(n).fill(1);
  return { n, sizes, offset, dts, cts, dur, key };
}

export async function demuxMp4(blob) {
  // find moov among top-level boxes (may be at the end of the file)
  let o = 0, moov = null; const size = blob.size;
  for (let guard = 0; o + 8 <= size && guard < 10000; guard++) {
    const h = new DataView(await blob.slice(o, Math.min(size, o + 16)).arrayBuffer());
    if (h.byteLength < 8) break;
    let bs = h.getUint32(0); const type = fourcc(h, 4); let hdr = 8;
    if (bs === 1) { bs = Number(h.getBigUint64(8)); hdr = 16; } else if (bs === 0) bs = size - o;
    if (bs < 8) break;
    if (type === 'moov') { const buf = await blob.slice(o, o + bs).arrayBuffer(); moov = { dv: new DataView(buf), hdr }; break; }
    if (guard === 0 && type !== 'ftyp' && type !== 'free' && type !== 'mdat' && type !== 'wide' && type !== 'skip') throw new Error('Bukan file MP4/MOV.');
    o += bs;
  }
  if (!moov) throw new Error('Struktur MP4 tidak lengkap (moov tidak ditemukan).');
  const dv = moov.dv;
  const root = { start: moov.hdr, end: dv.byteLength };
  const res = { video: null, audio: null };
  for (const trak of boxes(dv, root.start, root.end).filter((b) => b.type === 'trak')) {
    const mdia = child(dv, trak, 'mdia'); const hdlr = child(dv, mdia, 'hdlr'); const mdhd = child(dv, mdia, 'mdhd');
    if (!hdlr || !mdhd) continue;
    const handler = fourcc(dv, hdlr.start + 8);
    const mv = dv.getUint8(mdhd.start);
    const timescale = dv.getUint32(mdhd.start + (mv ? 20 : 12));
    const stbl = path(dv, mdia, 'minf', 'stbl'); if (!stbl) continue;
    const stsd = child(dv, stbl, 'stsd'); if (!stsd) continue;
    const entry = boxes(dv, stsd.start + 8, stsd.end)[0]; if (!entry) continue;
    if (handler === 'vide' && !res.video) {
      const tkhd = child(dv, trak, 'tkhd');
      let rot = 0;
      if (tkhd) {
        const tv = dv.getUint8(tkhd.start), m = tkhd.start + (tv ? 52 : 40);
        const a = dv.getInt32(m) / 65536, b = dv.getInt32(m + 4) / 65536;
        rot = ((Math.round(Math.atan2(b, a) * 180 / Math.PI / 90) * 90) % 360 + 360) % 360;
      }
      const cw = dv.getUint16(entry.start + 24), ch = dv.getUint16(entry.start + 26);
      const cs = codecString(dv, entry);
      const tab = sampleTable(dv, stbl);
      if (!tab || !tab.n) continue;
      res.video = { type: entry.type, codec: cs && cs.codec, description: cs && cs.description, codedWidth: cw, codedHeight: ch, rotation: rot, timescale, ...tab };
    } else if (handler === 'soun' && !res.audio) {
      const qv = dv.getUint16(entry.start + 8);
      const channels = dv.getUint16(entry.start + 16);
      const sampleRate = dv.getUint32(entry.start + 24) >>> 16;
      const extra = qv === 1 ? 16 : qv === 2 ? 36 : 0;
      const kids = boxes(dv, entry.start + 28 + extra, entry.end);
      let esds = kids.find((k) => k.type === 'esds');
      if (!esds) { const wave = kids.find((k) => k.type === 'wave'); if (wave) esds = child(dv, wave, 'esds'); }
      const tab = sampleTable(dv, stbl);
      if (!tab || !tab.n) continue;
      const e = esds ? parseEsds(dv, esds) : { asc: null, oti: 0 };
      res.audio = { type: entry.type, aac: entry.type === 'mp4a' && e.oti === 0x40 && !!e.asc, asc: e.asc, channels, sampleRate: sampleRate || timescale, timescale, ...tab };
    }
  }
  return res;
}
