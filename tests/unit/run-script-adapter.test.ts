/**
 * The run_script adapter, driven for real.
 *
 * It spawns an ordinary child process rather than a PTY, and that is the whole
 * point of this file. The first implementation reused `SessionManager.spawn`,
 * which opens an INTERACTIVE shell and types the command into it; the shell
 * then returns to its prompt and lives forever, so the script's completion was
 * unobservable and its exit code unobtainable. A preview caught it: a script
 * that finished in well under a second was recorded as "Gave up after 60s", and
 * on the enter path, where the default budget is five minutes, it would have
 * held the task lock for five minutes.
 *
 * No typecheck or lint can see that, so these run real scripts through the real
 * adapter and assert on the exit code and the wall clock.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AutomationConfig } from '../../src/shared/types';
import { prepareAutomationConfig } from '../../src/main/automations/interpolate-config';
import { runScriptAdapter as adapter } from '../../src/main/automations/adapters/run-script';
import { buildConditionPrompt } from '../../src/main/automations/condition-check/condition-prompt';
import { parseCodexTranscript } from '../../src/main/agent/adapters/codex/transcript-parser';
import { readFinalReply } from '../../src/main/agent/message-trail-read';
import { matchFinalLine } from '../../src/shared/agent-final-line-match';
import { localScriptArgumentLimit, resolveScriptInvocation } from '../../src/main/pty/spawn/script-invocation';
import { runHostExec } from '../../src/main/pty/host/host-exec';
import { PtyHostExitedError } from '../../src/main/pty/host/pty-host-request-errors';
import { execFileAsync, setOffMainExecutor } from '../../src/main/utility-process/off-main-exec';
import type { AutomationContext } from '../../src/main/automations/shared/automation-adapter';
import { AutomationTimeoutError } from '../../src/main/automations/shared/automation-errors';
import type { Task } from '../../src/shared/types';

// A shell that exists on every runner: Windows CI and dev machines have
// cmd.exe, Linux and macOS have /bin/sh. Both take the non-interactive form.
const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
// A sleep long enough to be killed, short enough not to hang CI.
const SLEEP = process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > nul' : 'sleep 30';

const runScriptAdapter = {
  execute(original: AutomationConfig, context: AutomationContext) {
    const { config, fitScript } = prepareAutomationConfig(original, adapter.manifest.fields, context.templateVars);
    return adapter.execute(config, { ...context, fitScript });
  },
};

function makeContext(overrides: { signal?: AbortSignal; templateVars?: Record<string, string>; shell?: string } = {}): AutomationContext {
  return {
    task: { id: 'task-1', title: 'A task' } as Task,
    column: { name: 'Executing' },
    trigger: 'enter',
    cwd: os.tmpdir(),
    projectId: 'project-1',
    templateVars: overrides.templateVars ?? { title: 'A task', toColumn: 'Executing' },
    sessionHost: { getShell: async () => overrides.shell ?? SHELL },
    signal: overrides.signal ?? new AbortController().signal,
    runId: 'run-1',
    // The adapter reads none of the rest; the cast keeps the fake to what it uses.
  } as unknown as AutomationContext;
}

describe('run_script', () => {
  it.runIf(process.platform !== 'win32')('reprobes after the PTY host exits and keeps every fitting inline verdict', async ({ skip }) => {
    const macos = process.platform === 'darwin';
    const fallback = (macos ? 256 : 128) * 1024;
    const { stdout } = await execFileAsync('/usr/bin/getconf', ['ARG_MAX']);
    if (Number(stdout.trim()) <= fallback) skip();

    const interrupted = vi.fn(async () => { throw new PtyHostExitedError(); });
    const recovered = vi.fn(runHostExec);
    setOffMainExecutor(interrupted);
    try {
      expect(await localScriptArgumentLimit({})).toBe(fallback);
      expect(interrupted).toHaveBeenCalledTimes(1);
      setOffMainExecutor(recovered);
      const agentReply = `${'€'.repeat(15_000)}\nVerdict: Reverify`;
      const script = Array.from({ length: macos ? 5 : 2 }, (_unused, index) => (
        `case "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit ${index + 1};; esac`
      )).join('\n');
      const result = await runScriptAdapter.execute({ script }, makeContext({ templateVars: { agentReply } }));
      expect(result.detail).toBe('exit 0');
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered.mock.calls[0][0]).toMatchObject({ kind: 'execFile', file: '/usr/bin/getconf', args: ['ARG_MAX'] });
    } finally {
      setOffMainExecutor(null);
    }
  });

  const oversizedLaunches = [
    ['Linux environment', 'linux', '/bin/sh', '€', 'test -n "$KANGENTIC_AGENT_REPLY" && case "$KANGENTIC_AGENT_REPLY" in *oai-mem-citation*) exit 3;; esac'],
    ['Linux inline', 'linux', '/bin/sh', '€', 'case "{{agentReply}}" in "Review summary: €"*oai-mem-citation*) exit 3;; "Review summary: €"*) exit 0;; *) exit 4;; esac'],
    ['Windows PowerShell inline', 'win32', 'powershell.exe', 'A', 'if ("{{agentReply}}" -notmatch \'^Review summary: A+$\') { exit 3 }; exit 0'],
  ] as const;
  for (const [delivery, platform, shell, character, script] of oversizedLaunches) {
    it.runIf(process.platform === platform)(`launches with an oversized cached Codex reply through ${delivery}`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-codex-script-'));
      try {
        const verdict = 'Verdict: Reverify';
        const ending = `Decision: The fork is ready to reverify.\n${verdict}`;
        const answer = `Review summary: ${character.repeat(46_000)}\n${ending}`;
        const text = [
          answer, '', '<oai-mem-citation>', '<citation_entries>', 'example.md:1|note=[synthetic citation]',
          '</citation_entries>', '<rollout_ids>', '</rollout_ids>', '</oai-mem-citation>',
        ].join('\n');
        const file = path.join(directory, 'rollout.jsonl');
        fs.writeFileSync(file, JSON.stringify({
          timestamp: '2026-06-12T10:00:00Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
        }) + '\n');
        const facts = { sessionType: 'codex_agent', agentSessionId: path.basename(directory), cwd: directory };
        const parseTranscript = vi.fn(async () => ({
          entries: await parseCodexTranscript(facts.agentSessionId, file), sourcePath: file,
        }));
        await readFinalReply({ parseTranscript }, facts);
        const cached = await readFinalReply({ parseTranscript }, facts);
        expect(parseTranscript).toHaveBeenCalledTimes(1);
        expect(matchFinalLine(verdict, cached).met).toBe(true);
        expect(cached?.text).toBe(answer);
        expect(Buffer.byteLength(cached?.text ?? '')).toBeGreaterThan(platform === 'win32' ? 32_767 : 128 * 1024);
        const prompt = buildConditionPrompt({
          task: { title: 'Review', description: '', labels: [], prUrl: null, prState: null, prMergeReadiness: null },
          column: 'Review', trigger: 'turn_end', move: null, agentReply: cached?.text ?? null,
          rows: [{ automationId: 'verify', name: 'Verify', condition: 'The fork is ready to reverify.' }],
        });
        expect(prompt).toContain(ending);
        expect(prompt).not.toContain('synthetic citation');

        const templateVars = { agentReply: cached?.text ?? '' };
        const result = await runScriptAdapter.execute({ script, timeoutMinutes: 0.4 }, makeContext({ templateVars, shell }));
        expect(result.detail).toBe('exit 0');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }, 30_000);
  }

  it.runIf(process.platform !== 'win32')('keeps both inline verdict suffixes when the POSIX invocation fits', async () => {
    const agentReply = `${'€'.repeat(12_000)}\nVerdict: Reverify`;
    const result = await runScriptAdapter.execute(
      { script: 'case "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit 1;; esac\ncase "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit 2;; esac' },
      makeContext({ templateVars: { agentReply } }),
    );
    expect(result.detail).toBe('exit 0');
  });

  it.runIf(process.platform === 'darwin')('keeps all three inline verdict suffixes above the Linux argument limit on macOS', async () => {
    const agentReply = `${'€'.repeat(15_000)}\nVerdict: Reverify`;
    const script = [1, 2, 3].map((code) => (
      `case "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit ${code};; esac`
    )).join('\n');
    const result = await runScriptAdapter.execute({ script }, makeContext({ templateVars: { agentReply } }));
    expect(result.detail).toBe('exit 0');
  });

  it.runIf(process.platform === 'darwin')('keeps a fitting reply environment value above 96 KiB on macOS', async () => {
    const agentReply = '€'.repeat(34_000) + '\nVerdict: Reverify';
    const result = await runScriptAdapter.execute({
      script: 'case "$KANGENTIC_AGENT_REPLY" in *"Verdict: Reverify") exit 0;; *) exit 7;; esac',
    }, makeContext({ templateVars: { agentReply } }));
    expect(result.detail).toBe('exit 0');
  });

  it.runIf(process.platform === 'darwin')('keeps four full inline replies by shortening the environment on macOS', async () => {
    const agentReply = '€'.repeat(73_000) + '\nVerdict: Reverify';
    const assertions = [1, 2, 3, 4].map((code) => (
      `case "{{agentReply}}" in *"Verdict: Reverify") ;; *) exit ${code};; esac`
    ));
    assertions.push('case "$KANGENTIC_AGENT_REPLY" in *" chars]") ;; *) exit 5;; esac');
    const result = await runScriptAdapter.execute(
      { script: assertions.join('\n') },
      makeContext({ templateVars: { agentReply } }),
    );
    expect(result.detail).toBe('exit 0');
  });

  it('resolves as soon as a fast script exits, not when its budget expires', async () => {
    const startedAt = Date.now();
    // A 1-minute budget. Under the PTY implementation this returned after 60
    // seconds with a timeout; the elapsed assertion is what separates the two.
    const result = await runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, makeContext());

    expect(result.detail).toBe('exit 0');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  // The classified error, never a plain one: the runner's reporter skips it, so
  // a user's failing script is a failed run and not a defect (Sentry DESKTOP-49).
  it('reports a non-zero exit as a failure, with the code', async () => {
    await expect(
      runScriptAdapter.execute({ script: 'exit 3', timeoutMinutes: 1 }, makeContext()),
    ).rejects.toMatchObject({ name: 'AutomationPermanentError', message: 'Script exited with code 3.' });
  });

  it('rejects with a typed timeout when the script outlives its budget', async () => {
    // The smallest budget the field allows is 1 minute, but `resolveTimeoutMs`
    // only floors at zero, so a fractional value exercises the real path
    // quickly.
    await expect(
      runScriptAdapter.execute({ script: SLEEP, timeoutMinutes: 0.01 }, makeContext()),
    ).rejects.toBeInstanceOf(AutomationTimeoutError);
  }, 20_000);

  // Sentry DESKTOP-4X: the plain Error this used to be reached Sentry as a
  // defect. Named AbortError, the reporters skip it as the abort it is.
  it('rejects a move superseded mid-script with an abort that keeps the move\'s reason as its cause', async () => {
    const controller = new AbortController();
    const pending = runScriptAdapter.execute(
      { script: SLEEP, timeoutMinutes: 1 },
      makeContext({ signal: controller.signal }),
    );
    setTimeout(() => controller.abort('moved'), 100);
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'The move was superseded before the script finished.',
      cause: 'moved',
    });
  }, 20_000);

  it('names a superseded run on the project\'s host an abort', async () => {
    const controller = new AbortController();
    const context = makeContext({ signal: controller.signal });
    // A host run that never answers: only the move ends the wait.
    (context as { runOnHost?: unknown }).runOnHost = () => new Promise(() => undefined);
    const pending = runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context);
    controller.abort('moved');
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'The move was superseded before the script finished.',
      cause: 'moved',
    });
  });

  it('names a host run an abort when the move was superseded before the run started', async () => {
    const controller = new AbortController();
    controller.abort('moved');
    const context = makeContext({ signal: controller.signal });
    // A host run that never answers: only the already-aborted signal ends the wait.
    (context as { runOnHost?: unknown }).runOnHost = () => new Promise(() => undefined);
    await expect(
      runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context),
    ).rejects.toMatchObject({ name: 'AbortError', cause: 'moved' });
  }, 5_000);

  // The move can land while the adapter is still asking for the shell. The
  // abort listener did not exist yet, so the script ran to its end anyway.
  it('starts no script when the move is superseded before the spawn', async () => {
    const markerFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'run-script-superseded-'));
    // A relative path in the script's own cwd, so no quoting differs by shell.
    const writeMarker = { script: 'echo ran > ran.txt', timeoutMinutes: 1 };
    const marker = path.join(markerFolder, 'ran.txt');
    try {
      // The control: unaborted, this script does write the marker on this shell.
      const control = makeContext();
      (control as { cwd: string }).cwd = markerFolder;
      await runScriptAdapter.execute(writeMarker, control);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });

      const controller = new AbortController();
      const context = makeContext({ signal: controller.signal });
      (context as { cwd: string }).cwd = markerFolder;
      (context as { sessionHost: unknown }).sessionHost = {
        getShell: async () => {
          controller.abort();
          return SHELL;
        },
      };
      await expect(runScriptAdapter.execute(writeMarker, context)).rejects.toMatchObject({ name: 'AbortError' });
      // Long enough for a shell that did start to have written the file.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(markerFolder, { recursive: true, force: true });
    }
  });

  it('rejects rather than hangs when the shell cannot be started', async () => {
    const context = makeContext();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overriding one method of the structural fake
    (context as any).sessionHost = { getShell: async () => 'no-such-shell-anywhere' };
    await expect(
      runScriptAdapter.execute({ script: 'exit 0', timeoutMinutes: 1 }, context),
    ).rejects.toThrow();
  });

  it('does nothing at all for an empty script', async () => {
    const result = await runScriptAdapter.execute({ script: '   ' }, makeContext());
    expect(result.detail).toBe('No script to run.');
  });

  it('exports every template variable as a KANGENTIC_ environment variable', async () => {
    // The lossless path, and the one the field hint points at: `escape: 'shell'`
    // STRIPS the characters that could break out of a quote, so a title with a
    // semicolon survives here and not in the substituted text.
    const probe = process.platform === 'win32'
      ? 'if "%KANGENTIC_TO_COLUMN%"=="Executing" (exit 0) else (exit 9)'
      : '[ "$KANGENTIC_TO_COLUMN" = "Executing" ] || exit 9';
    const result = await runScriptAdapter.execute({ script: probe, timeoutMinutes: 1 }, makeContext());
    expect(result.detail).toBe('exit 0');
  });

  describe('the script\'s environment and Crashpad\'s pipe name', () => {
    // Chromium's Crashpad puts its handler's pipe name in main's environment on
    // Windows (child-env.ts). A script can start an Electron program, which
    // would register with our crash handler through it, so the adapter hands the
    // child `childProcessEnv(...)`, not main's environment as it is.
    //
    // The script is the probe: it runs in a real child and exits with a distinct
    // code per check, so a failure reads "Script exited with code 7." and never
    // prints an environment, which holds a developer's secrets.
    const PIPE_KEY = 'CHROME_CRASHPAD_PIPE_NAME';
    const PROBE_KEY = 'KANGENTIC_RUN_SCRIPT_ENV_PROBE';
    const savedValues = new Map<string, string | undefined>();

    beforeEach(() => {
      for (const key of [PIPE_KEY, PROBE_KEY]) savedValues.set(key, process.env[key]);
      process.env[PIPE_KEY] = '\\\\.\\pipe\\crashpad_1234_ABCDEFGHIJKLMNOP';
      process.env[PROBE_KEY] = 'present';
    });

    afterEach(() => {
      for (const [key, savedValue] of savedValues) {
        if (savedValue === undefined) delete process.env[key];
        else process.env[key] = savedValue;
      }
      savedValues.clear();
    });

    it('leaves out the pipe name, and keeps main\'s own variables and the template variables', async () => {
      // 7: the pipe name reached the child. 8: main's environment did not (the
      // positive control that an environment arrived at all). 9: the adapter's
      // KANGENTIC_ variables did not.
      const probe = process.platform === 'win32'
        ? `if defined ${PIPE_KEY} (exit 7) else if not "%${PROBE_KEY}%"=="present" (exit 8) else if not "%KANGENTIC_TO_COLUMN%"=="Executing" (exit 9) else (exit 0)`
        : `[ -z "\${${PIPE_KEY}+x}" ] || exit 7; [ "$${PROBE_KEY}" = present ] || exit 8; [ "$KANGENTIC_TO_COLUMN" = Executing ] || exit 9`;

      const result = await runScriptAdapter.execute({ script: probe, timeoutMinutes: 1 }, makeContext());

      expect(result.detail).toBe('exit 0');
    });
  });
});

describe('resolveScriptInvocation', () => {
  it('gives PowerShell the non-interactive form, with no profile', () => {
    const { args } = resolveScriptInvocation('pwsh', 'Get-Date');
    // `-Command` is what makes it run and EXIT; the interactive form omits it
    // and the shell sits at its prompt forever.
    expect(args.slice(0, 3)).toEqual(['-NoLogo', '-NoProfile', '-Command']);
    expect(args[3]).toContain('Get-Date');
  });

  it('makes PowerShell propagate the child exit code it otherwise swallows', () => {
    const { args } = resolveScriptInvocation('pwsh', 'node -e "process.exit(7)"');
    // Without this, `-Command` reports its own success as 0 or 1, so a script
    // that exited 7 is recorded as "exited with code 1". Measured: 7 with,
    // 1 without.
    expect(args[3]).toContain('exit $LASTEXITCODE');
  });

  it('leaves cmd and POSIX shells alone, because both propagate natively', () => {
    expect(resolveScriptInvocation('cmd.exe', 'x').args.join(' ')).not.toContain('LASTEXITCODE');
    expect(resolveScriptInvocation('/bin/bash', 'x').args.join(' ')).not.toContain('LASTEXITCODE');
  });

  it('gives cmd its /c form, the script quoted once and passed as written', () => {
    // Node's default quoting turned each `"` into `\"`, which cmd keeps, so
    // `node -e "..."` reached node broken. `/s` strips the one pair added here.
    expect(resolveScriptInvocation('cmd.exe', 'node -e "process.exit(7)"')).toEqual({
      exe: 'cmd.exe',
      args: ['/d', '/s', '/c', '"node -e "process.exit(7)""'],
      windowsVerbatimArguments: true,
    });
  });

  it('passes no other shell its arguments verbatim', () => {
    for (const shell of ['pwsh', '/bin/bash', 'wsl']) {
      expect(resolveScriptInvocation(shell, 'echo hi').windowsVerbatimArguments).toBeUndefined();
    }
  });

  it('gives a POSIX shell -c', () => {
    expect(resolveScriptInvocation('/bin/bash', 'echo hi').args).toEqual(['-c', 'echo hi']);
    expect(resolveScriptInvocation('/usr/bin/fish', 'echo hi').args).toEqual(['-c', 'echo hi']);
  });

  it('runs a WSL script inside the distro and exits', () => {
    const { exe, args } = resolveScriptInvocation('wsl -d Ubuntu', 'echo hi');
    expect(exe).toBe('wsl.exe');
    expect(args).toEqual(['-d', 'Ubuntu', '--', 'bash', '-lc', 'echo hi']);
  });

  it('runs a script under a bare wsl spec in the default distro', () => {
    expect(resolveScriptInvocation('wsl', 'echo hi')).toEqual({
      exe: 'wsl.exe',
      args: ['--', 'bash', '-lc', 'echo hi'],
    });
  });

  it('never returns the interactive argv, which is what kept the shell alive', () => {
    for (const shell of ['pwsh', 'cmd.exe', '/bin/bash', '/bin/zsh']) {
      const { args } = resolveScriptInvocation(shell, 'echo hi');
      expect(args).not.toContain('--login');
      // The script rides in the argv, so nothing is left to type into a live
      // shell. PowerShell's last argument also carries the exit-code
      // propagation, hence `toContain` rather than an equality check.
      expect(args[args.length - 1]).toContain('echo hi');
    }
  });
});
