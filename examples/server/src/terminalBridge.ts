import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { SOCKET_OPEN, type BridgeSocket, type SocketRawData } from './socketTypes.js';

// Self-contained Windows 10 1809+ ConPTY bridge (PowerShell + inline C# P/Invoke):
// zero native C++ addon required so `bun build --compile --target=bun-windows-x64`
// stays a single standalone executable while providing full interactive ANSI/resize.
const WIN_CONPTY_HELPER = String.raw`
param([string]$WorkDir, [string]$ShellPath)
$ErrorActionPreference = 'Stop'
$code = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class AgyConPty {
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
    const uint HANDLE_FLAG_INHERIT = 1;

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2;
        public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, IntPtr lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmdLine, IntPtr pAttr, IntPtr tAttr, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    static readonly object OutLock = new object();
    static void Emit(string json) {
        lock (OutLock) {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    static string ParseJsonString(string line, string key) {
        string token = "\"" + key + "\"";
        int idx = line.IndexOf(token, StringComparison.Ordinal);
        if (idx < 0) return null;
        int colon = line.IndexOf(':', idx + token.Length);
        if (colon < 0) return null;
        int q1 = line.IndexOf('"', colon + 1);
        if (q1 < 0) return null;
        var sb = new StringBuilder();
        for (int i = q1 + 1; i < line.Length; i++) {
            char c = line[i];
            if (c == '"') return sb.ToString();
            if (c == '\\' && i + 1 < line.Length) {
                char n = line[++i];
                if (n == 'n') sb.Append('\n');
                else if (n == 'r') sb.Append('\r');
                else if (n == 't') sb.Append('\t');
                else if (n == 'b') sb.Append('\b');
                else if (n == 'f') sb.Append('\f');
                else if (n == '"' || n == '\\' || n == '/') sb.Append(n);
                else if (n == 'u' && i + 4 < line.Length) {
                    sb.Append((char)Convert.ToInt32(line.Substring(i + 1, 4), 16));
                    i += 4;
                }
            } else sb.Append(c);
        }
        return sb.ToString();
    }

    static int ParseJsonInt(string line, string key, int fallback) {
        string token = "\"" + key + "\"";
        int idx = line.IndexOf(token, StringComparison.Ordinal);
        if (idx < 0) return fallback;
        int colon = line.IndexOf(':', idx + token.Length);
        if (colon < 0) return fallback;
        int start = colon + 1;
        while (start < line.Length && (line[start] == ' ' || line[start] == '\t')) start++;
        int end = start;
        while (end < line.Length && (char.IsDigit(line[end]) || line[end] == '-')) end++;
        int val;
        return int.TryParse(line.Substring(start, end - start), out val) ? val : fallback;
    }

    public static int Run(string cwd, string shellPath) {
        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0)) return 1;
        if (!CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0)) return 1;

        IntPtr hPC;
        var size = new COORD { X = 100, Y = 28 };
        if (CreatePseudoConsole(size, inRead, outWrite, 0, out hPC) != 0) return 1;

        inRead.Dispose();
        outWrite.Dispose();

        IntPtr attrSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
        IntPtr attrList = Marshal.AllocHGlobal(attrSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) return 1;
        if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) return 1;

        var si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        si.lpAttributeList = attrList;

        PROCESS_INFORMATION pi;
        var cmd = new StringBuilder("\"" + shellPath + "\"");
        bool ok = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi);
        DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);
        if (!ok) {
            ClosePseudoConsole(hPC);
            return 1;
        }

        var writer = new FileStream(inWrite, FileAccess.Write);
        var reader = new FileStream(outRead, FileAccess.Read);

        var outThread = new Thread(() => {
            byte[] buf = new byte[4096];
            try {
                while (true) {
                    int n = reader.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    string b64 = Convert.ToBase64String(buf, 0, n);
                    Emit("{\"type\":\"output\",\"data\":\"" + b64 + "\"}");
                }
            } catch {}
        });
        outThread.IsBackground = true;
        outThread.Start();

        var inThread = new Thread(() => {
            try {
                using (var stdinReader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
                    string line;
                    while ((line = stdinReader.ReadLine()) != null) {
                        string kind = ParseJsonString(line, "type");
                        if (kind == "input") {
                            string data = ParseJsonString(line, "data");
                            if (!string.IsNullOrEmpty(data)) {
                                byte[] bytes = Encoding.UTF8.GetBytes(data);
                                writer.Write(bytes, 0, bytes.Length);
                                writer.Flush();
                            }
                        } else if (kind == "resize") {
                            short cols = (short)Math.Max(10, Math.Min(500, ParseJsonInt(line, "cols", 100)));
                            short rows = (short)Math.Max(4, Math.Min(200, ParseJsonInt(line, "rows", 28)));
                            ResizePseudoConsole(hPC, new COORD { X = cols, Y = rows });
                        }
                    }
                }
            } catch {}
            try { TerminateProcess(pi.hProcess, 0); } catch {}
        });
        inThread.IsBackground = true;
        inThread.Start();

        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint exitCode = 0;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        ClosePseudoConsole(hPC);
        try { writer.Dispose(); } catch {}
        outThread.Join(500);
        try { reader.Dispose(); } catch {}
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        Emit("{\"type\":\"exit\",\"code\":" + exitCode + "}");
        return (int)exitCode;
    }
}
"@
Add-Type -TypeDefinition $code -Language CSharp
$exitCode = [AgyConPty]::Run($WorkDir, $ShellPath)
exit $exitCode
`;

// Self-contained Python PTY bridge: allocates a real POSIX pseudo-terminal
// with zero native Node addon compilation, supports resize (SIGWINCH), full
// ANSI colors, interactive TUIs, safe non-blocking write loops for large pastes,
// and clean process-group teardown on SIGTERM/EOF.
const PTY_HELPER = `
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios, time

cwd = sys.argv[1] if len(sys.argv) > 1 and os.path.isdir(sys.argv[1]) else os.path.expanduser('~')
requested_shell = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else ''
shell = requested_shell if (requested_shell and os.path.exists(requested_shell)) else (os.environ.get('SHELL') or '/bin/bash')
if not os.path.exists(shell):
    shell = '/bin/sh'

master_fd, slave_fd = pty.openpty()

def set_winsize(rows, cols):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    except Exception:
        pass

set_winsize(28, 100)

pid = os.fork()
if pid == 0:
    os.setsid()
    os.close(master_fd)
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    os.chdir(cwd)
    env = os.environ.copy()
    env['TERM'] = 'xterm-256color'
    env['COLORTERM'] = 'truecolor'
    env['SHELL'] = shell
    os.execvpe(shell, [shell, '-i'], env)

os.close(slave_fd)
os.set_blocking(master_fd, False)
stdin_fd = sys.stdin.fileno()
stdin_buf = b''
write_buf = bytearray()
stop_requested = False
child_reaped = False

def handle_term(signum, frame):
    global stop_requested
    stop_requested = True

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGINT, handle_term)

def cleanup():
    global child_reaped
    fg_pgrp = None
    try:
        pgrp = os.tcgetpgrp(master_fd)
        if pgrp > 1 and pgrp != os.getpgrp() and pgrp != pid:
            fg_pgrp = pgrp
    except Exception:
        pass
    try:
        os.close(master_fd)
    except Exception:
        pass
    for target_pg in ([fg_pgrp, pid] if fg_pgrp else [pid]):
        try:
            os.killpg(target_pg, signal.SIGHUP)
        except Exception:
            pass
        try:
            os.killpg(target_pg, signal.SIGTERM)
        except Exception:
            pass

    def pgrp_alive(pg):
        try:
            os.killpg(pg, 0)
            return True
        except Exception:
            return False

    deadline = time.monotonic() + 0.2
    while time.monotonic() < deadline:
        if not child_reaped:
            try:
                wpid, _ = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_reaped = True
            except ChildProcessError:
                child_reaped = True
            except Exception:
                child_reaped = True
        fg_still_alive = bool(fg_pgrp and pgrp_alive(fg_pgrp))
        if child_reaped and not fg_still_alive:
            break
        time.sleep(0.02)

    if not child_reaped or pgrp_alive(pid):
        try:
            os.killpg(pid, signal.SIGKILL)
        except Exception:
            pass
        try:
            os.waitpid(pid, os.WNOHANG)
        except Exception:
            pass
    if fg_pgrp and pgrp_alive(fg_pgrp):
        try:
            os.killpg(fg_pgrp, signal.SIGKILL)
        except Exception:
            pass

def emit(obj):
    sys.stdout.write(json.dumps(obj) + '\\n')
    sys.stdout.flush()

try:
    while not stop_requested:
        wlist = [master_fd] if write_buf else []
        rlist, ready_w, _ = select.select([master_fd, stdin_fd], wlist, [], 0.25)
        if master_fd in ready_w and write_buf:
            try:
                written = os.write(master_fd, bytes(write_buf[:4096]))
                if written > 0:
                    del write_buf[:written]
            except OSError as e:
                if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                    break
        if master_fd in rlist:
            try:
                chunk = os.read(master_fd, 8192)
            except OSError:
                chunk = b''
            if not chunk:
                code = 0
                try:
                    _, status = os.waitpid(pid, 0)
                    child_reaped = True
                    code = os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0
                except Exception:
                    pass
                emit({'type': 'exit', 'code': code})
                break
            emit({'type': 'output', 'data': base64.b64encode(chunk).decode('ascii')})
        if stdin_fd in rlist:
            data = os.read(stdin_fd, 8192)
            if not data:
                break
            stdin_buf += data
            while b'\\n' in stdin_buf:
                line, stdin_buf = stdin_buf.split(b'\\n', 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode('utf-8'))
                except Exception:
                    continue
                mtype = msg.get('type')
                if mtype == 'input':
                    raw = msg.get('data', '').encode('utf-8', errors='ignore')
                    if raw:
                        write_buf.extend(raw)
                elif mtype == 'resize':
                    rows = max(4, min(200, int(msg.get('rows', 28))))
                    cols = max(20, min(400, int(msg.get('cols', 100))))
                    set_winsize(rows, cols)
                    try:
                        os.killpg(pid, signal.SIGWINCH)
                    except Exception:
                        pass
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            child_reaped = True
            while True:
                try:
                    chunk = os.read(master_fd, 8192)
                    if not chunk:
                        break
                    emit({'type': 'output', 'data': base64.b64encode(chunk).decode('ascii')})
                except OSError:
                    break
            code = os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0
            emit({'type': 'exit', 'code': code})
            break
finally:
    cleanup()
`;

const MAX_SCROLLBACK_BYTES = 64 * 1024;
const ANSI_RESET = '\x1b[0m';
const DETACHED_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const EXITED_SESSION_TTL_MS = 60_000; // 60 seconds
const MAX_TERMINAL_SESSIONS = 24;
const NON_INTERACTIVE_SHELL_NAMES = new Set([
  'nologin',
  'false',
  'true',
  'rbash',
  'tmux',
  'screen',
  'git-shell',
  'sftp-server',
]);

export interface AvailableShellInfo {
  path: string;
  name: string;
}

export interface AvailableShellsResult {
  defaultShell: string;
  shells: AvailableShellInfo[];
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function listAvailableShells(): Promise<AvailableShellsResult> {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const candidates: Array<{ path: string; name: string }> = [
      { path: join(progFiles, 'PowerShell', '7', 'pwsh.exe'), name: 'pwsh' },
      { path: join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), name: 'powershell' },
      { path: process.env.ComSpec || join(sysRoot, 'System32', 'cmd.exe'), name: 'cmd' },
      { path: join(progFiles, 'Git', 'bin', 'bash.exe'), name: 'git-bash' },
    ];
    const shells: AvailableShellInfo[] = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      const key = c.path.toLowerCase();
      if (seen.has(key)) continue;
      if (await isExecutableFile(c.path)) {
        seen.add(key);
        shells.push(c);
      }
    }
    const defaultShell = shells[0]?.path || (process.env.ComSpec || 'cmd.exe');
    return { defaultShell, shells };
  }

  const candidates: string[] = [];
  const envShell = process.env.SHELL?.trim();
  if (envShell && envShell.startsWith('/')) {
    candidates.push(envShell);
  }
  try {
    const etcShells = await readFile('/etc/shells', 'utf-8');
    for (const rawLine of etcShells.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.startsWith('/')) continue;
      candidates.push(line);
    }
  } catch {
    // /etc/shells may be unavailable on some systems
  }
  for (const fallback of ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/usr/bin/zsh', '/usr/bin/fish', '/bin/sh']) {
    candidates.push(fallback);
  }

  const shells: AvailableShellInfo[] = [];
  const seenKeys = new Set<string>();
  const seenPaths = new Set<string>();

  for (const cand of candidates) {
    if (seenPaths.has(cand)) continue;
    seenPaths.add(cand);
    const name = basename(cand);
    if (!name || NON_INTERACTIVE_SHELL_NAMES.has(name)) continue;
    if (!(await isExecutableFile(cand))) continue;
    let resolved = cand;
    try {
      resolved = await realpath(cand);
    } catch {
      // Keep original path
    }
    const dedupeKey = `${name}:${resolved}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    shells.push({ path: cand, name });
  }

  const preferredDefault =
    (envShell && envShell !== '/bin/sh' && shells.find((s) => s.path === envShell)?.path) ||
    shells.find((s) => s.name === 'bash')?.path ||
    shells.find((s) => s.name === 'zsh')?.path ||
    shells.find((s) => s.name === 'fish')?.path ||
    shells[0]?.path ||
    '/bin/sh';

  return { defaultShell: preferredDefault, shells };
}

async function resolveValidShell(requestedShell?: string): Promise<string> {
  const { defaultShell, shells } = await listAvailableShells();
  const trimmed = requestedShell?.trim();
  if (!trimmed) return defaultShell;
  const exact = shells.find((s) => s.path === trimmed);
  if (exact) return exact.path;
  const byName = shells.find((s) => s.name === trimmed);
  if (byName) return byName.path;
  return defaultShell;
}

interface PersistentTerminalSession {
  id: string;
  cwd: string;
  shell: string;
  persistent: boolean;
  proc: ChildProcess;
  rl: Interface;
  decoder: StringDecoder;
  scrollback: string;
  clients: Set<BridgeSocket>;
  exited: boolean;
  exitCode: number | null;
  exitFrameSent: boolean;
  exitDeliveredToClient: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  createdAt: number;
  lastDetachedAt: number;
}

const terminalSessions = new Map<string, PersistentTerminalSession>();

function rawToText(raw: SocketRawData): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf-8');
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(raw);
  return Buffer.concat(raw).toString('utf-8');
}

function destroyTerminalSession(id: string): void {
  const sess = terminalSessions.get(id);
  if (!sess) return;
  terminalSessions.delete(id);
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
  sess.rl.close();
  if (!sess.proc.killed && sess.proc.exitCode === null) {
    sess.proc.stdin?.end();
    if (process.platform === 'win32' && sess.proc.pid) {
      const killer = spawn('taskkill', ['/PID', String(sess.proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
    } else {
      sess.proc.kill('SIGTERM');
    }
  }
  for (const client of sess.clients) {
    if (client.readyState === SOCKET_OPEN) {
      client.close(1000, 'Terminal closed');
    }
  }
  sess.clients.clear();
}

export function killTerminalSession(id: string): boolean {
  if (!terminalSessions.has(id)) return false;
  destroyTerminalSession(id);
  return true;
}

export function shutdownAllTerminals(): void {
  for (const id of [...terminalSessions.keys()]) {
    destroyTerminalSession(id);
  }
}

async function resolveValidCwd(requestedCwd: string): Promise<string> {
  const fallback = homedir() || '/';
  let cwd = requestedCwd || fallback;
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) cwd = fallback;
  } catch {
    cwd = fallback;
  }
  return cwd;
}

function evictTerminalSessionsIfNeeded(): void {
  if (terminalSessions.size < MAX_TERMINAL_SESSIONS) return;
  const candidates = Array.from(terminalSessions.values())
    .filter((s) => s.exited || s.clients.size === 0)
    .sort((a, b) => {
      if (a.exited !== b.exited) return a.exited ? -1 : 1;
      return (a.lastDetachedAt || a.createdAt) - (b.lastDetachedAt || b.createdAt);
    });
  while (terminalSessions.size >= MAX_TERMINAL_SESSIONS && candidates.length > 0) {
    const victim = candidates.shift()!;
    destroyTerminalSession(victim.id);
  }
}

const NON_INTERACTIVE_PAGERS = new Set(['', 'cat', '/bin/cat', '/usr/bin/cat']);
const NON_INTERACTIVE_EDITORS = new Set(['', 'false', 'true', ':', '/bin/false', '/usr/bin/false']);

function buildInteractiveTerminalEnv(shell: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  // Strip non-interactive runner/daemon overrides (e.g. PAGER=cat, GIT_PAGER=cat,
  // GIT_EDITOR=false inherited when the server was restarted from an agent shell)
  // so interactive commands like `git log`, `git diff`, and `man` behave normally.
  if (NON_INTERACTIVE_PAGERS.has((env.GIT_PAGER ?? '').trim().toLowerCase())) {
    delete env.GIT_PAGER;
  }
  if (NON_INTERACTIVE_PAGERS.has((env.PAGER ?? '').trim().toLowerCase())) {
    delete env.PAGER;
  }
  if (NON_INTERACTIVE_EDITORS.has((env.GIT_EDITOR ?? '').trim().toLowerCase())) {
    delete env.GIT_EDITOR;
  }
  if (env.GIT_TERMINAL_PROMPT === '0') {
    delete env.GIT_TERMINAL_PROMPT;
  }
  if (env.GIT_ASKPASS && env.GIT_ASKPASS.includes('.vscode')) {
    delete env.GIT_ASKPASS;
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('VSCODE_GIT_') || key === 'ANTIGRAVITY_SOURCE_METADATA') {
      delete env[key];
    }
  }
  delete env.TERM_PROGRAM;
  delete env.TERM_PROGRAM_VERSION;
  delete env.CI;

  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.SHELL = shell;
  return env;
}

function psSingleQuote(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function createTerminalSession(
  id: string,
  cwd: string,
  shell: string,
  persistent: boolean,
): PersistentTerminalSession {
  evictTerminalSessionsIfNeeded();
  const proc =
    process.platform === 'win32'
      ? spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            Buffer.from(
              `$scriptBlock = [ScriptBlock]::Create(@'\n${WIN_CONPTY_HELPER}\n'@); & $scriptBlock -WorkDir ${psSingleQuote(cwd)} -ShellPath ${psSingleQuote(shell)}`,
              'utf16le',
            ).toString('base64'),
          ],
          {
            cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: buildInteractiveTerminalEnv(shell),
            windowsHide: true,
          },
        )
      : spawn('python3', ['-u', '-c', PTY_HELPER, cwd, shell], {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildInteractiveTerminalEnv(shell),
        });
  proc.stdin?.on('error', () => {
    // Ignore EPIPE when shell helper exits concurrently with client input
  });

  const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
  const now = Date.now();
  const sess: PersistentTerminalSession = {
    id,
    cwd,
    shell,
    persistent,
    proc,
    rl,
    decoder: new StringDecoder('utf8'),
    scrollback: '',
    clients: new Set(),
    exited: false,
    exitCode: null,
    exitFrameSent: false,
    exitDeliveredToClient: false,
    idleTimer: null,
    createdAt: now,
    lastDetachedAt: 0,
  };
  terminalSessions.set(id, sess);

  const appendScrollback = (chunk: string) => {
    sess.scrollback += chunk;
    if (Buffer.byteLength(sess.scrollback, 'utf8') > MAX_SCROLLBACK_BYTES) {
      const buf = Buffer.from(sess.scrollback, 'utf8');
      const keepBytes = Math.max(0, MAX_SCROLLBACK_BYTES - ANSI_RESET.length);
      let cutOffset = buf.length - keepBytes;
      // Advance past any UTF-8 continuation bytes (10xxxxxx) so multi-byte characters stay intact.
      while (cutOffset < buf.length && (buf[cutOffset] & 0xc0) === 0x80) {
        cutOffset++;
      }
      let trimmed = buf.subarray(cutOffset).toString('utf8');
      const nextNl = trimmed.indexOf('\n');
      if (nextNl !== -1 && nextNl < trimmed.length - 1) {
        trimmed = trimmed.slice(nextNl + 1);
      }
      sess.scrollback = trimmed.startsWith(ANSI_RESET) ? trimmed : ANSI_RESET + trimmed;
    }
  };

  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line) as { type: string; data?: string; code?: number };
      if (msg.type === 'output' && typeof msg.data === 'string') {
        const text = sess.decoder.write(Buffer.from(msg.data, 'base64'));
        if (text) {
          appendScrollback(text);
          const payload = JSON.stringify({ type: 'output', data: text });
          for (const c of sess.clients) {
            if (c.readyState === SOCKET_OPEN) c.send(payload);
          }
        }
      } else if (msg.type === 'exit') {
        const tail = sess.decoder.end();
        if (tail) {
          appendScrollback(tail);
          const outPayload = JSON.stringify({ type: 'output', data: tail });
          for (const c of sess.clients) {
            if (c.readyState === SOCKET_OPEN) c.send(outPayload);
          }
        }
        sess.exited = true;
        sess.exitCode = msg.code ?? 0;
        sess.exitFrameSent = true;
        const payload = JSON.stringify({ type: 'exit', code: sess.exitCode });
        for (const c of sess.clients) {
          if (c.readyState === SOCKET_OPEN) {
            c.send(payload);
            sess.exitDeliveredToClient = true;
          }
        }
      }
    } catch {
      // Ignore malformed lines
    }
  });

  // Listen to `close` (after stdio streams flush) rather than `exit` so final output
  // and `exit` frame always reach clients before WebSockets close. Retain persistent
  // exited sessions briefly (EXITED_SESSION_TTL_MS) ONLY when the shell exited while
  // detached so reattaching clients see final output + exit status once before a fresh
  // reconnect spawns a new shell.
  proc.on('close', (code, signal) => {
    const tail = sess.decoder.end();
    if (tail) {
      appendScrollback(tail);
      const outPayload = JSON.stringify({ type: 'output', data: tail });
      for (const c of sess.clients) {
        if (c.readyState === SOCKET_OPEN) c.send(outPayload);
      }
    }
    sess.exited = true;
    if (sess.exitCode === null) {
      sess.exitCode = code !== null ? code : signal ? 1 : 0;
    }
    const hadLiveClients = sess.clients.size > 0;
    if (!sess.exitFrameSent) {
      sess.exitFrameSent = true;
      const exitPayload = JSON.stringify({ type: 'exit', code: sess.exitCode });
      for (const c of sess.clients) {
        if (c.readyState === SOCKET_OPEN) {
          c.send(exitPayload);
          sess.exitDeliveredToClient = true;
        }
      }
    }
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    rl.close();
    for (const c of sess.clients) {
      if (c.readyState === SOCKET_OPEN) c.close(1000, 'Shell exited');
    }
    sess.clients.clear();

    const exitedWhileDetached = !hadLiveClients && !sess.exitDeliveredToClient;
    if (sess.persistent && exitedWhileDetached && terminalSessions.get(id) === sess) {
      sess.lastDetachedAt = Date.now();
      sess.idleTimer = setTimeout(() => {
        sess.idleTimer = null;
        if (terminalSessions.get(id) === sess) {
          destroyTerminalSession(id);
        }
      }, EXITED_SESSION_TTL_MS);
    } else if (terminalSessions.get(id) === sess) {
      terminalSessions.delete(id);
    }
  });

  proc.on('error', (err) => {
    sess.exited = true;
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    const payload = JSON.stringify({
      type: 'output',
      data: `\r\n[terminal error: ${err.message}]\r\n`,
    });
    for (const c of sess.clients) {
      if (c.readyState === SOCKET_OPEN) {
        c.send(payload);
        c.close(1011, 'Terminal spawn failed');
      }
    }
    if (terminalSessions.get(id) === sess) {
      terminalSessions.delete(id);
    }
  });

  return sess;
}

export async function attachTerminalWebSocket(
  ws: BridgeSocket,
  requestedCwd: string,
  options?: { termId?: string; reset?: boolean; shell?: string },
): Promise<void> {
  const [cwd, shell] = await Promise.all([
    resolveValidCwd(requestedCwd),
    resolveValidShell(options?.shell),
  ]);
  if (ws.readyState !== SOCKET_OPEN) return;
  const persistent = Boolean(options?.termId && options.termId.trim());
  const id = persistent
    ? options!.termId!.trim().slice(0, 128)
    : `ephemeral-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  if (options?.reset && terminalSessions.has(id)) {
    destroyTerminalSession(id);
  }

  let sess = terminalSessions.get(id);
  if (sess && sess.exited) {
    // Consume the exited snapshot on replay so a subsequent Reconnect / re-open
    // spawns a fresh shell instead of replaying the dead session repeatedly.
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    terminalSessions.delete(id);
    if (sess.scrollback && ws.readyState === SOCKET_OPEN) {
      ws.send(JSON.stringify({ type: 'output', data: sess.scrollback }));
    }
    if (ws.readyState === SOCKET_OPEN) {
      ws.send(JSON.stringify({ type: 'exit', code: sess.exitCode ?? 0 }));
      ws.close(1000, 'Shell exited');
    }
    return;
  }
  const reattached = Boolean(sess);
  if (!sess) {
    sess = createTerminalSession(id, cwd, shell, persistent);
  }

  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
  sess.clients.add(ws);

  // Replay buffered scrollback when reattaching to a live persistent shell.
  if (reattached && sess.scrollback && ws.readyState === SOCKET_OPEN) {
    ws.send(JSON.stringify({ type: 'output', data: sess.scrollback }));
  }

  ws.on('message', (raw) => {
    if (!sess || !sess.proc.stdin || sess.proc.stdin.destroyed) return;
    const text = rawToText(raw);
    try {
      const parsed = JSON.parse(text) as {
        type?: string;
        data?: string;
        cols?: number;
        rows?: number;
      };
      if (parsed.type === 'input' && typeof parsed.data === 'string') {
        sess.proc.stdin.write(JSON.stringify({ type: 'input', data: parsed.data }) + '\n');
      } else if (parsed.type === 'resize') {
        sess.proc.stdin.write(
          JSON.stringify({
            type: 'resize',
            cols: parsed.cols ?? 100,
            rows: parsed.rows ?? 28,
          }) + '\n',
        );
      } else if (parsed.type === 'kill') {
        if (terminalSessions.get(sess.id) === sess) {
          destroyTerminalSession(sess.id);
        }
      }
    } catch {
      sess.proc.stdin.write(JSON.stringify({ type: 'input', data: text }) + '\n');
    }
  });

  let detached = false;
  const detach = () => {
    if (detached || !sess) return;
    detached = true;
    const targetSess = sess;
    targetSess.clients.delete(ws);
    if (!persistent) {
      if (terminalSessions.get(targetSess.id) === targetSess) {
        destroyTerminalSession(targetSess.id);
      }
    } else if (targetSess.clients.size === 0 && !targetSess.exited) {
      targetSess.lastDetachedAt = Date.now();
      if (targetSess.idleTimer) {
        clearTimeout(targetSess.idleTimer);
      }
      targetSess.idleTimer = setTimeout(() => {
        targetSess.idleTimer = null;
        if (terminalSessions.get(targetSess.id) === targetSess && targetSess.clients.size === 0) {
          destroyTerminalSession(targetSess.id);
        }
      }, DETACHED_IDLE_TTL_MS);
    }
  };

  ws.on('close', detach);
  ws.on('error', detach);
}
