import { useState } from "react";
import { api, timeAgo } from "../api";
import type { CommitFile, CommitInfo } from "../types";

interface Props {
  repoPath: string;
  logs: CommitInfo[];
  onOpenCommitDiff: (hash: string, file: string) => void;
  onError: (msg: string | null) => void;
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

export default function LogView({ repoPath, logs, onOpenCommitDiff, onError }: Props) {
  const [selected, setSelected] = useState<{
    hash: string;
    info: CommitInfo;
    files: CommitFile[];
  } | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);

  const openCommit = async (c: CommitInfo) => {
    setFilesLoading(true);
    try {
      const files = await api.commitFiles(repoPath, c.hash);
      setSelected({ hash: c.hash, info: c, files });
    } catch (e) {
      onError(String(e));
      setSelected({ hash: c.hash, info: c, files: [] });
    } finally {
      setFilesLoading(false);
    }
  };

  if (selected) {
    return (
      <div className="commit-detail">
        <div className="commit-detail-head">
          <button className="btn small" onClick={() => setSelected(null)}>
            ‹ 返回列表
          </button>
          <div className="commit-detail-title" title={selected.info.message}>
            {selected.info.message}
          </div>
          <div className="commit-detail-meta">
            <span className="commit-hash">#{selected.info.short_hash}</span>
            <span>{selected.info.author}</span>
            <span>{formatDate(selected.info.date)}</span>
          </div>
        </div>
        <div className="group-title">本次提交改动的文件</div>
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
              title={`${f.status === "D" ? "已删除" : f.status === "A" ? "已新增" : "已修改"}：${f.path}`}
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
        <div key={c.hash} className="commit-item" onClick={() => openCommit(c)}>
          <div className="commit-item-main">
            <span className="commit-dot" />
            <div className="commit-item-body">
              <div className="commit-msg" title={c.message}>
                {c.message}
              </div>
              <div className="commit-meta">
                <span className="commit-hash">{c.short_hash}</span>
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
