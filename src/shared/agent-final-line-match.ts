import { fromMarkdown } from 'mdast-util-from-markdown';
import { html, parseFragment } from 'parse5';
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

function startsInsideLiteralBlock(reply: string, offset: number): boolean {
  const htmlBeforeFooter: Array<{ text: string; inContainer: boolean }> = [];
  const pending: Array<{ node: MarkdownNode; inContainer: boolean }> = fromMarkdown(reply).children
    .map((node) => ({ node, inContainer: false })).reverse();
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, inContainer } = entry;
    const { type, position, children } = node;
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined || start >= offset) continue;
    if (type === 'code' && !inContainer && offset < end) return true;
    if (type === 'html') {
      const text = inContainer && end <= offset ? node.value ?? '' : reply.slice(start, Math.min(offset, end));
      htmlBeforeFooter.push({ text, inContainer });
    }
    if (children) {
      const childInContainer = inContainer || type === 'list' || type === 'blockquote';
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push({ node: children[index], inContainer: childInContainer });
      }
    }
  }
  if (!htmlBeforeFooter.some(({ inContainer }) => !inContainer)) return false;

  const prefix = htmlBeforeFooter.map(({ text }) => text + '\n').join('');
  const containerOffsets = new Uint8Array(prefix.length);
  let start = 0;
  for (const { text, inContainer } of htmlBeforeFooter) {
    if (inContainer) containerOffsets.fill(1, start, start + text.length);
    start += text.length + 1;
  }

  const input = prefix + CITATION_OPEN + CITATION_CLOSE;
  const masked: string[] = [];
  let copied = 0;
  let fragment = parseFragment(input, {
    sourceCodeLocationInfo: true,
    onParseError(error) {
      if (error.code !== 'non-void-html-element-start-tag-with-trailing-solidus') return;
      const tag = /^<([^\s/>]+)/.exec(input.slice(error.startOffset, error.endOffset))?.[1];
      if (!tag || html.getTagID(tag.toLowerCase()) !== html.TAG_ID.UNKNOWN) return;
      // JSX components are self-closing. Mask the tag without moving the source offsets.
      masked.push(input.slice(copied, error.startOffset), ' '.repeat(error.endOffset - error.startOffset));
      copied = error.endOffset;
    },
  });
  if (masked.length > 0) {
    masked.push(input.slice(copied));
    fragment = parseFragment(masked.join(''), { sourceCodeLocationInfo: true });
  }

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
