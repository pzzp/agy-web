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
  createdAt: string;
  updatedAt?: string;
  messageCount: number;
  messages: SharedMessage[];
}

export interface CreateSessionShareInput {
  sessionId: string;
  title: string;
  messages: SharedMessage[];
  selectedBlockIds?: string[];
}

export interface UpdateSessionShareInput {
  title?: string;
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
  const selectedBlockIds = sanitizeSelectedBlockIds(input.selectedBlockIds);

  const shareId = randomBytes(18).toString('base64url');
  const createdAt = new Date().toISOString();
  const summary: SessionShareSummary = {
    shareId,
    sessionId,
    title,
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
    await mkdir(getSharesDir(), { recursive: true });
    await writeJsonAtomic(getSnapshotPath(shareId), snapshot);
    const current = await readIndexFile();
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
    const selectedBlockIds = sanitizeSelectedBlockIds(input.selectedBlockIds);
    const updatedAt = new Date().toISOString();

    const summary: SessionShareSummary = {
      shareId,
      sessionId: existing.sessionId,
      title,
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

    await writeJsonAtomic(getSnapshotPath(shareId), snapshot);
    const current = await readIndexFile();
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

/** Rewrite the SPA HTML shell title/description for a public share page so no workbench branding leaks. */
export function renderShareShellHtml(rawHtml: string, title: string): string {
  const safeTitle = escapeHtmlText(title.trim() || 'Shared Conversation');
  return rawHtml
    .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeTitle}</title>`)
    .replace(/<meta\s+name=["']description["'][^>]*>\s*/i, '');
}

export async function getPublicSessionShare(
  shareId: string,
): Promise<PublicSessionShareSnapshot | null> {
  if (!isValidShareId(shareId)) return null;
  try {
    const raw = await readFile(getSnapshotPath(shareId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SessionShareSnapshot>;
    if (!parsed || !Array.isArray(parsed.messages)) return null;
    return {
      version: 1,
      shareId,
      title: typeof parsed.title === 'string' ? parsed.title : 'Shared Conversation',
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
