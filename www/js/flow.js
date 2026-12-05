// Optical flow estimation (hierarchical block matching) — runs in a Web Worker.
// Returns block-grid flow both ways (A→B, B→A) plus forward/backward
// consistency, used for occlusion-aware frame synthesis on the GPU.

export function flowLib() {
  const BS = 8, M = 2;
  function pyramid(g, w, h) {
    const P = [{ g, w, h }];
    while (P.length < 5) {
      const c = P[P.length - 1];
      if (c.w < 64 || c.h < 40) break;
      const nw = c.w >> 1, nh = c.h >> 1, n = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
        const i = 2 * y * c.w + 2 * x;
        n[y * nw + x] = (c.g[i] + c.g[i + 1] + c.g[i + c.w] + c.g[i + c.w + 1]) * 0.25;
      }
      P.push({ g: n, w: nw, h: nh });
    }
    return P;
  }
  function cost(A, B, w, h, x0, y0, S, dx, dy) {
    const xs = x0 < 0 ? 0 : x0, xe = x0 + S > w ? w : x0 + S;
    const ys = y0 < 0 ? 0 : y0, ye = y0 + S > h ? h : y0 + S;
    let s = 0, c = 0;
    for (let y = ys; y < ye; y++) {
      let yb = y + dy; yb = yb < 0 ? 0 : yb >= h ? h - 1 : yb;
      const ra = y * w, rb = yb * w;
      for (let x = xs; x < xe; x++) {
        let xb = x + dx; xb = xb < 0 ? 0 : xb >= w ? w - 1 : xb;
        const d = A[ra + x] - B[rb + xb];
        s += d < 0 ? -d : d;
      }
      c += xe - xs;
    }
    return c ? s / c : 0;
  }
  function sampleGrid(fx, fy, bw, bh, gx, gy) {
    gx = gx < 0 ? 0 : gx > bw - 1 ? bw - 1 : gx;
    gy = gy < 0 ? 0 : gy > bh - 1 ? bh - 1 : gy;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const x1 = Math.min(x0 + 1, bw - 1), y1 = Math.min(y0 + 1, bh - 1);
    const ax = gx - x0, ay = gy - y0;
    const i00 = y0 * bw + x0, i10 = y0 * bw + x1, i01 = y1 * bw + x0, i11 = y1 * bw + x1;
    return [
      (fx[i00] * (1 - ax) + fx[i10] * ax) * (1 - ay) + (fx[i01] * (1 - ax) + fx[i11] * ax) * ay,
      (fy[i00] * (1 - ax) + fy[i10] * ax) * (1 - ay) + (fy[i01] * (1 - ax) + fy[i11] * ax) * ay
    ];
  }
  function median3(a, bw, bh) {
    const o = new Float32Array(a.length), v = [];
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      v.length = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const xx = x + i, yy = y + j;
        if (xx >= 0 && yy >= 0 && xx < bw && yy < bh) v.push(a[yy * bw + xx]);
      }
      v.sort((p, q) => p - q);
      o[y * bw + x] = v[v.length >> 1];
    }
    return o;
  }
  function level(A, B, w, h, prev, R, q, finest) {
    const bw = Math.ceil(w / BS), bh = Math.ceil(h / BS), S = BS + 2 * M;
    const fx = new Float32Array(bw * bh), fy = new Float32Array(bw * bh);
    const cands = [];
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const i = by * bw + bx, x0 = bx * BS - M, y0 = by * BS - M;
      let px = 0, py = 0;
      cands.length = 0;
      if (prev) {
        const gx = (bx * BS + BS / 2) / 2 / BS - 0.5, gy = (by * BS + BS / 2) / 2 / BS - 0.5;
        const p = sampleGrid(prev.fx, prev.fy, prev.bw, prev.bh, gx, gy);
        px = p[0] * 2; py = p[1] * 2;
        const rx = Math.round(gx), ry = Math.round(gy);
        for (const [ox, oy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = Math.min(prev.bw - 1, Math.max(0, rx + ox)), yy = Math.min(prev.bh - 1, Math.max(0, ry + oy));
          cands.push(prev.fx[yy * prev.bw + xx] * 2, prev.fy[yy * prev.bw + xx] * 2);
        }
      }
      cands.push(px, py, 0, 0);
      if (bx > 0) cands.push(fx[i - 1], fy[i - 1]);
      if (by > 0) cands.push(fx[i - bw], fy[i - bw]);
      if (by > 0 && bx < bw - 1) cands.push(fx[i - bw + 1], fy[i - bw + 1]);
      const C = (dx, dy) => cost(A, B, w, h, x0, y0, S, dx, dy) + q.lambda * (Math.abs(dx - px) + Math.abs(dy - py));
      let best = Infinity, vx = 0, vy = 0;
      for (let k = 0; k < cands.length; k += 2) {
        const dx = Math.round(cands[k]), dy = Math.round(cands[k + 1]);
        const v = C(dx, dy);
        if (v < best) { best = v; vx = dx; vy = dy; }
      }
      const cx0 = vx, cy0 = vy;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        if (!dx && !dy) continue;
        const v = C(cx0 + dx, cy0 + dy);
        if (v < best) { best = v; vx = cx0 + dx; vy = cy0 + dy; }
      }
      let sx = vx, sy = vy;
      if (finest) {
        const c0 = cost(A, B, w, h, x0, y0, S, vx, vy);
        const cl = cost(A, B, w, h, x0, y0, S, vx - 1, vy), cr = cost(A, B, w, h, x0, y0, S, vx + 1, vy);
        const cu = cost(A, B, w, h, x0, y0, S, vx, vy - 1), cd = cost(A, B, w, h, x0, y0, S, vx, vy + 1);
        const dX = cl - 2 * c0 + cr, dY = cu - 2 * c0 + cd;
        if (dX > 1e-4) sx += Math.max(-0.5, Math.min(0.5, (cl - cr) / (2 * dX)));
        if (dY > 1e-4) sy += Math.max(-0.5, Math.min(0.5, (cu - cd) / (2 * dY)));
      }
      fx[i] = sx; fy[i] = sy;
    }
    if (!finest) return { fx: median3(fx, bw, bh), fy: median3(fy, bw, bh), bw, bh };
    // Finest level: re-pick the best vector among 3x3 neighbours. Removes
    // outliers but keeps small moving objects (a plain median would erase them).
    const ox = new Float32Array(fx), oy = new Float32Array(fy);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const i = by * bw + bx, x0 = bx * BS - M, y0 = by * BS - M;
      let best = cost(A, B, w, h, x0, y0, S, Math.round(fx[i]), Math.round(fy[i])), vx = fx[i], vy = fy[i];
      for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
        const xx = bx + k, yy = by + j;
        if ((!j && !k) || xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
        const n = yy * bw + xx;
        const v = cost(A, B, w, h, x0, y0, S, Math.round(fx[n]), Math.round(fy[n])) + q.clean;
        if (v < best) { best = v; vx = fx[n]; vy = fy[n]; }
      }
      ox[i] = vx; oy[i] = vy;
    }
    if (q.smooth) return { fx: median3(ox, bw, bh), fy: median3(oy, bw, bh), bw, bh };
    return { fx: ox, fy: oy, bw, bh };
  }
  function estimate(PA, PB, q) {
    let prev = null;
    for (let L = PA.length - 1; L >= 0; L--) {
      const a = PA[L], b = PB[L];
      prev = level(a.g, b.g, a.w, a.h, prev, prev ? q.R : q.coarseR, q, L === 0);
    }
    return prev;
  }
  function consistency(F, Bk) {
    const n = F.bw * F.bh, c = new Float32Array(n);
    for (let by = 0; by < F.bh; by++) for (let bx = 0; bx < F.bw; bx++) {
      const i = by * F.bw + bx;
      const p = sampleGrid(Bk.fx, Bk.fy, Bk.bw, Bk.bh, bx + F.fx[i] / BS, by + F.fy[i] / BS);
      const ex = F.fx[i] + p[0], ey = F.fy[i] + p[1];
      c[i] = Math.min(6, Math.sqrt(ex * ex + ey * ey));
    }
    return c;
  }
  function compute(a, b, w, h, q) {
    const PA = pyramid(a, w, h), PB = pyramid(b, w, h);
    const F = estimate(PA, PB, q), Bk = estimate(PB, PA, q);
    return { bw: F.bw, bh: F.bh, f01x: F.fx, f01y: F.fy, f10x: Bk.fx, f10y: Bk.fy, c0: consistency(F, Bk), c1: consistency(Bk, F) };
  }
  return { compute, BS };
}

/** Flow parameters from the Optical Flow X settings. */
export function flowParams({ hd, sensitivity }) {
  const s = Math.max(0, Math.min(1, sensitivity));
  return {
    work: hd ? 640 : 384,
    R: hd ? 3 : 2,
    coarseR: hd ? 7 : 5,
    lambda: 1.1 - s * 0.95,       // low sensitivity = smoother field (ghost), high = detailed (noisy)
    clean: 1.2 - s * 0.9,
    smooth: s < 0.35
  };
}

let worker = null, reqId = 0;
const pending = new Map();
const local = flowLib();
try {
  const code = flowLib.toString() + '\nconst L=flowLib();self.onmessage=e=>{const d=e.data;const r=L.compute(d.a,d.b,d.w,d.h,d.q);r.id=d.id;self.postMessage(r,[r.f01x.buffer,r.f01y.buffer,r.f10x.buffer,r.f10y.buffer,r.c0.buffer,r.c1.buffer]);};';
  worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  worker.onmessage = (e) => { const p = pending.get(e.data.id); if (p) { pending.delete(e.data.id); p(e.data); } };
  worker.onerror = () => { worker = null; for (const [, p] of pending) p(null); pending.clear(); };
} catch (e) { worker = null; }

export async function computeFlow(a, b, w, h, q) {
  if (worker) {
    const r = await new Promise((res) => { const id = ++reqId; pending.set(id, res); worker.postMessage({ id, a, b, w, h, q }); });
    if (r) return r;
  }
  await new Promise((r) => setTimeout(r, 0));
  return local.compute(a, b, w, h, q);
}
