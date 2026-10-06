import { invoke } from "@tauri-apps/api/core";
import type {
  CommitFile,
  CommitInfo,
  DiffResult,
  FileChange,
  FileContent,
  RepoConfig,
  RepoStatus,
} from "./types";

export const api = {
  getRepos: () => invoke<RepoConfig[]>("get_repos"),
  addRepo: (path: string) => invoke<RepoConfig[]>("add_repo", { path }),
  removeRepo: (path: string) => invoke<RepoConfig[]>("remove_repo", { path }),
  repoStatus: (path: string) => invoke<RepoStatus>("repo_status", { path }),
  gitLog: (path: string, limit: number) =>
    invoke<CommitInfo[]>("git_log", { path, limit }),
  fileDiff: (path: string, file: string, staged: boolean) =>
    invoke<DiffResult>("file_diff", { path, file, staged }),
  fileContent: (path: string, file: string) =>
    invoke<FileContent>("file_content", { path, file }),
  commitFiles: (path: string, hash: string) =>
    invoke<CommitFile[]>("commit_files", { path, hash }),
  commitFileDiff: (path: string, hash: string, file: string) =>
    invoke<DiffResult>("commit_file_diff", { path, hash, file }),
  openCmd: (path: string) => invoke<void>("open_cmd", { path }),
  scanGitRepos: (dir: string) => invoke<string[]>("scan_git_repos", { dir }),
};

export function repoName(path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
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

// 打开文件选择对话框（原生）
export async function pickFolder(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({ directory: true, multiple: false });
  return typeof res === "string" ? res : null;
}

export type { FileChange };
