import { useEffect, useMemo, useState, memo } from "react";
import { api } from "../api";
import { parseDiff, type DiffLine, type ParsedDiff } from "../diffParser";
import type { RepoStatus, View } from "../types";

interface Props {
  repoPath: string;
  view: Extract<View, { kind: "diff" }>;
  status: RepoStatus | null;
  onBack: () => void;
  onModeChange: (mode: "worktree" | "staged") => void;
  onError: (msg: string | null) => void;
}

/** 单文件渲染行数上限，防止超大文件卡死界面 */
const MAX_RENDER_LINES = 10000;

type DiffLayout = "inline" | "split";

function parseContent(content: string): ParsedDiff {
  const raw = content.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  const lines: DiffLine[] = raw.map((text, i) => ({
    type: "context",
    oldNo: null,
    newNo: i + 1,
    text,
  }));
  return {
    lines,
    hasContent: false,
    binary: false,
    empty: lines.length === 0,
  };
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

function lineClass(t: DiffLine["type"]): string {
  switch (t) {
    case "add":
      return "add";
    case "remove":
      return "remove";
    case "hunk":
      return "hunk";
    case "meta":
      return "meta";
    case "file":
      return "filehdr";
    case "nonewline":
      return "nonewline";
    default:
      return "context";
  }
}

/** 分栏（左右对比）表格：context 双栏同格，add 只进右栏，remove 只进左栏 */
function SplitTable({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="diff-split">
      <div className="diff-split-head">
        <span className="diff-split-col">旧版本</span>
        <span className="diff-split-col">新版本</span>
      </div>
      {lines.map((l, i) => {
        const span = l.type === "hunk" || l.type === "meta" || l.type === "file" || l.type === "nonewline";
        const isAdd = l.type === "add";
        const isRemove = l.type === "remove";
        return (
          <div key={i} className={`diff-split-row ${span ? "span" : ""}`}>
            <div
              className={`diff-cell ${span ? "cell-span" : ""} ${
                isAdd ? "cell-empty" : isRemove ? "remove" : "context"
              }`}
            >
              {!span && !isAdd && (
                <span className="gutter gutter-old">{l.oldNo ?? ""}</span>
              )}
              {span ? (
                <span className="line-text">{l.text}</span>
              ) : (
                !isAdd && <span className="line-text">{l.text}</span>
              )}
            </div>
            <div
              className={`diff-cell ${span ? "cell-span" : ""} ${
                isAdd ? "add" : isRemove ? "cell-empty" : "context"
              }`}
            >
              {!span && !isRemove && (
                <span className="gutter gutter-new">{l.newNo ?? ""}</span>
              )}
              {span ? (
                <span className="line-text">{l.text}</span>
              ) : (
                !isRemove && <span className="line-text">{l.text}</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 单栏（行内）表格 */
function InlineTable({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="diff-table">
      {lines.map((l, i) => (
        <div key={i} className={`diff-row ${lineClass(l.type)}`}>
          <span className="gutter gutter-old">{l.oldNo ?? ""}</span>
          <span className="gutter gutter-new">{l.newNo ?? ""}</span>
          <span className="line-text">{l.text}</span>
        </div>
      ))}
    </div>
  );
}

function DiffView({
  repoPath,
  view,
  status,
  onBack,
  onModeChange,
  onError,
}: Props) {
  const [parsed, setParsed] = useState<ParsedDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [layout, setLayout] = useState<DiffLayout>(() =>
    localStorage.getItem("gpDiffLayout") === "split" ? "split" : "inline",
  );

  // 记住布局设置
  useEffect(() => {
    localStorage.setItem("gpDiffLayout", layout);
  }, [layout]);

  const fileInfo = useMemo(
    () => status?.changes.find((c) => c.path === view.file) ?? null,
    [status, view.file],
  );
  const canToggle =
    fileInfo !== null && fileInfo.staged && fileInfo.unstaged;
  // 未跟踪文件没有 diff 结构，无法分栏
  const isUntracked = view.mode === "untracked";
  const effectiveLayout = isUntracked ? "inline" : layout;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setParsed(null);
    (async () => {
      try {
        if (view.mode === "untracked") {
          const c = await api.fileContent(repoPath, view.file);
          if (cancelled) return;
          if (c.binary) {
            setParsed({ lines: [], hasContent: false, binary: true, empty: true });
          } else if (c.truncated) {
            setParsed({
              lines: [
                {
                  type: "meta",
                  oldNo: null,
                  newNo: null,
                  text: "文件过大（超过 2MB），未读取内容",
                },
              ],
              hasContent: false,
              binary: false,
              empty: false,
            });
          } else {
            setParsed(parseContent(c.content));
          }
        } else if (view.mode === "commit") {
          const d = await api.commitFileDiff(repoPath, view.commitHash!, view.file);
          if (cancelled) return;
          setParsed(parseDiff(d.diff, d.binary));
        } else {
          const d = await api.fileDiff(repoPath, view.file, view.mode === "staged");
          if (cancelled) return;
          setParsed(parseDiff(d.diff, d.binary));
        }
      } catch (e) {
        if (!cancelled) onError(String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repoPath, view.file, view.mode, view.commitHash, reload, onError]);

  const statusBadge = fileInfo ? fileInfo.status : view.mode === "commit" ? "M" : "";

  const lines = parsed?.lines ?? [];
  const truncatedRender =
    lines.length > MAX_RENDER_LINES ? lines.slice(0, MAX_RENDER_LINES) : lines;

  return (
    <div className="diff-view">
      <div className="diff-toolbar">
        <button className="btn small" onClick={onBack}>
          ‹ 返回
        </button>
        <span className="diff-path" title={view.file}>
          {view.file}
        </span>
        {statusBadge && (
          <span className={`badge badge-${statusBadge}`}>
            {STATUS_LABEL[statusBadge] ?? statusBadge}
          </span>
        )}
        {canToggle && (
          <div className="seg">
            <button
              className={`seg-btn ${view.mode === "worktree" ? "active" : ""}`}
              onClick={() => onModeChange("worktree")}
            >
              工作区改动
            </button>
            <button
              className={`seg-btn ${view.mode === "staged" ? "active" : ""}`}
              onClick={() => onModeChange("staged")}
            >
              暂存区改动
            </button>
          </div>
        )}
        <div className="diff-toolbar-right">
          {!isUntracked && (
            <div className="seg" title="对比视图（自动记住）">
              <button
                className={`seg-btn ${effectiveLayout === "inline" ? "active" : ""}`}
                onClick={() => setLayout("inline")}
              >
                单栏
              </button>
              <button
                className={`seg-btn ${effectiveLayout === "split" ? "active" : ""}`}
                onClick={() => setLayout("split")}
              >
                分栏
              </button>
            </div>
          )}
          <button className="btn small" onClick={() => setReload((r) => r + 1)}>
            ⟳ 刷新
          </button>
        </div>
      </div>

      <div className="diff-body">
        {loading && <div className="center-hint">加载中…</div>}
        {!loading && parsed?.binary && (
          <div className="center-hint">二进制文件，无法预览</div>
        )}
        {!loading && parsed?.empty && (
          <div className="center-hint">无差异内容</div>
        )}
        {!loading && parsed && !parsed.binary && !parsed.empty && (
          <div className="diff-scroll">
            {effectiveLayout === "split" ? (
              <SplitTable lines={truncatedRender} />
            ) : (
              <InlineTable lines={truncatedRender} />
            )}
            {lines.length > MAX_RENDER_LINES && (
              <div className="diff-row meta">
                <span className="gutter" />
                <span className="gutter" />
                <span className="line-text">
                  … 文件较大，仅展示前 {MAX_RENDER_LINES} 行
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(DiffView);
