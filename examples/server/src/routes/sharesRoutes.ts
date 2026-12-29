import {
  buildMarkdownDownloadDisposition,
  createSessionShare,
  deleteSessionShare,
  extractShareImage,
  getPublicSessionShare,
  getSessionShareDetail,
  isValidShareId,
  listSessionShares,
  renderShareMarkdown,
  updateSessionShare,
  type SharedMessage,
} from '../sessionShares.js';
import {
  decodeRouteParam,
  errorRes,
  jsonRes,
  readJsonBody,
  type ApiRouteContext,
} from './httpUtils.js';

const MAX_SHARE_PAYLOAD_BYTES = 30 * 1024 * 1024;

function resolveDownloadImageBaseUrl(req: Request, shareId: string): string | undefined {
  const referer = req.headers.get('referer');
  if (!referer) return undefined;
  let refUrl: URL;
  try {
    refUrl = new URL(referer);
  } catch {
    return undefined;
  }
  if (refUrl.protocol !== 'http:' && refUrl.protocol !== 'https:') return undefined;
  const reqHost = (req.headers.get('x-forwarded-host') || req.headers.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!reqHost || refUrl.host.toLowerCase() !== reqHost) return undefined;
  const cleanPath = refUrl.pathname.replace(/\/+$/, '');
  if (!cleanPath.endsWith(`/share/${shareId}`)) return undefined;
  return `${refUrl.origin}${cleanPath}/images`;
}

export async function handleSharesRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  _ctx: ApiRouteContext,
): Promise<Response | null> {
  // ── Public read-only Markdown export (/share/<id>.md) ─────────────────────
  const publicMarkdownMatch = url.pathname.match(/^\/share\/([^/]+)\.md$/);
  if (publicMarkdownMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const shareId = decodeRouteParam(publicMarkdownMatch[1]);
    if (!isValidShareId(shareId)) {
      return new Response('Share not found\n', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    const snapshot = await getPublicSessionShare(shareId);
    if (!snapshot) {
      return new Response('Share not found\n', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    const downloadParam = url.searchParams.get('download');
    const isDownload = downloadParam === '1' || downloadParam === 'true';
    const imageBaseUrl = isDownload ? resolveDownloadImageBaseUrl(req, shareId) : undefined;
    const markdown = renderShareMarkdown(snapshot, imageBaseUrl ? { imageBaseUrl } : undefined);
    const headers: Record<string, string> = {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    };
    if (isDownload) {
      headers['Content-Disposition'] = buildMarkdownDownloadDisposition(
        snapshot.showTitle === false ? '' : snapshot.title,
      );
    }
    return new Response(req.method === 'HEAD' ? null : markdown, {
      status: 200,
      headers,
    });
  }

  // ── Public read-only image asset (/share/<id>/images/<idx>.<ext>) ─────────
  const publicImageMatch = url.pathname.match(/^\/share\/([^/]+)\/images\/(\d+)\.([a-z0-9]{1,8})$/i);
  if (publicImageMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const shareId = decodeRouteParam(publicImageMatch[1]);
    const imageIndex = Number(publicImageMatch[2]);
    const ext = publicImageMatch[3].toLowerCase();
    if (!isValidShareId(shareId) || !Number.isSafeInteger(imageIndex)) {
      return jsonRes({ error: 'Image not found' }, 404, true);
    }
    const snapshot = await getPublicSessionShare(shareId);
    if (!snapshot) {
      return jsonRes({ error: 'Image not found' }, 404, true);
    }
    const extracted = extractShareImage(snapshot, imageIndex, ext);
    if (!extracted) {
      return jsonRes({ error: 'Image not found' }, 404, true);
    }
    return new Response(req.method === 'HEAD' ? null : new Uint8Array(extracted.bytes), {
      status: 200,
      headers: {
        'Content-Type': extracted.mimeType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // ── Public read-only snapshot JSON (served under /share/<id>/snapshot.json) ──
  const publicSnapshotMatch = url.pathname.match(/^\/share\/([^/]+)\/snapshot\.json$/);
  if (publicSnapshotMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const shareId = decodeRouteParam(publicSnapshotMatch[1]);
    if (!isValidShareId(shareId)) {
      return jsonRes({ error: 'Share not found' }, 404, true);
    }
    const snapshot = await getPublicSessionShare(shareId);
    if (!snapshot) {
      return jsonRes({ error: 'Share not found' }, 404, true);
    }
    if (req.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache',
        },
      });
    }
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
    });
  }

  // ── Authenticated share management APIs (/api/shares) ─────────────────────
  if (url.pathname === '/api/shares' && req.method === 'GET') {
    try {
      const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
      const shares = await listSessionShares(sessionId);
      return jsonRes({ shares }, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to list session shares');
    }
  }

  if (url.pathname === '/api/shares' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, MAX_SHARE_PAYLOAD_BYTES)) ?? {}) as {
        sessionId?: unknown;
        title?: unknown;
        showTitle?: unknown;
        messages?: unknown;
        selectedBlockIds?: unknown;
      };
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const title = typeof body.title === 'string' ? body.title : '';
      const showTitle = typeof body.showTitle === 'boolean' ? body.showTitle : undefined;
      const messages = Array.isArray(body.messages) ? (body.messages as SharedMessage[]) : [];
      const selectedBlockIds = Array.isArray(body.selectedBlockIds)
        ? (body.selectedBlockIds as string[])
        : undefined;
      if (!sessionId || messages.length === 0) {
        return jsonRes({ error: 'Expected { sessionId: string, title: string, messages: [...] }' }, 400);
      }
      const share = await createSessionShare({
        sessionId,
        title,
        showTitle,
        messages,
        selectedBlockIds,
      });
      return jsonRes({ share }, 201, true);
    } catch (err) {
      return errorRes(err, 'Failed to create session share');
    }
  }

  const shareItemMatch = url.pathname.match(/^\/api\/shares\/([^/]+)$/);
  if (shareItemMatch) {
    const shareId = decodeRouteParam(shareItemMatch[1]);
    if (!isValidShareId(shareId)) {
      return jsonRes({ error: 'Invalid share id' }, 400);
    }
    if (req.method === 'GET') {
      try {
        const share = await getSessionShareDetail(shareId);
        if (!share) return jsonRes({ error: 'Share not found' }, 404, true);
        return jsonRes({ share }, 200, true);
      } catch (err) {
        return errorRes(err, 'Failed to read session share');
      }
    }
    if (req.method === 'PUT') {
      try {
        const body = ((await readJsonBody(req, MAX_SHARE_PAYLOAD_BYTES)) ?? {}) as {
          title?: unknown;
          showTitle?: unknown;
          messages?: unknown;
          selectedBlockIds?: unknown;
        };
        const title = typeof body.title === 'string' ? body.title : undefined;
        const showTitle = typeof body.showTitle === 'boolean' ? body.showTitle : undefined;
        const messages = Array.isArray(body.messages) ? (body.messages as SharedMessage[]) : [];
        const selectedBlockIds = Array.isArray(body.selectedBlockIds)
          ? (body.selectedBlockIds as string[])
          : undefined;
        if (messages.length === 0) {
          return jsonRes({ error: 'Expected { title?: string, messages: [...] }' }, 400);
        }
        const share = await updateSessionShare(shareId, {
          title,
          showTitle,
          messages,
          selectedBlockIds,
        });
        if (!share) return jsonRes({ error: 'Share not found' }, 404, true);
        return jsonRes({ share }, 200, true);
      } catch (err) {
        return errorRes(err, 'Failed to update session share');
      }
    }
    if (req.method === 'DELETE') {
      try {
        const deleted = await deleteSessionShare(shareId);
        return jsonRes({ ok: true, deleted }, 200, true);
      } catch (err) {
        return errorRes(err, 'Failed to delete session share');
      }
    }
  }

  return null;
}
