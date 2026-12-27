export interface ParsedFileLink {
  path: string;
  line?: number | null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripTrailingLineRef(input: string): { target: string; line: number | null } {
  let raw = input;
  let line: number | null = null;

  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    const hash = raw.slice(hashIdx + 1);
    raw = raw.slice(0, hashIdx);
    const hashMatch = /^L?(\d+)(?:-L?\d+)?$/i.exec(hash);
    if (hashMatch) {
      line = Number.parseInt(hashMatch[1], 10);
    }
  }

  // Match :line or :line:col at end, avoiding Windows drive prefix like C:
  const colonMatch = /^(.*?[^/\\:]):(\d+)(?::\d+)?$/.exec(raw);
  if (colonMatch && colonMatch[1].length > 1) {
    if (line === null) {
      line = Number.parseInt(colonMatch[2], 10);
    }
    raw = colonMatch[1];
  }

  return { target: raw, line };
}

function resolveRelativePath(baseCwd: string, relPath: string): string {
  const sep = baseCwd.includes('\\') && !baseCwd.includes('/') ? '\\' : '/';
  const normalizedBase = baseCwd.replace(/[/\\]+$/, '');
  const parts = normalizedBase ? normalizedBase.split(/[/\\]/) : [''];
  for (const seg of relPath.split(/[/\\]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 1 || (parts.length === 1 && parts[0] !== '')) {
        parts.pop();
      }
      continue;
    }
    parts.push(seg);
  }
  const joined = parts.join(sep);
  if (!joined && normalizedBase.startsWith('/')) return '/';
  return joined;
}

/**
 * Parse a Markdown link href or resource URI into a local file path (+ optional
 * start line). Returns `null` for external web URLs (`https://`, `mailto:`,
 * etc.) or pure fragment anchors.
 */
export function parseFileLink(
  href: string | undefined | null,
  baseCwd?: string | null,
): ParsedFileLink | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('?')) return null;

  const isFileScheme = /^file:\/\//i.test(trimmed);
  const isWindowsDrive = /^[a-zA-Z]:[/\\]/.test(trimmed);
  if (!isFileScheme && !isWindowsDrive && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }

  const { target, line } = stripTrailingLineRef(trimmed);
  if (!target) return null;

  if (isFileScheme) {
    let withoutScheme = target.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(withoutScheme)) {
      withoutScheme = withoutScheme.slice('localhost'.length);
    }
    const decoded = safeDecode(withoutScheme);
    // file:///C:/work/foo -> C:/work/foo
    const path = /^\/[a-zA-Z]:[/\\]/.test(decoded) ? decoded.slice(1) : decoded;
    return path ? { path, line } : null;
  }

  const decoded = safeDecode(target);
  if (decoded.startsWith('//')) return null;
  if (decoded.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(decoded)) {
    return { path: decoded, line };
  }

  if (baseCwd) {
    return { path: resolveRelativePath(baseCwd, decoded), line };
  }

  return null;
}

/**
 * Convert bare `file://...` URLs in Markdown prose into standard Markdown links
 * outside fenced/inline code and existing link destinations.
 */
export function linkifyFileUrls(markdown: string): string {
  if (!markdown.includes('file://')) return markdown;
  const protectedSegments =
    /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|!?\[[^\]]*\]\([^)\n]+\)|<file:\/\/[^>\s]+>)/gi;
  return markdown
    .split(protectedSegments)
    .map((segment, idx) => {
      if (idx % 2 === 1) return segment;
      return segment.replace(/file:\/\/[^\s<>)\]"'`]+/gi, (rawUrl) => {
        const cleaned = rawUrl.replace(/[.,;!?]+$/, '');
        const trailing = rawUrl.slice(cleaned.length);
        return `[${cleaned}](${cleaned})${trailing}`;
      });
    })
    .join('');
}
