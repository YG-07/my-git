import { memo, useCallback, useEffect, useRef, useState } from "react";
import { api, pickFolder, repoDisplayName, repoName } from "./api";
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
import LogView, { CommitDetailPane, type CommitDetail } from "./components/LogView";
import DiffView from "./components/DiffView";
import StartTab from "./components/StartTab";
import ContextMenu, { type MenuItem } from "./components/ContextMenu";
import Modal, { type ModalState } from "./components/Modal";
import { getCurrentWindow } from "@tauri-apps/api/window";

const TERM_MAX_LINES = 2000;
// 单次 flush 最多应用的终端行数：长时间暂停（如拖拽窗口）后分多拍补吐，避免一次性卡死
const TERM_FLUSH_MAX = 800;

// ============ 软件信息（"关于"弹窗使用；修改版本/日期只需改这里） ============
const APP_INFO = {
  name: "GitPilot",
  version: "0.3.0", // 与 src-tauri/Cargo.toml、tauri.conf.json 保持一致
  updateDate: "2026-10-30",
};

interface TermTab {
  id: string;
  repo: string;
  title: string;
  lines: TermLine[];
  /** 最近一次执行的命令（用于"重启"按钮重跑） */
  lastCmd?: string;
}

const FONT_MIN = 12;
const FONT_MAX = 20;
const FONT_STEP = 1;

/**
 * 清理终端输出以便正确显示中文 / 去除乱码：
 * 1. 去掉 ANSI 转义序列（如 gitee 打印的彩色横幅 `\x1b[01;33mGITEE.COM\x1b[0m`），
 *    否则裸转义码会直接显示成乱码；
 * 2. 把 git 的八进制转义路径（如 `\345\205\266`，即 UTF-8 字节的八进制写法）解码回中文。
 *    原因：终端是管道而非 TTY，git 默认 core.quotepath=true，会把非 ASCII 路径转成八进制。
 * 注意：仅对"反斜杠 + 三个八进制数字"做解码，避免误伤 Windows 路径里的普通反斜杠。
 */
function sanitizeTermText(text: string): string {
  let s = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI 序列（颜色/光标等）
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC 序列
    .replace(/\x1b[()][AB0]/g, "") // 字符集切换
    .replace(/\x1b[=>]/g, "")
    .replace(/\x1b/g, ""); // 兜底：残留裸 ESC

  const bytes: number[] = [];
  let i = 0;
  while (i < s.length) {
    let matched = false;
    if (
      s[i] === "\\" &&
      i + 3 < s.length &&
      s[i + 1] >= "0" && s[i + 1] <= "7" &&
      s[i + 2] >= "0" && s[i + 2] <= "7" &&
      s[i + 3] >= "0" && s[i + 3] <= "7"
    ) {
      const v = parseInt(s.slice(i + 1, i + 4), 8);
      // 仅解码非 ASCII 字节（>= 0x80，八进制 >= 0200）。git 只对非 ASCII 路径字节做八进制转义，
      // 这样可避免误伤 Windows 路径里"反斜杠 + 三位数字"（如 node_modules\123）这类正常输出。
      if (v >= 128) {
        bytes.push(v & 0xff);
        i += 4;
        matched = true;
      }
    }
    if (!matched) {
      const ch = s[i];
      const code = ch.codePointAt(0) ?? 0;
      if (code < 0x80) {
        bytes.push(code);
      } else {
        for (const b of new TextEncoder().encode(ch)) bytes.push(b);
      }
      i++;
    }
  }
  try {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  } catch {
    return s;
  }
}

/** 终端单行（memo：key 稳定时不会因父组件重渲染而重渲染整列 2000 行） */
const TermLineView = memo(function TermLineView({
  text,
  isErr,
}: {
  text: string;
  isErr: boolean;
}) {
  return <div className={`term-line ${isErr ? "err" : ""}`}>{text}</div>;
});

/** 左右分栏的拖拽分割线（宽度全局记忆：更改页与提交记录页共用同一宽度） */
function PaneSplitter({
  width,
  onWidth,
}: {
  width: number;
  onWidth: (w: number) => void;
}) {
  return (
    <div
      className="splitter"
      title="拖拽调整左侧列表宽度（全局记忆，更改页与提交记录页共用）"
      onMouseDown={(e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = width; // mousedown 时闭包捕获的即最新宽度
        let lastW = startW;
        document.body.classList.add("col-resizing");
        const onMove = (ev: MouseEvent) => {
          lastW = Math.min(560, Math.max(200, startW + (ev.clientX - startX)));
          onWidth(lastW);
        };
        const onUp = () => {
          document.body.classList.remove("col-resizing");
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          localStorage.setItem("gpChangesListWidth", String(lastW));
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      }}
    />
  );
}

export default function App() {
  const [repos, setRepos] = useState<RepoConfig[]>([]);
  const [repoChanges, setRepoChanges] = useState<Record<string, number>>({});
  // 每个仓库本地领先远程（未推送）的提交数
  const [repoUnpushed, setRepoUnpushed] = useState<Record<string, number>>({});
  // 每个仓库远程领先本地（未拉取）的提交数
  const [repoUnpulled, setRepoUnpulled] = useState<Record<string, number>>({});
  // 侧栏宽度（拖拽分割线调整，localStorage 记住）
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpSidebarWidth") ?? "272", 10);
    return Number.isFinite(v) ? Math.min(480, Math.max(180, v)) : 272;
  });
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  // 侧栏是否收起（Ctrl+B 切换，localStorage 记住）
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem("gpSidebarCollapsed") === "1",
  );
  useEffect(() => {
    localStorage.setItem("gpSidebarCollapsed", sidebarCollapsed ? "1" : "0");
  }, [sidebarCollapsed]);
  const [selected, setSelected] = useState<RepoConfig | null>(null);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [logs, setLogs] = useState<CommitInfo[]>([]);
  // 提交记录分支筛选：null = 默认当前分支；切换 tab 保留，切换仓库重置
  const [logRefs, setLogRefs] = useState<string[] | null>(null);
  const logRefsRef = useRef<string[] | null>(null);
  logRefsRef.current = logRefs;
  // 提交记录单次拉取条数（"加载更多"递增）
  const [logLimit, setLogLimit] = useState(100);
  const logLimitRef = useRef(100);
  logLimitRef.current = logLimit;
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
  // 终端右侧标签栏宽度（拖拽分割线调整，localStorage 全局记住）
  const [termTabsWidth, setTermTabsWidth] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpTermTabsWidth") ?? "118", 10);
    return Number.isFinite(v) ? Math.min(320, Math.max(80, v)) : 118;
  });
  const termTabsWidthRef = useRef(termTabsWidth);
  termTabsWidthRef.current = termTabsWidth;
  // 终端面板高度（拖拽分割线调整，localStorage 全局记住）
  const [termHeight, setTermHeight] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpTermHeight") ?? "240", 10);
    return Number.isFinite(v) ? Math.min(600, Math.max(120, v)) : 240;
  });
  const termHeightRef = useRef(termHeight);
  termHeightRef.current = termHeight;
  // 终端是否铺满右侧主区域
  const [termMaximized, setTermMaximized] = useState(false);
  // 界面字号（Ctrl + / - 微调，阈值 12px ~ 20px，步进 1px）
  const [fontSize, setFontSize] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpFontSize") ?? "14", 10);
    return Number.isFinite(v) && v >= FONT_MIN && v <= FONT_MAX ? v : 14;
  });
  const selectedPath = selected?.path ?? null;
  const selectedRef = useRef<RepoConfig | null>(null);
  selectedRef.current = selected;
  /** 侧栏根元素 ref：用于判断系统文件拖拽是否落在侧栏区域 */
  const sidebarRef = useRef<HTMLDivElement>(null);
  /** 从资源管理器拖文件夹到侧栏时的高亮态 */
  const [externalDragOver, setExternalDragOver] = useState(false);
  // 更改页/提交记录页固定左右分栏：左侧列表宽度（拖拽分割线调整，localStorage 全局记住，两页共用）
  const [changesListWidth, setChangesListWidth] = useState<number>(() => {
    const v = parseInt(localStorage.getItem("gpChangesListWidth") ?? "280", 10);
    return Number.isFinite(v) ? Math.min(560, Math.max(200, v)) : 280;
  });
  const termsRef = useRef(terms);
  termsRef.current = terms;
  const activeTermRef = useRef(activeTerm);
  activeTermRef.current = activeTerm;
  const reposRef = useRef(repos);
  reposRef.current = repos;

  // 终端输出合并缓冲相关（避免高频输出逐条触发 setState 拖垮主线程）
  const termBufRef = useRef<Record<string, TermLine[]>>({});
  const termFlushRef = useRef<number | null>(null);
  const termSeqRef = useRef(0);
  // 供外部（如拖拽结束恢复时）主动排一次终端输出冲刷
  const termScheduleRef = useRef<() => void>(() => {});

  // 拖拽/缩放窗口期间暂停后台任务（原生钩子通过 window-drag 事件通知）。
  // 原生标题栏拖拽时 Windows 进入模态移动循环，若主线程持续被终端输出刷新 /
  // 仓库轮询占满，窗口移动就会明显卡顿。
  const dragPauseRef = useRef(false);
  // 连续多少个轮询周期仍处于暂停态（看门狗计数，防原生结束事件异常丢失）
  const dragStuckRef = useRef(0);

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

  // Ctrl/Cmd + +/- 微调字号，Ctrl/Cmd + 0 重置；
  // Ctrl/Cmd + B 收起/展开仓库栏，Ctrl/Cmd + ` 展开/收起终端
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      // 输入框/编辑区内不劫持快捷键（终端输入、别名输入等）
      const t = e.target as HTMLElement | null;
      const inTextField =
        !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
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
      } else if (!inTextField && (k === "b" || k === "B")) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (!inTextField && k === "`") {
        e.preventDefault();
        setTermVisible((v) => !v);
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

  // ---------- 拖拽/缩放窗口期间暂停后台任务 ----------
  // Rust 侧子类化钩子在原生拖拽/缩放开始、结束时发出 window-drag 事件；
  // 暂停期间终端输出只进缓冲区不渲染，仓库轮询也跳过，把主线程让给窗口移动。
  const resumeBackground = useCallback(() => {
    dragPauseRef.current = false;
    dragStuckRef.current = 0;
    // 恢复后立刻冲刷拖拽期间积压的终端输出
    termScheduleRef.current();
  }, []);

  const pauseBackground = useCallback(() => {
    dragPauseRef.current = true;
  }, []);

  // 监听原生拖拽/缩放事件；另用 onMoved 兜底——原生拖拽结束后 tao 会补发一批
  // Moved 事件（拖拽中被模态循环阻塞、结束后才派发），此时也确保恢复暂停态。
  useEffect(() => {
    let unlistenDrag: (() => void) | undefined;
    let unlistenMoved: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<boolean>("window-drag", (e) => {
          if (e.payload) pauseBackground();
          else resumeBackground();
        }),
      )
      .then((f) => {
        unlistenDrag = f;
      })
      .catch(() => {
        /* 事件系统不可用时静默 */
      });
    getCurrentWindow()
      .onMoved(() => resumeBackground())
      .then((f) => {
        unlistenMoved = f;
      })
      .catch(() => {
        /* 窗口事件不可用时静默 */
      });
    return () => {
      unlistenDrag?.();
      unlistenMoved?.();
    };
  }, [pauseBackground, resumeBackground]);

  // 监听终端输出事件（按会话 id 分发）
  // 高频输出（如 npm run dev）若每条都 setState 会每秒触发上百次整树重渲染，拖垮主线程（连拖拽窗口都卡）。
  // 这里先把每一行攒进缓冲区并只清洗一次，再用 ~30ms 节流统一刷一次 state。
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    const flush = () => {
      termFlushRef.current = null;
      // 拖拽/缩放窗口期间暂停渲染：只攒缓冲不冲刷，恢复时由 termScheduleRef 统一排程
      if (dragPauseRef.current) return;
      const buf = termBufRef.current;
      termBufRef.current = {};
      const has = Object.keys(buf).length > 0;
      if (!has) return;
      // 单次最多应用 TERM_FLUSH_MAX 行，超出部分留到下一拍：避免长时间暂停后
      // （如拖着窗口跑了几十秒 npm 输出）一次性补吐把主线程卡死
      const leftover: Record<string, TermLine[]> = {};
      for (const id of Object.keys(buf)) {
        const add = buf[id];
        if (add.length > TERM_FLUSH_MAX) {
          leftover[id] = add.slice(TERM_FLUSH_MAX);
          buf[id] = add.slice(0, TERM_FLUSH_MAX);
        }
      }
      setTerms((prev) =>
        prev.map((t) => {
          const add = buf[t.id];
          if (!add || add.length === 0) return t;
          return { ...t, lines: [...t.lines, ...add].slice(-TERM_MAX_LINES) };
        }),
      );
      if (Object.keys(leftover).length > 0) {
        // 剩余行接在既有缓冲前面，保证时间顺序
        for (const id of Object.keys(leftover)) {
          termBufRef.current[id] = [
            ...leftover[id],
            ...(termBufRef.current[id] ?? []),
          ];
        }
        schedule();
      }
    };
    const schedule = () => {
      if (termFlushRef.current != null) return;
      if (dragPauseRef.current) return; // 暂停期间不排程，恢复时统一冲刷
      termFlushRef.current = window.setTimeout(flush, 30);
    };
    termScheduleRef.current = schedule;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        // Rust 侧按 ~16ms 窗口合并输出，事件负载为 TermLine[]（批量）。
        // 兼容单条旧负载，双格式都能正常解析。
        listen<TermLine[] | TermLine>("term-output", (e) => {
          if (!mounted) return;
          const batch = Array.isArray(e.payload) ? e.payload : [e.payload];
          for (const raw of batch) {
            const line: TermLine = {
              ...raw,
              text: sanitizeTermText(raw.text),
              seq: termSeqRef.current++,
            };
            (termBufRef.current[raw.id] ??= []).push(line);
          }
          schedule();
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
      if (termFlushRef.current != null) {
        clearTimeout(termFlushRef.current);
        termFlushRef.current = null;
      }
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

  // 侧栏每个仓库"本地领先远程"的提交数（仓库列表变化时刷新）
  const loadRepoUnpushed = useCallback(async () => {
    const rs = reposRef.current;
    const entries = await Promise.all(
      rs.map(async (r) => {
        try {
          return [r.path, await api.repoUnpushedCount(r.path)] as const;
        } catch {
          return [r.path, 0] as const;
        }
      }),
    );
    setRepoUnpushed(Object.fromEntries(entries));
  }, []);

  // 侧栏每个仓库"远程领先本地"的提交数（仓库列表变化时刷新）
  const loadRepoUnpulled = useCallback(async () => {
    const rs = reposRef.current;
    const entries = await Promise.all(
      rs.map(async (r) => {
        try {
          return [r.path, await api.repoUnpulledCount(r.path)] as const;
        } catch {
          return [r.path, 0] as const;
        }
      }),
    );
    setRepoUnpulled(Object.fromEntries(entries));
  }, []);

  // 侧栏计数（更改数 + 未推送数 + 未拉取数）统一刷新入口
  const refreshSidebarCounts = useCallback(async () => {
    await Promise.all([loadRepoChanges(), loadRepoUnpushed(), loadRepoUnpulled()]);
  }, [loadRepoChanges, loadRepoUnpushed, loadRepoUnpulled]);

  // 改动数自动刷新：进入软件先刷一次；窗口聚焦时每 30 秒刷新，失焦（后台/托盘）暂停
  useEffect(() => {
    let mounted = true;
    let timer: number | undefined;
    let unlisten: (() => void) | undefined;

    const refreshNow = () => {
      // 拖拽/缩放窗口期间暂停刷新，把主线程让给窗口移动
      if (mounted && !dragPauseRef.current) refreshSidebarCounts();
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
  }, [refreshSidebarCounts]);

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
        const refs = logRefsRef.current;
        const limit = logLimitRef.current;
        // null / [] = 仅显示当前分支；列表 = 指定分支
        const l =
          refs && refs.length > 0
            ? await api.gitLogRefs(repo.path, refs, limit)
            : await api.gitLog(repo.path, limit);
        setLogs(l);
      } catch {
        // 无提交、筛选分支失效等场景不阻塞
      } finally {
        if (!silent) setBusy(false);
      }
    },
    [],
  );

  // 刷新选中仓库：状态 + 提交记录 + 侧栏（更改数 + 未推送数 + 未拉取数）统一刷新入口
  const refreshAll = useCallback(
    async (silent = false) => {
      await refresh(silent);
      await refreshSidebarCounts();
    },
    [refresh, refreshSidebarCounts],
  );

  // 首次打开（挂载后仓库选中就绪）时执行一次可见刷新
  const firstOpenRef = useRef(true);

  // 选中仓库变化时加载（重置提交详情与分支筛选）
  useEffect(() => {
    setLogRefs(null);
    setLogLimit(100);
    if (!selected) {
      setStatus(null);
      setLogs([]);
      setView({ kind: "list" });
      return;
    }
    setCommitDetail(null);
    setFilesLoading(false);
    setView({ kind: "list" });
    if (firstOpenRef.current) {
      // 刚打开系统后立刻刷新仓库状态（选中仓库状态 + 侧栏计数），并显示加载状态
      firstOpenRef.current = false;
      refreshAll(false);
    } else {
      refresh(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPath]);

  // "加载更多"改变拉取条数时重新拉取（跳过首次挂载的重复刷新）
  const logLimitFirst = useRef(true);
  useEffect(() => {
    if (logLimitFirst.current) {
      logLimitFirst.current = false;
      return;
    }
    if (selected) refresh(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logLimit]);

  // 定时轮询（窗口可见时每 5 秒刷新一次；上次请求未完成时跳过，防止堆积）
  const pollingRef = useRef(false);
  useEffect(() => {
    if (!selected) return;
    const id = window.setInterval(async () => {
      if (pollingRef.current || document.hidden) return;
      // 拖拽/缩放窗口期间暂停轮询：轮询会拉取仓库状态与提交记录并触发整树重渲染，
      // 与窗口移动叠加时卡顿非常明显
      if (dragPauseRef.current) {
        // 看门狗：原生结束事件理论上必达，但若异常丢失，最多 60 秒强制恢复，
        // 避免后台任务被无限期暂停
        dragStuckRef.current += 1;
        if (dragStuckRef.current >= 12) resumeBackground();
        return;
      }
      dragStuckRef.current = 0;
      pollingRef.current = true;
      try {
        await refresh(true);
      } finally {
        pollingRef.current = false;
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [selected, refresh, resumeBackground]);

  // Ctrl/Cmd + R 手动刷新
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
        e.preventDefault();
        refreshAll(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [refreshAll]);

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

  /** 执行"内嵌 cmd 操作"：关闭同名 tab 后新开一个命名 tab 再执行（每次只保留一个）。
   *  title 追加文件夹名，使同一命令在不同文件夹下各自生成独立终端（避免误关/误并） */
  const termRunOp = useCallback(
    async (
      repo: string,
      command: string,
      title: string,
      afterMs?: number,
      folder?: string,
    ) => {
      const fullTitle = `${title} · ${folder ?? repoName(repo)}`;
      closeTabsByTitle(fullTitle);
      const id = await termNewTab(repo, fullTitle);
      await api.termExec(id, command);
      setTerms((prev) => prev.map((t) => (t.id === id ? { ...t, lastCmd: command } : t)));
      if (afterMs) {
        await new Promise((r) => setTimeout(r, afterMs));
      }
    },
    [termNewTab, closeTabsByTitle],
  );

  /** 在当前 tab 回显一行提示（同名 tab 也先关掉，再新建） */
  const termEchoOp = useCallback(
    async (repo: string, title: string, text: string, folder?: string) => {
      const fullTitle = `${title} · ${folder ?? repoName(repo)}`;
      closeTabsByTitle(fullTitle);
      const id = await termNewTab(repo, fullTitle);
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
      setTerms((prev) => prev.map((t) => (t.id === id! ? { ...t, lastCmd: cmd } : t)));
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

  /** 重新运行某终端最近一次执行的命令：关掉旧会话（连同其进程树，避免 npm/node 残留），
   *  再开同名新会话重跑，确保即使上一条命令（如 npm run dev）仍在运行也能可靠重新执行。无命令时给出提示。 */
  const termRestart = useCallback(
    (id: string) => {
      const t = termsRef.current.find((x) => x.id === id);
      if (!t || !t.lastCmd) {
        setToast("该终端还没有可重跑的命令，请先运行一条命令");
        return;
      }
      const cmd = t.lastCmd;
      const { repo, title } = t;
      delete termBufRef.current[id];
      termCloseTab(id);
      termNewTab(repo, title)
        .then((newId) => {
          delete termBufRef.current[newId];
          return api
            .termExec(newId, cmd)
            .then(() =>
              setTerms((prev) =>
                prev.map((x) => (x.id === newId ? { ...x, lastCmd: cmd } : x)),
              ),
            );
        })
        .catch((e) => setToast(`重跑失败：${String(e)}`));
    },
    [termCloseTab, termNewTab],
  );

  // ---------- 提交记录详情 ----------

  const openCommit = useCallback(
    async (c: CommitInfo) => {
      const repo = selectedRef.current;
      if (!repo) return;
      // 左列常驻：点选其他提交时先收起右栏可能开着的旧 diff，避免新旧混淆
      setView({ kind: "list" });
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
                // 切换分支会改变工作区状态与上游，侧栏三个计数同步刷新
                refreshAll(false);
              })
              .catch((e) => setError(String(e)));
          },
        });
      } catch (e) {
        setError(String(e));
      }
    },
    [ask, refreshAll, termEchoOp],
  );

  const handleRepoAction = useCallback(
    (action: RepoAction, repo: RepoConfig) => {
      const p = repo.path;
      if (action === "pull") {
        setBusy(true);
        termRunOp(p, "git pull", "拉取", 1500)
          .then(() => refreshAll(false))
          .catch((e) => setError(String(e)))
          .finally(() => setBusy(false));
      } else if (action === "push") {
        setBusy(true);
        termRunOp(p, "git push", "推送", 1500)
          .then(() => refreshAll(false))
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
                refreshAll(false);
              })
              .catch((e) => setError(String(e)));
          },
        });
      } else if (action === "branch") {
        handleSwitchBranch(repo);
      }
    },
    [ask, handleSwitchBranch, refresh, refreshAll, termEchoOp, termRunOp],
  );

  // ---------- 更改页：每个文件的 git 操作 ----------

  const handleGitOp = useCallback(
    (op: "add" | "unstage" | "discard", fc: FileChange) => {
      const repo = selectedRef.current;
      if (!repo) return;
      const p = repo.path;
      const run = (fn: () => Promise<void>) =>
        fn()
          .then(() => refreshAll(true))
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
    [ask, refreshAll],
  );

  // ---------- 更改页：分组批量操作（一键暂存/取消暂存全部、撤销整组改动） ----------

  const handleGroupAction = useCallback(
    (
      area: "staged" | "unstaged" | "untracked",
      action: "add_all" | "unstage_all" | "discard_all" | "clean_all",
    ) => {
      const repo = selectedRef.current;
      if (!repo) return;
      const p = repo.path;
      if (action === "add_all") {
        api.gitAddAll(p).then(() => refreshAll(true)).catch((e) => setError(String(e)));
      } else if (action === "unstage_all") {
        api.gitUnstageAll(p).then(() => refreshAll(true)).catch((e) => setError(String(e)));
      } else if (action === "clean_all") {
        ask({
          kind: "confirm",
          title: "删除未跟踪文件",
          message:
            "将删除所有未跟踪的文件和目录（git clean -fd），此操作不可恢复，确定吗？",
          danger: true,
          okText: "全部删除",
          onOk: () =>
            api.gitCleanAll(p).then(() => refreshAll(true)).catch((e) => setError(String(e))),
        });
      } else {
        const msg =
          area === "staged"
            ? "将丢弃暂存区的全部改动（恢复到上次提交状态），此操作不可恢复，确定吗？"
            : "将丢弃工作区的全部改动，此操作不可恢复，确定吗？";
        ask({
          kind: "confirm",
          title: "撤销改动",
          message: msg,
          danger: true,
          okText: "撤销",
          onOk: () =>
            api.gitDiscardAll(p, area).then(() => refreshAll(true)).catch((e) => setError(String(e))),
        });
      }
    },
    [ask, refreshAll],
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
            // 回滚会改变工作区改动与领先/落后提交数，侧栏三个计数同步刷新
            refreshAll(false);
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
    [ask, refreshAll],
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
        await termRunOp(repo.path, command, `npm run ${script}`, undefined, repoName(dir));
        setToast(`已在终端执行：npm run ${script}`);
      } catch (e) {
        setError(String(e));
      }
    },
    [termRunOp],
  );

  // ---------- 添加 / 选择 ----------

  /** 添加一个仓库路径并选中（"＋"按钮选目录与拖拽释放共用） */
  const addRepoByPath = useCallback(async (dir: string): Promise<void> => {
    const rs = await api.addRepo(dir);
    setRepos(rs);
    const r = rs.find((x) => x.path === dir) ?? rs[rs.length - 1];
    if (r) {
      setSelected(r);
      setView({ kind: "list" });
    }
  }, []);

  const handleAddRepo = useCallback(async () => {
    try {
      const dir = await pickFolder();
      if (!dir) return;
      await addRepoByPath(dir);
    } catch (e) {
      setError(String(e));
    }
  }, [addRepoByPath]);

  // ---------- 从资源管理器拖拽文件夹到侧栏直接添加仓库 ----------
  // Tauri 窗口级 drag-drop 事件：position 为物理像素，相对 webview 左上角；
  // 除以 devicePixelRatio 换算成 CSS 坐标后与侧栏 DOM 矩形比较，落在侧栏内才接收。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onDragDropEvent(async (event) => {
        const p = event.payload;
        if (p.type === "leave") {
          setExternalDragOver(false);
          return;
        }
        const dpr = window.devicePixelRatio || 1;
        const cssX = p.position.x / dpr;
        const cssY = p.position.y / dpr;
        const rect = sidebarRef.current?.getBoundingClientRect();
        const overSidebar =
          !!rect &&
          cssX >= rect.left &&
          cssX <= rect.right &&
          cssY >= rect.top &&
          cssY <= rect.bottom;

        if (p.type === "enter" || p.type === "over") {
          setExternalDragOver(overSidebar);
          return;
        }
        // drop
        setExternalDragOver(false);
        if (!overSidebar) return;
        const paths = p.paths;
        let added = 0;
        const errors: string[] = [];
        for (const dir of paths) {
          try {
            await addRepoByPath(dir);
            added++;
          } catch (e) {
            errors.push(`${repoName(dir)}: ${String(e)}`);
          }
        }
        if (added > 0) {
          setToast(`已添加 ${added} 个仓库`);
          refreshSidebarCounts();
        }
        if (errors.length > 0) {
          setError(errors.join("；"));
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* 事件不可用时静默 */
      });
    return () => unlisten?.();
  }, [addRepoByPath, refreshSidebarCounts]);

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

  // ---------- 更改页：保存编辑器中的文件（DiffView 编辑模式调用） ----------

  const handleSaveFileContent = useCallback(
    async (file: string, content: string, hadCRLF: boolean) => {
      const repo = selectedRef.current;
      if (!repo) return;
      // textarea 会把 CRLF 归一成 LF，保存时按原文件行尾还原，避免整文件 diff 噪音
      const out = hadCRLF ? content.replace(/\r?\n/g, "\r\n") : content;
      await api.saveFile(repo.path, file, out);
      setToast(`已保存 ${file}`);
      await refreshAll(true);
    },
    [refreshAll],
  );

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
        "提交记录支持按分支筛选（默认当前分支、弹窗延迟生效、单元格不误跳）",
        "侧栏分支标识只显示筛选生效分支，未同步数徽标更清晰",
        "侧栏可拖拽分割线，自由调整仓库列表宽度",
        "终端中文显示优化，修复乱码",
        "同命令不同文件夹自动生成独立终端（按文件夹名区分）",
        "终端标签栏可拖拽分割线，宽度全局记忆",
        "托盘右键菜单稳定显示，护眼主题未同步数改灰",
        "启动后自动刷新选中仓库状态与侧栏计数（可见加载态）",
        "工作区改动支持整组批量操作：一键暂存全部 / 取消暂存全部 / 撤销整组改动",
        "工作区改动扁平化：未跟踪文件夹展开为具体文件，逐个预览 / 暂存 / 撤销",
        "终端面板支持垂直拖拽调整高度、最大化、重启会话",
        "关闭终端标签或退出应用时清理整棵进程树，避免 npm、node 等子进程残留",
        "控制台字体改用 JetBrains Mono 优先",
        "终端输出合并缓冲渲染，npm 等高频输出不再拖垮主线程（切换标签、切换仓库更顺滑）",
        "重新执行命令改为关闭旧会话后重开同名会话，运行中的命令也能可靠重跑",
        "拖拽/缩放窗口期间自动暂停后台任务（终端输出渲染、仓库轮询），窗口移动更顺滑",
        "终端输出恢复后分拍补吐，长时间暂停也不会一次性卡死",
        "修复关闭终端卡死：全部命令异步化，git 调用与进程等待不再阻塞界面（窗口可拖拽、按钮可点击）",
        "终端进程树清理改用 Windows Job Object，关闭会话瞬间杀光 cmd 及 npm/node 子进程，无残留",
        "终端输出批量推送（16ms 合并）+ git 命令并发上限，高频输出与多仓库轮询更顺滑",
        "修复启动命令输出半截：后台定时冲刷缓冲，dev server 静默后残留输出不再卡住；中文跨包拼接消除乱码",
        "更改页固定左右分栏：文件列表居左（分割线宽度全局记忆）、差异预览居右，点文件直接预览无需返回",
        "差异预览支持 VS Code 式编辑：左侧旧版本（HEAD）只读对照，右侧新版本可直接编辑，红绿标注差异行",
        "编辑/取消/保存按钮在「单栏|分栏」切换左边；单栏时点编辑自动切到分栏并进入编辑；Ctrl+S 保存、Esc 取消",
        "快捷键：Ctrl+B 收起/展开仓库栏，Ctrl+` 展开/收起终端",
        "侧栏仓库项新增未拉取数徽标（远程领先本地），三徽标三色区分；回滚/切换分支后侧栏计数即时刷新",
        "提交记录改进：列表保持铺满的提交表格，点开一条提交才进入「文件列表 + 差异预览」左右分栏（与更改页同构），仅预览、无编辑逻辑",
        "支持从系统资源管理器直接拖拽文件夹到左侧仓库栏，松手即批量添加为 Git 仓库（非 Git 目录自动提示）",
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

  // 以下回调用于稳定传给 memo 化的内容组件，避免终端高频刷新时级联重渲染
  const onDiffBack = useCallback(() => setView({ kind: "list" }), [setView]);
  const onDiffModeChange = useCallback(
    (mode: "worktree" | "staged") => setView({ ...view, mode } as View),
    [view, setView],
  );
  const onLogLoadMore = useCallback(
    () => setLogLimit((l) => Math.min(1000, l + 100)),
    [setLogLimit],
  );

  return (
    <div className="app">
      <div className="body">
        {!sidebarCollapsed && (
          <>
            <Sidebar
              ref={sidebarRef}
              externalDragOver={externalDragOver}
              repos={repos}
              changes={repoChanges}
              unpushed={repoUnpushed}
              unpulled={repoUnpulled}
              width={sidebarWidth}
              selectedPath={selectedPath}
              theme={theme}
              onThemeChange={setTheme}
              onSelect={handleSelect}
              onReposChange={handleReposChange}
              onError={setError}
              onAddRepo={handleAddRepo}
              onRefreshChanges={refreshSidebarCounts}
              onRepoAction={handleRepoAction}
              openMenu={openMenu}
              ask={ask}
            />
            <div
              className="splitter"
              title="拖拽调整侧栏宽度"
              onMouseDown={(e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startW = sidebarWidthRef.current;
                document.body.classList.add("col-resizing");
                const onMove = (ev: MouseEvent) => {
                  const next = Math.min(
                    480,
                    Math.max(180, startW + (ev.clientX - startX)),
                  );
                  setSidebarWidth(next);
                };
                const onUp = () => {
                  document.body.classList.remove("col-resizing");
                  window.removeEventListener("mousemove", onMove);
                  window.removeEventListener("mouseup", onUp);
                  localStorage.setItem("gpSidebarWidth", String(sidebarWidthRef.current));
                };
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
              }}
            />
          </>
        )}
        {sidebarCollapsed && (
          <button
            className="sidebar-expand-tab"
            title="展开仓库栏（Ctrl+B）"
            onClick={() => setSidebarCollapsed(false)}
          >
            »
          </button>
        )}
        <div className={`main ${termMaximized ? "term-fill" : ""}`}>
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
                onRefresh={() => refreshAll(false)}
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
                {tab === "changes" ? (
                  <div className="changes-split">
                    <div
                      className="changes-split-list"
                      style={{ width: changesListWidth }}
                    >
                      <ChangesView
                        repoPath={selected.path}
                        status={status}
                        selectedFile={view.kind === "diff" ? view.file : null}
                        onOpenFile={handleOpenFile}
                        onGitOp={handleGitOp}
                        onGroupAction={handleGroupAction}
                        onError={setError}
                        openMenu={openMenu}
                      />
                    </div>
                    <PaneSplitter
                      width={changesListWidth}
                      onWidth={setChangesListWidth}
                    />
                    <div className="changes-split-main">
                      {view.kind === "diff" ? (
                        <DiffView
                          repoPath={selected.path}
                          view={view}
                          status={status}
                          onBack={onDiffBack}
                          onModeChange={onDiffModeChange}
                          onError={setError}
                          hideBack
                          editable
                          onSaveFile={handleSaveFileContent}
                          ask={ask}
                        />
                      ) : (
                        <div className="center-hint">
                          <div className="big-hint">⇄</div>
                          在左侧选择文件，在此预览差异
                        </div>
                      )}
                    </div>
                  </div>
                ) : tab === "log" ? (
                  commitDetail ? (
                    <div className="changes-split">
                      <div
                        className="changes-split-list"
                        style={{ width: changesListWidth }}
                      >
                        <CommitDetailPane
                          repoPath={selected.path}
                          detail={commitDetail}
                          filesLoading={filesLoading}
                          selectedFile={view.kind === "diff" ? view.file : null}
                          onOpenCommitDiff={handleOpenCommitDiff}
                          onBack={() => setCommitDetail(null)}
                          onError={setError}
                          openMenu={openMenu}
                        />
                      </div>
                      <PaneSplitter
                        width={changesListWidth}
                        onWidth={setChangesListWidth}
                      />
                      <div className="changes-split-main">
                        {view.kind === "diff" ? (
                          <DiffView
                            repoPath={selected.path}
                            view={view}
                            status={status}
                            onBack={onDiffBack}
                            onModeChange={onDiffModeChange}
                            onError={setError}
                            hideBack
                            statusOverride={
                              view.mode === "commit" &&
                              commitDetail &&
                              view.commitHash === commitDetail.hash
                                ? commitDetail.files.find(
                                    (f) => f.path === view.file,
                                  )?.status
                                : undefined
                            }
                          />
                        ) : (
                          <div className="center-hint">
                            <div className="big-hint">⇄</div>
                            在左侧选择文件，在此预览改动
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <LogView
                      repoPath={selected.path}
                      logs={logs}
                      logRefs={logRefs}
                      onLogRefsChange={setLogRefs}
                      currentBranch={status?.branch ?? ""}
                      logLimit={logLimit}
                      onLoadMore={onLogLoadMore}
                      onOpenCommit={openCommit}
                      onResetCommit={handleResetCommit}
                      onError={setError}
                      onToast={setToast}
                      openMenu={openMenu}
                    />
                  )
                ) : (
                  <StartTab
                    repoPath={selected.path}
                    onRunScript={handleRunScript}
                    onError={setError}
                    openMenu={openMenu}
                    ask={ask}
                  />
                )}
              </div>
              <div
                className="term-panel"
                style={termVisible && !termMaximized ? { height: termHeight } : undefined}
              >
                {termVisible && !termMaximized && (
                  <div
                    className="term-resizer"
                    title="拖拽调整终端高度"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      const startY = e.clientY;
                      const startH = termHeightRef.current;
                      document.body.classList.add("row-resizing");
                      const onMove = (ev: MouseEvent) => {
                        const next = Math.min(
                          600,
                          Math.max(120, startH + (startY - ev.clientY)),
                        );
                        setTermHeight(next);
                      };
                      const onUp = () => {
                        document.body.classList.remove("row-resizing");
                        window.removeEventListener("mousemove", onMove);
                        window.removeEventListener("mouseup", onUp);
                        localStorage.setItem("gpTermHeight", String(termHeightRef.current));
                      };
                      window.addEventListener("mousemove", onMove);
                      window.addEventListener("mouseup", onUp);
                    }}
                  />
                )}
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
                      title={termMaximized ? "还原终端高度" : "铺满终端（上下拖动可调整高度）"}
                      onClick={() => setTermMaximized((v) => !v)}
                    >
                      ⇕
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
                        {activeLines.map((l) => (
                          <TermLineView
                            key={l.seq ?? l.id + l.text}
                            text={l.text}
                            isErr={l.is_err}
                          />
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
                    <div
                      className="splitter"
                      title="拖拽调整终端标签栏宽度"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        const startX = e.clientX;
                        const startW = termTabsWidthRef.current;
                        document.body.classList.add("col-resizing");
                        const onMove = (ev: MouseEvent) => {
                          // 标签栏在右侧，向左拖→变宽
                          const next = Math.min(
                            320,
                            Math.max(80, startW + (startX - ev.clientX)),
                          );
                          setTermTabsWidth(next);
                        };
                        const onUp = () => {
                          document.body.classList.remove("col-resizing");
                          window.removeEventListener("mousemove", onMove);
                          window.removeEventListener("mouseup", onUp);
                          localStorage.setItem(
                            "gpTermTabsWidth",
                            String(termTabsWidthRef.current),
                          );
                        };
                        window.addEventListener("mousemove", onMove);
                        window.addEventListener("mouseup", onUp);
                      }}
                    />
                    <div className="term-tabs" style={{ width: termTabsWidth }}>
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
                            className="icon-btn term-tab-restart"
                            title="重新运行最新命令"
                            onClick={(e) => {
                              e.stopPropagation();
                              termRestart(t.id);
                            }}
                          >
                            ⟳
                          </button>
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
