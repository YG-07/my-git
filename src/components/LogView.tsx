import { api, copyText, fileAbsPath, timeAgo } from "../api";
import type { CommitFile, CommitInfo } from "../types";
import type { MenuItem } from "./ContextMenu";

export interface CommitDetail {
  hash: string;
  info: CommitInfo;
  files: CommitFile[];
}

interface Props {
  repoPath: string;
  logs: CommitInfo[];
  selected: CommitDetail | null;
  filesLoading: boolean;
  onOpenCommit: (c: CommitInfo) => void;
  onBackList: () => void;
  onOpenCommitDiff: (hash: string, file: string) => void;
  onResetCommit: (hash: string, message: string) => void;
  onError: (msg: string | null) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const FILE_STATUS_LABEL: Record<string, string> = {
  M: "M",
  A: "A",
  D: "D",
  R: "R",
  C: "C",
  U: "U",
};

const FILE_STATUS_TEXT: Record<string, string> = {
  M: "已修改",
  A: "已新增",
  D: "已删除",
  R: "已重命名",
  C: "已复制",
  U: "未合并",
};

export default function LogView({
  repoPath,
  logs,
  selected,
  filesLoading,
  onOpenCommit,
  onBackList,
  onOpenCommitDiff,
  onResetCommit,
  onError,
  openMenu,
}: Props) {
  const commitMenu = (e: React.MouseEvent, c: CommitInfo) => {
    const items: MenuItem[] = [
      { label: "复制 hash 值", onClick: () => copyText(c.hash).then((ok) => ok || onError("复制失败")) },
      { separator: true },
      {
        label: "回滚至此提交…",
        danger: true,
        onClick: () => onResetCommit(c.hash, `${c.short_hash} ${c.message}`),
      },
    ];
    openMenu(e, items);
  };

  const fileMenu = (e: React.MouseEvent, f: CommitFile) => {
    const abs = fileAbsPath(repoPath, f.path);
    const items: MenuItem[] = [
      { label: "打开文件", onClick: () => api.openFile(abs).catch((x) => onError(String(x))) },
      { label: "打开文件所在目录", onClick: () => api.openInFolder(abs).catch((x) => onError(String(x))) },
      { separator: true },
      { label: "复制文件名", onClick: () => copyText(f.path.split(/[\\/]/).pop() ?? f.path).then((ok) => ok || onError("复制失败")) },
      { label: "复制全部路径", onClick: () => copyText(abs).then((ok) => ok || onError("复制失败")) },
    ];
    openMenu(e, items);
  };

  if (selected) {
    return (
      <div className="commit-detail">
        <div className="commit-detail-head">
          <button className="btn small" onClick={onBackList}>
            ‹ 返回列表
          </button>
          <div className="commit-detail-body">
            <div className="commit-detail-title" title={selected.info.message}>
              {selected.info.message}
            </div>
            <div className="commit-detail-meta">
              <span className="commit-hash full" title="完整 hash（可选中复制）">
                {selected.info.hash}
              </span>
              <span>{selected.info.author}</span>
              <span>{formatDate(selected.info.date)}</span>
            </div>
          </div>
          <div className="commit-detail-actions">
            <button
              className="btn small"
              title="复制完整 hash"
              onClick={() => copyText(selected.info.hash)}
            >
              复制 hash
            </button>
          </div>
        </div>
        <div className="group-title">本次提交改动的文件（右键更多操作）</div>
        {filesLoading && <div className="hint">加载中…</div>}
        {!filesLoading && selected.files.length === 0 && (
          <div className="hint">该提交没有文件改动</div>
        )}
        <div className="detail-files">
          {selected.files.map((f) => (
            <div
              key={f.path}
              className="file-row"
              onClick={() => onOpenCommitDiff(selected.hash, f.path)}
              onContextMenu={(e) => fileMenu(e, f)}
              title={`${FILE_STATUS_TEXT[f.status] ?? f.status}：${f.path}（右键更多操作）`}
            >
              <span className={`badge badge-${f.status}`}>
                {FILE_STATUS_LABEL[f.status] ?? f.status}
              </span>
              <span className="file-path">{f.path}</span>
              {f.original && <span className="file-sub">原: {f.original}</span>}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (logs.length === 0) {
    return <div className="center-hint">暂无提交记录</div>;
  }

  return (
    <div className="log-view">
      {logs.map((c) => (
        <div
          key={c.hash}
          className="commit-item"
          onClick={() => onOpenCommit(c)}
          onContextMenu={(e) => commitMenu(e, c)}
          title="点击查看改动 · 右键复制 hash / 回滚"
        >
          <div className="commit-item-main">
            <span className="commit-dot" />
            <div className="commit-item-body">
              <div className="commit-msg" title={c.message}>
                {c.message}
              </div>
              <div className="commit-meta">
                <span className="commit-hash" title={c.hash}>
                  {c.short_hash}
                </span>
                <span>{c.author}</span>
                <span>{timeAgo(c.date)}</span>
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
