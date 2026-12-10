/* Wavecut DSP: громкость, фильтры, гейт, эхо, реверб, скорость, определение тона (YIN)
 * и коррекция высоты (TD-PSOLA) для автотюна. Работает и в браузере/воркере, и в Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DSP = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TAU = Math.PI * 2;
  const dbToLin = (db) => Math.pow(10, db / 20);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const clone = (ch) => ch.map((c) => new Float32Array(c));

  /* ---------- простые операции ---------- */

  function gain(ch, db) {
    const g = dbToLin(db);
    return ch.map((c) => {
      const o = new Float32Array(c.length);
      for (let i = 0; i < c.length; i++) o[i] = c[i] * g;
      return o;
    });
  }

  function peak(ch) {
    let p = 0;
    for (const c of ch) for (let i = 0; i < c.length; i++) { const a = Math.abs(c[i]); if (a > p) p = a; }
    return p;
  }

  function normalize(ch, targetDb) {
    const p = peak(ch);
    if (p < 1e-9) return clone(ch);
    return gain(ch, targetDb - 20 * Math.log10(p));
  }

  /** dir: 'in' | 'out' — плавная кривая по всей длине куска */
  function fade(ch, dir) {
    return ch.map((c) => {
      const n = c.length;
      const o = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let t = n > 1 ? i / (n - 1) : 1;
        if (dir === 'out') t = 1 - t;
        o[i] = c[i] * (0.5 - 0.5 * Math.cos(Math.PI * t));
      }
      return o;
    });
  }

  function reverse(ch) {
    return ch.map((c) => {
      const n = c.length;
      const o = new Float32Array(n);
      for (let i = 0; i < n; i++) o[i] = c[n - 1 - i];
      return o;
    });
  }

  /* ---------- фильтры ---------- */

  function biquadCoefs(type, f0, sr, gainDb, Q) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = (TAU * f0) / sr;
    const cos = Math.cos(w0);
    const sin = Math.sin(w0);
    const alpha = sin / (2 * Q);
    let b0, b1, b2, a0, a1, a2;
    switch (type) {
      case 'lowshelf': {
        const s2 = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cos + s2);
        b1 = 2 * A * ((A - 1) - (A + 1) * cos);
        b2 = A * ((A + 1) - (A - 1) * cos - s2);
        a0 = (A + 1) + (A - 1) * cos + s2;
        a1 = -2 * ((A - 1) + (A + 1) * cos);
        a2 = (A + 1) + (A - 1) * cos - s2;
        break;
      }
      case 'highshelf': {
        const s2 = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cos + s2);
        b1 = -2 * A * ((A - 1) + (A + 1) * cos);
        b2 = A * ((A + 1) + (A - 1) * cos - s2);
        a0 = (A + 1) - (A - 1) * cos + s2;
        a1 = 2 * ((A - 1) - (A + 1) * cos);
        a2 = (A + 1) - (A - 1) * cos - s2;
        break;
      }
      case 'peaking':
        b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
        a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
        break;
      case 'highpass':
        b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
        a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
        break;
      case 'lowpass':
        b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
        a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
        break;
      default:
        throw new Error('unknown biquad ' + type);
    }
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }

  function biquad(x, c) {
    const [b0, b1, b2, a1, a2] = c;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi;
      y[i] = yi;
    }
    return y;
  }

  function applyChain(ch, coefsList) {
    return ch.map((c) => {
      let y = c;
      for (const k of coefsList) y = biquad(y, k);
      return y === c ? new Float32Array(c) : y;
    });
  }

  /** 24 дБ/окт. */
  function highpass(ch, sr, hz) {
    const k = biquadCoefs('highpass', hz, sr, 0, 0.7071);
    return applyChain(ch, [k, k]);
  }

  function eq(ch, sr, { bass = 0, mid = 0, treble = 0 }) {
    const list = [];
    if (bass) list.push(biquadCoefs('lowshelf', 120, sr, bass, 0.8));
    if (mid) list.push(biquadCoefs('peaking', 1500, sr, mid, 0.7));
    if (treble) list.push(biquadCoefs('highshelf', 6000, sr, treble, 0.8));
    return applyChain(ch, list);
  }

  /** Шумовой гейт со связанными каналами, hold и упреждением. */
  function gate(ch, sr, thresholdDb) {
    const n = ch[0].length;
    const thr = dbToLin(thresholdDb);
    const envRel = Math.exp(-1 / (0.05 * sr));
    const gAtt = Math.exp(-1 / (0.004 * sr));
    const gRel = Math.exp(-1 / (0.15 * sr));
    const holdMax = Math.round(0.08 * sr);
    const look = Math.round(0.005 * sr);
    const floor = dbToLin(-60);
    const gains = new Float32Array(n);
    let env = 0, g = floor, hold = 0;
    for (let i = 0; i < n; i++) {
      let a = 0;
      for (let c = 0; c < ch.length; c++) { const v = Math.abs(ch[c][i]); if (v > a) a = v; }
      env = a > env ? a : a + envRel * (env - a);
      if (env > thr) hold = holdMax; else if (hold > 0) hold--;
      const target = env > thr || hold > 0 ? 1 : floor;
      const k = target > g ? gAtt : gRel;
      g = target + k * (g - target);
      gains[i] = g;
    }
    return ch.map((c) => {
      const o = new Float32Array(n);
      for (let i = 0; i < n; i++) o[i] = c[i] * gains[Math.min(n - 1, i + look)];
      return o;
    });
  }

  /* ---------- пространство ---------- */

  function echo(ch, sr, { delayMs = 300, feedback = 0.35, mix = 0.35 }) {
    const n = ch[0].length;
    const D = Math.max(1, Math.round((delayMs / 1000) * sr));
    const fb = clamp(feedback, 0, 0.92);
    const reps = fb < 0.01 ? 1 : Math.log(0.001) / Math.log(fb);
    const tail = Math.min(Math.round(6 * sr), Math.max(D, Math.round(reps * D)));
    const len = n + tail;
    return ch.map((x) => {
      const wet = new Float32Array(len);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const src = i - D;
        wet[i] = (src >= 0 && src < n ? x[src] : 0) + (src >= 0 ? fb * wet[src] : 0);
        out[i] = (i < n ? x[i] : 0) + mix * wet[i];
      }
      return out;
    });
  }

  const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const ALLPASS = [556, 441, 341, 225];
  const REVERB_WET_GAIN = 2.2; // подобрано тестом: уровень «хвоста» ≈ уровню входа

  /** Реверберация по схеме Schroeder/Freeverb. */
  function reverb(ch, sr, { room = 0.5, damp = 0.4, mix = 0.3 }) {
    const n = ch[0].length;
    const scale = sr / 44100;
    const fb = 0.7 + 0.28 * clamp(room, 0, 1);
    const tail = Math.round((1 + 4 * clamp(room, 0, 1)) * sr);
    const len = n + tail;
    return ch.map((x, ci) => {
      const spread = ci % 2 ? 23 : 0;
      const combs = COMBS.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), i: 0, s: 0 }));
      const aps = ALLPASS.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), i: 0 }));
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const dry = i < n ? x[i] : 0;
        const inp = dry * 0.015;
        let sum = 0;
        for (const c of combs) {
          const o = c.buf[c.i];
          c.s = o * (1 - damp) + c.s * damp;
          c.buf[c.i] = inp + c.s * fb;
          if (++c.i >= c.buf.length) c.i = 0;
          sum += o;
        }
        for (const a of aps) {
          const b = a.buf[a.i];
          const o = -sum + b;
          a.buf[a.i] = sum + b * 0.5;
          if (++a.i >= a.buf.length) a.i = 0;
          sum = o;
        }
        out[i] = dry * (1 - 0.5 * mix) + sum * REVERB_WET_GAIN * mix;
      }
      return out;
    });
  }

  /* ---------- скорость (с изменением высоты) ---------- */

  function speed(ch, sr, factor) {
    const f = clamp(factor, 0.25, 4);
    let src = ch;
    if (f > 1) {
      const lp = biquadCoefs('lowpass', Math.min(0.45 * sr / f, 0.45 * sr), sr, 0, 0.7071);
      src = applyChain(ch, [lp, lp]);
    }
    return src.map((x) => {
      const n = x.length;
      const m = Math.max(1, Math.floor(n / f));
      const o = new Float32Array(m);
      const at = (i) => x[i < 0 ? 0 : i >= n ? n - 1 : i];
      for (let i = 0; i < m; i++) {
        const pos = i * f;
        const i0 = Math.floor(pos);
        const t = pos - i0;
        const p0 = at(i0 - 1), p1 = at(i0), p2 = at(i0 + 1), p3 = at(i0 + 2);
        o[i] = p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
      }
      return o;
    });
  }

  /* ---------- определение основного тона (YIN) ---------- */

  function mixToMono(ch) {
    if (ch.length === 1) return ch[0];
    const n = ch[0].length;
    const m = new Float32Array(n);
    for (const c of ch) for (let i = 0; i < n; i++) m[i] += c[i] / ch.length;
    return m;
  }

  /**
   * @returns {{hop:number, f0:Float32Array}} f0[i] — частота (Гц) в момент i*hop, 0 — нет тона
   */
  function detectPitch(x, sr, opts = {}) {
    const minHz = opts.minHz || 70;
    const maxHz = opts.maxHz || 800;
    const D = sr >= 32000 ? 4 : sr >= 16000 ? 2 : 1;
    const srd = sr / D;
    const n = x.length;
    const nd = Math.floor(n / D);
    const xd = new Float32Array(nd);
    for (let i = 0; i < nd; i++) {
      let s = 0;
      for (let k = 0; k < D; k++) s += x[i * D + k];
      xd[i] = s / D;
    }
    const hopD = Math.max(1, Math.round(0.01 * srd));
    const hop = hopD * D;
    const frames = Math.floor(n / hop) + 1;
    const tauMin = Math.max(2, Math.floor(srd / maxHz));
    const tauMax = Math.ceil(srd / minHz);
    const W = tauMax * 2;
    const L = W + tauMax + 2;
    const buf = new Float32Array(L);
    const d = new Float32Array(tauMax + 2);
    const cm = new Float32Array(tauMax + 2);

    // громкость кадров — для отсечки тишины
    const rmsArr = new Float32Array(frames);
    const starts = new Int32Array(frames);
    for (let f = 0; f < frames; f++) {
      const s = f * hopD - (L >> 1);
      starts[f] = s;
      let e = 0;
      for (let j = 0; j < W; j++) { const i = s + j; const v = i >= 0 && i < nd ? xd[i] : 0; e += v * v; }
      rmsArr[f] = Math.sqrt(e / W);
    }
    const sorted = Float32Array.from(rmsArr).sort();
    const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
    const rmsThr = Math.max(0.0015, 0.03 * p95);

    const f0 = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      if (rmsArr[f] < rmsThr) continue;
      const s = starts[f];
      for (let j = 0; j < L; j++) { const i = s + j; buf[j] = i >= 0 && i < nd ? xd[i] : 0; }
      // разностная функция
      for (let tau = 1; tau <= tauMax; tau++) {
        let sum = 0;
        for (let j = 0; j < W; j++) { const dlt = buf[j] - buf[j + tau]; sum += dlt * dlt; }
        d[tau] = sum;
      }
      let run = 0;
      cm[0] = 1;
      for (let tau = 1; tau <= tauMax; tau++) { run += d[tau]; cm[tau] = run > 0 ? (d[tau] * tau) / run : 1; }
      let tau = -1;
      for (let t = tauMin; t < tauMax; t++) {
        if (cm[t] < 0.15) {
          while (t + 1 < tauMax && cm[t + 1] < cm[t]) t++;
          tau = t;
          break;
        }
      }
      if (tau < 0) {
        let best = 1, bt = -1;
        for (let t = tauMin; t < tauMax; t++) if (cm[t] < best) { best = cm[t]; bt = t; }
        if (bt > 0 && best < 0.3) tau = bt;
      }
      if (tau < 0) continue;

      // уточнение на полной частоте дискретизации
      let period = tau * D;
      const c = f * hop;
      const Nf = Math.round(Math.max(1024, 2.5 * period));
      const sFull = c - (Nf >> 1);
      const lo = Math.max(2, Math.round(period) - D - 2);
      const hi = Math.round(period) + D + 2;
      if (sFull >= 0 && sFull + Nf + hi < n) {
        const vals = [];
        for (let t = lo - 1; t <= hi + 1; t++) {
          let sum = 0;
          for (let j = 0; j < Nf; j++) { const dlt = x[sFull + j] - x[sFull + j + t]; sum += dlt * dlt; }
          vals.push(sum);
        }
        let bi = 1;
        for (let k = 1; k < vals.length - 1; k++) if (vals[k] < vals[bi]) bi = k;
        const a = vals[bi - 1], b = vals[bi], cc = vals[bi + 1];
        const den = a - 2 * b + cc;
        const off = den > 0 ? clamp(0.5 * (a - cc) / den, -0.5, 0.5) : 0;
        period = lo - 1 + bi + off;
      }
      f0[f] = sr / period;
    }

    // медиана по логарифму частоты (убирает одиночные «октавные скачки»)
    const med = new Float32Array(frames);
    const win = [];
    for (let f = 0; f < frames; f++) {
      if (f0[f] <= 0) continue;
      win.length = 0;
      for (let k = -2; k <= 2; k++) {
        const j = f + k;
        if (j >= 0 && j < frames && f0[j] > 0) win.push(Math.log2(f0[j]));
      }
      win.sort((a, b) => a - b);
      med[f] = Math.pow(2, win[win.length >> 1]);
    }
    // короткие провалы внутри гласной (до 5 кадров) заполняем интерполяцией
    let f = 0;
    while (f < frames) {
      if (med[f] > 0) { f++; continue; }
      let g = f;
      while (g < frames && med[g] <= 0) g++;
      if (f > 0 && g < frames && g - f <= 5 && Math.abs(Math.log2(med[g] / med[f - 1])) < 0.2) {
        for (let k = f; k < g; k++) {
          const t = (k - f + 1) / (g - f + 1);
          med[k] = Math.pow(2, Math.log2(med[f - 1]) * (1 - t) + Math.log2(med[g]) * t);
        }
      }
      f = g;
    }
    return { hop, f0: med };
  }

  /* ---------- автотюн / сдвиг высоты (TD-PSOLA) ---------- */

  const SCALES = {
    chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    major: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
  };

  function nearestAllowed(midi, allowed) {
    const base = Math.round(midi);
    let best = base, bd = Infinity;
    for (let k = -3; k <= 3; k++) {
      const nn = base + k;
      if (!allowed[((nn % 12) + 12) % 12]) continue;
      const dd = Math.abs(nn - midi);
      if (dd < bd) { bd = dd; best = nn; }
    }
    return best;
  }

  /** Сдвиг (в полутонах) для каждого кадра f0. */
  function computeShifts(f0, hopSec, o) {
    const F = f0.length;
    const s = new Float32Array(F);
    const allowed = new Array(12).fill(false);
    for (const iv of SCALES[o.scale] || SCALES.chromatic) allowed[(iv + (o.key || 0)) % 12] = true;
    const tau = (o.retuneMs || 0) / 1000;
    const a = tau > 0 ? 1 - Math.exp(-hopSec / tau) : 1;
    let prev = 0, prevVoiced = false;
    for (let i = 0; i < F; i++) {
      if (f0[i] <= 0) { prevVoiced = false; continue; }
      let desired;
      if (o.mode === 'shift') desired = o.semitones || 0;
      else {
        const midi = 69 + 12 * Math.log2(f0[i] / 440);
        desired = (o.strength == null ? 1 : o.strength) * (nearestAllowed(midi, allowed) - midi);
      }
      const cur = prevVoiced && o.mode !== 'shift' ? prev + a * (desired - prev) : desired;
      s[i] = cur;
      prev = cur;
      prevVoiced = true;
    }
    return s;
  }

  function pitchCorrect(ch, sr, o) {
    const n = ch[0].length;
    const mono = mixToMono(ch);
    const { hop, f0 } = detectPitch(mono, sr, { minHz: o.minHz, maxHz: o.maxHz });
    const F = f0.length;
    const shifts = computeShifts(f0, hop / sr, o);
    if (!shifts.some((v) => Math.abs(v) > 1e-3)) return clone(ch);

    const unvoicedT = Math.round(0.008 * sr);
    const frameAt = (t) => clamp(Math.round(t / hop), 0, F - 1);
    const periodAt = (t) => { const f = f0[frameAt(t)]; return f > 0 ? sr / f : unvoicedT; };
    const voicedAt = (t) => f0[frameAt(t)] > 0;

    // полярность: берём доминирующую
    let cubes = 0;
    for (let i = 0; i < n; i += 3) cubes += mono[i] * mono[i] * mono[i];
    const pol = cubes >= 0 ? 1 : -1;

    // метки анализа (пики периодов)
    const marks = [];
    let p = Math.round(periodAt(0) / 2);
    marks.push(p);
    while (true) {
      const Tp = periodAt(p);
      let q = Math.round(p + Tp);
      if (q >= n) break;
      if (voicedAt(q)) {
        const r = Math.max(1, Math.round(Tp * 0.25));
        let bi = q, bv = -Infinity;
        for (let j = Math.max(0, q - r); j <= Math.min(n - 1, q + r); j++) {
          const v = pol * mono[j];
          if (v > bv) { bv = v; bi = j; }
        }
        q = bi;
        if (q <= p + Tp * 0.5) q = Math.round(p + Tp);
      }
      marks.push(q);
      p = q;
    }

    // метки синтеза
    const ratioAt = (t) => {
      const fi = clamp(t / hop, 0, F - 1);
      const i0 = Math.floor(fi), i1 = Math.min(F - 1, i0 + 1);
      const sh = shifts[i0] + (shifts[i1] - shifts[i0]) * (fi - i0);
      return Math.pow(2, sh / 12);
    };
    const grains = [];
    let ts = marks[0], k = 0;
    while (ts < n) {
      while (k + 1 < marks.length && Math.abs(marks[k + 1] - ts) < Math.abs(marks[k] - ts)) k++;
      const ma = marks[k];
      const prev = k > 0 ? marks[k - 1] : null;
      const next = k + 1 < marks.length ? marks[k + 1] : null;
      let Ta = prev !== null && next !== null ? (next - prev) / 2 : next !== null ? next - ma : prev !== null ? ma - prev : periodAt(ma);
      Ta = clamp(Math.round(Ta), 16, Math.round(0.025 * sr));
      const r = ratioAt(ts);
      grains.push({ ts: Math.round(ts), ma, half: Ta, g: 1 / r });
      ts += Ta / r;
    }

    return ch.map((x) => {
      const acc = new Float64Array(n);
      for (const gr of grains) {
        const { ts: t0, ma, half, g } = gr;
        for (let j = -half; j <= half; j++) {
          const si = ma + j, di = t0 + j;
          if (si < 0 || si >= n || di < 0 || di >= n) continue;
          acc[di] += x[si] * g * (0.5 + 0.5 * Math.cos((Math.PI * j) / half));
        }
      }
      return Float32Array.from(acc);
    });
  }

  const VOICES = { any: [70, 800], male: [70, 400], female: [140, 800] };

  function autotune(ch, sr, p) {
    const [minHz, maxHz] = VOICES[p.voice] || VOICES.any;
    return pitchCorrect(ch, sr, {
      mode: 'scale', key: p.key, scale: p.scale, strength: p.strength, retuneMs: p.retuneMs, minHz, maxHz,
    });
  }

  function pitchShift(ch, sr, p) {
    const [minHz, maxHz] = VOICES[p.voice] || VOICES.any;
    return pitchCorrect(ch, sr, { mode: 'shift', semitones: p.semitones, minHz, maxHz });
  }

  /* ---------- диспетчер ---------- */

  /** @returns {{channels:Float32Array[], mode:'splice'|'mix'}} */
  function run(op, p, ch, sr) {
    p = p || {};
    switch (op) {
      case 'gain': return { channels: gain(ch, p.db), mode: 'splice' };
      case 'normalize': return { channels: normalize(ch, p.db == null ? -1 : p.db), mode: 'splice' };
      case 'fadeIn': return { channels: fade(ch, 'in'), mode: 'splice' };
      case 'fadeOut': return { channels: fade(ch, 'out'), mode: 'splice' };
      case 'reverse': return { channels: reverse(ch), mode: 'splice' };
      case 'eq': return { channels: eq(ch, sr, p), mode: 'splice' };
      case 'clean': {
        let c = ch;
        if (p.hum) c = highpass(c, sr, 80);
        if (p.gate) c = gate(c, sr, p.gateDb);
        return { channels: c === ch ? clone(ch) : c, mode: 'splice' };
      }
      case 'autotune': return { channels: autotune(ch, sr, p), mode: 'splice' };
      case 'pitch': return { channels: pitchShift(ch, sr, p), mode: 'splice' };
      case 'speed': return { channels: speed(ch, sr, p.factor), mode: 'splice' };
      case 'echo': return { channels: echo(ch, sr, p), mode: 'mix' };
      case 'reverb': return { channels: reverb(ch, sr, p), mode: 'mix' };
      default: throw new Error('Неизвестная операция: ' + op);
    }
  }

  return {
    run, gain, peak, normalize, fade, reverse, highpass, eq, gate, echo, reverb, speed,
    detectPitch, pitchCorrect, autotune, pitchShift, computeShifts, mixToMono, biquadCoefs, biquad,
  };
});
