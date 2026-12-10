(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = window.api || {};
  const MAX_HISTORY = 10;
  const PREVIEW_SEC = 20;

  /* ------------------------------------------------------------------ *
   *  Состояние
   * ------------------------------------------------------------------ */
  const state = {
    ch: null,          // Float32Array[]
    sr: 44100,
    name: '',
    sel: null,         // {a, b} в сэмплах
    cursor: 0,
    ver: 0,            // версия звука (для кэша буфера воспроизведения)
    history: [],
    future: [],
  };
  const view = { start: 0, len: 1 };
  let loopOn = false;

  const len = () => (state.ch ? state.ch[0].length : 0);

  /* ------------------------------------------------------------------ *
   *  Утилиты
   * ------------------------------------------------------------------ */
  function fmt(sec, dec = 1) {
    sec = Math.max(0, sec);
    const k = Math.pow(10, dec);
    const t = Math.round(sec * k);
    const m = Math.floor(t / (60 * k));
    const s = (t - m * 60 * k) / k;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(dec);
  }
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  function toast(msg, opt = {}) {
    const el = document.createElement('div');
    el.className = 'toast' + (opt.err ? ' err' : '');
    const t = document.createElement('span');
    t.textContent = msg;
    el.appendChild(t);
    if (opt.action) {
      const b = document.createElement('button');
      b.textContent = opt.action.label;
      b.onclick = () => { opt.action.fn(); el.remove(); };
      el.appendChild(b);
    }
    const box = $('toasts');
    box.appendChild(el);
    while (box.children.length > 2) box.firstChild.remove();
    setTimeout(() => el.remove(), opt.ms || (opt.err ? 7000 : opt.action ? 8000 : 3200));
  }

  function setBusy(on, text) {
    $('busy').hidden = !on;
    if (text) $('busyText').textContent = text;
  }

  /* ------------------------------------------------------------------ *
   *  DSP: воркер с запасным вариантом в основном потоке
   * ------------------------------------------------------------------ */
  let worker = null, workerOk = true, jobId = 0;
  const jobs = new Map();

  function runMain(a) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try { resolve(window.DSP.run(a.op, a.params, a.ch, a.sr)); } catch (e) { reject(e); }
      }, 30);
    });
  }

  function getWorker() {
    if (!workerOk) return null;
    if (worker) return worker;
    try {
      worker = new Worker('worker.js');
      worker.onmessage = (e) => {
        const j = jobs.get(e.data.id);
        if (!j) return;
        jobs.delete(e.data.id);
        if (e.data.error) j.reject(new Error(e.data.error)); else j.resolve(e.data);
      };
      worker.onerror = () => {
        workerOk = false;
        worker = null;
        for (const [id, j] of [...jobs]) {
          jobs.delete(id);
          runMain(j.args).then(j.resolve, j.reject);
        }
      };
    } catch (e) {
      workerOk = false;
      worker = null;
    }
    return worker;
  }

  function runDsp(op, params, ch, sr) {
    return new Promise((resolve, reject) => {
      const w = getWorker();
      const args = { op, params, ch, sr };
      if (!w) { runMain(args).then(resolve, reject); return; }
      const id = ++jobId;
      jobs.set(id, { resolve, reject, args });
      w.postMessage({ id, op, params, sr, channels: ch });
    });
  }

  /* ------------------------------------------------------------------ *
   *  Воспроизведение
   * ------------------------------------------------------------------ */
  let ac = null, srcNode = null, mainBuf = null, mainBufVer = -1;
  const play = { active: false, mode: 'main', t0: 0, from: 0, ra: 0, rb: 0, loop: false };
  let previewBtn = null;

  function getCtx() {
    if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: state.sr });
    if (ac.state === 'suspended') ac.resume();
    return ac;
  }

  function makeBuffer(chs, sr) {
    const ctx = getCtx();
    const b = ctx.createBuffer(chs.length, Math.max(1, chs[0].length), sr);
    chs.forEach((c, i) => b.copyToChannel(c, i));
    return b;
  }

  function mainBuffer() {
    if (!mainBuf || mainBufVer !== state.ver) {
      mainBuf = makeBuffer(state.ch, state.sr);
      mainBufVer = state.ver;
    }
    return mainBuf;
  }

  function stopNode() {
    if (srcNode) {
      const s = srcNode;
      srcNode = null;
      s.onended = null;
      try { s.stop(); } catch (_) { /* уже остановлен */ }
      try { s.disconnect(); } catch (_) { /* ignore */ }
    }
  }

  function currentPos() {
    const el = ac.currentTime - play.t0;
    let p = play.from + el * state.sr;
    if (play.loop && p >= play.rb) p = play.ra + ((p - play.ra) % Math.max(1, play.rb - play.ra));
    return Math.min(p, play.rb);
  }

  function startNode(buffer, offsetSec, durSec, loop, loopA, loopB, onEnd) {
    stopNode();
    const ctx = getCtx();
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.connect(ctx.destination);
    if (loop) { s.loop = true; s.loopStart = loopA; s.loopEnd = loopB; s.start(0, offsetSec); }
    else s.start(0, offsetSec, Math.max(0.001, durSec));
    s.onended = () => { if (srcNode === s) onEnd(); };
    srcNode = s;
    play.t0 = ctx.currentTime;
  }

  function playMain() {
    if (!state.ch) return;
    stopPreview();
    const n = len();
    const [ra, rb] = state.sel ? [state.sel.a, state.sel.b] : [0, n];
    let from = state.cursor;
    if (from < ra || from >= rb - 100) from = ra;
    const loop = loopOn && rb - ra > 100;
    startNode(mainBuffer(), from / state.sr, (rb - from) / state.sr, loop, ra / state.sr, rb / state.sr, () => {
      play.active = false;
      srcNode = null;
      state.cursor = ra;
      updateTransport();
      requestDraw();
    });
    Object.assign(play, { active: true, mode: 'main', from, ra, rb, loop });
    updateTransport();
    tick();
  }

  function pauseMain() {
    if (!play.active) return;
    state.cursor = Math.round(currentPos());
    stopNode();
    play.active = false;
    updateTransport();
    requestDraw();
  }

  function stopMain() {
    stopNode();
    play.active = false;
    state.cursor = state.sel ? state.sel.a : 0;
    ensureVisible(state.cursor);
    updateTransport();
    requestDraw();
  }

  function togglePlay() {
    if (!state.ch) return;
    if (play.active) pauseMain(); else playMain();
  }

  function seekWhilePlaying(sample) {
    state.cursor = sample;
    if (play.active) playMain();
  }

  function tick() {
    if (!play.active || play.mode !== 'main') return;
    const p = currentPos();
    $('tCur').textContent = fmt(p / state.sr);
    // следим за кареткой
    if (p > view.start + view.len || p < view.start) {
      view.start = clamp(Math.floor(p - view.len * 0.1), 0, Math.max(0, len() - view.len));
      syncScroll();
    }
    requestDraw();
    requestAnimationFrame(tick);
  }

  function stopPreview() {
    if (!previewBtn) return;
    stopNode();
    previewBtn.textContent = 'Прослушать';
    previewBtn = null;
  }

  function stopAllAudio() {
    stopNode();
    play.active = false;
    stopPreview();
    updateTransport();
  }

  /* ------------------------------------------------------------------ *
   *  Отрисовка волны
   * ------------------------------------------------------------------ */
  const canvas = $('wave');
  const g = canvas.getContext('2d');
  const RULER = 24;
  let drawQueued = false;

  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; draw(); });
  }

  const xOf = (s) => ((s - view.start) / view.len) * canvas.clientWidth;
  const sampleOf = (x) => view.start + (x / canvas.clientWidth) * view.len;

  function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!state.ch) return;

    const accent = css('--accent') || '#5eead4';
    const n = len();
    const sr = state.sr;
    const lanes = state.ch.length;
    const laneH = (H - RULER) / lanes;
    const spp = view.len / W;

    // линейка
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const pxPerSec = W / (view.len / sr);
    let step = steps.find((s) => s * pxPerSec >= 90) || 3600;
    g.font = '11px "Segoe UI", system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillStyle = '#7c8493';
    g.strokeStyle = 'rgba(255,255,255,0.07)';
    g.lineWidth = 1;
    const t0 = Math.floor(view.start / sr / step) * step;
    for (let t = t0; t * sr < view.start + view.len + step * sr; t += step) {
      const x = Math.round(xOf(t * sr)) + 0.5;
      if (x < -50 || x > W + 50) continue;
      g.beginPath(); g.moveTo(x, RULER - 6); g.lineTo(x, H); g.stroke();
      g.fillText(fmt(t, step < 1 ? (step < 0.1 ? 2 : 1) : 0), x + 4, RULER / 2 - 1);
    }
    g.fillStyle = 'rgba(255,255,255,0.03)';
    g.fillRect(0, 0, W, RULER - 1);

    // волна
    for (let l = 0; l < lanes; l++) {
      const data = state.ch[l];
      const cy = RULER + laneH * (l + 0.5);
      const amp = laneH * 0.46;
      g.strokeStyle = 'rgba(255,255,255,0.09)';
      g.beginPath(); g.moveTo(0, Math.round(cy) + 0.5); g.lineTo(W, Math.round(cy) + 0.5); g.stroke();
      if (l > 0) { g.beginPath(); g.moveTo(0, RULER + laneH * l + 0.5); g.lineTo(W, RULER + laneH * l + 0.5); g.stroke(); }
      g.fillStyle = accent;
      g.strokeStyle = accent;
      if (spp >= 1) {
        for (let x = 0; x < W; x++) {
          const s0 = Math.floor(view.start + x * spp);
          if (s0 >= n) break;
          const s1 = Math.min(n, Math.floor(view.start + (x + 1) * spp) + 1);
          const stp = Math.max(1, Math.floor((s1 - s0) / 48));
          let mn = 1, mx = -1;
          for (let i = Math.max(0, s0); i < s1; i += stp) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
          if (mn > mx) continue;
          const y0 = cy - clamp(mx, -1, 1) * amp;
          const y1 = cy - clamp(mn, -1, 1) * amp;
          g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
        }
      } else {
        g.lineWidth = 1.4;
        g.beginPath();
        const first = Math.max(0, Math.floor(view.start) - 1);
        const last = Math.min(n - 1, Math.ceil(view.start + view.len) + 1);
        for (let i = first; i <= last; i++) {
          const x = xOf(i), y = cy - clamp(data[i], -1, 1) * amp;
          if (i === first) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
        if (spp < 0.12) {
          for (let i = first; i <= last; i++) g.fillRect(xOf(i) - 2, cy - clamp(data[i], -1, 1) * amp - 2, 4, 4);
        }
      }
    }

    // выделение
    if (state.sel) {
      const xa = xOf(state.sel.a), xb = xOf(state.sel.b);
      g.fillStyle = 'rgba(94,234,212,0.16)';
      g.fillRect(xa, RULER, xb - xa, H - RULER);
      g.fillStyle = accent;
      g.fillRect(Math.round(xa) - 1, RULER, 2, H - RULER);
      g.fillRect(Math.round(xb) - 1, RULER, 2, H - RULER);
    }

    // каретка / playhead
    const pos = play.active && play.mode === 'main' ? currentPos() : state.cursor;
    const px = xOf(pos);
    if (px >= -2 && px <= W + 2) {
      g.fillStyle = '#ffffff';
      g.fillRect(Math.round(px) - 0.5, RULER - 2, play.active ? 2 : 1, H - RULER + 2);
      g.beginPath(); g.moveTo(px - 5, RULER - 1); g.lineTo(px + 5, RULER - 1); g.lineTo(px, RULER + 6); g.closePath(); g.fill();
    }
  }

  function syncScroll() {
    const sc = $('scroll');
    const n = len();
    const room = n - view.len;
    sc.disabled = room <= 1;
    sc.value = room > 1 ? Math.round((view.start / room) * 1000) : 0;
  }

  function clampView() {
    const n = len();
    view.len = clamp(view.len, Math.min(n, 64), Math.max(1, n));
    view.start = clamp(view.start, 0, Math.max(0, n - view.len));
  }

  function fitView() {
    view.start = 0;
    view.len = Math.max(1, len());
    syncScroll();
    requestDraw();
  }

  function zoomAt(factor, anchor) {
    const old = view.len;
    view.len = clamp(old * factor, Math.min(len(), 64), Math.max(1, len()));
    const k = (anchor - view.start) / old;
    view.start = anchor - k * view.len;
    clampView();
    syncScroll();
    requestDraw();
  }

  function ensureVisible(sample) {
    if (sample < view.start || sample > view.start + view.len) {
      view.start = clamp(sample - view.len * 0.1, 0, Math.max(0, len() - view.len));
      syncScroll();
    }
  }

  /* ------------------------------------------------------------------ *
   *  Мышь на волне
   * ------------------------------------------------------------------ */
  let drag = null;

  function hitEdge(x) {
    if (!state.sel) return null;
    if (Math.abs(x - xOf(state.sel.a)) < 7) return 'a';
    if (Math.abs(x - xOf(state.sel.b)) < 7) return 'b';
    return null;
  }

  canvas.addEventListener('mousedown', (e) => {
    if (!state.ch || e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const edge = hitEdge(x);
    const s = clamp(Math.round(sampleOf(x)), 0, len());
    if (edge) drag = { kind: 'edge', edge };
    else drag = { kind: 'new', anchor: s, x0: x, moved: false };
    $('waveHint').classList.add('gone');
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (!drag) {
      if (state.ch && e.target === canvas) canvas.style.cursor = hitEdge(x) ? 'col-resize' : 'crosshair';
      return;
    }
    const s = clamp(Math.round(sampleOf(x)), 0, len());
    if (drag.kind === 'edge') {
      const other = drag.edge === 'a' ? state.sel.b : state.sel.a;
      state.sel = { a: Math.min(s, other), b: Math.max(s, other) };
      drag.edge = s < other ? drag.edge : drag.edge === 'a' ? 'b' : 'a';
    } else {
      if (!drag.moved && Math.abs(x - drag.x0) < 3) return;
      drag.moved = true;
      state.sel = { a: Math.min(drag.anchor, s), b: Math.max(drag.anchor, s) };
    }
    updateSelUI();
    requestDraw();
  });

  window.addEventListener('mouseup', () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'new' && !d.moved) {
      state.sel = null;
      seekWhilePlaying(d.anchor);
      $('tCur').textContent = fmt(d.anchor / state.sr);
    } else if (state.sel && state.sel.b - state.sel.a < 2) {
      state.sel = null;
    }
    updateSelUI();
    requestDraw();
  });

  canvas.addEventListener('wheel', (e) => {
    if (!state.ch) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const d = e.deltaX || e.deltaY;
      view.start += (d / canvas.clientWidth) * view.len;
      clampView();
      syncScroll();
      requestDraw();
    } else {
      zoomAt(Math.exp(e.deltaY * 0.0018), sampleOf(e.clientX - rect.left));
    }
  }, { passive: false });

  $('scroll').addEventListener('input', (e) => {
    const room = len() - view.len;
    view.start = (Number(e.target.value) / 1000) * Math.max(0, room);
    requestDraw();
  });

  new ResizeObserver(() => requestDraw()).observe($('waveWrap'));

  /* ------------------------------------------------------------------ *
   *  История изменений
   * ------------------------------------------------------------------ */
  const snapshot = () => ({ ch: state.ch, sel: state.sel ? { ...state.sel } : null, cursor: state.cursor });

  function commit(newCh, message, newSel) {
    state.history.push(snapshot());
    if (state.history.length > MAX_HISTORY) state.history.shift();
    state.future = [];
    state.ch = newCh;
    state.sel = newSel || null;
    state.cursor = clamp(state.cursor, 0, len());
    state.ver++;
    clampView();
    syncScroll();
    afterChange(message);
  }

  function restore(s) {
    state.ch = s.ch;
    state.sel = s.sel;
    state.cursor = clamp(s.cursor, 0, len());
    state.ver++;
    clampView();
    syncScroll();
    afterChange();
  }

  function undo() {
    if (!state.history.length) return;
    stopAllAudio();
    state.future.push(snapshot());
    restore(state.history.pop());
  }

  function redo() {
    if (!state.future.length) return;
    stopAllAudio();
    state.history.push(snapshot());
    restore(state.future.pop());
  }

  function afterChange(message) {
    updateUI();
    requestDraw();
    if (message) {
      let warn = '';
      let p = 0;
      for (const c of state.ch) for (let i = 0; i < c.length; i += 7) { const a = Math.abs(c[i]); if (a > p) p = a; }
      if (p > 1) warn = ' · есть перегрузка — нажмите «Нормализовать»';
      toast(message + warn);
    }
  }

  /* ------------------------------------------------------------------ *
   *  Редактирование: обрезка, вырезание, тишина
   * ------------------------------------------------------------------ */
  function needSel() {
    if (!state.sel) { toast('Сначала выделите фрагмент на волне'); return false; }
    return true;
  }

  function trimToSel() {
    if (!needSel()) return;
    stopAllAudio();
    const { a, b } = state.sel;
    const out = state.ch.map((c) => c.slice(a, b));
    state.cursor = 0;
    commit(out, 'Оставлено ' + fmt((b - a) / state.sr) + ' с', null);
    fitView();
  }

  function cutSel() {
    if (!needSel()) return;
    stopAllAudio();
    const { a, b } = state.sel;
    if (b - a >= len()) { toast('Нельзя вырезать всю запись', { err: true }); return; }
    const out = state.ch.map((c) => {
      const o = new Float32Array(c.length - (b - a));
      o.set(c.subarray(0, a), 0);
      o.set(c.subarray(b), a);
      return o;
    });
    state.cursor = a;
    commit(out, 'Фрагмент вырезан', null);
  }

  function muteSel() {
    if (!needSel()) return;
    stopAllAudio();
    const { a, b } = state.sel;
    const out = state.ch.map((c) => { const o = new Float32Array(c); o.fill(0, a, b); return o; });
    commit(out, 'Выделенное заглушено', { a, b });
  }

  /* ------------------------------------------------------------------ *
   *  Эффекты
   * ------------------------------------------------------------------ */
  const KEYS = ['До (C)', 'До♯ (C♯)', 'Ре (D)', 'Ре♯ (D♯)', 'Ми (E)', 'Фа (F)', 'Фа♯ (F♯)', 'Соль (G)', 'Соль♯ (G♯)', 'Ля (A)', 'Ля♯ (A♯)', 'Си (B)'];
  const fDb = (v) => (v > 0 ? '+' : '') + v + ' дБ';

  const FX = [
    {
      id: 'volume', title: 'Громкость', op: 'gain',
      controls: [{ id: 'db', type: 'range', label: 'Усиление', min: -24, max: 24, step: 0.5, value: 0, fmt: fDb }],
      params: (v) => ({ db: v.db }),
      quick: [
        { label: 'Нормализовать', op: 'normalize', params: { db: -1 }, msg: 'Громкость выровнена до −1 дБ' },
        { label: 'Появление', op: 'fadeIn', msg: 'Плавное появление' },
        { label: 'Затухание', op: 'fadeOut', msg: 'Плавное затухание' },
        { label: 'Задом наперёд', op: 'reverse', msg: 'Развернуто' },
      ],
      msg: 'Громкость изменена',
    },
    {
      id: 'clean', title: 'Чистка шума', op: 'clean',
      desc: 'Уберите низкий гул (кондиционер, ветер в микрофон) и глушите тихий шум в паузах.',
      controls: [
        { id: 'hum', type: 'check', label: 'Убрать низкий гул (ниже 80 Гц)', value: true },
        { id: 'gate', type: 'check', label: 'Шумовой гейт — глушить паузы', value: false },
        { id: 'gateDb', type: 'range', label: 'Порог гейта', min: -70, max: -20, step: 1, value: -45, fmt: (v) => v + ' дБ' },
      ],
      params: (v) => ({ hum: v.hum, gate: v.gate, gateDb: v.gateDb }),
      msg: 'Шум почищен',
    },
    {
      id: 'eq', title: 'Тембр (эквалайзер)', op: 'eq',
      controls: [
        { id: 'bass', type: 'range', label: 'Басы', min: -12, max: 12, step: 0.5, value: 0, fmt: fDb },
        { id: 'mid', type: 'range', label: 'Середина (голос)', min: -12, max: 12, step: 0.5, value: 0, fmt: fDb },
        { id: 'treble', type: 'range', label: 'Верха (чёткость)', min: -12, max: 12, step: 0.5, value: 0, fmt: fDb },
      ],
      presets: [
        { label: 'Чёткий голос', values: { bass: -2, mid: 2.5, treble: 3 } },
        { label: 'Теплее', values: { bass: 3, mid: 0, treble: -2 } },
        { label: 'Сброс', values: { bass: 0, mid: 0, treble: 0 } },
      ],
      params: (v) => ({ bass: v.bass, mid: v.mid, treble: v.treble }),
      msg: 'Тембр изменён',
    },
    {
      id: 'autotune', title: 'Автотюн', op: 'autotune',
      desc: 'Подтягивает пение к ближайшей ноте. Лучше всего работает на одном голосе без сильного фона. Для эффекта «робот» поставьте время подстройки 0.',
      controls: [
        { id: 'key', type: 'select', label: 'Тональность', value: '0', options: KEYS.map((k, i) => [String(i), k]) },
        { id: 'scale', type: 'select', label: 'Лад', value: 'chromatic', options: [['chromatic', 'Все ноты (хроматика)'], ['major', 'Мажор'], ['minor', 'Минор']] },
        { id: 'voice', type: 'select', label: 'Голос', value: 'any', options: [['any', 'Любой'], ['male', 'Низкий (мужской)'], ['female', 'Высокий (женский)']] },
        { id: 'strength', type: 'range', label: 'Сила', min: 0, max: 100, step: 1, value: 100, fmt: (v) => v + '%' },
        { id: 'retune', type: 'range', label: 'Время подстройки', min: 0, max: 300, step: 5, value: 30, fmt: (v) => (v === 0 ? '0 мс · робот' : v + ' мс') },
      ],
      params: (v) => ({ key: Number(v.key), scale: v.scale, voice: v.voice, strength: v.strength / 100, retuneMs: v.retune }),
      msg: 'Автотюн применён',
    },
    {
      id: 'pitch', title: 'Высота голоса', op: 'pitch',
      desc: 'Сдвигает высоту, не меняя скорость. Подходит для голоса.',
      controls: [
        { id: 'semi', type: 'range', label: 'Сдвиг', min: -12, max: 12, step: 1, value: 0, fmt: (v) => (v > 0 ? '+' : '') + v + ' полутонов' },
        { id: 'voice', type: 'select', label: 'Голос', value: 'any', options: [['any', 'Любой'], ['male', 'Низкий (мужской)'], ['female', 'Высокий (женский)']] },
      ],
      params: (v) => ({ semitones: v.semi, voice: v.voice }),
      msg: 'Высота изменена',
    },
    {
      id: 'speed', title: 'Скорость', op: 'speed',
      desc: 'Ускоряет или замедляет звук вместе с высотой, как у пластинки.',
      controls: [{ id: 'pct', type: 'range', label: 'Скорость', min: 50, max: 200, step: 5, value: 100, fmt: (v) => v + '%' }],
      params: (v) => ({ factor: v.pct / 100 }),
      msg: 'Скорость изменена',
    },
    {
      id: 'echo', title: 'Эхо', op: 'echo',
      controls: [
        { id: 'delay', type: 'range', label: 'Задержка', min: 50, max: 1000, step: 10, value: 300, fmt: (v) => v + ' мс' },
        { id: 'fb', type: 'range', label: 'Повторы', min: 0, max: 90, step: 1, value: 35, fmt: (v) => v + '%' },
        { id: 'mix', type: 'range', label: 'Громкость эха', min: 0, max: 100, step: 1, value: 35, fmt: (v) => v + '%' },
      ],
      params: (v) => ({ delayMs: v.delay, feedback: v.fb / 100, mix: v.mix / 100 }),
      msg: 'Эхо добавлено',
    },
    {
      id: 'reverb', title: 'Реверберация', op: 'reverb',
      desc: 'Эффект помещения: от небольшой комнаты до зала.',
      controls: [
        { id: 'room', type: 'range', label: 'Размер помещения', min: 0, max: 100, step: 1, value: 50, fmt: (v) => v + '%' },
        { id: 'mix', type: 'range', label: 'Громкость эффекта', min: 0, max: 100, step: 1, value: 30, fmt: (v) => v + '%' },
      ],
      params: (v) => ({ room: v.room / 100, mix: v.mix / 100, damp: 0.4 }),
      msg: 'Реверберация добавлена',
    },
  ];

  function buildFx() {
    const list = $('fxList');
    FX.forEach((fx, idx) => {
      const d = document.createElement('details');
      d.className = 'fx';
      d.dataset.id = fx.id;
      if (idx === 0) d.open = true;
      const sum = document.createElement('summary');
      sum.textContent = fx.title;
      d.appendChild(sum);
      const body = document.createElement('div');
      body.className = 'fx-body';
      d.appendChild(body);

      if (fx.desc) {
        const p = document.createElement('p');
        p.className = 'fx-desc';
        p.textContent = fx.desc;
        body.appendChild(p);
      }

      const getters = {};
      const setters = {};
      for (const c of fx.controls) {
        const wrap = document.createElement('div');
        wrap.className = 'ctl' + (c.type === 'check' ? ' check' : '');
        const uid = `fx-${fx.id}-${c.id}`;
        if (c.type === 'range') {
          const lab = document.createElement('label');
          lab.className = 'lab';
          lab.htmlFor = uid;
          const name = document.createElement('span');
          name.textContent = c.label;
          const out = document.createElement('output');
          lab.append(name, out);
          const inp = document.createElement('input');
          Object.assign(inp, { type: 'range', id: uid, min: c.min, max: c.max, step: c.step, value: c.value });
          const upd = () => { out.textContent = c.fmt(Number(inp.value)); };
          inp.addEventListener('input', upd);
          inp.addEventListener('dblclick', () => { inp.value = c.value; upd(); });
          upd();
          wrap.append(lab, inp);
          getters[c.id] = () => Number(inp.value);
          setters[c.id] = (v) => { inp.value = v; upd(); };
        } else if (c.type === 'select') {
          const lab = document.createElement('label');
          lab.className = 'lab';
          lab.htmlFor = uid;
          lab.innerHTML = '<span></span>';
          lab.firstChild.textContent = c.label;
          const sel = document.createElement('select');
          sel.id = uid;
          for (const [val, text] of c.options) {
            const o = document.createElement('option');
            o.value = val; o.textContent = text;
            sel.appendChild(o);
          }
          sel.value = c.value;
          wrap.append(lab, sel);
          getters[c.id] = () => sel.value;
          setters[c.id] = (v) => { sel.value = v; };
        } else {
          const lab = document.createElement('label');
          const cb = document.createElement('input');
          cb.type = 'checkbox'; cb.id = uid; cb.checked = !!c.value;
          const t = document.createElement('span');
          t.textContent = c.label;
          lab.append(cb, t);
          wrap.appendChild(lab);
          getters[c.id] = () => cb.checked;
          setters[c.id] = (v) => { cb.checked = !!v; };
        }
        body.appendChild(wrap);
      }
      const values = () => Object.fromEntries(Object.entries(getters).map(([k, f]) => [k, f()]));

      if (fx.presets) {
        const row = document.createElement('div');
        row.className = 'chips';
        for (const p of fx.presets) {
          const b = document.createElement('button');
          b.className = 'chip'; b.textContent = p.label;
          b.onclick = () => Object.entries(p.values).forEach(([k, v]) => setters[k](v));
          row.appendChild(b);
        }
        body.appendChild(row);
      }
      if (fx.quick) {
        const row = document.createElement('div');
        row.className = 'chips';
        for (const q of fx.quick) {
          const b = document.createElement('button');
          b.className = 'chip'; b.textContent = q.label;
          b.onclick = () => applyFx(q.op, q.params || {}, q.msg);
          row.appendChild(b);
        }
        body.appendChild(row);
      }

      const act = document.createElement('div');
      act.className = 'fx-actions';
      const pv = document.createElement('button');
      pv.className = 'btn small'; pv.textContent = 'Прослушать';
      pv.onclick = () => previewFx(fx, values(), pv);
      const ap = document.createElement('button');
      ap.className = 'btn small primary'; ap.textContent = 'Применить';
      ap.onclick = () => applyFx(fx.op, fx.params(values()), fx.msg);
      act.append(pv, ap);
      body.appendChild(act);

      d.addEventListener('toggle', () => {
        if (d.open) list.querySelectorAll('details.fx').forEach((o) => { if (o !== d) o.open = false; });
      });
      list.appendChild(d);
    });
  }

  function fxRange(op) {
    const n = len();
    if (state.sel) return [state.sel.a, state.sel.b];
    const k = Math.min(n, Math.round(1.5 * state.sr));
    if (op === 'fadeIn') return [0, k];
    if (op === 'fadeOut') return [n - k, n];
    return [0, n];
  }

  async function applyFx(op, params, message) {
    if (!state.ch) return;
    const [a, b] = fxRange(op);
    if (b - a < 2) return;
    stopAllAudio();
    setBusy(true, 'Обработка…');
    try {
      const slice = state.ch.map((c) => c.slice(a, b));
      const res = await runDsp(op, params, slice, state.sr);
      let out, sel;
      if (res.mode === 'mix') {
        const outLen = res.channels[0].length;
        const total = Math.max(len(), a + outLen);
        out = state.ch.map((c, i) => {
          const o = new Float32Array(total);
          o.set(c);
          o.fill(0, a, b);
          const r = res.channels[i] || res.channels[0];
          for (let j = 0; j < outLen; j++) o[a + j] += r[j];
          return o;
        });
        sel = state.sel ? { ...state.sel } : null;
      } else {
        const rl = res.channels[0].length;
        out = state.ch.map((c, i) => {
          const r = res.channels[i] || res.channels[0];
          const o = new Float32Array(c.length - (b - a) + rl);
          o.set(c.subarray(0, a), 0);
          o.set(r, a);
          o.set(c.subarray(b), a + rl);
          return o;
        });
        sel = state.sel ? { a, b: a + rl } : null;
      }
      commit(out, message, sel);
      if (op === 'speed') fitView();
    } catch (e) {
      toast('Не удалось обработать: ' + (e.message || e), { err: true });
    } finally {
      setBusy(false);
    }
  }

  async function previewFx(fx, values, btn) {
    if (!state.ch) return;
    if (previewBtn === btn) { stopPreview(); return; }
    stopAllAudio();
    const [ra, rb] = state.sel ? [state.sel.a, state.sel.b] : [state.cursor < len() - 1000 ? state.cursor : 0, len()];
    const b = Math.min(rb, ra + PREVIEW_SEC * state.sr);
    const label = btn.textContent;
    btn.textContent = 'Считаю…';
    btn.disabled = true;
    try {
      const slice = state.ch.map((c) => c.slice(ra, b));
      const res = await runDsp(fx.op, fx.params(values), slice, state.sr);
      const buf = makeBuffer(res.channels, state.sr);
      previewBtn = btn;
      btn.textContent = 'Стоп';
      startNode(buf, 0, buf.duration, false, 0, 0, () => stopPreview());
    } catch (e) {
      btn.textContent = label;
      toast('Не удалось прослушать: ' + (e.message || e), { err: true });
    } finally {
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ *
   *  Открытие файла
   * ------------------------------------------------------------------ */
  async function openPath(p) {
    if (!p) return;
    if (!api.loadAudio) { toast('Приложение запущено вне Electron', { err: true }); return; }
    stopAllAudio();
    setBusy(true, 'Извлекаю звук…');
    try {
      const r = await api.loadAudio(p);
      if (!r || !r.ok) { toast((r && r.error) || 'Не удалось открыть файл', { err: true }); return; }
      const u8 = r.data instanceof ArrayBuffer ? new Uint8Array(r.data) : r.data;
      const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      const dec = window.WAV.decode(ab);
      if (!dec.channels[0].length) { toast('В файле нет звука', { err: true }); return; }
      state.ch = dec.channels;
      state.sr = dec.sampleRate;
      state.name = r.name;
      state.sel = null;
      state.cursor = 0;
      state.history = [];
      state.future = [];
      state.ver++;
      $('empty').hidden = true;
      $('editor').hidden = false;
      $('fileName').textContent = r.name;
      fitView();
      updateUI();
      requestDraw();
      setTimeout(() => $('waveHint').classList.add('gone'), 7000);
    } catch (e) {
      toast('Ошибка: ' + (e.message || e), { err: true });
    } finally {
      setBusy(false);
    }
  }

  async function chooseFile() {
    if (!api.openDialog) return;
    const p = await api.openDialog();
    if (p) openPath(p);
  }

  /* ------------------------------------------------------------------ *
   *  Сохранение
   * ------------------------------------------------------------------ */
  const exFormat = $('exFormat'), exBitrate = $('exBitrate');

  function openExport() {
    if (!state.ch) return;
    stopAllAudio();
    try { const f = localStorage.getItem('wc.format'); if (f) exFormat.value = f; const b = localStorage.getItem('wc.bitrate'); if (b) exBitrate.value = b; } catch (_) { /* нет хранилища */ }
    $('exSelRow').hidden = !state.sel;
    $('exSelOnly').checked = !!state.sel;
    updateExportUI();
    $('exportModal').hidden = false;
    $('exGo').focus();
  }

  function updateExportUI() {
    const lossy = ['mp3', 'm4a', 'ogg'].includes(exFormat.value);
    $('exBitrateRow').hidden = !lossy;
    const peak = window.DSP.peak(state.ch);
    const note = $('exNote');
    note.hidden = !(peak > 1);
    note.textContent = 'Пики выше 0 дБ — при сохранении громкость будет чуть снижена, чтобы звук не хрипел.';
  }
  exFormat.addEventListener('change', updateExportUI);
  $('exCancel').onclick = () => { $('exportModal').hidden = true; };
  $('exportModal').addEventListener('mousedown', (e) => { if (e.target === $('exportModal')) $('exportModal').hidden = true; });

  async function doExport() {
    const onlySel = !$('exSelRow').hidden && $('exSelOnly').checked && state.sel;
    const [a, b] = onlySel ? [state.sel.a, state.sel.b] : [0, len()];
    let chs = state.ch.map((c) => c.subarray(a, b));
    if (window.DSP.peak(chs) > 1) chs = window.DSP.normalize(chs, -0.2);
    $('exportModal').hidden = true;
    const format = exFormat.value, bitrate = Number(exBitrate.value);
    try { localStorage.setItem('wc.format', format); localStorage.setItem('wc.bitrate', exBitrate.value); } catch (_) { /* ignore */ }
    setBusy(true, 'Сохраняю…');
    try {
      const wav = window.WAV.encode16(chs, state.sr);
      const base = state.name.replace(/\.[^.]+$/, '');
      const r = await api.exportAudio({ data: wav, format, bitrate, name: base + '_audio' });
      if (r && r.ok) toast('Сохранено', { action: { label: 'Показать в папке', fn: () => api.showInFolder(r.path) } });
      else if (r && !r.canceled) toast((r && r.error) || 'Не удалось сохранить', { err: true });
    } catch (e) {
      toast('Не удалось сохранить: ' + (e.message || e), { err: true });
    } finally {
      setBusy(false);
    }
  }
  $('exGo').onclick = doExport;

  /* ------------------------------------------------------------------ *
   *  Интерфейс
   * ------------------------------------------------------------------ */
  function updateTransport() {
    const playing = play.active && play.mode === 'main';
    $('btnPlay').innerHTML = `<svg><use href="#i-${playing ? 'pause' : 'play'}"/></svg>`;
    $('btnPlay').title = playing ? 'Пауза (Пробел)' : 'Воспроизведение (Пробел)';
    $('btnLoop').classList.toggle('on', loopOn);
    if (!playing) $('tCur').textContent = fmt(state.cursor / state.sr);
  }

  function updateSelUI() {
    const el = $('selInfo');
    const has = !!state.sel;
    if (has) {
      const { a, b } = state.sel;
      el.innerHTML = `Выделено <b>${fmt(a / state.sr, 2)}</b> — <b>${fmt(b / state.sr, 2)}</b> · ${((b - a) / state.sr).toFixed(2)} с`;
    } else el.textContent = 'Нет выделения';
    for (const id of ['btnTrim', 'btnCut', 'btnMute']) $(id).disabled = !has;
    const sc = $('scope');
    sc.textContent = has ? `выделение · ${((state.sel.b - state.sel.a) / state.sr).toFixed(1)} с` : 'вся запись';
    sc.classList.toggle('on', has);
  }

  function updateUI() {
    const has = !!state.ch;
    $('btnSave').disabled = !has;
    $('btnUndo').disabled = !state.history.length;
    $('btnRedo').disabled = !state.future.length;
    if (has) {
      const n = len();
      $('tTot').textContent = fmt(n / state.sr);
      $('fileMeta').textContent = `${fmt(n / state.sr)} · ${state.ch.length === 1 ? 'моно' : 'стерео'} · ${(state.sr / 1000).toString().replace('.', ',')} кГц`;
    }
    updateSelUI();
    updateTransport();
  }

  /* кнопки */
  $('btnOpen').onclick = chooseFile;
  $('btnOpen2').onclick = chooseFile;
  $('btnSave').onclick = openExport;
  $('btnUndo').onclick = undo;
  $('btnRedo').onclick = redo;
  $('btnPlay').onclick = togglePlay;
  $('btnStop').onclick = stopMain;
  $('btnLoop').onclick = () => { loopOn = !loopOn; updateTransport(); if (play.active) playMain(); };
  $('btnTrim').onclick = trimToSel;
  $('btnCut').onclick = cutSel;
  $('btnMute').onclick = muteSel;
  $('btnZoomIn').onclick = () => zoomAt(0.5, view.start + view.len / 2);
  $('btnZoomOut').onclick = () => zoomAt(2, view.start + view.len / 2);
  $('btnFit').onclick = fitView;

  // после клика мышью снимаем фокус с кнопок, чтобы Пробел не нажимал их повторно
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && e.detail > 0) b.blur();
  });

  /* горячие клавиши */
  document.addEventListener('keydown', (e) => {
    const modal = !$('exportModal').hidden;
    if (e.key === 'Escape') {
      if (modal) $('exportModal').hidden = true;
      else if (state.sel) { state.sel = null; updateSelUI(); requestDraw(); }
      return;
    }
    if (modal) { if (e.key === 'Enter') doExport(); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'select' || (tag === 'input' && e.target.type !== 'range' && e.target.type !== 'checkbox');
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'o') { e.preventDefault(); chooseFile(); return; }
    if (!state.ch) return;
    if (ctrl && e.key.toLowerCase() === 's') { e.preventDefault(); openExport(); return; }
    if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (ctrl && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (ctrl && e.key.toLowerCase() === 'a' && !typing) { e.preventDefault(); state.sel = { a: 0, b: len() }; updateSelUI(); requestDraw(); return; }
    if (typing) return;
    if (e.key === ' ' && tag !== 'button' && tag !== 'summary') { e.preventDefault(); togglePlay(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.sel) { e.preventDefault(); cutSel(); return; }
    if (e.key === 'Home') { state.cursor = 0; ensureVisible(0); updateTransport(); requestDraw(); }
  });

  /* перетаскивание файла */
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('dropMask').hidden = false; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropMask').hidden = true; });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropMask').hidden = true;
    const f = e.dataTransfer.files[0];
    if (!f) return;
    let p = '';
    try { p = api.pathForFile ? api.pathForFile(f) : f.path; } catch (_) { p = f.path; }
    openPath(p);
  });

  if (api.onOpenFile) api.onOpenFile((p) => openPath(p));

  buildFx();
  updateUI();

  // для автотестов интерфейса
  window.__wavecut = { state, view, openPath, applyFx, trimToSel, cutSel, undo, redo, loadChannels };
  function loadChannels(chs, sr, name) {
    state.ch = chs; state.sr = sr; state.name = name || 'test.wav'; state.sel = null; state.cursor = 0;
    state.history = []; state.future = []; state.ver++;
    $('empty').hidden = true; $('editor').hidden = false; $('fileName').textContent = state.name;
    fitView(); updateUI(); requestDraw();
  }
})();
