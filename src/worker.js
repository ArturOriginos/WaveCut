/* Воркер: тяжёлая обработка звука вне основного потока */
importScripts('dsp.js');

self.onmessage = (e) => {
  const { id, op, params, channels, sr } = e.data;
  try {
    const res = self.DSP.run(op, params, channels, sr);
    self.postMessage({ id, channels: res.channels, mode: res.mode }, res.channels.map((c) => c.buffer));
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
