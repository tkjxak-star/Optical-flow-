// Render engine: walks the output timeline, keeps the two source frames that
// surround each output time (skipping duplicate frames when asked), and draws
// the interpolated frame (Frame Mix) or an accumulated Motion Blur frame.

import { computeFlow, flowParams } from './flow.js';
import { workDims, grayOf, meanDiff } from './source.js';

const DUP_THR = 1.1;     // mean gray difference below which a frame counts as a duplicate
const CUT_THR = 48;      // mean gray difference above which we treat the pair as a scene cut

class Cursor {
  constructor(src, R, gw, gh, dedupe, startIdx) {
    Object.assign(this, { src, R, gw, gh, dedupe });
    this.next = Math.max(0, startIdx | 0);
    this.A = null; this.B = null; this.end = false;
  }
  async fetch(slot, prevGray) {
    const N = this.src.count;
    while (this.next < N) {
      const idx = this.next++;
      const img = await this.src.frame(idx);
      const gray = grayOf(img, this.gw, this.gh);
      if (this.dedupe && prevGray && idx < N - 1 && meanDiff(gray, prevGray) < DUP_THR) continue;
      this.R.upload(slot, img, idx);
      return { idx, time: this.src.time(idx), slot, gray };
    }
    this.end = true;
    return null;
  }
  async init() {
    this.A = await this.fetch(0, null);
    this.B = (await this.fetch(1, this.A.gray)) || this.A;
  }
  /** Advance so that A.time <= T <= B.time (or as close as the clip allows). */
  async advance(T) {
    while (this.B.time < T && !this.end) {
      const freed = this.A.slot;
      const nb = await this.fetch(freed, this.B.gray);
      if (!nb) break;
      this.A = this.B; this.B = nb;
    }
  }
}

export class Engine {
  constructor(src) { this.src = src; this.flowCache = new Map(); }

  outCount(outFps, speed, t0 = 0, t1 = null) {
    const end = t1 == null ? this.src.endTime : t1;
    return Math.max(1, Math.floor((end - t0) / speed * outFps + 1e-6) + 1);
  }

  /**
   * Render frames into renderer R.
   * opts: { outFps, speed, t0 (source s), count, k0 (resume index), interp:{on,usage,blending,hd,dedupe,sens}, fitMode, viz, onFrame(k, T) }
   */
  async run(R, o) {
    const src = this.src, ip = o.interp;
    const q = flowParams({ hd: ip.hd, sensitivity: ip.sens });
    const [gw, gh] = workDims(src.w, src.h, q.work);
    R.fit(src.w, src.h, o.fitMode);
    R.slot = [null, null]; R.flowKey = null;
    const k0 = o.k0 || 0;
    const startIdx = src.indexAt(o.t0 + k0 * o.speed / o.outFps);
    const cur = new Cursor(src, R, gw, gh, ip.on && ip.dedupe, startIdx);
    await cur.init();
    const flowKeyBase = `${gw}x${gh}:${q.lambda.toFixed(3)}:${ip.hd}`;
    const getFlow = async () => {
      const key = flowKeyBase + ':' + cur.A.idx + '-' + cur.B.idx;
      let f = this.flowCache.get(key);
      if (!f) {
        f = await computeFlow(cur.A.gray, cur.B.gray, gw, gh, q);
        this.flowCache.set(key, f);
        if (this.flowCache.size > 6) this.flowCache.delete(this.flowCache.keys().next().value);
      }
      return { f, key };
    };
    const hard = ip.blending === 'nearest';

    for (let k = k0; k < o.count; k++) {
      if (o.cancelled && o.cancelled()) return false;
      const T = o.t0 + k * o.speed / o.outFps;
      await cur.advance(T);
      const A = cur.A, Bf = cur.B;
      const span = Bf.time - A.time;
      let t = span > 0 ? (T - A.time) / span : 0;
      t = Math.max(0, Math.min(1, t));
      if (t < 1e-6) t = 0;

      if (!ip.on) {
        // Interpolation off: show the last source frame at or before T.
        R.draw(t >= 1 - 1e-6 ? Bf.slot : A.slot, A.slot, 0, 0);
      } else {
        const cut = meanDiff(A.gray, Bf.gray) > CUT_THR;
        if (ip.usage === 'blur') {
          const M = 6, w = 0.5;
          R.beginAccum();
          let flow = null;
          if (!cut) flow = await getFlow();
          for (let m = 0; m < M; m++) {
            const ts = Math.max(0, Math.min(1, t - w / 2 + w * (m + 0.5) / M));
            if (cut) R.draw(ts < 0.5 ? A.slot : Bf.slot, A.slot, 0, 0, { gain: 1 / M });
            else { R.setFlow(flow.key + ':' + ts.toFixed(4), flow.f, ts, gw, gh); R.draw(A.slot, Bf.slot, 2, ts, { hard, gain: 1 / M }); }
          }
          R.endAccum();
        } else if (t === 0 || cut) {
          R.draw(t < 0.5 ? A.slot : Bf.slot, A.slot, 0, 0);
        } else {
          const flow = await getFlow();
          R.setFlow(flow.key + ':' + t.toFixed(5), flow.f, t, gw, gh);
          R.draw(A.slot, Bf.slot, 2, t, { hard, viz: o.viz });
        }
      }
      if (o.onFrame) { const r = await o.onFrame(k, T, { a: A.idx, b: Bf.idx, t }); if (r === false) return false; }
    }
    return true;
  }
}
