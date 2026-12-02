import { Schema } from 'effect';

import { PreVerificationBindingRefSchema } from '@app/privacy-contracts/domain/pre-verification-binding-ref';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export { PreVerificationBindingRecordSchema as WithdrawPreVerificationBindingResultSchema } from '../domain/pre-verification-binding.ts';

/**
 * A Privacy decision that a bound pre-verification subject may no longer be processed (an objection, a restriction, an
 * erasure request, or a binding found invalid). `evidenceRef` is Privacy's own reference to the decision behind it, for
 * example its DSR case. The withdrawal is final for this binding: a later bind of the same account stays withdrawn.
 */
export const WithdrawPreVerificationBindingPayloadSchema = Schema.Struct({
  bindingRef: PreVerificationBindingRefSchema,
  evidenceRef: Ref,
});
export type WithdrawPreVerificationBindingPayload = typeof WithdrawPreVerificationBindingPayloadSchema.Type;
