//! 内嵌终端：多个独立 cmd 会话（每个 tab 一个），输出实时推给前端。
//!
//! 通过管道与 cmd.exe 通信（CREATE_NO_WINDOW，不弹外部控制台窗口）：
//! - term_new 创建一个常驻 cmd 会话（工作目录 = 仓库根目录），返回会话 id
//! - stdout/stderr 持续读并作为 `term-output` 事件（带 id）推给前端
//! - term_exec 向指定会话的 stdin 写入命令

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

/// 推给前端的一行终端输出（id 指明所属会话）
#[derive(Serialize, Clone)]
pub struct TermLine {
    pub id: String,
    pub text: String,
    pub is_err: bool,
}

struct TermSession {
    child: Child,
    stdin: ChildStdin,
    repo: String,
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

fn spawn_reader<R: Read + Send + 'static>(mut stream: R, id: String, is_err: bool, app: AppHandle) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let text = decode(&buf[..n]);
                    let _ = app.emit(
                        "term-output",
                        TermLine {
                            id: id.clone(),
                            text,
                            is_err,
                        },
                    );
                }
                Err(_) => break,
            }
        }
    });
}

/// 创建新终端会话（工作目录 = repo），返回会话 id
pub fn term_new(app: &AppHandle, repo: &str) -> Result<String, String> {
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

    let out_id = id.clone();
    spawn_reader(stdout, out_id, false, app.clone());
    let err_id = id.clone();
    spawn_reader(stderr, err_id, true, app.clone());

    let _ = app.emit(
        "term-output",
        TermLine {
            id: id.clone(),
            text: format!("[GitPilot] 终端已就绪：{}", repo),
            is_err: false,
        },
    );

    terms_map()?
        .get_or_insert_with(HashMap::new)
        .insert(
            id.clone(),
            TermSession {
                child,
                stdin,
                repo: repo.to_string(),
            },
        );
    Ok(id)
}

/// 向指定会话写入一条命令
pub fn term_exec(_app: &AppHandle, id: &str, command: &str) -> Result<(), String> {
    if command.trim().is_empty() {
        return Ok(());
    }
    let mut guard = terms_map()?;
    let s = guard.get_or_insert_with(HashMap::new).get_mut(id).ok_or("终端会话不存在")?;
    let line = format!("{}\r\n", command); // cmd 需要 \r\n 换行
    s.stdin
        .write_all(line.as_bytes())
        .map_err(|e| format!("写入终端失败: {e}"))?;
    s.stdin.flush().map_err(|e| format!("写入终端失败: {e}"))
}

/// 直接向指定会话的输出区追加一行（如"提交成功"提示）
pub fn term_echo(app: &AppHandle, id: &str, text: &str) -> Result<(), String> {
    let _ = app.emit(
        "term-output",
        TermLine {
            id: id.to_string(),
            text: text.to_string(),
            is_err: false,
        },
    );
    Ok(())
}

/// 关闭指定会话（kill 进程并移除）
pub fn term_stop(_app: &AppHandle, id: &str) -> Result<(), String> {
    let mut guard = terms_map()?;
    if let Some(mut s) = guard.get_or_insert_with(HashMap::new).remove(id) {
        // cmd.exe 内 spawn 的子进程（npm/node 等）是其孙进程；直接 kill cmd 不会终止它们，
        // 会残留为孤儿进程。这里用 taskkill /T 杀掉整棵进程树（Windows 专用）。
        #[cfg(windows)]
        {
            let pid = s.child.id();
            let _ = std::process::Command::new("taskkill")
                .arg("/F")
                .arg("/T")
                .arg("/PID")
                .arg(pid.to_string())
                .output();
        }
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
    Ok(())
}

/// 退出应用时关闭所有终端会话（含其 spawn 的子进程树），避免残留孤儿进程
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
        #[cfg(windows)]
        {
            let pid = s.child.id();
            let _ = std::process::Command::new("taskkill")
                .arg("/F")
                .arg("/T")
                .arg("/PID")
                .arg(pid.to_string())
                .output();
        }
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
}
