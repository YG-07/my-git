//! Git 本地操作封装：全部通过调用系统 git 命令完成，仅使用本地功能。
//!
//! 输出格式已实证（git 2.55）：
//! - `status --porcelain=v1 -z`：条目以 NUL 分隔，首两字符为 XY 状态码；
//!   重命名条目为 `R  新路径\0原路径\0`（新路径在前）。
//! - `diff --name-status`（无 -z）：重命名为 `R100\t原路径\t新路径`（原路径在前）。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, OnceLock};
use std::thread;
use std::time::Duration;

use tauri::Manager;

const REPOS_FILE: &str = "repos.json";
/// 单文件预览的最大字节数（超过视为过大，不读取）
const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct RepoConfig {
    pub path: String,
    pub name: String,
}

#[derive(Serialize, Clone)]
pub struct FileChange {
    /// 展示路径（工作区路径）
    pub path: String,
    /// 状态字母：M/A/D/R/U/?/C
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    /// 重命名时的原路径
    pub original: Option<String>,
    pub is_dir: bool,
}

#[derive(Serialize, Clone)]
pub struct RepoStatus {
    pub branch: String,
    pub changes: Vec<FileChange>,
    pub insertions: u64,
    pub deletions: u64,
}

#[derive(Serialize, Clone)]
pub struct CommitInfo {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub email: String,
    pub date: String,
    pub message: String,
}

#[derive(Serialize, Clone)]
pub struct CommitFile {
    pub status: String,
    pub path: String,
    pub original: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct DiffResult {
    pub diff: String,
    pub binary: bool,
}

#[derive(Serialize, Clone)]
pub struct FileContent {
    pub content: String,
    pub binary: bool,
    pub truncated: bool,
}

// ---------------------------------------------------------------------------
// 仓库列表持久化（存于应用数据目录 repos.json）
// ---------------------------------------------------------------------------

fn repos_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {e}"))?;
    Ok(dir.join(REPOS_FILE))
}

fn load_repos(path: &Path) -> Vec<RepoConfig> {
    match fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => vec![],
    }
}

fn save_repos(path: &Path, repos: &[RepoConfig]) -> Result<(), String> {
    let s = serde_json::to_string_pretty(repos).map_err(|e| e.to_string())?;
    fs::write(path, s).map_err(|e| format!("保存仓库列表失败: {e}"))
}

pub fn get_repos(app: &tauri::AppHandle) -> Vec<RepoConfig> {
    let f = repos_file(app).unwrap_or_default();
    load_repos(&f)
}

pub fn add_repo(app: &tauri::AppHandle, path: String) -> Result<Vec<RepoConfig>, String> {
    let p = PathBuf::from(&path);
    if !p.join(".git").exists() {
        return Err("该文件夹不是 Git 仓库（未找到 .git 目录）".into());
    }
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());
    let f = repos_file(app)?;
    let mut repos = load_repos(&f);
    if !repos.iter().any(|r| r.path == path) {
        repos.push(RepoConfig { path, name });
        save_repos(&f, &repos)?;
    }
    Ok(repos)
}

pub fn remove_repo(app: &tauri::AppHandle, path: String) -> Result<Vec<RepoConfig>, String> {
    let f = repos_file(app)?;
    let mut repos = load_repos(&f);
    repos.retain(|r| r.path != path);
    save_repos(&f, &repos)?;
    Ok(repos)
}

// ---------------------------------------------------------------------------
// git 命令执行
// ---------------------------------------------------------------------------

/// 单条 git 命令的超时时间，防止 git 卡死导致界面无响应
const GIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Windows 上禁止子进程创建控制台窗口。
/// GUI 程序 spawn 控制台子系统子进程（git.exe / reg.exe）时，Windows 默认会
/// 为每个子进程新建一个黑色控制台窗口，命令执行完即关闭——表现为桌面
/// "不停闪烁闪退的控制台"。必须显式加 CREATE_NO_WINDOW 抑制。
#[cfg(windows)]
fn no_console(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn no_console(cmd: &mut Command) -> &mut Command {
    cmd
}

/// git 可执行文件解析结果（进程内只解析一次并缓存）
static GIT_EXE: OnceLock<String> = OnceLock::new();

/// 解析 git 可执行文件：优先 PATH 中的 git，失败则查注册表与常见安装路径。
/// GUI 应用从资源管理器启动时 PATH 可能不含 git，所以必须提供回退方案。
fn git_exe() -> String {
    GIT_EXE
        .get_or_init(|| {
            if git_available("git") {
                return "git".to_string();
            }
            if let Some(p) = git_from_registry() {
                return p.to_string_lossy().to_string();
            }
            for c in common_git_paths() {
                if c.exists() {
                    return c.to_string_lossy().to_string();
                }
            }
            // 兜底：让 spawn 报 NotFound，错误信息更明确
            "git".to_string()
        })
        .clone()
}

fn git_available(exe: &str) -> bool {
    let mut cmd = Command::new(exe);
    no_console(&mut cmd);
    cmd.arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 从注册表 GitForWindows 的 InstallPath 定位 git.exe
fn git_from_registry() -> Option<PathBuf> {
    for key in [
        r"HKLM\SOFTWARE\GitForWindows",
        r"HKCU\SOFTWARE\GitForWindows",
        r"HKLM\SOFTWARE\WOW6432Node\GitForWindows",
    ] {
        let mut cmd = Command::new("reg");
        no_console(&mut cmd);
        let out = cmd.args(["query", key, "/v", "InstallPath"]).output().ok()?;
        if !out.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            if let Some(idx) = line.find("REG_SZ") {
                let v = line[idx + "REG_SZ".len()..].trim();
                if !v.is_empty() {
                    let p = PathBuf::from(v).join("cmd").join("git.exe");
                    if p.exists() {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn common_git_paths() -> Vec<PathBuf> {
    let mut v = vec![
        PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"),
    ];
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        v.push(PathBuf::from(la).join(r"Programs\Git\cmd\git.exe"));
    }
    if let Ok(up) = std::env::var("USERPROFILE") {
        v.push(PathBuf::from(up).join(r"scoop\apps\git\current\cmd\git.exe"));
    }
    v
}

fn run_git(repo: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let (tx, rx) = mpsc::channel();
    let repo = repo.to_string();
    let exe = git_exe();
    let exe_for_thread = exe.clone();
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    thread::spawn(move || {
        let mut cmd = Command::new(&exe_for_thread);
        no_console(&mut cmd);
        let out = cmd
            .args(["-c", "core.quotepath=false"])
            .arg("-C")
            .arg(&repo)
            .args(["--no-optional-locks"])
            .args(&args)
            .output();
        let _ = tx.send(out);
    });

    let out: std::io::Result<std::process::Output> = rx
        .recv_timeout(GIT_TIMEOUT)
        .map_err(|_| "git 命令执行超时".to_string())?;
    let out = out.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "未找到 git 命令（已尝试 PATH 与常见安装位置：{}），请安装 Git",
                exe
            )
        } else {
            format!("git 执行失败: {e}")
        }
    })?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if msg.is_empty() {
            "git 命令执行失败".into()
        } else {
            msg
        })
    }
}

// ---------------------------------------------------------------------------
// 仓库状态（工作区改动）
// ---------------------------------------------------------------------------

pub fn repo_status(repo: &str) -> Result<RepoStatus, String> {
    let branch = get_branch(repo);
    let raw = run_git(repo, &["status", "--porcelain=v1", "-z"])?;
    let changes = parse_status(repo, &raw);
    let (insertions, deletions) = diff_stats(repo)?;
    Ok(RepoStatus {
        branch,
        changes,
        insertions,
        deletions,
    })
}

fn get_branch(repo: &str) -> String {
    if let Ok(out) = run_git(repo, &["symbolic-ref", "--short", "HEAD"]) {
        let s = String::from_utf8_lossy(&out).trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    // 分离头指针或无提交
    if let Ok(out) = run_git(repo, &["rev-parse", "--short", "HEAD"]) {
        let s = String::from_utf8_lossy(&out).trim().to_string();
        if !s.is_empty() {
            return format!("HEAD（分离头指针 {s}）");
        }
    }
    "（无提交）".into()
}

fn parse_status(repo: &str, raw: &[u8]) -> Vec<FileChange> {
    let text = String::from_utf8_lossy(raw);
    let mut changes = Vec::new();
    let mut tokens = text.split('\0');
    while let Some(tok) = tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let bytes = tok.as_bytes();
        if bytes.len() < 2 {
            continue;
        }
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        // porcelain v1 条目为 "XY 路径"（XY 与路径之间固定一个空格，-z 模式同样保留）。
        // 必须去掉该空格，否则路径带前导空格，传给 `git diff -- 路径` 时找不到文件。
        let mut path = tok[2..].strip_prefix(' ').unwrap_or(&tok[2..]).to_string();
        let mut original = None;

        // 未跟踪
        if x == '?' && y == '?' {
            let is_dir = path.ends_with('/');
            if is_dir {
                path.pop();
            }
            changes.push(FileChange {
                path,
                status: "?".into(),
                staged: false,
                unstaged: true,
                original: None,
                is_dir,
            });
            continue;
        }

        // 重命名/复制：`R  新路径\0原路径\0`
        if x == 'R' || x == 'C' {
            if let Some(orig) = tokens.next() {
                if !orig.is_empty() {
                    original = Some(orig.to_string());
                }
            }
        }

        let status = if x != ' ' && x != '?' {
            x.to_string()
        } else if y != ' ' && y != '?' {
            y.to_string()
        } else {
            "?".into()
        };
        let staged = x != ' ' && x != '?';
        let unstaged = y != ' ' && y != '?';
        let is_dir = Path::new(repo).join(&path).is_dir();
        changes.push(FileChange {
            path,
            status,
            staged,
            unstaged,
            original,
            is_dir,
        });
    }
    changes
}

fn diff_stats(repo: &str) -> Result<(u64, u64), String> {
    let mut ins = 0u64;
    let mut del = 0u64;
    for args in [
        vec!["diff", "--numstat"],
        vec!["diff", "--cached", "--numstat"],
    ] {
        let arg_refs: Vec<&str> = args.iter().copied().collect();
        let out = run_git(repo, &arg_refs)?;
        let text = String::from_utf8_lossy(&out);
        for line in text.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 2 {
                continue;
            }
            ins += parts[0].parse::<u64>().unwrap_or(0);
            del += parts[1].parse::<u64>().unwrap_or(0);
        }
    }
    Ok((ins, del))
}

// ---------------------------------------------------------------------------
// 提交记录
// ---------------------------------------------------------------------------

pub fn git_log(repo: &str, limit: u32) -> Result<Vec<CommitInfo>, String> {
    let n = limit.clamp(1, 500).to_string();
    let fmt = "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e";
    let out = match run_git(repo, &["log", "-n", &n, fmt]) {
        Ok(o) => o,
        Err(e) => {
            // 尚无提交的仓库
            if e.contains("does not have any commits") {
                return Ok(vec![]);
            }
            return Err(e);
        }
    };
    let text = String::from_utf8_lossy(&out);
    let mut commits = Vec::new();
    for rec in text.split('\u{1e}') {
        // git 会在每条记录后追加换行（实测输出为 "记录\x1e\n记录\x1e\n"），
        // 必须去除首尾空白，否则第 2 条起的 hash 带 \n 前缀，
        // 后续 git show 会报 "unknown revision"，表现为"第 2 条起查看不了"。
        let rec = rec.trim();
        if rec.is_empty() {
            continue;
        }
        let fields: Vec<&str> = rec.split('\u{1f}').collect();
        if fields.len() >= 6 {
            commits.push(CommitInfo {
                hash: fields[0].to_string(),
                short_hash: fields[1].to_string(),
                author: fields[2].to_string(),
                email: fields[3].to_string(),
                date: fields[4].to_string(),
                message: fields[5].to_string(),
            });
        }
    }
    Ok(commits)
}

pub fn commit_files(repo: &str, hash: &str) -> Result<Vec<CommitFile>, String> {
    let out = run_git(repo, &["show", "--name-status", "--format=", hash])?;
    let text = String::from_utf8_lossy(&out);
    let mut files = parse_name_status(&text);
    if files.is_empty() {
        // merge 提交的 `git show --name-status` 默认输出为空（combined diff 不含
        // name-status），回退到"相对第一父"的 diff 来展示改动文件。
        if let Ok(out2) =
            run_git(repo, &["diff", &format!("{hash}^"), hash, "--name-status"])
        {
            let text2 = String::from_utf8_lossy(&out2);
            files = parse_name_status(&text2);
        }
    }
    Ok(files)
}

fn parse_name_status(text: &str) -> Vec<CommitFile> {
    let mut files = Vec::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        // 合并提交的 combined diff 头（如 "::100644 100644 ..."）跳过
        if line.starts_with(':') || line.starts_with("commit ") {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.is_empty() {
            continue;
        }
        let status_part = parts[0];
        let mut status = status_part.chars().next().unwrap_or('M').to_string();
        // 重命名：R100\t原路径\t新路径
        let (path, original) = if (status == "R" || status == "C") && parts.len() >= 3 {
            (parts[2].to_string(), Some(parts[1].to_string()))
        } else if parts.len() >= 2 {
            (parts[1].to_string(), None)
        } else {
            (String::new(), None)
        };
        // 合并提交的 combined 状态（如 "MM"、"AA"）
        if status_part.len() > 1 && status == "M" {
            status = "U".into();
        }
        files.push(CommitFile {
            status,
            path,
            original,
        });
    }
    files
}

pub fn commit_file_diff(repo: &str, hash: &str, file: &str) -> Result<DiffResult, String> {
    let out = run_git(repo, &["show", "--format=", hash, "--", file])?;
    let mut diff = String::from_utf8_lossy(&out).to_string();
    if diff.trim().is_empty() {
        // merge 提交的 combined diff 只显示"相对所有父都有改动"的文件，
        // 单侧修改的文件在 git show 下为空；回退到相对第一父的 diff，
        // 与 commit_files 的文件列表来源保持一致。
        if let Ok(out2) =
            run_git(repo, &["diff", &format!("{hash}^"), hash, "--", file])
        {
            diff = String::from_utf8_lossy(&out2).to_string();
        }
    }
    let binary = diff.contains("Binary files") || diff.contains("GIT binary patch");
    Ok(DiffResult { diff, binary })
}

// ---------------------------------------------------------------------------
// 单文件 Diff / 未跟踪文件内容
// ---------------------------------------------------------------------------

pub fn file_diff(repo: &str, file: &str, staged: bool) -> Result<DiffResult, String> {
    let mut args: Vec<String> = vec!["diff".into()];
    if staged {
        args.push("--cached".into());
    }
    args.push("--".into());
    args.push(file.into());
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let out = run_git(repo, &arg_refs)?;
    let text = String::from_utf8_lossy(&out).to_string();
    let binary = text.contains("Binary files") || text.contains("GIT binary patch");
    Ok(DiffResult { diff: text, binary })
}

pub fn file_content(repo: &str, file: &str) -> Result<FileContent, String> {
    let p = Path::new(repo).join(file);
    let meta = fs::metadata(&p).map_err(|e| format!("读取文件失败: {e}"))?;
    if meta.is_dir() {
        return Ok(FileContent {
            content: String::new(),
            binary: false,
            truncated: false,
        });
    }
    if meta.len() > MAX_READ_BYTES {
        return Ok(FileContent {
            content: String::new(),
            binary: false,
            truncated: true,
        });
    }
    let bytes = fs::read(&p).map_err(|e| format!("读取文件失败: {e}"))?;
    match String::from_utf8(bytes) {
        Ok(s) => Ok(FileContent {
            content: s,
            binary: false,
            truncated: false,
        }),
        Err(_) => Ok(FileContent {
            content: String::new(),
            binary: true,
            truncated: false,
        }),
    }
}

// ---------------------------------------------------------------------------
// 外部命令：在仓库目录打开 CMD 控制台
// ---------------------------------------------------------------------------

pub fn open_cmd(repo: &str) -> Result<(), String> {
    // 用 current_dir 指定工作目录，配合 `cmd /k` 保持窗口打开，
    // 避免手工拼接 `cd /d "路径"` 的引号问题导致 cmd 闪退。
    let mut cmd = Command::new("cmd");
    cmd.current_dir(repo).arg("/k");
    // 若 git 不在 PATH（回退到了绝对路径），把 git 目录注入 cmd 的 PATH，
    // 这样在 cmd 里可以直接执行 git。
    let exe = git_exe();
    if exe != "git" {
        if let Some(dir) = Path::new(&exe).parent() {
            if let Ok(path_var) = std::env::var("PATH") {
                cmd.env("PATH", format!("{};{}", dir.to_string_lossy(), path_var));
            }
        }
    }
    cmd.spawn()
        .map_err(|e| format!("打开 CMD 失败: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 扫描指定目录下的一级子目录中的 Git 仓库（用于批量添加）
// ---------------------------------------------------------------------------

pub fn scan_git_repos(dir: &str) -> Result<Vec<String>, String> {
    let root = Path::new(dir);
    if !root.is_dir() {
        return Err("目录不存在或不可读".into());
    }
    let mut found: Vec<String> = Vec::new();
    if root.join(".git").exists() {
        found.push(root.to_string_lossy().to_string());
    }
    let entries =
        fs::read_dir(root).map_err(|e| format!("无法读取目录: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && p.join(".git").exists() {
            found.push(p.to_string_lossy().to_string());
        }
    }
    found.sort();
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_resolution_returns_working_git() {
        let exe = git_exe();
        let ok = Command::new(&exe)
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(ok, "git_exe() 解析出的 `{exe}` 无法运行");
    }

    #[test]
    fn registry_git_exists_when_present() {
        if let Some(p) = git_from_registry() {
            assert!(p.exists(), "注册表定位的 git 不存在: {}", p.display());
        }
    }

    #[test]
    fn status_runs_on_test_repo() {
        let repo = r"C:\Users\admin\AppData\Local\Temp\gp_test_repo";
        if !Path::new(repo).join(".git").exists() {
            eprintln!("跳过：测试仓库不存在");
            return;
        }
        let out = run_git(repo, &["status", "--porcelain=v1"]).unwrap_or_default();
        let text = String::from_utf8_lossy(&out);
        assert!(
            text.contains("README"),
            "status 输出应包含 README，实际输出: {text}"
        );
    }

    #[test]
    fn log_runs_on_test_repo() {
        let repo = r"C:\Users\admin\AppData\Local\Temp\gp_test_repo";
        if !Path::new(repo).join(".git").exists() {
            eprintln!("跳过：测试仓库不存在");
            return;
        }
        let commits = git_log(repo, 10).unwrap_or_default();
        assert!(
            !commits.is_empty(),
            "git_log 应返回至少一条提交（修复 --pretty=format 参数后不应报 pathspec 错误）"
        );
    }

    /// 多提交仓库：git_log 解析不得错位（第 2 条起的 hash 必须有效），
    /// 第 2 条提交的文件列表与文件 diff 必须可用。
    #[test]
    fn multi_commit_log_and_commit_diff() {
        let repo = r"C:\Users\admin\AppData\Local\Temp\gp_test_repo2";
        if !Path::new(repo).join(".git").exists() {
            eprintln!("跳过：多提交测试仓库不存在");
            return;
        }
        let commits = git_log(repo, 100).unwrap_or_default();
        assert!(commits.len() >= 4, "应返回至少 4 条提交，实际 {}", commits.len());

        for (i, c) in commits.iter().take(4).enumerate() {
            // hash 必须能通过 git rev-parse 校验（解析错位时会失败）
            let ok = run_git(repo, &["rev-parse", "--verify", &format!("{}^0", c.hash)])
                .is_ok();
            assert!(ok, "第 {} 条提交 hash 无效（git_log 解析错位？）: {}", i + 1, c.hash);
            // 普通提交（非合并）应能取到文件列表与 diff
            let files = commit_files(repo, &c.hash).unwrap_or_else(|e| panic!("第 {} 条 commit_files 报错: {}", i + 1, e));
            assert!(
                !files.is_empty(),
                "第 {} 条提交（{}）不应无文件改动（含 merge 提交的回退逻辑）",
                i + 1,
                c.message
            );
            let d = commit_file_diff(repo, &c.hash, &files[0].path)
                .unwrap_or_else(|e| panic!("第 {} 条 commit_file_diff 报错: {}", i + 1, e));
            assert!(!d.diff.is_empty() || d.binary, "第 {} 条 diff 为空", i + 1);
        }
    }

    /// 状态解析的路径不得带前导空格，且解析出的路径必须能直接用于 git diff。
    #[test]
    fn status_paths_have_no_leading_space() {
        let repo = r"C:\Users\admin\AppData\Local\Temp\gp_test_repo";
        if !Path::new(repo).join(".git").exists() {
            eprintln!("跳过：测试仓库不存在");
            return;
        }
        let raw = run_git(repo, &["status", "--porcelain=v1", "-z"]).unwrap();
        let changes = parse_status(repo, &raw);
        assert!(!changes.is_empty(), "测试仓库应有改动");
        for c in &changes {
            assert!(
                !c.path.starts_with(' '),
                "路径不应有前导空格（会导致 git diff 找不到文件）: {:?}",
                c.path
            );
        }
        for c in changes.iter().take(3) {
            if c.status != "?" && !c.is_dir {
                let d = file_diff(repo, &c.path, c.staged)
                    .unwrap_or_else(|e| panic!("file_diff({}) 报错: {}", c.path, e));
                assert!(
                    !d.diff.is_empty(),
                    "file_diff({}) 为空差异（路径解析错误或模式错误）",
                    c.path
                );
            }
        }
    }
}
