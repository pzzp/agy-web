import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

declare const __AGY_WEB_VERSION__: string | undefined;
declare const __AGY_WEB_COMMIT__: string | undefined;
declare const __AGY_WEB_BUILD_DATE__: string | undefined;
declare const __AGY_WEB_COMPILED__: boolean | undefined;

export interface BuildInfo {
  version: string;
  commit: string;
  buildDate: string;
  compiled: boolean;
  runtime: string;
  platform: string;
}

let cachedBuildInfo: BuildInfo | null = null;

function readSourcePackageVersion(repoRoot: string): string {
  for (const rel of ['apps/agy-web/package.json', 'packages/server/package.json']) {
    try {
      const raw = JSON.parse(readFileSync(join(repoRoot, rel), 'utf-8')) as { version?: unknown };
      if (typeof raw.version === 'string' && raw.version.trim()) {
        return raw.version.trim();
      }
    } catch {
      // Ignore missing package.json when invoked outside the monorepo
    }
  }
  return '0.1.0';
}

function readGitCommit(repoRoot: string): string {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (!sha) return 'dev';
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'dev';
  }
}

function detectRuntime(): string {
  const bunVer = (globalThis as { Bun?: { version?: string } }).Bun?.version;
  if (typeof bunVer === 'string' && bunVer) {
    return `bun ${bunVer}`;
  }
  return `node ${process.versions.node}`;
}

export function getBuildInfo(): BuildInfo {
  if (cachedBuildInfo) return cachedBuildInfo;

  const compiled = typeof __AGY_WEB_COMPILED__ === 'boolean' && __AGY_WEB_COMPILED__;
  const definedVersion = typeof __AGY_WEB_VERSION__ === 'string' ? __AGY_WEB_VERSION__.trim() : '';
  const definedCommit = typeof __AGY_WEB_COMMIT__ === 'string' ? __AGY_WEB_COMMIT__.trim() : '';
  const definedDate =
    typeof __AGY_WEB_BUILD_DATE__ === 'string' ? __AGY_WEB_BUILD_DATE__.trim() : '';

  let version = definedVersion;
  let commit = definedCommit;
  if (!compiled && (!version || !commit)) {
    const dir = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(dir, '../../..');
    if (!version) version = readSourcePackageVersion(repoRoot);
    if (!commit) commit = readGitCommit(repoRoot);
  }

  cachedBuildInfo = {
    version: version || '0.1.0',
    commit: commit || 'dev',
    buildDate: definedDate,
    compiled,
    runtime: detectRuntime(),
    platform: `${process.platform}/${process.arch}`,
  };
  return cachedBuildInfo;
}

export function formatBuildVersion(info: BuildInfo = getBuildInfo()): string {
  const meta: string[] = [];
  if (info.commit) meta.push(info.commit);
  if (info.buildDate) meta.push(info.buildDate.slice(0, 10));
  else if (!info.compiled) meta.push('source');
  return meta.length > 0 ? `${info.version} (${meta.join(', ')})` : info.version;
}
