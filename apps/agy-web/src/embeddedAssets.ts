/**
 * Default development stub — empty embedded asset table so running from source
 * serves static files directly from disk. During `bun scripts/build-release.ts`,
 * a generated manifest with `import ... with { type: 'file' }` replaces this
 * module inside the compiled single-file `agy-web` executable.
 */
export const EMBEDDED_ASSETS = new Map<string, string>();
export const EMBEDDED_EXTENSION_ZIP: string | null = null;
