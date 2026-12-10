import { GuestProjectionTupleSchema } from '@app/commerce-customer-context-contracts/guest-projection-basis';
import { Schema } from 'effect';

export const PROJECTION_WORK_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

const { languageTag, marketId, storefrontAppId } = GuestProjectionTupleSchema.fields;
export const ProjectionWorkTupleSchema = Schema.Struct({
  languageTag,
  marketId: marketId.check(Schema.makeFilter((value) => value.isWellFormed() || 'Expected well-formed Unicode')),
  storefrontAppId,
});

export const RequestSearchProjectionWorkPayloadSchema = Schema.Struct({
  kind: Schema.Literals(['ENROLL', 'REBUILD', 'RECONCILE', 'RECOVER', 'RETIRE']),
  ...ProjectionWorkTupleSchema.fields,
});
export type RequestSearchProjectionWorkPayload = typeof RequestSearchProjectionWorkPayloadSchema.Type;

/** The selling legal entity whose queue a request joins: the verified scope of the Action, a canonical UUID. */
export const ProjectionWorkSellerSchema = Schema.String.check(
  Schema.isUUID(),
  Schema.makeFilter((value) => value === value.toLowerCase()),
).pipe(Schema.brand('ProjectionWorkSeller'));

export const RequestSearchProjectionWorkResultSchema = Schema.Struct({
  requestId: Schema.String.check(
    Schema.isUUID(),
    Schema.makeFilter((value) => value === value.toLowerCase()),
  ).pipe(Schema.brand('ProjectionWorkRequestId')),
});
export type RequestSearchProjectionWorkResult = typeof RequestSearchProjectionWorkResultSchema.Type;
