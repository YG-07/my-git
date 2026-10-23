import { useEffect, useMemo, useRef, useState, memo } from "react";
import { api, copyText, fileAbsPath } from "../api";
import type { BranchInfo, CommitBranches, CommitFile, CommitInfo } from "../types";
import type { MenuItem } from "./ContextMenu";

export interface CommitDetail {
  hash: string;
  info: CommitInfo;
  files: CommitFile[];
}

interface Props {
  repoPath: string;
  logs: CommitInfo[];
  logRefs: string[] | null;
  onLogRefsChange: (refs: string[] | null) => void;
  currentBranch: string;
  /** 当前已加载的提交条数上限（用于"加载更多"） */
  logLimit: number;
  /** 加载更多提交 */
  onLoadMore: () => void;
  onOpenCommit: (c: CommitInfo) => void;
  onResetCommit: (hash: string, message: string) => void;
  onError: (msg: string | null) => void;
  onToast: (msg: string) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}

// 分支颜色调色板（64 色）：
// - 第 1 个 = 主题强调蓝（与右上角按钮一致），主分支专用；
// - 绿色（未推送标识）为特殊色，不进调色板；
// - 其余 63 色避开蓝(180~250)/绿(100~170)色相带，且相邻颜色在两个色相带间交替、
//   带内按黄金角推进，保证相邻取色不会太相近。
const HUE_BANDS: Array<[number, number]> = [
  [0, 90], // 红 / 橙 / 黄
  [258, 350], // 紫 / 洋红 / 粉
];

export const BRANCH_COLORS: string[] = [
  "var(--accent)",
  ...Array.from({ length: 63 }, (_, i) => {
    const band = HUE_BANDS[i % 2];
    const t = ((((i / 2) | 0) * 137.508) % 360) / 360;
    const hue = Math.round(band[0] + t * (band[1] - band[0]));
    const light = 50 + ((i % 4) >> 1) * 9; // 50 / 59 交替明度
    const sat = 60 + ((i >> 2) % 2) * 12; // 60 / 72 交替饱和度
    return `hsl(${hue}, ${sat}%, ${light}%)`;
  }),
];

/** 是否为主分支（判断不出时一般取 master / main） */
function isMain(name: string): boolean {
  return name === "master" || name === "main";
}

/** 主分支排最前，其余按名称排序 */
function mainFirst(a: string, b: string): number {
  const am = isMain(a) ? 0 : 1;
  const bm = isMain(b) ? 0 : 1;
  if (am !== bm) return am - bm;
  return a.localeCompare(b);
}

/** 分支标识：未推送提交的绿色圆点（特殊色）+ 按所属分支着色的圆圈 */
function BranchDots({
  branches,
  pushed,
  colorOf,
}: {
  branches: string[];
  pushed: boolean;
  colorOf: (name: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  if (branches.length === 0 && pushed) {
    return (
      <span
        className="branch-dots-na"
        title="无本地分支"
        onClick={(e) => e.stopPropagation()}
      >
        ·
      </span>
    );
  }
  const shown = branches.slice(0, 4);
  const extra = branches.length - shown.length;
  return (
    <span
      className="branch-dots"
      ref={ref}
      title={branches.length ? branches.join("、") : "无分支"}
      onClick={(e) => e.stopPropagation()}
    >
      {!pushed && (
        <span
          className="branch-dot unpushed-dot"
          style={{ background: "var(--unpushed)" }}
          title="未推送到远程（仅本地）"
        />
      )}
      {shown.map((b) => (
        <span
          key={b}
          className="branch-dot"
          style={{ background: colorOf(b) }}
          title={b}
        />
      ))}
      {extra > 0 && (
        <span
          className="branch-more"
          title="点击查看全部分支"
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => !v);
          }}
        >
          +{extra}
        </span>
      )}
      {open && (
        <div className="branch-pop" onClick={(e) => e.stopPropagation()}>
          <div className="branch-pop-title">所属分支（{branches.length}）</div>
          {branches.map((b) => (
            <div key={b} className="branch-pop-item">
              <span className="branch-dot" style={{ background: colorOf(b) }} />
              <span className="branch-pop-name">{b}</span>
            </div>
          ))}
        </div>
      )}
    </span>
  );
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

/**
 * 文本列的点击处理：仅当"用户正在选中/复制文本"时阻止冒泡（不跳转详情），
 * 否则放行给整行点击以跳转提交详情。这样描述/日期/作者列在复制文本时不会误跳转，
 * 而直接单击仍会跳转。
 */
function stopIfTextSelected(e: React.MouseEvent) {
  const sel = window.getSelection()?.toString() ?? "";
  if (sel.length > 0) e.stopPropagation();
}

/** 文件行右键菜单（提交详情左侧列表与旧版提交详情共用） */
function fileMenu(
  e: React.MouseEvent,
  f: CommitFile,
  repoPath: string,
  onError: (msg: string | null) => void,
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void,
) {
  const abs = fileAbsPath(repoPath, f.path);
  const items: MenuItem[] = [
    { label: "打开文件", onClick: () => api.openFile(abs).catch((x) => onError(String(x))) },
    { label: "打开文件所在目录", onClick: () => api.openInFolder(abs).catch((x) => onError(String(x))) },
    { separator: true },
    { label: "复制文件名", onClick: () => copyText(f.path.split(/[\\/]/).pop() ?? f.path).then((ok) => ok || onError("复制失败")) },
    { label: "复制全部路径", onClick: () => copyText(abs).then((ok) => ok || onError("复制失败")) },
  ];
  openMenu(e, items);
}

function LogView({
  repoPath,
  logs,
  logRefs,
  onLogRefsChange,
  currentBranch,
  logLimit,
  onLoadMore,
  onOpenCommit,
  onResetCommit,
  onError,
  onToast,
  openMenu,
}: Props) {
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [showRemote, setShowRemote] = useState(false);
  const [dropOpen, setDropOpen] = useState(false);
  // 每个提交所属分支 + 是否已推送，用于"分支标识"列
  const [commitBranches, setCommitBranches] = useState<Record<string, CommitBranches>>({});
  const dropRef = useRef<HTMLDivElement>(null);
  // 反查请求的序号：切换仓库/提交集时丢弃陈旧结果，避免"全绿闪烁"
  const cbToken = useRef(0);
  // 分支筛选弹窗内的暂存选择：勾选/取消/全选/清空只在关闭弹窗时才生效
  const [draftRefs, setDraftRefs] = useState<string[]>([]);
  // 用 ref 保存最新暂存值，避免外部点击关闭时拿到陈旧的闭包
  const draftRefsRef = useRef<string[]>([]);
  const setDraft = (next: string[]) => {
    draftRefsRef.current = next;
    setDraftRefs(next);
  };

  /** 关闭筛选弹窗：把暂存的选择应用到实际筛选（空 = 当前分支） */
  const closeDrop = () => {
    const d = draftRefsRef.current;
    onLogRefsChange(d.length > 0 ? d : null);
    setDraft([]);
    setDropOpen(false);
  };

  /** 点击哈希列：复制完整哈希值（不跳转详情） */
  const handleCopyHash = (c: CommitInfo) => {
    copyText(c.hash).then((ok) => {
      if (ok) onToast("已复制完整哈希值");
      else onError("复制失败");
    });
  };

  // 分支列表（含远程，用于筛选项）
  useEffect(() => {
    let cancelled = false;
    api
      .gitBranches(repoPath)
      .then((b) => {
        if (!cancelled) setBranches(b);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [repoPath]);

  // 分支取色：每个项目按调色板顺序取色（主分支用第 1 个主题蓝，其余按列表顺序）
  const { colorMap, orderMap } = useMemo(() => {
    const colorMap: Record<string, string> = {};
    const orderMap: Record<string, number> = {};
    const mainName =
      branches.find((b) => !b.remote && b.name === "master")?.name ??
      branches.find((b) => !b.remote && b.name === "main")?.name;
    let idx = 0;
    if (mainName) {
      colorMap[mainName] = BRANCH_COLORS[0];
      orderMap[mainName] = 0;
      idx = 1;
    }
    for (const b of branches) {
      if (b.name in colorMap) continue;
      colorMap[b.name] = BRANCH_COLORS[idx % BRANCH_COLORS.length];
      orderMap[b.name] = idx;
      idx++;
    }
    return { colorMap, orderMap };
  }, [branches]);
  const colorOf = (name: string) => colorMap[name] ?? "var(--fg-dim2)";

  // 生效分支（图例用）：空（null/[]）= 当前分支；列表 = 指定分支
  const activeRefs = useMemo(() => {
    if (logRefs && logRefs.length > 0) return logRefs;
    return currentBranch ? [currentBranch] : [];
  }, [logRefs, currentBranch]);
  // 生效分支集合：用于"分支标识"列只显示筛选生效分支的圆圈（避免筛选当前分支时还显示其它分支）
  const activeRefsSet = useMemo(() => new Set(activeRefs), [activeRefs]);
  // 仅当实际提交集合变化时才反查分支归属（避免 5s 轮询重复调用 git）
  const logKey = useMemo(() => logs.map((l) => l.hash).join("|"), [logs]);

  // 切换仓库时立即清空分支归属，避免切换瞬间旧仓库数据或"全绿占位"闪现
  useEffect(() => {
    setCommitBranches({});
  }, [repoPath]);

  // 反查每个提交所属分支（本地分支）与是否已推送，用于"分支标识"列
  useEffect(() => {
    if (!logKey) {
      setCommitBranches({});
      return;
    }
    // 用请求序号丢弃陈旧结果：切换仓库时本 effect 会先用旧 logs + 新 repoPath 触发一次，
    // 后端对不在新仓库的 hash 返回 pushed=false，会导致所有圆圈短暂变绿；序号不匹配则丢弃。
    const token = ++cbToken.current;
    api
      .gitCommitBranches(repoPath, logs.map((l) => l.hash))
      .then((cb: CommitBranches[]) => {
        if (token !== cbToken.current) return;
        const map: Record<string, CommitBranches> = {};
        for (const c of cb) map[c.hash] = c;
        setCommitBranches(map);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath, logKey]);

  // 点击下拉外部关闭：提交暂存的选择（空 = 当前分支）
  useEffect(() => {
    if (!dropOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dropRef.current && !dropRef.current.contains(e.target as Node)) {
        closeDrop();
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [dropOpen]);

  const toggleRef = (name: string) => {
    // 仅在暂存草稿上切换，关闭弹窗时才真正生效
    const cur = draftRefsRef.current;
    const next = cur.includes(name)
      ? cur.filter((x) => x !== name)
      : [...cur, name];
    setDraft(next);
  };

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

  // 提交详情（文件列表 + 预览）改由 App 在分栏布局中通过 CommitDetailPane 渲染；
  // 这里 LogView 只负责铺满的提交列表表格，点开某条提交时由 App 切换到分栏。

  const visibleBranches = branches
    .filter((b) => showRemote || !b.remote)
    .sort((a, b) => mainFirst(a.name, b.name));

  return (
    <div className="log-view">
      <div className="log-toolbar">
        <div className="branch-select" ref={dropRef}>
          <button
            className="branch-select-btn"
            onClick={() => {
              if (dropOpen) {
                closeDrop();
              } else {
                setDraft(logRefs ?? []);
                setDropOpen(true);
              }
            }}
            title="选择要显示的分支（可多选；全部取消则显示当前分支）"
          >
            分支：
            {logRefs === null || logRefs.length === 0
              ? "当前分支"
              : `已选 ${logRefs.length} 个`}
            <span className="branch-caret">▾</span>
          </button>
          {dropOpen && (
            <div className="branch-drop">
              <div className="branch-drop-actions">
                <button
                  className="btn tiny"
                  onClick={() => setDraft(visibleBranches.map((b) => b.name))}
                >
                  全选
                </button>
                <button className="btn tiny" onClick={() => setDraft([])}>
                  清空
                </button>
              </div>
              <label className="branch-drop-remote">
                <input
                  type="checkbox"
                  checked={showRemote}
                  onChange={(e) => setShowRemote(e.target.checked)}
                />
                显示远程分支
              </label>
              <div className="branch-drop-list">
                {visibleBranches.map((b) => (
                  <label key={b.name} className="branch-item" title={b.name}>
                    <input
                      type="checkbox"
                      checked={draftRefs.includes(b.name)}
                      onChange={() => toggleRef(b.name)}
                    />
                    <span
                      className="legend-dot"
                      style={{ background: colorOf(b.name) }}
                    />
                    <span className="branch-item-name">{b.name}</span>
                    {isMain(b.name) && <span className="branch-main">主</span>}
                    {b.current && <span className="branch-cur">当前</span>}
                  </label>
                ))}
                {visibleBranches.length === 0 && (
                  <div className="branch-drop-empty">无分支</div>
                )}
              </div>
            </div>
          )}
        </div>
        <button
          className="btn small"
          title="重置为只显示当前分支"
          onClick={() => onLogRefsChange(null)}
        >
          重置
        </button>
      </div>

      <div className="log-legend">
        {[...activeRefs].sort(mainFirst).map((name) => (
          <span key={name} className="legend-item" title={name}>
            <span
              className="legend-dot"
              style={{ background: colorOf(name) }}
            />
            {name}
          </span>
        ))}
      </div>

      {logs.length === 0 ? (
        <div className="center-hint">暂无提交记录</div>
      ) : (
        <>
          <div className="log-table-wrap">
          <table className="log-table">
            <thead>
              <tr>
                <th className="col-branches">分支标识</th>
                <th className="col-desc">描述</th>
                <th className="col-date">日期</th>
                <th className="col-author">作者</th>
                <th className="col-hash">提交</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((c) => (
                <tr
                  key={c.hash}
                  onClick={() => onOpenCommit(c)}
                  onContextMenu={(e) => commitMenu(e, c)}
                  title="点击查看改动 · 右键复制 hash / 回滚"
                >
                  <td className="col-branches" onClick={(e) => e.stopPropagation()}>
                    <BranchDots
                      branches={(() => {
                        const info = commitBranches[c.hash];
                        const all = info?.branches ?? [];
                        // 只保留当前筛选生效分支的圆圈：筛选"当前分支"时不再出现其它分支
                        const bs =
                          activeRefsSet.size > 0
                            ? all.filter((b) => activeRefsSet.has(b))
                            : all;
                        // 主分支圆圈排最前（按调色板分配顺序）
                        return [...bs].sort(
                          (a, b) =>
                            (orderMap[a] ?? 9999) - (orderMap[b] ?? 9999),
                        );
                      })()}
                      pushed={commitBranches[c.hash]?.pushed ?? true}
                      colorOf={colorOf}
                    />
                  </td>
                  <td className="col-desc" onClick={stopIfTextSelected}>
                    <span className="commit-msg" title={c.message}>
                      {c.message}
                    </span>
                  </td>
                  <td className="col-date" onClick={stopIfTextSelected}>
                    {formatDate(c.date)}
                  </td>
                  <td className="col-author" onClick={stopIfTextSelected}>
                    {c.author}
                  </td>
                  <td
                    className="col-hash"
                    title="点击复制完整哈希值"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCopyHash(c);
                    }}
                  >
                    <span className="commit-hash">{c.short_hash}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {logs.length >= logLimit && (
          <div className="log-more-bar">
            <button className="btn small" onClick={onLoadMore}>
              加载更多（已显示 {logs.length} 条）
            </button>
          </div>
        )}
        </>
      )}
    </div>
  );
}

/**
 * 提交详情左栏：提交头（标题 / 完整 hash / 作者 / 日期 + "‹ 返回列表"）+ 改动文件列表。
 * 由 App 在"分栏"布局的左侧渲染；点开某文件时通过 onOpenCommitDiff 在右栏预览 diff，无编辑逻辑。
 */
export function CommitDetailPane({
  repoPath,
  detail,
  filesLoading,
  selectedFile,
  onOpenCommitDiff,
  onBack,
  onError,
  openMenu,
}: {
  repoPath: string;
  detail: CommitDetail;
  filesLoading: boolean;
  selectedFile: string | null;
  onOpenCommitDiff: (hash: string, file: string) => void;
  onBack: () => void;
  onError: (msg: string | null) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}) {
  return (
    <div className="commit-detail">
      <div className="commit-detail-head">
        <div className="commit-detail-actions">
          <button className="btn small" onClick={onBack}>
            ‹ 返回列表
          </button>
          <button
            className="btn small"
            title="复制完整 hash"
            onClick={() => copyText(detail.info.hash)}
          >
            复制 hash
          </button>
        </div>
        <div className="commit-detail-title" title={detail.info.message}>
          {detail.info.message}
        </div>
        <div
          className="commit-hash full"
          title={`完整 hash（可选中复制） · ${detail.info.author} · ${formatDate(detail.info.date)}`}
        >
          {detail.info.hash}
        </div>
      </div>
      <div className="group-title">本次提交改动的文件（右键更多操作）</div>
      {filesLoading && <div className="hint">加载中…</div>}
      {!filesLoading && detail.files.length === 0 && (
        <div className="hint">该提交没有文件改动</div>
      )}
      <div className="detail-files">
        {detail.files.map((f) => (
          <div
            key={f.path}
            className={`file-row ${selectedFile === f.path ? "selected" : ""}`}
            onClick={() => onOpenCommitDiff(detail.hash, f.path)}
            onContextMenu={(e) => fileMenu(e, f, repoPath, onError, openMenu)}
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

export default memo(LogView);
