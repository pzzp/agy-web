export type MonacoModule = typeof import('monaco-editor');

let monacoPromise: Promise<MonacoModule> | null = null;

function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk/i.test(
    msg,
  );
}

export function loadMonaco(): Promise<MonacoModule> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = import('monaco-editor').catch((err: unknown) => {
    monacoPromise = null;
    if (isChunkLoadError(err)) {
      throw new Error('Frontend assets were updated. Please reload the page to open the editor.');
    }
    throw new Error('monaco-editor is not installed. Install it as a peer dependency.');
  });
  return monacoPromise;
}
