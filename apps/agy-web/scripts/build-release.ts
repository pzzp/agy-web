#!/usr/bin/env bun
/**
 * Builds the standalone native `agy-web` executable via `bun build --compile`.
 *
 * Pipeline:
 * 1. Build frontend packages (@acp-components/core, @acp-components/react, @acp-components/demo)
 *    unless `--skip-web` is passed.
 * 2. Package `examples/browser-bridge-extension/` into `examples/browser-bridge-extension.zip`.
 * 3. Generate a temporary `apps/agy-web/src/embeddedAssets.ts` importing every static file
 *    and the extension zip via `with { type: 'file' }` so Bun embeds them in the binary.
 * 4. Compile `apps/agy-web/src/cli.ts` into `dist/agy-web` (or `--outfile <path>`).
 * 5. Always restore the clean development stub in `apps/agy-web/src/embeddedAssets.ts`.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const demoDistDir = join(repoRoot, 'examples/demo/dist');
const extSourceDir = join(repoRoot, 'examples/browser-bridge-extension');
const extZipPath = join(repoRoot, 'examples/browser-bridge-extension.zip');
const embeddedAssetsPath = join(repoRoot, 'apps/agy-web/src/embeddedAssets.ts');
const cliEntryPath = join(repoRoot, 'apps/agy-web/src/cli.ts');

function parseArgs(argv: string[]) {
  let skipWeb = false;
  let outfile = '';
  let target = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-web') {
      skipWeb = true;
    } else if (a === '--outfile' && argv[i + 1]) {
      outfile = resolve(argv[++i]);
    } else if (a.startsWith('--outfile=')) {
      outfile = resolve(a.slice('--outfile='.length));
    } else if (a === '--target' && argv[i + 1]) {
      target = argv[++i];
    } else if (a.startsWith('--target=')) {
      target = a.slice('--target='.length);
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage: bun apps/agy-web/scripts/build-release.ts [options]

Options:
  --skip-web          Reuse existing examples/demo/dist without rebuilding frontend
  --outfile <path>    Output binary path (default: dist/agy-web or dist/agy-web.exe)
  --target <target>   Bun cross-compile target:
                        bun-linux-x64 | bun-windows-x64 | bun-darwin-arm64 | all
                      ("all" builds both dist/agy-web and dist/agy-web.exe)
`);
      process.exit(0);
    }
  }
  return { skipWeb, outfile, target };
}

interface BuildTargetSpec {
  target?: string;
  outfile: string;
}

function resolveBuildSpecs(target: string, explicitOutfile: string): BuildTargetSpec[] {
  if (target === 'all') {
    if (explicitOutfile) {
      throw new Error('--outfile cannot be combined with --target all');
    }
    return [
      { target: 'bun-linux-x64', outfile: join(repoRoot, 'dist/agy-web') },
      { target: 'bun-windows-x64', outfile: join(repoRoot, 'dist/agy-web.exe') },
    ];
  }
  const isWinTarget =
    target.includes('windows') || (!target && process.platform === 'win32');
  const defaultOutfile = join(repoRoot, isWinTarget ? 'dist/agy-web.exe' : 'dist/agy-web');
  return [
    {
      ...(target ? { target } : {}),
      outfile: explicitOutfile || defaultOutfile,
    },
  ];
}

function runOrFail(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): void {
  console.log(`[build-release] $ ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd,
    env: env ?? process.env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status ?? res.signal}): ${cmd} ${args.join(' ')}`);
  }
}

function collectFiles(dir: string, out: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function packageBrowserExtensionZip(): void {
  if (!existsSync(extSourceDir)) {
    console.warn('[build-release] Browser bridge extension directory not found; skipping zip.');
    return;
  }
  const pyCode = `
import os, sys, zipfile
src = sys.argv[1]
dst = sys.argv[2]
prefix = 'agy-web-browser-bridge'
with zipfile.ZipFile(dst, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        files.sort()
        for name in files:
            if name == '.DS_Store':
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, src)
            zf.write(full, os.path.join(prefix, rel))
`;
  runOrFail('python3', ['-c', pyCode, extSourceDir, extZipPath], repoRoot);
}

function resolveBuildMetadata(): { version: string; commit: string; buildDate: string } {
  let version = process.env.AGY_WEB_VERSION?.trim() || '';
  if (!version) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(repoRoot, 'apps/agy-web/package.json'), 'utf-8'),
      ) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version.trim()) {
        version = pkg.version.trim();
      }
    } catch {
      // Fallback below
    }
  }
  const tagRes = spawnSync('git', ['describe', '--tags', '--exact-match', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  if (!process.env.AGY_WEB_VERSION && tagRes.status === 0 && tagRes.stdout.trim()) {
    version = tagRes.stdout.trim().replace(/^v/, '');
  }

  const shaRes = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  let commit = shaRes.status === 0 && shaRes.stdout.trim() ? shaRes.stdout.trim() : 'dev';
  const dirtyRes = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  if (dirtyRes.status === 0 && dirtyRes.stdout.trim()) {
    commit = `${commit}-dirty`;
  }

  return {
    version: version || '0.1.0',
    commit,
    buildDate: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

function generateEmbeddedManifest(assetFiles: string[], includeExtZip: boolean): string {
  const lines: string[] = [
    '// AUTO-GENERATED by apps/agy-web/scripts/build-release.ts — do not commit.',
  ];
  const srcDir = dirname(embeddedAssetsPath);
  const mapEntries: string[] = [];

  assetFiles.forEach((absPath, idx) => {
    const relImport = relative(srcDir, absPath).split('\\').join('/');
    const importSpec = relImport.startsWith('.') ? relImport : `./${relImport}`;
    const urlPath = `/${relative(demoDistDir, absPath).split('\\').join('/')}`;
    lines.push(`import asset_${idx} from ${JSON.stringify(importSpec)} with { type: 'file' };`);
    mapEntries.push(`  [${JSON.stringify(urlPath)}, asset_${idx}],`);
  });

  if (includeExtZip) {
    const relZip = relative(srcDir, extZipPath).split('\\').join('/');
    const zipSpec = relZip.startsWith('.') ? relZip : `./${relZip}`;
    lines.push(`import extZip from ${JSON.stringify(zipSpec)} with { type: 'file' };`);
  }

  lines.push('');
  lines.push('export const EMBEDDED_ASSETS = new Map<string, string>([');
  lines.push(...mapEntries);
  lines.push(']);');
  lines.push(
    includeExtZip
      ? 'export const EMBEDDED_EXTENSION_ZIP: string | null = extZip;'
      : 'export const EMBEDDED_EXTENSION_ZIP: string | null = null;',
  );
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const { skipWeb, outfile, target } = parseArgs(process.argv.slice(2));
  const specs = resolveBuildSpecs(target, outfile);

  if (!skipWeb) {
    runOrFail('pnpm', ['--filter', '@acp-components/core', 'build'], repoRoot);
    runOrFail('pnpm', ['--filter', '@acp-components/react', 'build'], repoRoot);
    runOrFail('pnpm', ['--filter', '@acp-components/demo', 'build'], repoRoot);
  }

  if (!existsSync(join(demoDistDir, 'index.html'))) {
    throw new Error(`Frontend build missing: ${join(demoDistDir, 'index.html')}`);
  }

  packageBrowserExtensionZip();

  const assetFiles = collectFiles(demoDistDir);
  const includeExtZip = existsSync(extZipPath);
  console.log(
    `[build-release] Embedding ${assetFiles.length} static files${includeExtZip ? ' + browser-bridge-extension.zip' : ''}...`,
  );

  const originalStub = readFileSync(embeddedAssetsPath, 'utf-8');
  let restored = false;
  const restoreStub = () => {
    if (restored) return;
    restored = true;
    try {
      writeFileSync(embeddedAssetsPath, originalStub, 'utf-8');
    } catch {
      // Best-effort restore
    }
  };
  process.on('SIGINT', () => {
    restoreStub();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    restoreStub();
    process.exit(143);
  });

  const buildMeta = resolveBuildMetadata();
  console.log(
    `[build-release] Version: ${buildMeta.version} (${buildMeta.commit}, ${buildMeta.buildDate})`,
  );

  try {
    writeFileSync(embeddedAssetsPath, generateEmbeddedManifest(assetFiles, includeExtZip), 'utf-8');
    for (const spec of specs) {
      mkdirSync(dirname(spec.outfile), { recursive: true });
      const compileArgs = [
        'build',
        '--compile',
        '--minify',
        '--define',
        `__AGY_WEB_VERSION__=${JSON.stringify(buildMeta.version)}`,
        '--define',
        `__AGY_WEB_COMMIT__=${JSON.stringify(buildMeta.commit)}`,
        '--define',
        `__AGY_WEB_BUILD_DATE__=${JSON.stringify(buildMeta.buildDate)}`,
        '--define',
        '__AGY_WEB_COMPILED__=true',
        cliEntryPath,
        '--outfile',
        spec.outfile,
      ];
      if (spec.target) compileArgs.push('--target', spec.target);
      runOrFail(process.execPath, compileArgs, repoRoot);
    }
  } finally {
    restoreStub();
  }

  for (const spec of specs) {
    const st = statSync(spec.outfile);
    const sha256 = createHash('sha256').update(readFileSync(spec.outfile)).digest('hex');
    const mb = (st.size / (1024 * 1024)).toFixed(2);
    console.log(`[build-release] Built ${spec.outfile} (${mb} MiB)`);
    console.log(`[build-release] sha256: ${sha256}`);
  }
}

main().catch((err) => {
  console.error('[build-release] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
