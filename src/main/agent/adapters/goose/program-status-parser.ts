import {
  EventType,
  IdleReason,
  PromptReason,
  type PermissionWaitKind,
  type SessionEvent,
  type SessionUsage,
  type StreamOutputParser,
} from '../../../../shared/types';
import { ProgramOscScanner, programOscFields } from '../../shared/program-osc';

/**
 * Goose's program status escape (#452): from 1.56 its CLI writes an OSC 7501
 * sequence to the terminal at each change of state, which is the one signal
 * Goose gives that it waits on the user. Read from Goose's own source
 * (`crates/goose-cli/src/session/program_status.rs`):
 *
 *   ESC ] 7501 ; state=<state>[:kind=permission|question]:app=goose[:msg=<base64>] ESC \
 *
 * `state` is idle, working, done, error, blocked or clear; `kind` rides only on
 * `blocked`. Goose writes it only when stdout is a terminal and
 * `GOOSE_CLI_PROGRAM_STATUS` is not turned off.
 *
 * This parser reports only the waits, which none of Goose's hooks marks. The
 * rest of Goose's activity comes from its hooks, with the PTY tracker as the
 * fallback, whose silence timer leaves a waiting session alone (it fires only
 * while the session is thinking), so the wait holds until Goose says it moved
 * on:
 * - `blocked`: the permission wait, of the kind Goose names (`permission` is
 *   an approval). A wait with no kind is left unknown.
 * - `working` after a wait: the synthetic resume event the PTY tracker itself
 *   writes (`prompt`, `PromptReason.PtyActivity`), which clears the wait.
 * - `idle`, `done`, `error` or `clear` after a wait: `interrupted`, which
 *   clears it and settles the session idle at once. Never a plain `idle`,
 *   which the engine reads as the agent's own turn end: Goose's Stop hook
 *   reports that (`hook-manager.ts`), and a second one here would run the
 *   column's turn-end automations twice, or for a turn the user cut short.
 * Every other sequence writes nothing.
 */

/**
 * The kind Goose's `kind` field names, as Kangentic's wait kind. A Map, not an
 * object literal: the field is text from the terminal, and `kind=constructor`
 * would read a function off `Object.prototype` as the wait kind.
 */
const WAIT_KIND_BY_GOOSE_KIND = new Map<string, PermissionWaitKind>([
  ['question', 'question'],
  ['permission', 'approval'],
]);

/** States that end a wait without Goose saying it went back to work. */
const SETTLED_STATES = new Set(['idle', 'done', 'error', 'clear']);

export class GooseProgramStatusParser implements StreamOutputParser {
  private readonly scanner = new ProgramOscScanner(['7501']);
  /** Whether the last status Goose reported was blocked. */
  private waiting = false;

  parseTelemetry(data: string): { usage?: Partial<SessionUsage>; events?: SessionEvent[] } | null {
    const events: SessionEvent[] = [];
    const now = Date.now();
    for (const { body } of this.scanner.push(data)) {
      const event = this.eventFor(programOscFields(body), now);
      if (event) events.push(event);
    }
    return events.length > 0 ? { events } : null;
  }

  private eventFor(fields: Map<string, string>, now: number): SessionEvent | null {
    const state = fields.get('state');
    if (state === 'blocked') {
      this.waiting = true;
      const waitKind = WAIT_KIND_BY_GOOSE_KIND.get(fields.get('kind') ?? '');
      return { ts: now, type: EventType.Idle, detail: IdleReason.Permission, ...(waitKind ? { waitKind } : {}) };
    }
    if (!this.waiting) return null;
    if (state === 'working') {
      this.waiting = false;
      return { ts: now, type: EventType.Prompt, detail: PromptReason.PtyActivity };
    }
    if (state && SETTLED_STATES.has(state)) {
      this.waiting = false;
      return { ts: now, type: EventType.Interrupted };
    }
    return null;
  }
}
