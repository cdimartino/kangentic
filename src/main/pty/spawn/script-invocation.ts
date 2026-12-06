import { isCmdShell, isPowerShellShell } from '../../../shared/paths';
import { resolveShellArgs, type ShellInvocation } from './pty-spawn';
import { parseWslShellSpec } from '../process-tag/task-process-tag';
import { POSIX_SCRIPT_ARGUMENT_BYTES } from '../../shared/script-reply';
import { execFileAsync } from '../../utility-process/off-main-exec';

/**
 * Resolve a shell spec plus a script into the argv that RUNS the script and
 * then exits.
 *
 * The sibling `resolveShellArgs` answers a different question: how to open an
 * INTERACTIVE shell for a person to type into. Its argv deliberately keeps the
 * shell alive (`--login`, `-NoLogo`), and a command is typed into the live PTY
 * afterwards, followed by a carriage return. That is right for an agent session
 * and for the Command Terminal, and it is wrong for an automation: the shell
 * returns to its prompt and sits there forever, so the script's completion is
 * unobservable and its exit code is unobtainable.
 *
 * That shipped. A `run_script` automation whose script finished in under a
 * second was recorded as "Gave up after 60s", because nothing it could listen
 * for ever happened: the script was done, the shell was not.
 *
 * So a script automation takes the non-interactive form of the same shell, runs
 * as an ordinary child process, and its exit code is the process's own.
 */
/**
 * PowerShell's `-Command` reports its OWN success as 0 or 1 and swallows the
 * child's exit code, so `node -e "process.exit(7)"` comes back as 1 and the run
 * record reads "exited with code 1" for a script that exited 7. cmd's `/c` and
 * a POSIX `-c` both propagate natively and need nothing.
 *
 * Measured, all three cases: a native command exiting 7 reports 7 with this and
 * 1 without; a failing CMDLET (which never sets `$LASTEXITCODE`) still reports
 * 1, because the guard falls through to PowerShell's own semantics; and a
 * succeeding cmdlet still reports 0.
 */
const POWERSHELL_EXIT_CODE_PROPAGATION = '\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }';

/** A script's argv, and whether Windows must pass it to the shell as written. */
export interface ScriptInvocation extends ShellInvocation {
  /**
   * cmd only: hand the arguments over verbatim. Node's default Windows quoting
   * turns each `"` into `\"`, which cmd does not undo, so `node -e "..."` reached
   * node broken. Measured: with this and the script in one pair of quotes, `/s`
   * strips that pair and the script runs as typed, its exit code intact.
   */
  windowsVerbatimArguments?: boolean;
}

export function resolveScriptInvocation(shell: string, script: string): ScriptInvocation {
  const shellName = shell.toLowerCase();

  // WSL: `wsl.exe [-d <distro>] -- <command>` runs inside the distro and exits.
  // The login shell is explicit (`-lc`) so the user's rc files load, matching
  // what the interactive form gets from `--login`.
  if (parseWslShellSpec(shell) !== null) {
    const { exe, args } = resolveShellArgs(shell);
    return { exe, args: [...args, '--', 'bash', '-lc', script] };
  }

  if (isCmdShell(shellName)) return { exe: shell, args: ['/d', '/s', '/c', `"${script}"`], windowsVerbatimArguments: true };

  // `-NoProfile` as well as `-NoLogo`: a profile can print banners, change the
  // working directory, or fail outright, none of which a script asked for. The
  // interactive form keeps profiles deliberately, because a person expects
  // their own shell.
  if (isPowerShellShell(shellName)) {
    return { exe: shell, args: ['-NoLogo', '-NoProfile', '-Command', script + POWERSHELL_EXIT_CODE_PROPAGATION] };
  }

  // Every POSIX shell in the picker (bash, zsh, fish, nu) takes `-c`.
  return { exe: shell, args: ['-c', script] };
}

let posixArgumentLimit: Promise<number> | undefined;

/** The host's aggregate argv and environment limit. macOS does not have Linux's single-string limit. */
export async function localScriptArgumentLimit(env: Record<string, string>): Promise<number> {
  if (process.platform === 'win32') return 0;
  const fallback = process.platform === 'darwin' ? 256 * 1024 : POSIX_SCRIPT_ARGUMENT_BYTES;
  posixArgumentLimit ??= execFileAsync('/usr/bin/getconf', ['ARG_MAX'], { timeout: 2_000 })
    .then(({ stdout }) => {
      const limit = Number(stdout.trim());
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('getconf did not return a positive argument limit.');
      return limit;
    })
    .catch(() => {
      // report-ok: this launch uses the conservative limit, and the next can probe again.
      posixArgumentLimit = undefined;
      return fallback;
    });
  const environmentBytes = Object.entries(env).reduce((bytes, [name, value]) => (
    bytes + Buffer.byteLength(name) + Buffer.byteLength(value) + 2 + 8
  ), 0);
  return (await posixArgumentLimit) - environmentBytes;
}

export function scriptInvocationFits({ exe, args, windowsVerbatimArguments }: ScriptInvocation, argumentLimit: number): boolean {
  if (process.platform !== 'win32') {
    const argBytes = [exe, ...args].map((arg) => Buffer.byteLength(arg) + 1);
    if (process.platform === 'linux' && argBytes.some((bytes) => bytes > POSIX_SCRIPT_ARGUMENT_BYTES)) return false;
    // Count the pointers and the executable path as well as the NUL-terminated strings.
    return posixScriptInvocationBytes({ exe, args }) <= argumentLimit;
  }

  const commandLength = [exe, ...args].reduce((length, arg) => {
    if (windowsVerbatimArguments || (arg && !/[ \t"]/.test(arg))) return length + 1 + arg.length;
    // libuv surrounds the argument with quotes and escapes quotes and adjacent backslashes.
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1');
    return length + 3 + escaped.length;
  }, 0);
  // The leading separator counted above accounts for the terminating NUL.
  return commandLength <= (windowsVerbatimArguments ? 8191 : 32767);
}

export function posixScriptInvocationBytes({ exe, args }: ScriptInvocation): number {
  return [exe, ...args].reduce((total, arg) => total + Buffer.byteLength(arg) + 9, Buffer.byteLength(exe) + 17);
}
