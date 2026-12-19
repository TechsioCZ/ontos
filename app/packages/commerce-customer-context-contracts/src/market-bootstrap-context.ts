/**
 * The consumer view of `commerce.customer-context.api.market-bootstrap-resolution`: the part of the owner's request
 * and answer a channel consumer may send and read. Policy evidence, revisions, completeness and owner reasons stay
 * with the owner. The owner asserts that its own schemas conform to these.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

// Branded identifiers, published as the plain strings the consumer view is read and written with.
const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));
const legalEntityId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')));
const storefrontAppId = Schema.toEncoded(
  Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)).pipe(
    Schema.brand('AppId'),
  ),
);
const channel = Schema.Literals(['B2C', 'B2B']);

const marketRef = Schema.Struct({
  moduleId: Schema.Literal('commerce.market-catalog'),
  resourceId,
  resourceType: Schema.Literal('commerce.market-catalog.market'),
  tenantId,
});
const sellingLegalEntityRef = Schema.Struct({
  moduleId: Schema.Literal('core.identity'),
  resourceId: legalEntityId,
  resourceType: Schema.Literal('core.identity.legal-entity'),
  tenantId,
});

export const MarketBootstrapContextRequestSchema = Schema.Struct({
  channel,
  explicitSelection: Schema.optionalKey(Schema.Struct({ marketRef, sellingLegalEntityRef })),
  sellingLegalEntityRestriction: Schema.optionalKey(sellingLegalEntityRef),
  storefrontRef: Schema.Struct({ appId: storefrontAppId, tenantId }),
});
export type MarketBootstrapContextRequest = typeof MarketBootstrapContextRequestSchema.Type;

export const MarketBootstrapTupleSchema = Schema.Struct({
  channel,
  marketRef: Schema.Struct({ resourceId }),
  sellingLegalEntityRef: Schema.Struct({ resourceId }),
});
export type MarketBootstrapTuple = typeof MarketBootstrapTupleSchema.Type;

/** The Market of an eligible tuple as the Market Catalog's definition revision states it. */
export const MarketBootstrapMarketSchema = Schema.Struct({
  lifecycle: Schema.Literals(['ACTIVE', 'SUSPENDED', 'RETIRED']),
  marketCode: Schema.String,
  marketRef: Schema.Struct({ resourceId }),
  /** The primary locale first. */
  supportedLocales: Schema.Array(Schema.String),
  validity: Schema.Struct({ from: Schema.String, until: Schema.optionalKey(Schema.String) }),
});
export type MarketBootstrapMarket = typeof MarketBootstrapMarketSchema.Type;

const eligibleMarketResponse = Schema.Union([
  Schema.Struct({
    markets: MarketBootstrapMarketSchema.pipe(Schema.Array, Schema.optionalKey),
    outcome: Schema.Literal('ELIGIBLE_MARKET_TUPLES'),
    tuples: Schema.Array(MarketBootstrapTupleSchema),
  }),
  Schema.Struct({ outcome: Schema.Literal('MARKET_ELIGIBILITY_UNAVAILABLE') }),
]);

const marketResolution = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal('MARKET_RESOLVED'),
    selectedTuple: MarketBootstrapTupleSchema,
    selectionSource: Schema.Literals(['EXPLICIT', 'BOOTSTRAP_DEFAULT', 'SOLE_ELIGIBLE']),
  }),
  Schema.Struct({
    choices: Schema.Array(MarketBootstrapTupleSchema),
    outcome: Schema.Literal('MARKET_SELECTION_REQUIRED'),
  }),
  Schema.Struct({
    outcome: Schema.Literals([
      'MARKET_NOT_ALLOWED_FOR_STOREFRONT',
      'MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL',
      'MARKET_NOT_ACTIVE',
      'MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT',
      'MARKET_ELIGIBILITY_UNAVAILABLE',
    ]),
  }),
]);

export const MarketBootstrapContextViewSchema = Schema.Struct({ eligibleMarketResponse, marketResolution });
export type MarketBootstrapContextView = typeof MarketBootstrapContextViewSchema.Type;

/** The declared problems of the owner endpoint, by the owner's own tags and statuses. */
export const marketBootstrapContextProblems = [
  makeProblemDetailsSchema('MarketBootstrapResolutionInvalidProblem', 400),
  makeProblemDetailsSchema('MarketBootstrapResolutionAuthenticationProblem', 401),
  makeProblemDetailsSchema('MarketBootstrapResolutionForbiddenProblem', 403),
  makeProblemDetailsSchema('MarketBootstrapResolutionNotFoundProblem', 404),
  makeProblemDetailsSchema('MarketBootstrapResolutionPolicyConflictProblem', 409),
  makeProblemDetailsSchema('MarketBootstrapResolutionPolicyProblem', 422),
  makeRetryableProblemDetailsSchema('MarketBootstrapResolutionUnavailableProblem', 503),
  makeProblemDetailsSchema('MarketBootstrapResolutionInternalProblem', 500),
] as const;

export const MarketBootstrapContextApi = HttpApi.make('MarketBootstrapContextApi').add(
  HttpApiGroup.make('marketBootstrapResolution').add(
    HttpApiEndpoint.post('execute', '/reads/market-bootstrap-resolution', {
      error: marketBootstrapContextProblems,
      payload: MarketBootstrapContextRequestSchema,
      success: MarketBootstrapContextViewSchema,
    }),
  ),
);
