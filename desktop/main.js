// NAS Recorder 桌面版（Electron 主进程）
// 内置 server.js 只监听 127.0.0.1，窗口加载 http://127.0.0.1:<port>（localhost 属于安全上下文，可直接录屏）
'use strict';
const { app, BrowserWindow, session, desktopCapturer, ipcMain, dialog, shell, globalShortcut, nativeImage, Menu, screen } = require('electron');
const path = require('path');
const fs = require('fs');

// ffmpeg-static 打包后位于 app.asar.unpacked
try {
  const ff = require('ffmpeg-static');
  if (ff) process.env.FFMPEG_PATH = ff.replace('app.asar', 'app.asar.unpacked');
} catch {}

const server = require('../server.js');
// 桌面版：录出来是 WebM（MP4 编码器在这台电脑上起不来时）就自动转成 MP4
server.setConvertWebm(true);
const { listWindows, windowRect } = require('./winlist.js');

if (!app.requestSingleInstanceLock()) app.quit();

// 录制时主窗口会最小化。Windows 会把最小化/被挡住的窗口当成「后台」，降低定时器和画面处理频率，
// 表现为倒计时一结束计时就停、画面卡住像暂停了。录屏软件需要关掉这些后台节流
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');

const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
const config = Object.assign(
  { saveDir: path.join(app.getPath('videos'), 'NAS Recorder'), minimizeOnRecord: true, captureMode: 'ask', floatingBar: true },
  (() => { try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; } })(),
);
const saveConfig = () => { try { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); } catch {} };

let win = null;
// 主窗口还在（没被关闭销毁）。窗口关掉后再碰它会抛 "Object has been destroyed"
const alive = () => !!win && !win.isDestroyed();
let recState = 'idle', minimizedForRec = false;
const icon = name => nativeImage.createFromPath(path.join(__dirname, 'icons', name));

function applySaveDir(dir) {
  try { server.setDataDir(dir); return true; }
  catch (e) { dialog.showErrorBox('无法使用这个文件夹', `${dir}\n\n${e.message}`); return false; }
}

async function createWindow() {
  if (!applySaveDir(config.saveDir)) { config.saveDir = path.join(app.getPath('videos'), 'NAS Recorder'); applySaveDir(config.saveDir); saveConfig(); }
  const port = await server.startLocal(0);

  win = new BrowserWindow({
    width: 1440, height: 940, minWidth: 980, minHeight: 680,
    backgroundColor: '#0c0d0f', title: 'NAS Recorder', show: false,
    icon: path.join(__dirname, 'icons', 'app.png'),
    autoHideMenuBar: true,
    // 最小化后也要继续处理画面（框选区域录制在本窗口里裁剪画面）
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, spellcheck: false, backgroundThrottling: false },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());
  // 主窗口关掉就整个退出：悬浮条、录制框这些隐藏窗口还在的话，程序会留在后台，
  // 再次打开时去操作已经销毁的主窗口就会弹 "Object has been destroyed" 报错
  win.on('closed', () => {
    win = null;
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
    app.quit();
  });
  win.loadURL(`http://127.0.0.1:${port}/`);

  // 权限白名单：只允许本软件自己的页面使用 麦克风/屏幕录制/复制链接，其它一律拒绝
  const appOrigin = `http://127.0.0.1:${port}`;
  const ALLOWED = new Set(['media', 'display-capture', 'clipboard-sanitized-write']);
  const okOrigin = u => { try { return new URL(u).origin === appOrigin; } catch { return false; } };
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => cb(ALLOWED.has(perm) && okOrigin(details.requestingUrl || wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, perm, origin) => ALLOWED.has(perm) && okOrigin(origin));

  // 不允许跳转到外部页面；外部链接交给系统浏览器
  win.webContents.on('will-navigate', (e, url) => { if (!okOrigin(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });

  // 录像库里点「下载」：弹出另存为，默认放「下载」文件夹、用录像原来的文件名
  session.defaultSession.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ title: '另存为', defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });

  // 录制中关闭窗口要确认
  win.on('close', e => {
    if (recState === 'idle' || recState === 'countdown') return;
    const r = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['继续录制', '仍然退出'], defaultId: 0, cancelId: 0, message: '正在录制，退出会丢失最后几秒。', detail: '建议先点「结束并保存」。' });
    if (r === 0) e.preventDefault();
  });

  // getDisplayMedia → 弹出应用内的屏幕/窗口选择器
  session.defaultSession.setDisplayMediaRequestHandler(async (request, cb) => {
    // 只能回调一次。取消时 callback({}) 在新版 Electron 会抛错，页面就一直卡在等待，所以失败时改传 null
    let answered = false;
    const callback = v => {
      if (answered) return; answered = true;
      try { cb(v); } catch (e) { if (v && !v.video) { try { cb(null); } catch {} } else console.error(e); }
    };
    try {
      const opts = { types: ['screen', 'window'], thumbnailSize: { width: 480, height: 270 }, fetchWindowIcons: true };
      let sources = await desktopCapturer.getSources(opts);
      // 偶发返回空列表（显卡驱动刚初始化等），稍等重试一次
      if (!sources.some(s => s.id.startsWith('screen'))) { await new Promise(r => setTimeout(r, 600)); sources = await desktopCapturer.getSources(opts); }
      const isOwn = s => s.name.startsWith('NAS Recorder');
      let chosen = null;
      pendingRegion = null; pendingWindow = null;
      const retry = retryChoice && Date.now() - retryChoice.t < 15000 ? retryChoice : null;
      retryChoice = null; lastChoice = null;
      if (retry && (chosen = sources.find(s => s.id === retry.id))) {
        // 上一次选好了但系统没给画面：直接用同一个录制源再要一次，不再让用户重选
        pendingRegion = retry.region; pendingWindow = retry.window;
      } else if (config.captureMode === 'region') {
        chosen = await pickRegion(sources);
        if (!chosen) return callback({});
      } else if (config.captureMode === 'window') {
        // Windows 按 Z 序返回窗口：排除本软件后的第一个，就是你刚才在用的窗口
        chosen = sources.find(s => s.id.startsWith('window') && s.name.trim() && !isOwn(s));
      } else if (config.captureMode === 'screen') {
        const cur = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        chosen = sources.find(s => s.id.startsWith('screen') && s.display_id === String(cur.id)) || sources.find(s => s.id.startsWith('screen'));
      }
      if (chosen) {
        if (!pendingRegion) send('source-chosen', chosen.name, chosen.id.startsWith('screen') ? 'screen' : 'window');
      } else {
        const list = sources
          .filter(s => !isOwn(s))
          .map(s => ({ id: s.id, name: s.name, type: s.id.startsWith('screen') ? 'screen' : 'window', thumb: s.thumbnail.toDataURL(), appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
        if (win.isMinimized()) win.restore();
        win.focus();
        const id = await askRenderer('pick-source', list);
        chosen = id === 'region' ? await pickRegion(sources) : sources.find(s => s.id === id);
        if (!chosen) return callback({});
      }
      if (!pendingRegion) captureDisplay = displayFor(chosen);
      lastChoice = { id: chosen.id, region: pendingRegion, window: pendingWindow, t: Date.now() };
      // Windows 支持 loopback：录下整个系统的声音
      callback(request.audioRequested && process.platform === 'win32' ? { video: chosen, audio: 'loopback' } : { video: chosen });
      if (config.minimizeOnRecord) setTimeout(() => { if (win && !win.isDestroyed()) { minimizedForRec = true; win.minimize(); } }, 150);
    } catch (e) {
      console.error(e); callback({});
    }
  });

  updateThumbar();
}

// ---------- 框选区域 ----------
// 在鼠标所在的屏幕上盖一层半透明遮罩，按住拖出矩形。返回该屏幕的录制源，区域存进 pendingRegion，
// 渲染进程拿到整屏画面后按区域裁剪。
let pendingRegion = null, pendingWindow = null, frameWin = null, frameTimer = null;
function selectRegion(display) {
  return new Promise(resolve => {
    const ov = new BrowserWindow({
      ...display.bounds, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false,
      alwaysOnTop: true, skipTaskbar: true, hasShadow: false, fullscreenable: false, show: false, enableLargerThanScreen: true,
      title: 'NAS Recorder Region', backgroundColor: '#00000000',
      webPreferences: { preload: path.join(__dirname, 'region-preload.js'), contextIsolation: true, sandbox: true },
    });
    ov.setAlwaysOnTop(true, 'screen-saver');
    let settled = false;
    const finish = v => {
      if (settled) return; settled = true;
      ipcMain.removeListener('region:done', onDone);
      if (!ov.isDestroyed()) ov.destroy();
      resolve(v);
    };
    // 页面坐标是相对遮罩窗口的。Windows 缩放 125%/150% 时遮罩窗口不一定正好盖住整块屏幕，
    // 所以按窗口的实际位置换算成屏幕坐标（DIP），不能假设窗口左上角就是屏幕左上角
    const onDone = (e, rect) => {
      if (e.sender !== ov.webContents) return;
      if (rect && !rect.full && !ov.isDestroyed()) {
        const cb = ov.getContentBounds();
        const kx = rect.vw ? cb.width / rect.vw : 1, ky = rect.vh ? cb.height / rect.vh : 1;
        rect.abs = { x: cb.x + rect.x * kx, y: cb.y + rect.y * ky, width: rect.w * kx, height: rect.h * ky };
      }
      finish(rect);
    };
    ipcMain.on('region:done', onDone);
    ov.on('closed', () => finish(null));
    ov.once('ready-to-show', () => {
      ov.setBounds(display.bounds); ov.show(); ov.focus();
      // 窗口列表按遮罩窗口的实际位置换算，和页面里的鼠标坐标对得上
      if (!ov.isDestroyed()) ov.webContents.send('region:windows', windowsOn(ov.getContentBounds()));
    });
    ov.loadFile(path.join(__dirname, 'region.html'));
  });
}
// 遮罩窗口范围内的窗口，换算成相对遮罩窗口的 DIP 坐标（页面里的鼠标坐标就是这个）
function windowsOn(b) {
  let list = [];
  try { list = listWindows(process.pid); } catch {}
  return list.map(w => {
    const r = process.platform === 'win32' ? screen.screenToDipRect(null, { x: w.x, y: w.y, width: w.width, height: w.height }) : w;
    return { hwnd: w.hwnd, title: w.title, x: r.x - b.x, y: r.y - b.y, width: r.width, height: r.height };
  }).filter(w => w.x < b.width && w.y < b.height && w.x + w.width > 0 && w.y + w.height > 0);
}
async function pickRegion(sources) {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  // 主窗口挡在前面时先藏起来，框选完再说
  const wasVisible = alive() && win.isVisible() && !win.isMinimized();
  if (wasVisible) win.minimize();
  if (wasVisible) await new Promise(r => setTimeout(r, 250));
  const rect = await selectRegion(display);
  const findScreen = () => sources.find(s => s.id.startsWith('screen') && s.display_id === String(display.id))
    || sources.find(s => s.id.startsWith('screen'));
  let src = rect && findScreen();
  if (rect && !src) {
    // 选择前拿的录制源列表偶发不全，框选完再取一次
    try { sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }); } catch {}
    src = findScreen();
  }
  if (!rect || !src) { if (wasVisible && alive()) { win.restore(); win.focus(); } return null; }
  captureDisplay = display;
  if (rect.window) {
    // 优先直接录这个窗口：窗口移动、被别的窗口挡住都照样录。找不到对应的录制源时退回按窗口位置框选
    const ws = sources.find(s => s.id.startsWith('window:') && s.id.split(':')[1] === rect.window);
    if (ws) { pendingWindow = rect.window; return ws; }
  }
  if (!rect.full && rect.abs) {
    // 屏幕坐标 → 相对整块屏幕的比例；渲染进程按实际画面分辨率换算，不受缩放和清晰度设置影响
    const d = display.bounds, a = rect.abs;
    const x1 = Math.max(d.x, a.x), y1 = Math.max(d.y, a.y);
    const x2 = Math.min(d.x + d.width, a.x + a.width), y2 = Math.min(d.y + d.height, a.y + a.height);
    if (x2 - x1 >= 20 && y2 - y1 >= 20) {
      pendingRegion = {
        fx: (x1 - d.x) / d.width, fy: (y1 - d.y) / d.height, fw: (x2 - x1) / d.width, fh: (y2 - y1) / d.height,
        bounds: { x: Math.round(x1), y: Math.round(y1), width: Math.round(x2 - x1), height: Math.round(y2 - y1) },
      };
    }
  }
  return src;
}
// 录制中在区域外侧画一圈虚线框提示位置（防录入、鼠标可穿透）
const FRAME_PAD = 6; // 框画在录制范围外侧，不压住画面
function frameBoundsFor(b) { return { x: Math.round(b.x - FRAME_PAD), y: Math.round(b.y - FRAME_PAD), width: Math.round(b.width + FRAME_PAD * 2), height: Math.round(b.height + FRAME_PAD * 2) }; }
function showFrame(b) {
  hideFrame();
  frameWin = new BrowserWindow({
    ...frameBoundsFor(b),
    frame: false, transparent: true, resizable: false, movable: false, focusable: false, skipTaskbar: true, hasShadow: false,
    alwaysOnTop: true, show: false, title: 'NAS Recorder Frame', backgroundColor: '#00000000', enableLargerThanScreen: true,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  frameWin.setAlwaysOnTop(true, 'screen-saver');
  frameWin.setIgnoreMouseEvents(true);
  frameWin.setContentProtection(true);
  frameWin.once('ready-to-show', () => frameWin && !frameWin.isDestroyed() && frameWin.showInactive());
  frameWin.on('closed', () => { frameWin = null; });
  frameWin.loadFile(path.join(__dirname, 'frame.html'));
}
function hideFrame() { clearInterval(frameTimer); frameTimer = null; if (frameWin && !frameWin.isDestroyed()) frameWin.destroy(); frameWin = null; }
// 录单个窗口时，框跟着窗口走；窗口最小化时先藏起来
function followWindow(hwnd) {
  const dip = () => { const r = windowRect(hwnd); return r && (process.platform === 'win32' ? screen.screenToDipRect(null, r) : r); };
  const first = dip();
  if (!first) return;
  showFrame(first);
  let last = JSON.stringify(first);
  frameTimer = setInterval(() => {
    if (!frameWin || frameWin.isDestroyed()) return;
    const r = dip();
    if (!r) { if (frameWin.isVisible()) frameWin.hide(); return; }
    const k = JSON.stringify(r);
    if (k !== last) { last = k; frameWin.setBounds(frameBoundsFor(r)); }
    if (!frameWin.isVisible()) frameWin.showInactive();
  }, 200);
}

// 主进程 → 渲染进程请求，等待回复
let reqSeq = 0;
function askRenderer(channel, payload) {
  const id = ++reqSeq;
  return new Promise(resolve => {
    const onReply = (_e, rid, value) => { if (rid !== id) return; ipcMain.removeListener(channel + ':reply', onReply); resolve(value); };
    ipcMain.on(channel + ':reply', onReply);
    if (!alive()) { ipcMain.removeListener(channel + ':reply', onReply); return resolve(null); }
    win.webContents.send(channel, id, payload);
  });
}

// 任务栏缩略图按钮（鼠标悬停任务栏图标时出现）+ 标题显示计时
function updateThumbar(elapsedText = '') {
  if (!win || win.isDestroyed()) return;
  const recording = recState === 'recording' || recState === 'paused';
  win.setTitle(recording ? `${recState === 'paused' ? '❚❚ 已暂停' : '● 录制中'} ${elapsedText} — NAS Recorder` : 'NAS Recorder');
  if (process.platform !== 'win32') return;
  try {
    win.setThumbarButtons(recording ? [
      { tooltip: recState === 'paused' ? '继续 (Ctrl+Shift+P)' : '暂停 (Ctrl+Shift+P)', icon: icon(recState === 'paused' ? 'thumb-play.png' : 'thumb-pause.png'), click: () => send('hotkey', 'pause') },
      { tooltip: '结束并保存 (Ctrl+Shift+R)', icon: icon('thumb-stop.png'), click: () => send('hotkey', 'toggle') },
    ] : []);
    win.setOverlayIcon(recording ? icon('overlay-rec.png') : null, recording ? '录制中' : '');
  } catch {}
}
const send = (ch, ...a) => win && !win.isDestroyed() && win.webContents.send(ch, ...a);

// ---------- IPC ----------
// ---------- 诊断日志（userData/logs/nas-recorder.log，超过 1 MB 轮换一次） ----------
const LOG_FILE = path.join(app.getPath('userData'), 'logs', 'nas-recorder.log');
function diagLog(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 1 << 20) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}
ipcMain.on('diag:log', (_e, line) => diagLog(line));
ipcMain.handle('diag:open', () => { diagLog(new Date().toISOString() + ' log opened v' + app.getVersion()); shell.showItemInFolder(LOG_FILE); });

// 选好了录制源但 getDisplayMedia 仍然失败（偶发）：渲染进程请求用同一个源重试一次。没有选过（用户取消）则返回 false
let lastChoice = null, retryChoice = null;
ipcMain.handle('capture:retry', () => {
  if (!lastChoice || Date.now() - lastChoice.t > 15000) return false;
  retryChoice = lastChoice; lastChoice = null;
  return true;
});
// 渲染进程拿到画面后取本次框选的区域（取一次即清空）
ipcMain.handle('capture:region', () => {
  const r = pendingRegion; pendingRegion = null;
  const w = pendingWindow; pendingWindow = null;
  if (r) showFrame(r.bounds);
  else if (w) followWindow(w);
  return r ? { fx: r.fx, fy: r.fy, fw: r.fw, fh: r.fh } : null;
});
ipcMain.handle('config:get', () => ({ ...config, ffmpeg: server.hasFfmpeg, version: app.getVersion() }));
ipcMain.handle('config:set', (_e, patch) => {
  if ('minimizeOnRecord' in patch) config.minimizeOnRecord = !!patch.minimizeOnRecord;
  if ('floatingBar' in patch) config.floatingBar = !!patch.floatingBar;
  if (['ask', 'window', 'screen', 'region'].includes(patch.captureMode)) config.captureMode = patch.captureMode;
  saveConfig();
  return config;
});
ipcMain.handle('dir:choose', async () => {
  if (server.isBusy()) { dialog.showErrorBox('正在录制', '录制结束后再更改保存位置。'); return null; }
  const r = await dialog.showOpenDialog(win, { title: '选择录像保存位置（可以选 NAS 的网络共享文件夹）', defaultPath: config.saveDir, properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  if (!applySaveDir(r.filePaths[0])) return null;
  config.saveDir = r.filePaths[0]; saveConfig();
  return config.saveDir;
});
ipcMain.handle('dir:open', () => shell.openPath(config.saveDir));
ipcMain.handle('file:show', (_e, file) => {
  if (typeof file !== 'string' || /[\\/]/.test(file)) return;
  shell.showItemInFolder(path.join(config.saveDir, file));
});
ipcMain.on('rec:state', (_e, state, elapsedText, extra) => {
  const changed = state !== recState;
  recState = state;
  // 录制结束，或为录制最小化了却没开始成功（出错时要让人看到提示）：把主窗口还原
  if (state === 'idle' && (changed || minimizedForRec) && alive() && win.isMinimized()) { win.restore(); win.focus(); }
  if (state === 'idle') minimizedForRec = false;
  updateThumbar(elapsedText);
  updateBar(state, elapsedText, extra || {});
});
// 悬浮条上的按钮 → 交给主界面执行
ipcMain.on('bar:action', (_e, action) => {
  if (action === 'open') { if (alive()) { win.restore(); win.focus(); } return; }
  if (['toggle', 'pause', 'mic'].includes(action)) send('hotkey', action);
});

// ---------- 右下角悬浮控制条 ----------
let bar = null, captureDisplay = null;
const BAR_W = 304, BAR_H = 60, MARGIN = 20;
function displayFor(src) {
  if (src && src.display_id) { const d = screen.getAllDisplays().find(x => String(x.id) === src.display_id); if (d) return d; }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}
function ensureBar() {
  if (bar && !bar.isDestroyed()) return bar;
  bar = new BrowserWindow({
    width: BAR_W, height: BAR_H, frame: false, transparent: true, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: false,
    title: 'NAS Recorder Bar', backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'bar-preload.js'), contextIsolation: true, sandbox: true },
  });
  bar.setAlwaysOnTop(true, 'screen-saver');
  bar.setVisibleOnAllWorkspaces(true);
  // 不被录进视频（Windows 10 2004+ 会从画面里完全剔除）
  bar.setContentProtection(true);
  bar.loadFile(path.join(__dirname, 'bar.html'));
  bar.on('closed', () => { bar = null; });
  return bar;
}
function placeBar() {
  const wa = (captureDisplay || screen.getPrimaryDisplay()).workArea;
  bar.setBounds({ x: Math.round(wa.x + wa.width - BAR_W - MARGIN), y: Math.round(wa.y + wa.height - BAR_H - MARGIN), width: BAR_W, height: BAR_H });
}
function updateBar(state, text, extra) {
  const active = ['countdown', 'recording', 'paused', 'saving'].includes(state);
  if (!config.floatingBar || !active) {
    if (bar && !bar.isDestroyed() && bar.isVisible()) { bar.hide(); bar.webContents.send('bar:state', { state: 'idle' }); }
    if (state === 'idle') { captureDisplay = null; hideFrame(); }
    return;
  }
  const b = ensureBar();
  const push = () => b.webContents.send('bar:state', { state, text, ...extra });
  if (!b.isVisible()) {
    placeBar();
    if (b.webContents.isLoading()) b.webContents.once('did-finish-load', () => { push(); b.showInactive(); });
    else { push(); b.showInactive(); }
  } else push();
}

// ---------- 生命周期 ----------
app.on('second-instance', () => {
  if (alive()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  else if (app.isReady()) createWindow().catch(e => diagLog('reopen failed ' + e.message));
});
app.whenReady().then(async () => {
  diagLog(`${new Date().toISOString()} app start v${app.getVersion()} ${process.platform} ${require('os').release()} displays=${JSON.stringify(screen.getAllDisplays().map(d => ({ b: d.bounds, s: d.scaleFactor })))}`);
  await createWindow();
  // 全局快捷键：窗口最小化时也能控制
  globalShortcut.register('CommandOrControl+Shift+R', () => send('hotkey', 'toggle'));
  globalShortcut.register('CommandOrControl+Shift+P', () => send('hotkey', 'pause'));
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
