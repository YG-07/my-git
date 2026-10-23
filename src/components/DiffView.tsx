import { useCallback, useEffect, useMemo, useRef, useState, memo } from "react";
import { api } from "../api";
import { parseDiff, type DiffLine, type ParsedDiff } from "../diffParser";
import { diffLines, type LineMark } from "../lineDiff";
import type { RepoStatus, View } from "../types";
import type { ModalState } from "./Modal";

interface Props {
  repoPath: string;
  view: Extract<View, { kind: "diff" }>;
  status: RepoStatus | null;
  onBack: () => void;
  onModeChange: (mode: "worktree" | "staged") => void;
  onError: (msg: string | null) => void;
  /** 分栏模式：不显示"‹ 返回"按钮（左侧列表常驻） */
  hideBack?: boolean;
  /** 是否允许编辑（更改页的工作区/暂存区文件；提交记录的历史文件不可编辑） */
  editable?: boolean;
  /** 提交记录页：右栏打开提交内文件 diff 时传入该文件的真实状态（M/A/D/R），用于徽标 */
  statusOverride?: string | null;
  /** 保存文件（App 负责写盘 + 刷新），hadCRLF = 原文件是否 CRLF 行尾 */
  onSaveFile?: (file: string, content: string, hadCRLF: boolean) => Promise<void>;
  /** 放弃未保存更改前的二次确认（复用全局弹窗） */
  ask?: (m: ModalState) => void;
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

/** 编辑模式的一行（memo：大文件键入时只重渲染变化的行） */
const EditLine = memo(function EditLine({
  text,
  no,
  variant,
}: {
  text: string;
  no: number;
  variant: "add" | "remove" | "";
}) {
  return (
    <div className={`diff-edit-line ${variant}`}>
      <span className="gutter">{no}</span>
      <span className="line-text">{text || " "}</span>
    </div>
  );
});

/** 编辑模式：左列旧版本（只读）+ 右列新版本（可编辑），红绿标注与旧版差异行。
 *  右侧用单一滚动容器同时装高亮层与输入层：两层同字体/同行高/同行首偏移，
 *  且被同一容器滚动，从结构上保证永不错位；纵向滚动条即用户所需。 */
function EditColumns({
  oldLines,
  oldMarks,
  newMarks,
  content,
  saving,
  onChange,
  onKeyDown,
}: {
  oldLines: string[];
  oldMarks: LineMark[];
  newMarks: LineMark[];
  content: string;
  saving: boolean;
  onChange: (v: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const oldScrollRef = useRef<HTMLDivElement>(null);
  const newLines = content.split("\n");

  // 左列旧版本跟随右侧滚动（同行高、同滚动量，1:1 同步）
  const syncOld = () => {
    const a = areaRef.current;
    const o = oldScrollRef.current;
    if (!a || !o) return;
    o.scrollTop = a.scrollTop;
    o.scrollLeft = a.scrollLeft;
  };

  return (
    <div className="diff-edit">
      <div className="diff-edit-col">
        <div className="diff-edit-head">旧版本（HEAD）· 只读对照</div>
        <div className="diff-edit-scroll" ref={oldScrollRef}>
          <div className="diff-edit-stack diff-edit-stack-old">
            {oldLines.length === 0 ? (
              <div className="diff-edit-empty">无旧版本（新文件）</div>
            ) : (
              oldLines.map((t, i) => (
                <EditLine
                  key={i}
                  text={t}
                  no={i + 1}
                  variant={oldMarks[i] === "remove" ? "remove" : ""}
                />
              ))
            )}
          </div>
        </div>
      </div>
      <div className="diff-edit-col">
        <div className="diff-edit-head">新版本（工作区文件）· 可直接编辑，Ctrl+S 保存</div>
        <div className="diff-edit-area" ref={areaRef} onScroll={syncOld}>
          <div className="diff-edit-stack">
            {/* 高亮层：文档流内撑开滚动高度，文字由输入层透出 */}
            <pre className="diff-edit-highlight" aria-hidden="true">
              {newLines.map((t, i) => (
                <EditLine
                  key={i}
                  text={t}
                  no={i + 1}
                  variant={newMarks[i] === "add" ? "add" : ""}
                />
              ))}
            </pre>
            {/* 输入层：绝对定位铺满内容区，自身不滚动（由外层容器统一滚动） */}
            <textarea
              className="diff-edit-input"
              value={content}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={onKeyDown}
              spellCheck={false}
              wrap="off"
              autoFocus
              disabled={saving}
            />
          </div>
        </div>
      </div>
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
  hideBack,
  editable,
  statusOverride,
  onSaveFile,
  ask,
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

  // ---------- 编辑模式（VS Code 式：左旧只读 + 右新可编辑） ----------
  const [editing, setEditing] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editContent, setEditContent] = useState("");
  /** 旧版本原文（HEAD）；空串 = 无旧版本（新文件） */
  const [editOld, setEditOld] = useState("");
  const [hadCRLF, setHadCRLF] = useState(false);
  const editOriginalRef = useRef("");

  const fileInfo = useMemo(
    () => status?.changes.find((c) => c.path === view.file) ?? null,
    [status, view.file],
  );
  const canToggle =
    fileInfo !== null && fileInfo.staged && fileInfo.unstaged;
  // 未跟踪文件没有 diff 结构，无法分栏
  const isUntracked = view.mode === "untracked";
  const effectiveLayout = isUntracked ? "inline" : layout;
  // 可编辑条件：更改页传入 editable；非历史提交文件、非删除、非目录、非二进制
  const canEdit =
    !!editable &&
    !!onSaveFile &&
    view.mode !== "commit" &&
    fileInfo !== null &&
    !fileInfo.is_dir &&
    fileInfo.status !== "D" &&
    !parsed?.binary;

  // 切换预览的文件/模式/仓库时退出编辑态（避免把旧内容写到新文件）
  useEffect(() => {
    setEditing(false);
  }, [repoPath, view.file, view.mode, view.commitHash]);

  const startEdit = useCallback(async () => {
    if (!onSaveFile) return;
    setEditLoading(true);
    try {
      const [c, old] = await Promise.all([
        api.fileContent(repoPath, view.file),
        api.fileAtHead(repoPath, view.file),
      ]);
      if (c.binary) {
        onError("二进制文件，无法编辑");
        return;
      }
      if (c.truncated) {
        onError("文件过大（超过 2MB），无法编辑");
        return;
      }
      // textarea 值统一归一为 LF（CRLF 的 \r 会在高亮层被渲染成额外换行导致错位）；
      // 保存时再由 App 按 hadCRLF 还原行尾
      const normalized = c.content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      setHadCRLF(c.content.includes("\r\n"));
      setEditOld(old);
      setEditContent(normalized);
      editOriginalRef.current = normalized;
      // 编辑模式基于分栏对照：单栏（行内 diff）时先切到分栏再进入编辑
      setLayout("split");
      setEditing(true);
    } catch (e) {
      onError(String(e));
    } finally {
      setEditLoading(false);
    }
  }, [repoPath, view.file, onSaveFile, onError]);

  const cancelEdit = useCallback(() => {
    if (editContent !== editOriginalRef.current) {
      ask?.({
        kind: "confirm",
        title: "放弃更改",
        message: "文件有未保存的更改，确定放弃吗？",
        danger: true,
        okText: "放弃",
        onOk: () => setEditing(false),
      });
    } else {
      setEditing(false);
    }
  }, [ask, editContent]);

  const saveEdit = useCallback(async () => {
    if (!onSaveFile) return;
    setSaving(true);
    try {
      await onSaveFile(view.file, editContent, hadCRLF);
      setEditing(false);
      setReload((r) => r + 1); // 保存后重新拉取差异
    } catch (e) {
      onError(String(e));
    } finally {
      setSaving(false);
    }
  }, [onSaveFile, view.file, editContent, hadCRLF, onError]);

  // 编辑态下 Ctrl+S 保存（窗口级监听，焦点在 textarea 时同样生效）
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveEdit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, saveEdit]);

  // 旧版本按行拆分（与 diffLines 内部归一化口径一致；空串 = 无旧版本）
  const editOldLines = useMemo(() => {
    if (!editing) return [];
    const norm = editOld.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    return norm === "" ? [] : norm.split("\n");
  }, [editing, editOld]);

  const editMarks = useMemo(
    () => (editing ? diffLines(editOld, editContent) : null),
    [editing, editOld, editContent],
  );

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

  // 提交内文件 diff 的徽标：App 传入提交中该文件的真实状态；拿不到时退回 M
  const statusBadge = fileInfo
    ? fileInfo.status
    : statusOverride ?? (view.mode === "commit" ? "M" : "");

  const lines = parsed?.lines ?? [];
  const truncatedRender =
    lines.length > MAX_RENDER_LINES ? lines.slice(0, MAX_RENDER_LINES) : lines;

  return (
    <div className="diff-view">
      <div className="diff-toolbar">
        {!hideBack && (
          <button className="btn small" onClick={onBack}>
            ‹ 返回
          </button>
        )}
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
          {canEdit &&
            (editing ? (
              <>
                <button
                  className="btn small ghost"
                  onClick={cancelEdit}
                  disabled={saving}
                  title="放弃更改（Esc）"
                >
                  取消
                </button>
                <button
                  className="btn small"
                  onClick={saveEdit}
                  disabled={saving}
                  title="保存文件（Ctrl+S）"
                >
                  {saving ? "⤓ 保存中…" : "⤓ 保存"}
                </button>
              </>
            ) : (
              <button
                className="btn small"
                onClick={startEdit}
                disabled={editLoading}
                title="编辑此文件（单栏时自动切到分栏对照，Ctrl+S 保存）"
              >
                {editLoading ? "读取中…" : "✎ 编辑"}
              </button>
            ))}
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
        {!loading && editing && editMarks && (
          <EditColumns
            oldLines={editOldLines}
            oldMarks={editMarks.oldMarks}
            newMarks={editMarks.newMarks}
            content={editContent}
            saving={saving}
            onChange={setEditContent}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                cancelEdit();
              }
            }}
          />
        )}
        {!loading && !editing && parsed?.binary && (
          <div className="center-hint">二进制文件，无法预览</div>
        )}
        {!loading && !editing && parsed?.empty && (
          <div className="center-hint">无差异内容</div>
        )}
        {!loading && !editing && parsed && !parsed.binary && !parsed.empty && (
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
