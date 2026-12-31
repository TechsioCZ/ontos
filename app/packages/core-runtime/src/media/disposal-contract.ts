import { Schema } from 'effect';

import { MediaAssetRefSchema } from '../resources/media-asset.ts';

/*
 * The disposal of one Media Asset's content (ADR-0042, #1558): the Privacy decision a caller executes and what Core
 * Media can truthfully say about its effect. Every reference names a record kept elsewhere; Core Media stores it and
 * does not verify it, and none of them is free text about a person. This file is browser-safe schemas and data only.
 */

/** What replaces the presentation name of a disposed asset: the column is required and must say nothing. */
export const MEDIA_ERASED_DISPLAY_FILENAME = 'erased';

export const MediaDisposalStatusSchema = Schema.Literals([
  /** Accepted: the content is withheld, and no erasure outcome is recorded yet. */
  'requested',
  /** Read-back found nothing and there is no unresolved image stage. */
  'succeeded',
  'partial',
  /** Object Lock or a provider refusal. */
  'blocked',
  'technical_failed',
  'indeterminate',
]);
export type MediaDisposalStatus = typeof MediaDisposalStatusSchema.Type;

/** An empty provider observation cannot prove a previously admitted PUT will not complete later. */
export const disposalStatusAfterStage = <Status extends string | undefined>(status: Status, pending: boolean) =>
  pending && status === 'succeeded' ? ('indeterminate' as const) : status;

const reference = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(500));

const MediaDisposalBlockerSchema = Schema.Struct({
  blockerRef: reference,
  kind: Schema.Literals(['LEGAL_HOLD', 'RETENTION_OBLIGATION']),
});

export const MediaDisposalDecisionSchema = Schema.Struct({
  /** Who assessed what stands against the deletion, and everything they found. Any blocker refuses the request. */
  blockerAssessment: Schema.Struct({
    assessedByRef: reference,
    blockers: Schema.Array(MediaDisposalBlockerSchema),
  }),
  decisionRef: reference,
  decisionRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  disposition: Schema.Literal('DELETE'),
});
export type MediaDisposalDecision = typeof MediaDisposalDecisionSchema.Type;

/** What a disposal did. Backups and copies are not Core Media's to erase, and every outcome says so. */
export const MediaDisposalOutcomeSchema = Schema.Struct({
  copies: Schema.Literal('not_covered'),
  status: MediaDisposalStatusSchema,
});
export type MediaDisposalOutcome = typeof MediaDisposalOutcomeSchema.Type;

export const RequestAssetDisposalPayloadSchema = Schema.Struct({
  decision: MediaDisposalDecisionSchema,
  mediaAssetRef: MediaAssetRefSchema,
});
export type RequestAssetDisposalPayload = typeof RequestAssetDisposalPayloadSchema.Type;

export const RequestAssetDisposalResultSchema = Schema.Struct({
  ...MediaDisposalOutcomeSchema.fields,
  mediaAssetRef: MediaAssetRefSchema,
});
export type RequestAssetDisposalResult = typeof RequestAssetDisposalResultSchema.Type;

/** The JSON body of the Shell disposal route: the asset is the path's, the tenant the authenticated caller's. */
export const MediaDisposalRequestBodySchema = Schema.Struct({ decision: MediaDisposalDecisionSchema });
export type MediaDisposalRequestBody = typeof MediaDisposalRequestBodySchema.Type;

/*
 * The public shapes of the outcome Action. The status is never in the payload: only the composing host can hand it
 * over, as a request-scoped service produced by the erasure.
 */
export const RecordAssetDisposalOutcomePayloadSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });
export type RecordAssetDisposalOutcomePayload = typeof RecordAssetDisposalOutcomePayloadSchema.Type;

/** Where the disposal stands, and the identity of the provider the row says holds the content. */
export const RecordAssetDisposalOutcomeResultSchema = Schema.Struct({
  ...RequestAssetDisposalResultSchema.fields,
  /** Locked admission evidence for the host, never a request parameter. Absence proves nothing for an image. */
  imageStagePending: Schema.optionalKey(Schema.Boolean),
  storageProvider: Schema.String,
});
export type RecordAssetDisposalOutcomeResult = typeof RecordAssetDisposalOutcomeResultSchema.Type;
