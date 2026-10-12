// 与 Rust 后端交互的数据类型

export interface RepoConfig {
  path: string;
  name: string;
  alias?: string | null;
  group: string;
  group_order: number;
  order: number;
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

export interface BranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
}

/** 分支 → 最近提交 hash 集合（用于提交行按所属分支着色） */
export interface RefHashes {
  ref: string;
  hashes: string[];
}

/** 提交所属分支（本地分支）列表 + 是否已推送，用于提交记录"分支标识"列 */
export interface CommitBranches {
  hash: string;
  branches: string[];
  /** 是否已推送到远程（可从任意远程分支可达） */
  pushed: boolean;
}

export interface PkgScript {
  name: string;
  cmd: string;
}

export interface PkgProject {
  dir: string;
  path: string;
  scripts: PkgScript[];
}

/** 内嵌终端的一行输出（id 指明所属会话） */
export interface TermLine {
  id: string;
  text: string;
  is_err: boolean;
  /** 自增序号，用作渲染时稳定的 React key（避免整列重渲染） */
  seq?: number;
}

export type ThemeKey = "dark" | "light" | "eye";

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

export type TabKey = "changes" | "log" | "start";
