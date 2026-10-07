import type { RepoConfig, RepoStatus, TabKey } from "../types";

interface Props {
  repo: RepoConfig;
  status: RepoStatus | null;
  busy: boolean;
  tab: TabKey;
  onTabChange: (t: TabKey) => void;
  onRefresh: () => void;
  onOpenCmd: () => void;
  onAbout: () => void;
  onSwitchBranch: () => void;
  onPull: () => void;
  onCommit: () => void;
  onPush: () => void;
}

export default function RepoHeader({
  repo,
  status,
  busy,
  tab,
  onTabChange,
  onRefresh,
  onOpenCmd,
  onAbout,
  onSwitchBranch,
  onPull,
  onCommit,
  onPush,
}: Props) {
  const hasChanges = status !== null && status.changes.length > 0;
  const stats =
    status && (status.insertions > 0 || status.deletions > 0)
      ? `＋${status.insertions} −${status.deletions}`
      : null;

  return (
    <div className="repo-header">
      <div className="repo-title-row">
        <div className="repo-title-wrap">
          <span className="repo-title" title={repo.path}>
            {repo.alias?.trim() ? `${repo.alias.trim()}(${repo.name})` : repo.name}
          </span>
          {status && (
            <span
              className="branch-chip clickable"
              title="点击切换分支"
              onClick={onSwitchBranch}
            >
              ⎇ {status.branch} ▾
            </span>
          )}
          {hasChanges && (
            <span className="repo-stats">
              {status!.changes.length} 个文件改动{stats ? ` · ${stats}` : ""}
            </span>
          )}
        </div>
        <div className="header-btns">
          <button className="btn small" onClick={onAbout} title="软件介绍、版本与链接">
            ℹ 关于
          </button>
          <button className="btn small" onClick={onOpenCmd} title="在仓库目录打开 CMD 控制台">
            ▸ 打开 CMD
          </button>
          <button
            className="btn small git-act"
            onClick={onPull}
            disabled={busy}
            title="git pull（输出显示在下方终端）"
          >
            ↓ 拉取
          </button>
          <button
            className="btn small git-act"
            onClick={onCommit}
            title="提交暂存区内容"
          >
            ✓ 提交…
          </button>
          <button
            className="btn small git-act"
            onClick={onPush}
            disabled={busy}
            title="git push（输出显示在下方终端）"
          >
            ↑ 推送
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
        <div
          className={`tab ${tab === "start" ? "active" : ""}`}
          onClick={() => onTabChange("start")}
        >
          启动
        </div>
      </div>
    </div>
  );
}
