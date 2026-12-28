'use strict';
const $ = s => document.querySelector(s);
const ui = {
  stage: $('#stage'), preview: $('#preview'), startBtn: $('#startBtn'), stopBtn: $('#stopBtn'),
  pauseBtn: $('#pauseBtn'), micBtn: $('#micBtn'), timer: $('#timer'), recState: $('#recState'),
  countdown: $('#countdown span'), sync: $('#sync'), syncText: $('#syncText'),
  meterSys: $('#meterSys'), meterMic: $('#meterMic'), meterMicPre: $('#meterMicPre'),
  title: $('#title'), quality: $('#quality'), fps: $('#fps'), format: $('#format'),
  sysAudio: $('#sysAudio'), micOn: $('#micOn'), micSelect: $('#micSelect'), micDetail: $('#micDetail'),
  micGain: $('#micGain'), micGainVal: $('#micGainVal'), countOn: $('#countOn'),
  grid: $('#grid'), libEmpty: $('#libEmpty'), libCount: $('#libCount'), search: $('#search'),
  banner: $('#banner'), pill: $('#serverPill'),
  player: $('#player'), playerVideo: $('#playerVideo'), playerTitle: $('#playerTitle'), playerDl: $('#playerDl'),
};

// ---------- 偏好（只存本机浏览器） ----------
const PREF_KEYS = ['quality', 'fps', 'format', 'sysAudio', 'micOn', 'micSelect', 'micGain', 'countOn'];
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('nasrec.prefs') || '{}');
    for (const k of PREF_KEYS) if (k in p && ui[k]) ui[k].type === 'checkbox' ? (ui[k].checked = p[k]) : (ui[k].value = p[k]);
  } catch {}
}
function savePrefs() {
  try {
    const p = {}; for (const k of PREF_KEYS) p[k] = ui[k].type === 'checkbox' ? ui[k].checked : ui[k].value;
    localStorage.setItem('nasrec.prefs', JSON.stringify(p));
  } catch {}
}

// ---------- 格式探测 ----------
const FORMATS = [
  { ext: 'mp4', label: 'MP4 · H.264（推荐，剪辑软件通用）', types: ['video/mp4;codecs=avc1.640033,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4'] },
  { ext: 'webm', label: 'WebM · VP9（体积更小）', types: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'] },
];
const supported = FORMATS.map(f => ({ ...f, mime: window.MediaRecorder && f.types.find(t => MediaRecorder.isTypeSupported(t)) })).filter(f => f.mime);
for (const f of supported) ui.format.add(new Option(f.label, f.ext));

// ---------- 小工具 ----------
const fmtTime = ms => { const s = Math.floor(ms / 1000); return [s / 3600, (s % 3600) / 60, s % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':'); };
const fmtDur = ms => { const s = Math.round(ms / 1000); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(r).padStart(2, '0'); };
const fmtSize = b => b < 1 << 20 ? (b / 1024).toFixed(0) + ' KB' : b < 1 << 30 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB';
const fmtDate = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let toastT;
function toast(msg, err) { const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : ''); clearTimeout(toastT); toastT = setTimeout(() => t.className = 'toast', 2600); }
async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).error || r.statusText), { status: r.status });
  return r.json();
}
function setState(s, label) {
  ui.stage.dataset.state = s;
  ui.recState.textContent = label;
  document.body.classList.toggle('is-rec', s === 'recording' || s === 'paused');
  document.body.classList.toggle('is-busy', s !== 'idle');
  window.desktop?.setRecState(s, ui.timer.textContent, deskExtra());
}
const deskExtra = () => ({ hasMic: !!rec?.micGainNode, micMuted: ui.micBtn.classList.contains('toggled') });

// ---------- 音量表 ----------
function meterLoop(analyser, el) {
  const buf = new Float32Array(analyser.fftSize);
  let alive = true;
  (function tick() {
    if (!alive) { el.style.width = '0'; return; }
    analyser.getFloatTimeDomainData(buf);
    let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v));
    const db = 20 * Math.log10(peak || 1e-6);
    el.style.width = Math.max(0, Math.min(100, (db + 60) / 60 * 100)) + '%';
    requestAnimationFrame(tick);
  })();
  return () => { alive = false; };
}

// ---------- 麦克风预览 ----------
let micPreview = null;
async function listMics() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const cur = ui.micSelect.value;
    ui.micSelect.innerHTML = '<option value="">默认麦克风</option>' + devs.filter(d => d.deviceId && d.deviceId !== 'default')
      .map(d => `<option value="${esc(d.deviceId)}">${esc(d.label || '麦克风')}</option>`).join('');
    ui.micSelect.value = [...ui.micSelect.options].some(o => o.value === cur) ? cur : '';
  } catch {}
}
function micConstraints() {
  return { audio: { deviceId: ui.micSelect.value ? { exact: ui.micSelect.value } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
}
async function startMicPreview() {
  stopMicPreview();
  if (!ui.micOn.checked || rec) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(micConstraints());
    if (rec || micPreview) { stream.getTracks().forEach(t => t.stop()); return; }
    const ctx = new AudioContext();
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    const g = ctx.createGain(); g.gain.value = ui.micGain.value / 100;
    ctx.createMediaStreamSource(stream).connect(g).connect(an);
    micPreview = { stream, ctx, g, stop: meterLoop(an, ui.meterMicPre) };
    $('#micHint').textContent = '录入你的讲解';
    listMics();
  } catch (e) {
    $('#micHint').textContent = '无法访问麦克风，请检查浏览器权限';
  }
}
function stopMicPreview() {
  if (!micPreview) return;
  micPreview.stop(); micPreview.stream.getTracks().forEach(t => t.stop()); micPreview.ctx.close();
  micPreview = null;
}

// ---------- 录制 ----------
let rec = null; // 当前录制会话

// 正在选择录制对象 / 准备中：再按开始键或快捷键不能再开一次
let starting = false;
async function startRecording() {
  if (starting || rec) return;
  starting = true;
  try { await startRecordingInner(); }
  finally {
    starting = false;
    // 没开始成功（取消、出错）：通知桌面版把为录制而最小化的窗口还原
    if (!rec) window.desktop?.setRecState('idle', '', deskExtra());
  }
}
async function startRecordingInner() {
  if (!navigator.mediaDevices?.getDisplayMedia) return toast('当前页面无法录屏：请用 HTTPS 地址打开', true);
  const fmt = supported.find(f => f.ext === ui.format.value) || supported[0];
  if (!fmt) return toast('浏览器不支持 MediaRecorder，请换 Chrome / Edge', true);
  savePrefs();

  const h = +ui.quality.value, fps = +ui.fps.value;
  const video = { frameRate: { ideal: fps, max: fps }, cursor: 'always' };
  // 桌面版先按原始分辨率拿画面（框选区域要原始像素），拿到后再按清晰度缩小
  if (h && !window.desktop) { video.height = { ideal: h, max: h }; video.width = { ideal: Math.round(h * 16 / 9), max: Math.round(h * 16 / 9) }; }

  let display, mic;
  let withAudio = ui.sysAudio.checked;
  const ask = () => navigator.mediaDevices.getDisplayMedia({
    video, audio: withAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false } : false,
    systemAudio: withAudio ? 'include' : 'exclude', selfBrowserSurface: 'exclude', surfaceSwitching: 'include', monitorTypeSurfaces: 'include',
  });
  try {
    try { display = await ask(); }
    catch (e) {
      // 桌面版：已经选好了录制对象，系统偶发拒绝（Invalid capture constraints 等），用同一个对象自动再试一次
      if (e.name === 'NotAllowedError' || !(await window.desktop?.retryCapture?.().catch(() => false))) throw e;
      // 系统声音打不开（没有播放设备、声卡被独占等）：不让整次录制失败，去掉系统声音再试
      const audioFailed = withAudio && /audio/i.test(e.message);
      if (audioFailed) withAudio = false;
      await sleep(300);
      display = await ask();
      if (audioFailed) toast('系统声音打不开（' + e.message + '），本次只录画面和麦克风', true);
    }
  } catch (e) {
    diag('getDisplayMedia failed', e.name + ' ' + e.message);
    // 用户取消不提示；其它失败要说出来，不能没反应
    const cancelled = e.name === 'NotAllowedError' || (e.name === 'AbortError' && window.desktop && !/constraint/i.test(e.message));
    if (!cancelled) toast('无法开始录屏：' + e.message + '，请再试一次', true);
    return;
  }
  stopMicPreview();
  if (ui.micOn.checked) {
    try { mic = await navigator.mediaDevices.getUserMedia(micConstraints()); }
    catch { toast('麦克风不可用，本次只录屏幕声音', true); }
  }
  let vTrack = display.getVideoTracks()[0];
  let cropper = null;
  const region = window.desktop?.getRegion ? await window.desktop.getRegion().catch(() => null) : null;
  if (region) {
    try { cropper = await cropTrack(vTrack, region, fps); vTrack = cropper.track; }
    catch (e) { console.error(e); toast('区域裁剪失败，本次录整个屏幕', true); }
  } else if (h && window.desktop) {
    await vTrack.applyConstraints({ height: { max: h }, width: { max: Math.round(h * 16 / 9) }, frameRate: { ideal: fps, max: fps } }).catch(() => {});
  }
  const sysTrack = display.getAudioTracks()[0];
  if (withAudio && !sysTrack) toast('没有拿到系统声音：选择共享时请勾选「共享音频」', true);

  // 混音：系统声音 + 麦克风 → 一条音轨
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  const stops = [];
  let micGainNode = null;
  if (sysTrack) {
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    ctx.createMediaStreamSource(new MediaStream([sysTrack])).connect(an).connect(dest);
    stops.push(meterLoop(an, ui.meterSys));
  }
  if (mic) {
    micGainNode = ctx.createGain(); micGainNode.gain.value = ui.micGain.value / 100;
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    ctx.createMediaStreamSource(mic).connect(micGainNode).connect(an).connect(dest);
    stops.push(meterLoop(an, ui.meterMic));
  }
  const tracks = [vTrack, ...(sysTrack || mic ? dest.stream.getAudioTracks() : [])];
  const stream = new MediaStream(tracks);

  ui.preview.srcObject = cropper ? new MediaStream([vTrack]) : display; ui.preview.play().catch(() => {});
  const settings = { ...vTrack.getSettings() };
  if (cropper) { settings.width = cropper.width; settings.height = cropper.height; }
  const pixels = (settings.width || 1920) * (settings.height || 1080);
  const vbps = Math.round(Math.min(24e6, Math.max(3e6, pixels * (settings.frameRate || fps) * 0.12)));

  if (cropper) stops.push(cropper.stop);
  rec = {
    display, mic, ctx, stops, micGainNode, stream, fmt,
    session: null, queue: [], uploading: false, seq: 0, sent: 0, failed: false,
    started: 0, pausedAt: 0, pausedTotal: 0, timerId: 0, ended: false,
  };
  // 录制对象没了（窗口被关闭、显示器断开、系统收回权限）就结束并保存，并说明原因
  display.getVideoTracks()[0].addEventListener('ended', () => { diag('source ended', '');  if (rec && !rec.ended) toast(rec.mr ? '录制对象已关闭或不可用，已自动结束并保存' : '录制对象已关闭或不可用，本次没有开始', true); stopRecording(); });

  diag('capture', JSON.stringify({ video: settings, region, audio: tracks.length - 1, fmt: fmt.mime }));
  // 倒计时的同时先试录一下：有的电脑上编码器起不来，MediaRecorder 一开始就报错停止，录出 0 KB。
  // 试录失败就自动换下一种格式
  const probe = pickWorkingFormat(stream, fmt, vbps);

  if (ui.countOn.checked) {
    setState('countdown', '准备');
    for (let i = 3; i > 0; i--) {
      if (!rec || rec.ended) return;
      ui.countdown.textContent = i; window.desktop?.setRecState('countdown', String(i), deskExtra()); ui.countdown.classList.remove('tick'); void ui.countdown.offsetWidth; ui.countdown.classList.add('tick');
      await sleep(1000);
    }
    if (!rec || rec.ended) return;
  }

  const useFmt = await probe;
  if (!rec || rec.ended) return;
  if (!useFmt) { cleanup(); setState('idle', '待机'); return toast('这台电脑上的视频编码器启动失败，没法录制。请把日志发给开发者（设置里「打开日志」）', true); }
  if (useFmt !== fmt) toast(`${fmt.ext.toUpperCase()} 编码在这台电脑上启动失败，本次改用 ${useFmt.ext.toUpperCase()}`, true);
  rec.fmt = useFmt;
  try {
    rec.session = await api('/api/recordings', { method: 'POST', body: JSON.stringify({ title: ui.title.value, ext: useFmt.ext, mime: useFmt.mime, width: settings.width, height: settings.height }) });
  } catch (e) { cleanup(); setState('idle', '待机'); return toast('保存位置写不进去：' + e.message, true); }
  if (!rec || rec.ended) { const s = rec?.session; if (s) api(`/api/sessions/${s.id}/finish`, { method: 'POST', body: '{}' }).then(() => api(`/api/recordings/${encodeURIComponent(s.file)}`, { method: 'DELETE' })).catch(() => {}); return; }

  const mr = new MediaRecorder(stream, { mimeType: useFmt.mime, videoBitsPerSecond: vbps, audioBitsPerSecond: 192000, videoKeyFrameIntervalDuration: 2000 });
  rec.mr = mr;
  let chunks = 0;
  mr.ondataavailable = e => { if (++chunks <= 3) diag('chunk', e.data?.size); if (e.data && e.data.size) { rec.queue.push(e.data); pump(); } };
  mr.onstart = () => diag('recorder start', useFmt.mime);
  mr.onstop = () => { diag('recorder stop', 'chunks=' + chunks); finish(); };
  mr.onerror = e => { diag('recorder error', (e.error?.name || '') + ' ' + (e.error?.message || '')); toast('录制出错，已保存到出错前：' + (e.error?.message || e.error?.name || '未知错误'), true); };
  mr.start(2000); // 每 2 秒切一段，边录边传，浏览器崩了也只丢最后两秒
  rec.started = performance.now();
  rec.timerId = setInterval(updateTimer, 250);
  setState('recording', '录制中');
  ui.stopBtn.disabled = ui.pauseBtn.disabled = false;
  ui.micBtn.disabled = !mic;
  setTimeout(() => uploadThumb(rec), 1200);
  ui.pauseBtn.classList.remove('toggled'); ui.micBtn.classList.remove('toggled');
  updateSync();
}

// 诊断日志：桌面版写到本机日志文件，出问题时可以发给开发者
function diag(what, detail) {
  const line = `${new Date().toISOString()} ${what} ${detail ?? ''}`;
  console.log(line);
  window.desktop?.log?.(line);
}

// 用同一条流试录最多 2.5 秒，第一段数据出来且没报错就算可用；按 首选 → 其它支持的格式 依次试
async function pickWorkingFormat(stream, first, vbps) {
  const order = [first, ...supported.filter(f => f !== first)];
  for (const f of order) {
    const ok = await new Promise(resolve => {
      let mr, done = false;
      const end = v => { if (done) return; done = true; clearTimeout(t); try { mr && mr.state !== 'inactive' && mr.stop(); } catch {} resolve(v); };
      // 有数据，或启动后撑过 1.5 秒没报错，都算可用（MP4 要等到第一个关键帧才出数据）
      let t = setTimeout(() => end(false), 5000); // 硬件编码器第一次启动可能要好几秒
      try {
        mr = new MediaRecorder(stream, { mimeType: f.mime, videoBitsPerSecond: vbps, audioBitsPerSecond: 192000 });
        mr.ondataavailable = e => { if (e.data?.size) end(true); };
        mr.onstart = () => { clearTimeout(t); t = setTimeout(() => end(mr.state === 'recording'), 1200); };
        mr.onerror = e => { diag('probe error', f.mime + ' ' + (e.error?.name || '') + ' ' + (e.error?.message || '')); end(false); };
        mr.onstop = () => end(false);
        mr.start(300);
      } catch (e) { diag('probe throw', f.mime + ' ' + e.message); end(false); }
    });
    diag('probe', f.mime + ' ' + (ok ? 'ok' : 'FAILED'));
    if (ok) return f;
    if (!rec || rec.ended) return null;
  }
  return null;
}

// ---------- 框选区域：把整屏画面裁成选中的矩形 ----------
// region 是相对整屏的比例 {fx, fy, fw, fh}。优先用 Chromium 的 breakout box 逐帧裁剪（不经过页面渲染，
// 窗口最小化也照常工作）；没有这个能力时退回 canvas 方案。
async function cropTrack(src, region, fps) {
  const s = src.getSettings();
  let W = s.width, H = s.height;
  if (!W || !H) { // 有的驱动首帧前拿不到尺寸，等一下
    await sleep(300); const t = src.getSettings(); W = t.width || 1920; H = t.height || 1080;
  }
  const even = v => Math.max(2, Math.round(v / 2) * 2);
  const rect = r => {
    const x = Math.min(even(region.fx * r.w), r.w - 2), y = Math.min(even(region.fy * r.h), r.h - 2);
    return { x, y, width: Math.min(even(region.fw * r.w), r.w - x - (r.w - x) % 2), height: Math.min(even(region.fh * r.h), r.h - y - (r.h - y) % 2) };
  };
  if (window.MediaStreamTrackProcessor && window.MediaStreamTrackGenerator && window.VideoFrame) {
    const proc = new MediaStreamTrackProcessor({ track: src, maxBufferSize: 2 });
    const gen = new MediaStreamTrackGenerator({ kind: 'video' });
    let cw = 0, ch = 0, ctx2 = null, canvas = null;
    const transform = new TransformStream({
      transform(frame, ctl) {
        try {
          const fw = frame.codedWidth, fh = frame.codedHeight;
          const vr = rect({ w: frame.displayWidth || fw, h: frame.displayHeight || fh });
          // 用 OffscreenCanvas 真正裁出像素，避免编码器忽略 visibleRect 时录出整屏
          if (!canvas || cw !== vr.width || ch !== vr.height) {
            cw = vr.width; ch = vr.height;
            canvas = new OffscreenCanvas(cw, ch); ctx2 = canvas.getContext('2d', { alpha: false, desynchronized: true });
          }
          ctx2.drawImage(frame, vr.x, vr.y, vr.width, vr.height, 0, 0, cw, ch);
          ctl.enqueue(new VideoFrame(canvas, { timestamp: frame.timestamp, duration: frame.duration ?? undefined }));
        } finally { frame.close(); }
      },
    });
    const ac = new AbortController();
    proc.readable.pipeThrough(transform, { signal: ac.signal }).pipeTo(gen.writable, { signal: ac.signal }).catch(() => {});
    const first = rect({ w: W, h: H });
    return { track: gen, width: first.width, height: first.height, stop: () => { ac.abort(); gen.stop(); } };
  }
  // 兜底：video → canvas → captureStream
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.srcObject = new MediaStream([src]);
  await v.play().catch(() => {});
  const r = rect({ w: v.videoWidth || W, h: v.videoHeight || H });
  const c = document.createElement('canvas'); c.width = r.width; c.height = r.height;
  const g = c.getContext('2d', { alpha: false });
  const out = c.captureStream(fps).getVideoTracks()[0];
  const id = setInterval(() => { if (v.videoWidth) { const q = rect({ w: v.videoWidth, h: v.videoHeight }); g.drawImage(v, q.x, q.y, q.width, q.height, 0, 0, c.width, c.height); } }, 1000 / fps);
  return { track: out, width: c.width, height: c.height, stop: () => { clearInterval(id); out.stop(); v.srcObject = null; } };
}

// 从预览画面截一帧做封面（没有 ffmpeg 时也有封面）
async function uploadThumb(r) {
  try {
    const v = ui.preview;
    if (!r || r.ended || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = 640; c.height = Math.round(640 * v.videoHeight / v.videoWidth);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.82));
    if (blob) await fetch(`/api/sessions/${r.session.id}/thumb`, { method: 'PUT', body: blob });
  } catch {}
}

function elapsed() {
  if (!rec || !rec.started) return 0;
  const now = rec.pausedAt || performance.now();
  return now - rec.started - rec.pausedTotal;
}
let lastTitleSec = -1;
function updateTimer() {
  ui.timer.textContent = fmtTime(elapsed());
  const sec = Math.floor(elapsed() / 1000);
  if (window.desktop && sec !== lastTitleSec) { lastTitleSec = sec; window.desktop.setRecState(ui.stage.dataset.state, ui.timer.textContent, deskExtra()); }
}

function togglePause() {
  if (!rec?.mr) return;
  if (rec.mr.state === 'recording') {
    rec.mr.pause(); rec.pausedAt = performance.now();
    ui.pauseBtn.classList.add('toggled'); setState('paused', '已暂停');
  } else if (rec.mr.state === 'paused') {
    rec.pausedTotal += performance.now() - rec.pausedAt; rec.pausedAt = 0;
    rec.mr.resume(); ui.pauseBtn.classList.remove('toggled'); setState('recording', '录制中');
  }
}
function toggleMic() {
  if (!rec?.micGainNode) return;
  const muted = ui.micBtn.classList.toggle('toggled');
  rec.micGainNode.gain.setTargetAtTime(muted ? 0 : ui.micGain.value / 100, rec.ctx.currentTime, 0.02);
  toast(muted ? '麦克风已静音' : '麦克风已开启');
  window.desktop?.setRecState(ui.stage.dataset.state, ui.timer.textContent, deskExtra());
}

function stopRecording() {
  if (!rec || rec.ended) return;
  rec.ended = true;
  if (rec.pausedAt) { rec.pausedTotal += performance.now() - rec.pausedAt; rec.pausedAt = 0; }
  rec.duration = elapsed();
  ui.stopBtn.disabled = ui.pauseBtn.disabled = ui.micBtn.disabled = true;
  if (rec.mr && rec.mr.state !== 'inactive') { setState('saving', '保存中'); rec.mr.stop(); }
  else { // 还在倒计时就停了：丢弃
    const s = rec.session; cleanup(); setState('idle', '待机');
    if (s) api(`/api/sessions/${s.id}/finish`, { method: 'POST', body: '{}' }).then(() => api(`/api/recordings/${encodeURIComponent(s.file)}`, { method: 'DELETE' })).catch(() => {});
  }
}

async function pump() {
  if (!rec || rec.uploading) return;
  rec.uploading = true;
  const r = rec;
  while (r.queue.length) {
    const blob = r.queue[0];
    let delay = 1000;
    for (;;) {
      try {
        const res = await fetch(`/api/sessions/${r.session.id}/chunks/${r.seq}`, { method: 'PUT', body: blob });
        if (res.ok) break;
        if (res.status === 409) { const j = await res.json(); if (j.expected === r.seq) await sleep(200); r.seq = j.expected; continue; }
        throw new Error(res.status);
      } catch {
        r.failed = true; updateSync();
        await sleep(delay); delay = Math.min(delay * 2, 10000);
      }
    }
    r.failed = false; r.queue.shift(); r.seq++; r.sent += blob.size; updateSync();
  }
  r.uploading = false;
  if (r.onDrained) r.onDrained();
}
function updateSync() {
  if (!rec) { ui.sync.className = 'sync'; ui.syncText.textContent = '—'; return; }
  const pending = rec.queue.length;
  ui.sync.className = 'sync ' + (rec.failed ? 'warn' : 'ok');
  ui.syncText.textContent = rec.failed ? `网络中断，待重传 ${pending} 段` : fmtSize(rec.sent) + (pending > 1 ? ` · 队列 ${pending}` : '');
}

async function finish() {
  const r = rec;
  if (!r) return;
  if (r.queue.length || r.uploading) await new Promise(ok => { r.onDrained = ok; pump(); });
  try {
    const toMp4 = window.desktop && r.fmt.ext === 'webm';
    if (toMp4) setState('saving', '转成 MP4…');
    const j = await api(`/api/sessions/${r.session.id}/finish`, { method: 'POST', body: JSON.stringify({ duration: Math.round(r.duration) }) });
    if (j.convertError) toast('已保存为 WebM，' + j.convertError, true);
    else toast(window.desktop ? (toMp4 ? '已保存（已转成 MP4）' : '已保存') : '已保存到 NAS');
  } catch (e) { toast('保存失败：' + e.message, true); }
  cleanup(); setState('idle', '待机'); ui.title.value = '';
  loadLibrary();
}

function cleanup() {
  if (!rec) return;
  clearInterval(rec.timerId);
  rec.stops.forEach(f => f());
  rec.display.getTracks().forEach(t => t.stop());
  rec.mic?.getTracks().forEach(t => t.stop());
  rec.ctx.close().catch(() => {});
  ui.preview.srcObject = null;
  rec = null;
  ui.timer.textContent = '00:00:00';
  updateSync();
  startMicPreview();
}

// ---------- 录像库 ----------
let items = [], libFfmpeg = false;
async function loadLibrary() {
  try {
    const j = await api('/api/recordings');
    items = j.items; libFfmpeg = !!j.ffmpeg;
    ui.pill.className = 'pill ok'; ui.pill.lastElementChild.textContent = window.desktop ? '就绪' : 'NAS 已连接';
    if (!window.desktop && (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia)) {
      const url = `https://${location.hostname}:${j.httpsPort}`;
      ui.banner.hidden = false;
      ui.banner.innerHTML = window.isSecureContext
        ? '当前浏览器不支持屏幕录制，请使用桌面版 Chrome 或 Edge。'
        : `浏览器只允许在 HTTPS 下录屏。请改用 <a href="${url}">${url}</a> 打开（首次会提示证书不受信任，点「高级 → 继续访问」即可）。`;
      ui.startBtn.disabled = true;
    }
    renderLibrary();
  } catch (e) {
    ui.pill.className = 'pill err'; ui.pill.lastElementChild.textContent = '无法连接 NAS';
  }
}
const ICON = {
  dl: '<svg viewBox="0 0 24 24"><path d="M12 4v11m-4-4 4 4 4-4M5 20h14"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
  del: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
};
function renderLibrary() {
  const q = ui.search.value.trim().toLowerCase();
  const list = items.filter(i => !q || i.title.toLowerCase().includes(q));
  ui.libCount.textContent = items.length || '';
  ui.libEmpty.hidden = items.length > 0;
  ui.grid.innerHTML = list.map(i => {
    const src = `/media/${encodeURIComponent(i.file)}`;
    const media = i.thumb ? `<img src="${i.thumb}" loading="lazy" alt="">` : `<video src="${src}#t=0.5" preload="metadata" muted></video>`;
    return `<article class="card" data-file="${esc(i.file)}">
      <div class="thumb" data-act="play">${media}
        ${i.recording ? '<span class="live">REC</span>' : ''}
        ${i.duration ? `<span class="dur">${fmtDur(i.duration)}</span>` : ''}
        <span class="play">${ICON.play}</span>
      </div>
      <div class="card-body">
        <div class="card-info">
          <div class="card-title" title="${esc(i.title)}">${esc(i.title)}</div>
          <div class="card-meta">${fmtDate(i.createdAt)} · ${fmtSize(i.size)}${i.width ? ` · ${i.height}p` : ''}</div>
        </div>
        <div class="card-acts">
          <a href="${src}?download" title="下载" download>${ICON.dl}</a>
          ${/\.webm$/i.test(i.file) && libFfmpeg && !i.recording ? `<button data-act="mp4" class="mp4" title="转成 MP4"${i.converting ? ' disabled' : ''}>${i.converting ? '转换中' : 'MP4'}</button>` : ''}
          ${window.desktop ? `<button data-act="reveal" title="在文件夹中显示">${ICON.folder}</button>` : ''}
          <button data-act="rename" title="重命名">${ICON.edit}</button>
          <button data-act="del" class="danger" title="删除">${ICON.del}</button>
        </div>
      </div>
    </article>`;
  }).join('');
}
ui.grid.addEventListener('click', e => libAction(e).catch(err => toast(err.message, true)));
async function libAction(e) {
  const btn = e.target.closest('[data-act]'); if (!btn) return;
  const file = btn.closest('.card').dataset.file;
  const item = items.find(i => i.file === file);
  const act = btn.dataset.act;
  if (act === 'play') openPlayer(item);
  if (act === 'reveal') window.desktop?.showFile(file);
  if (act === 'mp4') {
    btn.disabled = true; btn.textContent = '转换中';
    toast('正在转成 MP4，视频越长越久…');
    try { await api(`/api/recordings/${encodeURIComponent(file)}/mp4`, { method: 'POST', body: '{}' }); toast('已转成 MP4'); }
    finally { loadLibrary(); }
  }
  if (act === 'rename') {
    const t = await askText('重命名', item.title);
    if (t && t.trim()) { await api(`/api/recordings/${encodeURIComponent(file)}`, { method: 'PATCH', body: JSON.stringify({ title: t }) }); loadLibrary(); }
  }
  if (act === 'del' && confirm(`删除「${item.title}」？\n文件会从 NAS 上移除，无法恢复。`)) {
    await api(`/api/recordings/${encodeURIComponent(file)}`, { method: 'DELETE' }); toast('已删除'); loadLibrary();
  }
}

// 文字输入框。桌面版（Electron）不支持 window.prompt()，调用会直接返回 null，所以自己做一个
function askText(title, value, okLabel = '确定') {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.className = 'ask';
    d.innerHTML = `<form method="dialog"><h3></h3><input type="text" maxlength="80"><div class="ask-acts">
      <button value="cancel" class="btn ghost">取消</button><button value="ok" class="btn primary"></button></div></form>`;
    d.querySelector('h3').textContent = title;
    const input = d.querySelector('input'); input.value = value || '';
    d.querySelector('[value=ok]').textContent = okLabel;
    if (okLabel === '关闭') d.querySelector('[value=cancel]').remove();
    d.addEventListener('close', () => { const ok = d.returnValue === 'ok'; d.remove(); resolve(ok ? input.value : null); });
    document.body.append(d); d.showModal(); input.select();
  });
}

let playing = null;
function openPlayer(item) {
  playing = item;
  const src = `/media/${encodeURIComponent(item.file)}`;
  ui.playerTitle.value = item.title;
  ui.playerDl.href = src + '?download';
  ui.playerVideo.src = src;
  ui.player.showModal();
  ui.playerVideo.play().catch(() => {});
}
ui.player.addEventListener('close', () => { ui.playerVideo.pause(); ui.playerVideo.removeAttribute('src'); ui.playerVideo.load(); });
$('#playerClose').onclick = () => ui.player.close();
ui.player.addEventListener('click', e => { if (e.target === ui.player) ui.player.close(); });
$('#playerCopy').onclick = async () => {
  const url = location.origin + `/media/${encodeURIComponent(playing.file)}`;
  try { await navigator.clipboard.writeText(url); toast('链接已复制'); } catch { askText('复制链接', url, '关闭'); }
};
ui.playerTitle.addEventListener('change', async () => {
  if (!ui.playerTitle.value.trim()) return;
  await api(`/api/recordings/${encodeURIComponent(playing.file)}`, { method: 'PATCH', body: JSON.stringify({ title: ui.playerTitle.value }) });
  toast('已重命名'); loadLibrary();
});

// ---------- 绑定 ----------
ui.startBtn.onclick = startRecording;
ui.stopBtn.onclick = stopRecording;
ui.pauseBtn.onclick = togglePause;
ui.micBtn.onclick = toggleMic;
ui.search.oninput = renderLibrary;
ui.micOn.onchange = () => { ui.micDetail.hidden = !ui.micOn.checked; savePrefs(); startMicPreview(); };
ui.micSelect.onchange = () => { savePrefs(); startMicPreview(); };
ui.micGain.oninput = () => {
  ui.micGainVal.textContent = ui.micGain.value + '%';
  if (micPreview) micPreview.g.gain.value = ui.micGain.value / 100;
  if (rec?.micGainNode && !ui.micBtn.classList.contains('toggled')) rec.micGainNode.gain.value = ui.micGain.value / 100;
};
ui.micGain.onchange = savePrefs;
for (const k of ['quality', 'fps', 'format', 'sysAudio', 'countOn']) ui[k].onchange = savePrefs;
navigator.mediaDevices?.addEventListener?.('devicechange', listMics);
window.addEventListener('beforeunload', e => { if (rec) { e.preventDefault(); e.returnValue = ''; } });

loadPrefs();
if (!supported.some(f => f.ext === ui.format.value) && supported[0]) ui.format.value = supported[0].ext;
ui.micDetail.hidden = !ui.micOn.checked;
ui.micGainVal.textContent = ui.micGain.value + '%';
setState('idle', '待机');
if (window.desktop) initDesktop();
loadLibrary();
setInterval(() => { if (!rec) loadLibrary(); }, 15000);
// 麦克风预览需要用户手势后的 AudioContext；首次点击页面时启动
document.addEventListener('pointerdown', function once() { document.removeEventListener('pointerdown', once); startMicPreview(); });

// ---------- 桌面版（Electron） ----------
async function initDesktop() {
  const d = window.desktop;
  document.body.classList.add('is-desktop');
  const cfg = await d.getConfig();
  $('#deskSettings').hidden = false;
  $('.brand-sub').textContent = '桌面版 · v' + cfg.version;
  const dirPath = $('#dirPath'), minOn = $('#minOn');
  const showDir = p => { dirPath.textContent = p.length > 30 ? '…' + p.slice(-29) : p; dirPath.title = p + '\n点击打开文件夹'; };
  showDir(cfg.saveDir);
  minOn.checked = cfg.minimizeOnRecord;
  minOn.onchange = () => d.setConfig({ minimizeOnRecord: minOn.checked });
  const capMode = $('#capMode'), barOn = $('#barOn');
  capMode.value = cfg.captureMode || 'ask';
  barOn.checked = cfg.floatingBar !== false;
  $('#title').closest('.field').after(capMode.closest('.field'));
  const capHint = () => {
    $('#capHint').textContent = { ask: '每次弹出选择框', window: '自动录你最后使用的窗口（例如浏览器）', screen: '自动录鼠标所在的屏幕', region: '开始时单击选一个窗口，或按住拖出一块区域' }[capMode.value];
    $('.stage-hint').innerHTML = {
      ask: '点击后选择要录制的 <b>屏幕</b> 或 <b>窗口</b>，也可以按 <b>Ctrl + Shift + R</b>',
      window: '会自动录制你 <b>最后使用的窗口</b>。在浏览器里按 <b>Ctrl + Shift + R</b> 最方便',
      screen: '会自动录制 <b>鼠标所在的屏幕</b>，也可以按 <b>Ctrl + Shift + R</b>',
      region: '点击后 <b>单击要录的窗口</b>，或 <b>按住鼠标拖出区域</b>。也可以按 <b>Ctrl + Shift + R</b>',
    }[capMode.value];
  };
  capHint();
  capMode.onchange = () => { capHint(); d.setConfig({ captureMode: capMode.value }); };
  barOn.onchange = () => d.setConfig({ floatingBar: barOn.checked });
  d.onSourceChosen((name, type) => toast(type === 'screen' ? '录制整个屏幕' : '录制窗口：' + (name.length > 28 ? name.slice(0, 28) + '…' : name)));
  dirPath.onclick = () => d.openDir();
  $('#openLog').onclick = () => d.openLog();
  $('#dirChange').onclick = async () => { const p = await d.chooseDir(); if (p) { showDir(p); toast('保存位置已更改'); loadLibrary(); } };
  $('#sysNote').textContent = d.platform === 'win32'
    ? '系统声音会录下电脑正在播放的所有声音。录网页教程时建议关掉音乐等其他声音。'
    : 'macOS 上桌面版暂不支持录制系统声音。';

  // 录制源选择器
  const picker = $('#picker'), grid = $('#pickerGrid'), okBtn = $('#pickerOk');
  let sources = [], type = 'screen', chosen = null, resolveFn = null;
  const render = () => {
    const list = sources.filter(s => s.type === type);
    if (type === 'region') {
      grid.innerHTML = `<button class="src region-card on" data-id="region">
        <div class="region-ill"><i></i><span>在屏幕上选取</span></div>
        <div class="src-name"><span>点「开始录制」后：鼠标移到窗口上单击，录这个窗口；按住拖动，录框出的区域；Esc 取消</span></div>
      </button>`;
      chosen = 'region'; okBtn.disabled = false;
      for (const b of $('#pickerTabs').children) b.classList.toggle('on', b.dataset.type === type);
      return;
    }
    grid.innerHTML = list.length ? list.map(s => `
      <button class="src${s.id === chosen ? ' on' : ''}" data-id="${esc(s.id)}">
        <img class="shot" src="${s.thumb}" alt="">
        <div class="src-name">${s.appIcon ? `<img src="${s.appIcon}" alt="">` : ''}<span>${esc(s.name)}</span></div>
      </button>`).join('') : '<div class="picker-empty">没有可录制的' + (type === 'screen' ? '屏幕' : '窗口') + '</div>';
    okBtn.disabled = !chosen;
    for (const b of $('#pickerTabs').children) b.classList.toggle('on', b.dataset.type === type);
  };
  const done = v => { if (!resolveFn) return; const f = resolveFn; resolveFn = null; picker.close(); f(v); };
  $('#pickerTabs').onclick = e => { const b = e.target.closest('button'); if (b) { if (type === 'region') chosen = null; type = b.dataset.type; render(); } };
  grid.onclick = e => { const b = e.target.closest('.src'); if (b) { chosen = b.dataset.id; render(); } };
  grid.ondblclick = e => { const b = e.target.closest('.src'); if (b) done(b.dataset.id); };
  okBtn.onclick = () => done(chosen);
  $('#pickerCancel').onclick = $('#pickerClose').onclick = () => done(null);
  picker.addEventListener('cancel', e => { e.preventDefault(); done(null); });
  d.onPickSource(list => new Promise(resolve => {
    // 屏幕统一显示为中文名
    const scr = list.filter(s => s.type === 'screen');
    scr.forEach((s, i) => { s.name = scr.length === 1 ? '整个屏幕' : `屏幕 ${i + 1}`; });
    sources = list; type = 'screen';
    const screens = list.filter(s => s.type === 'screen');
    chosen = screens.length === 1 ? screens[0].id : null;
    $('#pickerNote').textContent = ui.sysAudio.checked && d.platform === 'win32' ? '系统声音会一起录制（可在右侧设置里关闭）' : '本次不录制系统声音';
    resolveFn = resolve; render(); picker.showModal();
  }));

  // 全局快捷键 / 任务栏按钮
  d.onHotkey(k => {
    if (k === 'toggle') { if (!rec) startRecording(); else stopRecording(); }
    if (k === 'pause') togglePause();
    if (k === 'mic') toggleMic();
  });
}
