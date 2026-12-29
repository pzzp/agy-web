export type DiffViewMode = 'auto' | 'split' | 'unified';

export interface DiffInlineSpan {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  text: string;
  oldLine: number | null;
  newLine: number | null;
  /** Optional intra-line highlights for paired removed/added lines. */
  spans?: DiffInlineSpan[];
}

export interface DiffHunk {
  oldStart: number | null;
  oldCount: number;
  newStart: number | null;
  newCount: number;
  /** Present when an edit action's Target matched multiple locations in oldText. */
  occurrences?: { count: number; lines: number[] };
  lines: DiffLine[];
}

export interface ComputedDiff {
  hunks: DiffHunk[];
  stats: { added: number; removed: number };
  /** True when the Myers edit-distance budget was exceeded and block fallback ran. */
  truncated?: boolean;
}

export interface EditAction {
  target: string;
  replacement: string;
}

export interface DiffComputeInput {
  oldText?: string | null;
  newText?: string | null;
  patchText?: string | null;
  edits?: readonly EditAction[];
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

const CONTEXT_LINES = 3;
const MAX_LINE_MYERS_DISTANCE = 1200;
const MAX_INLINE_MYERS_DISTANCE = 120;
const MAX_INLINE_LINE_CHARS = 1000;
const MAX_TRACKED_OCCURRENCES = 20;
const MAX_LRU_ENTRIES = 256;

type RawDiffOp = {
  type: 'context' | 'add' | 'remove';
  text: string;
  oldOffset: number | null;
  newOffset: number | null;
};

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

/**
 * Normalize line endings and split text into lines.
 * A trailing newline does not produce a phantom blank line at the end, matching git diff.
 */
function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Identify write-only file creation/overwrite tools (which should render as a
 * plain code preview rather than an edit diff).
 */
export function isWriteOnlyTool(toolName?: string | null, rawInput?: unknown): boolean {
  const lower = (toolName ?? '').trim().toLowerCase();
  if (lower === 'write_file' || lower === 'write_to_file') {
    return true;
  }
  const inp = asRecord(rawInput);
  if (!inp) return false;
  if (extractEditActionsFromRawInput(inp).length > 0) return false;
  return typeof inp.Content === 'string' && !('Target' in inp) && !('Edits' in inp);
}

/**
 * Extract ordered `{ target, replacement }` edit actions from a tool call's `rawInput`.
 * Supports `edit_file` (`Target`/`Replacement`, `Edits[]`) and common ACP aliases
 * (`old_string`/`new_string`, `old_str`/`new_str`, `oldText`/`newText`, `edits[]`).
 */
export function extractEditActionsFromRawInput(rawInput: unknown): EditAction[] {
  const inp = asRecord(rawInput);
  if (!inp) return [];

  const extractSingle = (rec: Record<string, unknown>): EditAction | null => {
    if (typeof rec.Target === 'string' && typeof rec.Replacement === 'string') {
      return { target: rec.Target, replacement: rec.Replacement };
    }
    if (typeof rec.old_string === 'string' && typeof rec.new_string === 'string') {
      return { target: rec.old_string, replacement: rec.new_string };
    }
    if (typeof rec.old_str === 'string' && typeof rec.new_str === 'string') {
      return { target: rec.old_str, replacement: rec.new_str };
    }
    if (typeof rec.oldText === 'string' && typeof rec.newText === 'string') {
      return { target: rec.oldText, replacement: rec.newText };
    }
    return null;
  };

  const single = extractSingle(inp);
  if (single) return [single];

  const list = Array.isArray(inp.Edits)
    ? inp.Edits
    : Array.isArray(inp.edits)
      ? inp.edits
      : null;
  if (!list) return [];

  const actions: EditAction[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const action = extractSingle(rec);
    if (action) actions.push(action);
  }
  return actions;
}

/**
 * Line-hashed, prefix/suffix-trimmed Myers O(ND) diff with compact trace snapshots
 * and a safety edit-distance ceiling to prevent main-thread freezes on huge rewrites.
 */
function diffLinesMyers(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxDistance = MAX_LINE_MYERS_DISTANCE,
): { ops: RawDiffOp[]; truncated: boolean } {
  const nTotal = oldLines.length;
  const mTotal = newLines.length;

  let prefix = 0;
  const minTotal = Math.min(nTotal, mTotal);
  while (prefix < minTotal && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let endA = nTotal - 1;
  let endB = mTotal - 1;
  while (endA >= prefix && endB >= prefix && oldLines[endA] === newLines[endB]) {
    endA--;
    endB--;
  }

  const ops: RawDiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'context', text: oldLines[i], oldOffset: i, newOffset: i });
  }

  const n = endA - prefix + 1;
  const m = endB - prefix + 1;
  let truncated = false;

  if (n <= 0 && m > 0) {
    for (let j = 0; j < m; j++) {
      ops.push({ type: 'add', text: newLines[prefix + j], oldOffset: null, newOffset: prefix + j });
    }
  } else if (m <= 0 && n > 0) {
    for (let i = 0; i < n; i++) {
      ops.push({
        type: 'remove',
        text: oldLines[prefix + i],
        oldOffset: prefix + i,
        newOffset: null,
      });
    }
  } else if (n > 0 && m > 0) {
    // Intern lines to dense integer IDs for fast inner diagonal comparisons.
    const intern = new Map<string, number>();
    let nextId = 1;
    const a = new Int32Array(n);
    const b = new Int32Array(m);
    for (let i = 0; i < n; i++) {
      const s = oldLines[prefix + i];
      let id = intern.get(s);
      if (id === undefined) {
        id = nextId++;
        intern.set(s, id);
      }
      a[i] = id;
    }
    for (let j = 0; j < m; j++) {
      const s = newLines[prefix + j];
      let id = intern.get(s);
      if (id === undefined) {
        id = nextId++;
        intern.set(s, id);
      }
      b[j] = id;
    }

    const limit = Math.min(n + m, maxDistance);
    const offset = limit;
    const v = new Int32Array(2 * limit + 1);
    const trace: Int32Array[] = [];
    let foundD = -1;

    for (let d = 0; d <= limit; d++) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) {
          foundD = d;
          break;
        }
      }
      if (foundD !== -1) break;
    }

    if (foundD === -1) {
      truncated = true;
      for (let i = 0; i < n; i++) {
        ops.push({
          type: 'remove',
          text: oldLines[prefix + i],
          oldOffset: prefix + i,
          newOffset: null,
        });
      }
      for (let j = 0; j < m; j++) {
        ops.push({
          type: 'add',
          text: newLines[prefix + j],
          oldOffset: null,
          newOffset: prefix + j,
        });
      }
    } else {
      const middleRev: RawDiffOp[] = [];
      let x = n;
      let y = m;
      for (let d = foundD; d > 0; d--) {
        const snap = trace[d];
        const k = x - y;
        let prevK: number;
        if (k === -d || (k !== d && snap[d + k - 1] < snap[d + k + 1])) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = snap[d + prevK];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
          x--;
          y--;
          middleRev.push({
            type: 'context',
            text: oldLines[prefix + x],
            oldOffset: prefix + x,
            newOffset: prefix + y,
          });
        }
        if (x === prevX) {
          y--;
          middleRev.push({
            type: 'add',
            text: newLines[prefix + y],
            oldOffset: null,
            newOffset: prefix + y,
          });
        } else {
          x--;
          middleRev.push({
            type: 'remove',
            text: oldLines[prefix + x],
            oldOffset: prefix + x,
            newOffset: null,
          });
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        middleRev.push({
          type: 'context',
          text: oldLines[prefix + x],
          oldOffset: prefix + x,
          newOffset: prefix + y,
        });
      }
      for (let i = middleRev.length - 1; i >= 0; i--) {
        ops.push(middleRev[i]);
      }
    }
  }

  const suffixCount = nTotal - 1 - endA;
  for (let s = 0; s < suffixCount; s++) {
    const oi = endA + 1 + s;
    const ni = endB + 1 + s;
    ops.push({ type: 'context', text: oldLines[oi], oldOffset: oi, newOffset: ni });
  }

  return { ops, truncated };
}

function tokenizeInline(line: string): string[] {
  return line.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g) ?? [];
}

function mergeSpans(spans: DiffInlineSpan[]): DiffInlineSpan[] {
  const merged: DiffInlineSpan[] = [];
  for (const s of spans) {
    if (!s.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.changed === s.changed) {
      prev.text += s.text;
    } else {
      merged.push({ text: s.text, changed: s.changed });
    }
  }
  return merged;
}

/**
 * Compute word/punctuation-level intra-line spans for a paired removed & added line.
 * Returns null when either line is very long or the lines are mostly dissimilar.
 */
function computeInlineSpans(
  oldLine: string,
  newLine: string,
): { oldSpans: DiffInlineSpan[]; newSpans: DiffInlineSpan[] } | null {
  if (
    !oldLine ||
    !newLine ||
    oldLine.length > MAX_INLINE_LINE_CHARS ||
    newLine.length > MAX_INLINE_LINE_CHARS
  ) {
    return null;
  }

  const aTokens = tokenizeInline(oldLine);
  const bTokens = tokenizeInline(newLine);
  if (aTokens.length === 0 || bTokens.length === 0) return null;

  const { ops, truncated } = diffLinesMyers(aTokens, bTokens, MAX_INLINE_MYERS_DISTANCE);
  if (truncated) return null;

  let unchangedChars = 0;
  let totalChars = 0;
  const oldRaw: DiffInlineSpan[] = [];
  const newRaw: DiffInlineSpan[] = [];
  for (const op of ops) {
    if (op.type === 'context') {
      unchangedChars += op.text.length;
      totalChars += op.text.length;
      oldRaw.push({ text: op.text, changed: false });
      newRaw.push({ text: op.text, changed: false });
    } else if (op.type === 'remove') {
      totalChars += op.text.length;
      oldRaw.push({ text: op.text, changed: true });
    } else {
      totalChars += op.text.length;
      newRaw.push({ text: op.text, changed: true });
    }
  }

  // Skip noisy inline fragments when almost the entire line changed.
  if (totalChars === 0 || unchangedChars / totalChars < 0.2) {
    return null;
  }

  return {
    oldSpans: mergeSpans(oldRaw),
    newSpans: mergeSpans(newRaw),
  };
}

function enrichInlineHighlights(lines: DiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== 'remove') {
      i++;
      continue;
    }
    const remStart = i;
    while (i < lines.length && lines[i].type === 'remove') i++;
    const remEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].type === 'add') i++;
    const addEnd = i;

    const pairCount = Math.min(remEnd - remStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k++) {
      const rem = lines[remStart + k];
      const add = lines[addStart + k];
      const result = computeInlineSpans(rem.text, add.text);
      if (result) {
        rem.spans = result.oldSpans;
        add.spans = result.newSpans;
      }
    }
  }
}

/**
 * Group a flat diff op stream into standard hunks with `contextLines` of surrounding
 * unchanged context, collapsing long unchanged interior spans.
 */
function buildHunksFromOps(
  ops: readonly RawDiffOp[],
  baseOldLine: number | null,
  baseNewLine: number | null,
  occurrences?: { count: number; lines: number[] },
): { hunks: DiffHunk[]; added: number; removed: number } {
  const changedIndices: number[] = [];
  let added = 0;
  let removed = 0;
  for (let i = 0; i < ops.length; i++) {
    const t = ops[i].type;
    if (t === 'add') {
      added++;
      changedIndices.push(i);
    } else if (t === 'remove') {
      removed++;
      changedIndices.push(i);
    }
  }

  if (changedIndices.length === 0) {
    return { hunks: [], added: 0, removed: 0 };
  }

  // Build merged [start, end] inclusive op ranges with surrounding context.
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = [];
  for (const [start, end] of ranges) {
    const lines: DiffLine[] = [];
    let firstOld: number | null = null;
    let firstNew: number | null = null;
    let oldCount = 0;
    let newCount = 0;

    for (let i = start; i <= end; i++) {
      const op = ops[i];
      const oldLine =
        op.oldOffset !== null && baseOldLine !== null ? baseOldLine + op.oldOffset : null;
      const newLine =
        op.newOffset !== null && baseNewLine !== null ? baseNewLine + op.newOffset : null;
      if (op.type !== 'add') {
        oldCount++;
        if (firstOld === null && oldLine !== null) firstOld = oldLine;
      }
      if (op.type !== 'remove') {
        newCount++;
        if (firstNew === null && newLine !== null) firstNew = newLine;
      }
      lines.push({
        type: op.type,
        text: op.text,
        oldLine,
        newLine,
      });
    }

    enrichInlineHighlights(lines);
    hunks.push({
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      ...(occurrences ? { occurrences } : {}),
      lines,
    });
  }

  return { hunks, added, removed };
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Compute diff hunks directly from edit-file `{ target, replacement }` actions.
 * When `oldText` is provided, locates exact 1-based line numbers via fast `indexOf`
 * (and expands unique mid-line matches to their full containing lines).
 */
function computeDiffFromEditActions(
  edits: readonly EditAction[],
  oldText?: string | null,
): ComputedDiff {
  const normalizedOld = oldText ? oldText.replace(/\r\n/g, '\n') : null;
  const allHunks: DiffHunk[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let anyTruncated = false;

  // Track cumulative line delta across sequentially located single-occurrence edits
  // when all earlier edits have known file positions.
  const locatedEdits: Array<{
    order: number;
    sortLine: number;
    oldStart: number | null;
    oldSnippet: string;
    newSnippet: string;
    occurrences?: { count: number; lines: number[] };
  }> = [];

  for (let i = 0; i < edits.length; i++) {
    const targetNorm = edits[i].target.replace(/\r\n/g, '\n');
    const replNorm = edits[i].replacement.replace(/\r\n/g, '\n');

    if (normalizedOld && targetNorm.length > 0) {
      const matchIndices: number[] = [];
      let searchPos = 0;
      while (searchPos <= normalizedOld.length) {
        const found = normalizedOld.indexOf(targetNorm, searchPos);
        if (found === -1) break;
        matchIndices.push(found);
        searchPos = found + targetNorm.length;
        if (matchIndices.length >= MAX_TRACKED_OCCURRENCES) break;
      }

      if (matchIndices.length === 1) {
        const matchIdx = matchIndices[0];
        const lineStartIdx = normalizedOld.lastIndexOf('\n', matchIdx - 1) + 1;
        const matchEndIdx = matchIdx + targetNorm.length;
        // If target already ends with a newline, keep its exact trailing boundary;
        // otherwise expand to the end of its final containing line.
        const endsWithNewline = targetNorm.endsWith('\n');
        const nextNl = endsWithNewline
          ? matchEndIdx
          : normalizedOld.indexOf('\n', matchEndIdx);
        const lineEndIdx = nextNl === -1 ? normalizedOld.length : nextNl;

        const prefixOnLine = normalizedOld.slice(lineStartIdx, matchIdx);
        const suffixOnLine = endsWithNewline
          ? ''
          : normalizedOld.slice(matchEndIdx, lineEndIdx);

        const startLine = 1 + countNewlines(normalizedOld, 0, lineStartIdx);
        const oldFull = `${prefixOnLine}${targetNorm}${suffixOnLine}`;
        const newFull = `${prefixOnLine}${replNorm}${suffixOnLine}`;

        locatedEdits.push({
          order: i,
          sortLine: startLine,
          oldStart: startLine,
          oldSnippet: oldFull,
          newSnippet: newFull,
        });
        continue;
      }

      if (matchIndices.length > 1) {
        const lines: number[] = [];
        let cursor = 0;
        let lineNum = 1;
        for (const idx of matchIndices) {
          lineNum += countNewlines(normalizedOld, cursor, idx);
          lines.push(lineNum);
          cursor = idx;
        }
        // Count any additional occurrences past MAX_TRACKED_OCCURRENCES for an accurate total.
        let totalCount = matchIndices.length;
        while (searchPos <= normalizedOld.length) {
          const found = normalizedOld.indexOf(targetNorm, searchPos);
          if (found === -1) break;
          totalCount++;
          searchPos = found + targetNorm.length;
        }
        locatedEdits.push({
          order: i,
          sortLine: lines[0],
          oldStart: null,
          oldSnippet: targetNorm,
          newSnippet: replNorm,
          occurrences: { count: totalCount, lines },
        });
        continue;
      }
    }

    locatedEdits.push({
      order: i,
      sortLine: Number.MAX_SAFE_INTEGER,
      oldStart: null,
      oldSnippet: targetNorm,
      newSnippet: replNorm,
    });
  }

  // Sort multi-edits by their file line position when located (stable fallback to original order).
  locatedEdits.sort((a, b) => a.sortLine - b.sortLine || a.order - b.order);

  let cumulativeDelta = 0;
  let newLineShiftedUnknown = false;
  for (const item of locatedEdits) {
    const oldLines = splitLines(item.oldSnippet);
    const newLines = splitLines(item.newSnippet);
    const { ops, truncated } = diffLinesMyers(oldLines, newLines);
    if (truncated) anyTruncated = true;

    const baseOld = item.oldStart;
    const baseNew =
      baseOld !== null && !newLineShiftedUnknown
        ? Math.max(1, baseOld + cumulativeDelta)
        : null;
    const { hunks, added, removed } = buildHunksFromOps(ops, baseOld, baseNew, item.occurrences);

    if (baseOld !== null) {
      cumulativeDelta += newLines.length - oldLines.length;
    } else if (item.occurrences && newLines.length !== oldLines.length) {
      newLineShiftedUnknown = true;
    }

    allHunks.push(...hunks);
    totalAdded += added;
    totalRemoved += removed;
  }

  return {
    hunks: allHunks,
    stats: { added: totalAdded, removed: totalRemoved },
    ...(anyTruncated ? { truncated: true } : {}),
  };
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

/**
 * Parse a unified diff patch string into the shared `ComputedDiff` model.
 */
function parseUnifiedPatch(patchText: string): ComputedDiff {
  const rawLines = patchText.replace(/\r\n/g, '\n').split('\n');
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let curOld = 1;
  let curNew = 1;
  let added = 0;
  let removed = 0;

  const flushCurrent = () => {
    if (current && current.lines.length > 0) {
      enrichInlineHighlights(current.lines);
      hunks.push(current);
    }
    current = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      continue;
    }
    const headerMatch = line.match(HUNK_HEADER_RE);
    if (headerMatch) {
      flushCurrent();
      const oldStart = Number(headerMatch[1]);
      const oldCount = headerMatch[2] !== undefined ? Number(headerMatch[2]) : 1;
      const newStart = Number(headerMatch[3]);
      const newCount = headerMatch[4] !== undefined ? Number(headerMatch[4]) : 1;
      curOld = oldStart;
      curNew = newStart;
      current = { oldStart, oldCount, newStart, newCount, lines: [] };
      continue;
    }

    if (line === '\\ No newline at end of file') continue;

    // Ignore trailing empty line produced by splitting a newline-terminated patch.
    if (i === rawLines.length - 1 && line === '') continue;

    if (!current) {
      // Patch without explicit @@ header: start a single synthetic hunk.
      current = { oldStart: null, oldCount: 0, newStart: null, newCount: 0, lines: [] };
    }

    if (line.startsWith('+')) {
      added++;
      current.lines.push({
        type: 'add',
        text: line.slice(1),
        oldLine: null,
        newLine: current.newStart !== null ? curNew++ : null,
      });
    } else if (line.startsWith('-')) {
      removed++;
      current.lines.push({
        type: 'remove',
        text: line.slice(1),
        oldLine: current.oldStart !== null ? curOld++ : null,
        newLine: null,
      });
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      current.lines.push({
        type: 'context',
        text,
        oldLine: current.oldStart !== null ? curOld++ : null,
        newLine: current.newStart !== null ? curNew++ : null,
      });
    }
  }
  flushCurrent();

  return { hunks, stats: { added, removed } };
}

function computeDiffFromFullText(oldText: string, newText: string): ComputedDiff {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const { ops, truncated } = diffLinesMyers(oldLines, newLines);
  const { hunks, added, removed } = buildHunksFromOps(ops, 1, 1);
  return {
    hunks,
    stats: { added, removed },
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * Project a hunk's unified line sequence into paired side-by-side rows without
 * recomputing the diff.
 */
export function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'context') {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }

    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i].type === 'remove') {
      removed.push(lines[i++]);
    }
    while (i < lines.length && lines[i].type === 'add') {
      added.push(lines[i++]);
    }

    const count = Math.max(removed.length, added.length);
    for (let k = 0; k < count; k++) {
      rows.push({
        left: removed[k] ?? null,
        right: added[k] ?? null,
      });
    }
  }
  return rows;
}

// ── Lightweight L1 Memory LRU Cache ─────────────────────────────────────────
// Stores only compact ComputedDiff objects (~1-3 KB each, never retaining large
// oldText/newText strings) so Virtuoso remounts, session switches, and
// Split <-> Unified toggles hit in O(1) without recomputing Myers.

function fnv1aPair(input: string, seedA = 0x811c9dc5, seedB = 0x01000193): [number, number] {
  let h1 = seedA >>> 0;
  let h2 = seedB >>> 0;
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return [h1 >>> 0, h2 >>> 0];
}

function hashString(text: string): string {
  const [h1, h2] = fnv1aPair(text);
  return `${text.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

function buildCacheKey(input: DiffComputeInput): string {
  if (input.patchText) {
    return `p:${hashString(input.patchText)}`;
  }
  if (input.edits && input.edits.length > 0) {
    const parts = input.edits.map((e) => `${hashString(e.target)}>${hashString(e.replacement)}`);
    const oldSig = input.oldText ? hashString(input.oldText) : '0';
    return `e:${oldSig}|${parts.join(',')}`;
  }
  return `f:${hashString(input.oldText ?? '')}|${hashString(input.newText ?? '')}`;
}

const ownerCache = new WeakMap<object, Map<string, ComputedDiff>>();
const lruCache = new Map<string, ComputedDiff>();

function getFromLru(key: string): ComputedDiff | undefined {
  const hit = lruCache.get(key);
  if (!hit) return undefined;
  lruCache.delete(key);
  lruCache.set(key, hit);
  return hit;
}

function putInLru(key: string, value: ComputedDiff): void {
  if (lruCache.has(key)) {
    lruCache.delete(key);
  } else if (lruCache.size >= MAX_LRU_ENTRIES) {
    const oldestKey = lruCache.keys().next().value;
    if (oldestKey !== undefined) lruCache.delete(oldestKey);
  }
  lruCache.set(key, value);
}

/**
 * Compute (or retrieve from the L1 LRU cache) a structured `ComputedDiff`.
 * Pass an immutable `cacheOwner` object (e.g. a `ToolCallContent` item) to
 * short-circuit even string fingerprinting on repeated renders.
 */
export function getComputedDiff(
  input: DiffComputeInput,
  cacheOwner?: object,
  ownerSlotKey = 'default',
): ComputedDiff {
  if (cacheOwner) {
    const hit = ownerCache.get(cacheOwner)?.get(ownerSlotKey);
    if (hit) return hit;
  }

  const key = buildCacheKey(input);
  let computed = getFromLru(key);

  if (!computed) {
    if (input.patchText) {
      computed = parseUnifiedPatch(input.patchText);
    } else if (input.edits && input.edits.length > 0) {
      computed = computeDiffFromEditActions(input.edits, input.oldText);
    } else {
      computed = computeDiffFromFullText(input.oldText ?? '', input.newText ?? '');
    }
    putInLru(key, computed);
  }

  if (cacheOwner) {
    let slotMap = ownerCache.get(cacheOwner);
    if (!slotMap) {
      slotMap = new Map();
      ownerCache.set(cacheOwner, slotMap);
    }
    slotMap.set(ownerSlotKey, computed);
  }

  return computed;
}

export function clearDiffCacheForTests(): void {
  lruCache.clear();
}
