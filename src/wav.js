/* WAV: чтение (PCM 8/16/24/32, float32/64) и запись (PCM 16 бит). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WAV = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function ascii(dv, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(dv.getUint8(off + i));
    return s;
  }

  /** @param {ArrayBuffer} buf  @returns {{sampleRate:number, channels:Float32Array[]}} */
  function decode(buf) {
    const dv = new DataView(buf);
    if (buf.byteLength < 44 || ascii(dv, 0, 4) !== 'RIFF' || ascii(dv, 8, 4) !== 'WAVE') {
      throw new Error('Не удалось прочитать звук (неверный WAV)');
    }
    let off = 12;
    let fmt = null;
    let dataOff = -1;
    let dataSize = 0;
    while (off + 8 <= buf.byteLength) {
      const id = ascii(dv, off, 4);
      const size = dv.getUint32(off + 4, true);
      if (id === 'fmt ') {
        let tag = dv.getUint16(off + 8, true);
        const bits = dv.getUint16(off + 22, true);
        if (tag === 0xfffe && size >= 26) tag = dv.getUint16(off + 8 + 24, true);
        fmt = { tag, channels: dv.getUint16(off + 10, true), sampleRate: dv.getUint32(off + 12, true), bits };
      } else if (id === 'data') {
        dataOff = off + 8;
        dataSize = size;
        if (size === 0xffffffff || dataOff + size > buf.byteLength) dataSize = buf.byteLength - dataOff;
        break;
      }
      off += 8 + size + (size & 1);
    }
    if (!fmt || dataOff < 0) throw new Error('Не удалось прочитать звук (нет данных)');

    const { tag, channels: nCh, sampleRate, bits } = fmt;
    const bytes = bits / 8;
    const frames = Math.floor(dataSize / (nCh * bytes));
    const out = [];
    for (let c = 0; c < nCh; c++) out.push(new Float32Array(frames));

    if (tag === 3 && bits === 32 && dataOff % 4 === 0) {
      const f = new Float32Array(buf, dataOff, frames * nCh);
      for (let c = 0; c < nCh; c++) {
        const o = out[c];
        for (let i = 0, k = c; i < frames; i++, k += nCh) o[i] = f[k];
      }
    } else {
      for (let c = 0; c < nCh; c++) {
        const o = out[c];
        for (let i = 0; i < frames; i++) {
          const p = dataOff + (i * nCh + c) * bytes;
          let v;
          if (tag === 3 && bits === 32) v = dv.getFloat32(p, true);
          else if (tag === 3 && bits === 64) v = dv.getFloat64(p, true);
          else if (tag === 1 && bits === 16) v = dv.getInt16(p, true) / 32768;
          else if (tag === 1 && bits === 24) {
            let x = dv.getUint8(p) | (dv.getUint8(p + 1) << 8) | (dv.getUint8(p + 2) << 16);
            if (x & 0x800000) x -= 0x1000000;
            v = x / 8388608;
          } else if (tag === 1 && bits === 32) v = dv.getInt32(p, true) / 2147483648;
          else if (tag === 1 && bits === 8) v = (dv.getUint8(p) - 128) / 128;
          else throw new Error('Неподдерживаемый формат WAV: ' + tag + '/' + bits);
          o[i] = v;
        }
      }
    }
    return { sampleRate, channels: out };
  }

  /** 16-bit PCM WAV. Значения за пределами ±1 обрезаются. */
  function encode16(channels, sampleRate) {
    const nCh = channels.length;
    const frames = channels[0].length;
    const dataBytes = frames * nCh * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const dv = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + dataBytes, true); w(8, 'WAVE');
    w(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, nCh, true); dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * nCh * 2, true); dv.setUint16(32, nCh * 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, dataBytes, true);
    const pcm = new Int16Array(buf, 44, frames * nCh);
    for (let c = 0; c < nCh; c++) {
      const x = channels[c];
      for (let i = 0, k = c; i < frames; i++, k += nCh) {
        let v = x[i];
        v = v > 1 ? 1 : v < -1 ? -1 : v;
        pcm[k] = Math.round(v * (v < 0 ? 32768 : 32767));
      }
    }
    return buf;
  }

  return { decode, encode16 };
});
