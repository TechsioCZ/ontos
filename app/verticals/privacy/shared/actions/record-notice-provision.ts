import { Schema } from 'effect';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const RecordNoticeProvisionPayloadSchema = Schema.Struct({
  actionRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  anonymousContextRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  businessInteractionRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  channel: Ref,
  channelProof: Schema.optional(Schema.Never),
  claimRef: Ref,
  controllerRef: Ref,
  evidenceRef: Schema.optional(Schema.Never),
  failureReason: Schema.optional(Schema.Never),
  noticeVersionRef: Ref,
  outcome: Schema.optional(Schema.Never),
  privacySubjectRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  processingPurposeRef: Ref,
  processingScopeRef: Ref,
  providedLanguage: Ref,
  provisionedAt: Schema.optional(Schema.Never),
  recordedAt: Schema.optional(Schema.Never),
  supersedesProvisionRef: Schema.optional(Schema.Never),
});
export type RecordNoticeProvisionPayload = typeof RecordNoticeProvisionPayloadSchema.Type;
export { PrivacyNoticeProvisionSchema as RecordNoticeProvisionResultSchema } from '../domain/privacy-notice-provision.ts';
