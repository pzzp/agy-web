/**
 * Shared file-type classification matching what `FileViewer` can display:
 * - Plain text / source code / config / Markdown (Monaco editor + Markdown preview)
 * - Images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.ico`, `.bmp`)
 * - PDF (`.pdf`)
 * - Video (`.mp4`, `.webm`, `.mov`, `.mkv`)
 * - Audio (`.mp3`, `.wav`, `.ogg`, `.m4a`, `.flac`)
 *
 * Known binary formats outside these rich-preview sets (Office documents,
 * archives, compiled binaries, databases, fonts, etc.) are treated as
 * non-viewable so attachment chips only offer click-to-view for supported files.
 */

export const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp',
]);
export const PDF_EXTENSIONS = new Set(['.pdf']);
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.mkv']);
export const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);

const NON_VIEWABLE_BINARY_EXTENSIONS = new Set([
  // Archives & compressed packages
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.zst', '.lz4',
  // Office / binary documents
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
  '.pages', '.numbers', '.key', '.epub',
  // Executables, libraries, bytecode, installers
  '.exe', '.dll', '.so', '.dylib', '.a', '.o', '.obj', '.bin', '.elf', '.wasm',
  '.class', '.jar', '.war', '.pyc', '.pyo', '.whl', '.deb', '.rpm', '.dmg',
  '.iso', '.img', '.apk', '.ipa', '.msi', '.appimage',
  // Databases & binary scientific / ML checkpoints
  '.sqlite', '.sqlite3', '.db', '.parquet', '.arrow', '.pickle', '.pkl',
  '.pt', '.pth', '.onnx', '.safetensors', '.gguf', '.ckpt', '.npy', '.npz',
  '.h5', '.hdf5', '.pb',
  // Fonts
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  // Unsupported raster/vector/media binary formats
  '.avi', '.wmv', '.flv', '.psd', '.ai', '.eps', '.tiff', '.tif', '.heic', '.heif', '.raw',
]);

export function getExtLower(filePath: string): string {
  const clean = filePath.split(/[?#]/, 1)[0];
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf('.');
  // Dotfiles without a second dot (e.g. `.gitignore`, `.env`) have no extension
  return dot > 0 ? lower.slice(dot) : '';
}

export function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(getExtLower(filePath));
}

export function isPdfPath(filePath: string): boolean {
  return PDF_EXTENSIONS.has(getExtLower(filePath));
}

export function isVideoPath(filePath: string): boolean {
  return VIDEO_EXTENSIONS.has(getExtLower(filePath));
}

export function isAudioPath(filePath: string): boolean {
  return AUDIO_EXTENSIONS.has(getExtLower(filePath));
}

export function isCsvPath(filePath: string): boolean {
  return getExtLower(filePath) === '.csv';
}

export function isTsvPath(filePath: string): boolean {
  return getExtLower(filePath) === '.tsv';
}

function isViewableMimeType(mimeType?: string | null): boolean | null {
  if (!mimeType) return null;
  const normalized = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!normalized) return null;
  if (
    normalized.startsWith('text/') ||
    normalized === 'application/json' ||
    normalized === 'application/xml' ||
    normalized === 'application/javascript' ||
    normalized === 'application/typescript' ||
    normalized === 'application/x-javascript' ||
    normalized === 'application/x-typescript' ||
    normalized === 'application/x-yaml' ||
    normalized === 'application/yaml' ||
    normalized === 'application/toml' ||
    normalized === 'application/sql' ||
    normalized === 'application/x-sh' ||
    normalized === 'application/xhtml+xml' ||
    normalized === 'application/pdf' ||
    normalized.endsWith('+json') ||
    normalized.endsWith('+xml') ||
    normalized.startsWith('image/') ||
    normalized.startsWith('video/') ||
    normalized.startsWith('audio/')
  ) {
    return true;
  }
  if (
    normalized === 'application/zip' ||
    normalized === 'application/gzip' ||
    normalized === 'application/x-tar' ||
    normalized === 'application/x-7z-compressed' ||
    normalized === 'application/vnd.rar' ||
    normalized === 'application/msword' ||
    normalized.startsWith('application/vnd.openxmlformats-officedocument.') ||
    normalized.startsWith('application/vnd.ms-') ||
    normalized.startsWith('application/vnd.oasis.opendocument.') ||
    normalized === 'application/wasm' ||
    normalized === 'application/java-archive' ||
    normalized.startsWith('font/')
  ) {
    return false;
  }
  return null;
}

/**
 * Return true when `FileViewer` can open and display the given file path / MIME type.
 */
export function isViewableInFileViewer(
  filePath: string,
  mimeType?: string | null,
): boolean {
  if (!filePath || !filePath.trim()) return false;
  if (
    isImagePath(filePath) ||
    isPdfPath(filePath) ||
    isVideoPath(filePath) ||
    isAudioPath(filePath)
  ) {
    return true;
  }
  const ext = getExtLower(filePath);
  if (ext && NON_VIEWABLE_BINARY_EXTENSIONS.has(ext)) {
    return false;
  }
  const byMime = isViewableMimeType(mimeType);
  if (byMime !== null) {
    return byMime;
  }
  // Extensionless files (Makefile, Dockerfile, LICENSE, .env) and code/text
  // extensions default to Monaco plain-text/code viewing.
  return true;
}
