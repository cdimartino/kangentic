import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import { Parser, defaultTreeAdapter, html, type DefaultTreeAdapterMap, type Token } from 'parse5';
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

function outerTag(line: string | undefined): string | undefined {
  // CommonMark allows up to three leading spaces on top-level HTML.
  return line?.trimEnd().replace(/^ {1,3}/, '');
}

/** Walk backwards over the ordered sections, stopping at any reserved tag. */
function citationFooterStart(lines: readonly string[], end: number): number | null {
  if (outerTag(lines[end]) !== CITATION_CLOSE) return null;
  let index = previousNonblankLine(lines, end);
  for (const [openingTag, closingTag] of CITATION_SECTIONS_FROM_END) {
    if (lines[index]?.trim() !== closingTag) return null;
    index -= 1;
    while (index >= 0 && !CITATION_TAGS.has(lines[index].trim())) index -= 1;
    if (lines[index]?.trim() !== openingTag) return null;
    index = previousNonblankLine(lines, index);
  }
  return outerTag(lines[index]) === CITATION_OPEN ? index : null;
}

type MarkdownNode = {
  type: string;
  position?: ReturnType<typeof fromMarkdown>['position'];
  children?: readonly MarkdownNode[];
  value?: string;
};

function isIndentedListContinuation(
  list: MarkdownNode, lines: readonly string[], openingLine: number, openingIndent: number,
): boolean {
  const itemStart = list.children?.findLast((item) => (item.position?.start.line ?? Infinity) <= openingLine + 1)
    ?.position?.start;
  if (!itemStart) return false;
  const itemText = lines[itemStart.line - 1].slice(itemStart.column - 1);
  const marker = /^(?:[-+*]|\d{1,9}[.)])/.exec(itemText)?.[0];
  if (!marker) return false;
  const markerEnd = itemStart.column - 1 + marker.length;
  const afterMarker = itemText.slice(marker.length).replace(/\r$/, '');
  const whitespace = /^[ \t]*/.exec(afterMarker)?.[0] ?? '';
  let contentColumn = markerEnd;
  for (const character of whitespace) {
    contentColumn += character === '\t' ? 4 - contentColumn % 4 : 1;
    if (contentColumn - markerEnd > 4) break;
  }
  // CommonMark uses one column of padding for empty items and indented code after a marker.
  const padding = whitespace.length === afterMarker.length || contentColumn - markerEnd > 4
    ? 1 : contentColumn - markerEnd;
  return openingIndent >= markerEnd + padding;
}

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr',
  'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

class CitationHtmlParser extends Parser<DefaultTreeAdapterMap> {
  override onStartTag(token: Token.TagToken): void {
    // JSX can self-close a non-void tag before it changes the HTML parser state.
    if (!token.selfClosing || HTML_VOID_TAGS.has(token.tagName)) super.onStartTag(token);
  }
}

function outerClosingTags(text: string): string {
  const openTags = new Map<string, number>();
  const parser = CitationHtmlParser.getFragmentParser<DefaultTreeAdapterMap>(null, {
    treeAdapter: {
      ...defaultTreeAdapter,
      onItemPush({ tagName }) {
        openTags.set(tagName, (openTags.get(tagName) ?? 0) + 1);
      },
      onItemPop({ tagName }) {
        const count = openTags.get(tagName) ?? 0;
        if (count <= 1) openTags.delete(tagName);
        else openTags.set(tagName, count - 1);
      },
    },
  });
  const closers: string[] = [];
  const onEndTag = parser.onEndTag.bind(parser);
  let previous: Token.TagToken | undefined;
  parser.onEndTag = (token) => {
    // The fragment root is out of scope inside a table cell, template or other HTML scope boundary.
    if (token !== previous && !openTags.has(token.tagName) && !openTags.has('select')
      && parser.openElements.hasInScope(html.TAG_ID.HTML)) {
      closers.push(`</${token.tagName}>`);
    }
    previous = token;
    onEndTag(token);
  };
  parser.tokenizer.write(text, true);
  return closers.join('');
}

type InlinePlaceholder = { text: string };
type HtmlScope = Array<string | HtmlScope | InlinePlaceholder>;

function pairedInlineTags(scope: HtmlScope, projected: ReadonlyMap<HtmlScope, string>): Set<InlinePlaceholder> {
  const paired = new Set<InlinePlaceholder>();
  if (!scope.some((part) => typeof part === 'object' && !Array.isArray(part))) return paired;

  const candidates = new Map<number, InlinePlaceholder>();
  let offset = 0;
  const htmlWithCandidates = scope.map((part) => {
    // Use the same child closers as the final parse so they can match a local opener before escaping.
    const text = typeof part === 'string' ? part : Array.isArray(part) ? projected.get(part) ?? '' : part.text;
    if (typeof part === 'object' && !Array.isArray(part)) candidates.set(offset, part);
    offset += text.length + 1;
    return text;
  }).join('\n');
  const parser = CitationHtmlParser.getFragmentParser<DefaultTreeAdapterMap>(null, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      onItemPop(node) {
        const location = node.sourceCodeLocation;
        if (!location?.endTag) return;
        const candidate = candidates.get(location.startOffset);
        if (candidate) paired.add(candidate);
      },
    },
  });
  parser.tokenizer.write(htmlWithCandidates, true);
  return paired;
}

function startsInsideLiteralHtml(reply: string, offset: number, nodes: readonly MarkdownNode[]): boolean {
  const root: HtmlScope = [];
  const scopes = [root];
  const pending: Array<{ node: MarkdownNode; scope: HtmlScope; inline?: boolean }> = nodes
    .map((node) => ({ node, scope: root })).reverse();
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, scope, inline } = entry;
    const { type, position, children } = node;
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined || start >= offset) continue;
    if (type === 'html') {
      const text = scope !== root && end <= offset ? node.value ?? '' : reply.slice(start, Math.min(offset, end));
      const bareTag = inline ? /^<([a-z][\w-]*)\s*>$/i.exec(text)?.[1] : undefined;
      scope.push(bareTag && html.getTagID(bareTag.toLowerCase()) === html.TAG_ID.UNKNOWN ? { text } : text);
    } else if (type === 'table') {
      // The renderer treats a Markdown table as its own HTML scope.
      scope.push('<table></table>');
      continue;
    } else if (type === 'paragraph' || (end <= offset && (type === 'heading' || type === 'code' || type === 'thematicBreak'))) {
      // A Markdown paragraph starts a new block even when its AST includes the footer.
      scope.push('<div></div>');
    }
    if (children) {
      let childScope = scope;
      if (type === 'listItem' || type === 'blockquote') {
        childScope = [];
        scope.push(childScope);
        scopes.push(childScope);
      }
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push({ node: children[index], scope: childScope, inline: inline || type === 'paragraph' || type === 'heading' });
      }
    }
  }
  if (!root.some((part) => typeof part === 'string')) return false;

  // Only explicit, locally unmatched closes can affect HTML outside a Markdown container.
  const projected = new Map<HtmlScope, string>();
  for (const scope of scopes.reverse()) {
    const paired = pairedInlineTags(scope, projected);
    const text = scope.map((part) => {
      if (typeof part === 'string') return part;
      if (Array.isArray(part)) return projected.get(part) ?? '';
      return paired.has(part) ? part.text : '';
    }).join('\n');
    // List items and quotes are block content, which implicitly ends an outer paragraph.
    projected.set(scope, scope === root ? text : '<div></div>' + outerClosingTags(text));
  }
  const prefix = (projected.get(root) ?? '') + '\n';
  const parser = CitationHtmlParser.getFragmentParser<DefaultTreeAdapterMap>(null, { sourceCodeLocationInfo: true });
  parser.tokenizer.write(prefix + CITATION_OPEN + CITATION_CLOSE, true);
  return !parser.getFragment().childNodes.some((node) => 'tagName' in node && node.tagName === CITATION_TAG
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
  let start = citationFooterStart(lines, end);
  if (start === null) return null;

  const nodes = fromMarkdown(trimmed, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  }).children;
  let nodeIndex = nodes.length - 1;
  let line = lines.length;
  let lineOffset = trimmed.length + 1;
  let footerOffset: number | null = null;
  while (start !== null) {
    while (line > start) {
      line -= 1;
      lineOffset -= lines[line].length + 1;
    }
    const offset = lineOffset + lines[start].indexOf('<');
    while (nodeIndex >= 0 && (nodes[nodeIndex].position?.start.offset ?? Infinity) > offset) nodeIndex -= 1;
    const node = nodes[nodeIndex];
    const nodeEnd = node?.position?.end;
    if (node?.type === 'code' && offset < (nodeEnd?.offset ?? 0)) break;
    // An under-indented opener can be a lazy continuation of a list or quote.
    if ((node?.type === 'list' || node?.type === 'blockquote') && nodeEnd) {
      if (nodeEnd.line > end) break;
      if (node.type === 'list' && (nodeEnd.offset ?? 0) > offset
        && isIndentedListContinuation(node, lines, start, offset - lineOffset)) break;
    }
    footerOffset = offset;
    end = previousNonblankLine(lines, start);
    start = citationFooterStart(lines, end);
  }
  if (footerOffset === null || startsInsideLiteralHtml(trimmed, footerOffset, nodes)) return null;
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
