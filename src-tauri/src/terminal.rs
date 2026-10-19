//! 内嵌终端：多个独立 cmd 会话（每个 tab 一个），输出实时推给前端。
//!
//! 通过管道与 cmd.exe 通信（CREATE_NO_WINDOW，不弹外部控制台窗口）：
//! - term_new 创建一个常驻 cmd 会话（工作目录 = 仓库根目录），返回会话 id
//! - stdout/stderr 持续读并按 ~16ms 窗口合并成批量 `term-output` 事件推给前端
//! - term_exec 向指定会话的 stdin 写入命令
//!
//! 进程树清理：Windows 上用 Job Object（KILL_ON_JOB_CLOSE）绑定 cmd 进程，
//! 关闭会话时 TerminateJobObject 瞬间杀掉整棵树（含 npm/node 等孙进程），
//! 替代原来「taskkill 阻塞等待」的方案；Job 创建失败时降级为 detach 的
//! taskkill（同样不阻塞）。
//!
//! 线程模型：所有命令均为 async，阻塞操作（spawn / 写 stdin / 杀进程）统一
//! 在 tauri 的 blocking 线程池执行，绝不占用主线程（主线程 = Windows 消息
//! 循环线程，被占住会导致窗口拖不动、按钮点不了）。

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 推给前端的一行终端输出（id 指明所属会话）
#[derive(Serialize, Clone)]
pub struct TermLine {
    pub id: String,
    pub text: String,
    pub is_err: bool,
}

/// 输出合并窗口：reader 线程读到的行先攒进共享缓冲，距上次冲刷超过该间隔
/// 才合并成一次批量事件 emit。高频输出（npm run dev）时事件量从每秒上千条
/// 降到约 60 条，避免 IPC 事件洪峰打垮 webview 主线程。
const FLUSH_INTERVAL: Duration = Duration::from_millis(16);

struct TermSession {
    child: Child,
    stdin: ChildStdin,
    /// 会话对应仓库路径（预留在会话内，当前逻辑未读取）
    #[allow(dead_code)]
    repo: String,
    /// 停止 OutBatcher 后台定时冲刷线程的标志（kill_session 时置位）
    out_stop: Arc<AtomicBool>,
    /// Windows：绑定 cmd 进程树的 Job（关闭时秒杀整棵树）
    #[cfg(windows)]
    job: Option<job::JobHandle>,
}

static TERMS: Mutex<Option<HashMap<String, TermSession>>> = Mutex::new(None);
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn terms_map() -> Result<std::sync::MutexGuard<'static, Option<HashMap<String, TermSession>>>, String> {
    TERMS.lock().map_err(|_| "终端锁不可用".to_string())
}

#[cfg(windows)]
fn no_console(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn no_console(cmd: &mut Command) -> &mut Command {
    cmd
}

fn nodejs_dir() -> Option<PathBuf> {
    for p in [
        PathBuf::from(r"C:\Program Files\nodejs"),
        PathBuf::from(r"C:\Program Files (x86)\nodejs"),
    ] {
        if p.join("npm.cmd").exists() || p.join("npm.exe").exists() {
            return Some(p);
        }
    }
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        let p = PathBuf::from(la).join(r"Programs\nodejs");
        if p.join("npm.cmd").exists() {
            return Some(p);
        }
    }
    None
}

/// 解码终端输出：优先 UTF-8，失败则按 GBK（cmd 默认代码页 936）兜底，避免中文乱码
fn decode(buf: &[u8]) -> String {
    match std::str::from_utf8(buf) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::GBK.decode(buf).0.to_string(),
    }
}

/// 会话输出合并器：reader 线程 push 行，按 FLUSH_INTERVAL 窗口合并 emit。
/// 两个 reader 线程（stdout/stderr）共享同一个 batcher。
///
/// 冲刷由独立的后台定时器线程驱动（而非 read 事件驱动）：
/// 否则进程（如 npm run dev）吐完一段后进入静默等待时，最后一批数据会一直
/// 卡在缓冲区——既无新 read 触发 flush，又不会 EOF——前端看到的就是"半截输出"。
#[derive(Clone)]
struct OutBatcher {
    buf: Arc<Mutex<Vec<TermLine>>>,
    app: AppHandle,
    /// 定时冲刷线程退出标志：会话关闭时由 kill_session 置位
    stop: Arc<AtomicBool>,
}

impl OutBatcher {
    /// 创建 batcher，并启动一个后台定时冲刷线程（每 FLUSH_INTERVAL 毫秒无条件冲刷一次）。
    fn new(app: AppHandle) -> Self {
        let batcher = Self {
            buf: Arc::new(Mutex::new(Vec::new())),
            app,
            stop: Arc::new(AtomicBool::new(false)),
        };
        let timer = batcher.clone();
        std::thread::spawn(move || {
            while !timer.stop.load(Ordering::Relaxed) {
                std::thread::sleep(FLUSH_INTERVAL);
                timer.flush();
            }
        });
        batcher
    }

    fn push(&self, line: TermLine) {
        if let Ok(mut g) = self.buf.lock() {
            g.push(line);
        }
    }

    /// 取出缓冲中全部行并一次性 emit（批量事件，负载为 Vec<TermLine>）
    fn flush(&self) {
        let lines = match self.buf.lock() {
            Ok(mut g) => std::mem::take(&mut *g),
            Err(_) => return,
        };
        if !lines.is_empty() {
            let _ = self.app.emit("term-output", lines);
        }
    }
}

fn spawn_reader<R: Read + Send + 'static>(
    mut stream: R,
    id: String,
    is_err: bool,
    batcher: OutBatcher,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        // 跨 read 携带的不完整 UTF-8 尾字节：一次 read 最多 4096 字节，边界处可能
        // 把一个多字节字符（中文 3 字节）从中间切断。若直接整块 decode，from_utf8
        // 会失败并错走 GBK 兜底，把半个汉字变成乱码。这里把尾部不完整的字节留到
        // 下一次 read 拼接，保证 push 出去的字符串都是合法 UTF-8。
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let mut chunk = Vec::with_capacity(carry.len() + n);
                    chunk.extend_from_slice(&carry);
                    carry.clear();
                    chunk.extend_from_slice(&buf[..n]);

                    // 找出完整 UTF-8 前缀；尾部不完整的字节存回 carry
                    let valid_up_to = match std::str::from_utf8(&chunk) {
                        Ok(_) => chunk.len(),
                        Err(e) => {
                            let pos = e.valid_up_to();
                            carry.extend_from_slice(&chunk[pos..]);
                            pos
                        }
                    };
                    if valid_up_to > 0 {
                        batcher.push(TermLine {
                            id: id.clone(),
                            // 此处已是合法 UTF-8，可直接解包
                            text: unsafe {
                                std::str::from_utf8_unchecked(&chunk[..valid_up_to])
                            }
                            .to_string(),
                            is_err,
                        });
                    }
                    // 冲刷由 OutBatcher 后台定时器负责，这里不再 read 触发
                }
                Err(_) => break,
            }
        }
        // 收尾：吐出 carry 里残留的半截字节（进程退出时可能刚好卡在多字节中间），
        // 用损失替换解码避免尾部丢失
        if !carry.is_empty() {
            batcher.push(TermLine {
                id: id.clone(),
                text: decode(&carry),
                is_err,
            });
        }
    });
}

/// 阻塞侧：创建终端会话（spawn cmd + 挂 Job + 起 reader 线程）。
/// 由 async 包装层丢到 blocking 线程池执行，不占主线程。
fn term_new_blocking(app: &AppHandle, repo: &str) -> Result<String, String> {
    let id = format!("term-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));

    let mut cmd = Command::new("cmd");
    no_console(&mut cmd);
    cmd.current_dir(repo)
        .arg("/k")
        // 切换到 UTF-8 代码页，避免中文输出乱码（另有 GBK 解码兜底）
        .arg("chcp 65001 >nul")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 注入 git 与 node 目录，保证 cmd 里可以直接用 git / npm
    let mut path_extras: Vec<PathBuf> = Vec::new();
    if let Some(d) = crate::git::git_exe_dir() {
        path_extras.push(d);
    }
    if let Some(d) = nodejs_dir() {
        path_extras.push(d);
    }
    if !path_extras.is_empty() {
        if let Ok(path_var) = std::env::var("PATH") {
            let mut joined = String::new();
            for d in &path_extras {
                joined.push_str(&d.to_string_lossy());
                joined.push(';');
            }
            joined.push_str(&path_var);
            cmd.env("PATH", joined);
        }
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动终端失败: {e}"))?;
    let stdin = child.stdin.take().ok_or("终端 stdin 不可用")?;
    let stdout = child.stdout.take().ok_or("终端 stdout 不可用")?;
    let stderr = child.stderr.take().ok_or("终端 stderr 不可用")?;

    // 把 cmd 进程纳入 Job：之后连同它 spawn 的 npm/node 等孙进程，
    // 关闭会话时都能被一次性杀掉（不会残留孤儿进程）
    #[cfg(windows)]
    let job = job::create_and_assign(child.id());
    #[cfg(not(windows))]
    let job = None;

    let batcher = OutBatcher::new(app.clone());
    spawn_reader(stdout, id.clone(), false, batcher.clone());
    spawn_reader(stderr, id.clone(), true, batcher.clone());

    // 就绪提示走同一条批量事件通道（单元素数组）
    let _ = app.emit(
        "term-output",
        vec![TermLine {
            id: id.clone(),
            text: format!("[GitPilot] 终端已就绪：{}", repo),
            is_err: false,
        }],
    );

    terms_map()?
        .get_or_insert_with(HashMap::new)
        .insert(
            id.clone(),
            TermSession {
                child,
                stdin,
                repo: repo.to_string(),
                out_stop: batcher.stop.clone(),
                #[cfg(windows)]
                job,
            },
        );
    Ok(id)
}

/// 创建新终端会话（工作目录 = repo），返回会话 id
pub async fn term_new(app: &AppHandle, repo: &str) -> Result<String, String> {
    let app = app.clone();
    let repo = repo.to_string();
    tauri::async_runtime::spawn_blocking(move || term_new_blocking(&app, &repo))
        .await
        .map_err(|e| format!("创建终端任务失败: {e}"))?
}

/// 阻塞侧：向指定会话写入一条命令
fn term_exec_blocking(id: &str, command: &str) -> Result<(), String> {
    let mut guard = terms_map()?;
    let s = guard
        .get_or_insert_with(HashMap::new)
        .get_mut(id)
        .ok_or("终端会话不存在")?;
    let line = format!("{}\r\n", command); // cmd 需要 \r\n 换行
    s.stdin
        .write_all(line.as_bytes())
        .map_err(|e| format!("写入终端失败: {e}"))?;
    s.stdin
        .flush()
        .map_err(|e| format!("写入终端失败: {e}"))
}

/// 向指定会话写入一条命令。
/// 写 stdin 在管道满时会阻塞（cmd 正忙时），故放 blocking 线程执行。
pub async fn term_exec(_app: &AppHandle, id: &str, command: &str) -> Result<(), String> {
    if command.trim().is_empty() {
        return Ok(());
    }
    let id = id.to_string();
    let command = command.to_string();
    tauri::async_runtime::spawn_blocking(move || term_exec_blocking(&id, &command))
        .await
        .map_err(|e| format!("执行命令任务失败: {e}"))?
}

/// 直接向指定会话的输出区追加一行（如"提交成功"提示）
pub async fn term_echo(app: &AppHandle, id: &str, text: &str) -> Result<(), String> {
    let _ = app.emit(
        "term-output",
        vec![TermLine {
            id: id.to_string(),
            text: text.to_string(),
            is_err: false,
        }],
    );
    Ok(())
}

/// 终止一个会话的进程树并回收子进程。
/// - Windows：优先 Job Object（瞬间杀整棵树，不等待）；
///   Job 不可用时降级 taskkill（detach 不等待）+ 有界等待。
/// - 其他平台：直接 kill + wait。
fn kill_session(s: &mut TermSession) {
    // 先停掉后台定时冲刷线程，避免线程泄漏
    s.out_stop.store(true, Ordering::Relaxed);
    #[cfg(windows)]
    {
        if let Some(job) = s.job.take() {
            // TerminateJobObject 为毫秒级同步 API，立即生效；句柄由 Drop 关闭
            job.terminate();
            let _ = s.child.wait();
            return;
        }
        // 降级路径：Job 创建失败时用 taskkill 杀树。spawn 后不等待，
        // taskkill 自行在后台完成；最多再等 2 秒让 cmd 退出后兜底 kill。
        let pid = s.child.id();
        let _ = Command::new("taskkill")
            .arg("/F")
            .arg("/T")
            .arg("/PID")
            .arg(pid.to_string())
            .spawn();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match s.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                _ => break,
            }
        }
    }
    let _ = s.child.kill();
    let _ = s.child.wait();
}

/// 阻塞侧：关闭指定会话（杀进程树并移除）。
/// 锁临界区只包「从 map 取出会话」，杀进程在锁外执行，
/// 避免长时间持锁挡住其他会话的 term_exec / term_new。
fn term_stop_blocking(id: &str) -> Result<(), String> {
    let s = {
        let mut guard = terms_map()?;
        guard.get_or_insert_with(HashMap::new).remove(id)
    };
    if let Some(mut s) = s {
        kill_session(&mut s);
    }
    Ok(())
}

/// 关闭指定会话（kill 进程树并移除）
pub async fn term_stop(_app: &AppHandle, id: &str) -> Result<(), String> {
    let id = id.to_string();
    tauri::async_runtime::spawn_blocking(move || term_stop_blocking(&id))
        .await
        .map_err(|e| format!("关闭终端任务失败: {e}"))?
}

/// 退出应用时关闭所有终端会话（含其 spawn 的子进程树），避免残留孤儿进程。
/// Job 化后杀树为毫秒级，同步执行即可；在 RunEvent::Exit（主线程）调用无感知卡顿。
pub fn term_stop_all() {
    let mut guard = match terms_map() {
        Ok(g) => g,
        Err(_) => return,
    };
    // 取出所有会话（替换为空 map），再在锁外逐个杀掉进程树
    let entries: Vec<(String, TermSession)> =
        std::mem::take(guard.get_or_insert_with(HashMap::new)).into_iter().collect();
    drop(guard);
    for (_id, mut s) in entries {
        kill_session(&mut s);
    }
}

// ---------------------------------------------------------------------------
// Windows Job Object：把 cmd 进程纳入带 KILL_ON_JOB_CLOSE 的 Job，
// 关闭会话（或强杀本进程）时系统自动终结整棵进程树。
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation,
    };
    use windows_sys::Win32::System::Threading::OpenProcess;

    /// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE：Job 最后一个句柄关闭时终止所有进程
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const PROCESS_TERMINATE: u32 = 0x0001;

    /// Job 句柄包装（裸 HANDLE，手动管理生命周期）
    pub struct JobHandle(HANDLE);

    // HANDLE 在本进程中独占使用，可安全跨线程移交
    unsafe impl Send for JobHandle {}

    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    impl JobHandle {
        /// 立即终止 Job 内整棵进程树（毫秒级），随后 Drop 关闭句柄
        pub fn terminate(self) {
            if !self.0.is_null() {
                unsafe { TerminateJobObject(self.0, 1) };
            }
            // self 在此 drop，CloseHandle 由 Drop 完成
        }
    }

    /// 创建带 KILL_ON_JOB_CLOSE 的 Job 并把目标进程纳入其中。
    /// 任何一步失败都返回 None（调用方降级 taskkill）。
    pub fn create_and_assign(pid: u32) -> Option<JobHandle> {
        unsafe {
            let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if h.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(h);
                return None;
            }
            // AssignProcessToJobObject 需要目标进程的 SET_QUOTA|TERMINATE 权限
            let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc.is_null() {
                CloseHandle(h);
                return None;
            }
            let assigned = AssignProcessToJobObject(h, proc);
            CloseHandle(proc);
            if assigned == 0 {
                CloseHandle(h);
                return None;
            }
            Some(JobHandle(h))
        }
    }
}
