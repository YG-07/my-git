mod git;
mod terminal;

#[tauri::command]
fn get_repos(app: tauri::AppHandle) -> Vec<git::RepoConfig> {
    git::get_repos(&app)
}

#[tauri::command]
fn add_repo(app: tauri::AppHandle, path: String) -> Result<Vec<git::RepoConfig>, String> {
    git::add_repo(&app, path)
}

#[tauri::command]
fn remove_repo(app: tauri::AppHandle, path: String) -> Result<Vec<git::RepoConfig>, String> {
    git::remove_repo(&app, path)
}

#[tauri::command]
fn repo_status(path: String) -> Result<git::RepoStatus, String> {
    git::repo_status(&path)
}

#[tauri::command]
fn git_log(path: String, limit: u32) -> Result<Vec<git::CommitInfo>, String> {
    git::git_log(&path, limit)
}

#[tauri::command]
fn file_diff(path: String, file: String, staged: bool) -> Result<git::DiffResult, String> {
    git::file_diff(&path, &file, staged)
}

#[tauri::command]
fn file_content(path: String, file: String) -> Result<git::FileContent, String> {
    git::file_content(&path, &file)
}

#[tauri::command]
fn commit_files(path: String, hash: String) -> Result<Vec<git::CommitFile>, String> {
    git::commit_files(&path, &hash)
}

#[tauri::command]
fn commit_file_diff(
    path: String,
    hash: String,
    file: String,
) -> Result<git::DiffResult, String> {
    git::commit_file_diff(&path, &hash, &file)
}

#[tauri::command]
fn open_cmd(path: String) -> Result<(), String> {
    git::open_cmd(&path)
}

#[tauri::command]
fn update_repos(
    app: tauri::AppHandle,
    repos: Vec<git::RepoConfig>,
) -> Result<Vec<git::RepoConfig>, String> {
    git::update_repos(&app, repos)
}

#[tauri::command]
fn git_pull(path: String) -> Result<(), String> {
    git::git_pull(&path)
}

#[tauri::command]
fn repo_changes_count(path: String) -> Result<u32, String> {
    git::repo_changes_count(&path)
}

#[tauri::command]
fn git_commit(path: String, message: String) -> Result<(), String> {
    git::git_commit(&path, &message)
}

#[tauri::command]
fn git_push(path: String) -> Result<(), String> {
    git::git_push(&path)
}

#[tauri::command]
fn git_branches(path: String) -> Result<Vec<git::BranchInfo>, String> {
    git::git_branches(&path)
}

#[tauri::command]
fn git_checkout(path: String, branch: String) -> Result<(), String> {
    git::git_checkout(&path, &branch)
}

#[tauri::command]
fn git_reset_commit(path: String, hash: String, hard: bool) -> Result<(), String> {
    git::git_reset_commit(&path, &hash, hard)
}

#[tauri::command]
fn git_add(path: String, file: String) -> Result<(), String> {
    git::git_add(&path, &file)
}

#[tauri::command]
fn git_unstage(path: String, file: String) -> Result<(), String> {
    git::git_unstage(&path, &file)
}

#[tauri::command]
fn git_discard(path: String, file: String, untracked: bool) -> Result<(), String> {
    git::git_discard(&path, &file, untracked)
}

#[tauri::command]
fn open_file(path: String) -> Result<(), String> {
    git::open_file(&path)
}

#[tauri::command]
fn open_in_folder(path: String) -> Result<(), String> {
    git::open_in_folder(&path)
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    git::open_folder(&path)
}

#[tauri::command]
fn scan_package_json(path: String) -> Result<Vec<git::PkgProject>, String> {
    git::scan_package_json(&path)
}

#[tauri::command]
fn run_npm(path: String, script: String) -> Result<(), String> {
    git::run_npm(&path, &script)
}

#[tauri::command]
fn term_new(app: tauri::AppHandle, path: String) -> Result<String, String> {
    terminal::term_new(&app, &path)
}

#[tauri::command]
fn term_exec(app: tauri::AppHandle, id: String, command: String) -> Result<(), String> {
    terminal::term_exec(&app, &id, &command)
}

#[tauri::command]
fn term_echo(app: tauri::AppHandle, id: String, text: String) -> Result<(), String> {
    terminal::term_echo(&app, &id, &text)
}

#[tauri::command]
fn term_stop(app: tauri::AppHandle, id: String) -> Result<(), String> {
    terminal::term_stop(&app, &id)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_repos,
            add_repo,
            remove_repo,
            update_repos,
            repo_status,
            git_log,
            file_diff,
            file_content,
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
            open_file,
            open_in_folder,
            open_folder,
            scan_package_json,
            run_npm,
            term_new,
            term_exec,
            term_echo,
            term_stop
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
