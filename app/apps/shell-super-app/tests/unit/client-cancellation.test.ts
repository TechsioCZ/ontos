import { Cause } from 'effect';
import { expect, it } from 'effect-rstest';

import { isClientCancellation } from '../../api/client-cancellation.ts';

const interruptedOnly = Cause.interrupt(1);
const failure = Cause.fail(new Error('owner unavailable'));
const defect = Cause.die(new Error('unexpected'));

it('treats an interruption-only cause as a client cancellation', () => {
  expect(isClientCancellation(interruptedOnly)).toBe(true);
});

it('keeps a failure cause on the error path', () => {
  expect(isClientCancellation(failure)).toBe(false);
  expect(isClientCancellation(defect)).toBe(false);
});

it('keeps a mixed failure and interruption on the error path', () => {
  expect(isClientCancellation(Cause.combine(failure, interruptedOnly))).toBe(false);
  expect(isClientCancellation(Cause.combine(defect, interruptedOnly))).toBe(false);
});

it('does not treat an empty cause as a cancellation', () => {
  expect(isClientCancellation(Cause.empty)).toBe(false);
});
