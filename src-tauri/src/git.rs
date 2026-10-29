//! Git 本地操作封装：全部通过调用系统 git 命令完成，仅使用本地功能。
//!
//! 输出格式已实证（git 2.55）：
//! - `status --porcelain=v1 -z -uall`：条目以 NUL 分隔，首两字符为 XY 状态码；
//!   `-uall` 把未跟踪文件夹展开为其中的每个文件（改动列表扁平化，不折叠成单条目录记录）；
//!   重命名条目为 `R  新路径\0原路径\0`（新路径在前）。
//! - `diff --name-status`（无 -z）：重命名为 `R100\t原路径\t新路径`（原路径在前）。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
// raw_arg：explorer /select 参数需原样传递（不能被 Rust 自动加引号）
use std::os::windows::process::CommandExt;
use std::sync::{mpsc, Condvar, Mutex, OnceLock};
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
    /// 用户设置的别名（显示为 "别名(文件夹名)"）
    #[serde(default)]
    pub alias: Option<String>,
    /// 分组名，空字符串 = 默认分组
    #[serde(default)]
    pub group: String,
    /// 分组排序值（同组仓库共享；分组顺序取组内最小值）
    #[serde(default)]
    pub group_order: i32,
    /// 组内排序值
    #[serde(default)]
    pub order: i32,
}

#[derive(Serialize, Clone, Debug)]
pub struct BranchInfo {
    pub name: String,
    pub current: bool,
    pub remote: bool,
}

#[derive(Serialize, Clone)]
pub struct PkgScript {
    pub name: String,
    pub cmd: String,
}

#[derive(Serialize, Clone)]
pub struct PkgProject {
    /// package.json 所在目录
    pub dir: String,
    /// package.json 完整路径
    pub path: String,
    pub scripts: Vec<PkgScript>,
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
        repos.push(RepoConfig {
            path,
            name,
            alias: None,
            group: String::new(),
            group_order: 0,
            order: repos.len() as i32,
        });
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

/// 整体保存仓库列表（分组、别名、排序等变更均由前端回传整个列表）。
/// 旧的 repos.json（仅 path/name 的数组）会被 serde 的 default 自动补齐新字段。
pub fn update_repos(
    app: &tauri::AppHandle,
    repos: Vec<RepoConfig>,
) -> Result<Vec<RepoConfig>, String> {
    let f = repos_file(app)?;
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

/// git 命令并发上限：多仓库轮询（30s × N 仓库）+ 手动刷新 + 终端输出叠加时，
/// 防止同时跑几十个 git 进程把 CPU / 磁盘打满（命令已全部异步化，排队发生在
/// blocking 线程上，不会卡界面）。
const GIT_CONCURRENCY: u32 = 4;

/// 简易计数信号量（Mutex + Condvar 实现，避免依赖较新标准库 API）
struct GitSemaphore {
    count: Mutex<u32>,
    cv: Condvar,
}

impl GitSemaphore {
    fn acquire(&self) {
        let mut count = self.count.lock().unwrap_or_else(|e| e.into_inner());
        while *count == 0 {
            count = self.cv.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        *count -= 1;
    }

    fn release(&self) {
        let mut count = self.count.lock().unwrap_or_else(|e| e.into_inner());
        if *count < GIT_CONCURRENCY {
            *count += 1;
        }
        self.cv.notify_one();
    }
}

static GIT_SEM: OnceLock<GitSemaphore> = OnceLock::new();

fn git_sem() -> &'static GitSemaphore {
    GIT_SEM.get_or_init(|| GitSemaphore {
        count: Mutex::new(GIT_CONCURRENCY),
        cv: Condvar::new(),
    })
}

/// git 并发许可：Drop 时自动释放名额
struct GitPermit;

impl Drop for GitPermit {
    fn drop(&mut self) {
        git_sem().release();
    }
}

fn run_git(repo: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    run_git_timeout(repo, args, GIT_TIMEOUT)
}

/// 网络操作（拉取/推送）可能超过本地命令的 10 秒上限，单独放宽超时。
fn run_git_long(repo: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    run_git_timeout(repo, args, Duration::from_secs(180))
}

fn run_git_timeout(
    repo: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    // 先拿并发名额（可能在 blocking 线程上排队等待），再起 git 子进程
    git_sem().acquire();
    let _permit = GitPermit;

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
        .recv_timeout(timeout)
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
    // -uall：把未跟踪文件夹展开成其中的每个文件单独列出（扁平化），
    // 而不是折叠成一条 "?? 文件夹/" 记录，保证文件夹内的改动文件都能逐条预览/暂存/撤销
    let raw = run_git(repo, &["status", "--porcelain=v1", "-z", "-uall"])?;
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
    git_log_refs(repo, &[], limit)
}

/// 全部本地分支的提交并集（按日期排序），用于"分支标识"列默认展示所有分支。
/// 取不到任何本地分支时退化为仅当前分支（HEAD）。
pub fn git_log_all(repo: &str, limit: u32) -> Result<Vec<CommitInfo>, String> {
    let out = run_git(repo, &["branch", "--format=%(refname:short)"])?;
    let branches: Vec<String> = String::from_utf8_lossy(&out)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('-'))
        .collect();
    if branches.is_empty() {
        return git_log(repo, limit);
    }
    git_log_refs(repo, &branches, limit)
}

/// 分支 → 该分支上提交 hash 的映射（用于给提交行按所属分支着色）
#[derive(Serialize, Clone)]
pub struct RefHashes {
    #[serde(rename = "ref")]
    pub ref_name: String,
    pub hashes: Vec<String>,
}

fn parse_log_output(out: &[u8]) -> Vec<CommitInfo> {
    let text = String::from_utf8_lossy(out);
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
    commits
}

/// 多分支提交记录：refs 为空 = 当前分支 HEAD；
/// --date-order 保证父提交排在子提交之后（与 Git Graph 插件一致）。
pub fn git_log_refs(repo: &str, refs: &[String], limit: u32) -> Result<Vec<CommitInfo>, String> {
    let n = limit.clamp(1, 1000).to_string();
    let fmt = "--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e";
    let mut args: Vec<String> = vec![
        "log".to_string(),
        "-n".to_string(),
        n,
        "--date-order".to_string(),
        fmt.to_string(),
    ];
    for r in refs {
        let r = r.trim();
        if r.is_empty() {
            continue;
        }
        // 防止把分支名当 git 参数执行（option 注入）
        if r.starts_with('-') {
            return Err(format!("非法分支名: {r}"));
        }
        args.push(r.to_string());
    }
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let out = match run_git(repo, &arg_refs) {
        Ok(o) => o,
        Err(e) => {
            // 尚无提交的仓库
            if e.contains("does not have any commits") {
                return Ok(vec![]);
            }
            return Err(e);
        }
    };
    Ok(parse_log_output(&out))
}

/// 每个分支最近 limit 条提交的 hash 集合（着色用，不参与列表展示）
pub fn git_ref_hashes(repo: &str, refs: &[String], limit: u32) -> Result<Vec<RefHashes>, String> {
    let n = limit.clamp(1, 2000).to_string();
    let mut result = Vec::new();
    for r in refs {
        let r = r.trim();
        if r.is_empty() || r.starts_with('-') {
            continue;
        }
        let out = run_git(repo, &["log", "-n", &n, "--pretty=format:%H", r])?;
        let text = String::from_utf8_lossy(&out);
        let hashes: Vec<String> = text
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        result.push(RefHashes {
            ref_name: r.to_string(),
            hashes,
        });
    }
    Ok(result)
}

/// 每个提交所属的分支（本地分支）列表 + 是否已推送，用于提交记录表格的"分支标识"列。
/// 一次性取所有本地/远程分支的近期提交（上限 cap），在 Rust 侧反查 hash → 分支。
#[derive(Serialize, Clone)]
pub struct CommitBranches {
    pub hash: String,
    pub branches: Vec<String>,
    /// 是否已推送到远程（可从任意远程分支可达）
    pub pushed: bool,
}

pub fn git_commit_branches(
    repo: &str,
    hashes: &[String],
) -> Result<Vec<CommitBranches>, String> {
    let cap = 300u32;
    // 1. 所有本地分支
    let out = run_git(repo, &["branch", "--format=%(refname:short)"])?;
    let branches: Vec<String> = String::from_utf8_lossy(&out)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('-'))
        .collect();
    // 2. 所有远程跟踪分支（跳过 origin/HEAD 这类符号引用）
    let mut remote_refs: Vec<String> = Vec::new();
    if let Ok(out) = run_git(repo, &["for-each-ref", "--format=%(refname:short)", "refs/remotes"]) {
        for line in String::from_utf8_lossy(&out).lines() {
            let l = line.trim();
            if l.is_empty() || l.ends_with("HEAD") || l.starts_with('-') {
                continue;
            }
            remote_refs.push(l.to_string());
        }
    }
    // 3. 每个本地分支近期提交 → hash 所属分支
    let mut hash_to_branches: HashMap<String, Vec<String>> = HashMap::new();
    for b in &branches {
        let out = match run_git(repo, &["rev-list", &format!("--max-count={cap}"), b]) {
            Ok(o) => o,
            Err(_) => continue, // 分支无法解析时跳过（如已不存在）
        };
        for line in String::from_utf8_lossy(&out).lines() {
            let h = line.trim().to_string();
            if h.is_empty() {
                continue;
            }
            hash_to_branches.entry(h).or_default().push(b.clone());
        }
    }
    // 4. 每个远程分支近期提交 → 已推送集合
    let mut pushed_set: HashSet<String> = HashSet::new();
    for r in &remote_refs {
        if let Ok(out) = run_git(repo, &["rev-list", &format!("--max-count={cap}"), r]) {
            for line in String::from_utf8_lossy(&out).lines() {
                let h = line.trim();
                if !h.is_empty() {
                    pushed_set.insert(h.to_string());
                }
            }
        }
    }
    // 5. 按传入顺序组装（只返回传入的 hash）
    let mut result = Vec::with_capacity(hashes.len());
    for h in hashes {
        let branches = hash_to_branches.get(h).cloned().unwrap_or_default();
        let pushed = pushed_set.contains(h);
        result.push(CommitBranches { hash: h.clone(), branches, pushed });
    }
    Ok(result)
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

/// 保存编辑器中的文件完整内容（更改页分栏模式的实时编辑用）。
/// 安全约束：只允许仓库内的相对路径（拒绝绝对路径与 ".." 段，防路径逃逸）；
/// 内容按 UTF-8 原样写盘（与 file_content 的读取口径一致，非 UTF-8 文件不会被读取、也就不会进入编辑）。
pub fn save_file(repo: &str, file: &str, content: String) -> Result<(), String> {
    let p = Path::new(file);
    if p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("非法文件路径".into());
    }
    let full = Path::new(repo).join(p);
    fs::write(&full, content).map_err(|e| format!("保存文件失败: {e}"))
}

/// 读取文件在 HEAD 中的版本内容（编辑模式的"旧版本"对照列用）；
/// 未跟踪文件 / 仓库无提交时返回空串（调用方按"无旧版本"处理）。
pub fn file_at_head(repo: &str, file: &str) -> Result<String, String> {
    let p = Path::new(file);
    if p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("非法文件路径".into());
    }
    // git show 的 rev 语法用正斜杠，Windows 路径需转换
    let spec = format!("HEAD:{}", file.replace('\\', "/"));
    match run_git(repo, &["show", &spec]) {
        Ok(out) => Ok(String::from_utf8_lossy(&out).to_string()),
        Err(_) => Ok(String::new()), // 未跟踪 / 无提交 → 无旧版本
    }
}

// ---------------------------------------------------------------------------
// Git 操作：拉取 / 提交 / 推送 / 分支 / 回滚 / 暂存 / 撤销
// ---------------------------------------------------------------------------

/// 工作区改动文件数（侧栏徽标）：status --porcelain 非空行数
/// （与 repo_status 一致加 -uall：未跟踪文件夹按其中的文件计数，徽标与改动列表口径一致）
pub fn repo_changes_count(repo: &str) -> Result<u32, String> {
    let out = run_git(repo, &["status", "--porcelain", "-uall"])?;
    let text = String::from_utf8_lossy(&out);
    Ok(text.lines().filter(|l| !l.trim().is_empty()).count() as u32)
}

/// 本地领先上游（尚未推送）的提交数，用于侧栏徽标；
/// 无上游跟踪或分离头指针时返回 0。
pub fn repo_unpushed_count(repo: &str) -> Result<u32, String> {
    match run_git(repo, &["rev-list", "--count", "@{upstream}..HEAD"]) {
        Ok(out) => {
            let s = String::from_utf8_lossy(&out).trim().to_string();
            Ok(s.parse::<u32>().unwrap_or(0))
        }
        Err(_) => Ok(0), // 无上游 / 分离头指针 → 视为 0
    }
}

/// 远程领先本地（尚未拉取）的提交数，用于侧栏徽标；
/// 无上游跟踪或分离头指针时返回 0。
pub fn repo_unpulled_count(repo: &str) -> Result<u32, String> {
    match run_git(repo, &["rev-list", "--count", "HEAD..@{upstream}"]) {
        Ok(out) => {
            let s = String::from_utf8_lossy(&out).trim().to_string();
            Ok(s.parse::<u32>().unwrap_or(0))
        }
        Err(_) => Ok(0), // 无上游 / 分离头指针 → 视为 0
    }
}

pub fn git_pull(repo: &str) -> Result<(), String> {
    run_git_long(repo, &["pull"])?;
    Ok(())
}

/// 提交暂存区内容（-m 传参，避免消息注入命令行）
pub fn git_commit(repo: &str, message: &str) -> Result<(), String> {
    let msg = message.trim();
    if msg.is_empty() {
        return Err("提交信息不能为空".into());
    }
    run_git(repo, &["commit", "-m", msg])?;
    Ok(())
}

pub fn git_push(repo: &str) -> Result<(), String> {
    run_git_long(repo, &["push"])?;
    Ok(())
}

pub fn git_branches(repo: &str) -> Result<Vec<BranchInfo>, String> {
    let mut branches: Vec<BranchInfo> = Vec::new();
    if let Ok(out) = run_git(repo, &["branch", "--format=%(HEAD)%00%(refname:short)"]) {
        let text = String::from_utf8_lossy(&out);
        for line in text.lines() {
            let mut it = line.split('\u{0}');
            let head = it.next().unwrap_or("");
            let name = it.next().unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            branches.push(BranchInfo {
                name: name.to_string(),
                current: head == "*",
                remote: false,
            });
        }
    }
    // 远程分支（去重，本地已跟踪同名则不重复列出）
    if let Ok(out) = run_git(repo, &["branch", "-r", "--format=%(refname:short)"]) {
        let text = String::from_utf8_lossy(&out);
        for line in text.lines() {
            let name = line.trim();
            if name.is_empty() || branches.iter().any(|b| b.name == name) {
                continue;
            }
            branches.push(BranchInfo {
                name: name.to_string(),
                current: false,
                remote: true,
            });
        }
    }
    Ok(branches)
}

pub fn git_checkout(repo: &str, branch: &str) -> Result<(), String> {
    if branch.starts_with("origin/") {
        // 远程分支 → 创建同名本地跟踪分支
        let short = &branch["origin/".len()..];
        if short.is_empty() {
            return Err("分支名无效".into());
        }
        run_git(repo, &["checkout", "-b", short, branch])?;
    } else {
        run_git(repo, &["checkout", branch])?;
    }
    Ok(())
}

/// 回滚至此提交：hard 丢弃该提交之后的提交与工作区改动；soft 仅移动 HEAD，保留改动。
pub fn git_reset_commit(repo: &str, hash: &str, hard: bool) -> Result<(), String> {
    if hard {
        run_git(repo, &["reset", "--hard", hash])?;
    } else {
        run_git(repo, &["reset", "--soft", hash])?;
    }
    Ok(())
}

pub fn git_add(repo: &str, file: &str) -> Result<(), String> {
    run_git(repo, &["add", "--", file])?;
    Ok(())
}

/// 取消暂存（保留工作区改动）
pub fn git_unstage(repo: &str, file: &str) -> Result<(), String> {
    run_git(repo, &["restore", "--staged", "--", file])?;
    Ok(())
}

/// 撤销工作区改动；未跟踪文件直接删除（git clean）
pub fn git_discard(repo: &str, file: &str, untracked: bool) -> Result<(), String> {
    if untracked {
        run_git(repo, &["clean", "-f", "--", file])?;
    } else {
        run_git(repo, &["checkout", "--", file])?;
    }
    Ok(())
}

/// 暂存全部改动（含未跟踪的新文件）：git add --all
pub fn git_add_all(repo: &str) -> Result<(), String> {
    run_git(repo, &["add", "--all"])?;
    Ok(())
}

/// 取消暂存全部（保留工作区改动）：git reset（mixed）
pub fn git_unstage_all(repo: &str) -> Result<(), String> {
    run_git(repo, &["reset"])?;
    Ok(())
}

/// 撤销全部改动：
/// - "unstaged"：丢弃工作区未暂存改动（恢复到暂存区 / HEAD），不触碰已暂存与未跟踪
/// - "staged"：丢弃暂存区改动并同时撤销工作区改动（恢复到上次提交状态，git checkout HEAD -- .）
pub fn git_discard_all(repo: &str, area: &str) -> Result<(), String> {
    if area == "staged" {
        run_git(repo, &["checkout", "HEAD", "--", "."])?;
    } else {
        run_git(repo, &["checkout", "--", "."])?;
    }
    Ok(())
}

/// 删除全部未跟踪文件和目录（git clean -fd）
pub fn git_clean_all(repo: &str) -> Result<(), String> {
    run_git(repo, &["clean", "-fd"])?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 文件系统操作：打开文件 / 在资源管理器中显示
// ---------------------------------------------------------------------------

/// 用系统默认程序打开文件（如文本编辑器）
pub fn open_file(path: &str) -> Result<(), String> {
    let mut cmd = Command::new("cmd");
    no_console(&mut cmd);
    cmd.args(["/c", "start", "", path]);
    cmd.spawn()
        .map_err(|e| format!("打开文件失败: {e}"))?;
    Ok(())
}

/// 在资源管理器中打开并选中该文件。
///
/// 三个坑：
/// 1. 路径分隔符必须统一为反斜杠——前端用 `\` 拼接仓库路径与 git 相对路径，
///    而 git 路径内部是 `/`，混用（`D:\repo\src/App.tsx`）会导致 explorer
///    `/select` 解析失败、打开错误位置；
/// 2. `/select,"路径"` 是 explorer 的标准形式且必须原样整段传参：若把
///    `/select,含空格路径` 当成一个参数，Rust 会给整段加引号，explorer
///    同样解析失败；
/// 3. 目标文件不存在时（已删除的改动、历史提交里的路径）不能走 /select，
///    explorer 找不到文件会打开默认位置——退化为打开仍存在的最近上级目录。
pub fn open_in_folder(path: &str) -> Result<(), String> {
    let normalized = normalize_sep(path);
    let target = Path::new(&normalized);
    let mut cmd = Command::new("explorer");
    if target.exists() {
        cmd.raw_arg(format!("/select,\"{normalized}\""));
    } else if let Some(dir) = nearest_existing_dir(target) {
        cmd.arg(dir);
    } else {
        return Err(format!("路径不存在: {path}"));
    }
    cmd.spawn().map_err(|e| format!("打开所在目录失败: {e}"))?;
    Ok(())
}

/// 统一路径分隔符为反斜杠（explorer /select 不接受混用分隔符）
fn normalize_sep(path: &str) -> String {
    path.replace('/', "\\")
}

/// 沿路径向上找仍存在的最近目录；不存在返回 None（根路径等边界情况）
fn nearest_existing_dir(path: &Path) -> Option<PathBuf> {
    let mut dir = path.parent();
    while let Some(d) = dir {
        if d.as_os_str().is_empty() {
            return None;
        }
        if d.exists() {
            return Some(d.to_path_buf());
        }
        dir = d.parent();
    }
    None
}

/// 在资源管理器中打开目录
pub fn open_folder(path: &str) -> Result<(), String> {
    Command::new("explorer")
        .arg(path)
        .spawn()
        .map_err(|e| format!("打开目录失败: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// package.json 扫描与 npm 运行（"启动" tab）
// ---------------------------------------------------------------------------

/// 递归扫描仓库下的 package.json（跳过依赖与构建目录，最深 6 层）
pub fn scan_package_json(repo: &str) -> Result<Vec<PkgProject>, String> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<PkgProject>) {
        if depth > 6 {
            return;
        }
        let pkg = dir.join("package.json");
        if pkg.is_file() {
            if let Ok(text) = fs::read_to_string(&pkg) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                    let mut scripts = Vec::new();
                    if let Some(obj) = v.get("scripts").and_then(|x| x.as_object()) {
                        for (name, cmd) in obj {
                            if let Some(c) = cmd.as_str() {
                                scripts.push(PkgScript {
                                    name: name.clone(),
                                    cmd: c.to_string(),
                                });
                            }
                        }
                    }
                    if !scripts.is_empty() {
                        out.push(PkgProject {
                            dir: dir.to_string_lossy().to_string(),
                            path: pkg.to_string_lossy().to_string(),
                            scripts,
                        });
                    }
                }
            }
            // 找到 package.json 后仍继续深入子目录，以覆盖 monorepo 子包
        }
        if let Ok(entries) = fs::read_dir(dir) {
            for e in entries.flatten() {
                let p = e.path();
                if !p.is_dir() {
                    continue;
                }
                let name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                if matches!(
                    name.as_str(),
                    "node_modules" | "target" | "target_v2" | "dist" | ".git"
                        | ".vscode" | ".idea" | "build" | "release" | "out"
                ) {
                    continue;
                }
                walk(&p, depth + 1, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(Path::new(repo), 0, &mut out);
    Ok(out)
}

/// 定位 npm.cmd 所在目录（Node 安装目录 / npm 全局 bin）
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
    if let Ok(ap) = std::env::var("APPDATA") {
        let p = PathBuf::from(ap).join("npm");
        if p.join("npm.cmd").exists() {
            return Some(p);
        }
    }
    None
}

/// 在 package.json 所在目录打开 CMD 并执行 npm run <script>（窗口保持打开）
pub fn run_npm(dir: &str, script: &str) -> Result<(), String> {
    let mut cmd = Command::new("cmd");
    cmd.current_dir(dir).arg("/k").arg(format!("npm run {}", script));
    if let Some(d) = nodejs_dir() {
        if let Ok(path_var) = std::env::var("PATH") {
            cmd.env("PATH", format!("{};{}", d.to_string_lossy(), path_var));
        }
    }
    cmd.spawn()
        .map_err(|e| format!("打开 CMD 执行 npm 失败: {e}"))?;
    Ok(())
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
    if let Some(dir) = git_exe_dir() {
        if let Ok(path_var) = std::env::var("PATH") {
            cmd.env("PATH", format!("{};{}", dir.to_string_lossy(), path_var));
        }
    }
    cmd.spawn()
        .map_err(|e| format!("打开 CMD 失败: {e}"))?;
    Ok(())
}

/// git 可执行文件所在目录（供终端等场景注入 PATH）；PATH 中的 git 返回 None
pub fn git_exe_dir() -> Option<PathBuf> {
    let exe = git_exe();
    if exe == "git" {
        None
    } else {
        Path::new(&exe).parent().map(|p| p.to_path_buf())
    }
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

    /// 扫描 package.json：能找到 scripts，且跳过 node_modules 等目录。
    #[test]
    fn scan_package_json_finds_scripts() {
        let dir = std::env::temp_dir().join("gp_pkg_scan_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub/app")).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name":"root","scripts":{"dev":"vite","build":"tsc && vite build"}}"#,
        )
        .unwrap();
        fs::write(
            dir.join("sub/app/package.json"),
            r#"{"name":"app","scripts":{"start":"node index.js"}}"#,
        )
        .unwrap();
        fs::create_dir_all(dir.join("sub/app/node_modules/fake")).unwrap();
        fs::write(
            dir.join("sub/app/node_modules/fake/package.json"),
            r#"{"name":"fake","scripts":{"x":"echo x"}}"#,
        )
        .unwrap();

        let projects = scan_package_json(dir.to_str().unwrap()).unwrap();
        assert!(
            projects.len() == 2,
            "应只找到 2 个 package.json（跳过 node_modules），实际 {}",
            projects.len()
        );
        let root = projects
            .iter()
            .find(|p| p.dir.ends_with("gp_pkg_scan_test"))
            .expect("应包含根目录 package.json");
        assert_eq!(root.scripts.len(), 2);
        assert!(
            root.scripts.iter().any(|s| s.name == "dev"),
            "scripts 应包含 dev（serde_json 按键排序，不能假设书写顺序）"
        );
        let app = projects
            .iter()
            .find(|p| p.dir.contains("sub\\app"))
            .expect("应包含子目录 package.json");
        assert_eq!(app.scripts[0].name, "start");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 分支列表：多提交仓库应至少能列出 main/feature 等本地分支。
    #[test]
    fn branches_list_on_test_repo() {
        let repo = r"C:\Users\admin\AppData\Local\Temp\gp_test_repo2";
        if !Path::new(repo).join(".git").exists() {
            eprintln!("跳过：测试仓库不存在");
            return;
        }
        let branches = git_branches(repo).unwrap_or_default();
        assert!(
            branches.iter().any(|b| b.current),
            "应至少有一个当前分支，实际: {:?}",
            branches
        );
    }

    /// 未跟踪文件夹应展开为其中的每个文件（-uall）：改动列表扁平化，
    /// 不能把整个文件夹折叠成一条 "?? 文件夹/" 记录；.gitignore 的文件不出现在列表中。
    #[test]
    fn status_expands_untracked_directories() {
        let dir = std::env::temp_dir().join("gp_status_uall_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("newdir/sub")).unwrap();
        let repo = dir.to_str().unwrap();

        run_git(repo, &["init", "-q"]).unwrap();
        run_git(
            repo,
            &[
                "-c",
                "user.email=t@t.com",
                "-c",
                "user.name=t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
        )
        .unwrap();

        // 未跟踪文件夹（含嵌套子目录）+ 一个被 .gitignore 忽略的文件
        fs::write(dir.join("newdir/a.txt"), "a").unwrap();
        fs::write(dir.join("newdir/sub/b.txt"), "b").unwrap();
        fs::write(dir.join("newdir/skip.log"), "ignored").unwrap();
        fs::write(dir.join(".gitignore"), "*.log\n").unwrap();

        let raw = run_git(repo, &["status", "--porcelain=v1", "-z", "-uall"]).unwrap();
        let changes = parse_status(repo, &raw);
        let paths: Vec<&str> = changes.iter().map(|c| c.path.as_str()).collect();

        assert!(
            paths.contains(&"newdir/a.txt") && paths.contains(&"newdir/sub/b.txt"),
            "未跟踪文件夹应展开为具体文件，实际: {:?}",
            paths
        );
        assert!(
            !paths.iter().any(|p| *p == "newdir" || *p == "newdir/"),
            "不应再出现折叠的文件夹记录，实际: {:?}",
            paths
        );
        assert!(
            !paths.iter().any(|p| p.ends_with("skip.log")),
            ".gitignore 的文件不应出现在改动列表中，实际: {:?}",
            paths
        );
        for c in &changes {
            assert!(!c.is_dir, "展开后不应再有目录条目: {:?}", c.path);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    /// 路径分隔符必须统一为反斜杠：前端拼接出的混合分隔符
    /// （`D:\repo\src/App.tsx`）会让 explorer /select 解析失败。
    #[test]
    fn normalize_sep_unifies_separators() {
        assert_eq!(
            normalize_sep(r"D:\WorkSpace\repo\src/App.tsx"),
            r"D:\WorkSpace\repo\src\App.tsx"
        );
        assert_eq!(normalize_sep("src/App.tsx"), r"src\App.tsx");
        assert_eq!(normalize_sep(r"D:\repo\README.md"), r"D:\repo\README.md");
    }

    /// 文件不存在时向上找仍存在的最近目录（已删除改动 / 历史提交路径的场景）。
    #[test]
    fn nearest_existing_dir_walks_up() {
        let dir = std::env::temp_dir().join("gp_nearest_dir_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("a/b")).unwrap();

        // 所在目录存在：直接返回该目录
        let p = dir.join("a/b/file.txt");
        assert_eq!(nearest_existing_dir(&p), Some(dir.join("a/b")));

        // 中间目录整层不存在：向上找到第一个存在的目录
        let gone = dir.join("gone/deeper/file.txt");
        assert_eq!(nearest_existing_dir(&gone), Some(dir.clone()));

        let _ = fs::remove_dir_all(&dir);
    }
}
