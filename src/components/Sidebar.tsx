import { useState } from "react";
import { api } from "../api";
import type { RepoConfig } from "../types";

interface Props {
  repos: RepoConfig[];
  selectedPath: string | null;
  onSelect: (path: string) => void;
  onReposChange: (repos: RepoConfig[]) => void;
  onError: (msg: string | null) => void;
  onAddRepo: () => void;
}

export default function Sidebar({
  repos,
  selectedPath,
  onSelect,
  onReposChange,
  onError,
  onAddRepo,
}: Props) {
  const [scanOpen, setScanOpen] = useState(false);
  const [scanDir, setScanDir] = useState("");
  const [scanResults, setScanResults] = useState<string[] | null>(null);
  const [scanBusy, setScanBusy] = useState(false);

  const doScan = async () => {
    const dir = scanDir.trim();
    if (!dir || scanBusy) return;
    setScanBusy(true);
    setScanResults(null);
    try {
      const found = await api.scanGitRepos(dir);
      setScanResults(found);
    } catch (e) {
      onError(String(e));
      setScanResults([]);
    } finally {
      setScanBusy(false);
    }
  };

  const addFound = async (path: string) => {
    try {
      const rs = await api.addRepo(path);
      onReposChange(rs);
      onSelect(path);
    } catch (e) {
      onError(String(e));
    }
  };

  const removeRepo = async (path: string) => {
    try {
      const rs = await api.removeRepo(path);
      onReposChange(rs);
    } catch (e) {
      onError(String(e));
    }
  };

  return (
    <div className="sidebar">
      <div className="sidebar-header">
        <span className="sidebar-title">仓库</span>
        <div className="sidebar-actions">
          <button className="icon-btn" title="添加 Git 仓库" onClick={onAddRepo}>
            ＋
          </button>
          <button
            className={`icon-btn ${scanOpen ? "active" : ""}`}
            title="扫描文件夹中的 Git 仓库"
            onClick={() => setScanOpen((v) => !v)}
          >
            扫
          </button>
        </div>
      </div>

      {scanOpen && (
        <div className="scan-panel">
          <div className="scan-input-row">
            <input
              value={scanDir}
              placeholder="上级文件夹路径"
              spellCheck={false}
              onChange={(e) => setScanDir(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") doScan();
              }}
            />
            <button className="btn small" onClick={doScan} disabled={scanBusy || !scanDir.trim()}>
              扫描
            </button>
          </div>
          {scanBusy && <div className="hint">扫描中…</div>}
          {!scanBusy && scanResults && scanResults.length === 0 && (
            <div className="hint">未找到 Git 仓库</div>
          )}
          {!scanBusy &&
            scanResults?.map((p) => (
              <div key={p} className="scan-item">
                <span className="scan-path" title={p}>
                  {p}
                </span>
                <button className="btn small" onClick={() => addFound(p)}>
                  添加
                </button>
              </div>
            ))}
        </div>
      )}

      <div className="repo-list">
        {repos.length === 0 && (
          <div className="hint repo-hint">
            还没有仓库
            <br />
            点击右上角“＋”添加
          </div>
        )}
        {repos.map((r) => (
          <div
            key={r.path}
            className={`repo-item ${r.path === selectedPath ? "selected" : ""}`}
            onClick={() => onSelect(r.path)}
          >
            <div className="repo-item-main">
              <div className="repo-name" title={r.name}>
                {r.name}
              </div>
              <div className="repo-path" title={r.path}>
                {r.path}
              </div>
            </div>
            <button
              className="icon-btn repo-remove"
              title="移除仓库"
              onClick={(e) => {
                e.stopPropagation();
                removeRepo(r.path);
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="sidebar-footer">GitPilot · 本地 Git 小工具 v0.1.0</div>
    </div>
  );
}
