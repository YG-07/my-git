import type { FileChange, RepoStatus } from "../types";

interface Props {
  status: RepoStatus | null;
  onOpenFile: (fc: FileChange) => void;
}

const STATUS_LABEL: Record<string, string> = {
  M: "M",
  A: "A",
  D: "D",
  R: "R",
  U: "U",
  C: "C",
  "?": "?",
};

export default function ChangesView({ status, onOpenFile }: Props) {
  if (!status) {
    return <div className="center-hint">加载中…</div>;
  }

  const groups: { key: string; title: string; items: FileChange[] }[] = [
    { key: "conflict", title: "未合并的改动", items: [] },
    { key: "staged", title: "暂存区改动", items: [] },
    { key: "unstaged", title: "工作区改动", items: [] },
    { key: "untracked", title: "未跟踪", items: [] },
  ];
  for (const c of status.changes) {
    if (c.status === "U") groups[0].items.push(c);
    else if (c.staged) groups[1].items.push(c);
    else if (c.unstaged) groups[2].items.push(c);
    else if (c.status === "?") groups[3].items.push(c);
    else groups[2].items.push(c);
  }
  const visible = groups.filter((g) => g.items.length > 0);

  if (visible.length === 0) {
    return (
      <div className="center-hint">
        <div className="big-hint">✓</div>
        工作区干净，没有改动
      </div>
    );
  }

  return (
    <div className="changes-view">
      {visible.map((g) => (
        <div key={g.key} className="group">
          <div className="group-title">{g.title}</div>
          {g.items.map((c) => (
            <div
              key={c.path}
              className="file-row"
              onClick={() => onOpenFile(c)}
              title={`${c.status === "?" ? "未跟踪" : c.status === "U" ? "未合并" : c.status === "D" ? "已删除" : "已修改"}：${c.path}`}
            >
              <span className={`badge badge-${c.status}`}>
                {STATUS_LABEL[c.status] ?? c.status}
              </span>
              <span className="file-path">{c.path}</span>
              {c.original && <span className="file-sub">原: {c.original}</span>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
