import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getAgyWebConfigDir } from './agyWebConfig.js';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';

export interface SharedImageAttachment {
  name?: string;
  mimeType: string;
  dataUrl: string;
}

export interface SharedToolSummary {
  title: string;
  status: string;
}

export interface SharedMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: SharedImageAttachment[];
  attachments?: string[];
  thought?: string;
  toolSummaries?: SharedToolSummary[];
}

export interface SessionShareSummary {
  shareId: string;
  sessionId: string;
  title: string;
  /** When false, the title is omitted from the public share page and Markdown export. Defaults to true. */
  showTitle?: boolean;
  createdAt: string;
  updatedAt?: string;
  messageCount: number;
}

export interface SessionShareSnapshot extends SessionShareSummary {
  version: 1;
  messages: SharedMessage[];
  /** Private UI selection state used to restore checkboxes when updating a share in place. */
  selectedBlockIds?: string[];
}

export interface PublicSessionShareSnapshot {
  version: 1;
  shareId: string;
  title: string;
  showTitle?: boolean;
  createdAt: string;
  updatedAt?: string;
  messageCount: number;
  messages: SharedMessage[];
}

export interface CreateSessionShareInput {
  sessionId: string;
  title: string;
  showTitle?: boolean;
  messages: SharedMessage[];
  selectedBlockIds?: string[];
}

export interface UpdateSessionShareInput {
  title?: string;
  showTitle?: boolean;
  messages: SharedMessage[];
  selectedBlockIds?: string[];
}

const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_MESSAGES_PER_SHARE = 2000;
const MAX_TITLE_CHARS = 240;

export function isValidShareId(shareId: string): boolean {
  return SHARE_ID_RE.test(shareId);
}

export function getSharesDir(): string {
  const override = process.env.AGY_WEB_SHARES_DIR?.trim();
  if (override) return override;
  return join(getAgyWebConfigDir(), 'shares');
}

function getIndexPath(): string {
  return join(getSharesDir(), 'index.json');
}

function getSnapshotPath(shareId: string): string {
  return join(getSharesDir(), `${shareId}.json`);
}

const ALLOWED_RASTER_IMAGE_MIME_RE =
  /^image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i;
const ALLOWED_RASTER_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,/i;

function mimeToImageExt(mimeType: string): string | null {
  switch (mimeType.trim().toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    case 'image/avif':
      return 'avif';
    case 'image/bmp':
      return 'bmp';
    case 'image/x-icon':
    case 'image/vnd.microsoft.icon':
      return 'ico';
    default:
      return null;
  }
}

function sanitizeImage(raw: unknown): SharedImageAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const mimeType = typeof obj.mimeType === 'string' ? obj.mimeType.trim() : '';
  const dataUrl = typeof obj.dataUrl === 'string' ? obj.dataUrl.trim() : '';
  if (
    !ALLOWED_RASTER_IMAGE_MIME_RE.test(mimeType) ||
    !ALLOWED_RASTER_IMAGE_DATA_URL_RE.test(dataUrl)
  ) {
    return null;
  }
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 200) : undefined;
  return { ...(name ? { name } : {}), mimeType, dataUrl };
}

function sanitizeToolSummary(raw: unknown): SharedToolSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (!title) return null;
  const status = typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim() : 'completed';
  return { title: title.slice(0, 300), status: status.slice(0, 40) };
}

function sanitizeMessages(raw: unknown): SharedMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedMessage[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_MESSAGES_PER_SHARE; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const role = obj.role === 'user' || obj.role === 'assistant' ? obj.role : null;
    if (!role) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 120) : `m-${i}`;
    const text = typeof obj.text === 'string' ? obj.text : '';
    const images = Array.isArray(obj.images)
      ? obj.images.map(sanitizeImage).filter((v): v is SharedImageAttachment => v !== null)
      : [];
    const attachments = Array.isArray(obj.attachments)
      ? obj.attachments
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim().slice(0, 200))
      : [];
    const thought =
      typeof obj.thought === 'string' && obj.thought.trim() ? obj.thought.trim() : undefined;
    const toolSummaries = Array.isArray(obj.toolSummaries)
      ? obj.toolSummaries
          .map(sanitizeToolSummary)
          .filter((v): v is SharedToolSummary => v !== null)
      : [];

    if (
      !text.trim() &&
      images.length === 0 &&
      attachments.length === 0 &&
      !thought &&
      toolSummaries.length === 0
    ) {
      continue;
    }

    out.push({
      id,
      role,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(thought ? { thought } : {}),
      ...(toolSummaries.length > 0 ? { toolSummaries } : {}),
    });
  }
  return out;
}

function sanitizeSelectedBlockIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 160);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_MESSAGES_PER_SHARE * 4) break;
  }
  return out.length > 0 ? out : undefined;
}

async function readIndexFile(): Promise<SessionShareSummary[]> {
  const indexPath = getIndexPath();
  let raw: string;
  try {
    raw = await readFile(indexPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new SyntaxError('Expected JSON array in session shares index');
  }
  const out: SessionShareSummary[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<SessionShareSummary>;
    if (
      typeof rec.shareId === 'string' &&
      isValidShareId(rec.shareId) &&
      typeof rec.sessionId === 'string' &&
      typeof rec.title === 'string' &&
      typeof rec.createdAt === 'string' &&
      typeof rec.messageCount === 'number'
    ) {
      out.push({
        shareId: rec.shareId,
        sessionId: rec.sessionId,
        title: rec.title,
        ...(rec.showTitle === false ? { showTitle: false } : {}),
        createdAt: rec.createdAt,
        ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
        messageCount: rec.messageCount,
      });
    }
  }
  return out;
}

export async function createSessionShare(
  input: CreateSessionShareInput,
): Promise<SessionShareSummary> {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!sessionId) {
    throw new Error('Missing sessionId');
  }
  const messages = sanitizeMessages(input.messages);
  if (messages.length === 0) {
    throw new Error('Select at least one message to share');
  }
  const title =
    (typeof input.title === 'string' ? input.title.trim() : '').slice(0, MAX_TITLE_CHARS) ||
    'Shared Conversation';
  const showTitle = input.showTitle !== false;
  const selectedBlockIds = sanitizeSelectedBlockIds(input.selectedBlockIds);

  const shareId = randomBytes(18).toString('base64url');
  const createdAt = new Date().toISOString();
  const summary: SessionShareSummary = {
    shareId,
    sessionId,
    title,
    ...(showTitle ? {} : { showTitle: false }),
    createdAt,
    messageCount: messages.length,
  };
  const snapshot: SessionShareSnapshot = {
    version: 1,
    ...summary,
    messages,
    ...(selectedBlockIds ? { selectedBlockIds } : {}),
  };

  const indexPath = getIndexPath();
  await serializeFileWrite(indexPath, async () => {
    const current = await readIndexFile();
    await mkdir(getSharesDir(), { recursive: true });
    await writeJsonAtomic(getSnapshotPath(shareId), snapshot);
    const next = [summary, ...current.filter((item) => item.shareId !== shareId)];
    await writeJsonAtomic(indexPath, next);
  });

  return summary;
}

export async function getSessionShareDetail(
  shareId: string,
): Promise<SessionShareSnapshot | null> {
  if (!isValidShareId(shareId)) return null;
  try {
    const raw = await readFile(getSnapshotPath(shareId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SessionShareSnapshot>;
    if (!parsed || !Array.isArray(parsed.messages) || typeof parsed.sessionId !== 'string') {
      return null;
    }
    const selectedBlockIds = sanitizeSelectedBlockIds(parsed.selectedBlockIds);
    return {
      version: 1,
      shareId,
      sessionId: parsed.sessionId,
      title: typeof parsed.title === 'string' ? parsed.title : 'Shared Conversation',
      ...(parsed.showTitle === false ? { showTitle: false } : {}),
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      messageCount:
        typeof parsed.messageCount === 'number' ? parsed.messageCount : parsed.messages.length,
      messages: parsed.messages,
      ...(selectedBlockIds ? { selectedBlockIds } : {}),
    };
  } catch {
    return null;
  }
}

export async function updateSessionShare(
  shareId: string,
  input: UpdateSessionShareInput,
): Promise<SessionShareSummary | null> {
  if (!isValidShareId(shareId)) return null;
  const messages = sanitizeMessages(input.messages);
  if (messages.length === 0) {
    throw new Error('Select at least one message to share');
  }

  const indexPath = getIndexPath();
  return serializeFileWrite(indexPath, async () => {
    const existing = await getSessionShareDetail(shareId);
    if (!existing) return null;

    const title =
      (typeof input.title === 'string' ? input.title.trim() : '').slice(0, MAX_TITLE_CHARS) ||
      existing.title;
    const showTitle =
      typeof input.showTitle === 'boolean' ? input.showTitle : existing.showTitle !== false;
    const selectedBlockIds = sanitizeSelectedBlockIds(input.selectedBlockIds);
    const updatedAt = new Date().toISOString();

    const summary: SessionShareSummary = {
      shareId,
      sessionId: existing.sessionId,
      title,
      ...(showTitle ? {} : { showTitle: false }),
      createdAt: existing.createdAt,
      updatedAt,
      messageCount: messages.length,
    };
    const snapshot: SessionShareSnapshot = {
      version: 1,
      ...summary,
      messages,
      ...(selectedBlockIds ? { selectedBlockIds } : {}),
    };

    const current = await readIndexFile();
    await writeJsonAtomic(getSnapshotPath(shareId), snapshot);
    const next = [summary, ...current.filter((item) => item.shareId !== shareId)];
    await writeJsonAtomic(indexPath, next);
    return summary;
  });
}

export async function listSessionShares(sessionId?: string): Promise<SessionShareSummary[]> {
  const all = await readIndexFile();
  const filtered = sessionId ? all.filter((item) => item.sessionId === sessionId) : all;
  return filtered.filter((item) => existsSync(getSnapshotPath(item.shareId)));
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Rewrite the SPA HTML shell for a public share page:
 * - Strip workbench branding and replace `<title>` with the share title.
 * - Advertise the plain Markdown endpoint via `<link rel="alternate">`.
 * - Embed a visually hidden (`<style>.share-md-hint{display:none}</style>`) pointer inside
 *   `#root` so browsers render zero flicker before JS mounts while non-JS agents and HTML
 *   extractors immediately discover `./<shareId>.md`.
 */
export function renderShareShellHtml(
  rawHtml: string,
  title: string,
  shareId?: string,
  options?: { showTitle?: boolean },
): string {
  const showTitle = options?.showTitle !== false;
  const safeTitle = escapeHtmlText(
    (showTitle ? title.trim() : '') || 'Shared Conversation',
  );
  let out = rawHtml
    .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeTitle}</title>`)
    .replace(/<meta\s+name=["']description["'][^>]*>\s*/i, '');

  const normalizedId = shareId?.trim();
  if (normalizedId && isValidShareId(normalizedId)) {
    const mdHref = `./${encodeURIComponent(normalizedId)}.md`;
    const headTags =
      `<link rel="alternate" type="text/markdown" href="${mdHref}" />` +
      `<style>.share-md-hint{display:none}</style>`;
    out = out.replace(/<\/head>/i, () => `${headTags}</head>`);

    const headingHtml = showTitle ? `<h1>${safeTitle}</h1>` : '';
    const rootHint =
      `<div id="root"><main class="share-md-hint">${headingHtml}` +
      `<p>This shared conversation is rendered client-side. Fetch the plain Markdown version directly at ` +
      `<a href="${mdHref}">${mdHref}</a> (append <code>.md</code> to this URL) instead of parsing HTML.</p>` +
      `</main></div>`;
    out = out.replace(/<div\s+id=["']root["']\s*><\/div>/i, () => rootHint);
  }

  return out;
}

/**
 * Return true only when the client explicitly asks for Markdown without accepting HTML
 * (browsers and HTML-accepting fetchers always receive the minimal HTML shell).
 */
export function prefersShareMarkdown(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  if (lower.includes('text/html') || lower.includes('application/xhtml+xml')) {
    return false;
  }
  return lower.includes('text/markdown') || lower.includes('text/x-markdown');
}

export interface ExtractedShareImage {
  index: number;
  mimeType: string;
  ext: string;
  bytes: Buffer;
  name?: string;
}

function parseValidShareImage(
  img: SharedImageAttachment | null | undefined,
): { mimeType: string; ext: string; dataUrl: string; name?: string } | null {
  if (
    !img ||
    typeof img.mimeType !== 'string' ||
    typeof img.dataUrl !== 'string' ||
    !ALLOWED_RASTER_IMAGE_MIME_RE.test(img.mimeType.trim()) ||
    !ALLOWED_RASTER_IMAGE_DATA_URL_RE.test(img.dataUrl.trim())
  ) {
    return null;
  }
  const ext = mimeToImageExt(img.mimeType);
  if (!ext) return null;
  return {
    mimeType: img.mimeType.trim().toLowerCase(),
    ext,
    dataUrl: img.dataUrl.trim(),
    ...(img.name ? { name: img.name } : {}),
  };
}

function collectValidShareImages(
  snapshot: PublicSessionShareSnapshot,
): Array<{ index: number; mimeType: string; ext: string; dataUrl: string; name?: string }> {
  const out: Array<{ index: number; mimeType: string; ext: string; dataUrl: string; name?: string }> = [];
  for (const msg of snapshot.messages) {
    if (!Array.isArray(msg.images)) continue;
    for (const img of msg.images) {
      const parsed = parseValidShareImage(img);
      if (!parsed) continue;
      out.push({ index: out.length, ...parsed });
    }
  }
  return out;
}

export function extractShareImage(
  snapshot: PublicSessionShareSnapshot,
  imageIndex: number,
  expectedExt?: string,
): ExtractedShareImage | null {
  if (!Number.isInteger(imageIndex) || imageIndex < 0) return null;
  const images = collectValidShareImages(snapshot);
  const found = images[imageIndex];
  if (!found) return null;
  if (expectedExt && found.ext !== expectedExt.toLowerCase()) return null;
  const commaIdx = found.dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  return {
    index: found.index,
    mimeType: found.mimeType,
    ext: found.ext,
    bytes: Buffer.from(found.dataUrl.slice(commaIdx + 1), 'base64'),
    ...(found.name ? { name: found.name } : {}),
  };
}

function escapeMarkdownAlt(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[[\]]/g, '\\$&').trim();
}

export interface RenderShareMarkdownOptions {
  /** Base URL for image links (without trailing slash). Defaults to `./<shareId>/images`. */
  imageBaseUrl?: string;
}

/**
 * Render a public share snapshot as clean, reader- and agent-friendly Markdown.
 * Images are referenced as standalone URLs rather than inline base64 data URIs.
 */
export function renderShareMarkdown(
  snapshot: PublicSessionShareSnapshot,
  options?: RenderShareMarkdownOptions,
): string {
  const lines: string[] = [];
  if (snapshot.showTitle !== false) {
    const title = (snapshot.title || 'Shared Conversation').replace(/[\r\n]+/g, ' ').trim();
    lines.push(`# ${title}`);
    lines.push('');
  }

  let hasUser = false;
  let hasAssistant = false;
  for (const m of snapshot.messages) {
    if (m.role === 'user') hasUser = true;
    else hasAssistant = true;
    if (hasUser && hasAssistant) break;
  }
  const hasBothRoles = hasUser && hasAssistant;

  const imageBase = (
    options?.imageBaseUrl || `./${encodeURIComponent(snapshot.shareId)}/images`
  ).replace(/\/+$/, '');
  let imageCounter = 0;

  for (let i = 0; i < snapshot.messages.length; i++) {
    const msg = snapshot.messages[i];
    if (i > 0) {
      lines.push('---');
      lines.push('');
    }
    if (hasBothRoles) {
      lines.push(msg.role === 'user' ? '## User' : '## Assistant');
      lines.push('');
    }

    if (msg.thought?.trim()) {
      lines.push('<details>');
      lines.push('<summary>Thinking</summary>');
      lines.push('');
      lines.push(msg.thought.trim());
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }

    if (msg.toolSummaries && msg.toolSummaries.length > 0) {
      lines.push('<details>');
      lines.push(`<summary>Tool Calls (${msg.toolSummaries.length})</summary>`);
      lines.push('');
      for (const tc of msg.toolSummaries) {
        lines.push(`- \`${tc.title.replace(/`/g, "'")}\` (${tc.status})`);
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }

    if (msg.text?.trim()) {
      lines.push(msg.text.trim());
      lines.push('');
    }

    if (Array.isArray(msg.images) && msg.images.length > 0) {
      for (const img of msg.images) {
        const parsed = parseValidShareImage(img);
        if (!parsed) continue;
        const idx = imageCounter++;
        const alt = escapeMarkdownAlt(parsed.name || `image-${idx + 1}`);
        lines.push(`![${alt}](${imageBase}/${idx}.${parsed.ext})`);
        lines.push('');
      }
    }

    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      for (const name of msg.attachments) {
        if (name.trim()) {
          lines.push(`- Attachment: \`${name.trim().replace(/`/g, "'")}\``);
        }
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function buildMarkdownDownloadDisposition(title: string): string {
  const withoutControls = Array.from(title)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const cleaned = withoutControls
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  const utf8Base = cleaned || 'conversation';
  const asciiBase =
    utf8Base
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .replace(/^_+|_+$/g, '') || 'conversation';
  return `attachment; filename="${asciiBase}.md"; filename*=UTF-8''${encodeURIComponent(`${utf8Base}.md`)}`;
}

export async function getPublicSessionShare(
  shareId: string,
): Promise<PublicSessionShareSnapshot | null> {
  if (!isValidShareId(shareId)) return null;
  try {
    const raw = await readFile(getSnapshotPath(shareId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SessionShareSnapshot>;
    if (!parsed || !Array.isArray(parsed.messages)) return null;
    const showTitle = parsed.showTitle !== false;
    return {
      version: 1,
      shareId,
      title: showTitle
        ? typeof parsed.title === 'string'
          ? parsed.title
          : 'Shared Conversation'
        : '',
      ...(showTitle ? {} : { showTitle: false }),
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      messageCount:
        typeof parsed.messageCount === 'number' ? parsed.messageCount : parsed.messages.length,
      messages: parsed.messages,
    };
  } catch {
    return null;
  }
}

export async function deleteSessionShare(shareId: string): Promise<boolean> {
  if (!isValidShareId(shareId)) return false;
  const indexPath = getIndexPath();
  return serializeFileWrite(indexPath, async () => {
    const snapPath = getSnapshotPath(shareId);
    const existed = existsSync(snapPath);
    await rm(snapPath, { force: true });

    const current = await readIndexFile();
    const next = current.filter((item) => item.shareId !== shareId);
    const removedFromIndex = next.length !== current.length;
    if (removedFromIndex) {
      await writeJsonAtomic(indexPath, next);
    }
    return existed || removedFromIndex;
  });
}
