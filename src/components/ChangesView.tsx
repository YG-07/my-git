import { memo } from "react";
import { api, copyText, fileAbsPath } from "../api";
import type { FileChange, RepoStatus } from "../types";
import type { MenuItem } from "./ContextMenu";

interface Props {
  repoPath: string;
  status: RepoStatus | null;
  /** 分栏模式下右侧正在预览的文件路径（左侧列表高亮） */
  selectedFile?: string | null;
  onOpenFile: (fc: FileChange) => void;
  onGitOp: (op: "add" | "unstage" | "discard", fc: FileChange) => void;
  onGroupAction: (
    area: "staged" | "unstaged" | "untracked",
    action: "add_all" | "unstage_all" | "discard_all" | "clean_all",
  ) => void;
  onError: (msg: string | null) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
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

const STATUS_TEXT: Record<string, string> = {
  M: "已修改",
  A: "已新增",
  D: "已删除",
  R: "已重命名",
  U: "未合并",
  C: "已复制",
  "?": "未跟踪",
};

function ChangesView({
  repoPath,
  status,
  selectedFile,
  onOpenFile,
  onGitOp,
  onGroupAction,
  onError,
  openMenu,
}: Props) {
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
    // 未跟踪文件在后端解析时 unstaged=true，必须在 unstaged 分支之前拦截，
    // 否则会被错误归入"工作区改动"组；而 git checkout -- . 不删除未跟踪文件，
    // 会导致"撤销全部"看似无效（文件仍留在列表里）。
    else if (c.status === "?") groups[3].items.push(c);
    else if (c.staged) groups[1].items.push(c);
    else if (c.unstaged) groups[2].items.push(c);
    else groups[2].items.push(c);
  }
  const visible = groups.filter((g) => g.items.length > 0);

  const fileMenu = (e: React.MouseEvent, c: FileChange) => {
    const abs = fileAbsPath(repoPath, c.path);
    const items: MenuItem[] = [
      { label: "打开文件", disabled: c.is_dir, onClick: () => api.openFile(abs).catch((x) => onError(String(x))) },
      { label: "打开文件所在目录", disabled: c.is_dir, onClick: () => api.openInFolder(abs).catch((x) => onError(String(x))) },
      { separator: true },
      { label: "复制文件名", onClick: () => copyText(c.path.split(/[\\/]/).pop() ?? c.path).then((ok) => ok || onError("复制失败")) },
      { label: "复制全部路径", onClick: () => copyText(abs).then((ok) => ok || onError("复制失败")) },
      { separator: true },
      { label: c.staged ? "取消暂存（−）" : "暂存文件（＋）", disabled: c.is_dir, onClick: () => onGitOp(c.staged ? "unstage" : "add", c) },
      { label: c.status === "?" ? "删除文件（撤销）" : "撤销更改", danger: true, onClick: () => onGitOp("discard", c) },
    ];
    openMenu(e, items);
  };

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
          <div className="group-title">
            <span className="group-title-text">{g.title}</span>
            <span className="group-actions">
              {g.key === "unstaged" && (
                <>
                  <button
                    className="icon-btn group-act"
                    title="暂存全部（git add --all）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGroupAction("unstaged", "add_all");
                    }}
                  >
                    ＋
                  </button>
                  <button
                    className="icon-btn group-act danger"
                    title="撤销工作区全部改动（二次确认）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGroupAction("unstaged", "discard_all");
                    }}
                  >
                    ↺
                  </button>
                </>
              )}
              {g.key === "staged" && (
                <>
                  <button
                    className="icon-btn group-act"
                    title="取消暂存全部（git reset）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGroupAction("staged", "unstage_all");
                    }}
                  >
                    −
                  </button>
                  <button
                    className="icon-btn group-act danger"
                    title="撤销暂存区全部改动（二次确认）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGroupAction("staged", "discard_all");
                    }}
                  >
                    ↺
                  </button>
                </>
              )}
              {g.key === "untracked" && (
                <button
                  className="icon-btn group-act danger"
                  title="删除全部未跟踪文件（git clean -fd，二次确认）"
                  onClick={(e) => {
                    e.stopPropagation();
                    onGroupAction("untracked", "clean_all");
                  }}
                >
                  🗑
                </button>
              )}
            </span>
          </div>
          {g.items.map((c) => (
            <div
              key={c.path}
              className={`file-row ${c.path === selectedFile ? "selected" : ""}`}
              onClick={() => onOpenFile(c)}
              onContextMenu={(e) => fileMenu(e, c)}
              title={`${STATUS_TEXT[c.status] ?? c.status}：${c.path}（右键更多操作）`}
            >
              <span className={`badge badge-${c.status}`}>
                {STATUS_LABEL[c.status] ?? c.status}
              </span>
              <span className="row-actions" onClick={(e) => e.stopPropagation()}>
                {c.status === "?" && (
                  <button
                    className="icon-btn row-act"
                    title="暂存文件（git add）"
                    onClick={() => onGitOp("add", c)}
                  >
                    ＋
                  </button>
                )}
                {c.staged && (
                  <button
                    className="icon-btn row-act"
                    title="取消暂存（保留改动）"
                    onClick={() => onGitOp("unstage", c)}
                  >
                    −
                  </button>
                )}
                {(!c.staged || c.unstaged) && c.status !== "?" && (
                  <button
                    className="icon-btn row-act"
                    title="暂存文件（git add）"
                    onClick={() => onGitOp("add", c)}
                  >
                    ＋
                  </button>
                )}
                <button
                  className="icon-btn row-act danger"
                  title={c.status === "?" ? "删除未跟踪文件（二次确认）" : "撤销更改（二次确认）"}
                  onClick={() => onGitOp("discard", c)}
                >
                  ↺
                </button>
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

export default memo(ChangesView);
