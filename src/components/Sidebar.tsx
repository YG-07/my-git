import { forwardRef, useEffect, useRef, useState } from "react";
import { api, copyText, repoDisplayName } from "../api";
import type { RepoConfig, ThemeKey } from "../types";
import type { MenuItem } from "./ContextMenu";
import type { ModalState } from "./Modal";

export type RepoAction = "pull" | "commit" | "push" | "branch";

interface Props {
  repos: RepoConfig[];
  /** 每个仓库的工作区改动文件数（path -> count） */
  changes: Record<string, number>;
  /** 每个仓库本地领先远程（未推送）的提交数（path -> count，仅 >0 显示） */
  unpushed: Record<string, number>;
  /** 每个仓库远程领先本地（未拉取）的提交数（path -> count，仅 >0 显示） */
  unpulled: Record<string, number>;
  /** 侧栏宽度（px），由父级拖拽分割线控制 */
  width?: number;
  selectedPath: string | null;
  theme: ThemeKey;
  onThemeChange: (t: ThemeKey) => void;
  onSelect: (path: string) => void;
  onReposChange: (repos: RepoConfig[]) => void;
  onError: (msg: string | null) => void;
  onAddRepo: () => void;
  onRefreshChanges: () => void;
  onRepoAction: (action: RepoAction, repo: RepoConfig) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
  ask: (modal: ModalState) => void;
  /** 从资源管理器拖文件夹到侧栏时的高亮态（由 App 根据窗口 drag-drop 事件判定） */
  externalDragOver?: boolean;
}

const DEFAULT_GROUP = "";
const DEFAULT_GROUP_LABEL = "默认分组";
const THEME_LABEL: Record<ThemeKey, string> = {
  dark: "深色",
  light: "浅色",
  eye: "护眼",
};

/** 拖拽目标 */
type OverTarget = { kind: "item"; id: string } | { kind: "group"; id: string };
/** 正在拖拽的对象 */
type DragSource = { kind: "repo"; path: string } | { kind: "group"; group: string };

/** 从仓库列表推导分组（按 group_order 升序，相同则按名称） */
function deriveGroups(repos: RepoConfig[]): string[] {
  const order = new Map<string, number>();
  for (const r of repos) {
    const g = r.group;
    const cur = order.get(g);
    if (cur === undefined || r.group_order < cur) order.set(g, r.group_order);
  }
  return [...order.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([g]) => g);
}

function groupLabel(g: string): string {
  return g === DEFAULT_GROUP ? DEFAULT_GROUP_LABEL : g;
}

const Sidebar = forwardRef<HTMLDivElement, Props>(function Sidebar({
  repos,
  changes,
  unpushed,
  unpulled,
  width,
  selectedPath,
  theme,
  onThemeChange,
  onSelect,
  onReposChange,
  onError,
  onAddRepo,
  onRefreshChanges,
  onRepoAction,
  openMenu,
  ask,
  externalDragOver = false,
}, ref) {
  const [dragSource, setDragSource] = useState<DragSource | null>(null);
  const [pressPos, setPressPos] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [overTarget, setOverTarget] = useState<OverTarget | null>(null);
  // 折叠的分组（localStorage 记住）
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const arr = JSON.parse(localStorage.getItem("gpCollapsed") ?? "[]");
      return new Set<string>(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  });
  const groups = deriveGroups(repos);

  // 拖拽相关的最新值引用（window 监听读取）
  const dragRef = useRef(dragSource);
  dragRef.current = dragSource;
  const pressRef = useRef(pressPos);
  pressRef.current = pressPos;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const overRef = useRef(overTarget);
  overRef.current = overTarget;
  const reposRef = useRef(repos);
  reposRef.current = repos;
  /** 拖拽刚结束的时间戳，抑制随后的 click（避免误触发选中/折叠） */
  const suppressClickRef = useRef(0);

  const toggleCollapsed = (g: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      localStorage.setItem("gpCollapsed", JSON.stringify([...next]));
      return next;
    });
  };

  const save = (next: RepoConfig[]) => onReposChange(next);

  // ---------- 鼠标拖拽排序/分组（WebView2 下 HTML5 DnD 不可靠，改用鼠标事件） ----------

  const moveRepoToGroup = (dragPath: string, group: string) => {
    const rs = reposRef.current;
    const drag = rs.find((r) => r.path === dragPath);
    if (!drag) return;
    const groupOrder =
      groups.indexOf(group) >= 0
        ? Math.min(...rs.filter((r) => r.group === group).map((r) => r.group_order))
        : drag.group_order;
    const inGroup = rs
      .filter((r) => r.group === group && r.path !== dragPath)
      .sort((a, b) => a.order - b.order);
    const updated = [...inGroup, { ...drag, group, group_order: groupOrder }].map(
      (r, i) => ({ ...r, order: i }),
    );
    const rest = rs.filter((r) => !updated.some((u) => u.path === r.path));
    save([...rest, ...updated]);
  };

  const moveRepoBefore = (dragPath: string, targetPath: string) => {
    const rs = reposRef.current;
    const target = rs.find((r) => r.path === targetPath);
    if (!target) return;
    const drag = rs.find((r) => r.path === dragPath);
    if (!drag) return;
    const siblings = rs
      .filter((r) => r.group === target.group && r.path !== dragPath)
      .sort((a, b) => a.order - b.order);
    const idx = siblings.findIndex((r) => r.path === targetPath);
    const insertAt = idx < 0 ? siblings.length : idx;
    siblings.splice(insertAt, 0, {
      ...drag,
      group: target.group,
      group_order: target.group_order,
    });
    const updated = siblings.map((r, i) => ({ ...r, order: i }));
    const rest = rs.filter((r) => !updated.some((u) => u.path === r.path));
    save([...rest, ...updated]);
  };

  const swapGroupOrder = (from: string, to: string) => {
    const rs = reposRef.current;
    const orderOf = (g: string) =>
      Math.min(...rs.filter((r) => r.group === g).map((r) => r.group_order));
    const fo = orderOf(from);
    const tov = orderOf(to);
    save(
      rs.map((r) =>
        r.group === from
          ? { ...r, group_order: tov }
          : r.group === to
            ? { ...r, group_order: fo }
            : r,
      ),
    );
  };

  const clearDrag = () => {
    setDragSource(null);
    setPressPos(null);
    setDragging(false);
    setOverTarget(null);
    document.body.classList.remove("dragging");
  };

  const applyDrop = (src: DragSource, over: OverTarget) => {
    if (src.kind === "repo") {
      if (over.kind === "item") moveRepoBefore(src.path, over.id);
      else moveRepoToGroup(src.path, over.id);
    } else {
      if (over.kind === "group") swapGroupOrder(src.group, over.id);
    }
  };

  const onMouseDown = (e: React.MouseEvent, src: DragSource) => {
    if (e.button !== 0) return;
    setDragSource(src);
    setPressPos({ x: e.clientX, y: e.clientY });
    setDragging(false);
    setOverTarget(null);
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      const p = pressRef.current;
      if (!d || !p) return;
      if (!draggingRef.current) {
        if (Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) < 8) return;
        setDragging(true);
        document.body.classList.add("dragging");
      }
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const item = el?.closest("[data-repo-path]") as HTMLElement | null;
      const gtitle = el?.closest("[data-group-title]") as HTMLElement | null;
      const gbody = el?.closest("[data-group-body]") as HTMLElement | null;
      let over: OverTarget | null = null;
      if (d.kind === "repo") {
        if (item && item.dataset.repoPath && item.dataset.repoPath !== d.path) {
          over = { kind: "item", id: item.dataset.repoPath };
        } else if (gtitle?.dataset.group) {
          over = { kind: "group", id: gtitle.dataset.group };
        } else if (gbody?.dataset.group) {
          over = { kind: "group", id: gbody.dataset.group };
        }
      } else {
        if (gtitle?.dataset.group && gtitle.dataset.group !== d.group) {
          over = { kind: "group", id: gtitle.dataset.group };
        }
      }
      setOverTarget(over);
    };

    const onUp = () => {
      const d = dragRef.current;
      const a = draggingRef.current;
      const o = overRef.current;
      clearDrag();
      if (d && a && o) {
        suppressClickRef.current = Date.now();
        applyDrop(d, o);
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.classList.remove("dragging");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shouldIgnoreClick = () => Date.now() - suppressClickRef.current < 300;

  // ---------- 仓库操作（别名 / 分组 / 复制 / 移除） ----------

  const setAlias = (repo: RepoConfig) => {
    ask({
      kind: "prompt",
      title: "设置别名",
      label: `当前文件夹名：${repo.name}（显示为 "别名(文件夹名)"）`,
      placeholder: "输入别名",
      initial: repo.alias ?? "",
      okText: "保存",
      onOk: (alias) => {
        save(repos.map((r) => (r.path === repo.path ? { ...r, alias: alias.trim() || null } : r)));
      },
    });
  };

  const moveToGroup = (repo: RepoConfig) => {
    const known = groups.filter((g) => g !== DEFAULT_GROUP);
    ask({
      kind: "prompt",
      title: `移动 "${repoDisplayName(repo)}" 到分组`,
      label: "可从下拉选择现有分组，也可以直接输入新名称创建新分组。",
      placeholder: "分组名称",
      initial: repo.group === DEFAULT_GROUP ? "" : repo.group,
      options: known.length > 0 ? known : undefined,
      okText: "移动",
      onOk: (name) => {
        const group = name.trim();
        moveRepoToGroup(repo.path, group);
      },
    });
  };

  const renameGroup = (group: string) => {
    ask({
      kind: "prompt",
      title: `重命名分组 "${groupLabel(group)}"`,
      label: "输入新名称（留空则移回默认分组）。若新名称已存在，两个分组将合并。",
      placeholder: "新分组名称",
      initial: group,
      okText: "重命名",
      onOk: (name) => {
        const next = name.trim();
        if (!next) {
          save(repos.map((r) => (r.group === group ? { ...r, group: DEFAULT_GROUP } : r)));
          return;
        }
        if (next === group) return;
        let merged = repos.map((r) => (r.group === group ? { ...r, group: next } : r));
        const mo = Math.min(
          ...merged.filter((r) => r.group === next).map((r) => r.group_order),
        );
        merged = merged.map((r) => (r.group === next ? { ...r, group_order: mo } : r));
        save(merged);
      },
    });
  };

  const removeGroup = (group: string) => {
    const count = repos.filter((r) => r.group === group).length;
    ask({
      kind: "confirm",
      title: "删除分组",
      message: `将把该分组下的 ${count} 个仓库移回默认分组（不会删除仓库文件）。确定删除分组"${groupLabel(group)}"吗？`,
      danger: true,
      okText: "删除分组",
      onOk: () => {
        save(repos.map((r) => (r.group === group ? { ...r, group: DEFAULT_GROUP } : r)));
      },
    });
  };

  const removeRepo = (repo: RepoConfig) => {
    ask({
      kind: "confirm",
      title: "移除仓库",
      message: `确定将 "${repoDisplayName(repo)}" 从列表中移除吗？（仅移除列表项，不会删除本地文件）`,
      danger: true,
      okText: "移除",
      onOk: async () => {
        try {
          const rs = await api.removeRepo(repo.path);
          save(rs);
        } catch (e) {
          onError(String(e));
        }
      },
    });
  };

  // ---------- 右键菜单 ----------

  const repoMenu = (e: React.MouseEvent, repo: RepoConfig) => {
    const items: MenuItem[] = [
      { label: "设置别名…", onClick: () => setAlias(repo) },
      { label: "移动到分组…", onClick: () => moveToGroup(repo) },
      { separator: true },
      { label: "打开所在目录", onClick: () => api.openFolder(repo.path).catch((x) => onError(String(x))) },
      { label: "复制文件夹名", onClick: () => copyText(repo.name).then((ok) => ok || onError("复制失败")) },
      { label: "复制全部路径", onClick: () => copyText(repo.path).then((ok) => ok || onError("复制失败")) },
      { separator: true },
      { label: "拉取", onClick: () => onRepoAction("pull", repo) },
      { label: "提交…", onClick: () => onRepoAction("commit", repo) },
      { label: "推送", onClick: () => onRepoAction("push", repo) },
      { label: "切换分支…", onClick: () => onRepoAction("branch", repo) },
      { separator: true },
      { label: "移除仓库…", danger: true, onClick: () => removeRepo(repo) },
    ];
    openMenu(e, items);
  };

  const groupMenu = (e: React.MouseEvent, group: string) => {
    const items: MenuItem[] = [
      { label: "重命名分组…", onClick: () => renameGroup(group) },
      { label: "删除分组…", danger: true, onClick: () => removeGroup(group) },
    ];
    if (group !== DEFAULT_GROUP) openMenu(e, items);
  };

  const isDraggingThisRepo = (path: string) =>
    dragging && dragSource?.kind === "repo" && dragSource.path === path;

  return (
    <div
      ref={ref}
      className={`sidebar ${externalDragOver ? "external-drag-over" : ""}`}
      style={width ? { width } : undefined}
    >
      <div className="sidebar-header">
        <span className="sidebar-title">仓库</span>
        <div className="sidebar-actions">
          <button
            className="icon-btn"
            title="刷新仓库状态"
            onClick={onRefreshChanges}
          >
            ⟳
          </button>
          <button className="icon-btn" title="添加 Git 仓库" onClick={onAddRepo}>
            ＋
          </button>
        </div>
      </div>

      <div className="repo-list">
        {repos.length === 0 && (
          <div className="hint repo-hint">
            还没有仓库
            <br />
            点击右上角"＋"添加，或直接把文件夹拖到这里
          </div>
        )}
        {groups.map((g) => {
          const items = repos
            .filter((r) => r.group === g)
            .sort((a, b) => a.order - b.order);
          if (items.length === 0 && g !== DEFAULT_GROUP) return null;
          const isCollapsed = collapsed.has(g);
          return (
            <div key={g} className={`repo-group ${isCollapsed ? "collapsed" : ""}`}>
              <div
                className={`repo-group-title ${
                  overTarget?.kind === "group" && overTarget.id === g && dragging ? "drag-over" : ""
                }`}
                data-group-title={g}
                onClick={() => {
                  if (shouldIgnoreClick()) return;
                  toggleCollapsed(g);
                }}
                onMouseDown={(e) => {
                  if (g !== DEFAULT_GROUP) onMouseDown(e, { kind: "group", group: g });
                }}
                onContextMenu={(e) => groupMenu(e, g)}
                title={
                  g === DEFAULT_GROUP
                    ? "默认分组（点击展开/收起）"
                    : `分组：${g}（点击展开/收起，按住拖动可调整分组顺序）`
                }
              >
                <span className="repo-group-caret">▾</span>
                <span className="repo-group-name">{groupLabel(g)}</span>
                <span className="repo-group-count">{items.length}</span>
              </div>
              {!isCollapsed && (
                <div
                  className={`repo-group-body ${
                    overTarget?.kind === "group" && overTarget.id === g && dragging ? "drag-over" : ""
                  }`}
                  data-group-body={g}
                >
                  {items.map((r) => (
                    <div
                      key={r.path}
                      data-repo-path={r.path}
                      className={`repo-item ${
                        r.path === selectedPath ? "selected" : ""
                      } ${isDraggingThisRepo(r.path) ? "dragging" : ""} ${
                        overTarget?.kind === "item" && overTarget.id === r.path && dragging
                          ? "drag-over"
                          : ""
                      }`}
                      onClick={() => {
                        if (shouldIgnoreClick()) return;
                        onSelect(r.path);
                      }}
                      onMouseDown={(e) => onMouseDown(e, { kind: "repo", path: r.path })}
                      onContextMenu={(e) => repoMenu(e, r)}
                    >
                      <div className="repo-item-main">
                        <div className="repo-name-row">
                          <div className="repo-name" title={`${repoDisplayName(r)}\n${r.path}`}>
                            {repoDisplayName(r)}
                          </div>
                        </div>
                        <div className="repo-path" title={r.path}>
                          {r.path}
                        </div>
                      </div>
                      {changes[r.path] > 0 && (
                        <span
                          className="repo-changes-badge"
                          title={`更改数：${changes[r.path]} 个文件改动`}
                        >
                          {changes[r.path]}
                        </span>
                      )}
                      {unpushed[r.path] > 0 && (
                        <span
                          className="repo-unpushed-badge"
                          title={`未推送：本地领先远程 ${unpushed[r.path]} 个提交（已提交但未推送到远程）`}
                        >
                          {unpushed[r.path]}↑
                        </span>
                      )}
                      {unpulled[r.path] > 0 && (
                        <span
                          className="repo-unpulled-badge"
                          title={`未拉取：远程领先本地 ${unpulled[r.path]} 个提交（远程有新提交待拉取）`}
                        >
                          {unpulled[r.path]}↓
                        </span>
                      )}
                      <button
                        className="icon-btn repo-remove"
                        title="移除仓库（二次确认）"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRepo(r);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="sidebar-footer">
        <div className="theme-switch" title="切换主题（自动记住）">
          {(Object.keys(THEME_LABEL) as ThemeKey[]).map((k) => (
            <button
              key={k}
              className={`theme-btn ${theme === k ? "active" : ""}`}
              onClick={() => onThemeChange(k)}
            >
              {THEME_LABEL[k]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
});

export default Sidebar;
