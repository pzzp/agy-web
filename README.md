# AGY Web

[中文](README_zh.md)

AGY Web is an unofficial, self-hosted Web UI for **Google Antigravity (`agy`)**, built primarily for personal daily use.

It connects to a local `agy` binary through the ACP protocol (`agy acp`) along with local `agy` CLI data (usage, status, transcripts, subagents, artifacts, rules, skills, git, and an embedded PTY terminal). It can be run directly from TypeScript source or compiled into a single standalone executable for Linux and Windows via `bun build --compile`.

## Screenshots

![AGY Web Workbench (Light)](assets/screenshot-workbench.png)

![AGY Web Workbench with Monaco File Viewer (Dark)](assets/screenshot-workbench-dark.png)

## Architecture

By default, AGY Web runs as two decoupled processes so restarting or upgrading the Web UI does not interrupt active `agy` sessions:

1. **`agy-web-daemon`** (`agy-web serve-daemon`): hosts the persistent `agy acp` subprocess, active turn state, in-memory ACP task/schedule tracking, and streaming replay cache.
2. **`agy-web`** (`agy-web serve-web`): serves the static frontend (gzip + immutable caching), REST APIs, SSE task log tailing, PTY terminal WebSocket, optional Browser Bridge relay, and WebSocket proxy to `agy-web-daemon`.

The CLI supports both self-managed daemon/web execution and single-process foreground modes (`serve-daemon` / `serve-web`) for external supervisors such as `systemd` or Docker.

## Capabilities

- **Multi-workspace & multi-session workbench**: split panes, session search (fuzzy title + full-text), pinning, archiving, custom titles, fork/branch, and turn navigation.
- **Subagents & background tasks**: per-session plans, subagent drill-down (including nested subagents), `/proc` + ACP task liveness tracking, on-demand SSE log tailing, and manual task cancellation.
- **Rich Markdown & viewers**: GFM tables with sticky horizontal scrolling, KaTeX math, syntax-highlighted code blocks, Mermaid diagrams with zoomable modal viewer, CJK-friendly bold parsing, Monaco file viewer with line jump, CSV table viewer, git status/diff viewer, and embedded xterm.js terminal.
- **Zero-CLI web onboarding**: optional outbound proxy setup, one-click `agy` binary download with SHA-512 verification, and browser-based Google OAuth sign-in.
- **Cross-platform single binary**: compiles into standalone `dist/agy-web` (Linux x64) and `dist/agy-web.exe` (Windows x64) binaries with embedded frontend assets.

## Repository Layout

| Path | Role |
| --- | --- |
| [`apps/agy-web`](apps/agy-web) | Standalone CLI, Bun HTTP/WS server (`serve-web`, `serve-daemon`), proxy/config management, and release build script |
| [`packages/core`](packages/core) | Framework-agnostic ACP client, transport layer, and Zustand vanilla stores |
| [`packages/react`](packages/react) | React workbench UI components, hooks, Markdown/Mermaid/Monaco/xterm integrations |
| [`examples/server`](examples/server) | Shared server modules (persistent ACP bridge, session/task/subagent inspector, filesystem, git, PTY, browser bridge) |
| [`examples/demo`](examples/demo) | Web frontend application entry point |
| [`examples/browser-bridge-extension`](examples/browser-bridge-extension) | Optional MV3 browser extension for authenticated local page reading |

## Build & Run

### Standalone Binary (Bun)

```bash
pnpm install

# Build Linux and Windows standalone binaries into dist/
bun apps/agy-web/scripts/build-release.ts --target all

# Or build a single target
bun apps/agy-web/scripts/build-release.ts --target bun-linux-x64
bun apps/agy-web/scripts/build-release.ts --target bun-windows-x64

# Run
./dist/agy-web start           # Windows: .\dist\agy-web.exe start
./dist/agy-web status
./dist/agy-web logs -f
./dist/agy-web stop            # stop web server only (keeps agy-web-daemon running)
./dist/agy-web stop --all      # stop both web server and agy-web-daemon
```

### Run From Source

```bash
pnpm install
bun apps/agy-web/src/cli.ts doctor
bun apps/agy-web/src/cli.ts start --fg
```

### Configuration & Proxy

AGY Web stores its own lightweight configuration in `~/.config/agy-web/config.json` (Windows: `%APPDATA%\agy-web\config.json`) without duplicating `agy`'s own settings (`~/.gemini/antigravity-cli/settings.json`).

```bash
agy-web config set proxy http://127.0.0.1:7890
agy-web config set noProxy ".internal,10.0.0.0/8"
agy-web config show
agy-web restart --all
```

Proxy precedence: `--proxy` CLI flag > `AGY_WEB_PROXY` env > `config.json` > `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`.

More CLI and supervisor details are documented in [`apps/agy-web/README.md`](apps/agy-web/README.md).

## Development & Tests

```bash
pnpm lint
pnpm test
pnpm test:server
pnpm build
```

## Acknowledgements & License

This repository is based on [`zvzuola/acp-components`](https://github.com/zvzuola/acp-components) and retains its [MIT License](LICENSE).
