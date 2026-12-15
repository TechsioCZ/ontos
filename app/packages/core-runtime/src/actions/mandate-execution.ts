import { Schema } from 'effect';

/** A mandate is only a lookup handle; possession never confers execution authority. */
export const MandateIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand<'MandateId'>('MandateId'),
  Schema.decodeTo(Schema.String),
);

/**
 * The whole body of an approved-command execution (P6, O63). The Action runs the command Core froze at
 * proposal time, so a transport carries the handle of the approval and never a payload: a request that
 * sends one is refused instead of having it silently dropped.
 */
export const ActionMandateExecutionPayloadSchema = Schema.Struct({ mandateId: MandateIdSchema }).annotate({
  parseOptions: { onExcessProperty: 'error' },
});
export type ActionMandateExecutionPayload = typeof ActionMandateExecutionPayloadSchema.Type;
