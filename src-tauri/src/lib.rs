mod git;
mod terminal;
#[cfg(windows)]
mod draghook;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};

/// 把阻塞逻辑丢到 tauri 的 blocking 线程池执行。
/// Tauri 中同步命令会在主线程（Windows 消息循环线程）上执行，git 调用、
/// 进程等待等操作一旦占用主线程，窗口就会拖不动、按钮点不了——
/// 所有命令统一走这里异步化。
async fn bg<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?
}

#[tauri::command]
async fn get_repos(app: tauri::AppHandle) -> Vec<git::RepoConfig> {
    bg(move || Ok::<_, String>(git::get_repos(&app)))
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn add_repo(app: tauri::AppHandle, path: String) -> Result<Vec<git::RepoConfig>, String> {
    bg(move || git::add_repo(&app, path)).await
}

#[tauri::command]
async fn remove_repo(app: tauri::AppHandle, path: String) -> Result<Vec<git::RepoConfig>, String> {
    bg(move || git::remove_repo(&app, path)).await
}

#[tauri::command]
async fn repo_status(path: String) -> Result<git::RepoStatus, String> {
    bg(move || git::repo_status(&path)).await
}

#[tauri::command]
async fn git_log(path: String, limit: u32) -> Result<Vec<git::CommitInfo>, String> {
    bg(move || git::git_log(&path, limit)).await
}

#[tauri::command]
async fn git_log_all(path: String, limit: u32) -> Result<Vec<git::CommitInfo>, String> {
    bg(move || git::git_log_all(&path, limit)).await
}

#[tauri::command]
async fn git_log_refs(
    path: String,
    refs: Vec<String>,
    limit: u32,
) -> Result<Vec<git::CommitInfo>, String> {
    bg(move || git::git_log_refs(&path, &refs, limit)).await
}

#[tauri::command]
async fn git_ref_hashes(
    path: String,
    refs: Vec<String>,
    limit: u32,
) -> Result<Vec<git::RefHashes>, String> {
    bg(move || git::git_ref_hashes(&path, &refs, limit)).await
}

#[tauri::command]
async fn git_commit_branches(
    path: String,
    hashes: Vec<String>,
) -> Result<Vec<git::CommitBranches>, String> {
    bg(move || git::git_commit_branches(&path, &hashes)).await
}

#[tauri::command]
async fn repo_unpushed_count(path: String) -> Result<u32, String> {
    bg(move || git::repo_unpushed_count(&path)).await
}

#[tauri::command]
async fn repo_unpulled_count(path: String) -> Result<u32, String> {
    bg(move || git::repo_unpulled_count(&path)).await
}

#[tauri::command]
async fn file_diff(path: String, file: String, staged: bool) -> Result<git::DiffResult, String> {
    bg(move || git::file_diff(&path, &file, staged)).await
}

#[tauri::command]
async fn file_content(path: String, file: String) -> Result<git::FileContent, String> {
    bg(move || git::file_content(&path, &file)).await
}

#[tauri::command]
async fn save_file(path: String, file: String, content: String) -> Result<(), String> {
    bg(move || git::save_file(&path, &file, content)).await
}

#[tauri::command]
async fn file_at_head(path: String, file: String) -> Result<String, String> {
    bg(move || git::file_at_head(&path, &file)).await
}

#[tauri::command]
async fn commit_files(path: String, hash: String) -> Result<Vec<git::CommitFile>, String> {
    bg(move || git::commit_files(&path, &hash)).await
}

#[tauri::command]
async fn commit_file_diff(
    path: String,
    hash: String,
    file: String,
) -> Result<git::DiffResult, String> {
    bg(move || git::commit_file_diff(&path, &hash, &file)).await
}

#[tauri::command]
async fn open_cmd(path: String) -> Result<(), String> {
    bg(move || git::open_cmd(&path)).await
}

#[tauri::command]
async fn update_repos(
    app: tauri::AppHandle,
    repos: Vec<git::RepoConfig>,
) -> Result<Vec<git::RepoConfig>, String> {
    bg(move || git::update_repos(&app, repos)).await
}

#[tauri::command]
async fn git_pull(path: String) -> Result<(), String> {
    bg(move || git::git_pull(&path)).await
}

#[tauri::command]
async fn repo_changes_count(path: String) -> Result<u32, String> {
    bg(move || git::repo_changes_count(&path)).await
}

#[tauri::command]
async fn git_commit(path: String, message: String) -> Result<(), String> {
    bg(move || git::git_commit(&path, &message)).await
}

#[tauri::command]
async fn git_push(path: String) -> Result<(), String> {
    bg(move || git::git_push(&path)).await
}

#[tauri::command]
async fn git_branches(path: String) -> Result<Vec<git::BranchInfo>, String> {
    bg(move || git::git_branches(&path)).await
}

#[tauri::command]
async fn git_checkout(path: String, branch: String) -> Result<(), String> {
    bg(move || git::git_checkout(&path, &branch)).await
}

#[tauri::command]
async fn git_reset_commit(path: String, hash: String, hard: bool) -> Result<(), String> {
    bg(move || git::git_reset_commit(&path, &hash, hard)).await
}

#[tauri::command]
async fn git_add(path: String, file: String) -> Result<(), String> {
    bg(move || git::git_add(&path, &file)).await
}

#[tauri::command]
async fn git_unstage(path: String, file: String) -> Result<(), String> {
    bg(move || git::git_unstage(&path, &file)).await
}

#[tauri::command]
async fn git_discard(path: String, file: String, untracked: bool) -> Result<(), String> {
    bg(move || git::git_discard(&path, &file, untracked)).await
}

#[tauri::command]
async fn git_add_all(path: String) -> Result<(), String> {
    bg(move || git::git_add_all(&path)).await
}

#[tauri::command]
async fn git_unstage_all(path: String) -> Result<(), String> {
    bg(move || git::git_unstage_all(&path)).await
}

#[tauri::command]
async fn git_discard_all(path: String, area: String) -> Result<(), String> {
    bg(move || git::git_discard_all(&path, &area)).await
}

#[tauri::command]
async fn git_clean_all(path: String) -> Result<(), String> {
    bg(move || git::git_clean_all(&path)).await
}

#[tauri::command]
async fn open_file(path: String) -> Result<(), String> {
    bg(move || git::open_file(&path)).await
}

#[tauri::command]
async fn open_in_folder(path: String) -> Result<(), String> {
    bg(move || git::open_in_folder(&path)).await
}

#[tauri::command]
async fn open_folder(path: String) -> Result<(), String> {
    bg(move || git::open_folder(&path)).await
}

#[tauri::command]
async fn scan_package_json(path: String) -> Result<Vec<git::PkgProject>, String> {
    bg(move || git::scan_package_json(&path)).await
}

#[tauri::command]
async fn run_npm(path: String, script: String) -> Result<(), String> {
    bg(move || git::run_npm(&path, &script)).await
}

#[tauri::command]
async fn term_new(app: tauri::AppHandle, path: String) -> Result<String, String> {
    terminal::term_new(&app, &path).await
}

#[tauri::command]
async fn term_exec(app: tauri::AppHandle, id: String, command: String) -> Result<(), String> {
    terminal::term_exec(&app, &id, &command).await
}

#[tauri::command]
async fn term_echo(app: tauri::AppHandle, id: String, text: String) -> Result<(), String> {
    terminal::term_echo(&app, &id, &text).await
}

#[tauri::command]
async fn term_stop(app: tauri::AppHandle, id: String) -> Result<(), String> {
    terminal::term_stop(&app, &id).await
}

/// 用系统默认浏览器打开链接（"关于"弹窗中的 git 地址 / 下载地址）
#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    bg(move || {
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW，不弹控制台
        }
        cmd.arg("/c").arg("start").arg("").arg(&url);
        cmd.spawn().map_err(|e| format!("打开链接失败: {e}"))?;
        Ok(())
    })
    .await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // 单实例：重复启动时聚焦已有窗口并退出新实例
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .setup(|app| {
            // 系统托盘：关闭窗口后驻留后台，右键菜单可显示/退出
            let show =
                tauri::menu::MenuItem::with_id(app, "show", "显示 GitPilot", true, None::<&str>)?;
            let quit = tauri::menu::MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&show, &quit])?;
            let _tray = tauri::tray::TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("窗口图标缺失").clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // 仅左键单击托盘图标恢复窗口；右键交给系统托盘菜单（不抢占焦点，否则菜单一闪而过）
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;
            // 原生窗口移动/缩放钩子：拖拽期间向前端发 window-drag 事件，
            // 前端据此暂停终端输出刷新与仓库轮询，消除拖拽卡顿
            #[cfg(windows)]
            draghook::install(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 点关闭：不退出，最小化到系统托盘（首次提示一次）
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                static HINTED: AtomicBool = AtomicBool::new(false);
                if !HINTED.swap(true, Ordering::Relaxed) {
                    let _ = window.emit("tray-hint", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_repos,
            add_repo,
            remove_repo,
            update_repos,
            repo_status,
            git_log,
            git_log_all,
            git_log_refs,
            git_ref_hashes,
            git_commit_branches,
            repo_unpushed_count,
            repo_unpulled_count,
            file_diff,
            file_content,
            save_file,
            file_at_head,
            commit_files,
            commit_file_diff,
            open_cmd,
            git_pull,
            repo_changes_count,
            git_commit,
            git_push,
            git_branches,
            git_checkout,
            git_reset_commit,
            git_add,
            git_unstage,
            git_discard,
            git_add_all,
            git_unstage_all,
            git_discard_all,
            git_clean_all,
            open_file,
            open_in_folder,
            open_folder,
            scan_package_json,
            run_npm,
            term_new,
            term_exec,
            term_echo,
            term_stop,
            open_url
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // 应用真正退出时，关闭所有终端会话（含其 spawn 的子进程树），避免残留孤儿进程
            if let tauri::RunEvent::Exit = event {
                terminal::term_stop_all();
            }
        });
}
