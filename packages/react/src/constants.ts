// ---------------------------------------------------------------------------
// Shared cross-component constants.
// ---------------------------------------------------------------------------

/**
 * MIME type carrying a session id during native HTML5 drag-and-drop from the
 * sidebar's SessionList onto the SessionPanes split view. Lives in a shared
 * module so the drag source (SessionItem) and the drop target (SessionPanes)
 * always agree on the payload type.
 */
export const SESSION_DRAG_MIME = 'application/x-acp-session';

/** MIME type carrying an absolute file/directory path dragged from FileTree into ChatComposer. */
export const FILE_DRAG_MIME = 'application/x-acp-file-path';

/** MIME type carrying a workspace cwd during native drag-and-drop reordering in SessionList. */
export const WORKSPACE_DRAG_MIME = 'application/x-acp-workspace-cwd';

/** MIME type carrying a pinned session id during native drag-and-drop reordering in SessionList. */
export const PINNED_SESSION_DRAG_MIME = 'application/x-acp-pinned-session';

/** MIME type carrying a session id during same-bucket drag-and-drop reordering in SessionList. */
export const SESSION_ORDER_DRAG_MIME = 'application/x-acp-session-order';
