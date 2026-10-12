import { useEffect, useMemo, useState, memo } from "react";
import { api, copyText } from "../api";
import type { PkgProject, PkgScript } from "../types";
import type { MenuItem } from "./ContextMenu";
import type { ModalState } from "./Modal";

interface Props {
  repoPath: string;
  onRunScript: (dir: string, script: string) => void;
  onError: (msg: string | null) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
  ask: (modal: ModalState) => void;
}

interface FavEntry {
  dir: string;
  name: string;
  cmd: string;
}

function dirName(dir: string): string {
  const p = dir.replace(/[\\/]+$/, "");
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || dir;
}

const favKey = (repo: string) => `gitpilot:favs:v1:${repo}`;

function loadFavs(repo: string): FavEntry[] {
  try {
    const raw = localStorage.getItem(favKey(repo));
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x.dir === "string" && typeof x.name === "string")
      .map((x: any) => ({
        dir: x.dir,
        name: x.name,
        cmd: typeof x.cmd === "string" ? x.cmd : "",
      }));
  } catch {
    return [];
  }
}

function saveFavs(repo: string, favs: FavEntry[]) {
  try {
    localStorage.setItem(favKey(repo), JSON.stringify(favs));
  } catch {
    /* 忽略存储异常（如隐私模式） */
  }
}

function StartTab({ repoPath, onRunScript, onError, openMenu, ask }: Props) {
  const [projects, setProjects] = useState<PkgProject[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [favs, setFavs] = useState<FavEntry[]>(() => loadFavs(repoPath));
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const scan = async (silent = false) => {
    if (!silent) setBusy(true);
    try {
      setProjects(await api.scanPackageJson(repoPath));
    } catch (e) {
      onError(String(e));
      setProjects([]);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setFavs(loadFavs(repoPath));
    setCollapsed({});
    scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath]);

  // 当前扫描结果中仍存在的脚本集合（dir|name）
  const liveKeys = useMemo(() => {
    const s = new Set<string>();
    (projects ?? []).forEach((p) =>
      p.scripts.forEach((sc) => s.add(`${p.dir}|${sc.name}`))
    );
    return s;
  }, [projects]);

  const isFav = (dir: string, name: string) =>
    favs.some((f) => f.dir === dir && f.name === name);

  const setFav = (entry: FavEntry, on: boolean) => {
    const exists = isFav(entry.dir, entry.name);
    if (on === exists) return;
    const next = on
      ? [...favs, entry]
      : favs.filter((f) => !(f.dir === entry.dir && f.name === entry.name));
    setFavs(next);
    saveFavs(repoPath, next);
  };

  const toggleFav = (entry: FavEntry) => {
    const exists = isFav(entry.dir, entry.name);
    if (!exists) {
      setFav(entry, true);
      return;
    }
    // 取消收藏：若该指令已无法匹配到下方任何文件夹，则视为历史指令，需二次确认
    const historical = !liveKeys.has(`${entry.dir}|${entry.name}`);
    if (historical) {
      ask({
        kind: "confirm",
        danger: true,
        title: "取消常用指令",
        message:
          "这是历史指令，已经在当前 package.json 中找不到匹配项，取消后将永久丢失。确定要取消吗？",
        okText: "确定取消",
        onOk: () => setFav(entry, false),
      });
      return;
    }
    setFav(entry, false);
  };

  const pkgMenu = (e: React.MouseEvent, p: PkgProject) => {
    const items: MenuItem[] = [
      { label: "打开所在目录", onClick: () => api.openFolder(p.dir).catch((x) => onError(String(x))) },
      { label: "打开 package.json", onClick: () => api.openFile(p.path).catch((x) => onError(String(x))) },
      { separator: true },
      { label: "复制路径", onClick: () => copyText(p.dir).then((ok) => ok || onError("复制失败")) },
    ];
    openMenu(e, items);
  };

  const Star = ({
    on,
    historical,
    onClick,
  }: {
    on: boolean;
    historical?: boolean;
    onClick: (e: React.MouseEvent) => void;
  }) => (
    <button
      className={`script-star ${on ? "on" : ""} ${historical ? "hist" : ""}`}
      title={
        historical
          ? "历史指令：已无法匹配到下方任何文件夹，点击取消（将永久丢失）"
          : on
          ? "取消常用"
          : "设为常用"
      }
      onClick={onClick}
    >
      {on ? "★" : "☆"}
    </button>
  );

  const renderScript = (p: PkgProject, s: PkgScript) => {
    const on = isFav(p.dir, s.name);
    return (
      <div key={s.name} className={`start-script ${on ? "starred" : ""}`}>
        <Star
          on={on}
          onClick={(e) => {
            e.stopPropagation();
            toggleFav({ dir: p.dir, name: s.name, cmd: s.cmd });
          }}
        />
        <button
          className="start-script-run"
          title="打开 CMD 并执行 npm run"
          onClick={() => onRunScript(p.dir, s.name)}
        >
          ▸ npm run {s.name}
        </button>
        <span className="start-script-cmd" title={s.cmd}>
          {s.cmd}
        </span>
      </div>
    );
  };

  if (projects === null) {
    return <div className="center-hint">扫描中…</div>;
  }

  const favsModule =
    favs.length === 0 ? null : (
      <div className="start-pkg favs-module">
        <div className="start-pkg-head">
          <div className="start-pkg-head-row">
            <span className="start-pkg-name favs-title">★ 常用指令</span>
          </div>
          <span className="start-pkg-path">点击 ★ 可取消常用（历史指令取消后永久丢失）</span>
        </div>
        <div className="start-scripts">
          {favs.map((f) => {
            const live = liveKeys.has(`${f.dir}|${f.name}`);
            return (
              <div key={`${f.dir}|${f.name}`} className="start-script starred">
                <Star
                  on
                  historical={!live}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFav(f);
                  }}
                />
                <button
                  className="start-script-run"
                  title={live ? "打开 CMD 并执行 npm run" : "历史指令：目录或脚本可能已不存在"}
                  onClick={() => onRunScript(f.dir, f.name)}
                >
                  ▸ npm run {f.name}
                </button>
                <span className="start-script-cmd" title={f.cmd}>
                  {f.cmd || "—"}
                </span>
                <span className="start-script-dir" title={f.dir}>
                  {dirName(f.dir)}
                </span>
                {!live && (
                  <span
                    className="hist-badge"
                    title="历史指令：已无法匹配到下方任何文件夹，取消后将永久丢失"
                  >
                    历史指令
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );

  return (
    <div className="start-view">
      <div className="start-toolbar">
        <span className="hint">点击 ★ 设为常用；点击命令在 CMD 中执行</span>
        <button className="btn small" onClick={() => scan()} disabled={busy}>
          {busy ? "…" : "⟳ 重新扫描"}
        </button>
      </div>
      {favsModule}
      {projects.length === 0 && (
        <div className="center-hint">
          <div className="big-hint">⛭</div>
          未找到带 scripts 的 package.json
        </div>
      )}
      {projects.map((p) => {
        const isCollapsed = !!collapsed[p.path];
        return (
          <div key={p.path} className="start-pkg">
            <div
              className="start-pkg-head collapsible"
              onClick={() => setCollapsed((c) => ({ ...c, [p.path]: !c[p.path] }))}
              onContextMenu={(e) => pkgMenu(e, p)}
              title={`${p.dir}\n左键折叠/展开；右键：打开目录 / 复制路径`}
            >
              <div className="start-pkg-head-row">
                <span className={`collapse-caret ${isCollapsed ? "closed" : ""}`}>▾</span>
                <span className="start-pkg-name">{dirName(p.dir)}</span>
              </div>
              <span className="start-pkg-path">{p.dir}</span>
            </div>
            {!isCollapsed && <div className="start-scripts">{p.scripts.map((s) => renderScript(p, s))}</div>}
          </div>
        );
      })}
    </div>
  );
}

export default memo(StartTab);
