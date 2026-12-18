import {
  GatewayAuthenticationRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
  GatewayUnavailableProblemSchema,
} from '@app/shared-contracts';
import type { GatewayInternalProblemSchema } from '@app/shared-contracts';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { SymmyItemOutcomeSchema, SymmySourceRecordKeySchema } from '@app/shared-contracts/symmy';
import { SymmyInternalExecutionPlanSchema, SymmyStockRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { HttpApiSchema } from '@modern-js/bff-effect/effect-client';
import { Schema, SchemaTransformation } from 'effect';
import { HttpApiMiddleware } from 'effect/http-api';

import {
  SymmyEncodedSourceCodeSchema,
  SymmySelectedSourceCodeSchema,
} from '@app/symmy-integration/symmy-source-selector';

const SymmyInvalidProblemSchema = makeProblemDetailsSchema('SymmyInvalidProblem', 400);
const SymmyFixtureJobNotFoundProblemSchema = makeProblemDetailsSchema('SymmyFixtureJobNotFoundProblem', 404);
const SymmyFixtureIntentConflictProblemSchema = makeProblemDetailsSchema('SymmyFixtureIntentConflictProblem', 409);
const SymmyIdempotencyRequiredProblemSchema = makeProblemDetailsSchema('SymmyIdempotencyRequiredProblem', 428);
const SymmyUnsupportedProblemSchema = makeProblemDetailsSchema('SymmyUnsupportedProblem', 422, {
  reason: Schema.Literals([
    'projection_not_configured',
    'filter_not_supported',
    'owner_field_not_supported',
    'search_too_broad',
  ]),
});
export const SymmyUnavailableProblemSchema = makeRetryableProblemDetailsSchema('SymmyUnavailableProblem', 503);
const stockRowProblemFields = {
  itemKey: SymmyStockRowSchema.fields.itemKey,
  locationKey: SymmyStockRowSchema.fields.locationKey,
};
export const SymmyStockInputProblemSchema = makeProblemDetailsSchema('SymmyStockInputProblem', 422, {
  ...stockRowProblemFields,
  reason: Schema.Literals(['LOCATION_NOT_ENROLLED', 'STOCK_ITEM_RETIRED', 'UNIT_NOT_ENROLLED']),
});
export const SymmyStockDependencyNotReadyProblemSchema = makeRetryableProblemDetailsSchema(
  'SymmyStockDependencyNotReadyProblem',
  503,
  { ...stockRowProblemFields, reason: Schema.Literals(['ITEM_NOT_PROVISIONED', 'POSITION_NOT_FOUND']) },
);
export const SymmyStockSourceUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'SymmyStockSourceUnavailableProblem',
  503,
  {
    ...stockRowProblemFields,
    reason: Schema.Literals([
      'POLICY_NOT_FOUND',
      'LOCATION_NOT_ALLOWED',
      'ITEM_CORRELATION_AMBIGUOUS',
      'OWNER_RESOLUTION_MISMATCH',
      'TENANT_SCOPE_MISMATCH',
      'OWNER_UNAVAILABLE',
    ]),
  },
);
export const SymmyMethodNotAllowedProblemSchema = makeProblemDetailsSchema('SymmyMethodNotAllowedProblem', 405);
/**
 * The two write outcomes after which the caller must not send a different command. Neither is retryable, and neither
 * names the owner invocation: the caller's own Idempotency-Key and body stay the identity of the original request.
 */
export const SymmyCommitUnresolvedProblemSchema = makeProblemDetailsSchema('SymmyCommitUnresolvedProblem', 503, {
  // An opaque id the Shell logs with the admission it sent. It names no owner invocation; absent only where none exists.
  correlationId: Schema.optionalKey(Schema.String),
  resolution: Schema.Literal('RESOLVE_COMMIT'),
  retryCommand: Schema.Literal(false),
});
/** A write that an approval, not a permission, stands in front of. Nothing was committed. */
const SymmyApprovalRequiredProblemSchema = makeProblemDetailsSchema('SymmyApprovalRequiredProblem', 403);
const SymmyAlreadyCommittedProblemSchema = makeProblemDetailsSchema('SymmyAlreadyCommittedProblem', 409, {
  // An opaque id the Shell logs with the admission it sent. It names no owner invocation; absent only where none exists.
  correlationId: Schema.optionalKey(Schema.String),
  resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
  retryCommand: Schema.Literal(false),
});

export const symmyInvalidProblem = SymmyInvalidProblemSchema.make({
  detail: 'The integration request does not match the declared internal fixture contract.',
  status: SymmyInvalidProblemSchema.fields.status.literal,
  title: 'Invalid integration request',
  type: 'https://ontos.dev/problems/symmy-invalid',
});

export class SymmySchemaError extends HttpApiMiddleware.Service<SymmySchemaError>()(
  '@app/shell-super-app/api/symmy/contract/SymmySchemaError',
  { error: SymmyInvalidProblemSchema },
) {}

export const symmyUnavailableProblem = SymmyUnavailableProblemSchema.make({
  detail: 'The requested integration operation is unavailable.',
  retryable: true,
  status: SymmyUnavailableProblemSchema.fields.status.literal,
  title: 'Integration unavailable',
  type: 'https://ontos.dev/problems/symmy-unavailable',
});

export const symmyCommitUnresolvedProblem = SymmyCommitUnresolvedProblemSchema.make({
  detail:
    'The request may already be committed. Do not send a different or changed command under its Idempotency-Key. Resend the same request with the same Idempotency-Key and body: it is answered from the original and is never applied twice. If it stays unresolved, give the correlationId to an operator.',
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: SymmyCommitUnresolvedProblemSchema.fields.status.literal,
  title: 'Integration commit unresolved',
  type: 'https://ontos.dev/problems/symmy-commit-unresolved',
});

export const symmyAlreadyCommittedProblem = SymmyAlreadyCommittedProblemSchema.make({
  detail: 'The request is already committed. Do not send the command again; refresh governed reads.',
  resolution: 'REFRESH_GOVERNED_READS',
  retryCommand: false,
  status: SymmyAlreadyCommittedProblemSchema.fields.status.literal,
  title: 'Integration request already committed',
  type: 'https://ontos.dev/problems/symmy-already-committed',
});

/**
 * A refusal of a write that carries an Idempotency-Key. This call wrote nothing, but the refusal cannot say whether an
 * earlier call under the same key committed before the route or authority ended.
 */
export const symmyWriteRefusedProblem = GatewayForbiddenProblemSchema.make({
  detail:
    'The current principal cannot use this integration operation. This call wrote nothing, but an earlier call with the same Idempotency-Key may already have been committed. Once access is restored, resend the same request with the same Idempotency-Key and body to learn its outcome.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

/** The answer that tells a caller which call to quote: only the unresolved and committed answers carry it. */
export const withSymmyCorrelation =
  (callReference: string) =>
  <Problem extends object>(problem: Problem) => {
    if (Schema.is(SymmyCommitUnresolvedProblemSchema)(problem)) {
      return SymmyCommitUnresolvedProblemSchema.make({ ...problem, correlationId: callReference });
    }
    if (Schema.is(SymmyAlreadyCommittedProblemSchema)(problem)) {
      return SymmyAlreadyCommittedProblemSchema.make({ ...problem, correlationId: callReference });
    }
    return problem;
  };

export const symmyApprovalRequiredProblem = SymmyApprovalRequiredProblemSchema.make({
  detail: 'This integration operation needs an approval before it can run. Nothing was committed.',
  status: SymmyApprovalRequiredProblemSchema.fields.status.literal,
  title: 'Integration approval required',
  type: 'https://ontos.dev/problems/symmy-approval-required',
});

export const symmyMethodNotAllowedProblem = SymmyMethodNotAllowedProblemSchema.make({
  detail: 'This integration path does not support the requested method.',
  status: SymmyMethodNotAllowedProblemSchema.fields.status.literal,
  title: 'Integration method not allowed',
  type: 'https://ontos.dev/problems/symmy-method-not-allowed',
});

export const symmyFixtureJobNotFoundProblem = SymmyFixtureJobNotFoundProblemSchema.make({
  detail: 'The requested integration job was not found.',
  status: SymmyFixtureJobNotFoundProblemSchema.fields.status.literal,
  title: 'Integration job not found',
  type: 'https://ontos.dev/problems/symmy-job-not-found',
});

export const symmyFixtureIntentConflictProblem = SymmyFixtureIntentConflictProblemSchema.make({
  detail: 'The integration idempotency key is already bound to a different request.',
  status: SymmyFixtureIntentConflictProblemSchema.fields.status.literal,
  title: 'Integration request conflict',
  type: 'https://ontos.dev/problems/symmy-intent-conflict',
});

export const symmyIdempotencyRequiredProblem = SymmyIdempotencyRequiredProblemSchema.make({
  detail: 'An idempotency key is required for an internal integration write.',
  status: SymmyIdempotencyRequiredProblemSchema.fields.status.literal,
  title: 'Integration idempotency key required',
  type: 'https://ontos.dev/problems/symmy-idempotency-required',
});

export const symmyUnsupportedProblem = (reason: typeof SymmyUnsupportedProblemSchema.Type.reason) =>
  SymmyUnsupportedProblemSchema.make({
    detail: 'The requested field or projection has no configured native owner mapping.',
    reason,
    status: SymmyUnsupportedProblemSchema.fields.status.literal,
    title: 'Unsupported integration projection',
    type: 'https://ontos.dev/problems/symmy-unsupported',
  });

export const ingressProblems = [
  GatewayAuthenticationRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
  GatewayUnavailableProblemSchema,
  SymmyUnavailableProblemSchema,
  SymmyStockInputProblemSchema,
  SymmyStockDependencyNotReadyProblemSchema,
  SymmyStockSourceUnavailableProblemSchema,
  SymmyInvalidProblemSchema,
  SymmyUnsupportedProblemSchema,
];
export type SymmyIngressProblem = (typeof ingressProblems)[number]['Type'] | typeof GatewayInternalProblemSchema.Type;

export const SymmyClientIdempotencyKeySchema = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,200}$/u)).pipe(
  Schema.brand('SymmyClientIdempotencyKey'),
);
const query = Schema.Struct({}).check(Schema.isMaxProperties(0));
/** Paging fields shared by every read route, so each route's own query schema pages the same way. */
export const symmyReadLimitSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 100, minimum: 1 }),
);
export const symmyReadOffsetSchema = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
export const SymmyInternalReadQuerySchema = Schema.Struct({
  afterRecordId: Schema.optionalKey(Schema.toEncoded(SymmySourceRecordKeySchema.fields.sourceRecordId)),
  code: Schema.optionalKey(
    Schema.Union([
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
      Schema.toEncoded(SymmyEncodedSourceCodeSchema),
    ]),
  ),
  contractVersion: Schema.optionalKey(Schema.Literal('INTERNAL_C14')),
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  priceLimit: Schema.optionalKey(symmyReadLimitSchema),
  priceOffset: Schema.optionalKey(symmyReadOffsetSchema),
  sourceRecordId: Schema.optionalKey(Schema.toEncoded(SymmySourceRecordKeySchema.fields.sourceRecordId)),
});
/** The public `GET /price-lists` query. Neither `code` nor `contractVersion` is a parameter. */
export const SymmyPriceListsReadQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  priceLimit: Schema.optionalKey(symmyReadLimitSchema),
  priceOffset: Schema.optionalKey(symmyReadOffsetSchema),
});
/** The public `GET /admin/orders` query: paging and the start of an incremental pull. */
export const SymmyOrdersReadQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  updatedFrom: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
/** A comma-separated `fields` list decoded to its names; one name outside the route's own list gives 400. */
const symmyFieldsQuerySchema = (maxLength: number, isName: (name: string) => boolean, description: string) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength)).pipe(
    Schema.decodeTo(
      Schema.Array(Schema.String),
      SchemaTransformation.transform<readonly string[], string>({
        decode: (value) => value.split(','),
        encode: (names) => names.join(','),
      }),
    ),
    Schema.check(Schema.makeFilter((names: readonly string[]) => names.every(isName), { description })),
  );
const SymmyRegionFieldNameSchema = Schema.Literals([
  'countryCodes',
  'currencyCode',
  'id',
  'marketCode',
  'marketId',
  'sourceRecordId',
]);
export type SymmyRegionFieldName = typeof SymmyRegionFieldNameSchema.Type;
export const isSymmyRegionFieldName = Schema.is(SymmyRegionFieldNameSchema);
/** The public `GET /admin/regions` query. `contractVersion` is never a parameter: the route sets it. */
export const SymmyRegionsReadQuerySchema = Schema.Struct({
  fields: Schema.optionalKey(
    symmyFieldsQuerySchema(200, isSymmyRegionFieldName, 'A comma-separated list of region field names.'),
  ),
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  q: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
/** The selectable item paths of `GET /admin/products`. `id` is always returned and is not selectable. */
const SymmyProductFieldNameSchema = Schema.Literals([
  'product',
  'product.catalogReady',
  'product.createdAt',
  'product.description',
  'product.lifecycle',
  'product.name',
  'product.productId',
  'product.revision',
  'product.updatedAt',
  'product.variants',
  'sourceRecordId',
  'variantSources',
]);
export type SymmyProductFieldName = typeof SymmyProductFieldNameSchema.Type;
export const isSymmyProductFieldName = Schema.is(SymmyProductFieldNameSchema);
/** The public `GET /admin/products` query: paging, `q` and `fields` only. No cursor, `code` or `contractVersion`. */
export const SymmyProductsReadQuerySchema = Schema.Struct({
  fields: Schema.optionalKey(
    symmyFieldsQuerySchema(500, isSymmyProductFieldName, 'A comma-separated list of product field paths.'),
  ),
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  q: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
/** The selectable item parts of `GET /admin/customers`. The first four are always returned. */
const SymmyCustomerFieldNameSchema = Schema.Literals([
  'businessName',
  'ico',
  'id',
  'party',
  'partyId',
  'profile',
  'sourceRecordId',
]);
export type SymmyCustomerFieldName = typeof SymmyCustomerFieldNameSchema.Type;
export const isSymmyCustomerFieldName = Schema.is(SymmyCustomerFieldNameSchema);
/** The public `GET /admin/customers` query: paging, `q` and `fields` only. No cursor, `code` or `contractVersion`. */
export const SymmyCustomersReadQuerySchema = Schema.Struct({
  fields: Schema.optionalKey(
    symmyFieldsQuerySchema(200, isSymmyCustomerFieldName, 'A comma-separated list of customer part names.'),
  ),
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  q: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
});
export const SymmyFixtureIdSchema = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/u)).pipe(
  Schema.brand('SymmyFixtureId'),
);
export const SymmyInternalPlanPayloadSchema = Schema.Struct({
  contractVersion: Schema.Literal('INTERNAL_C14'),
  plan: SymmyInternalExecutionPlanSchema,
});
export const SymmyFixtureSubmitPayloadSchema = Schema.Struct({ fixtureId: SymmyFixtureIdSchema });
export const SymmyInternalWritePayloadSchema = Schema.Union([
  SymmyFixtureSubmitPayloadSchema,
  SymmyInternalPlanPayloadSchema,
]);
export const symmyCodeParams = Schema.Struct({
  code: SymmySelectedSourceCodeSchema,
});
export const SymmyFixtureJobIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyJobId'));
const jobParams = Schema.Struct({ id: SymmyFixtureJobIdSchema });

const fixtureItemResult = Schema.Struct({
  ...SymmyItemOutcomeSchema.fields,
  outcome: Schema.Literals(['accepted', 'partial', 'not_accepted', 'indeterminate']),
});
const fixtureItems = Schema.NonEmptyArray(fixtureItemResult);
export const SymmyFixtureReadSchema = Schema.Struct({ references: Schema.Array(Schema.String.check(Schema.isUUID())) });
export const SymmyFixtureItemResultsSchema = Schema.Struct({ items: fixtureItems });
export const SymmyFixtureAdmissionSchema = Schema.Struct({
  jobId: SymmyFixtureJobIdSchema,
  status: Schema.Literal('queued'),
});
export const SymmyFixtureJobStatusSchema = Schema.Union([
  Schema.Struct({
    items: Schema.optionalKey(Schema.Array(fixtureItemResult)),
    jobId: SymmyFixtureJobIdSchema,
    status: Schema.Literals(['queued', 'running', 'blocked']),
  }),
  Schema.Struct({
    items: fixtureItems,
    jobId: SymmyFixtureJobIdSchema,
    status: Schema.Literals(['completed_all', 'completed_partial', 'completed_none', 'indeterminate']),
  }),
]);

const base = { error: ingressProblems, query };
const writeProblems = [
  ...ingressProblems,
  SymmyFixtureIntentConflictProblemSchema,
  SymmyCommitUnresolvedProblemSchema,
  SymmyAlreadyCommittedProblemSchema,
  SymmyApprovalRequiredProblemSchema,
];
export const symmyReadOptions = { ...base, query: SymmyInternalReadQuerySchema, success: SymmyFixtureReadSchema };
export const symmyWriteOptions = {
  ...base,
  error: [...writeProblems, SymmyIdempotencyRequiredProblemSchema],
  headers: Schema.Struct({ 'idempotency-key': Schema.optionalKey(SymmyClientIdempotencyKeySchema) }),
};
export const symmySubmitOptions = {
  ...base,
  error: writeProblems,
  headers: Schema.Struct({ 'idempotency-key': SymmyClientIdempotencyKeySchema }),
  payload: SymmyInternalWritePayloadSchema,
  success: SymmyFixtureAdmissionSchema.pipe(HttpApiSchema.status(202)),
};

export const symmyFixtureSubmitOptions = {
  ...symmySubmitOptions,
  payload: SymmyFixtureSubmitPayloadSchema,
};

export const symmyJobOptions = {
  ...base,
  error: [...ingressProblems, SymmyFixtureJobNotFoundProblemSchema],
  params: jobParams,
  success: SymmyFixtureJobStatusSchema,
};
