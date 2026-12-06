/**
 * `move-message-for-start.ts`: which starts carry a move's message in their
 * opening message, and the hold that puts it there.
 *
 * The hold runs through `holdMoveMessage`, replaced here, so a test decides
 * whether the held-messages store took the message. What a user loses if this
 * breaks: a Code Review's Must fix list that never reaches Executing (no hold,
 * no `onHeld`), or the same list sent twice (an `onHeld` for a refused hold,
 * which also stops the delivery that would record the refusal).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  holdMoveMessage: vi.fn(),
}));

vi.mock('../../src/main/automations/turn-end/hold-move-message', () => ({
  holdMoveMessage: hoisted.holdMoveMessage,
}));

const { holdMessageForStart, messageRidesStart } = await import('../../src/main/ipc/helpers/move-message-for-start');

const context = {} as never;
const INPUT = { projectId: 'proj-1', taskId: 'task-move-for-start', message: 'Fix the Must fix items.' };

describe('messageRidesStart', () => {
  it.each([
    ['an ordinary start', { suppressAutoCommand: false, liftsIdlePause: false }, true],
    ['the owner\'s move ending an idle pause', { suppressAutoCommand: false, liftsIdlePause: true }, true],
    ['a recovery move out of Done', { suppressAutoCommand: true, liftsIdlePause: false }, false],
  ] as const)('answers %s with %s', (_label, facts, expected) => {
    expect(messageRidesStart(facts)).toBe(expected);
  });
});

describe('holdMessageForStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('holds the message for the task and says so', () => {
    hoisted.holdMoveMessage.mockReturnValue({ kind: 'held' });
    const onHeld = vi.fn();

    holdMessageForStart(context, { ...INPUT, onHeld });

    expect(hoisted.holdMoveMessage).toHaveBeenCalledWith(context, INPUT, expect.any(Function));
    expect(onHeld).toHaveBeenCalledTimes(1);
  });

  it('leaves a refused message to the delivery after the move', () => {
    hoisted.holdMoveMessage.mockReturnValue({ kind: 'not-held', reason: 'The message is too long.' });
    const onHeld = vi.fn();

    holdMessageForStart(context, { ...INPUT, onHeld });

    expect(onHeld).not.toHaveBeenCalled();
  });
});
