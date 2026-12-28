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
import { deflateRawSync } from 'node:zlib';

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
    shell: process.platform === 'win32' && cmd === 'pnpm',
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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipArchive(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const checksum = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // Local file header signature
    local.writeUInt16LE(20, 4); // Version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // Compression: Deflate
    local.writeUInt16LE(0, 10); // Mod time (00:00:00)
    local.writeUInt16LE(0x0021, 12); // Mod date (1980-01-01, valid MS-DOS minimum)
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // Extra length
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0); // Central directory signature
    central.writeUInt16LE(20, 4); // Version made by
    central.writeUInt16LE(20, 6); // Version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    central.writeUInt16LE(8, 10); // Compression: Deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // Extra length
    central.writeUInt16LE(0, 32); // Comment length
    central.writeUInt16LE(0, 34); // Disk number
    central.writeUInt16LE(0, 36); // Internal attrs
    central.writeUInt32LE(0, 38); // External attrs
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function packageBrowserExtensionZip(): void {
  if (!existsSync(extSourceDir)) {
    console.warn('[build-release] Browser bridge extension directory not found; skipping zip.');
    return;
  }
  const files = collectFiles(extSourceDir);
  const entries = files.map((full) => {
    const rel = relative(extSourceDir, full).split('\\').join('/');
    return { name: `agy-web-browser-bridge/${rel}`, data: readFileSync(full) };
  });
  const archive = buildZipArchive(entries);
  writeFileSync(extZipPath, archive);
  console.log(
    `[build-release] Packaged ${entries.length} extension files into ${relative(repoRoot, extZipPath)} (${(archive.length / 1024).toFixed(1)} KiB)`,
  );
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
