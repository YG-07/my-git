import type { RepoConfig, RepoStatus } from "../types";

interface Props {
  repo: RepoConfig;
  status: RepoStatus | null;
  busy: boolean;
  tab: "changes" | "log";
  onTabChange: (t: "changes" | "log") => void;
  onRefresh: () => void;
  onOpenCmd: () => void;
}

export default function RepoHeader({
  repo,
  status,
  busy,
  tab,
  onTabChange,
  onRefresh,
  onOpenCmd,
}: Props) {
  const hasChanges =
    status !== null && status.changes.length > 0;
  const stats =
    status && (status.insertions > 0 || status.deletions > 0)
      ? `＋${status.insertions} −${status.deletions}`
      : null;

  return (
    <div className="repo-header">
      <div className="repo-title-row">
        <div className="repo-title-wrap">
          <span className="repo-title" title={repo.path}>
            {repo.name}
          </span>
          {status && (
            <span className="branch-chip" title="当前分支">
              ⎇ {status.branch}
            </span>
          )}
          {hasChanges && (
            <span className="repo-stats">
              {status!.changes.length} 个文件改动{stats ? ` · ${stats}` : ""}
            </span>
          )}
        </div>
        <div className="header-btns">
          <button className="btn small" onClick={onOpenCmd} title="在仓库目录打开 CMD 控制台">
            ▸ 打开 CMD
          </button>
          <button
            className="btn small"
            onClick={onRefresh}
            disabled={busy}
            title="刷新（Ctrl+R）"
          >
            {busy ? "…" : "⟳ 刷新"}
          </button>
        </div>
      </div>
      <div className="tabs">
        <div
          className={`tab ${tab === "changes" ? "active" : ""}`}
          onClick={() => onTabChange("changes")}
        >
          更改
        </div>
        <div
          className={`tab ${tab === "log" ? "active" : ""}`}
          onClick={() => onTabChange("log")}
        >
          提交记录
        </div>
      </div>
    </div>
  );
}
