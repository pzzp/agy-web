# AGY Web

**AGY Web** is an unofficial, self-hosted Web UI for **Google Antigravity (`agy`)**.

It connects to your local `agy` installation via `agy`'s ACP protocol (`agy acp`) and local CLI capabilities (`agy usage`, `agy status`, transcripts, artifacts, rules, skills, git, PTY terminal) to provide a full browser workspace — runnable either directly from TypeScript source during development or distributed as a single standalone native executable compiled with `bun build --compile`.

## Architecture

AGY Web uses a decoupled two-process model by default so Web UI restarts or upgrades never interrupt running `agy` sessions:

1. **`agy-web-daemon`** (`agy-web serve-daemon`): owns the persistent `agy acp` subprocess, active session turn buffers, and streaming replay cache.
2. **`agy-web`** (`agy-web serve-web`): serves the Web UI (with gzip + immutable caching), REST APIs, PTY terminal WebSocket, Browser Bridge relay, and WebSocket proxy to `agy-web-daemon`.

One unified CLI supports **both** self-managed standalone execution (like `opencode web`) and single-process foreground launchers for `svcctl` / `systemd` / Docker.

## Quick Start

### Option A: Standalone Release Binary (Linux & Windows — zero runtime / zero CLI setup)

```bash
# Build both Linux (dist/agy-web) and Windows (dist/agy-web.exe) binaries
bun apps/agy-web/scripts/build-release.ts --target all

# Or build a single platform target
bun apps/agy-web/scripts/build-release.ts --target bun-linux-x64
bun apps/agy-web/scripts/build-release.ts --target bun-windows-x64

# Copy dist/agy-web (or dist/agy-web.exe on Windows) anywhere and run:
./agy-web start           # Windows: .\agy-web.exe start
./agy-web status
./agy-web logs -f
./agy-web stop            # stop web server only (keeps agy-web-daemon alive)
./agy-web stop --all      # stop both web server and agy-web-daemon
```

### Zero-CLI First-Run Onboarding

You do **not** need to pre-install or authenticate `agy` from a terminal. When `agy-web` starts on a fresh Linux, macOS, or Windows machine:
1. Open `http://127.0.0.1:31004` in your browser.
2. **Optional proxy**: enter an outbound proxy (`http://`, `https://`, `socks5://`) and apply it immediately.
3. **One-click `agy` install**: downloads the official `agy` / `agy.exe` binary for your OS/arch with real-time progress and SHA-512 checksum verification (honoring your proxy).
4. **Pure-Web Google Sign-In**: opens the official Google OAuth sign-in flow and completes token exchange inside `agy` natively; account status, account switching, and sign-out are also available under **Settings → Antigravity**.

### Option B: Run Directly From Source (Development)

```bash
bun apps/agy-web/src/cli.ts doctor
bun apps/agy-web/src/cli.ts start --fg
```

## CLI Commands

| Command | Description |
| --- | --- |
| `agy-web [start] [--fg]` | Start `agy-web-daemon` (if not running) and `agy-web` Web server. |
| `agy-web stop [--all]` | Stop Web server (add `--all` to also stop `agy-web-daemon`). |
| `agy-web restart [--all]` | Restart Web server (add `--all` to also restart `agy-web-daemon`, e.g. after changing proxy). |
| `agy-web status` | Show running state, PIDs, ports, effective proxy, and `agy` binary path. |
| `agy-web logs [web\|daemon] [-f]` | Inspect or tail background service logs. |
| `agy-web config [show\|set\|unset]` | Manage config (`~/.config/agy-web/config.json` or `%APPDATA%\agy-web\config.json`). |
| `agy-web install-agy [--force]` | Download and verify the official `agy` / `agy.exe` binary from the CLI. |
| `agy-web doctor` | Verify `agy` binary, version, auth status, effective proxy, and config/state dirs. |
| `agy-web serve-daemon` | Run `agy-web-daemon` in the foreground (for `svcctl` / `systemd`). |
| `agy-web serve-web` | Run `agy-web` Web server in the foreground (connects to `--daemon-url` or runs `--embedded`). |

## Configuration & Outbound Proxy

AGY Web keeps its own lightweight configuration in `~/.config/agy-web/config.json` and intentionally **does not duplicate** `agy`'s own settings (`~/.gemini/antigravity-cli/settings.json`).

Supported keys:
- `proxy`: Outbound proxy URL for `agy acp` and `agy` CLI subcommands (`http://`, `https://`, `socks5://`, `socks5h://`).
- `noProxy`: Comma-separated bypass hosts (`127.0.0.1,localhost,::1` are always included automatically so local web ↔ daemon traffic is never proxied).
- `host`, `port`: Web server bind address and port (default `127.0.0.1:31004`).
- `daemonHost`, `daemonPort`: Daemon bind address and port (default `127.0.0.1:31006`).
- `agyBin`: Explicit path to the `agy` binary (auto-detected if omitted).
- `cwd`: Default working directory for `agy acp`.
- `authToken`: Access token for non-loopback binds (if binding to `0.0.0.0` without an explicit token, AGY Web generates an ephemeral token on startup).

### Examples

```bash
# Configure proxy persistently
agy-web config set proxy http://127.0.0.1:7890
agy-web config set noProxy ".internal,10.0.0.0/8"
agy-web config show

# Apply new proxy to running agy acp sessions
agy-web restart --all

# Or override proxy for a single run
agy-web start --proxy socks5://127.0.0.1:1080
```

Proxy precedence: `--proxy` CLI flag > `AGY_WEB_PROXY` env > `~/.config/agy-web/config.json` > `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` env.

You can also configure `proxy` and `noProxy` in the Web UI under **Settings → Antigravity → AGY Web Outbound Proxy**.

## `svcctl` / `systemd` Single-Process Launchers

Because `serve-daemon` and `serve-web` run strictly in the foreground without spawning background daemons, they integrate cleanly with external supervisors:

```ini
# Daemon service (keeps agy acp sessions alive across web restarts)
EXEC="/usr/local/bin/agy-web serve-daemon --host 127.0.0.1 --port 31006"

# Web service
EXEC="/usr/local/bin/agy-web serve-web --host 127.0.0.1 --port 31004 --daemon-url http://127.0.0.1:31006"
```
