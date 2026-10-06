import { useCallback, useEffect, useRef, useState } from "react";
import { api, pickFolder } from "./api";
import type { CommitInfo, FileChange, RepoConfig, RepoStatus, View } from "./types";
import Sidebar from "./components/Sidebar";
import RepoHeader from "./components/RepoHeader";
import ChangesView from "./components/ChangesView";
import LogView from "./components/LogView";
import DiffView from "./components/DiffView";

export default function App() {
  const [repos, setRepos] = useState<RepoConfig[]>([]);
  const [selected, setSelected] = useState<RepoConfig | null>(null);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [logs, setLogs] = useState<CommitInfo[]>([]);
  const [tab, setTab] = useState<"changes" | "log">("changes");
  const [view, setView] = useState<View>({ kind: "list" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const selectedPath = selected?.path ?? null;
  const selectedRef = useRef<RepoConfig | null>(null);
  selectedRef.current = selected;

  // 初始加载仓库列表
  useEffect(() => {
    api
      .getRepos()
      .then((rs) => {
        setRepos(rs);
        if (rs.length > 0) setSelected(rs[0]);
      })
      .catch((e) => setError(String(e)));
  }, []);

  const refresh = useCallback(
    async (silent = false) => {
      const repo = selectedRef.current;
      if (!repo) return;
      if (!silent) setBusy(true);
      try {
        const s = await api.repoStatus(repo.path);
        setStatus(s);
        setError(null);
      } catch (e) {
        setError(String(e));
      }
      try {
        const l = await api.gitLog(repo.path, 100);
        setLogs(l);
      } catch {
        // 无提交等场景不阻塞
      } finally {
        if (!silent) setBusy(false);
      }
    },
    [],
  );

  // 选中仓库变化时加载
  useEffect(() => {
    if (!selected) {
      setStatus(null);
      setLogs([]);
      setView({ kind: "list" });
      return;
    }
    setView({ kind: "list" });
    refresh(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPath]);

  // 定时轮询（窗口可见时每 5 秒刷新一次；上次请求未完成时跳过，防止堆积）
  const pollingRef = useRef(false);
  useEffect(() => {
    if (!selected) return;
    const id = window.setInterval(async () => {
      if (pollingRef.current || document.hidden) return;
      pollingRef.current = true;
      try {
        await refresh(true);
      } finally {
        pollingRef.current = false;
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [selected, refresh]);

  // Ctrl/Cmd + R 手动刷新
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
        e.preventDefault();
        refresh(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [refresh]);

  const handleAddRepo = useCallback(async () => {
    try {
      const dir = await pickFolder();
      if (!dir) return;
      const rs = await api.addRepo(dir);
      setRepos(rs);
      const r = rs.find((x) => x.path === dir) ?? rs[0];
      if (r) {
        setSelected(r);
        setView({ kind: "list" });
      }
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const handleSelect = useCallback(
    (path: string) => {
      const r = repos.find((x) => x.path === path) ?? null;
      setSelected(r);
      setView({ kind: "list" });
    },
    [repos],
  );

  const handleReposChange = useCallback(
    (rs: RepoConfig[]) => {
      setRepos(rs);
      if (!rs.some((r) => r.path === selected?.path)) {
        setSelected(rs[0] ?? null);
      }
    },
    [selected],
  );

  const handleTabChange = useCallback((t: "changes" | "log") => {
    setTab(t);
    setView({ kind: "list" });
  }, []);

  const handleOpenFile = useCallback((fc: FileChange) => {
    if (fc.is_dir) return;
    if (fc.status === "?") {
      setView({ kind: "diff", mode: "untracked", file: fc.path, original: null });
    } else if (fc.unstaged) {
      setView({
        kind: "diff",
        mode: "worktree",
        file: fc.path,
        original: fc.original ?? null,
      });
    } else {
      setView({
        kind: "diff",
        mode: "staged",
        file: fc.path,
        original: fc.original ?? null,
      });
    }
  }, []);

  const handleOpenCommitDiff = useCallback((hash: string, file: string) => {
    setView({ kind: "diff", mode: "commit", file, commitHash: hash });
  }, []);

  const handleOpenCmd = useCallback(() => {
    if (selected) {
      api.openCmd(selected.path).catch((e) => setError(String(e)));
    }
  }, [selected]);

  return (
    <div className="app">
      <div className="body">
        <Sidebar
          repos={repos}
          selectedPath={selectedPath}
          onSelect={handleSelect}
          onReposChange={handleReposChange}
          onError={setError}
          onAddRepo={handleAddRepo}
        />
        <div className="main">
          {!selected ? (
            <div className="empty-state">
              <div className="empty-icon">⎇</div>
              <div className="empty-title">GitPilot · 本地 Git 工具</div>
              <div className="empty-desc">
                添加一个本地 Git 仓库，即可查看工作区改动与提交记录
              </div>
              <button className="btn primary" onClick={handleAddRepo}>
                ＋ 添加仓库
              </button>
            </div>
          ) : (
            <>
              <RepoHeader
                repo={selected}
                status={status}
                busy={busy}
                tab={tab}
                onTabChange={handleTabChange}
                onRefresh={() => refresh(false)}
                onOpenCmd={handleOpenCmd}
              />
              {error && (
                <div className="error-banner">
                  <span className="error-text">⚠ {error}</span>
                  <button className="icon-btn" onClick={() => setError(null)}>
                    ×
                  </button>
                </div>
              )}
              <div className="content">
                {view.kind === "diff" ? (
                  <DiffView
                    repoPath={selected.path}
                    view={view}
                    status={status}
                    onBack={() => setView({ kind: "list" })}
                    onModeChange={(mode) =>
                      setView({ ...view, mode } as View)
                    }
                    onError={setError}
                  />
                ) : tab === "changes" ? (
                  <ChangesView status={status} onOpenFile={handleOpenFile} />
                ) : (
                  <LogView
                    repoPath={selected.path}
                    logs={logs}
                    onOpenCommitDiff={handleOpenCommitDiff}
                    onError={setError}
                  />
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
