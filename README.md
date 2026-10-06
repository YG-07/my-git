# GitPilot · 本地 Git 桌面小工具

基于 **Tauri v2（Rust + React + TypeScript）** 构建的轻量本地 Git 工具，参考 VS Code 的源代码管理界面。只做**本地** Git 操作，无提交、无推送等远程功能。

## 功能

- **多仓库管理**：添加 / 移除任意本地 Git 仓库文件夹（支持原生目录选择器，也可扫描指定文件夹批量发现仓库），列表持久化保存
- **工作区改动**：实时（5 秒轮询）展示各仓库的分支、改动文件数、+/- 行数统计；改动按「未合并 / 暂存区 / 工作区 / 未跟踪」分组，状态徽标与 VS Code 一致（M 修改 / A 新增 / D 删除 / R 重命名 / U 冲突 / ? 未跟踪）
- **Diff 预览**：点击任意改动文件查看逐行 Diff（行号 + 增删着色 + hunk 高亮）；同时存在暂存区与工作区改动时可切换；未跟踪文件直接预览内容；支持二进制检测与 2MB 大文件保护
- **提交记录**：查看最近 100 条提交（哈希 / 作者 / 时间 / 提交说明），点击提交可查看该次提交改动的文件清单，再点击文件查看该文件的提交 Diff
- **打开 CMD**：一键在当前仓库目录打开外部 CMD 控制台
- 手动刷新：工具栏按钮或 `Ctrl + R`

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面框架 | Tauri v2（Rust） |
| 前端 | React 18 + TypeScript + Vite 5 |
| Git 操作 | 直接调用系统 `git` 命令（需已安装 Git 并加入 PATH） |
| 持久化 | 仓库列表存于应用数据目录 `repos.json` |

## 开发

```bash
npm install
npm run tauri dev      # 开发模式（热更新）
```

## 打包

```bash
npm run tauri build    # 产物：src-tauri/target/release/bundle/nsis/*.exe
```

## 目录结构

```
├── src/                  # React 前端
│   ├── components/       # Sidebar / RepoHeader / ChangesView / LogView / DiffView
│   ├── diffParser.ts     # unified diff 解析器
│   └── api.ts            # Tauri invoke 封装
└── src-tauri/
    └── src/git.rs        # Rust 后端：git 命令封装与解析
```

## 说明

- 工具仅需 `git` 命令存在，不依赖 git2 等本地库，体积小巧
- 所有操作只读（除打开 CMD），不会修改你的仓库内容
- 仓库列表 JSON 存放在 Windows 的 `%APPDATA%\com.gitpilot.local\repos.json`
