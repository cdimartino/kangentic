import { fromMarkdown } from 'mdast-util-from-markdown';
import { Parser, type DefaultTreeAdapterMap, type ParserErrorHandler, type Token } from 'parse5';
import { normalizeForMatch, shownFinalLine, TEXT_MATCH_NO_REPLY_REASON, textMatchMatches, type FinalLineMatch } from './final-line-match';

// Reply parsing stays outside the renderer's static graph, unlike pattern editing.
const CITATION_TAG = 'oai-mem-citation';
const CITATION_OPEN = `<${CITATION_TAG}>`;
const CITATION_CLOSE = `</${CITATION_TAG}>`;
const CITATION_SECTIONS_FROM_END = [
  ['<rollout_ids>', '</rollout_ids>'],
  ['<citation_entries>', '</citation_entries>'],
] as const;
const CITATION_TAGS = new Set<string>([CITATION_OPEN, CITATION_CLOSE, ...CITATION_SECTIONS_FROM_END.flat()]);

function previousNonblankLine(lines: readonly string[], index: number): number {
  while (index > 0) {
    index -= 1;
    if (lines[index].trim() !== '') return index;
  }
  return -1;
}

/** Walk backwards over the ordered sections, stopping at any reserved tag. */
function citationFooterStart(lines: readonly string[], end: number): number | null {
  // Flush-left outer tags distinguish the footer from examples inside Markdown lists.
  if (lines[end]?.trimEnd() !== CITATION_CLOSE) return null;
  let index = previousNonblankLine(lines, end);
  for (const [openingTag, closingTag] of CITATION_SECTIONS_FROM_END) {
    if (lines[index]?.trim() !== closingTag) return null;
    index -= 1;
    while (index >= 0 && !CITATION_TAGS.has(lines[index].trim())) index -= 1;
    if (lines[index]?.trim() !== openingTag) return null;
    index = previousNonblankLine(lines, index);
  }
  return lines[index]?.trimEnd() === CITATION_OPEN ? index : null;
}

type MarkdownNode = {
  type: string;
  position?: ReturnType<typeof fromMarkdown>['position'];
  children?: readonly MarkdownNode[];
  value?: string;
};

class CitationHtmlParser extends Parser<DefaultTreeAdapterMap> {
  override onStartTag(token: Token.TagToken): void {
    // A JSX tag can self-close before HTML would enter a raw-text or select state.
    if (!token.selfClosing) super.onStartTag(token);
  }
}

function citationHtmlParser(onParseError?: ParserErrorHandler) {
  return CitationHtmlParser.getFragmentParser<DefaultTreeAdapterMap>(null, { sourceCodeLocationInfo: true, onParseError });
}

function boundContainerHtml(text: string): string {
  let openComment = false;
  const parser = citationHtmlParser((error) => { if (error.code === 'eof-in-comment') openComment = true; });
  const onEof = parser.onEof.bind(parser);
  const closingTags: string[] = [];
  let captured = false;
  let end = text.length;
  parser.onEof = (token) => {
    // Template EOF processing can call onEof again after popping the template.
    if (!captured) {
      captured = true;
      const stack = parser.openElements;
      for (let index = stack.stackTop; index >= 0; index = stack.slotBelow(index)) {
        const node = stack.items[index];
        if (!('tagName' in node)) continue;
        const startTag = node.sourceCodeLocation?.startTag;
        if (!startTag) continue;
        if (node.tagName === 'plaintext') end = startTag.startOffset;
        else closingTags.push(`</${node.tagName}>`);
      }
    }
    onEof(token);
  };
  parser.tokenizer.write(text, true);
  return text.slice(0, end) + (openComment ? '\n-->' : '') + closingTags.join('');
}

function startsInsideLiteralBlock(reply: string, offset: number): boolean {
  const htmlBeforeFooter: Array<{ fragments: string[]; container: MarkdownNode | null }> = [];
  const pending: Array<{ node: MarkdownNode; container: MarkdownNode | null }> = fromMarkdown(reply).children
    .map((node) => ({ node, container: null })).reverse();
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, container } = entry;
    const { type, position, children } = node;
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined || start >= offset) continue;
    if (type === 'code' && !container && offset < end) return true;
    if (type === 'html') {
      const text = container && end <= offset ? node.value ?? '' : reply.slice(start, Math.min(offset, end));
      const previous = htmlBeforeFooter.at(-1);
      if (previous?.container === container) previous.fragments.push(text);
      else htmlBeforeFooter.push({ fragments: [text], container });
    }
    if (children) {
      const childContainer = type === 'listItem' || type === 'blockquote' ? node : container;
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push({ node: children[index], container: childContainer });
      }
    }
  }
  if (!htmlBeforeFooter.some(({ container }) => !container)) return false;

  // Unclosed HTML in a container ends at its Markdown boundary.
  const sections = htmlBeforeFooter.map(({ fragments, container }) => {
    const text = fragments.join('\n');
    return { text: container ? boundContainerHtml(text) : text, container };
  });
  const prefix = sections.map(({ text }) => text + '\n').join('');
  const containerOffsets = new Uint8Array(prefix.length);
  let start = 0;
  for (const { text, container } of sections) {
    if (container) containerOffsets.fill(1, start, start + text.length);
    start += text.length + 1;
  }

  const parser = citationHtmlParser();
  parser.tokenizer.write(prefix + CITATION_OPEN + CITATION_CLOSE, true);
  const fragment = parser.getFragment();

  // Keep nested pairs so an inner closing tag cannot close the outer disclosure.
  const nodes = [...fragment.childNodes];
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    if (!('tagName' in node)) continue;
    if (node.tagName === CITATION_TAG && node.sourceCodeLocation?.startOffset === prefix.length) {
      for (let parent = node.parentNode; parent && 'tagName' in parent; parent = parent.parentNode) {
        const opening = parent.sourceCodeLocation?.startTag?.startOffset;
        if (opening !== undefined && containerOffsets[opening] === 0) return true;
      }
      return false;
    }
    for (const child of node.childNodes) nodes.push(child);
  }
  return true;
}

export function hasMemoryCitationTail(reply: string): boolean {
  return reply.trimEnd().endsWith(CITATION_CLOSE);
}

/** Return the reply with its terminal citation removed, or null if nothing was removed. */
export function normalizeMemoryCitationReply(reply: string): string | null {
  if (!hasMemoryCitationTail(reply)) return null;
  const trimmed = reply.trimEnd();

  const lines = trimmed.split('\n');
  let end = lines.length - 1;
  let footerStart = lines.length;
  for (let start = citationFooterStart(lines, end); start !== null; start = citationFooterStart(lines, end)) {
    footerStart = start;
    end = previousNonblankLine(lines, start);
  }
  if (footerStart === lines.length) return null;
  let offset = 0;
  for (let index = 0; index < footerStart; index += 1) offset += lines[index].length + 1;
  if (startsInsideLiteralBlock(trimmed, offset)) return null;
  return lines.slice(0, end + 1).join('\n').trimEnd();
}

export function stripMemoryCitationFooter(reply: string): string {
  return normalizeMemoryCitationReply(reply) ?? reply;
}

export type FinalLineReply = string | { text: string; finalLine?: string } | null | undefined;

export function replyText(reply: FinalLineReply): string | null {
  return typeof reply === 'string' ? reply : reply?.text ?? null;
}

export function lastWordLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (normalizeForMatch(lines[index]) !== '') return lines[index].trim();
  }
  return null;
}

/**
 * The reply's last line that has a word in it once normalized, trimmed but
 * otherwise as written, or null when no line does.
 */
export function finalMatchLine(reply: FinalLineReply): string | null {
  if (typeof reply === 'object' && reply?.finalLine !== undefined) return reply.finalLine;
  return lastWordLine(stripMemoryCitationFooter(replyText(reply) ?? ''));
}

/**
 * Match a Text match (one pattern per line) against an agent's final message.
 *
 * The reason names the line that was read either way ("The final line reads
 * ..."), so a run row says what the agent actually ended on, which is the
 * thing to look at when a row did not run. With no line to read, nothing is
 * met, `!` patterns included: there is nothing to compare.
 */
export function matchFinalLine(value: string, reply: FinalLineReply): FinalLineMatch {
  const line = finalMatchLine(reply);
  if (line === null) return { met: false, reason: TEXT_MATCH_NO_REPLY_REASON };
  return { met: textMatchMatches(value, line), reason: `The final line reads "${shownFinalLine(line)}".` };
}
