import { Cause, Effect, Exit, Schema } from 'effect';

import { safeCauseSummaryOf } from '../intake/safe-cause.ts';

/**
 * The closed codes the handoff logs beside identities and safe kinds (#1636, #1656). Nothing else about a failure of the prepared
 * path is ever logged: no message, stack, answer or value of an owner or of the Messaging Adapter.
 */
const HandoffLogCodeSchema = Schema.Literals([
  'ANSWER_UNREADABLE',
  'CALL_REFUSAL_NOT_SAVED',
  'CALL_REFUSED',
  'DOCUMENT_OWNER_DEFECT',
  'LATE_ANSWER_NOT_RECORDED',
  'MESSAGE_BINDING_DEFECT',
  'PROTECTED_RELEASE_DEFECT',
  'PROVIDER_WEBHOOK_DEFECT',
  'RESULT_NOT_SAVED',
  'SOURCE_OWNER_DEFECT',
  'SUBMISSION_DEFECT',
  'SUBMISSION_INTERRUPTED',
]);
export type HandoffLogCode = typeof HandoffLogCodeSchema.Type;

/** The closed code of a failure that is not a typed one, with the safe kinds of its reasons only. */
export const logDefect = (code: HandoffLogCode, cause: Cause.Cause<unknown>) =>
  Effect.logError(code, safeCauseSummaryOf(cause));

/**
 * A defect of a port implementation may carry the whole request, an address or a released value, and a span records the
 * cause it ends with. So the defect is replaced WHERE the port is called, before any span of this owner sees it, by the
 * given typed failure, as the Current gates do for a defective adapter; only the closed code and the safe kinds are logged.
 * A typed failure of the port passes unchanged.
 *
 * An interrupted caller (a shutdown) is contained too, because a finalizer of the port can die while it is interrupted:
 * the port runs where its whole cause is caught, and the pending interrupt is then raised ALONE, so it is never turned into
 * the replacement. A port that interrupts only itself leaves no pending interrupt and gets the replacement.
 */
/**
 * Logs a caught cause and raises the interrupt that is pending, if one is. A defect is logged before the interrupt can end
 * the fiber; an interrupt alone is no defect, so it is logged only when nothing was interrupted from outside.
 */
const logAndYieldInterrupt = (
  code: HandoffLogCode,
  cause: Cause.Cause<unknown>,
  restore: <Value, Failure, Requirements>(
    effect: Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) => {
  // does nothing but raise a pending interrupt
  const pending = restore(Effect.yieldNow);
  const log = logDefect(code, cause);
  return Cause.hasInterruptsOnly(cause) ? Effect.andThen(pending, log) : Effect.andThen(log, pending);
};

export const containDefect =
  <Replacement>(code: HandoffLogCode, replacement: () => Replacement) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(effect).pipe(
        Effect.result,
        Effect.exit,
        Effect.flatMap((exit): Effect.Effect<Value, Failure | Replacement> =>
          Exit.isSuccess(exit)
            ? Effect.fromResult(exit.value)
            : logAndYieldInterrupt(code, exit.cause, restore).pipe(Effect.andThen(Effect.fail(replacement()))),
        ),
      ),
    );
