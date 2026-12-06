/**
 * A `run_script` row on a remote project. It used to run on this computer in the empty stand-in and record exit 0 for
 * work that never happened. The scripts here run through the helper's real command runner on POSIX, so a script's
 * folder, variables, exit code and output are what a host would give.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCodexTranscript } from '../../src/main/agent/adapters/codex/transcript-parser';
import { readFinalReply } from '../../src/main/agent/message-trail-read';
import { MAX_SPAN_CHARS, resetForTests } from '../../src/main/agent/transcript-cache';
import { finalMatchLine, matchFinalLine } from '../../src/shared/agent-final-line-match';
import { buildConditionPrompt } from '../../src/main/automations/condition-check/condition-prompt';
import type { AutomationConfig } from '../../src/shared/types';
import { prepareAutomationConfig } from '../../src/main/automations/interpolate-config';
import { runScriptAdapter as adapter } from '../../src/main/automations/adapters/run-script';
import type { AutomationContext } from '../../src/main/automations/shared/automation-adapter';
import { runHostCommand } from '../../src/main/remote/helper/host-command';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import { boundedHostEnvironment, hostScriptRunner } from '../../src/main/remote/host-script';
import { setHostAccessLookup, type HostAccess } from '../../src/main/remote/host-transfer';
import type { HostCommandRequest, HostCommandResult } from '../../src/main/remote/protocol/messages';
import { encodeFrame } from '../../src/main/remote/protocol/frame-codec';

const SHELL = path.resolve('/mock/config/remote-projects/p1');
const STAND_IN = path.join(SHELL, '.kangentic', 'worktrees', '12');

const runScriptAdapter = {
  execute(original: AutomationConfig, context: AutomationContext) {
    const { config, fitScript } = prepareAutomationConfig(original, adapter.manifest.fields, context.templateVars);
    return adapter.execute(config, { ...context, fitScript });
  },
};

function contextWith(run: AutomationContext['runOnHost'], signal: AbortSignal = new AbortController().signal, templateVars: Record<string, string> = { title: 'A task' }): AutomationContext {
  return { cwd: STAND_IN, runOnHost: run, signal, templateVars, sessionHost: { getShell: vi.fn(async () => 'bash') } } as unknown as AutomationContext;
}

function access(runCommand: (request: HostCommandRequest) => Promise<HostCommandResult>): HostAccess {
  return { hostId: 'host-1', runCommand, pathPresence: vi.fn(), removeFiles: vi.fn(), listeningPorts: vi.fn() };
}

afterEach(() => {
  setRemoteProjectLookup(null);
  setHostAccessLookup(null);
  resetForTests();
});

describe('a script on a remote project', () => {
  beforeEach(() => {
    setRemoteProjectLookup((projectPath) => (projectPath === SHELL ? { hostId: 'host-1', path: '/home/dev/proj' } : null));
  });

  it('runs in the task\'s folder on the host, with the script an argument and the variables in the environment', async () => {
    let asked: HostCommandRequest | null = null;
    setHostAccessLookup(() => access(async (request) => { asked = request; return { code: 0, stdout: '', stderr: '', timedOut: false }; }));

    const result = await runScriptAdapter.execute({ script: 'npm test; echo "$(whoami)"', timeoutMinutes: 2 }, contextWith(hostScriptRunner(SHELL, STAND_IN)));

    expect(result.detail).toBe('exit 0 on the host');
    expect(asked).toMatchObject({ file: 'sh', cwd: '/home/dev/proj/.kangentic/worktrees/12', env: { KANGENTIC_TITLE: 'A task' }, timeoutMs: 120_000 });
    const { args } = asked as unknown as HostCommandRequest;
    expect(args[1]).not.toContain('npm test');
    expect(args[3]).toBe('npm test; echo "$(whoami)"');
  });

  it('never starts a shell on this computer', async () => {
    setHostAccessLookup(() => access(async () => ({ code: 0, stdout: '', stderr: '', timedOut: false })));
    const context = contextWith(hostScriptRunner(SHELL, STAND_IN));

    await runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context);

    expect(context.sessionHost.getShell).not.toHaveBeenCalled();
  });

  it('fails on a non-zero exit, a timeout, and a host that could not run it', async () => {
    const answers: HostCommandResult[] = [
      { code: 3, stdout: '', stderr: '', timedOut: false },
      { code: null, stdout: '', stderr: '', timedOut: true },
      { code: null, stdout: '', stderr: '', timedOut: false, error: 'The folder does not exist on this host' },
    ];
    setHostAccessLookup(() => access(async () => answers.shift() as HostCommandResult));
    const context = contextWith(hostScriptRunner(SHELL, STAND_IN));

    await expect(runScriptAdapter.execute({ script: 'x', timeoutMinutes: 1 }, context)).rejects.toMatchObject({
      name: 'AutomationPermanentError',
      message: 'Script exited with code 3.',
    });
    await expect(runScriptAdapter.execute({ script: 'x', timeoutMinutes: 1 }, context)).rejects.toThrow('did not finish');
    await expect(runScriptAdapter.execute({ script: 'x', timeoutMinutes: 1 }, context)).rejects.toThrow('does not exist on this host');
  });

  it('stops waiting when the move is superseded', async () => {
    setHostAccessLookup(() => access(() => new Promise(() => undefined)));
    const controller = new AbortController();

    const pending = runScriptAdapter.execute({ script: 'sleep 100', timeoutMinutes: 1 }, contextWith(hostScriptRunner(SHELL, STAND_IN), controller.signal));
    controller.abort();

    await expect(pending).rejects.toThrow('superseded');
  });

  it('says which variable it could not carry', async () => {
    setHostAccessLookup(() => access(async () => ({ code: 0, stdout: '', stderr: '', timedOut: false })));

    const result = await runScriptAdapter.execute(
      { script: 'exit 0', timeoutMinutes: 1 },
      contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, { title: 'A task', description: 'x'.repeat(200_000) }),
    );

    expect(result.detail).toContain('KANGENTIC_DESCRIPTION');
  });

  it('keeps the original script when the reply would overflow the SSH frame', async () => {
    const script = 'exit 0\n#' + '"'.repeat(100_000) + 'x'.repeat(25_028);
    const run = vi.fn(async (params: HostCommandRequest) => {
      encodeFrame({ kind: 1, offset: 0, json: { t: 'request', id: 1, method: 'runCommand', params } });
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    });
    setHostAccessLookup(() => access(run));
    const result = await runScriptAdapter.execute({ script }, contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, {
      description: 'd'.repeat(27_500), agentReply: 'r'.repeat(37_000),
    }));
    expect(run.mock.calls[0][0].args?.[3]).toBe(script);
    expect(run.mock.calls[0][0].env).toEqual({ KANGENTIC_DESCRIPTION: 'd'.repeat(27_500) });
    expect(result.detail).toContain('KANGENTIC_AGENT_REPLY');
  });

  it.each([
    ['a long complete footer', 46_000, true],
    ['a long malformed footer', 38_000, false],
    ['a complete footer below the character cap but over the byte limit', 11_000, true],
  ] as const)('bounds %s for SSH without changing its match line', async (_name, repeat, complete) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cached-remote-reply-'));
    try {
      const verdict = 'Verdict: Reverify';
      const ending = `Decision: The fork is ready to reverify.\n${verdict}`;
      const answer = `Review summary: ${'€'.repeat(repeat)}\n${ending}`;
      const footer = complete
        ? '<oai-mem-citation>\n<citation_entries>\nexample.md:1|note=[synthetic citation]\n</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>'
        : '</oai-mem-citation>';
      const file = path.join(directory, 'rollout.jsonl');
      fs.writeFileSync(file, JSON.stringify({
        timestamp: '2026-06-12T10:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `${answer}\n${footer}` }] },
      }) + '\n');
      const facts = { sessionType: 'codex_agent', agentSessionId: 'long-script-answer', cwd: directory };
      const parseTranscript = vi.fn(async () => ({
        entries: await parseCodexTranscript(facts.agentSessionId, file),
        sourcePath: file,
      }));
      const adapter = { parseTranscript };
      await readFinalReply(adapter, facts);
      const reply = await readFinalReply(adapter, facts);
      expect(parseTranscript).toHaveBeenCalledTimes(1);
      expect(finalMatchLine(reply)).toBe(complete ? verdict : '[truncated ' + (answer.length + 1 + footer.length - MAX_SPAN_CHARS) + ' chars]');
      expect(matchFinalLine(verdict, reply).met).toBe(complete);

      let environmentReply: string | undefined;
      setHostAccessLookup(() => access(async (request) => {
        environmentReply = request.env?.KANGENTIC_AGENT_REPLY;
        return { code: environmentReply ? 0 : 1, stdout: '', stderr: '', timedOut: false };
      }));
      const result = await runScriptAdapter.execute(
        { script: 'test -n "$KANGENTIC_AGENT_REPLY"' },
        contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, { agentReply: reply?.text ?? '' }),
      );
      expect(result.detail).toBe('exit 0 on the host');
      expect(environmentReply).toMatch(/^Review summary: €+\n\[truncated \d+ chars\]$/);
      expect(Buffer.byteLength(environmentReply ?? '') + Buffer.byteLength('KANGENTIC_AGENT_REPLY')).toBeLessThanOrEqual(32 * 1024);
      expect(Buffer.from(environmentReply ?? '').toString('utf8')).toBe(environmentReply);
      if (complete) {
        const variables = { agentReply: reply?.text ?? '' };
        const config = { script: 'test -n "{{agentReply}}" && test -n "{{agentReply}}"' };
        const run = vi.fn(async (_request: HostCommandRequest) => ({ code: 0, stdout: '', stderr: '', timedOut: false }));
        setHostAccessLookup(() => access(run));
        await runScriptAdapter.execute(config, contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, variables));
        const script = run.mock.calls[0][0].args?.[3] ?? '';
        expect(Buffer.byteLength(script)).toBeLessThan(128 * 1024);
        expect(script).toMatch(/^test -n "Review summary: €+[^"]*" && test -n "Review summary: €+[^"]*"$/);

        const prompt = buildConditionPrompt({
          task: { title: 'Review', description: '', labels: [], prUrl: null, prState: null, prMergeReadiness: null },
          column: 'Review',
          trigger: 'turn_end',
          move: null,
          agentReply: reply?.text ?? null,
          rows: [{ automationId: 'verify', name: 'Verify', condition: 'The fork is ready to reverify.' }],
        });
        expect(prompt).toContain(ending);
        expect(prompt).not.toContain('synthetic citation');
      }
      expect(environmentReply).not.toMatch(/oai-mem-citation|citation_entries|synthetic citation/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  const earlierCitationExample = '<oai-mem-citation>\n<citation_entries>\nexample.md:1|note=[synthetic citation]\n</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>';
  it.each([
    [21_000, '</oai-mem-citation>'],
    [37_000, '</oai-mem-citation>'],
    [37_000, '```text\n' + earlierCitationExample],
    [37_000, earlierCitationExample],
  ])('keeps the final record after a %i-character partial answer ending in %j on SSH', async (repeat, ending) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cached-remote-adjacent-replies-'));
    try {
      const verdict = 'Verdict: Reverify';
      const finalAnswer = `The decisive answer is ready.\n${verdict}`;
      const records = [
        { phase: 'partial_answer', text: `${'A'.repeat(repeat)}\n${ending}` },
        { phase: 'final_answer', text: finalAnswer },
      ];
      const file = path.join(directory, 'rollout.jsonl');
      fs.writeFileSync(file, records.map(({ phase, text }) => JSON.stringify({
        timestamp: '2026-06-12T10:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] },
      })).join('\n') + '\n');
      const facts = { sessionType: 'codex_agent', agentSessionId: 'adjacent-script-replies', cwd: directory };
      const parseTranscript = vi.fn(async () => ({
        entries: await parseCodexTranscript(facts.agentSessionId, file),
        sourcePath: file,
      }));
      const fresh = await readFinalReply({ parseTranscript }, facts);
      const cached = await readFinalReply({ parseTranscript }, facts);
      expect(parseTranscript).toHaveBeenCalledTimes(1);
      const run = vi.fn(async (request: HostCommandRequest) => (
        process.platform === 'win32'
          ? { code: 0, stdout: '', stderr: '', timedOut: false }
          : runHostCommand(request, { shellPath: '/bin/sh', cwd: directory, baseEnv: { PATH: '/usr/bin:/bin', HOME: directory } })
      ));
      setHostAccessLookup(() => access(run));
      for (const reply of [fresh, cached]) {
        expect(matchFinalLine(verdict, reply).met).toBe(true);
        expect(reply?.text.endsWith(finalAnswer)).toBe(true);
        await runScriptAdapter.execute(
          { script: 'case "$KANGENTIC_AGENT_REPLY" in *"Verdict: Reverify") exit 0;; *) exit 4;; esac' },
          contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, { agentReply: reply?.text ?? '' }),
        );
        expect(run.mock.lastCall?.[0].env?.KANGENTIC_AGENT_REPLY).toBe(reply?.text);
        expect(run.mock.lastCall?.[0].env?.KANGENTIC_AGENT_REPLY?.endsWith(finalAnswer)).toBe(true);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reads a host with no connection as a failure, never a pass', async () => {
    const context = contextWith(hostScriptRunner(SHELL, STAND_IN));

    await expect(runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context)).rejects.toThrow('not available');
  });
});

describe('a project on this computer', () => {
  it('has no host runner, so its scripts run here as before', () => {
    expect(hostScriptRunner(path.resolve('/mock/local'), path.resolve('/mock/local'))).toBeNull();
    expect(hostScriptRunner(null, path.resolve('/mock/local'))).toBeNull();
  });
});

describe('the environment that crosses to a host', () => {
  it('keeps what fits, leaves out one long value alone, and names it', () => {
    const { fits, omitted } = boundedHostEnvironment({ A: 'short', B: 'x'.repeat(40_000), C: 'also short' });

    expect(fits).toEqual({ A: 'short', C: 'also short' });
    expect(omitted).toEqual(['B']);
  });

  it('weighs a value by its bytes, so a shorter string of multi-byte characters is the one left out at the limit', () => {
    // Three fillers, then two contenders. In characters the euro value (10,805) is the smaller of the two, in bytes
    // (32,405) it is the larger. Only one of them fits beside the fillers under 128 KiB: the lighter.
    const environment = {
      filler1: 'f'.repeat(31_000),
      filler2: 'f'.repeat(31_000),
      filler3: 'f'.repeat(31_000),
      ascii: 'a'.repeat(32_000),
      multibyte: '€'.repeat(10_800),
    };
    expect(environment.multibyte.length).toBeLessThan(environment.ascii.length);
    expect(Buffer.byteLength(environment.multibyte)).toBeGreaterThan(Buffer.byteLength(environment.ascii));

    const { fits, omitted } = boundedHostEnvironment(environment);

    expect(omitted).toEqual(['multibyte']);
    expect(Object.keys(fits).sort()).toEqual(['ascii', 'filler1', 'filler2', 'filler3']);
  });

  it('stays inside a frame however many values there are', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_unused, index) => [`V${index}`, 'x'.repeat(20_000)]));

    const { fits, omitted } = boundedHostEnvironment(many);

    expect(Buffer.byteLength(JSON.stringify(fits))).toBeLessThan(200 * 1024);
    expect(omitted.length).toBeGreaterThan(0);
  });
});

const hasPosixShell = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;

describe.runIf(hasPosixShell)('on a real shell', () => {
  let scratch: string;
  let worktree: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-script-'));
    const home = path.join(scratch, 'home');
    worktree = path.join(home, 'proj', '.kangentic', 'worktrees', '12');
    fs.mkdirSync(worktree, { recursive: true });
    setRemoteProjectLookup((projectPath) => (projectPath === SHELL ? { hostId: 'host-1', path: path.join(home, 'proj') } : null));
    setHostAccessLookup(() => access((request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? home, baseEnv: { PATH: process.env.PATH, HOME: home } })));
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('runs in the worktree, reads its variable, and leaves its work there', async () => {
    const result = await runScriptAdapter.execute(
      { script: 'printf "%s" "$KANGENTIC_TITLE" > made.txt', timeoutMinutes: 1 },
      contextWith(hostScriptRunner(SHELL, STAND_IN)),
    );

    expect(result.detail).toBe('exit 0 on the host');
    expect(fs.readFileSync(path.join(worktree, 'made.txt'), 'utf8')).toBe('A task');
  });

  it('passes the script\'s exit code back', async () => {
    await expect(runScriptAdapter.execute({ script: 'exit 7', timeoutMinutes: 1 }, contextWith(hostScriptRunner(SHELL, STAND_IN)))).rejects.toThrow('code 7');
  });

  it('keeps both inline verdict suffixes when the full invocation fits SSH', async () => {
    const agentReply = `${'€'.repeat(12_000)}\nVerdict: Reverify`;
    const result = await runScriptAdapter.execute(
      { script: 'case "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit 1;; esac\ncase "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit 2;; esac' },
      contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, { agentReply }),
    );
    expect(result.detail).toBe('exit 0 on the host');
  });

  it('starts the SSH wrapper when the full inline reply exceeds the argument limit', async () => {
    const result = await runScriptAdapter.execute(
      { script: 'test -n "{{agentReply}}" && test -n "{{agentReply}}"' },
      contextWith(hostScriptRunner(SHELL, STAND_IN), undefined, { agentReply: '€'.repeat(46_000) }),
    );
    expect(result.detail).toBe('exit 0 on the host');
  });

  it('survives a script that prints more than a reply holds', async () => {
    const result = await runScriptAdapter.execute({ script: 'head -c 2000000 /dev/zero | tr "\\0" x', timeoutMinutes: 1 }, contextWith(hostScriptRunner(SHELL, STAND_IN)));

    expect(result.detail).toBe('exit 0 on the host');
  });

  it('gives a script that reads its stdin an immediate end', async () => {
    const result = await runScriptAdapter.execute({ script: 'cat', timeoutMinutes: 1 }, contextWith(hostScriptRunner(SHELL, STAND_IN)));

    expect(result.detail).toBe('exit 0 on the host');
  });
});
