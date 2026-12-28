import {
  createSessionShare,
  deleteSessionShare,
  getPublicSessionShare,
  getSessionShareDetail,
  isValidShareId,
  listSessionShares,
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

export async function handleSharesRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  _ctx: ApiRouteContext,
): Promise<Response | null> {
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
        messages?: unknown;
        selectedBlockIds?: unknown;
      };
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const title = typeof body.title === 'string' ? body.title : '';
      const messages = Array.isArray(body.messages) ? (body.messages as SharedMessage[]) : [];
      const selectedBlockIds = Array.isArray(body.selectedBlockIds)
        ? (body.selectedBlockIds as string[])
        : undefined;
      if (!sessionId || messages.length === 0) {
        return jsonRes({ error: 'Expected { sessionId: string, title: string, messages: [...] }' }, 400);
      }
      const share = await createSessionShare({ sessionId, title, messages, selectedBlockIds });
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
          messages?: unknown;
          selectedBlockIds?: unknown;
        };
        const title = typeof body.title === 'string' ? body.title : undefined;
        const messages = Array.isArray(body.messages) ? (body.messages as SharedMessage[]) : [];
        const selectedBlockIds = Array.isArray(body.selectedBlockIds)
          ? (body.selectedBlockIds as string[])
          : undefined;
        if (messages.length === 0) {
          return jsonRes({ error: 'Expected { title?: string, messages: [...] }' }, 400);
        }
        const share = await updateSessionShare(shareId, { title, messages, selectedBlockIds });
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
