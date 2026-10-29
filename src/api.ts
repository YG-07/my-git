import { invoke } from "@tauri-apps/api/core";
import type {
  BranchInfo,
  CommitBranches,
  CommitFile,
  CommitInfo,
  DiffResult,
  FileChange,
  FileContent,
  PkgProject,
  RefHashes,
  RepoConfig,
  RepoStatus,
} from "./types";

export const api = {
  getRepos: () => invoke<RepoConfig[]>("get_repos"),
  addRepo: (path: string) => invoke<RepoConfig[]>("add_repo", { path }),
  removeRepo: (path: string) => invoke<RepoConfig[]>("remove_repo", { path }),
  updateRepos: (repos: RepoConfig[]) =>
    invoke<RepoConfig[]>("update_repos", { repos }),
  repoStatus: (path: string) => invoke<RepoStatus>("repo_status", { path }),
  repoChangesCount: (path: string) => invoke<number>("repo_changes_count", { path }),
  gitLog: (path: string, limit: number) =>
    invoke<CommitInfo[]>("git_log", { path, limit }),
  gitLogAll: (path: string, limit: number) =>
    invoke<CommitInfo[]>("git_log_all", { path, limit }),
  fileDiff: (path: string, file: string, staged: boolean) =>
    invoke<DiffResult>("file_diff", { path, file, staged }),
  fileContent: (path: string, file: string) =>
    invoke<FileContent>("file_content", { path, file }),
  saveFile: (path: string, file: string, content: string) =>
    invoke<void>("save_file", { path, file, content }),
  fileAtHead: (path: string, file: string) =>
    invoke<string>("file_at_head", { path, file }),
  commitFiles: (path: string, hash: string) =>
    invoke<CommitFile[]>("commit_files", { path, hash }),
  commitFileDiff: (path: string, hash: string, file: string) =>
    invoke<DiffResult>("commit_file_diff", { path, hash, file }),
  openCmd: (path: string) => invoke<void>("open_cmd", { path }),
  gitPull: (path: string) => invoke<void>("git_pull", { path }),
  gitCommit: (path: string, message: string) =>
    invoke<void>("git_commit", { path, message }),
  gitPush: (path: string) => invoke<void>("git_push", { path }),
  gitBranches: (path: string) => invoke<BranchInfo[]>("git_branches", { path }),
  gitCheckout: (path: string, branch: string) =>
    invoke<void>("git_checkout", { path, branch }),
  gitResetCommit: (path: string, hash: string, hard: boolean) =>
    invoke<void>("git_reset_commit", { path, hash, hard }),
  gitAdd: (path: string, file: string) => invoke<void>("git_add", { path, file }),
  gitUnstage: (path: string, file: string) =>
    invoke<void>("git_unstage", { path, file }),
  gitDiscard: (path: string, file: string, untracked: boolean) =>
    invoke<void>("git_discard", { path, file, untracked }),
  gitAddAll: (path: string) => invoke<void>("git_add_all", { path }),
  gitUnstageAll: (path: string) => invoke<void>("git_unstage_all", { path }),
  gitDiscardAll: (path: string, area: "staged" | "unstaged" | "untracked") =>
    invoke<void>("git_discard_all", { path, area }),
  gitCleanAll: (path: string) => invoke<void>("git_clean_all", { path }),
  openFile: (path: string) => invoke<void>("open_file", { path }),
  openInFolder: (path: string) => invoke<void>("open_in_folder", { path }),
  openFolder: (path: string) => invoke<void>("open_folder", { path }),
  scanPackageJson: (path: string) =>
    invoke<PkgProject[]>("scan_package_json", { path }),
  gitLogRefs: (path: string, refs: string[], limit: number) =>
    invoke<CommitInfo[]>("git_log_refs", { path, refs, limit }),
  gitRefHashes: (path: string, refs: string[], limit: number) =>
    invoke<RefHashes[]>("git_ref_hashes", { path, refs, limit }),
  gitCommitBranches: (path: string, hashes: string[]) =>
    invoke<CommitBranches[]>("git_commit_branches", { path, hashes }),
  repoUnpushedCount: (path: string) => invoke<number>("repo_unpushed_count", { path }),
  repoUnpulledCount: (path: string) => invoke<number>("repo_unpulled_count", { path }),
  runNpm: (path: string, script: string) =>
    invoke<void>("run_npm", { path, script }),
  termNew: (path: string) => invoke<string>("term_new", { path }),
  termExec: (id: string, command: string) =>
    invoke<void>("term_exec", { id, command }),
  termEcho: (id: string, text: string) => invoke<void>("term_echo", { id, text }),
  termStop: (id: string) => invoke<void>("term_stop", { id }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
};

/** 仓库在磁盘上的完整路径（用于打开文件/目录） */
export function fileAbsPath(repoPath: string, file: string): string {
  const sep = repoPath.includes("/") ? "/" : "\\";
  return `${repoPath.replace(/[\\/]+$/, "")}${sep}${file.replace(/^[\\/]+/, "")}`;
}

export function repoName(path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 仓库显示名：有别名显示 "别名(文件夹名)"，否则文件夹名 */
export function repoDisplayName(r: RepoConfig): string {
  return r.alias?.trim() ? `${r.alias.trim()}(${r.name})` : r.name;
}

export function timeAgo(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diff = Date.now() - d.getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  if (days < 30) return `${days} 天前`;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

/** 格式化为 "YYYY-MM-DD HH:mm:ss" */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 复制文本到剪贴板（WebView2 支持；失败时回退到 execCommand） */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 继续尝试回退 */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// 打开文件选择对话框（原生）
export async function pickFolder(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({ directory: true, multiple: false });
  return typeof res === "string" ? res : null;
}

export type { FileChange };
