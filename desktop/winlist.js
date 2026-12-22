// 列出 Windows 上当前可见的顶层窗口（按 Z 序，最上面的在前），给「点选窗口」用。
// 用 koffi 直接调 user32 / dwmapi，不需要编译原生模块。其它系统或加载失败时返回空列表，
// 选取界面会退回到只能框选。
'use strict';
let api = null, loadError = null;

function load() {
  if (api || loadError) return api;
  if (process.platform !== 'win32') { loadError = new Error('not windows'); return null; }
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const dwm = koffi.load('dwmapi.dll');
    // HWND 用指针宽度的整数表示，方便直接拼出 desktopCapturer 的 "window:<hwnd>:0"
    const EnumProc = koffi.proto('bool __stdcall NasRecEnumProc(intptr_t hwnd, intptr_t lParam)');
    api = {
      EnumWindows: user32.func('bool __stdcall EnumWindows(NasRecEnumProc *cb, intptr_t lParam)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)'),
      IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hwnd)'),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ uint8_t *buf, int maxCount)'),
      GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)'),
      GetWindow: user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32_t cmd)'),
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32_t *pid)'),
      DwmGetWindowAttribute: dwm.func('int32_t __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32_t attr, _Out_ uint8_t *value, uint32_t size)'),
    };
  } catch (e) { loadError = e; api = null; console.error('winlist:', e.message); }
  return api;
}

const GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x08000000, GW_OWNER = 4;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;

// 返回 [{ hwnd, title, x, y, width, height }]，坐标是屏幕物理像素
function listWindows(excludePid) {
  const a = load();
  if (!a) return [];
  const out = [];
  const titleBuf = Buffer.alloc(512 * 2), rectBuf = Buffer.alloc(16), cloakBuf = Buffer.alloc(4);
  try {
    a.EnumWindows((hwnd) => {
      try {
        if (!a.IsWindowVisible(hwnd) || a.IsIconic(hwnd)) return true;
        const ex = Number(a.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
        if (ex & WS_EX_TOOLWINDOW) return true;
        if ((ex & WS_EX_NOACTIVATE) && a.GetWindow(hwnd, GW_OWNER)) return true;
        // 被 DWM 隐藏的窗口（别的虚拟桌面、挂起的 UWP 应用）
        if (a.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakBuf, 4) === 0 && cloakBuf.readUInt32LE(0)) return true;
        const pid = [0]; a.GetWindowThreadProcessId(hwnd, pid);
        if (excludePid && pid[0] === excludePid) return true;
        const n = a.GetWindowTextW(hwnd, titleBuf, 512);
        const title = n > 0 ? titleBuf.toString('utf16le', 0, n * 2) : '';
        if (!title.trim() || title === 'Program Manager') return true;
        if (a.DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, 16) !== 0) return true;
        const l = rectBuf.readInt32LE(0), t = rectBuf.readInt32LE(4), r = rectBuf.readInt32LE(8), b = rectBuf.readInt32LE(12);
        if (r - l < 40 || b - t < 30) return true;
        out.push({ hwnd: String(hwnd), title, x: l, y: t, width: r - l, height: b - t });
      } catch {}
      return true;
    }, 0);
  } catch (e) { console.error('winlist:', e.message); }
  return out;
}

// 单个窗口当前的位置（物理像素）；窗口已关闭或最小化时返回 null
function windowRect(hwnd) {
  const a = load();
  if (!a) return null;
  try {
    const h = Number(hwnd);
    if (!a.IsWindowVisible(h) || a.IsIconic(h)) return null;
    const buf = Buffer.alloc(16);
    if (a.DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, buf, 16) !== 0) return null;
    const l = buf.readInt32LE(0), t = buf.readInt32LE(4), r = buf.readInt32LE(8), b = buf.readInt32LE(12);
    return r - l > 0 && b - t > 0 ? { x: l, y: t, width: r - l, height: b - t } : null;
  } catch { return null; }
}

module.exports = { listWindows, windowRect };
