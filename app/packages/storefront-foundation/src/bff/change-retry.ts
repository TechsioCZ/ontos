import '../d24/server-only.ts';
import { Match, Schema } from 'effect';

/**
 * An idempotency key of a change (C1.3): 1 to 200 characters, none of them a control character. A key is minted once for
 * an intent and travels with it; a browser's retry never mints another.
 */
const holdsControlCharacter = (key: string): boolean => {
  for (const character of key) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
};

export const IdempotencyKeySchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.makeFilter((key) =>
    holdsControlCharacter(key) ? 'An idempotency key holds no control character' : undefined,
  ),
).pipe(Schema.brand('IdempotencyKey'));
export type IdempotencyKey = typeof IdempotencyKeySchema.Type;

/**
 * The original intent of a change as the storefront's backend holds it: its key, a digest of its exact content and what
 * the authorized context was. A retry of the same intent is the same three, and nothing else is.
 */
export const ChangeIntentSchema = Schema.Struct({
  contentDigest: Schema.String.check(Schema.isNonEmpty()),
  contextBinding: Schema.String.check(Schema.isNonEmpty()),
  idempotencyKey: IdempotencyKeySchema,
});
export type ChangeIntent = typeof ChangeIntentSchema.Type;

/**
 * What is known of the original attempt: the owner confirmed or rejected it, answered that it was already committed
 * (`ACTION_ALREADY_COMMITTED`), or its result is not known (`ACTION_COMMIT_UNCONFIRMED`, a lost response, a timeout after the
 * request was sent).
 */
export const ChangeStateSchema = Schema.Literals(['ALREADY_COMMITTED', 'CONFIRMED', 'REJECTED', 'UNCONFIRMED']);
export type ChangeState = typeof ChangeStateSchema.Type;

const REFUSAL_REASONS = Schema.Literals([
  'ANSWERED_ALREADY',
  'CHANGED_CONTENT',
  'NO_ORIGINAL_INTENT',
  'OTHER_CONTEXT',
  'OTHER_KEY',
]);

export const ChangeRetryDecisionSchema = Schema.Union([
  /** The only way to clear an unconfirmed result up by a command: the same content, under the original key, in its context. */
  Schema.Struct({ action: Schema.Literal('REPEAT_UNCHANGED'), idempotencyKey: IdempotencyKeySchema }),
  /** The owner has the change, or has answered it: read the current state and send no change. */
  Schema.Struct({ action: Schema.Literal('READ_CURRENT_STATE') }),
  /** A retry that would be a new independent effect is not sent. */
  Schema.Struct({ action: Schema.Literal('REFUSE'), reason: REFUSAL_REASONS }),
]);
export type ChangeRetryDecision = typeof ChangeRetryDecisionSchema.Type;

const refuse = (reason: typeof REFUSAL_REASONS.Type): ChangeRetryDecision => ({ action: 'REFUSE', reason });

/**
 * What a browser that sends a change again is allowed to cause (C1-F15, C1.3). Whatever the state of the original attempt,
 * a retry is the same intent or nothing: another context, another key or other content is a new independent effect and is
 * refused, so a retry of a confirmed or already committed change cannot slip a different change through either. The same
 * intent of an unconfirmed change is repeated unchanged under its original key, which the owner answers as the same
 * request; the seam never offers a new read as a way to clear it up, because a read of the current state is no evidence of
 * the original operation's result (C1.3 would also allow the read; this is the stricter rule). The same intent of a change
 * the owner has, or has confirmed, is read, not sent again. A rejected one is not repeated. `state` is supplied by the
 * caller: nothing here obtains owner evidence about the original invocation, so this is the decision table the change
 * routes (T14) apply before they send anything, and the C1 backend has no change route of its own.
 */
export const decideChangeRetry = (
  original: ChangeIntent | undefined,
  state: ChangeState,
  retry: ChangeIntent,
): ChangeRetryDecision => {
  if (original === undefined) {
    return refuse('NO_ORIGINAL_INTENT');
  }
  if (retry.contextBinding !== original.contextBinding) {
    return refuse('OTHER_CONTEXT');
  }
  if (retry.idempotencyKey !== original.idempotencyKey) {
    return refuse('OTHER_KEY');
  }
  if (retry.contentDigest !== original.contentDigest) {
    return refuse('CHANGED_CONTENT');
  }
  return Match.value(state).pipe(
    Match.when('ALREADY_COMMITTED', (): ChangeRetryDecision => ({ action: 'READ_CURRENT_STATE' })),
    Match.when('CONFIRMED', (): ChangeRetryDecision => ({ action: 'READ_CURRENT_STATE' })),
    Match.when('REJECTED', () => refuse('ANSWERED_ALREADY')),
    Match.when('UNCONFIRMED', (): ChangeRetryDecision => ({
      action: 'REPEAT_UNCHANGED',
      idempotencyKey: original.idempotencyKey,
    })),
    Match.exhaustive,
  );
};
