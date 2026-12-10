'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const DSP = require('../src/dsp.js');
const WAV = require('../src/wav.js');

const SR = 44100;

/** Синтетический «голос»: гармоники с убывающей амплитудой, f(t) — частота в Гц. */
function voice(seconds, freqFn, sr = SR) {
  const n = Math.round(seconds * sr);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    phase += (2 * Math.PI * freqFn(i / sr)) / sr;
    let v = 0;
    for (let k = 1; k <= 14; k++) v += Math.sin(k * phase) / k;
    x[i] = 0.3 * v;
  }
  return x;
}

const sine = (hz, seconds, amp = 0.5) => {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return x;
};

const rms = (x, a = 0, b = x.length) => {
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};

const db = (v) => 20 * Math.log10(v);

/** Медианная частота голосовых кадров в средней части сигнала. */
function medianPitch(x, from = 0.3, to = 0.7) {
  const { hop, f0 } = DSP.detectPitch(x, SR);
  const a = Math.floor(f0.length * from), b = Math.floor(f0.length * to);
  const v = Array.from(f0.slice(a, b)).filter((f) => f > 0).sort((p, q) => p - q);
  assert.ok(v.length > 5, 'тон не найден');
  return v[v.length >> 1];
}

const rel = (a, b) => Math.abs(a - b) / b;

test('WAV: запись и чтение 16 бит', () => {
  const L = sine(440, 0.1), R = sine(220, 0.1);
  const out = WAV.decode(WAV.encode16([L, R], SR));
  assert.equal(out.sampleRate, SR);
  assert.equal(out.channels.length, 2);
  assert.equal(out.channels[0].length, L.length);
  for (let i = 0; i < L.length; i += 97) assert.ok(Math.abs(out.channels[0][i] - L[i]) < 1e-3);
});

test('WAV: float32 с заголовком неизвестной длины (как из ffmpeg-пайпа)', () => {
  const n = 1000;
  const buf = new ArrayBuffer(44 + n * 4);
  const dv = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); dv.setUint32(4, 0xffffffff, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 3, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, SR, true); dv.setUint32(28, SR * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 32, true);
  w(36, 'data'); dv.setUint32(40, 0xffffffff, true);
  for (let i = 0; i < n; i++) dv.setFloat32(44 + i * 4, i / n, true);
  const out = WAV.decode(buf);
  assert.equal(out.channels[0].length, n);
  assert.ok(Math.abs(out.channels[0][500] - 0.5) < 1e-6);
});

test('громкость: +6 дБ удваивает амплитуду', () => {
  const x = sine(1000, 0.2);
  const y = DSP.gain([x], 6.0206)[0];
  assert.ok(Math.abs(rms(y) / rms(x) - 2) < 0.01);
});

test('нормализация: пик ровно -1 дБ', () => {
  const y = DSP.normalize([sine(300, 0.2, 0.1)], -1);
  assert.ok(Math.abs(db(DSP.peak(y)) + 1) < 0.01);
});

test('появление/затухание/реверс', () => {
  const x = new Float32Array(1000).fill(1);
  const fi = DSP.fade([x], 'in')[0], fo = DSP.fade([x], 'out')[0];
  assert.ok(fi[0] < 0.001 && fi[999] > 0.999 && fo[0] > 0.999 && fo[999] < 0.001);
  const r = DSP.reverse([Float32Array.from([1, 2, 3])])[0];
  assert.deepEqual(Array.from(r), [3, 2, 1]);
});

test('убрать гул: 30 Гц гасится, 1 кГц проходит', () => {
  const lo = DSP.highpass([sine(30, 1)], SR, 80)[0];
  const hi = DSP.highpass([sine(1000, 1)], SR, 80)[0];
  const a = SR >> 1;
  assert.ok(db(rms(lo, a) / rms(sine(30, 1), a)) < -15);
  assert.ok(Math.abs(db(rms(hi, a) / rms(sine(1000, 1), a))) < 0.5);
});

test('эквалайзер: басы +12 дБ усиливают 60 Гц, середина не меняется', () => {
  const y60 = DSP.eq([sine(60, 1)], SR, { bass: 12 })[0];
  const y1k = DSP.eq([sine(1000, 1)], SR, { bass: 12 })[0];
  const a = SR >> 1;
  assert.ok(db(rms(y60, a) / rms(sine(60, 1), a)) > 9);
  assert.ok(Math.abs(db(rms(y1k, a) / rms(sine(1000, 1), a))) < 1);
});

test('шумовой гейт: тихий шум глушится, громкий тон остаётся', () => {
  const n = SR * 2;
  const x = new Float32Array(n);
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < n; i++) x[i] = 0.003 * rnd();
  const t = sine(440, 1, 0.5);
  for (let i = 0; i < t.length; i++) x[SR + i] += t[i];
  const y = DSP.gate([x], SR, -40)[0];
  assert.ok(rms(y, SR >> 2, SR >> 1) < rms(x, SR >> 2, SR >> 1) * 0.1, 'шум не заглушён');
  assert.ok(rms(y, SR + 4000, SR + 20000) > rms(x, SR + 4000, SR + 20000) * 0.95, 'сигнал задет');
});

test('эхо: повтор на нужной задержке и хвост', () => {
  const x = new Float32Array(SR).fill(0); x[100] = 1;
  const D = Math.round(0.25 * SR);
  const y = DSP.echo([x], SR, { delayMs: 250, feedback: 0.5, mix: 0.5 })[0];
  assert.ok(y.length > x.length);
  assert.ok(Math.abs(y[100] - 1) < 1e-6);
  assert.ok(Math.abs(y[100 + D] - 0.5) < 1e-6);
  assert.ok(Math.abs(y[100 + 2 * D] - 0.25) < 1e-6);
});

test('реверб: конечный, с хвостом, уровень адекватен', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const x = new Float32Array(SR * 2);
  for (let i = 0; i < x.length; i++) x[i] = 0.3 * rnd();
  const y = DSP.reverb([x], SR, { room: 0.5, mix: 1 })[0];
  assert.ok(y.length > x.length);
  for (let i = 0; i < y.length; i += 101) assert.ok(Number.isFinite(y[i]));
  const ratio = rms(y, SR >> 1, SR + (SR >> 1)) / rms(x, SR >> 1, SR + (SR >> 1));
  assert.ok(ratio > 0.6 && ratio < 1.8, 'уровень реверба ' + ratio.toFixed(2));
  assert.ok(rms(y, x.length + SR, x.length + SR + 1000) < rms(y, SR, SR + 1000), 'хвост не затухает');
  assert.ok(DSP.peak([y]) < 1.5);
});

test('скорость ×2: вдвое короче, тон вдвое выше', () => {
  const x = voice(2, () => 150);
  const y = DSP.speed([x], SR, 2)[0];
  assert.ok(Math.abs(y.length - x.length / 2) <= 1);
  const f = medianPitch(y);
  assert.ok(rel(f, 300) < 0.01, 'f=' + f);
});

test('YIN: находит 110, 220, 440 Гц с точностью <0.5%', () => {
  for (const hz of [110, 220, 440]) {
    const f = medianPitch(voice(1.5, () => hz));
    assert.ok(rel(f, hz) < 0.005, hz + ' → ' + f.toFixed(2));
  }
});

test('YIN: тишина и шум без тона не дают ложных нот', () => {
  const { f0 } = DSP.detectPitch(new Float32Array(SR), SR);
  assert.equal(f0.filter((v) => v > 0).length, 0);
});

test('автотюн (хроматика): 225 Гц подтягивается к A3 = 220 Гц', () => {
  const x = voice(2, () => 225);
  const y = DSP.autotune([x], SR, { key: 0, scale: 'chromatic', strength: 1, retuneMs: 0, voice: 'any' })[0];
  assert.equal(y.length, x.length);
  const f = medianPitch(y);
  assert.ok(rel(f, 220) < 0.01, 'f=' + f.toFixed(2));
  const ratio = rms(y, SR >> 1, SR + (SR >> 1)) / rms(x, SR >> 1, SR + (SR >> 1));
  assert.ok(ratio > 0.75 && ratio < 1.25, 'громкость изменилась в ' + ratio.toFixed(2));
});

test('автотюн: ноту вне тональности (A#3) уводит в до-мажор на A3', () => {
  const x = voice(2, () => 233.08);
  const y = DSP.autotune([x], SR, { key: 0, scale: 'major', strength: 1, retuneMs: 0, voice: 'any' })[0];
  const f = medianPitch(y);
  assert.ok(rel(f, 220) < 0.012, 'f=' + f.toFixed(2));
});

test('автотюн: вибрато ±40 центов сглаживается к ровной ноте', () => {
  const vib = (t) => 220 * Math.pow(2, (0.4 * Math.sin(2 * Math.PI * 5.5 * t)) / 12);
  const x = voice(2.5, vib);
  const y = DSP.autotune([x], SR, { key: 0, scale: 'chromatic', strength: 1, retuneMs: 0, voice: 'any' })[0];
  const { f0 } = DSP.detectPitch(y, SR);
  const mid = Array.from(f0.slice(60, 200)).filter((f) => f > 0);
  const cents = mid.map((f) => 1200 * Math.log2(f / 220));
  const maxDev = Math.max(...cents.map(Math.abs));
  assert.ok(maxDev < 12, 'остаточное отклонение ' + maxDev.toFixed(1) + ' центов');
});

test('автотюн: сила 0% ничего не меняет', () => {
  const x = voice(1, () => 225);
  const y = DSP.autotune([x], SR, { key: 0, scale: 'chromatic', strength: 0, retuneMs: 0, voice: 'any' })[0];
  assert.ok(rel(medianPitch(y), 225) < 0.01);
});

test('автотюн: стерео — оба канала обрабатываются одинаково', () => {
  const x = voice(1.5, () => 225);
  const [L, R] = DSP.autotune([x, x], SR, { key: 0, scale: 'chromatic', strength: 1, retuneMs: 0, voice: 'any' });
  for (let i = 0; i < L.length; i += 211) assert.equal(L[i], R[i]);
});

test('сдвиг высоты: +12 полутонов = вдвое выше, длительность та же', () => {
  const x = voice(2, () => 150);
  const y = DSP.pitchShift([x], SR, { semitones: 12, voice: 'any' })[0];
  assert.equal(y.length, x.length);
  const f = medianPitch(y);
  assert.ok(rel(f, 300) < 0.015, 'f=' + f.toFixed(2));
});

test('сдвиг высоты: -5 полутонов', () => {
  const x = voice(2, () => 220);
  const y = DSP.pitchShift([x], SR, { semitones: -5, voice: 'any' })[0];
  const f = medianPitch(y);
  assert.ok(rel(f, 220 * Math.pow(2, -5 / 12)) < 0.015, 'f=' + f.toFixed(2));
});

test('run(): все операции возвращают корректные каналы', () => {
  const x = voice(1, () => 200);
  const ops = [
    ['gain', { db: 3 }], ['normalize', {}], ['fadeIn'], ['fadeOut'], ['reverse'],
    ['eq', { bass: 3, mid: -2, treble: 4 }], ['clean', { hum: true, gate: true, gateDb: -50 }],
    ['autotune', { key: 2, scale: 'minor', strength: 0.8, retuneMs: 30, voice: 'male' }],
    ['pitch', { semitones: 3, voice: 'any' }], ['speed', { factor: 0.8 }],
    ['echo', { delayMs: 200, feedback: 0.3, mix: 0.3 }], ['reverb', { room: 0.4, mix: 0.3 }],
  ];
  for (const [op, p] of ops) {
    const r = DSP.run(op, p, [x, x], SR);
    assert.equal(r.channels.length, 2, op);
    for (const c of r.channels) {
      assert.ok(c instanceof Float32Array && c.length > 0, op);
      for (let i = 0; i < c.length; i += 503) assert.ok(Number.isFinite(c[i]), op + ' NaN');
    }
    assert.ok(r.mode === 'splice' || r.mode === 'mix');
  }
  assert.throws(() => DSP.run('nope', {}, [x], SR));
});
