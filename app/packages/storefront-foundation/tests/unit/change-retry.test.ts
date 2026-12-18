import { ChangeIntentSchema, decideChangeRetry, IdempotencyKeySchema } from '@app/storefront-foundation/bff';
import type { ChangeIntent, ChangeState } from '@app/storefront-foundation/bff';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const intent = (overrides: Partial<typeof ChangeIntentSchema.Encoded> = {}): ChangeIntent =>
  Schema.decodeUnknownSync(ChangeIntentSchema)({
    contentDigest: 'digest-1',
    contextBinding: 'principal-1|application-1',
    idempotencyKey: 'key-1',
    ...overrides,
  });

it('repeats an unconfirmed change only unchanged, under its original key and in its original context', () => {
  expect(decideChangeRetry(intent(), 'UNCONFIRMED', intent())).toEqual({
    action: 'REPEAT_UNCHANGED',
    idempotencyKey: 'key-1',
  });
});

const DIFFERENT = [
  { reason: 'OTHER_KEY', retry: { idempotencyKey: 'key-2' } },
  { reason: 'CHANGED_CONTENT', retry: { contentDigest: 'digest-2' } },
  { reason: 'OTHER_CONTEXT', retry: { contextBinding: 'principal-2|application-1' } },
] as const;
const STATES = ['ALREADY_COMMITTED', 'CONFIRMED', 'REJECTED', 'UNCONFIRMED'] as const satisfies readonly ChangeState[];

it.each(DIFFERENT)(
  'refuses a retry under another key, content or context in every state: $reason',
  ({ reason, retry }) => {
    for (const state of STATES) {
      expect(decideChangeRetry(intent(), state, intent(retry))).toEqual({ action: 'REFUSE', reason });
    }
  },
);

it('reads the current state, and sends nothing, for the same intent of a change the owner has or has confirmed', () => {
  for (const state of ['ALREADY_COMMITTED', 'CONFIRMED'] as const satisfies readonly ChangeState[]) {
    expect(decideChangeRetry(intent(), state, intent())).toEqual({ action: 'READ_CURRENT_STATE' });
  }
});

it('does not repeat a change the owner rejected, nor one it has no original intent for', () => {
  expect(decideChangeRetry(intent(), 'REJECTED', intent())).toEqual({ action: 'REFUSE', reason: 'ANSWERED_ALREADY' });
  expect(decideChangeRetry(undefined, 'UNCONFIRMED', intent())).toEqual({
    action: 'REFUSE',
    reason: 'NO_ORIGINAL_INTENT',
  });
});

it('accepts only a key of 1 to 200 characters without a control character', () => {
  const is = Schema.is(IdempotencyKeySchema);
  expect(is('a')).toBe(true);
  expect(is('a'.repeat(200))).toBe(true);
  expect(is('')).toBe(false);
  expect(is('a'.repeat(201))).toBe(false);
  expect(is('line\nbreak')).toBe(false);
  expect(is(`del${String.fromCodePoint(0x7f)}`)).toBe(false);
});
