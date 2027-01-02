import { CustomerProfileExportPageRequestSchema } from '@app/commerce-customer-context/api/customer-profile-export-page';
import {
  GatewayAuthenticationRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
  GatewayUnavailableProblemSchema,
} from '@app/shared-contracts';
import type { GatewayInternalProblemSchema } from '@app/shared-contracts';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import {
  SymmyAdmissionRefusalSchema,
  SymmyAdmissionUnavailableRefusalSchema,
  SymmyItemOutcomeSchema,
  SymmySourceRecordKeySchema,
  SymmyStockInputRefusalSchema,
} from '@app/shared-contracts/symmy';
import type { SymmyAdmissionRefusal } from '@app/shared-contracts/symmy';
import { SymmyJobCursorSchema } from '@app/symmy-integration/api/symmy-job-status';
import { isSymmyAdmissionUnitKey } from '@app/symmy-integration/symmy-admission-units';
import { SymmyInternalExecutionPlanSchema, SymmyStockRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { HttpApiSchema } from '@modern-js/bff-effect/effect-client';
import { Schema, SchemaTransformation } from 'effect';
import { HttpApiMiddleware } from 'effect/http-api';
import { SymmyCustomerExportResponseSchema } from './customer-export-public-contract.ts';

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
export const SymmyUnavailableProblemSchema = makeRetryableProblemDetailsSchema('SymmyUnavailableProblem', 503, {
  /** Present only when an operator must make an authority current; any other unavailability names none. */
  reason: Schema.optionalKey(SymmyAdmissionUnavailableRefusalSchema),
});
/** An admission a route refused, with the gate that refused it as a fixed code. */
export const SymmyRouteDeniedProblemSchema = makeProblemDetailsSchema('SymmyRouteDeniedProblem', 403, {
  reason: SymmyAdmissionRefusalSchema,
});
/** The customer export nobody enabled for the calling account. The code says no more than that. */
export const SymmyCustomerExportNotEnabledProblemSchema = makeProblemDetailsSchema(
  'SymmyCustomerExportNotEnabledProblem',
  403,
  { reason: Schema.Literal('customer_export_not_enabled') },
);
const stockRowProblemFields = {
  itemKey: SymmyStockRowSchema.fields.itemKey,
  locationKey: SymmyStockRowSchema.fields.locationKey,
};
export const SymmyStockInputProblemSchema = makeProblemDetailsSchema('SymmyStockInputProblem', 422, {
  ...stockRowProblemFields,
  reason: SymmyStockInputRefusalSchema,
});
/** What is wrong with the source of a whole stock request. A problem of one row is that row's own outcome. */
export const SymmyStockSourceUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'SymmyStockSourceUnavailableProblem',
  503,
  {
    ...stockRowProblemFields,
    reason: Schema.Literals([
      'POLICY_NOT_FOUND',
      'OWNER_RESOLUTION_MISMATCH',
      'TENANT_SCOPE_MISMATCH',
      'OWNER_UNAVAILABLE',
    ]),
  },
);
export const SymmyMethodNotAllowedProblemSchema = makeProblemDetailsSchema('SymmyMethodNotAllowedProblem', 405);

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

/** The authority-bound unavailability an operator can make current, with its code. */
export const symmyAuthorityUnavailableProblem = (reason: typeof SymmyAdmissionUnavailableRefusalSchema.Type) =>
  SymmyUnavailableProblemSchema.make({
    detail: 'No current Privacy authorization of the route covers this customer data.',
    reason,
    retryable: true,
    status: SymmyUnavailableProblemSchema.fields.status.literal,
    title: 'Integration authority not current',
    type: 'https://ontos.dev/problems/symmy-unavailable',
  });

/**
 * Every route that admits a job (customers, group customers, products, price lists, price list prices and the fixture
 * routes) answers a refused admission with this 403. It keeps the `status`, `title` and `detail` of the generic gateway refusal integrators already
 * read and only adds the gate as the fixed code `reason` (and its own `type`).
 */
export const symmyRouteDeniedProblem = (reason: SymmyAdmissionRefusal) =>
  SymmyRouteDeniedProblemSchema.make({
    detail: 'The current principal cannot use this integration operation.',
    reason,
    status: SymmyRouteDeniedProblemSchema.fields.status.literal,
    title: 'Gateway context forbidden',
    type: 'https://ontos.dev/problems/symmy-route-denied',
  });

/** An owner refused the export for want of a current authority: an operator has to enable it, a retry never does. */
export const symmyCustomerExportNotEnabledProblem = SymmyCustomerExportNotEnabledProblemSchema.make({
  detail: 'The customer export is not enabled for this account. An operator must enable it; a retry does not help.',
  reason: 'customer_export_not_enabled',
  status: SymmyCustomerExportNotEnabledProblemSchema.fields.status.literal,
  title: 'Customer export not enabled',
  type: 'https://ontos.dev/problems/symmy-customer-export-not-enabled',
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
  SymmyRouteDeniedProblemSchema,
  SymmyCustomerExportNotEnabledProblemSchema,
  SymmyUnavailableProblemSchema,
  SymmyStockInputProblemSchema,
  SymmyStockSourceUnavailableProblemSchema,
  SymmyInvalidProblemSchema,
  SymmyUnsupportedProblemSchema,
];
export type SymmyIngressProblem = (typeof ingressProblems)[number]['Type'] | typeof GatewayInternalProblemSchema.Type;

export const SymmyClientIdempotencyKeySchema = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,200}$/u)).pipe(
  Schema.brand('SymmyClientIdempotencyKey'),
);
/** The key a caller may send with a write: any but one of the shape OntOS names the units of a cut request by. */
const symmyCallerIdempotencyKeySchema = SymmyClientIdempotencyKeySchema.check(
  Schema.makeFilter((key) => !isSymmyAdmissionUnitKey(key) || 'This key has the shape of a key OntOS derives'),
);
const query = Schema.Struct({}).check(Schema.isMaxProperties(0));
/** Paging fields shared by every read route, so each route's own query schema pages the same way. */
export const symmyReadLimitSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 100, minimum: 1 }),
);
export const symmyReadOffsetSchema = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
export const SymmyInternalReadQuerySchema = Schema.Struct({
  afterRecordId: SymmySourceRecordKeySchema.fields.sourceRecordId.pipe(Schema.toEncoded, Schema.optionalKey),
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
  sourceRecordId: SymmySourceRecordKeySchema.fields.sourceRecordId.pipe(Schema.toEncoded, Schema.optionalKey),
});
/** The public `GET /price-lists` query. Neither `code` nor `contractVersion` is a parameter. */
export const SymmyPriceListsReadQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  priceLimit: Schema.optionalKey(symmyReadLimitSchema),
  priceOffset: Schema.optionalKey(symmyReadOffsetSchema),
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
  'marketRef',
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
  'product.productRef',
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
/** Company-scoped profile export; the owner defines its paging and search bounds. */
export const SymmyCustomerExportReadQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(symmyReadLimitSchema),
  offset: Schema.optionalKey(symmyReadOffsetSchema),
  q: CustomerProfileExportPageRequestSchema.fields.q,
});
/** The selectable item parts of `GET /admin/customers`. The first four are always returned. */
const SymmyCustomerFieldNameSchema = Schema.Literals([
  'addresses',
  'businessName',
  'ico',
  'id',
  'party',
  'partyRef',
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
  outcome: Schema.Literals(['accepted', 'partial', 'not_accepted']),
});
const fixtureItems = Schema.NonEmptyArray(fixtureItemResult);
export const SymmyFixtureReadSchema = Schema.Struct({ references: Schema.Array(Schema.String.check(Schema.isUUID())) });
export const SymmyFixtureItemResultsSchema = Schema.Struct({ items: fixtureItems });
export const SymmyFixtureAdmissionSchema = Schema.Struct({
  jobId: SymmyFixtureJobIdSchema,
  status: Schema.Literal('queued'),
});
/** Present when the items are one page and more follow: the `cursor` of the read that answers the next page. */
const nextCursor = Schema.optionalKey(SymmyJobCursorSchema);
export const SymmyFixtureJobStatusSchema = Schema.Union([
  Schema.Struct({
    items: fixtureItemResult.pipe(Schema.Array, Schema.optionalKey),
    jobId: SymmyFixtureJobIdSchema,
    status: Schema.Literals(['queued', 'running']),
  }),
  Schema.Struct({
    items: fixtureItemResult.pipe(Schema.Array, Schema.optionalKey),
    jobId: SymmyFixtureJobIdSchema,
    nextCursor,
    status: Schema.Literal('blocked'),
  }),
  Schema.Struct({
    items: fixtureItems,
    jobId: SymmyFixtureJobIdSchema,
    nextCursor,
    status: Schema.Literals(['completed_all', 'completed_partial', 'completed_none', 'indeterminate']),
  }),
]);

const base = { error: ingressProblems, query };
export const symmyReadOptions = { ...base, query: SymmyInternalReadQuerySchema, success: SymmyFixtureReadSchema };
export const symmyCustomerExportReadOptions = {
  ...symmyReadOptions,
  query: SymmyCustomerExportReadQuerySchema,
  success: SymmyCustomerExportResponseSchema,
};
export const symmyWriteOptions = {
  ...base,
  error: [...ingressProblems, SymmyIdempotencyRequiredProblemSchema, SymmyFixtureIntentConflictProblemSchema],
  headers: Schema.Struct({ 'idempotency-key': Schema.optionalKey(symmyCallerIdempotencyKeySchema) }),
};
export const symmySubmitOptions = {
  ...base,
  error: [...ingressProblems, SymmyFixtureIntentConflictProblemSchema],
  headers: Schema.Struct({ 'idempotency-key': symmyCallerIdempotencyKeySchema }),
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
  query: Schema.Struct({ cursor: Schema.optionalKey(SymmyJobCursorSchema) }),
  success: SymmyFixtureJobStatusSchema,
};
