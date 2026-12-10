'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

/* ffmpeg лежит внутри приложения (пакет ffmpeg-static). В собранной версии
 * он распакован из asar, поэтому путь нужно поправить. */
let ffmpegPath = require('ffmpeg-static');
if (ffmpegPath && ffmpegPath.includes('app.asar') && !ffmpegPath.includes('app.asar.unpacked')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

const MEDIA_EXT = [
  'mp4', 'm4v', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'mpg', 'mpeg', 'ts', '3gp',
  'mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'wma', 'aiff', 'aif',
];

const FORMATS = {
  wav: { name: 'WAV', ext: 'wav', args: ['-c:a', 'pcm_s16le'] },
  mp3: { name: 'MP3', ext: 'mp3', args: ['-c:a', 'libmp3lame'], lossy: true },
  flac: { name: 'FLAC', ext: 'flac', args: ['-c:a', 'flac'] },
  ogg: { name: 'OGG Vorbis', ext: 'ogg', args: ['-c:a', 'libvorbis'], lossy: true },
  m4a: { name: 'M4A (AAC)', ext: 'm4a', args: ['-c:a', 'aac'], lossy: true },
};

let win = null;

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    let err = '';
    p.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-10000);
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(err);
      else reject(Object.assign(new Error('ffmpeg exited with ' + code), { stderr: err }));
    });
  });
}

const tmpName = (ext) => path.join(os.tmpdir(), `wavecut-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
const rmQuiet = (f) => fs.promises.unlink(f).catch(() => {});

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 760,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0e1013',
    title: 'Wavecut',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  // внешние ссылки — в браузере, внутри окна ничего не открываем
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // файл, переданный при запуске («Открыть с помощью…» / перетащили на ярлык)
  const initial = process.argv
    .slice(app.isPackaged ? 1 : 2)
    .find((a) => !a.startsWith('-') && fs.existsSync(a) && fs.statSync(a).isFile());
  if (initial) win.webContents.once('did-finish-load', () => win.webContents.send('open-file', initial));
}

ipcMain.handle('dialog:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Выберите видео или аудио',
    properties: ['openFile'],
    filters: [
      { name: 'Видео и аудио', extensions: MEDIA_EXT },
      { name: 'Все файлы', extensions: ['*'] },
    ],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('audio:load', async (_e, filePath) => {
  const tmp = tmpName('wav');
  try {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'Файл не найден' };
    await runFfmpeg([
      '-v', 'error', '-y', '-i', filePath,
      '-vn', '-map', '0:a:0',
      '-ac', '2', '-ar', '44100', '-c:a', 'pcm_f32le',
      tmp,
    ]);
    const buf = await fs.promises.readFile(tmp);
    return { ok: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), name: path.basename(filePath) };
  } catch (e) {
    const s = (e && e.stderr) || String(e);
    if (/matches no streams|does not contain any stream|no audio/i.test(s)) {
      return { ok: false, error: 'В этом файле нет звуковой дорожки' };
    }
    if (/Invalid data found|could not find codec|moov atom not found/i.test(s)) {
      return { ok: false, error: 'Не удалось прочитать файл — возможно, он повреждён или не является видео/аудио' };
    }
    if (e && e.code === 'ENOENT') return { ok: false, error: 'Не найден встроенный ffmpeg. Переустановите приложение' };
    return { ok: false, error: 'Не удалось извлечь звук: ' + s.split('\n').filter(Boolean).slice(-1)[0] };
  } finally {
    rmQuiet(tmp);
  }
});

ipcMain.handle('audio:export', async (_e, { data, format, bitrate, name }) => {
  const f = FORMATS[format] || FORMATS.wav;
  const r = await dialog.showSaveDialog(win, {
    title: 'Сохранить звук',
    defaultPath: (name || 'audio') + '.' + f.ext,
    filters: [{ name: f.name, extensions: [f.ext] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  let out = r.filePath;
  if (!path.extname(out)) out += '.' + f.ext;
  const tmp = tmpName('wav');
  try {
    const bytes = Buffer.from(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
    if (format === 'wav') {
      await fs.promises.writeFile(out, bytes);
    } else {
      await fs.promises.writeFile(tmp, bytes);
      const args = ['-v', 'error', '-y', '-i', tmp, '-vn', ...f.args];
      if (f.lossy) args.push('-b:a', (bitrate || 192) + 'k');
      args.push(out);
      await runFfmpeg(args);
    }
    return { ok: true, path: out };
  } catch (e) {
    return { ok: false, error: 'Не удалось сохранить: ' + (((e && e.stderr) || String(e)).split('\n').filter(Boolean).slice(-1)[0]) };
  } finally {
    rmQuiet(tmp);
  }
});

ipcMain.handle('shell:show', (_e, p) => {
  if (p) shell.showItemInFolder(p);
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
