//! 原生窗口「移动 / 缩放」钩子（仅 Windows）。
//!
//! 背景：用户拖动原生标题栏时，Windows 会进入模态移动循环
//! （`WM_ENTERSIZEMOVE` → … → `WM_EXITSIZEMOVE`）。该模态循环跑在
//! `DispatchMessage` 内部，Tauri 的事件循环线程在此期间被阻塞，
//! 前端 `onMoved` 事件只有等拖拽结束后才会补发——所以纯前端无法
//! 在「拖拽进行中」感知到拖拽。
//!
//! 这里给主窗口挂一个子类化窗口过程（SetWindowSubclass），在拖拽 /
//! 缩放开始与结束时向前端 emit `window-drag` 事件；前端据此暂停
//! 终端输出刷新与仓库轮询，把主线程让给窗口移动，消除拖拽卡顿。

// Win32 风格的类型别名（DWORD_PTR / UINT_PTR 等），关闭驼峰命名检查
#![allow(non_camel_case_types)]

use tauri::{Emitter, Manager};

type LRESULT = isize;
type UINT_PTR = usize;
type DWORD_PTR = usize;
/// SUBCLASSPROC：子类化窗口过程签名
type SUBCLASSPROC =
    unsafe extern "system" fn(isize, u32, usize, isize, UINT_PTR, DWORD_PTR) -> LRESULT;

const WM_ENTERSIZEMOVE: u32 = 0x0231;
const WM_EXITSIZEMOVE: u32 = 0x0232;

#[link(name = "user32")]
extern "system" {
    fn SetWindowSubclass(hwnd: isize, proc: SUBCLASSPROC, id: UINT_PTR, refdata: DWORD_PTR) -> i32;
    fn DefSubclassProc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> LRESULT;
}

/// 子类化窗口过程：拖拽 / 缩放开始与结束时把状态转发给前端。
///
/// `refdata` 是 `Box::into_raw` 出来的 `AppHandle` 裸指针，整个应用
/// 生命周期内有效（窗口销毁时子类化自动移除，进程退出时由系统回收，
/// 不做手动释放）。`emit` 底层是一次直接的 `ExecuteScript` COM 调用，
/// 在窗口过程（主线程）内执行是安全的，不会与事件循环形成死锁。
unsafe extern "system" fn subclass_proc(
    hwnd: isize,
    msg: u32,
    wparam: usize,
    lparam: isize,
    _id: UINT_PTR,
    refdata: DWORD_PTR,
) -> LRESULT {
    let dragging = match msg {
        WM_ENTERSIZEMOVE => true,
        WM_EXITSIZEMOVE => false,
        // 其余消息原样链回 tao 的窗口过程（务必调用，否则 tao 收不到这些消息）
        _ => return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
    };
    if refdata != 0 {
        let app = &*(refdata as *const tauri::AppHandle);
        let _ = app.emit("window-drag", dragging);
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

/// 给主窗口安装拖拽 / 缩放钩子（在 `setup` 中调用一次）。
/// 窗口不存在或取句柄失败时静默跳过（不影响正常使用）。
pub fn install(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = win.hwnd() else {
        return;
    };
    let hwnd_raw = hwnd.0 as isize;
    let refdata = Box::into_raw(Box::new(app.clone())) as DWORD_PTR;
    let ok = unsafe { SetWindowSubclass(hwnd_raw, subclass_proc, 0, refdata) };
    if ok == 0 {
        // 安装失败：回收 AppHandle，避免泄漏
        drop(unsafe { Box::from_raw(refdata as *mut tauri::AppHandle) });
    }
}
