import { useCallback, useEffect, useRef, useState } from "react";
import { api, pickFolder, repoDisplayName } from "./api";
import type {
  CommitInfo,
  FileChange,
  RepoConfig,
  RepoStatus,
  TabKey,
  TermLine,
  ThemeKey,
  View,
} from "./types";
import Sidebar, { type RepoAction } from "./components/Sidebar";
import RepoHeader from "./components/RepoHeader";
import ChangesView from "./components/ChangesView";
import LogView, { type CommitDetail } from "./components/LogView";
import DiffView from "./components/DiffView";
import StartTab from "./components/StartTab";
import ContextMenu, { type MenuItem } from "./components/ContextMenu";
import Modal, { type ModalState } from "./components/Modal";
import { getCurrentWindow } from "@tauri-apps/api/window";

const TERM_MAX_LINES = 2000;

// ============ 软件信息（"关于"弹窗使用；修改版本/日期只需改这里） ============
const APP_INFO = {
  name: "GitPilot",
  version: "0.2.1", // 与 src-tauri/Cargo.toml、tauri.conf.json 保持一致
  updateDate: "2026-10-07",
};

interface TermTab {
  id: string;
  repo: string;
  title: string;
  lines: TermLine[];
}

const FONT_MIN = 12;
const FONT_MAX = 20;
const FONT_STEP = 1;

export default function App() {
  const [repos, setRepos] = useState<RepoConfig[]>([]);
  const [repoChanges, setRepoChanges] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<RepoConfig | null>(null);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [logs, setLogs] = useState<CommitInfo[]>([]);
  const [tab, setTab] = useState<TabKey>("changes");
  const [view, setView] = useState<View>({ kind: "list" });
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  // 提交记录详情（提升到 App，返回时保持选中）
  const [commitDetail, setCommitDetail] = useState<CommitDetail | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  // 主题
  const [theme, setTheme] = useState<ThemeKey>(() => {
    const v = localStorage.getItem("gpTheme");
    return v === "light" || v === "eye" ? v : "dark";
  });
  // 内嵌终端（多 tab）
  const [termVisible, setTermVisible] = useState(false);
  const [terms, setTerms] = useState<TermTab[]>([]);
  const [activeTerm, setActiveTerm] = useState<string | null>(null);
  const [termCmd, setTermCmd] = useState("");
  const termBottomRef = useRef<HTMLDivElement>(null);
  // 界面字号（Ctrl + / - 微调，阈值 12px ~ 20px，步进 1px）
  const [fontSize, setFontSize] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpFontSize") ?? "14", 10);
    return Number.isFinite(v) && v >= FONT_MIN && v <= FONT_MAX ? v : 14;
  });
  const selectedPath = selected?.path ?? null;
  const selectedRef = useRef<RepoConfig | null>(null);
  selectedRef.current = selected;
  const termsRef = useRef(terms);
  termsRef.current = terms;
  const activeTermRef = useRef(activeTerm);
  activeTermRef.current = activeTerm;
  const reposRef = useRef(repos);
  reposRef.current = repos;

  // 主题应用到 <html data-theme>
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("gpTheme", theme);
  }, [theme]);

  // 界面字号应用到根节点（rem 基准，阈值 12px ~ 20px，localStorage 记住）
  useEffect(() => {
    document.documentElement.style.fontSize = `${fontSize}px`;
    localStorage.setItem("gpFontSize", String(fontSize));
  }, [fontSize]);

  // Ctrl/Cmd + +/- 微调字号，Ctrl/Cmd + 0 重置
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key;
      if (k === "+" || k === "=") {
        e.preventDefault();
        setFontSize((s) => Math.min(FONT_MAX, s + FONT_STEP));
      } else if (k === "-" || k === "_") {
        e.preventDefault();
        setFontSize((s) => Math.max(FONT_MIN, s - FONT_STEP));
      } else if (k === "0") {
        e.preventDefault();
        setFontSize(14);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // toast 自动消失
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3000);
    return () => window.clearTimeout(id);
  }, [toast]);

  // 全局禁用浏览器右键菜单（输入框保留原生复制菜单）
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input") || t.closest("textarea"))) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onCtx);
    return () => window.removeEventListener("contextmenu", onCtx);
  }, []);

  // 监听终端输出事件（按会话 id 分发）
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<TermLine>("term-output", (e) => {
          if (!mounted) return;
          setTerms((prev) =>
            prev.map((t) =>
              t.id === e.payload.id
                ? {
                    ...t,
                    lines: [...t.lines, e.payload].slice(-TERM_MAX_LINES),
                  }
                : t,
            ),
          );
        }),
      )
      .then((f) => {
        unlisten = f;
      })
      .catch(() => {
        /* 事件系统不可用时静默 */
      });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // 首次点关闭后驻留托盘：收到提示事件时弹 toast
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("tray-hint", () => {
          if (!mounted) return;
          setToast("已最小化到系统托盘，右键托盘图标可退出");
        }),
      )
      .then((f) => {
        unlisten = f;
      })
      .catch(() => {
        /* 静默 */
      });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // 终端输出自动滚到底部
  const activeLines = terms.find((t) => t.id === activeTerm)?.lines ?? [];
  useEffect(() => {
    if (termVisible) termBottomRef.current?.scrollIntoView({ block: "end" });
  }, [activeLines.length, termVisible]);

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

  // 侧栏每个仓库的工作区改动数（仓库列表变化时刷新）
  const loadRepoChanges = useCallback(async () => {
    const rs = reposRef.current;
    const entries = await Promise.all(
      rs.map(async (r) => {
        try {
          return [r.path, await api.repoChangesCount(r.path)] as const;
        } catch {
          return [r.path, 0] as const;
        }
      }),
    );
    setRepoChanges(Object.fromEntries(entries));
  }, []);

  // 改动数自动刷新：进入软件先刷一次；窗口聚焦时每 30 秒刷新，失焦（后台/托盘）暂停
  useEffect(() => {
    let mounted = true;
    let timer: number | undefined;
    let unlisten: (() => void) | undefined;

    const refreshNow = () => {
      if (mounted) loadRepoChanges();
    };
    const start = () => {
      if (timer !== undefined) return;
      timer = window.setInterval(refreshNow, 30_000);
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };

    // 进入软件：立即刷新一次并启动定时器
    refreshNow();
    start();

    // 聚焦状态变化：聚焦恢复刷新并继续定时，失焦暂停
    getCurrentWindow()
      .onFocusChanged(({ payload }) => {
        if (!mounted) return;
        if (payload) {
          refreshNow();
          start();
        } else {
          stop();
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* 事件不可用时不暂停，仅按定时刷新 */
      });

    return () => {
      mounted = false;
      stop();
      unlisten?.();
    };
  }, [loadRepoChanges]);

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

  // 选中仓库变化时加载（重置提交详情）
  useEffect(() => {
    if (!selected) {
      setStatus(null);
      setLogs([]);
      setView({ kind: "list" });
      return;
    }
    setCommitDetail(null);
    setFilesLoading(false);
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

  // ---------- 通用：右键菜单 / 弹窗 ----------

  const openMenu = useCallback((e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const ask = useCallback((m: ModalState) => setModal(m), []);

  // ---------- 内嵌终端（多会话） ----------

  /** 新建终端会话并激活；title 用于把 tab 命名成对应操作 */
  const termNewTab = useCallback(
    async (repo: string, title?: string): Promise<string> => {
      const id = await api.termNew(repo);
      setTerms((prev) => [
        ...prev,
        {
          id,
          repo,
          title: title?.trim() ? title.trim() : `终端 ${id.replace("term-", "")}`,
          lines: [],
        },
      ]);
      setActiveTerm(id);
      setTermVisible(true);
      return id;
    },
    [],
  );

  /** 关闭所有同名 tab（标题相同，只保留最新一个） */
  const closeTabsByTitle = useCallback((title: string) => {
    const victims = termsRef.current.filter((t) => t.title === title);
    if (victims.length === 0) return;
    for (const t of victims) {
      api.termStop(t.id).catch(() => {});
    }
    setTerms((prev) => {
      const next = prev.filter((t) => t.title !== title);
      if (
        activeTermRef.current &&
        !next.some((t) => t.id === activeTermRef.current)
      ) {
        setActiveTerm(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  }, []);

  /** 执行"内嵌 cmd 操作"：关闭同名 tab 后新开一个命名 tab 再执行（每次只保留一个） */
  const termRunOp = useCallback(
    async (repo: string, command: string, title: string, afterMs?: number) => {
      closeTabsByTitle(title);
      const id = await termNewTab(repo, title);
      await api.termExec(id, command);
      if (afterMs) {
        await new Promise((r) => setTimeout(r, afterMs));
      }
    },
    [termNewTab, closeTabsByTitle],
  );

  /** 在当前 tab 回显一行提示（同名 tab 也先关掉，再新建） */
  const termEchoOp = useCallback(
    async (repo: string, title: string, text: string) => {
      closeTabsByTitle(title);
      const id = await termNewTab(repo, title);
      await api.termEcho(id, text);
    },
    [termNewTab, closeTabsByTitle],
  );

  const termRunInput = useCallback(async () => {
    const cmd = termCmd.trim();
    if (!cmd) return;
    setTermCmd("");
    const repo = selectedRef.current;
    try {
      let id = activeTermRef.current;
      const cur = termsRef.current.find((t) => t.id === id);
      if (!cur) {
        if (!repo) return;
        id = await termNewTab(repo.path);
      }
      await api.termExec(id!, cmd);
    } catch (e) {
      setError(String(e));
    }
  }, [termCmd, termNewTab]);

  const termCloseTab = useCallback((id: string) => {
    api.termStop(id).catch(() => {});
    setTerms((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeTermRef.current === id) {
        setActiveTerm(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  }, []);

  const termCloseAll = useCallback(() => {
    for (const t of termsRef.current) {
      api.termStop(t.id).catch(() => {});
    }
    setTerms([]);
    setActiveTerm(null);
    setTermVisible(false);
  }, []);

  // ---------- 提交记录详情 ----------

  const openCommit = useCallback(
    async (c: CommitInfo) => {
      const repo = selectedRef.current;
      if (!repo) return;
      setFilesLoading(true);
      try {
        const files = await api.commitFiles(repo.path, c.hash);
        setCommitDetail({ hash: c.hash, info: c, files });
      } catch (e) {
        setError(String(e));
        setCommitDetail({ hash: c.hash, info: c, files: [] });
      } finally {
        setFilesLoading(false);
      }
    },
    [],
  );

  // ---------- 仓库列表变化（拖拽/别名/分组 → 持久化） ----------

  const handleReposChange = useCallback(
    (rs: RepoConfig[]) => {
      setRepos(rs);
      if (!rs.some((r) => r.path === selected?.path)) {
        setSelected(rs[0] ?? null);
      }
      api.updateRepos(rs).catch((e) => setError(String(e)));
    },
    [selected],
  );

  // ---------- 仓库操作：拉取 / 提交 / 推送 / 切换分支 ----------

  const handleSwitchBranch = useCallback(
    async (repo?: RepoConfig) => {
      const r = repo ?? selectedRef.current;
      if (!r) return;
      try {
        const branches = await api.gitBranches(r.path);
        if (branches.length === 0) {
          setError("没有可切换的分支");
          return;
        }
        ask({
          kind: "select",
          title: `切换分支 · ${repoDisplayName(r)}`,
          hint: "选择要切换到的分支",
          items: branches.map((b) => ({
            id: b.name,
            label: b.name,
            hint: b.remote ? "远程分支" : "本地分支",
            current: b.current,
          })),
          onSelect: (name) => {
            api
              .gitCheckout(r.path, name)
              .then(async () => {
                setToast(`已切换到分支 ${name}`);
                try {
                  await termEchoOp(r.path, "切换分支", `[GitPilot] 已切换到分支 ${name}`);
                } catch {
                  /* 终端提示失败不影响切换 */
                }
                refresh(false);
              })
              .catch((e) => setError(String(e)));
          },
        });
      } catch (e) {
        setError(String(e));
      }
    },
    [ask, refresh, termEchoOp],
  );

  const handleRepoAction = useCallback(
    (action: RepoAction, repo: RepoConfig) => {
      const p = repo.path;
      if (action === "pull") {
        setBusy(true);
        termRunOp(p, "git pull", "拉取", 1500)
          .then(() => refresh(false))
          .catch((e) => setError(String(e)))
          .finally(() => setBusy(false));
      } else if (action === "push") {
        setBusy(true);
        termRunOp(p, "git push", "推送", 1500)
          .then(() => refresh(false))
          .catch((e) => setError(String(e)))
          .finally(() => setBusy(false));
      } else if (action === "commit") {
        ask({
          kind: "prompt",
          title: `提交 · ${repoDisplayName(repo)}`,
          label: "提交暂存区内容（可先在“更改”页用 ＋ 暂存文件）",
          placeholder: "提交信息",
          multiline: true,
          okText: "提交",
          onOk: (msg) => {
            api
              .gitCommit(p, msg)
              .then(async () => {
                setToast("提交成功");
                try {
                  await termEchoOp(p, "提交", `[GitPilot] 提交成功：${msg}`);
                } catch {
                  /* 终端提示失败不影响提交 */
                }
                refresh(false);
              })
              .catch((e) => setError(String(e)));
          },
        });
      } else if (action === "branch") {
        handleSwitchBranch(repo);
      }
    },
    [ask, handleSwitchBranch, refresh, termEchoOp, termRunOp],
  );

  // ---------- 更改页：每个文件的 git 操作 ----------

  const handleGitOp = useCallback(
    (op: "add" | "unstage" | "discard", fc: FileChange) => {
      const repo = selectedRef.current;
      if (!repo) return;
      const p = repo.path;
      const run = (fn: () => Promise<void>) =>
        fn()
          .then(() => refresh(true))
          .catch((e) => setError(String(e)));
      if (op === "add") {
        run(() => api.gitAdd(p, fc.path));
      } else if (op === "unstage") {
        run(() => api.gitUnstage(p, fc.path));
      } else {
        const untracked = fc.status === "?";
        ask({
          kind: "confirm",
          title: untracked ? "删除未跟踪文件" : "撤销更改",
          message: untracked
            ? `将删除未跟踪文件：${fc.path}\n此操作不可恢复，确定吗？`
            : `将丢弃文件 ${fc.path} 的工作区改动\n此操作不可恢复，确定吗？`,
          danger: true,
          okText: "撤销",
          onOk: () => run(() => api.gitDiscard(p, fc.path, untracked)),
        });
      }
    },
    [ask, refresh],
  );

  // ---------- 提交记录：回滚至此提交 ----------

  const handleResetCommit = useCallback(
    (hash: string, message: string) => {
      const repo = selectedRef.current;
      if (!repo) return;
      const p = repo.path;
      const doReset = (hard: boolean) =>
        api
          .gitResetCommit(p, hash, hard)
          .then(() => {
            setToast(hard ? "已硬回滚" : "已软回滚（改动保留在暂存区）");
            refresh(false);
          })
          .catch((e) => setError(String(e)));
      ask({
        kind: "select",
        title: "回滚至此提交",
        hint: `${message}\n选择回滚方式：`,
        items: [
          {
            id: "soft",
            label: "软回滚（保留改动）",
            hint: "HEAD 移到该提交，之后的改动保留",
          },
          {
            id: "hard",
            label: "硬回滚（丢弃改动）",
            hint: "丢弃之后的全部提交与改动，不可恢复",
          },
        ],
        onSelect: (mode) => {
          if (mode === "hard") {
            ask({
              kind: "confirm",
              title: "确认硬回滚",
              message: `将丢弃 "${message}" 之后的全部提交与工作区改动\n此操作不可恢复，确定继续吗？`,
              danger: true,
              okText: "硬回滚",
              onOk: () => doReset(true),
            });
          } else {
            doReset(false);
          }
        },
      });
    },
    [ask, refresh],
  );

  // ---------- 启动 tab：npm run 走内嵌终端 ----------

  const handleRunScript = useCallback(
    async (dir: string, script: string) => {
      const repo = selectedRef.current;
      if (!repo) return;
      try {
        const root = repo.path.replace(/[\\/]+$/, "");
        const target = dir.replace(/[\\/]+$/, "");
        const command =
          target.toLowerCase() === root.toLowerCase()
            ? `npm run ${script}`
            : `cd /d "${target}" && npm run ${script}`;
        await termRunOp(repo.path, command, `npm run ${script}`);
        setToast(`已在终端执行：npm run ${script}`);
      } catch (e) {
        setError(String(e));
      }
    },
    [termRunOp],
  );

  // ---------- 添加 / 选择 ----------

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

  const handleTabChange = useCallback((t: TabKey) => {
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
    const repo = selectedRef.current;
    if (repo) api.openCmd(repo.path).catch((e) => setError(String(e)));
  }, []);

  // ---------- 关于弹窗 ----------

  const openAbout = useCallback(() => {
    ask({
      kind: "about",
      title: "软件介绍",
      appName: APP_INFO.name,
      version: APP_INFO.version,
      date: APP_INFO.updateDate,
      features: [
        "多仓库管理：分组、拖拽排序、别名、右键快速操作",
        "工作区改动预览：单栏/分栏 diff、逐文件暂存/撤销",
        "提交记录：完整 hash、文件改动、回滚至此提交",
        "内嵌多终端：git 拉取/推送、npm 启动命令独立 tab 执行",
        "启动页：自动扫描 package.json 脚本一键运行",
        "三主题（深色/浅色/护眼）与 Ctrl+/- 界面缩放",
      ],
      links: [
        { label: "Git 仓库", url: "https://gitee.com/dusw/my-git" },
        { label: "下载地址", url: "https://gitee.com/dusw/my-git/releases" },
      ],
    });
  }, [ask]);

  // ---------- 当前仓库快捷操作（右上角按钮） ----------

  const actOnSelected = useCallback(
    (action: RepoAction) => {
      const repo = selectedRef.current;
      if (repo) handleRepoAction(action, repo);
    },
    [handleRepoAction],
  );

  return (
    <div className="app">
      <div className="body">
        <Sidebar
          repos={repos}
          changes={repoChanges}
          selectedPath={selectedPath}
          theme={theme}
          onThemeChange={setTheme}
          onSelect={handleSelect}
          onReposChange={handleReposChange}
          onError={setError}
          onAddRepo={handleAddRepo}
          onRefreshChanges={loadRepoChanges}
          onRepoAction={handleRepoAction}
          openMenu={openMenu}
          ask={ask}
        />
        <div className="main">
          {!selected ? (
            <div className="empty-state">
              <div className="empty-icon">⎇</div>
              <div className="empty-title">GitPilot · 本地 Git 工具</div>
              <div className="empty-desc">
                添加一个本地 Git 仓库，即可查看工作区改动、提交记录与 npm 启动命令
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
                onAbout={openAbout}
                onSwitchBranch={() => handleSwitchBranch(selected)}
                onPull={() => actOnSelected("pull")}
                onCommit={() => actOnSelected("commit")}
                onPush={() => actOnSelected("push")}
              />
              {error && (
                <div className="error-banner">
                  <span className="error-text">⚠ {error}</span>
                  <button className="icon-btn" onClick={() => setError(null)}>
                    ×
                  </button>
                </div>
              )}
              {toast && <div className="toast-banner">✓ {toast}</div>}
              <div className="content">
                {view.kind === "diff" ? (
                  <DiffView
                    repoPath={selected.path}
                    view={view}
                    status={status}
                    onBack={() => setView({ kind: "list" })}
                    onModeChange={(mode) => setView({ ...view, mode } as View)}
                    onError={setError}
                  />
                ) : tab === "changes" ? (
                  <ChangesView
                    repoPath={selected.path}
                    status={status}
                    onOpenFile={handleOpenFile}
                    onGitOp={handleGitOp}
                    onError={setError}
                    openMenu={openMenu}
                  />
                ) : tab === "log" ? (
                  <LogView
                    repoPath={selected.path}
                    logs={logs}
                    selected={commitDetail}
                    filesLoading={filesLoading}
                    onOpenCommit={openCommit}
                    onBackList={() => setCommitDetail(null)}
                    onOpenCommitDiff={handleOpenCommitDiff}
                    onResetCommit={handleResetCommit}
                    onError={setError}
                    openMenu={openMenu}
                  />
                ) : (
                  <StartTab
                    repoPath={selected.path}
                    onRunScript={handleRunScript}
                    onError={setError}
                    openMenu={openMenu}
                  />
                )}
              </div>
              <div className="term-panel">
                <div
                  className="term-head"
                  onClick={() => setTermVisible((v) => !v)}
                  title={termVisible ? "收起终端" : "展开终端"}
                >
                  <span className={`term-caret ${termVisible ? "" : "closed"}`}>▾</span>
                  <span className="term-title">终端</span>
                  <span className="term-repo">
                    {selected?.alias?.trim() ? selected.alias.trim() : selected?.name}
                  </span>
                  <div className="term-head-btns" onClick={(e) => e.stopPropagation()}>
                    <button
                      className="icon-btn"
                      title="新建终端会话"
                      onClick={() => {
                        const repo = selectedRef.current;
                        if (repo) {
                          termNewTab(repo.path).catch((e) => setError(String(e)));
                        }
                      }}
                    >
                      ＋
                    </button>
                    <button
                      className="icon-btn"
                      title="清空当前终端输出"
                      onClick={() =>
                        setTerms((prev) =>
                          prev.map((t) =>
                            t.id === activeTermRef.current ? { ...t, lines: [] } : t,
                          ),
                        )
                      }
                    >
                      ␡
                    </button>
                    <button
                      className="icon-btn"
                      title="关闭全部终端会话"
                      onClick={termCloseAll}
                    >
                      ×
                    </button>
                  </div>
                </div>
                {termVisible && (
                  <div className="term-body-row">
                    <div className="term-main">
                      <div className="term-body">
                        {activeLines.length === 0 && (
                          <div className="term-empty">
                            执行 git 拉取/推送/提交、npm 命令，或直接输入命令回车
                          </div>
                        )}
                        {activeLines.map((l, i) => (
                          <div key={i} className={`term-line ${l.is_err ? "err" : ""}`}>
                            {l.text}
                          </div>
                        ))}
                        <div ref={termBottomRef} />
                      </div>
                      <div className="term-input-row">
                        <span className="term-prompt">❯</span>
                        <input
                          className="term-input"
                          value={termCmd}
                          onChange={(e) => setTermCmd(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") termRunInput();
                          }}
                          placeholder="输入命令后回车执行（工作目录为仓库根目录）"
                          spellCheck={false}
                        />
                      </div>
                    </div>
                    <div className="term-tabs">
                      {terms.length === 0 && <div className="term-tabs-empty">无会话</div>}
                      {terms.map((t) => (
                        <div
                          key={t.id}
                          className={`term-tab ${t.id === activeTerm ? "active" : ""}`}
                          onClick={() => setActiveTerm(t.id)}
                          title={`${t.title} · ${t.repo}`}
                        >
                          <span className="term-tab-name">{t.title}</span>
                          <button
                            className="icon-btn term-tab-close"
                            title="关闭此终端"
                            onClick={(e) => {
                              e.stopPropagation();
                              termCloseTab(t.id);
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}
      {modal && <Modal modal={modal} onClose={() => setModal(null)} />}
    </div>
  );
}
