import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcLauncher = join(root, 'src', 'launcher');
const dstLauncher = join(root, 'dist', 'launcher');

if (existsSync(srcLauncher)) {
  mkdirSync(dstLauncher, { recursive: true });
  cpSync(srcLauncher, dstLauncher, { recursive: true });
}
