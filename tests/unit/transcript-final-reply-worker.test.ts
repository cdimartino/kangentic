/**
 * The retrieval worker's `transcript.finalReply`: the method main calls at a
 * turn end to read the reply for `{{agentReply}}` and for a Text match row. The
 * turn's `TranscriptAnchor` rides in `since`, and the handler must hand it to
 * `readFinalReply`, or every turn's reply is read from the tail again and a
 * turn that wrote no text hands on the line an earlier turn ended on.
 *
 * The handler is driven directly, through the real `readFinalReply` and the
 * real window loop. The adapter is a stub the agent registry resolves for a
 * test session type. It records the byte each window is asked to start at, which
 * is what tells an anchored read from a tail read. The reply read from those
 * windows (the anchor's meaning on a real transcript) is pinned against the
 * real Claude parser in message-trail-read-final-reply.test.ts.
 *
 * Tier: Unit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as markdown from 'mdast-util-from-markdown';
import type Database from 'better-sqlite3';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { parseCodexTranscript } from '../../src/main/agent/adapters/codex/transcript-parser';
import { getCachedTranscript, MAX_SPAN_CHARS, resetForTests } from '../../src/main/agent/transcript-cache';
import { matchFinalLine } from '../../src/shared/agent-final-line-match';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { TranscriptAnchor } from '../../src/main/agent/shared/transcript-anchor';
import type { WorkerContext } from '../../src/main/retrieval/worker/methods';
import { transcriptHandlers } from '../../src/main/retrieval/worker/transcript-methods';

vi.mock('mdast-util-from-markdown', { spy: true });

const STUB_SESSION_TYPE = 'stub_final_reply_agent';
const AGENT_SESSION_ID = 'agent-session-1';
const FACTS = { sessionType: STUB_SESSION_TYPE, agentSessionId: AGENT_SESSION_ID, cwd: '/mock/project' };
/** Well under the one-megabyte tail, so a tail read of the file starts at byte 0. */
const TRANSCRIPT_BYTES = 4096;
const ANCHOR_OFFSET = 1500;

/** The handler reads nothing from its context. */
const context: WorkerContext = {
  getDb: () => ({}) as unknown as Database.Database,
  closeDb: () => undefined,
  vecLoadError: () => null,
  emit: () => undefined,
};

function finalReply(since?: TranscriptAnchor | null) {
  return transcriptHandlers['transcript.finalReply']({ facts: FACTS, since, remoteTargets: [] }, context);
}

describe('transcript.finalReply', () => {
  let tmpDir: string;
  /** The byte each window read was asked to start at, in order. */
  let requestedStarts: number[];
  let parseTranscriptWindow: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-reply-worker-test-'));
    const file = path.join(tmpDir, `${AGENT_SESSION_ID}.jsonl`);
    fs.writeFileSync(file, 'x'.repeat(TRANSCRIPT_BYTES));

    requestedStarts = [];
    // One window that reaches the end of the file, holding the turn's reply.
    parseTranscriptWindow = vi.fn(async (_agentSessionId: string, _cwd: string, startByte: number) => {
      requestedStarts.push(startByte);
      return {
        entries: [{ kind: 'assistant' as const, uuid: 'a1', ts: 2000, blocks: [{ type: 'text' as const, text: 'Verdict: Ready' }] }],
        sourcePath: file,
        nextByteOffset: TRANSCRIPT_BYTES,
        totalBytes: TRANSCRIPT_BYTES,
      };
    });
    const stub = {
      name: 'stub-final-reply',
      sessionType: STUB_SESSION_TYPE,
      locateSessionHistoryFile: async () => file,
      parseTranscriptWindow,
    } as unknown as AgentAdapter;
    // The registry has no unregister, so resolve the stub through a spy that the
    // afterEach restores.
    vi.spyOn(agentRegistry, 'getBySessionType').mockImplementation(
      (sessionType) => (sessionType === STUB_SESSION_TYPE ? stub : undefined),
    );
  });

  afterEach(() => {
    vi.mocked(markdown.fromMarkdown).mockReset();
    vi.restoreAllMocks();
    resetForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts the read at the anchor it is given, and answers with the reply read from there', async () => {
    const reply = await finalReply({ agentSessionId: AGENT_SESSION_ID, byteOffset: ANCHOR_OFFSET });

    expect(requestedStarts).toEqual([ANCHOR_OFFSET]);
    expect(reply?.text).toBe('Verdict: Ready');
    expect(reply?.uuid).toBe('a1');
  });

  it.each([
    ['no anchor', undefined],
    ['a null anchor', null],
  ])('reads from the tail with %s', async (_label, since) => {
    const reply = await finalReply(since);

    // The tail of a file this small starts at byte 0, which no anchor above does.
    expect(requestedStarts).toEqual([0]);
    expect(reply?.text).toBe('Verdict: Ready');
  });

  it('reads from the tail when the anchor is into another session\'s transcript', async () => {
    await finalReply({ agentSessionId: 'agent-session-before-clear', byteOffset: ANCHOR_OFFSET });

    expect(requestedStarts).toEqual([0]);
  });

  it.each([[false, ''], [true, ''], [false, '\n</oai-mem-citation>'], [true, '\n</oai-mem-citation>']] as const)(
    'keeps the original Codex truncation marker (display read first: %s, tail: %s)', async (displayFirst, tail) => {
    const text = 'A'.repeat(37_000) + tail;
    const marker = '[truncated ' + (text.length - MAX_SPAN_CHARS) + ' chars]';
    const expected = `${text.slice(0, MAX_SPAN_CHARS)}\n${marker}`;
    const file = path.join(tmpDir, 'codex-rollout.jsonl');
    fs.writeFileSync(file, JSON.stringify({
      timestamp: '2026-06-12T10:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    }) + '\n');
    const facts = { ...FACTS, sessionType: 'codex_agent' };
    const parseTranscript = vi.fn(async () => ({
      entries: await parseCodexTranscript(facts.agentSessionId, file),
      sourcePath: file,
    }));
    vi.mocked(agentRegistry.getBySessionType).mockReturnValue({ parseTranscript } as unknown as AgentAdapter);
    if (displayFirst) await getCachedTranscript(facts.sessionType, facts.agentSessionId, parseTranscript);

    for (let read = 0; read < 2; read += 1) {
      const reply = await transcriptHandlers['transcript.finalReply']({ facts, remoteTargets: [] }, context);
      expect(reply?.text.endsWith(marker)).toBe(true);
      expect(reply?.text).toBe(expected);
      expect(matchFinalLine(marker, reply).met).toBe(true);
    }
    expect(parseTranscript).toHaveBeenCalledTimes(1);
  });

  const verdict = 'Verdict: Reverify';
  const longAnswer = `Work complete. ${'A'.repeat(MAX_SPAN_CHARS - 215)}\n\n${verdict}`;
  it.each([
    { name: 'cold cache across the display cap', displayFirst: false, answer: longAnswer, separation: '\n\n', indent: 0 },
    ...[0, 1, 2, 3].map((indent) => ({
      name: `display-warmed footer indented by ${indent} spaces`, displayFirst: true, answer: longAnswer, separation: '\n\n', indent,
    })),
    ...[
      ['a list', `- Work complete.\n${verdict}`],
      ['a blockquote', `> Work complete.\n${verdict}`],
      ['a verdict bullet', `- ${verdict}`],
    ].map(([shape, answer]) => ({
      name: `display-warmed flush-left footer after ${shape}`, displayFirst: true, answer, separation: '\n', indent: 0,
    })),
    ...[
      ['an inline placeholder', 'Use <branch> as the value.'],
      ['a hyphenated placeholder', 'Run the command with <task-id> as its argument.'],
      ['a heading placeholder', '## Settings for <branch>'],
      ['an open tag in a status table', '| Status |\n| --- |\n| <strong>Pending |'],
    ].map(([shape, prefix]) => ({
      name: 'a display-warmed footer after ' + shape, displayFirst: true,
      answer: [prefix, verdict].join('\n\n'), separation: '\n', indent: 0,
    })),
    {
      name: 'a display-warmed disclosure with a close inside a table cell', displayFirst: true,
      answer: ['<details>', '| Example |\n| --- |\n| </details> |', verdict].join('\n\n'),
      separation: '\n\n', indent: 0, preserveFooter: true,
    },
    ...[
      ['review-example', '<review-example mode="inline">nested sample</review-example>'],
      ['review-example', '<review-example>nested sample</review-example>'],
      ['example', '<example>nested sample</example>'],
      ['review-example', '<review-example>Nested sample\n  - </review-example>'],
      ['review-example', '<review-example>Nested sample\n  > </review-example>'],
    ].map(([tag, nested]) => ({
      name: `a display-warmed ${tag} element with a nested pair inside a list`, displayFirst: true,
      answer: [
        `<${tag} mode="routing">`,
        `- ${nested}`,
        verdict,
      ].join('\n\n'),
      separation: '\n\n', indent: 0, preserveFooter: true,
    })),
    {
      name: 'reply-only indentation absent from the display payload', displayFirst: true,
      answer: verdict, separation: '\n\n', indent: 0, leading: ' '.repeat(1_000_000),
    },
    ...[
      ['a list fence', `- \`\`\`xml\n  ${verdict}`, '\n'],
      ['an unfenced list item', `- Example\n\n  ${verdict}`, '\n\n'],
    ].map(([shape, answer, separation]) => ({
      name: `a display-warmed literal opener inside ${shape} with a flush-left close`,
      displayFirst: true, answer, separation, indent: 2, preserveFooter: true,
    })),
  ])('reads a Codex reply with $name', async ({ displayFirst, answer, separation, indent, preserveFooter = false, leading = '' }) => {
    const footer = [
      '<oai-mem-citation>', '<citation_entries>',
      `example.md:1-3|note=[${'synthetic note '.repeat(60)}]`,
      '</citation_entries>', '<rollout_ids>', '</rollout_ids>', '</oai-mem-citation>',
    ].join('\n');
    const text = `${answer}${separation}${footer.replace(
      preserveFooter ? /^(?!<\/oai-mem-citation>)/gm : /^/gm, ' '.repeat(indent),
    )}`;
    const file = path.join(tmpDir, 'codex-rollout.jsonl');
    fs.writeFileSync(file, JSON.stringify({
      timestamp: '2026-06-12T10:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: leading + text }] },
    }) + '\n');
    const facts = { ...FACTS, sessionType: 'codex_agent' };
    const parseTranscript = vi.fn(async () => ({
      entries: await parseCodexTranscript(facts.agentSessionId, file),
      sourcePath: file,
    }));
    vi.mocked(agentRegistry.getBySessionType).mockReturnValue({ parseTranscript } as unknown as AgentAdapter);
    const readReply = () => transcriptHandlers['transcript.finalReply']({ facts, remoteTargets: [] }, context);
    const readDisplay = () => getCachedTranscript(facts.sessionType, facts.agentSessionId, parseTranscript);
    if (displayFirst) await readDisplay();

    const fresh = await readReply();
    const display = await readDisplay();
    const cached = await readReply();

    expect(matchFinalLine(verdict, text).met).toBe(!preserveFooter);
    for (const reply of [fresh, cached]) {
      expect(reply?.text).toBe(preserveFooter ? text : leading + answer);
      expect(matchFinalLine(verdict, reply).met).toBe(!preserveFooter);
    }
    expect(parseTranscript).toHaveBeenCalledTimes(1);
    const displayText = text.length > MAX_SPAN_CHARS
      ? `${text.slice(0, MAX_SPAN_CHARS)}\n[truncated ${text.length - MAX_SPAN_CHARS} chars]`
      : text;
    expect(display.entries[0]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: displayText }],
    });
    expect(display.entries[0]).not.toHaveProperty('replyLeadingWhitespace');
  });

  it.each([
    ['heading and list', '## Summary\n\n- Synthetic detail\n\n'.repeat(12_750)],
    ['open fence', '## Summary\n\n- Synthetic detail\n\n'.repeat(32_000) + '```text\n'],
  ])('skips unused earlier %s Markdown on cold display and reply reads', async (_label, partial) => {
    const parseMarkdown = vi.mocked(markdown.fromMarkdown).mockImplementation(() => {
      throw new Error('A footer-free final answer does not need a Markdown parse');
    });
    const earlier = partial + [
      '<oai-mem-citation>', '<citation_entries>', 'example.md:1-3|note=[synthetic note]',
      '</citation_entries>', '<rollout_ids>', '</rollout_ids>', '</oai-mem-citation>',
    ].join('\n');
    const verdict = 'Verdict: Reverify';
    const file = path.join(tmpDir, 'codex-rollout.jsonl');
    const record = (phase: string, text: string) => JSON.stringify({
      timestamp: '2026-06-12T10:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] },
    });
    fs.writeFileSync(file, [record('partial_answer', earlier), record('final_answer', verdict), ''].join('\n'));
    const facts = { ...FACTS, sessionType: 'codex_agent' };
    const parseTranscript = vi.fn(async () => ({
      entries: await parseCodexTranscript(facts.agentSessionId, file),
      sourcePath: file,
    }));
    vi.mocked(agentRegistry.getBySessionType).mockReturnValue({ parseTranscript } as unknown as AgentAdapter);

    const display = await getCachedTranscript(facts.sessionType, facts.agentSessionId, parseTranscript);
    expect(display.entries.at(-1)).toMatchObject({ blocks: [{ type: 'text', text: verdict }] });
    resetForTests();
    const reply = await transcriptHandlers['transcript.finalReply']({ facts, remoteTargets: [] }, context);
    expect(matchFinalLine(verdict, reply).met).toBe(true);
    expect(parseTranscript).toHaveBeenCalledTimes(2);
    expect(parseMarkdown).not.toHaveBeenCalled();
  });

  it('answers null, reading nothing, for a session type no adapter handles', async () => {
    const reply = await transcriptHandlers['transcript.finalReply'](
      { facts: { ...FACTS, sessionType: 'unknown_agent' }, since: { agentSessionId: AGENT_SESSION_ID, byteOffset: ANCHOR_OFFSET }, remoteTargets: [] },
      context,
    );

    expect(reply).toBeNull();
    expect(parseTranscriptWindow).not.toHaveBeenCalled();
  });
});
