import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, copyFile, lstat, mkdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

interface LockToken {
  active: boolean;
}

const fileWriteQueues = new Map<string, Promise<void>>();
const heldFileLocks = new AsyncLocalStorage<Map<string, LockToken>>();

/**
 * Serialize asynchronous read-modify-write operations targeting the same
 * resolved file path. Re-entrant for nested calls on the same async execution
 * context (e.g. `writeJsonAtomic` called inside `serializeFileWrite`).
 */
export function serializeFileWrite<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const held = heldFileLocks.getStore();
  if (held?.get(key)?.active) {
    return Promise.resolve().then(() => fn());
  }

  const prev = fileWriteQueues.get(key) ?? Promise.resolve();
  const nextHeld = new Map<string, LockToken>();
  if (held) {
    for (const [heldKey, token] of held) {
      if (token.active) {
        nextHeld.set(heldKey, token);
      }
    }
  }
  const token: LockToken = { active: true };
  nextHeld.set(key, token);

  const run = prev.catch(() => {}).then(() =>
    heldFileLocks.run(nextHeld, async () => {
      try {
        return await fn();
      } finally {
        token.active = false;
        nextHeld.delete(key);
      }
    }),
  );
  const sentinel = run.then(
    () => undefined,
    () => undefined,
  );
  fileWriteQueues.set(key, sentinel);
  void sentinel.finally(() => {
    if (fileWriteQueues.get(key) === sentinel) {
      fileWriteQueues.delete(key);
    }
  });

  return run;
}

/**
 * Atomically write JSON to `filePath` via a sibling temp file + `rename`,
 * serialized per resolved path, preserving symlinks and existing file
 * permission bits (e.g. `0600`), and cleaning up the temp file on any
 * write/rename failure.
 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const resolved = resolve(filePath);
  return serializeFileWrite(resolved, async () => {
    let targetPath = resolved;
    try {
      const linkInfo = await lstat(resolved);
      if (linkInfo.isSymbolicLink()) {
        try {
          targetPath = await realpath(resolved);
        } catch {
          // Dangling symlink: fall back to the symlink path itself.
          targetPath = resolved;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        // Proceed with write; any fatal directory/permission error will surface below.
      }
    }

    const doWrite = async () => {
      await mkdir(dirname(targetPath), { recursive: true });

      let existingMode: number | undefined;
      try {
        const info = await stat(targetPath);
        existingMode = info.mode & 0o777;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          // Proceed with write; any fatal directory/permission error will surface below.
        }
      }

      const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
      const payload = JSON.stringify(data, null, 2) + '\n';

      try {
        await writeFile(
          tmpPath,
          payload,
          process.platform !== 'win32' && existingMode !== undefined
            ? { encoding: 'utf-8', mode: existingMode }
            : 'utf-8',
        );
        if (process.platform !== 'win32' && existingMode !== undefined) {
          await chmod(tmpPath, existingMode);
        }
        let renamed = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await rename(tmpPath, targetPath);
            renamed = true;
            break;
          } catch (renameErr) {
            const code = (renameErr as NodeJS.ErrnoException)?.code;
            if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
              await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
              continue;
            }
            throw renameErr;
          }
        }
        if (!renamed) {
          await copyFile(tmpPath, targetPath);
          await unlink(tmpPath).catch(() => {});
        }
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
    };

    if (targetPath !== resolved) {
      await serializeFileWrite(targetPath, doWrite);
    } else {
      await doWrite();
    }
  });
}
