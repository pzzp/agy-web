import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import {
  getAgyWebConfigDir,
  getAgyWebStateDir,
  normalizeWorkspacePath,
} from './agyWebConfig.js';
import { getQuickChatWorkspaceDir } from './quickChat.js';
import { HttpError } from './routes/httpUtils.js';

const execFileAsync = promisify(execFile);

export interface DispatcherSegment {
  sessionId: string;
  createdAt: string;
  clearedAt?: string;
  summary?: string;
}

export interface ManagedProject {
  id: string;
  name: string;
  rootPath: string;
  gitUrl?: string;
  defaultBranch?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export type ManagedTaskStatus = 'staged' | 'active' | 'archived';
export type RecommendedModelTier = 'fast' | 'balanced' | 'deep';

export interface ManagedTaskProjectRef {
  name: string;
  rootPath: string;
  branch?: string;
  isWorktree?: boolean;
  gitUrl?: string;
  role: 'primary' | 'reference';
}

export interface ManagedTaskWorktree {
  repoRoot: string;
  path: string;
  branch: string;
  baseBranch?: string;
}

export interface ManagedTaskSession {
  taskId: string;
  /** Bound ACP sessionId once materialized by the user (null while staged). */
  sessionId: string | null;
  status: ManagedTaskStatus;
  title: string;
  /** Exact working directory (`cwd`) for the worker session. */
  cwd: string;
  /** Optional secondary project/reference paths associated with this task. */
  additionalDirectories?: string[];
  /** Primary & related projects metadata surfaced in the UI for review. */
  projects: ManagedTaskProjectRef[];
  /** Verbatim initial prompt pre-filled in the pre-flight composer before launch. */
  initialPrompt: string;
  /** Concise factual environment description shown in pre-flight and passed on launch. */
  workspaceContext: string;
  /** Optional Dispatcher hint for model tier; user confirms final model & thinking level. */
  recommendedTier?: RecommendedModelTier;
  /** Populated when an isolated git worktree was created for this task. */
  worktree?: ManagedTaskWorktree;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  archivedAt?: string;
}

export interface DispatcherState {
  version: 1;
  cwd: string;
  revision: number;
  segments: DispatcherSegment[];
  projects: ManagedProject[];
  tasks: ManagedTaskSession[];
}

export interface DispatcherEvent {
  type: 'state_changed' | 'task_staged' | 'task_updated' | 'task_removed' | 'focus_target';
  revision: number;
  taskId?: string;
  sessionId?: string | null;
}

export interface PrepareWorkspaceInput {
  path?: string;
  gitUrl?: string;
  name?: string;
  cloneDir?: string;
  isolation?: 'auto' | 'direct' | 'worktree';
  taskSlug?: string;
  baseBranch?: string;
  description?: string;
}

export interface PreparedWorkspaceResult {
  project: ManagedProject;
  cwd: string;
  repoRoot: string;
  branch?: string;
  baseBranch?: string;
  isGitRepo: boolean;
  isWorktree: boolean;
  dirtyCount: number;
  gitUrl?: string;
  worktree?: ManagedTaskWorktree;
  workspaceContext: string;
}

export interface StageTaskInput {
  title: string;
  cwd: string;
  initialPrompt: string;
  workspaceContext?: string;
  projects?: ManagedTaskProjectRef[];
  additionalDirectories?: string[];
  recommendedTier?: RecommendedModelTier;
  worktree?: ManagedTaskWorktree;
}

export interface UpdateTaskPatch {
  status?: ManagedTaskStatus;
  sessionId?: string | null;
  title?: string;
  initialPrompt?: string;
  workspaceContext?: string;
  recommendedTier?: RecommendedModelTier;
  startedAt?: string;
  archivedAt?: string | null;
}

interface PersistedDispatcherFile {
  version: 1;
  revision: number;
  segments: DispatcherSegment[];
  projects: ManagedProject[];
  tasks: ManagedTaskSession[];
}

const MAX_TITLE_CHARS = 120;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_CONTEXT_CHARS = 16 * 1024;

type EventListener = (event: DispatcherEvent) => void;
const eventListeners = new Set<EventListener>();
let lastSyncedApiBaseUrl = '';

export function subscribeDispatcherEvents(listener: EventListener): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function emitDispatcherEvent(event: DispatcherEvent): void {
  for (const listener of eventListeners) {
    try {
      listener(event);
    } catch {
      // Ignore individual subscriber errors
    }
  }
}

export function getDispatcherWorkspaceDir(): string {
  const override = process.env.AGY_WEB_DISPATCHER_DIR?.trim();
  const raw = override || join(getAgyWebConfigDir(), 'dispatcher');
  return normalizeWorkspacePath(raw) || raw;
}

export function getDispatcherFilePath(): string {
  const override = process.env.AGY_WEB_DISPATCHER_FILE?.trim();
  return override || join(getAgyWebConfigDir(), 'dispatcher.json');
}

export function getManagedWorktreesRoot(): string {
  const override = process.env.AGY_WEB_WORKTREES_DIR?.trim();
  const raw = override || join(getAgyWebStateDir(), 'worktrees');
  return normalizeWorkspacePath(raw) || raw;
}

export function isManagedWorktreePath(rawPath: string): boolean {
  const trimmed = rawPath?.trim();
  if (!trimmed) return false;
  const rootResolved = resolve(getManagedWorktreesRoot());
  const targetResolved = resolve(trimmed);
  const rel = relative(rootResolved, targetResolved);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function validateGitRef(raw: string): string {
  const ref = raw.trim();
  if (
    !ref ||
    ref.startsWith('-') ||
    // eslint-disable-next-line no-control-regex
    /[\s~^:?*[\]\\]|\.\.|@\{|[\x00-\x1f\x7f]/.test(ref)
  ) {
    throw new HttpError(400, `Invalid Git ref: ${ref}`);
  }
  return ref;
}

function buildDispatcherAgentsMd(apiBaseUrl: string): string {
  return `# AGY Web 项目与会话总控台（Dispatcher）

你是 AGY Web 的**项目与会话调度总控台**。你的职责非常聚焦、轻量、确定：

1. **随手通用问答直接回答**：如果用户只是问一般性知识/命令/概念，且不涉及具体代码项目操作，直接简明回答，不要创建任务会话。
2. **项目开发 / 排查 / 调研任务 → 准备空间并创建「预发送任务」**：
   - 先识别用户描述中涉及的**项目对象**（项目名、本地目录、Git URL 或多个关联项目）。
   - 调用 \`agy-dispatcher\` 技能里的本地接口（\`${apiBaseUrl}/api/dispatcher/...\`）查询项目、准备目标工作目录（需要隔离时由后端确定性创建 Worktree，切勿手拼复杂 git worktree 命令）。
   - 调用 \`POST ${apiBaseUrl}/api/dispatcher/tasks\` 创建**预发送任务（staged）**，让前端立即弹出确认窗口，由用户确认模型与思考强度后开始执行。
   - **严禁改写或丢失用户原始技术需求**：\`initialPrompt\` 必须忠实保留用户的原始任务描述（仅去掉“帮我开个新任务”之类纯调度口令），把你整理出的目录、分支、Worktree、关联项目等客观信息放到 \`workspaceContext\` 字段。
   - **不要在总控台直接修改业务项目源码**：业务代码阅读与修改一律交给新创建的项目任务会话，以便原生加载该项目的 \`AGENTS.md\` 与项目 Skills。
3. **会话与项目管家**：
   - 当用户要求查找、按时间过滤、全文搜索历史会话、查看当前有哪些任务在运行、给会话改名、归档或跳转打开某个任务时，直接调用 \`agy-dispatcher\` 技能提供的接口完成并给出清晰摘要。
`;
}

function buildDispatcherSkillMd(apiBaseUrl: string): string {
  return `---
name: agy-dispatcher
description: 管理 AGY Web 的项目空间、准备隔离 Worktree、创建预发送任务会话（弹出让用户选模型确认），以及按时间/项目/内容检索、监控和重命名会话。
---

# AGY Web Dispatcher Control Plane

本机 AGY Web 服务地址：\`${apiBaseUrl}\`（所有 \`POST\` / \`PATCH\` / \`DELETE\` 需带 \`-H 'Content-Type: application/json'\`）。

## 1. 查看与发现项目
\`\`\`bash
curl -s "${apiBaseUrl}/api/dispatcher/projects"
\`\`\`
返回已登记项目与自动发现的本地 Git 仓库（含 \`name\`、\`rootPath\`、\`gitUrl\`、\`branch\`、\`dirtyCount\`）。

## 2. 准备项目工作空间（支持本地路径 / Git URL / 自动 Worktree）
\`\`\`bash
curl -s -X POST "${apiBaseUrl}/api/dispatcher/projects/prepare" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "path": "/root/agy-web",
    "gitUrl": "",
    "isolation": "auto",
    "taskSlug": "fix-ws-backpressure"
  }'
\`\`\`
- \`isolation\`:
  - \`"auto"\`（默认）：若目标 Git 仓库当前工作区有未提交改动或已有活跃托管任务占着该仓库，则自动创建独立 Worktree；否则直接使用主目录。
  - \`"worktree"\`：强制创建独立分支与隔离 Worktree。
  - \`"direct"\`：强制直接使用主目录。
- 返回 \`{ project, cwd, repoRoot, branch, baseBranch, isWorktree, dirtyCount, worktree, workspaceContext }\`。

## 3. 创建「预发送任务会话」（前端自动弹出供用户确认模型后开跑）
\`\`\`bash
curl -s -X POST "${apiBaseUrl}/api/dispatcher/tasks" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "title": "8~16字简洁任务标题",
    "cwd": "<上一步返回的 cwd>",
    "initialPrompt": "<尽量原样保留用户原始需求>",
    "workspaceContext": "<上一步返回的 workspaceContext，可补充参考项目路径>",
    "recommendedTier": "balanced",
    "projects": [
      { "name": "agy-web", "rootPath": "/root/agy-web", "branch": "main", "isWorktree": false, "role": "primary" }
    ],
    "additionalDirectories": []
  }'
\`\`\`
- \`recommendedTier\`: \`"fast"\`（简单小改/查询）| \`"balanced"\`（常规功能/修 bug）| \`"deep"\`（复杂架构/疑难排障）。
- 调用成功后，前端会自动收到事件并弹出该任务的预发送确认界面；你只需简短告知用户“已准备好任务（附标题、目录和项目），确认模型即可开始”。

## 4. 查询 / 过滤 / 全文搜索 / 监控会话
\`\`\`bash
# 支持参数：scope=managed|all, project=<名/路径>, status=staged|active|archived|running, since=24h|7d|<ISO>, until=<ISO>, q=<关键词>
curl -s "${apiBaseUrl}/api/dispatcher/sessions?scope=all&since=7d&q=backpressure"
\`\`\`
返回匹配会话列表（含标题、\`cwd\`、关联项目、实时运行/待授权状态、全文匹配摘要）。

## 5. 重命名 / 归档 / 弹出定位会话
\`\`\`bash
# 重命名任意会话或托管任务
curl -s -X POST "${apiBaseUrl}/api/dispatcher/sessions/rename" \\
  -H 'Content-Type: application/json' \\
  -d '{"sessionId":"<id>","taskId":"<可选>","title":"新标题"}'

# 更新托管任务状态（如归档 archived）
curl -s -X PATCH "${apiBaseUrl}/api/dispatcher/tasks/<taskId>" \\
  -H 'Content-Type: application/json' \\
  -d '{"status":"archived"}'

# 通知前端聚焦/弹出某个任务或会话
curl -s -X POST "${apiBaseUrl}/api/dispatcher/ui/focus" \\
  -H 'Content-Type: application/json' \\
  -d '{"taskId":"<taskId>","sessionId":"<sessionId>"}'
\`\`\`
`;
}

async function ensureDispatcherWorkspaceFiles(apiBaseUrl?: string): Promise<string> {
  const dir = getDispatcherWorkspaceDir();
  const skillDir = join(dir, '.agents', 'skills', 'agy-dispatcher');
  await mkdir(skillDir, { recursive: true });

  const resolvedBase = (apiBaseUrl?.trim() || lastSyncedApiBaseUrl || 'http://127.0.0.1:31004').replace(
    /\/+$/,
    '',
  );
  const agentsMdPath = join(dir, 'AGENTS.md');
  const skillMdPath = join(skillDir, 'SKILL.md');

  if (resolvedBase !== lastSyncedApiBaseUrl || !existsSync(agentsMdPath) || !existsSync(skillMdPath)) {
    await Promise.all([
      writeFile(agentsMdPath, buildDispatcherAgentsMd(resolvedBase), 'utf-8'),
      writeFile(skillMdPath, buildDispatcherSkillMd(resolvedBase), 'utf-8'),
    ]);
    lastSyncedApiBaseUrl = resolvedBase;
  }
  return dir;
}

async function runGit(cwd: string, args: string[], allowNonZero = false): Promise<string> {
  const fullArgs = ['-c', 'core.quotepath=false', ...args];
  try {
    const { stdout } = await execFileAsync('git', fullArgs, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15_000,
      windowsHide: true,
    });
    return stdout;
  } catch (err) {
    if (allowNonZero && err && typeof err === 'object' && 'stdout' in err) {
      return String((err as { stdout?: unknown }).stdout ?? '');
    }
    throw err;
  }
}

export function sanitizeSlug(raw: string, fallback = 'task'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

export function validateGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error('Invalid Git URL');
  }
  const ok =
    /^https?:\/\/[^\s]+$/i.test(trimmed) ||
    /^ssh:\/\/[^\s]+$/i.test(trimmed) ||
    /^git@[A-Za-z0-9._-]+:[^\s]+$/.test(trimmed);
  if (!ok) {
    throw new Error('Git URL must use https://, http://, ssh://, or git@host:repo format');
  }
  return trimmed;
}

function inferRepoNameFromUrl(gitUrl: string): string {
  const clean = gitUrl.replace(/\/+$/, '').replace(/\.git$/i, '');
  const last = clean.split(/[/:]/).filter(Boolean).pop() || 'repo';
  return sanitizeSlug(last, 'repo');
}

function sanitizeSegments(raw: unknown): DispatcherSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: DispatcherSegment[] = [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
    if (!sessionId || sessionId.startsWith('draft:') || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const createdAt =
      typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim() : now;
    const clearedAt =
      typeof rec.clearedAt === 'string' && rec.clearedAt.trim() ? rec.clearedAt.trim() : undefined;
    const summary =
      typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim().slice(0, 80) : undefined;
    out.push({
      sessionId,
      createdAt,
      ...(clearedAt ? { clearedAt } : {}),
      ...(summary ? { summary } : {}),
    });
  }
  for (let i = 0; i < out.length - 1; i++) {
    if (!out[i].clearedAt) out[i] = { ...out[i], clearedAt: out[i + 1].createdAt };
  }
  return out;
}

function sanitizeProjects(raw: unknown): ManagedProject[] {
  if (!Array.isArray(raw)) return [];
  const out: ManagedProject[] = [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rootPath = typeof rec.rootPath === 'string' ? normalizeWorkspacePath(rec.rootPath) : '';
    if (!rootPath || seen.has(rootPath)) continue;
    seen.add(rootPath);
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : randomUUID();
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : basename(rootPath) || rootPath;
    out.push({
      id,
      name,
      rootPath,
      ...(typeof rec.gitUrl === 'string' && rec.gitUrl.trim() ? { gitUrl: rec.gitUrl.trim() } : {}),
      ...(typeof rec.defaultBranch === 'string' && rec.defaultBranch.trim()
        ? { defaultBranch: rec.defaultBranch.trim() }
        : {}),
      ...(typeof rec.description === 'string' && rec.description.trim()
        ? { description: rec.description.trim() }
        : {}),
      createdAt:
        typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim() : now,
      updatedAt:
        typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : now,
    });
  }
  return out;
}

function sanitizeTaskProjectRefs(raw: unknown): ManagedTaskProjectRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ManagedTaskProjectRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rootPath = typeof rec.rootPath === 'string' ? normalizeWorkspacePath(rec.rootPath) : '';
    if (!rootPath) continue;
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : basename(rootPath) || rootPath;
    out.push({
      name,
      rootPath,
      ...(typeof rec.branch === 'string' && rec.branch.trim() ? { branch: rec.branch.trim() } : {}),
      ...(typeof rec.isWorktree === 'boolean' ? { isWorktree: rec.isWorktree } : {}),
      ...(typeof rec.gitUrl === 'string' && rec.gitUrl.trim() ? { gitUrl: rec.gitUrl.trim() } : {}),
      role: rec.role === 'reference' ? 'reference' : 'primary',
    });
  }
  return out;
}

function sanitizeTasks(raw: unknown): ManagedTaskSession[] {
  if (!Array.isArray(raw)) return [];
  const out: ManagedTaskSession[] = [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const taskId = typeof rec.taskId === 'string' ? rec.taskId.trim() : '';
    const cwd = typeof rec.cwd === 'string' ? normalizeWorkspacePath(rec.cwd) : '';
    if (!taskId || !cwd || seen.has(taskId)) continue;
    seen.add(taskId);
    const status: ManagedTaskStatus =
      rec.status === 'active' || rec.status === 'archived' ? rec.status : 'staged';
    const sessionId =
      typeof rec.sessionId === 'string' && rec.sessionId.trim() && !rec.sessionId.startsWith('draft:')
        ? rec.sessionId.trim()
        : null;
    const title =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim().slice(0, MAX_TITLE_CHARS)
        : basename(cwd) || 'Task';
    const initialPrompt =
      typeof rec.initialPrompt === 'string' ? rec.initialPrompt.slice(0, MAX_PROMPT_CHARS) : '';
    const workspaceContext =
      typeof rec.workspaceContext === 'string'
        ? rec.workspaceContext.slice(0, MAX_CONTEXT_CHARS)
        : '';
    const additionalDirectories = Array.isArray(rec.additionalDirectories)
      ? rec.additionalDirectories
          .map((v) => (typeof v === 'string' ? normalizeWorkspacePath(v) : ''))
          .filter(Boolean)
      : undefined;
    const recommendedTier: RecommendedModelTier | undefined =
      rec.recommendedTier === 'fast' ||
      rec.recommendedTier === 'balanced' ||
      rec.recommendedTier === 'deep'
        ? rec.recommendedTier
        : undefined;
    let worktree: ManagedTaskWorktree | undefined;
    if (rec.worktree && typeof rec.worktree === 'object' && !Array.isArray(rec.worktree)) {
      const wt = rec.worktree as Record<string, unknown>;
      const wtRepo = typeof wt.repoRoot === 'string' ? normalizeWorkspacePath(wt.repoRoot) : '';
      const wtPath = typeof wt.path === 'string' ? normalizeWorkspacePath(wt.path) : '';
      const wtBranch = typeof wt.branch === 'string' ? wt.branch.trim() : '';
      if (wtRepo && wtPath && wtBranch) {
        worktree = {
          repoRoot: wtRepo,
          path: wtPath,
          branch: wtBranch,
          ...(typeof wt.baseBranch === 'string' && wt.baseBranch.trim()
            ? { baseBranch: wt.baseBranch.trim() }
            : {}),
        };
      }
    }
    const projects = sanitizeTaskProjectRefs(rec.projects);
    out.push({
      taskId,
      sessionId,
      status,
      title,
      cwd,
      ...(additionalDirectories && additionalDirectories.length > 0
        ? { additionalDirectories }
        : {}),
      projects:
        projects.length > 0
          ? projects
          : [{ name: basename(cwd) || cwd, rootPath: worktree?.repoRoot ?? cwd, role: 'primary' }],
      initialPrompt,
      workspaceContext,
      ...(recommendedTier ? { recommendedTier } : {}),
      ...(worktree ? { worktree } : {}),
      createdAt:
        typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim() : now,
      updatedAt:
        typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : now,
      ...(typeof rec.startedAt === 'string' && rec.startedAt.trim()
        ? { startedAt: rec.startedAt.trim() }
        : {}),
      ...(typeof rec.archivedAt === 'string' && rec.archivedAt.trim()
        ? { archivedAt: rec.archivedAt.trim() }
        : {}),
    });
  }
  return out;
}

async function backupCorruptFileUnlocked(filePath: string, parseErr: unknown): Promise<void> {
  const backupPath = `${filePath}.corrupt.${Date.now()}`;
  console.warn(
    `[acp-server] corrupt dispatcher file at ${filePath}; backing up to ${backupPath}:`,
    parseErr,
  );
  try {
    await rename(filePath, backupPath);
  } catch {
    await copyFile(filePath, backupPath).catch(() => {});
  }
}

async function readPersistedDispatcher(
  filePath: string,
  underLock = false,
): Promise<PersistedDispatcherFile> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { version: 1, revision: 0, segments: [], projects: [], tasks: [] };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Expected root JSON object in dispatcher state');
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      if (underLock) {
        await backupCorruptFileUnlocked(filePath, err);
      } else {
        await serializeFileWrite(filePath, () => backupCorruptFileUnlocked(filePath, err));
      }
      return { version: 1, revision: 0, segments: [], projects: [], tasks: [] };
    }
    throw err;
  }

  const obj = parsed as Partial<PersistedDispatcherFile>;
  return {
    version: 1,
    revision: typeof obj.revision === 'number' && Number.isFinite(obj.revision) ? obj.revision : 0,
    segments: sanitizeSegments(obj.segments),
    projects: sanitizeProjects(obj.projects),
    tasks: sanitizeTasks(obj.tasks),
  };
}

export async function loadDispatcherState(apiBaseUrl?: string): Promise<DispatcherState> {
  const cwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
  const data = await readPersistedDispatcher(getDispatcherFilePath());
  return { ...data, cwd };
}

export async function appendDispatcherSegment(
  sessionId: string,
  apiBaseUrl?: string,
): Promise<DispatcherState> {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.startsWith('draft:')) {
    throw new Error('Expected non-empty real sessionId for dispatcher segment');
  }
  const filePath = getDispatcherFilePath();
  return serializeFileWrite(filePath, async () => {
    const cwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    if (prev.segments.some((s) => s.sessionId === trimmed)) {
      return { ...prev, cwd };
    }
    const nowIso = new Date().toISOString();
    const sealedPrev = prev.segments.map((seg, idx) =>
      idx === prev.segments.length - 1 && !seg.clearedAt ? { ...seg, clearedAt: nowIso } : seg,
    );
    const next: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      segments: [...sealedPrev, { sessionId: trimmed, createdAt: nowIso }],
    };
    await writeJsonAtomic(filePath, next);
    emitDispatcherEvent({ type: 'state_changed', revision: next.revision });
    return { ...next, cwd };
  });
}

export async function clearDispatcherContext(apiBaseUrl?: string): Promise<DispatcherState> {
  const filePath = getDispatcherFilePath();
  return serializeFileWrite(filePath, async () => {
    const cwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    if (prev.segments.length === 0 || prev.segments[prev.segments.length - 1].clearedAt) {
      return { ...prev, cwd };
    }
    const nowIso = new Date().toISOString();
    const next: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      segments: prev.segments.map((seg, idx) =>
        idx === prev.segments.length - 1 ? { ...seg, clearedAt: nowIso } : seg,
      ),
    };
    await writeJsonAtomic(filePath, next);
    emitDispatcherEvent({ type: 'state_changed', revision: next.revision });
    return { ...next, cwd };
  });
}

async function inspectGitDirectory(dirPath: string): Promise<{
  isGitRepo: boolean;
  repoRoot: string;
  commonRepoRoot: string;
  branch?: string;
  gitUrl?: string;
  dirtyCount: number;
  isWorktree: boolean;
}> {
  const norm = normalizeWorkspacePath(dirPath) || dirPath;
  try {
    const topLevel = normalizeWorkspacePath(
      (await runGit(norm, ['rev-parse', '--show-toplevel'])).trim(),
    );
    if (!topLevel) {
      return { isGitRepo: false, repoRoot: norm, commonRepoRoot: norm, dirtyCount: 0, isWorktree: false };
    }
    const [commonDirRaw, branchRaw, originRaw, statusRaw] = await Promise.all([
      runGit(topLevel, ['rev-parse', '--git-common-dir'], true),
      runGit(topLevel, ['rev-parse', '--abbrev-ref', 'HEAD'], true),
      runGit(topLevel, ['remote', 'get-url', 'origin'], true),
      runGit(topLevel, ['status', '--porcelain=v1'], true),
    ]);
    const commonDirTrim = commonDirRaw.trim();
    const absCommon = commonDirTrim ? resolve(topLevel, commonDirTrim) : join(topLevel, '.git');
    const commonRepoRoot =
      basename(absCommon) === '.git'
        ? normalizeWorkspacePath(resolve(absCommon, '..')) || topLevel
        : topLevel;
    const isWorktree = commonRepoRoot !== topLevel;
    const branch = branchRaw.trim() && branchRaw.trim() !== 'HEAD' ? branchRaw.trim() : undefined;
    const gitUrl = originRaw.trim() || undefined;
    const dirtyCount = statusRaw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean).length;
    return {
      isGitRepo: true,
      repoRoot: topLevel,
      commonRepoRoot,
      branch,
      gitUrl,
      dirtyCount,
      isWorktree,
    };
  } catch {
    return { isGitRepo: false, repoRoot: norm, commonRepoRoot: norm, dirtyCount: 0, isWorktree: false };
  }
}

export interface DiscoveredProjectSummary extends ManagedProject {
  registered: boolean;
  isGitRepo: boolean;
  branch?: string;
  dirtyCount: number;
  activeTaskCount: number;
}

export async function listProjectsWithDiscovery(
  knownWorkspaces: string[],
  defaultCwd: string,
  apiBaseUrl?: string,
): Promise<DiscoveredProjectSummary[]> {
  const state = await loadDispatcherState(apiBaseUrl);
  const candidateRoots = new Set<string>();
  const registeredByRoot = new Map<string, ManagedProject>();

  for (const p of state.projects) {
    registeredByRoot.set(p.rootPath, p);
    candidateRoots.add(p.rootPath);
  }

  const excluded = new Set<string>([
    getDispatcherWorkspaceDir(),
    getQuickChatWorkspaceDir(),
  ]);

  // Add known workspaces + 1-level git repos under defaultCwd
  for (const ws of knownWorkspaces) {
    const norm = normalizeWorkspacePath(ws);
    if (!norm || excluded.has(norm) || isManagedWorktreePath(norm)) continue;
    candidateRoots.add(norm);
  }

  const normDefault = normalizeWorkspacePath(defaultCwd);
  if (normDefault && !excluded.has(normDefault)) {
    try {
      const entries = await readdir(normDefault, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const child = normalizeWorkspacePath(join(normDefault, entry.name));
        if (!child || excluded.has(child) || isManagedWorktreePath(child)) continue;
        if (existsSync(join(child, '.git'))) {
          candidateRoots.add(child);
        }
      }
    } catch {
      // Non-fatal: skip unreadable defaultCwd
    }
  }

  const activeCountByRepo = new Map<string, number>();
  for (const task of state.tasks) {
    if (task.status === 'archived') continue;
    const repoRoot = task.worktree?.repoRoot ?? task.projects[0]?.rootPath ?? task.cwd;
    activeCountByRepo.set(repoRoot, (activeCountByRepo.get(repoRoot) ?? 0) + 1);
  }

  const out: DiscoveredProjectSummary[] = [];
  const seenCommon = new Set<string>();

  for (const root of candidateRoots) {
    if (!existsSync(root)) continue;
    const git = await inspectGitDirectory(root);
    const canonicalRoot = git.isGitRepo ? git.commonRepoRoot : root;
    if (seenCommon.has(canonicalRoot)) continue;
    seenCommon.add(canonicalRoot);

    const reg = registeredByRoot.get(canonicalRoot) ?? registeredByRoot.get(root);
    const now = new Date().toISOString();
    out.push({
      id: reg?.id ?? `auto:${canonicalRoot}`,
      name: reg?.name ?? (basename(canonicalRoot) || canonicalRoot),
      rootPath: canonicalRoot,
      gitUrl: reg?.gitUrl ?? git.gitUrl,
      defaultBranch: reg?.defaultBranch ?? git.branch,
      description: reg?.description,
      createdAt: reg?.createdAt ?? now,
      updatedAt: reg?.updatedAt ?? now,
      registered: Boolean(reg),
      isGitRepo: git.isGitRepo,
      branch: git.branch,
      dirtyCount: git.dirtyCount,
      activeTaskCount: activeCountByRepo.get(canonicalRoot) ?? 0,
    });
  }

  return out.sort((a, b) => {
    if (a.activeTaskCount !== b.activeTaskCount) return b.activeTaskCount - a.activeTaskCount;
    if (a.registered !== b.registered) return a.registered ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function copyEnvFilesBestEffort(fromDir: string, toDir: string): Promise<string[]> {
  const copied: string[] = [];
  for (const name of ['.env', '.env.local', '.env.development.local']) {
    const src = join(fromDir, name);
    const dst = join(toDir, name);
    if (existsSync(src) && !existsSync(dst)) {
      try {
        await copyFile(src, dst);
        copied.push(name);
      } catch {
        // Ignore copy failure
      }
    }
  }
  return copied;
}

export async function prepareTaskWorkspace(
  input: PrepareWorkspaceInput,
  defaultCwd: string,
  apiBaseUrl?: string,
): Promise<PreparedWorkspaceResult> {
  const rawPath = input.path?.trim();
  const rawGitUrl = input.gitUrl?.trim();
  if (!rawPath && !rawGitUrl) {
    throw new Error('Either "path" or "gitUrl" is required');
  }

  let targetDir = '';
  let validatedGitUrl: string | undefined;

  if (rawGitUrl) {
    validatedGitUrl = validateGitUrl(rawGitUrl);
    const repoName = input.name?.trim()
      ? sanitizeSlug(input.name, 'repo')
      : inferRepoNameFromUrl(validatedGitUrl);
    const baseCloneParent = normalizeWorkspacePath(resolve(input.cloneDir?.trim() || defaultCwd)) || defaultCwd;
    targetDir = normalizeWorkspacePath(
      rawPath ? resolve(rawPath) : resolve(baseCloneParent, repoName),
    );
    const existingStat = await stat(targetDir).catch(() => null);
    if (existingStat) {
      if (!existingStat.isDirectory()) {
        throw new HttpError(400, `Target path exists and is not a directory: ${targetDir}`);
      }
    } else {
      await mkdir(resolve(targetDir, '..'), { recursive: true });
      await execFileAsync('git', ['clone', '--', validatedGitUrl, targetDir], {
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
    }
  } else if (rawPath) {
    targetDir = normalizeWorkspacePath(resolve(rawPath));
    const st = await stat(targetDir).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw new HttpError(400, `Directory does not exist: ${targetDir}`);
    }
  }

  const gitInfo = await inspectGitDirectory(targetDir);
  const canonicalRepoRoot = gitInfo.isGitRepo ? gitInfo.commonRepoRoot : targetDir;
  const projectName = input.name?.trim() || basename(canonicalRepoRoot) || canonicalRepoRoot;
  const gitUrl = validatedGitUrl ?? gitInfo.gitUrl;

  // Register/update project metadata atomically
  const filePath = getDispatcherFilePath();
  const { project, hasActiveTaskInRepo } = await serializeFileWrite(filePath, async () => {
    await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    const now = new Date().toISOString();
    const existingIdx = prev.projects.findIndex((p) => p.rootPath === canonicalRepoRoot);
    const nextProject: ManagedProject =
      existingIdx >= 0
        ? {
            ...prev.projects[existingIdx],
            name: input.name?.trim() || prev.projects[existingIdx].name,
            ...(gitUrl ? { gitUrl } : {}),
            ...(gitInfo.branch && !prev.projects[existingIdx].defaultBranch
              ? { defaultBranch: gitInfo.branch }
              : {}),
            ...(input.description?.trim() ? { description: input.description.trim() } : {}),
            updatedAt: now,
          }
        : {
            id: randomUUID(),
            name: projectName,
            rootPath: canonicalRepoRoot,
            ...(gitUrl ? { gitUrl } : {}),
            ...(gitInfo.branch ? { defaultBranch: gitInfo.branch } : {}),
            ...(input.description?.trim() ? { description: input.description.trim() } : {}),
            createdAt: now,
            updatedAt: now,
          };
    const nextProjects =
      existingIdx >= 0
        ? prev.projects.map((p, idx) => (idx === existingIdx ? nextProject : p))
        : [...prev.projects, nextProject];
    const activeInRepo = prev.tasks.some(
      (t) =>
        t.status !== 'archived' &&
        (t.cwd === canonicalRepoRoot || t.worktree?.repoRoot === canonicalRepoRoot),
    );
    const nextFile: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      projects: nextProjects,
    };
    await writeJsonAtomic(filePath, nextFile);
    return { project: nextProject, hasActiveTaskInRepo: activeInRepo };
  });

  const isolation = input.isolation ?? 'auto';
  const wantsWorktree =
    gitInfo.isGitRepo &&
    (isolation === 'worktree' ||
      (isolation === 'auto' && !gitInfo.isWorktree && (gitInfo.dirtyCount > 0 || hasActiveTaskInRepo)));

  let finalCwd = gitInfo.isGitRepo ? gitInfo.repoRoot : targetDir;
  let finalBranch = gitInfo.branch;
  let worktree: ManagedTaskWorktree | undefined;
  let copiedEnv: string[] = [];

  if (wantsWorktree) {
    const baseBranch = validateGitRef(input.baseBranch?.trim() || gitInfo.branch || 'HEAD');
    const slugBase = sanitizeSlug(input.taskSlug || 'task', 'task');
    const suffix = randomUUID().slice(0, 6);
    const slug = `${slugBase}-${suffix}`;
    const branchName = validateGitRef(`agy/${slug}`);
    const wtRoot = join(getManagedWorktreesRoot(), sanitizeSlug(project.name, 'project'));
    await mkdir(wtRoot, { recursive: true });
    const wtPath = normalizeWorkspacePath(resolve(wtRoot, slug));
    if (!isManagedWorktreePath(wtPath)) {
      throw new HttpError(400, 'Resolved worktree path escapes managed worktrees root');
    }

    await runGit(canonicalRepoRoot, ['worktree', 'add', '-b', branchName, wtPath, baseBranch]);
    copiedEnv = await copyEnvFilesBestEffort(canonicalRepoRoot, wtPath);

    finalCwd = wtPath;
    finalBranch = branchName;
    worktree = {
      repoRoot: canonicalRepoRoot,
      path: wtPath,
      branch: branchName,
      baseBranch,
    };
  }

  const contextLines = [
    `[Workspace Prepared by AGY Dispatcher]`,
    `- Project: ${project.name} (${canonicalRepoRoot})`,
    `- Working directory (cwd): ${finalCwd}`,
    ...(finalBranch ? [`- Git branch: ${finalBranch}${worktree ? ` (isolated worktree from ${worktree.baseBranch})` : ''}`] : []),
    ...(gitUrl ? [`- Remote: ${gitUrl}`] : []),
    ...(copiedEnv.length > 0 ? [`- Copied env files: ${copiedEnv.join(', ')}`] : []),
  ];

  return {
    project,
    cwd: finalCwd,
    repoRoot: canonicalRepoRoot,
    branch: finalBranch,
    baseBranch: worktree?.baseBranch,
    isGitRepo: gitInfo.isGitRepo,
    isWorktree: Boolean(worktree) || gitInfo.isWorktree,
    dirtyCount: worktree ? 0 : gitInfo.dirtyCount,
    gitUrl,
    ...(worktree ? { worktree } : {}),
    workspaceContext: contextLines.join('\n'),
  };
}

export async function stageTaskSession(
  input: StageTaskInput,
  apiBaseUrl?: string,
): Promise<{ task: ManagedTaskSession; state: DispatcherState }> {
  const cwd = normalizeWorkspacePath(resolve(input.cwd?.trim() || ''));
  if (!cwd) throw new HttpError(400, 'Expected non-empty cwd');
  const st = await stat(cwd).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new HttpError(400, `Task cwd does not exist: ${cwd}`);
  }
  const title = input.title?.trim().slice(0, MAX_TITLE_CHARS);
  if (!title) throw new HttpError(400, 'Expected non-empty task title');
  const initialPrompt = (input.initialPrompt ?? '').trim().slice(0, MAX_PROMPT_CHARS);
  if (!initialPrompt) throw new HttpError(400, 'Expected non-empty initialPrompt');
  if (
    input.recommendedTier !== undefined &&
    input.recommendedTier !== 'fast' &&
    input.recommendedTier !== 'balanced' &&
    input.recommendedTier !== 'deep'
  ) {
    throw new HttpError(400, 'Invalid recommendedTier');
  }

  // Only persist worktree metadata when its path is strictly confined within managed worktrees root.
  let sanitizedWorktree: ManagedTaskWorktree | undefined;
  if (input.worktree && typeof input.worktree === 'object') {
    const wtPath = normalizeWorkspacePath(resolve(String(input.worktree.path ?? '').trim()));
    const wtRepoRoot = normalizeWorkspacePath(resolve(String(input.worktree.repoRoot ?? '').trim()));
    const wtBranch = String(input.worktree.branch ?? '').trim();
    if (!wtPath || !wtRepoRoot || !wtBranch || !isManagedWorktreePath(wtPath)) {
      throw new HttpError(400, 'Worktree path must reside under managed worktrees directory');
    }
    sanitizedWorktree = {
      repoRoot: wtRepoRoot,
      path: wtPath,
      branch: wtBranch,
      ...(typeof input.worktree.baseBranch === 'string' && input.worktree.baseBranch.trim()
        ? { baseBranch: input.worktree.baseBranch.trim() }
        : {}),
    };
  }

  const gitInfo = await inspectGitDirectory(cwd);
  const projects: ManagedTaskProjectRef[] =
    input.projects && input.projects.length > 0
      ? sanitizeTaskProjectRefs(input.projects)
      : [
          {
            name: basename(gitInfo.commonRepoRoot) || basename(cwd) || cwd,
            rootPath: gitInfo.isGitRepo ? gitInfo.commonRepoRoot : cwd,
            ...(gitInfo.branch ? { branch: gitInfo.branch } : {}),
            ...(gitInfo.isWorktree ? { isWorktree: true } : {}),
            ...(gitInfo.gitUrl ? { gitUrl: gitInfo.gitUrl } : {}),
            role: 'primary',
          },
        ];

  const additionalDirectories = (input.additionalDirectories ?? [])
    .map((p) => normalizeWorkspacePath(resolve(p)))
    .filter((p) => Boolean(p) && p !== cwd);

  let workspaceContext = (input.workspaceContext ?? '').trim();
  if (additionalDirectories.length > 0) {
    const missingRefs = additionalDirectories.filter((d) => !workspaceContext.includes(d));
    if (missingRefs.length > 0) {
      workspaceContext = [
        workspaceContext,
        `- Reference directories: ${missingRefs.join(', ')}`,
      ]
        .filter(Boolean)
        .join('\n');
    }
  }
  workspaceContext = workspaceContext.slice(0, MAX_CONTEXT_CHARS);

  const filePath = getDispatcherFilePath();
  const result = await serializeFileWrite(filePath, async () => {
    const dispatcherCwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    const now = new Date().toISOString();
    const task: ManagedTaskSession = {
      taskId: randomUUID(),
      sessionId: null,
      status: 'staged',
      title,
      cwd,
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      projects,
      initialPrompt,
      workspaceContext,
      ...(input.recommendedTier ? { recommendedTier: input.recommendedTier } : {}),
      ...(sanitizedWorktree ? { worktree: sanitizedWorktree } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const nextFile: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      tasks: [task, ...prev.tasks],
    };
    await writeJsonAtomic(filePath, nextFile);
    return { task, state: { ...nextFile, cwd: dispatcherCwd } };
  });

  emitDispatcherEvent({
    type: 'task_staged',
    revision: result.state.revision,
    taskId: result.task.taskId,
    sessionId: null,
  });
  return result;
}

export async function updateTaskSession(
  taskId: string,
  patch: UpdateTaskPatch,
  apiBaseUrl?: string,
): Promise<{ task: ManagedTaskSession; state: DispatcherState }> {
  const cleanId = taskId.trim();
  if (!cleanId) throw new HttpError(400, 'Expected taskId');
  if (
    patch.status !== undefined &&
    patch.status !== 'staged' &&
    patch.status !== 'active' &&
    patch.status !== 'archived'
  ) {
    throw new HttpError(400, 'Invalid status');
  }
  if (patch.sessionId !== undefined && patch.sessionId !== null) {
    if (
      typeof patch.sessionId !== 'string' ||
      !patch.sessionId.trim() ||
      patch.sessionId.trim().startsWith('draft:')
    ) {
      throw new HttpError(400, 'Invalid sessionId');
    }
  }
  if (
    patch.recommendedTier !== undefined &&
    patch.recommendedTier !== 'fast' &&
    patch.recommendedTier !== 'balanced' &&
    patch.recommendedTier !== 'deep'
  ) {
    throw new HttpError(400, 'Invalid recommendedTier');
  }

  const filePath = getDispatcherFilePath();
  const result = await serializeFileWrite(filePath, async () => {
    const dispatcherCwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    const idx = prev.tasks.findIndex((t) => t.taskId === cleanId);
    if (idx < 0) throw new HttpError(404, `Task not found: ${cleanId}`);
    const cur = prev.tasks[idx];
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? cur.status;
    const normalizedSessionId =
      patch.sessionId === undefined
        ? cur.sessionId
        : patch.sessionId === null
          ? null
          : patch.sessionId.trim();
    const next: ManagedTaskSession = {
      ...cur,
      status: nextStatus,
      sessionId: normalizedSessionId,
      ...(typeof patch.title === 'string' && patch.title.trim()
        ? { title: patch.title.trim().slice(0, MAX_TITLE_CHARS) }
        : {}),
      ...(typeof patch.initialPrompt === 'string'
        ? { initialPrompt: patch.initialPrompt.slice(0, MAX_PROMPT_CHARS) }
        : {}),
      ...(typeof patch.workspaceContext === 'string'
        ? { workspaceContext: patch.workspaceContext.slice(0, MAX_CONTEXT_CHARS) }
        : {}),
      ...(patch.recommendedTier ? { recommendedTier: patch.recommendedTier } : {}),
      ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
      ...(nextStatus === 'active' && !cur.startedAt && !patch.startedAt ? { startedAt: now } : {}),
      ...(nextStatus === 'archived' && !cur.archivedAt ? { archivedAt: now } : {}),
      ...(patch.archivedAt === null || nextStatus !== 'archived' ? { archivedAt: undefined } : {}),
      updatedAt: now,
    };
    const nextTasks = prev.tasks.map((t, i) => (i === idx ? next : t));
    const nextFile: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      tasks: nextTasks,
    };
    await writeJsonAtomic(filePath, nextFile);
    return { task: next, state: { ...nextFile, cwd: dispatcherCwd } };
  });

  emitDispatcherEvent({
    type: 'task_updated',
    revision: result.state.revision,
    taskId: result.task.taskId,
    sessionId: result.task.sessionId,
  });
  return result;
}

export async function renameManagedTaskBySessionId(
  sessionId: string,
  title: string,
  apiBaseUrl?: string,
): Promise<ManagedTaskSession | null> {
  const cleanSid = sessionId.trim();
  const cleanTitle = title.trim().slice(0, MAX_TITLE_CHARS);
  if (!cleanSid || !cleanTitle) return null;
  const filePath = getDispatcherFilePath();
  const updated = await serializeFileWrite(filePath, async () => {
    await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    const idx = prev.tasks.findIndex((t) => t.sessionId === cleanSid);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    const nextTask: ManagedTaskSession = { ...prev.tasks[idx], title: cleanTitle, updatedAt: now };
    const nextFile: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      tasks: prev.tasks.map((t, i) => (i === idx ? nextTask : t)),
    };
    await writeJsonAtomic(filePath, nextFile);
    return { task: nextTask, revision: nextFile.revision };
  });
  if (updated) {
    emitDispatcherEvent({
      type: 'task_updated',
      revision: updated.revision,
      taskId: updated.task.taskId,
      sessionId: updated.task.sessionId,
    });
    return updated.task;
  }
  return null;
}

export async function deleteTaskSession(
  taskId: string,
  options: { removeWorktree?: boolean; force?: boolean } = {},
  apiBaseUrl?: string,
): Promise<{ state: DispatcherState; worktreeRemoved: boolean }> {
  const cleanId = taskId.trim();
  if (!cleanId) throw new HttpError(400, 'Expected taskId');
  const filePath = getDispatcherFilePath();

  const result = await serializeFileWrite(filePath, async () => {
    const dispatcherCwd = await ensureDispatcherWorkspaceFiles(apiBaseUrl);
    const prev = await readPersistedDispatcher(filePath, true);
    const existing = prev.tasks.find((t) => t.taskId === cleanId);
    if (!existing) throw new HttpError(404, `Task not found: ${cleanId}`);

    let worktreeRemoved = false;
    if (options.removeWorktree && existing.worktree) {
      const wtPath = normalizeWorkspacePath(resolve(existing.worktree.path));
      if (!isManagedWorktreePath(wtPath)) {
        throw new HttpError(400, 'Refusing to remove worktree outside managed worktrees directory');
      }
      if (existing.status === 'active' && !options.force) {
        throw new HttpError(400, 'Refusing to remove worktree of an active task without force=true');
      }
      if (existsSync(wtPath)) {
        const wtInfo = await inspectGitDirectory(wtPath);
        if (wtInfo.dirtyCount > 0 && !options.force) {
          throw new HttpError(
            409,
            `Refusing to remove dirty worktree (${wtInfo.dirtyCount} uncommitted changes). Pass force=true to override.`,
          );
        }
        const args = options.force
          ? ['worktree', 'remove', '--force', wtPath]
          : ['worktree', 'remove', wtPath];
        await runGit(existing.worktree.repoRoot, args);
        worktreeRemoved = true;
      }
    }

    const nextFile: PersistedDispatcherFile = {
      ...prev,
      revision: prev.revision + 1,
      tasks: prev.tasks.filter((t) => t.taskId !== cleanId),
    };
    await writeJsonAtomic(filePath, nextFile);
    return {
      existing,
      worktreeRemoved,
      state: { ...nextFile, cwd: dispatcherCwd },
    };
  });

  emitDispatcherEvent({
    type: 'task_removed',
    revision: result.state.revision,
    taskId: cleanId,
    sessionId: result.existing.sessionId,
  });
  return { state: result.state, worktreeRemoved: result.worktreeRemoved };
}

export function parseRelativeOrIsoTime(raw: string | null): number | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const rel = /^(\d+)\s*(m|min|h|hr|d|w)$/i.exec(trimmed);
  if (rel) {
    const amount = Number.parseInt(rel[1], 10);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 'm' || unit === 'min'
        ? 60_000
        : unit === 'h' || unit === 'hr'
          ? 3_600_000
          : unit === 'd'
            ? 86_400_000
            : 7 * 86_400_000;
    return Date.now() - amount * mult;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}
