import { hasMemoryCitationTail, lastWordLine, normalizeMemoryCitationReply } from '../../../shared/agent-final-line-match';
import type { TranscriptEntry } from '../../../shared/types';

/**
 * The agent's reply at the end of its last turn: what `{{agentReply}}` resolves
 * to. The same final answer `kangentic_get_transcript` returns for
 * `view: "result"` (`filterTranscriptView`), with differences that make it
 * safe to hand to another agent:
 *
 * - **It never walks back past the turn.** `view: "result"` returns the last
 *   assistant text anywhere, so a turn that ended on a tool call would hand on
 *   the previous turn's reply. This stops at the last real prompt: a user
 *   message, or a slash command. A `<task-notification>` is not one: it is a
 *   background job's completion restarting the agent, and the reply the user
 *   is waiting on can sit before it.
 * - **It keeps the whole message.** Claude writes each content block of one
 *   message on its own transcript line, so a message with two text blocks
 *   parses as two assistant entries in a row. The final run of assistant
 *   entries is joined, text blocks only, with its line breaks.
 * - **It drops terminal Codex memory citation metadata.** Routing and reply
 *   forwarding see the answer without its citation footer.
 *
 * Null when the turn said nothing a reader could hand on.
 */
export interface AgentReply {
  text: string;
  /** The matching line when joining transcript records could change their Markdown context. */
  finalLine?: string;
  /** The last entry of the reply, for a caller that wants to tell replies apart. */
  uuid: string;
  ts: number;
}

/** Whether a user-side text is a background job's completion notice, never a person's message. */
export function isTaskNotificationText(text: string): boolean {
  return text.trimStart().startsWith('<task-notification>');
}

/** A user entry that starts a turn of the user's, as opposed to a background job's. */
function isRealPrompt(entry: TranscriptEntry): boolean {
  if (entry.kind === 'user') return !isTaskNotificationText(entry.text);
  if (entry.kind === 'system') return entry.subtype === 'command' || entry.subtype === 'session_boundary';
  return false;
}

function textOf(entry: TranscriptEntry): string {
  if (entry.kind !== 'assistant') return '';
  return entry.blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

/**
 * The user's messages in one turn, oldest first: every user entry that starts
 * a turn of theirs (`isRealPrompt`, so a background job's
 * `<task-notification>` is not one), plus the messages they typed while the
 * agent was mid-turn when the agent records those apart (`queued`), merged by
 * time. A tool result is never a message. `entries` must be the turn's own
 * (a read from its `TranscriptAnchor`); this does not cut an earlier turn off.
 *
 * Kangentic's own typed text is still in here: the transcript cannot tell it
 * from a person's. The caller drops it (`typed-message-ledger.ts`).
 *
 * `skipsOpening` is for a read from the start of a conversation Kangentic
 * opened with a prompt (`TranscriptAnchor.opensConversation`). That opening is
 * never counted. The skip takes the first user or slash-command entry. If a
 * reader parses the opening as a command, the command takes the skip, so the
 * owner's next message still counts. A `session_boundary` is a reader's
 * marker, never an opening, and passes the skip on. Queued messages are never
 * skipped.
 *
 * The agent's record of a stop (an entry with `interrupt`, the person's Esc)
 * is not a message: it is counted apart, as `interruptedAfter`, the number of
 * messages before the last stop. It never takes the opening's skip.
 */
export function turnUserMessages(
  entries: ReadonlyArray<TranscriptEntry>,
  queued: ReadonlyArray<{ text: string; ts: number }> = [],
  options: { skipsOpening?: boolean } = {},
): TurnUserMessages {
  const messages: Array<{ text: string; ts: number; order: number }> = [];
  let lastStop: number | null = null;
  let openingPending = options.skipsOpening === true;
  for (const entry of entries) {
    if (entry.kind === 'user' && entry.interrupt === true) {
      lastStop = lastStop === null ? entry.ts : Math.max(lastStop, entry.ts);
      continue;
    }
    if (!isRealPrompt(entry)) continue;
    const isSessionBoundary = entry.kind === 'system' && entry.subtype === 'session_boundary';
    if (openingPending && !isSessionBoundary) {
      openingPending = false;
      continue;
    }
    if (entry.kind !== 'user') continue;
    messages.push({ text: entry.text, ts: entry.ts, order: messages.length });
  }
  for (const message of queued) {
    // An adapter's reader filters these too; checked here so no adapter can let one through.
    if (isTaskNotificationText(message.text)) continue;
    messages.push({ text: message.text, ts: message.ts, order: messages.length });
  }
  // Stable: two messages stamped in the same millisecond keep their read order.
  messages.sort((left, right) => (left.ts - right.ts) || (left.order - right.order));
  const texts = messages.map((message) => message.text);
  if (lastStop === null) return { messages: texts };
  // A message stamped in the stop's own millisecond reads as before it: Claude
  // writes the stop after the message it took back.
  const stopTs = lastStop;
  return { messages: texts, interruptedAfter: messages.filter((message) => message.ts <= stopTs).length };
}

/**
 * The user's messages in one turn (`turnUserMessages`), and how many of them
 * came before the person last stopped the turn, when they did.
 */
export interface TurnUserMessages {
  messages: string[];
  interruptedAfter?: number;
}

/** Select the reply's records before any display truncation changes their text. */
export function finalAgentReplyEntries(entries: ReadonlyArray<TranscriptEntry>): TranscriptEntry[] {
  // The newest assistant entry with text, after the last real prompt.
  let lastIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (isRealPrompt(entry)) break;
    if (entry.kind === 'assistant' && textOf(entry).trim()) {
      lastIndex = index;
      break;
    }
  }
  if (lastIndex < 0) return [];

  // The run of assistant entries it ends: the other blocks of the same message.
  // A tool result, user line, or system line ends the run.
  let firstIndex = lastIndex;
  while (firstIndex > 0 && entries[firstIndex - 1].kind === 'assistant') firstIndex -= 1;
  return entries.slice(firstIndex, lastIndex + 1);
}

export function finalAgentReply(
  entries: ReadonlyArray<TranscriptEntry>,
  clampUncleanedEntry: (entry: TranscriptEntry) => TranscriptEntry = (entry) => entry,
): AgentReply | null {
  const replyEntries = finalAgentReplyEntries(entries);
  const last = replyEntries.at(-1);
  if (!last) return null;

  const parts = replyEntries
    .filter((entry) => entry.kind === 'assistant')
    .map((entry) => {
      const text = textOf(entry);
      return { entry, text, source: (entry.replyLeadingWhitespace ?? '') + text, phase: entry.replyPhase };
    })
    .filter((part) => part.text.trim().length > 0);
  // Earlier records can contain their own Markdown and commentary verdicts.
  const lastCommentary = parts.findLastIndex((part, index) => part.phase === 'commentary' && index < parts.length - 1);
  // A recorded phase, including 'unphased', marks a complete assistant record.
  const answerStart = Math.max(0, parts.findLastIndex((part) => part.phase !== undefined));
  const answer = parts.slice(answerStart).map((part) => part.source).join('\n\n');
  const forwardedText = (part: typeof parts[number]): string => textOf(clampUncleanedEntry(part.entry));
  const forwardedSource = (part: typeof parts[number]): string => (part.entry.replyLeadingWhitespace ?? '') + forwardedText(part);
  let cleanedAnswer = normalizeMemoryCitationReply(answer);
  let text: string;
  if (cleanedAnswer !== null) {
    let cleanedStart = answerStart;
    // A footer-only record can repeat the footer of the preceding answer.
    while (cleanedAnswer === '' && cleanedStart > lastCommentary + 1) {
      const previous = normalizeMemoryCitationReply(parts[cleanedStart - 1].source);
      if (previous === null) break;
      cleanedAnswer = previous;
      cleanedStart -= 1;
    }
    const stableParts = parts.slice(0, cleanedStart)
      .filter((part, index) => part.phase === 'partial_answer' || (index > lastCommentary && part.phase !== 'commentary'));
    const earlier = stableParts.map(forwardedSource);
    text = [...earlier, cleanedAnswer].filter(Boolean).join('\n\n');
  } else if (hasMemoryCitationTail(answer)) {
    // Keep the source indentation so replay cannot turn an example into a footer.
    const earlier = parts.slice(0, answerStart).map(forwardedText).join('\n\n').trimStart();
    const retainedAnswer = parts.slice(answerStart).map(forwardedSource).join('\n\n');
    text = [earlier, retainedAnswer].filter(Boolean).join('\n\n').trimEnd();
  } else {
    text = parts.map(forwardedText).join('\n\n').trim();
  }
  if (!text) return null;
  // A retained citation-shaped example was already checked at its record boundary.
  const finalLine = hasMemoryCitationTail(text) ? lastWordLine(text) : null;
  return { text, uuid: last.uuid, ts: last.ts, ...(finalLine !== null ? { finalLine } : {}) };
}
