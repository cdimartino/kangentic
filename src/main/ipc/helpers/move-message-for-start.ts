import type { IpcContext } from '../ipc-context';
import { holdMoveMessage } from '../../automations/turn-end/hold-move-message';

/**
 * A moved task's message, given to the agent the move starts (a Move to
 * column row's Message, `kangentic_move_task`'s `message`).
 *
 * The message used to wait for the destination agent's first turn to end and
 * was pasted after it (`deliverMessageAfterMove`). That turn is the column's
 * own message at work, and when the column ends it with a Move to column row,
 * the task leaves before the paste. A Code Review that sends a task back to
 * Executing with its Must fix list lost the list that way: Executing started on
 * its column message alone, reported nothing to fix, and moved the task back to
 * Code Review, round after round.
 *
 * So a move that starts or resumes an agent holds the message for the task
 * (`src/main/held-messages`) just before Phase 3's `spawnAgent`, which claims
 * it into the new agent's opening message, after the column's own. Held only
 * there: the source session is suspended by then and the Phase 3 checks have
 * passed, so the hold has no live agent to hand it to and the task is where
 * the move put it. A move that keeps the live agent leaves the message to
 * `deliverMessageAfterMove`.
 */

/** What Phase 3 knows about the start it is about to make. */
export interface StartFacts {
  /**
   * A recovery move out of Done: the agent resumes idle and the column's
   * message is not sent (`spawnAgent`'s `suppressAutoCommand`).
   */
  suppressAutoCommand: boolean;
  /** The owner's move ends an idle pause (`spawnAgent`'s `liftsIdlePause`). */
  liftsIdlePause: boolean;
}

/**
 * Whether the move's message goes into the opening message of the start
 * Phase 3 is about to make. False leaves it to the delivery after the move,
 * which waits for the turn of the agent there and holds it when none runs.
 */
export function messageRidesStart(facts: StartFacts): boolean {
  // A recovery move out of Done resumes idle and sends nothing, so the message
  // waits for the task's next start. The owner's move that ends an idle pause
  // starts the agent for them, and their message opens it like any other start.
  return !facts.suppressAutoCommand;
}

/**
 * Hold the move's message for the start Phase 3 is about to make. Calls
 * `onHeld` when it is held. A refusal (the message is too long, the task
 * reached Done) leaves it to the delivery after the move, which records the
 * same refusal on the run. Never throws: `holdMoveMessage` reports a failure as
 * not held.
 */
export function holdMessageForStart(
  context: IpcContext,
  input: { projectId: string; taskId: string; message: string; onHeld: () => void },
): void {
  const outcome = holdMoveMessage(context, { projectId: input.projectId, taskId: input.taskId, message: input.message }, () => {});
  if (outcome.kind === 'held') {
    console.log(`[TASK_MOVE] Held the move's message for the agent task ${input.taskId.slice(0, 8)} starts; it goes in that agent's opening message`);
    input.onHeld();
    return;
  }
  console.warn(`[TASK_MOVE] The move's message for task ${input.taskId.slice(0, 8)} could not be held for its start, so it follows the move: ${outcome.reason}`);
}
