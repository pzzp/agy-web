/**
 * Parser- and AST-level Markdown extensions for the unified/remark stack
 * (zero regex preprocessing on raw Markdown strings):
 *
 * 1. remarkLatexMath — native micromark state-machine syntax extension adding
 *    single-line display math `$$...$$` at flow level (preserving list and
 *    blockquote nesting). Emits standard `micromark-extension-math` tokens so
 *    `mdast-util-math` + `rehype-katex` produce native `math` nodes.
 *    Follows CommonMark / VS Code / GitHub conventions: only `$...$` and
 *    `$$...$$` are treated as math delimiters; `\(...\)` and `\[...\]` stay
 *    standard CommonMark backslash escapes.
 * 2. remarkFixCurrencyMath — Pandoc/VS Code AST guard reverting single-dollar currency
 *    false positives (e.g. "$5 and $10") parsed by remark-math.
 * 3. remarkLinkifyFileUrls — AST-level bare `file://...` autolinker (skips code/math/links).
 * 4. remarkHighlightMark — AST-level `==highlighted==` -> `<mark>` support.
 * 5. remarkCjkFriendlyEmphasis — parser-level micromark extension relaxing
 *    CommonMark §6.2 flanking rules for `*`/`**` when adjacent to CJK characters
 *    or CJK punctuation (leaves `_` and ASCII math like `2*(x+1)*3` untouched).
 */

// ---------------------------------------------------------------------------
// Minimal structural types for micromark state machines & mdast AST nodes
// (avoids depending directly on transitive micromark-util-types declarations).
// ---------------------------------------------------------------------------

type Code = number | null;
type State = (code: Code) => State | undefined;

interface MicromarkPoint {
  line: number;
  column: number;
  offset: number;
  _index: number;
  _bufferIndex: number;
}

interface MicromarkToken {
  type: string;
  start: MicromarkPoint;
  end: MicromarkPoint;
  _open?: boolean;
  _close?: boolean;
}

type MicromarkEvent = ['enter' | 'exit', MicromarkToken, MicromarkTokenizeContext];

interface MicromarkEffects {
  enter(type: string, fields?: Record<string, unknown>): MicromarkToken;
  exit(type: string): MicromarkToken;
  consume(code: number): void;
  attempt(construct: MicromarkConstruct, ok: State, nok?: State): State;
}

interface MicromarkTokenizeContext {
  interrupt?: boolean;
  previous?: Code;
  parser?: {
    constructs: {
      attentionMarkers?: { null?: Code[] };
      insideSpan?: { null?: MicromarkConstruct[] };
    };
  };
}

type MicromarkTokenizer = (
  this: MicromarkTokenizeContext,
  effects: MicromarkEffects,
  ok: State,
  nok: State,
) => State;

type MicromarkResolver = (
  events: MicromarkEvent[],
  context: MicromarkTokenizeContext,
) => MicromarkEvent[];

interface MicromarkConstruct {
  name?: string;
  add?: 'before' | 'after';
  tokenize?: MicromarkTokenizer;
  resolveAll?: MicromarkResolver;
  concrete?: boolean;
  partial?: boolean;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
  [key: string]: unknown;
}

interface VFileLike {
  value?: unknown;
}

// ---------------------------------------------------------------------------
// Character code helpers (micromark conventions)
// ---------------------------------------------------------------------------

const CODE_DOLLAR = 36; // $
const CODE_ASTERISK = 42; // *
const CODE_SPACE = 32;

function isLineEnding(code: Code): code is number {
  return code === -5 || code === -4 || code === -3;
}

function isHorizontalSpace(code: Code): code is number {
  return code === -2 || code === -1 || code === CODE_SPACE;
}

function consumeHorizontalSpaces(
  effects: MicromarkEffects,
  next: State,
  tokenType: string,
  maxCount?: number,
): State {
  let count = 0;
  return start;

  function start(code: Code): State | undefined {
    if (isHorizontalSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.enter(tokenType);
      return loop(code);
    }
    return next(code);
  }

  function loop(code: Code): State | undefined {
    if (isHorizontalSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.consume(code);
      count++;
      return loop;
    }
    effects.exit(tokenType);
    return next(code);
  }
}

// ---------------------------------------------------------------------------
// 1. Micromark construct: single-line display math `$$...$$` (flow[36])
// ---------------------------------------------------------------------------

const singleLineDollarMathFlow: MicromarkConstruct = {
  name: 'singleLineDollarMathFlow',
  concrete: true,
  tokenize(effects, ok, nok) {
    let sizeOpen = 0;
    let hasNonSpace = false;
    let inValue = false;

    const closeFenceConstruct: MicromarkConstruct = {
      partial: true,
      tokenize(subEffects, subOk, subNok) {
        let sizeClose = 0;
        return closeStart;

        function closeStart(code: Code): State | undefined {
          if (code !== CODE_DOLLAR) return subNok(code);
          subEffects.enter('mathFlowFence');
          subEffects.enter('mathFlowFenceSequence');
          return closeSeq(code);
        }

        function closeSeq(code: Code): State | undefined {
          if (code === CODE_DOLLAR) {
            subEffects.consume(code);
            sizeClose++;
            return closeSeq;
          }
          if (sizeClose !== sizeOpen) return subNok(code);
          subEffects.exit('mathFlowFenceSequence');
          return consumeHorizontalSpaces(subEffects, afterCloseSpaces, 'whitespace')(code);
        }

        function afterCloseSpaces(code: Code): State | undefined {
          if (code === null || isLineEnding(code)) {
            subEffects.exit('mathFlowFence');
            return subOk(code);
          }
          return subNok(code);
        }
      },
    };

    return start;

    function start(code: Code): State | undefined {
      if (code !== CODE_DOLLAR) return nok(code);
      effects.enter('mathFlow');
      effects.enter('mathFlowFence');
      effects.enter('mathFlowFenceSequence');
      return openSeq(code);
    }

    function openSeq(code: Code): State | undefined {
      if (code === CODE_DOLLAR) {
        effects.consume(code);
        sizeOpen++;
        return openSeq;
      }
      // Multiline `$$\n...\n$$` is handled by micromark-extension-math's `mathFlow`.
      if (sizeOpen < 2 || code === null || isLineEnding(code)) {
        return nok(code);
      }
      effects.exit('mathFlowFenceSequence');
      effects.exit('mathFlowFence');
      return beforeValue(code);
    }

    function beforeValue(code: Code): State | undefined {
      if (code === null || isLineEnding(code)) return nok(code);
      if (code === CODE_DOLLAR) {
        if (!hasNonSpace) return nok(code);
        return effects.attempt(closeFenceConstruct, done, consumeDollarAsValue)(code);
      }
      effects.enter('mathFlowValue');
      inValue = true;
      return value(code);
    }

    function value(code: Code): State | undefined {
      if (code === null || isLineEnding(code)) {
        return nok(code);
      }
      if (code === CODE_DOLLAR) {
        if (inValue) {
          effects.exit('mathFlowValue');
          inValue = false;
        }
        if (!hasNonSpace) return nok(code);
        return effects.attempt(closeFenceConstruct, done, consumeDollarAsValue)(code);
      }
      if (!isHorizontalSpace(code)) {
        hasNonSpace = true;
      }
      effects.consume(code);
      return value;
    }

    function consumeDollarAsValue(code: Code): State | undefined {
      if (code !== CODE_DOLLAR) return nok(code);
      effects.enter('mathFlowValue');
      inValue = true;
      hasNonSpace = true;
      effects.consume(code);
      return value;
    }

    function done(code: Code): State | undefined {
      effects.exit('mathFlow');
      return ok(code);
    }
  },
};

/**
 * Remark plugin that registers the parser-level micromark extension for
 * single-line `$$...$$` display math. Must be paired with `remarkMath`
 * (which registers `mdast-util-math` and standard `$...$` / multiline `$$` math).
 */
export function remarkLatexMath(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  const micromarkExtensions =
    data.micromarkExtensions ?? (data.micromarkExtensions = []);
  micromarkExtensions.push({
    flow: {
      [CODE_DOLLAR]: singleLineDollarMathFlow,
    },
  });
}

// ---------------------------------------------------------------------------
// 4. AST-level plugins (currency guard, bare file:// autolinker, ==mark==)
// ---------------------------------------------------------------------------

/**
 * Revert single-dollar inlineMath false positives caused by currency amounts
 * (e.g. "The book costs $5 and the pen costs $10.") following Pandoc/VS Code rules:
 * single-dollar math cannot have edge whitespace or a closing `$` followed by a digit.
 */
export function remarkFixCurrencyMath() {
  return (tree: MdastNode, file?: VFileLike) => {
    const raw = typeof file?.value === 'string' ? file.value : null;
    const visit = (node: MdastNode) => {
      if (!Array.isArray(node.children)) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child.type === 'inlineMath' && typeof child.value === 'string') {
          const val = child.value;
          const startOff = child.position?.start?.offset;
          const endOff = child.position?.end?.offset;
          const isSingleDollar =
            raw !== null && typeof startOff === 'number'
              ? raw[startOff] === '$' && raw[startOff + 1] !== '$'
              : typeof startOff === 'number' && typeof endOff === 'number'
                ? endOff - startOff === val.length + 2
                : true;

          if (isSingleDollar) {
            const next = node.children[i + 1];
            const nextStartsWithDigit =
              next?.type === 'text' && typeof next.value === 'string' && /^\d/.test(next.value);
            if (/^\s/.test(val) || /\s$/.test(val) || nextStartsWithDigit) {
              node.children[i] = { type: 'text', value: `$${val}$` };
              continue;
            }
          }
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

const BARE_FILE_URL_RE = /file:\/\/[^\s<>)\]"'`]+/gi;

/**
 * Convert bare `file://...` URLs in mdast text nodes into `link` nodes,
 * automatically skipping code blocks, inline code, math, links, and images.
 */
export function remarkLinkifyFileUrls() {
  return (tree: MdastNode) => {
    const visit = (node: MdastNode) => {
      if (
        !Array.isArray(node.children) ||
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'math' ||
        node.type === 'inlineMath' ||
        node.type === 'link' ||
        node.type === 'linkReference' ||
        node.type === 'definition' ||
        node.type === 'image' ||
        node.type === 'imageReference'
      ) {
        return;
      }
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('file://')) {
          const text = child.value;
          let lastIdx = 0;
          let matched = false;
          BARE_FILE_URL_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = BARE_FILE_URL_RE.exec(text)) !== null) {
            const rawUrl = m[0];
            const cleaned = rawUrl.replace(/[.,;!?]+$/, '');
            if (!cleaned) continue;
            if (m.index > lastIdx) {
              next.push({ type: 'text', value: text.slice(lastIdx, m.index) });
            }
            next.push({
              type: 'link',
              url: cleaned,
              children: [{ type: 'text', value: cleaned }],
            });
            lastIdx = m.index + cleaned.length;
            matched = true;
          }
          if (matched) {
            if (lastIdx < text.length) {
              next.push({ type: 'text', value: text.slice(lastIdx) });
            }
            continue;
          }
        } else {
          visit(child);
        }
        next.push(child);
      }
      node.children = next;
    };
    visit(tree);
  };
}

const MARK_RE = /==([^=\n](?:[^=\n]*?[^=\n\s])?)==/g;

/** Support `==highlighted text==` syntax outside code and math nodes. */
export function remarkHighlightMark() {
  return (tree: MdastNode) => {
    const visit = (node: MdastNode) => {
      if (
        !Array.isArray(node.children) ||
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'math' ||
        node.type === 'inlineMath'
      ) {
        return;
      }
      const next: MdastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('==')) {
          const text = child.value;
          let lastIdx = 0;
          let matched = false;
          MARK_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = MARK_RE.exec(text)) !== null) {
            if (m.index > lastIdx) {
              next.push({ type: 'text', value: text.slice(lastIdx, m.index) });
            }
            next.push({
              type: 'acpMark',
              data: { hName: 'mark' },
              children: [{ type: 'text', value: m[1] }],
            });
            lastIdx = m.index + m[0].length;
            matched = true;
          }
          if (matched) {
            if (lastIdx < text.length) {
              next.push({ type: 'text', value: text.slice(lastIdx) });
            }
            continue;
          }
        } else {
          visit(child);
        }
        next.push(child);
      }
      node.children = next;
    };
    visit(tree);
  };
}

// ---------------------------------------------------------------------------
// 5. Micromark construct: CJK-friendly `*` / `**` emphasis & strong
// ---------------------------------------------------------------------------

const UNICODE_PUNCT_RE = /\p{P}|\p{S}/u;
const UNICODE_SPACE_RE = /\s/;
const CJK_CHAR_RE =
  /[\u2E80-\u2EFF\u3040-\u309F\u30A0-\u30FF\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const CJK_PUNCT_RE = /[“”‘’（）【】《》〈〉「」『』〔〕、。！？：；，·…—～]/;
const CJK_STAR_SEQ_TOKEN = 'cjkStarAttentionSequence';

function classifyAttentionCode(code: Code | undefined): 1 | 2 | undefined {
  if (code === null || code === undefined || code < 0 || code === CODE_SPACE) return 1;
  const ch = String.fromCodePoint(code);
  if (UNICODE_SPACE_RE.test(ch)) return 1;
  if (UNICODE_PUNCT_RE.test(ch)) return 2;
  return undefined;
}

function isCjkCode(code: Code | undefined): boolean {
  return code !== null && code !== undefined && code >= 0x2e80 && CJK_CHAR_RE.test(String.fromCodePoint(code));
}

function isCjkPunctCode(code: Code | undefined): boolean {
  return code !== null && code !== undefined && code > 0x7f && CJK_PUNCT_RE.test(String.fromCodePoint(code));
}

function movePoint(point: MicromarkPoint, offset: number): void {
  point.column += offset;
  point.offset += offset;
  point._bufferIndex += offset;
}

function spliceEvents(
  target: MicromarkEvent[],
  start: number,
  remove: number,
  items: MicromarkEvent[],
): void {
  if (items.length <= 10_000) {
    target.splice(start, remove, ...items);
    return;
  }
  const tail = target.slice(start + remove);
  target.length = start;
  for (let i = 0; i < items.length; i++) target.push(items[i]);
  for (let i = 0; i < tail.length; i++) target.push(tail[i]);
}

function resolveAllCjkStarAttention(
  events: MicromarkEvent[],
  context: MicromarkTokenizeContext,
): MicromarkEvent[] {
  const insideResolvers = context.parser?.constructs.insideSpan?.null ?? [];
  let index = -1;

  while (++index < events.length) {
    if (
      events[index][0] === 'enter' &&
      events[index][1].type === CJK_STAR_SEQ_TOKEN &&
      events[index][1]._close
    ) {
      let open = index;
      while (open--) {
        if (
          events[open][0] === 'exit' &&
          events[open][1].type === CJK_STAR_SEQ_TOKEN &&
          events[open][1]._open
        ) {
          const openToken = events[open][1];
          const closeToken = events[index][1];
          const openLen = openToken.end.offset - openToken.start.offset;
          const closeLen = closeToken.end.offset - closeToken.start.offset;

          if (
            (openToken._close || closeToken._open) &&
            closeLen % 3 !== 0 &&
            (openLen + closeLen) % 3 === 0
          ) {
            continue;
          }

          const use = openLen > 1 && closeLen > 1 ? 2 : 1;
          const start: MicromarkPoint = { ...openToken.end };
          const end: MicromarkPoint = { ...closeToken.start };
          movePoint(start, -use);
          movePoint(end, use);

          const openingSequence: MicromarkToken = {
            type: use > 1 ? 'strongSequence' : 'emphasisSequence',
            start,
            end: { ...openToken.end },
          };
          const closingSequence: MicromarkToken = {
            type: use > 1 ? 'strongSequence' : 'emphasisSequence',
            start: { ...closeToken.start },
            end,
          };
          const text: MicromarkToken = {
            type: use > 1 ? 'strongText' : 'emphasisText',
            start: { ...openToken.end },
            end: { ...closeToken.start },
          };
          const group: MicromarkToken = {
            type: use > 1 ? 'strong' : 'emphasis',
            start: { ...openingSequence.start },
            end: { ...closingSequence.end },
          };

          openToken.end = { ...openingSequence.start };
          closeToken.start = { ...closingSequence.end };

          const nextEvents: MicromarkEvent[] = [];
          if (openToken.end.offset - openToken.start.offset > 0) {
            nextEvents.push(['enter', openToken, context], ['exit', openToken, context]);
          }
          nextEvents.push(
            ['enter', group, context],
            ['enter', openingSequence, context],
            ['exit', openingSequence, context],
            ['enter', text, context],
          );

          let inner = events.slice(open + 1, index);
          for (const construct of insideResolvers) {
            if (construct.resolveAll) {
              inner = construct.resolveAll(inner, context);
            }
          }
          for (let i = 0; i < inner.length; i++) nextEvents.push(inner[i]);

          nextEvents.push(
            ['exit', text, context],
            ['enter', closingSequence, context],
            ['exit', closingSequence, context],
            ['exit', group, context],
          );

          let offset = 0;
          if (closeToken.end.offset - closeToken.start.offset > 0) {
            nextEvents.push(['enter', closeToken, context], ['exit', closeToken, context]);
            offset = 2;
          }

          spliceEvents(events, open - 1, index - open + 3, nextEvents);
          index = open + nextEvents.length - offset - 2;
          break;
        }
      }
    }
  }

  for (let i = 0; i < events.length; i++) {
    if (events[i][1].type === CJK_STAR_SEQ_TOKEN) {
      events[i][1].type = 'data';
    }
  }
  return events;
}

const cjkStarAttention: MicromarkConstruct = {
  name: 'cjkStarAttention',
  add: 'before',
  resolveAll: resolveAllCjkStarAttention,
  tokenize(effects, ok, nok) {
    const attentionMarkers = this.parser?.constructs.attentionMarkers?.null ?? [];
    const previous = this.previous;
    const before = classifyAttentionCode(previous);

    return start;

    function start(code: Code): State | undefined {
      if (code !== CODE_ASTERISK) return nok(code);
      effects.enter(CJK_STAR_SEQ_TOKEN);
      return inside(code);
    }

    function inside(code: Code): State | undefined {
      if (code === CODE_ASTERISK) {
        effects.consume(code);
        return inside;
      }
      const token = effects.exit(CJK_STAR_SEQ_TOKEN);
      const after = classifyAttentionCode(code);
      const open =
        !after ||
        (after === 2 && Boolean(before || isCjkCode(previous) || isCjkPunctCode(code))) ||
        attentionMarkers.includes(code);
      const close =
        !before ||
        (before === 2 && Boolean(after || isCjkCode(code) || isCjkPunctCode(previous))) ||
        attentionMarkers.includes(previous ?? null);
      token._open = Boolean(open);
      token._close = Boolean(close);
      return ok(code);
    }
  },
};

/**
 * Remark plugin that enables CJK-friendly `*` / `**` emphasis flanking at the
 * micromark parser level so patterns like `表示**“内容”**。` or `**`code`**的说明`
 * render cleanly without affecting `_` underscores or ASCII expressions like `2*(x+1)*3`.
 */
export function remarkCjkFriendlyEmphasis(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  const micromarkExtensions =
    data.micromarkExtensions ?? (data.micromarkExtensions = []);
  micromarkExtensions.push({
    text: {
      [CODE_ASTERISK]: cjkStarAttention,
    },
    insideSpan: {
      null: [cjkStarAttention],
    },
  });
}
