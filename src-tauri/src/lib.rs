mod git;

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
fn scan_git_repos(dir: String) -> Result<Vec<String>, String> {
    git::scan_git_repos(&dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_repos,
            add_repo,
            remove_repo,
            repo_status,
            git_log,
            file_diff,
            file_content,
            commit_files,
            commit_file_diff,
            open_cmd,
            scan_git_repos
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
