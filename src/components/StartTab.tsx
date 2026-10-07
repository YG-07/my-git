import { useEffect, useState } from "react";
import { api, copyText } from "../api";
import type { PkgProject } from "../types";
import type { MenuItem } from "./ContextMenu";

interface Props {
  repoPath: string;
  onRunScript: (dir: string, script: string) => void;
  onError: (msg: string | null) => void;
  openMenu: (e: React.MouseEvent, items: MenuItem[]) => void;
}

function dirName(dir: string): string {
  const p = dir.replace(/[\\/]+$/, "");
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || dir;
}

export default function StartTab({ repoPath, onRunScript, onError, openMenu }: Props) {
  const [projects, setProjects] = useState<PkgProject[] | null>(null);
  const [busy, setBusy] = useState(false);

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
    scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath]);

  const pkgMenu = (e: React.MouseEvent, p: PkgProject) => {
    const items: MenuItem[] = [
      { label: "打开所在目录", onClick: () => api.openFolder(p.dir).catch((x) => onError(String(x))) },
      { label: "打开 package.json", onClick: () => api.openFile(p.path).catch((x) => onError(String(x))) },
      { separator: true },
      { label: "复制路径", onClick: () => copyText(p.dir).then((ok) => ok || onError("复制失败")) },
    ];
    openMenu(e, items);
  };

  if (projects === null) {
    return <div className="center-hint">扫描中…</div>;
  }

  return (
    <div className="start-view">
      <div className="start-toolbar">
        <span className="hint">扫描到的 package.json scripts（点击命令在 CMD 中执行）</span>
        <button className="btn small" onClick={() => scan()} disabled={busy}>
          {busy ? "…" : "⟳ 重新扫描"}
        </button>
      </div>
      {projects.length === 0 && (
        <div className="center-hint">
          <div className="big-hint">⛭</div>
          未找到带 scripts 的 package.json
        </div>
      )}
      {projects.map((p) => (
        <div key={p.path} className="start-pkg">
          <div
            className="start-pkg-head"
            onContextMenu={(e) => pkgMenu(e, p)}
            title={`${p.dir}\n右键：打开目录 / 复制路径`}
          >
            <span className="start-pkg-name">{dirName(p.dir)}</span>
            <span className="start-pkg-path">{p.dir}</span>
          </div>
          <div className="start-scripts">
            {p.scripts.map((s) => (
              <div key={s.name} className="start-script">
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
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
