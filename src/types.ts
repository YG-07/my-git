// 与 Rust 后端交互的数据类型

export interface RepoConfig {
  path: string;
  name: string;
}

export interface FileChange {
  path: string;
  status: string; // M/A/D/R/U/?/C
  staged: boolean;
  unstaged: boolean;
  original?: string | null;
  is_dir: boolean;
}

export interface RepoStatus {
  branch: string;
  changes: FileChange[];
  insertions: number;
  deletions: number;
}

export interface CommitInfo {
  hash: string;
  short_hash: string;
  author: string;
  email: string;
  date: string;
  message: string;
}

export interface CommitFile {
  status: string;
  path: string;
  original?: string | null;
}

export interface DiffResult {
  diff: string;
  binary: boolean;
}

export interface FileContent {
  content: string;
  binary: boolean;
  truncated: boolean;
}

// 主区域视图
export type View =
  | { kind: "list" }
  | {
      kind: "diff";
      mode: "worktree" | "staged" | "untracked" | "commit";
      file: string;
      original?: string | null;
      commitHash?: string;
    };
