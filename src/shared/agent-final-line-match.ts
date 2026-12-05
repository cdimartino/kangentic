import { fromMarkdown } from 'mdast-util-from-markdown';
import { parseFragment } from 'parse5';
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

function startsInsideLiteralBlock(reply: string, offset: number): boolean {
  const htmlBeforeFooter: string[] = [];
  // Flush-left tags cannot be inside a list item or block quote's code block.
  for (const { type, position } of fromMarkdown(reply).children) {
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined || start > offset) continue;
    if (type === 'code' && offset < end) return true;
    if (type === 'html' && start < offset) htmlBeforeFooter.push(reply.slice(start, Math.min(offset, end)));
  }
  if (htmlBeforeFooter.length === 0) return false;

  // A disclosure can stay open across the blank lines that split Markdown blocks.
  const prefix = `${htmlBeforeFooter.join('\n')}\n`;
  const fragment = parseFragment(prefix + CITATION_OPEN + CITATION_CLOSE, { sourceCodeLocationInfo: true });
  return !fragment.childNodes.some((node) => 'tagName' in node && node.tagName === CITATION_TAG
    && node.sourceCodeLocation?.startOffset === prefix.length);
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

/**
 * The reply's last line that has a word in it once normalized, trimmed but
 * otherwise as written, or null when no line does.
 */
export function finalMatchLine(reply: string | null | undefined): string | null {
  const lines = stripMemoryCitationFooter(reply ?? '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (normalizeForMatch(lines[index]) !== '') return lines[index].trim();
  }
  return null;
}

/**
 * Match a Text match (one pattern per line) against an agent's final message.
 *
 * The reason names the line that was read either way ("The final line reads
 * ..."), so a run row says what the agent actually ended on, which is the
 * thing to look at when a row did not run. With no line to read, nothing is
 * met, `!` patterns included: there is nothing to compare.
 */
export function matchFinalLine(value: string, reply: string | null | undefined): FinalLineMatch {
  const line = finalMatchLine(reply);
  if (line === null) return { met: false, reason: TEXT_MATCH_NO_REPLY_REASON };
  return { met: textMatchMatches(value, line), reason: `The final line reads "${shownFinalLine(line)}".` };
}
