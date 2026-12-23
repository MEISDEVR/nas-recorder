// Windows 端到端测试：启动桌面版，按指定录制对象录 6 秒，报告结果（只在 CI 里跑）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const puppeteer = require('puppeteer-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mode = process.argv[2] || 'screen';
const extra = (process.argv[3] || '').split(' ').filter(Boolean);
const tag = mode + (extra.length ? '-' + extra.join('').replace(/[^a-z0-9.]/gi, '') : '');
const OUT = path.resolve('e2e-out', tag); fs.mkdirSync(OUT, { recursive: true });
const cfgDir = path.join(process.env.APPDATA, 'NAS Recorder'); fs.mkdirSync(cfgDir, { recursive: true });
fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ captureMode: mode, saveDir: OUT, minimizeOnRecord: true, floatingBar: true }));
const exe = process.env.APP_EXE;
const log = fs.createWriteStream(path.join(OUT, 'app.log'));
const app = spawn(exe, ['--remote-debugging-port=9333', '--enable-logging', '--v=0', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
app.stdout.pipe(log); app.stderr.pipe(log);
(async () => {
  await sleep(12000);
  const b = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9333', defaultViewport: null });
  const find = async (re, n = 60) => { for (let i = 0; i < n; i++) { for (const t of b.targets()) if (t.type() === 'page' && re.test(t.url())) return t.page(); await sleep(250); } return null; };
  const main = await find(/127\.0\.0\.1:\d+\/$/);
  const events = [];
  main.on('console', m => events.push('[console] ' + m.text()));
  main.on('pageerror', e => events.push('[pageerror] ' + e.message));
  await main.evaluate(() => {
    window.__ev = [];
    const t = document.getElementById('toast');
    new MutationObserver(() => window.__ev.push(performance.now().toFixed(0) + ' toast: ' + t.textContent)).observe(t, { childList: true, characterData: true, subtree: true });
    const st = document.getElementById('stage');
    new MutationObserver(() => window.__ev.push(performance.now().toFixed(0) + ' state: ' + st.dataset.state)).observe(st, { attributes: true });
    const O = window.MediaRecorder;
    window.MediaRecorder = class extends O {
      constructor(s, o) { super(s, o); window.__ev.push('MR new ' + JSON.stringify(o) + ' tracks=' + s.getTracks().map(t => t.kind + ':' + t.readyState + ':' + JSON.stringify(t.getSettings())).join(' | '));
        this.addEventListener('error', e => window.__ev.push('MR error ' + (e.error && (e.error.name + ' ' + e.error.message))));
        this.addEventListener('stop', () => window.__ev.push(performance.now().toFixed(0) + ' MR stop'));
        this.addEventListener('dataavailable', e => window.__ev.push('MR data ' + e.data.size));
        this.addEventListener('start', () => window.__ev.push(performance.now().toFixed(0) + ' MR start')); }
    };
    const g = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async c => { try { const s = await g(c); window.__ev.push('gdm ok ' + s.getTracks().map(t => t.kind + ':' + t.label).join(',')); s.getTracks().forEach(t => t.addEventListener('ended', () => window.__ev.push(performance.now().toFixed(0) + ' src track ended ' + t.kind))); return s; } catch (e) { window.__ev.push('gdm err ' + e.name + ' ' + e.message); throw e; } };
  });
  const cdp = await main.target().createCDPSession();
  cdp.send('Runtime.evaluate', { expression: 'startRecording()', userGesture: true });
  if (mode === 'region') {
    const ov = await find(/region\.html/, 40);
    events.push('overlay ' + !!ov);
    if (ov) {
      await sleep(1000);
      await ov.screenshot({ path: path.join(OUT, 'overlay.png') }).catch(() => {});
      await ov.mouse.move(150, 120); await ov.mouse.down(); await ov.mouse.move(700, 480, { steps: 10 }); await ov.mouse.up().catch(() => {});
    }
  }
  await sleep(10000);
  await main.evaluate(() => stopRecording()).catch(() => {});
  await sleep(6000);
  const ev = await main.evaluate(() => window.__ev).catch(e => ['eval failed ' + e.message]);
  const files = fs.readdirSync(OUT).filter(f => /\.(mp4|webm)$/.test(f)).map(f => f + ' ' + fs.statSync(path.join(OUT, f)).size);
  const report = [...events, ...ev, 'FILES: ' + files.join(', ')].join('\n');
  fs.writeFileSync(path.join(OUT, 'report.txt'), report);
  console.log('===== ' + tag + ' =====\n' + report);
  b.disconnect(); app.kill(); process.exit(0);
})().catch(e => { console.error(e); app.kill(); process.exit(1); });
