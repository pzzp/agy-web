# AGY Web

[English](README.md)

AGY Web 是面向 **Google Antigravity（`agy`）** 的第三方自托管 Web 界面，主要按个人日常使用习惯构建与维护。

项目通过 `agy` 的 ACP 协议（`agy acp`）结合本地 `agy` CLI 能力（额度与状态查询、对话日志、子代理、产物、规则、Skill、Git 与内嵌 PTY 终端）提供浏览器端工作台。支持源码直接启动开发，也支持通过 `bun build --compile` 编译为 Linux / Windows 单文件可执行程序。

## 界面预览

![AGY Web 工作台（浅色主题）](assets/screenshot-workbench.png)

![AGY Web 工作台与 Monaco 文件查看器（深色主题）](assets/screenshot-workbench-dark.png)

## 架构

默认采用两进程解耦架构，便于在热更新或重启 Web 前端服务时不中断正在运行的 `agy` 会话：

1. **`agy-web-daemon`**（`agy-web serve-daemon`）：常驻托管 `agy acp` 子进程、活跃轮次状态、内存态 ACP 后台任务/定时任务跟踪以及流式回放缓存。
2. **`agy-web`**（`agy-web serve-web`）：提供前端静态资源（gzip + 强缓存）、REST API、按需 SSE 任务日志流、PTY 终端 WebSocket、可选 Browser Bridge 中继以及到 `agy-web-daemon` 的 WebSocket 代理。

同一份 CLI 同时支持自托管启停和单进程前台启动（`serve-daemon` / `serve-web`），可直接接入 `systemd`、Docker 等外部进程管理器。

## 主要功能

- **多工作区与多会话工作台**：支持分屏、会话搜索（标题模糊搜索与全文检索切换）、置顶、归档、重命名、分支/分叉与对话轮导航。
- **子代理与后台任务视图**：按当前查看的会话（主代理或各级子代理）隔离展示计划（todo）与后台任务，结合 `/proc` 与 ACP 事件跟踪任务存活，支持弹窗按需 SSE 日志流与手动终止。
- **富文本与工具面板**：支持带底部悬浮横向滚动条的 GFM 表格、KaTeX 数学公式、代码块高亮、可弹窗缩放查看的 Mermaid 图表、中文标点兼容加粗、支持行号跳转的 Monaco 文件查看器、CSV 表格视图、Git Diff 视图与内嵌 xterm.js 终端。
- **零命令行首次引导**：支持在网页端配置出站代理、一键下载并校验（SHA-512）官方 `agy` 二进制，以及纯网页完成 Google OAuth 登录。
- **跨平台单文件构建**：内嵌前端静态资源，可编译生成 `dist/agy-web`（Linux x64）与 `dist/agy-web.exe`（Windows x64）。

## 目录结构

| 目录 | 说明 |
| --- | --- |
| [`apps/agy-web`](apps/agy-web) | 独立 CLI、Bun HTTP/WS 服务端（`serve-web`、`serve-daemon`）、代理与配置管理、单文件打包脚本 |
| [`packages/core`](packages/core) | 无框架依赖的 ACP 客户端、传输层与 Zustand vanilla 状态仓库 |
| [`packages/react`](packages/react) | React 工作台组件、Hooks 以及 Markdown / Mermaid / Monaco / xterm 集成 |
| [`examples/server`](examples/server) | 共享服务端模块（常驻 ACP 桥接、会话/任务/子代理检查器、文件系统、Git、PTY、Browser Bridge） |
| [`examples/demo`](examples/demo) | Web 前端应用入口 |
| [`examples/browser-bridge-extension`](examples/browser-bridge-extension) | 可选的 MV3 浏览器扩展，用于复用本地浏览器登录态读取白名单页面 |

## 构建与运行

### 单文件可执行程序（Bun）

```bash
pnpm install

# 同时构建 Linux 与 Windows 单文件产物到 dist/
bun apps/agy-web/scripts/build-release.ts --target all

# 或仅构建单平台
bun apps/agy-web/scripts/build-release.ts --target bun-linux-x64
bun apps/agy-web/scripts/build-release.ts --target bun-windows-x64

# 启动与管理
./dist/agy-web start           # Windows: .\dist\agy-web.exe start
./dist/agy-web status
./dist/agy-web logs -f
./dist/agy-web stop            # 仅停止 Web 服务（保持 agy-web-daemon 运行）
./dist/agy-web stop --all      # 同时停止 Web 服务与 agy-web-daemon
```

### 源码运行

```bash
pnpm install
bun apps/agy-web/src/cli.ts doctor
bun apps/agy-web/src/cli.ts start --fg
```

### 配置与代理

AGY Web 仅在 `~/.config/agy-web/config.json`（Windows 为 `%APPDATA%\agy-web\config.json`）保存少量自身配置，不重复维护 `agy` 已有配置（`~/.gemini/antigravity-cli/settings.json`）。

```bash
agy-web config set proxy http://127.0.0.1:7890
agy-web config set noProxy ".internal,10.0.0.0/8"
agy-web config show
agy-web restart --all
```

代理优先级：`--proxy` 命令行参数 > `AGY_WEB_PROXY` 环境变量 > `config.json` > `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`。

完整 CLI 命令与进程托管示例见 [`apps/agy-web/README.md`](apps/agy-web/README.md)。

## 开发与测试

```bash
pnpm lint
pnpm test
pnpm test:server
pnpm build
```

## 致谢与协议

本项目基于 [`zvzuola/acp-components`](https://github.com/zvzuola/acp-components) 构建，沿用其 [MIT License](LICENSE)。
