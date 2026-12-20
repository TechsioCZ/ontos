import { GatewayAuthenticationRequiredProblemSchema } from '@app/shared-contracts';
import { problemDetailsContentType } from '@app/shared-contracts/problem-details';
import {
  summarizeSymmyItemOutcome,
  SYMMY_FIXTURE_ROUTES,
  SYMMY_REST_PREFIX,
  SYMMY_ROUTES,
} from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome, SymmyRouteKey } from '@app/shared-contracts/symmy';
import {
  SymmyCustomerGroupRowsSchema,
  SymmyCustomerRowsSchema,
  SymmyGroupCustomerRowsSchema,
  SymmyInternalExecutionPlanSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyCustomerGroupRows,
  SymmyCustomerRows,
  SymmyGroupCustomerRows,
  SymmyPriceListRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { useEffectContext } from '@modern-js/bff-effect/context';
import { HttpApiBuilder, HttpEffect } from '@modern-js/bff-effect/effect-edge';
import { Array as EffectArray, Context, Effect, Match, Option, Predicate, Redacted, Schema } from 'effect';
import type { Types } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { HttpMethod } from 'effect/http';
import { HttpApiMiddleware } from 'effect/http-api';

import { ShellAuthenticationApi } from '../../shared/api.ts';

import {
  symmyInvalidProblem,
  isSymmyCustomerFieldName,
  isSymmyProductFieldName,
  isSymmyRegionFieldName,
  SymmyFixtureAdmissionSchema,
  SymmyFixtureJobStatusSchema,
  SymmyMethodNotAllowedProblemSchema,
  SymmySchemaError,
  symmyMethodNotAllowedProblem,
  symmyIdempotencyRequiredProblem,
  symmyUnavailableProblem,
  SymmyInternalPlanPayloadSchema,
  SymmyInternalReadQuerySchema,
  SymmyOrdersReadQuerySchema,
} from './contract.ts';
import { SymmyGroupCustomersBatchRequestSchema } from './group-customers-batch-request-contract.ts';
import type {
  SymmyCustomerFieldName,
  SymmyProductFieldName,
  SymmyRegionFieldName,
  SymmyClientIdempotencyKeySchema,
  symmyAlreadyCommittedProblem,
  symmyApprovalRequiredProblem,
  symmyCommitUnresolvedProblem,
  symmyFixtureIntentConflictProblem,
  symmyFixtureJobNotFoundProblem,
  SymmyFixtureItemResultsSchema,
  SymmyFixtureJobIdSchema,
  SymmyIngressProblem,
  SymmyInternalWritePayloadSchema,
} from './contract.ts';
import type { SymmyInternalRegionsProjectionSchema } from './regions-projection-contract.ts';
import { SymmyCategoriesBatchRequestSchema } from './categories-batch-request-contract.ts';
import type { SymmyCategoriesBatchRequest } from './categories-batch-request-contract.ts';
import { mapSymmyCustomersBatchRequest } from './customers-batch-public-contract.ts';
import { SymmyCustomerGroupsBatchResponseSchema } from './customer-groups-batch-public-contract.ts';
import { SymmyStockBatchResponseSchema } from './stock-batch-public-contract.ts';
import { SymmyInvoicesBatchResponseSchema } from './invoices-batch-public-contract.ts';
import { SymmyInvoicesBatchRequestSchema } from './invoices-batch-request-contract.ts';
import type { SymmyInvoicesBatchRequest } from './invoices-batch-request-contract.ts';
import { SymmyPriceListCustomersBatchResponseSchema } from './price-list-customers-batch-public-contract.ts';
import { SymmyPriceListCustomersBatchRequestSchema } from './price-list-customers-batch-request-contract.ts';
import type { SymmyPriceListCustomersBatchRequest } from './price-list-customers-batch-request-contract.ts';
import { SymmyOrdersResponseSchema } from './orders-public-contract.ts';
import { SymmyStockBatchRequestSchema } from './stock-batch-request-contract.ts';
import type { SymmyStockBatchRequest } from './stock-batch-request-contract.ts';
import { SymmyPriceListsBatchRequestSchema } from './price-lists-batch-upsert-request-contract.ts';
import type { SymmyPriceListsBatchRequest } from './price-lists-batch-upsert-request-contract.ts';
import { SymmyPriceListPricesBatchRequestSchema } from './price-lists-prices-batch-request-contract.ts';
import type { SymmyPriceListPricesBatchRequest } from './price-lists-prices-batch-request-contract.ts';
import { SymmyProductsBatchRequestSchema } from './products-batch-request-contract.ts';
import type { SymmyProductsBatchRequest } from './products-batch-request-contract.ts';
import { mapSymmyCustomersProjection, SymmyCustomersResponseSchema } from './customers-public-contract.ts';
import {
  mapSymmyProductsProjection,
  selectSymmyProductFields,
  SymmyProductsResponseSchema,
  SymmyProductsSuccessSchema,
} from './products-public-contract.ts';
import { mapSymmyPriceListsProjection, SymmyPriceListsResponseSchema } from './price-lists-public-contract.ts';
import {
  mapSymmyRegionsProjection,
  selectSymmyRegionFields,
  SymmyRegionsResponseSchema,
  SymmyRegionsSuccessSchema,
} from './regions-public-contract.ts';
import type {
  SymmyInternalCustomersProjectionSchema,
  SymmyInternalPriceListsProjectionSchema,
  SymmyInternalProductsProjectionSchema,
} from './read-projection-contracts.ts';

import { SymmyAdmittedCaller } from './admitted-caller.ts';
import { failSymmyAdmissionUnresolved } from './http-error-seam.ts';
import { SymmyRouteNotFoundProblemSchema, symmyRouteNotFoundProblem } from './defect-boundary.ts';

export const SymmyHostMount = Context.Reference<boolean>('@app/shell-super-app/api/symmy/transport/SymmyHostMount', {
  defaultValue: () => false,
});

type RouteKeyWith<Fields> = {
  [Key in SymmyRouteKey]: (typeof SYMMY_ROUTES)[Key] extends Fields ? Key : never;
}[SymmyRouteKey];
type Reads = Exclude<RouteKeyWith<{ readonly mode: 'business_read' }>, OrdersRead['route']>;
type JobWrites = RouteKeyWith<{ readonly mode: 'durable_job' }> | keyof typeof SYMMY_FIXTURE_ROUTES;
type SelectedWrites = RouteKeyWith<{ readonly mode: 'durable_job'; readonly selector: 'code' }>;

interface FixtureRead {
  /**
   * `q` is the free-text filter of the regions, products and customers reads only, and `fields` is the part
   * selection of the customers read: the customers read must not call the owners of an unselected part.
   * Every other read route rejects both at the decoder.
   */
  readonly query?: typeof SymmyInternalReadQuerySchema.Type & {
    readonly fields?: readonly SymmyCustomerFieldName[] | undefined;
    readonly q?: string;
  };
  readonly route: Reads;
}
interface OrdersRead {
  readonly query: typeof SymmyOrdersReadQuerySchema.Type;
  readonly route: 'adminOrders';
}
interface RegionsRead extends FixtureRead {
  readonly fields: readonly SymmyRegionFieldName[] | undefined;
  readonly query: NonNullable<FixtureRead['query']>;
  readonly route: 'adminRegions';
}
interface ProductsRead extends FixtureRead {
  readonly fields: readonly SymmyProductFieldName[] | undefined;
  readonly query: NonNullable<FixtureRead['query']>;
  readonly route: 'adminProducts';
}
interface FixturePoll {
  readonly id: typeof SymmyFixtureJobIdSchema.Type;
  readonly route: 'job';
}
type InternalWritePayload = typeof SymmyInternalWritePayloadSchema.Type;
/** The public customer groups. Every group request is a real import, so its replay key is required (428). */
interface GroupApply {
  readonly customerGroups: SymmyCustomerGroupRows;
  readonly idempotencyKey?: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'customerGroupsBatch';
}
/** The public stock rows. Every stock request is a real import, so its replay key is required (428). */
interface StockApply {
  readonly idempotencyKey?: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'inventoryStockBatch';
  readonly stock: SymmyStockBatchRequest['stock'];
}
/** The public customers of one price list. The path's code is the ERP's own, never a source selector. */
interface PriceListCustomersApply {
  readonly customers: SymmyPriceListCustomersBatchRequest['customers'];
  readonly idempotencyKey?: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly priceListCode: SymmyPriceListRows[number]['code'];
  readonly route: 'priceListCustomersBatch';
}
type FixtureApply = GroupApply | InvoicesApply | PriceListCustomersApply | StockApply;
/** The public invoices. Every request is a real import, so its replay key is required (428). */
interface InvoicesApply {
  readonly idempotencyKey?: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly invoices: SymmyInvoicesBatchRequest['invoices'];
  readonly route: 'invoicesBatch';
}
/** The public price lists. The owner admission builds the plan; the dispatch reads the catalog head it fences on. */
interface PriceListsSubmit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly priceLists: SymmyPriceListsBatchRequest['priceLists'];
  readonly route: 'priceListsBatchUpsert';
}
/** The public price batch. The owner admission builds the plan; the dispatch reads what it fences REVISE items on. */
interface PriceBatchSubmit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly priceBatch: SymmyPriceListPricesBatchRequest;
  readonly route: 'priceListPricesBatch';
}
/** The public products. The owner admission builds the plan; the dispatch reads the price lists the codes name. */
interface ProductsSubmit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly products: SymmyProductsBatchRequest['products'];
  readonly route: 'productsBatch';
}
/** The public categories. The owner admission builds the plan; the dispatch reads what Catalog holds for them. */
interface CategoriesSubmit {
  readonly categories: SymmyCategoriesBatchRequest['categories'];
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'categoriesBatch';
}
/** The public customers. The owner admission builds the plan from the route enrollment and its selling legal entity. */
interface CustomersSubmit {
  readonly customers: SymmyCustomerRows;
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'customersBatch';
}
/** Whether the body of the group customers route is the ERP's customers rather than the internal write. */
const isGroupCustomersBody = Schema.is(SymmyGroupCustomersBatchRequestSchema);
/** The public customers of the selected group. The owner admission resolves each to its profile. */
interface GroupCustomersSubmit {
  readonly code: string;
  readonly groupCustomers: SymmyGroupCustomerRows;
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'customerGroupCustomersBatch';
}
type FixtureSubmit =
  | (InternalWritePayload & {
      readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
    } & (
        | { readonly code: string; readonly route: SelectedWrites }
        | {
            readonly route: Exclude<
              JobWrites,
              | SelectedWrites
              | 'categoriesBatch'
              | 'customersBatch'
              | 'priceListsBatchUpsert'
              | 'priceListPricesBatch'
              | 'productsBatch'
            >;
          }
      ))
  | CategoriesSubmit
  | CustomersSubmit
  | GroupCustomersSubmit
  | PriceBatchSubmit
  | PriceListsSubmit
  | ProductsSubmit;
export type SymmyIngressRequest = FixtureRead | FixturePoll | FixtureApply | FixtureSubmit | OrdersRead;

export interface SymmyIngressAdmission {
  /** Request-local issuer capability. A fresh credential is verified for every receiving attempt. */
  readonly acquireOwnerAssertion?: (input: {
    readonly audience: string;
    readonly legalEntityId?: string;
  }) => Effect.Effect<SymmyOwnerAssertion, SymmyIngressProblem>;
  readonly acquireRouteAssertion?: (input: {
    readonly code?: string;
    readonly routeKey: Exclude<SymmyRouteKey, 'job'> | keyof typeof SYMMY_FIXTURE_ROUTES;
  }) => Effect.Effect<
    SymmyOwnerAssertion & { readonly route: typeof SymmyRouteContextResponseSchema.Type },
    SymmyIngressProblem
  >;
  readonly apiBaseUrl: string;
  readonly assertion: Redacted.Redacted;
  readonly compositionRevision: string;
}

export interface SymmyOwnerAssertion {
  readonly apiBaseUrl: string;
  readonly assertion: Redacted.Redacted;
  readonly compositionRevision: string;
}

interface FixtureInput<Request extends SymmyIngressRequest> {
  readonly admission: SymmyIngressAdmission;
  readonly request: Request;
}
type FixtureItems = EffectArray.NonEmptyReadonlyArray<SymmyItemOutcome>;
type FixtureItemResult = (typeof SymmyFixtureItemResultsSchema.Type)['items'][number];
type FixtureJobState =
  | { readonly items?: readonly SymmyItemOutcome[]; readonly phase: 'admitted' }
  | { readonly items?: readonly SymmyItemOutcome[]; readonly phase: 'running' }
  | { readonly items: readonly SymmyItemOutcome[]; readonly phase: 'blocked' }
  | { readonly items: FixtureItems; readonly phase: 'completed' }
  | { readonly items: FixtureItems; readonly phase: 'indeterminate' };
type SymmyWriteProblem =
  | SymmyIngressProblem
  | typeof symmyAlreadyCommittedProblem
  | typeof symmyApprovalRequiredProblem
  | typeof symmyCommitUnresolvedProblem
  | typeof symmyFixtureIntentConflictProblem;
type FixtureDispatch<Request extends SymmyIngressRequest, Result, Problem = SymmyIngressProblem> = (
  input: FixtureInput<Request>,
) => Effect.Effect<Result, Problem>;

export interface SymmyIngressDispatch {
  readonly apply: FixtureDispatch<
    FixtureApply,
    FixtureItems,
    SymmyWriteProblem | typeof symmyIdempotencyRequiredProblem
  >;
  readonly poll: FixtureDispatch<
    FixturePoll,
    FixtureJobState,
    SymmyIngressProblem | typeof symmyFixtureJobNotFoundProblem
  >;
  readonly read: FixtureDispatch<
    FixtureRead | OrdersRead,
    | typeof SymmyOrdersResponseSchema.Type
    | readonly string[]
    | typeof SymmyInternalRegionsProjectionSchema.Type
    | typeof SymmyInternalProductsProjectionSchema.Type
    | typeof SymmyInternalPriceListsProjectionSchema.Type
    | typeof SymmyInternalCustomersProjectionSchema.Type
  >;
  readonly submit: FixtureDispatch<
    FixtureSubmit,
    typeof SymmyFixtureJobIdSchema.Type,
    SymmyWriteProblem | Schema.SchemaError
  >;
}

export class SymmyIngress extends Context.Service<
  SymmyIngress,
  {
    /** `route` names the matched endpoint; admission checks the tenant-local workload that route requires. */
    readonly admit: (
      rawKey: string,
      request: HttpServerRequest.HttpServerRequest,
      route: string,
    ) => Effect.Effect<SymmyIngressAdmission, SymmyIngressProblem, HttpServerRequest.HttpServerRequest>;
    readonly dispatch: SymmyIngressDispatch;
  }
>()('@app/shell-super-app/api/symmy/transport/SymmyIngress') {}

const authenticationRequired = GatewayAuthenticationRequiredProblemSchema.make({
  detail: 'A valid API key is required.',
  status: GatewayAuthenticationRequiredProblemSchema.fields.status.literal,
  title: 'Gateway authentication required',
  type: 'https://ontos.dev/problems/gateway-authentication-required',
});

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('cache-control', 'no-store'), Effect.succeed),
);
const apiKeyChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('www-authenticate', 'ApiKey realm="ontos-gateway"'), Effect.succeed),
);
const requireAuthentication = apiKeyChallenge.pipe(Effect.andThen(Effect.fail(authenticationRequired)));

const respondNotFound = HttpServerResponse.schemaJson(SymmyRouteNotFoundProblemSchema)(symmyRouteNotFoundProblem, {
  contentType: problemDetailsContentType,
  headers: { 'cache-control': 'no-store' },
  status: symmyRouteNotFoundProblem.status,
}).pipe(Effect.orDie);

const respondMethodNotAllowed = (allowed: HttpMethod.HttpMethod) =>
  HttpServerResponse.schemaJson(SymmyMethodNotAllowedProblemSchema)(symmyMethodNotAllowedProblem, {
    contentType: problemDetailsContentType,
    headers: { allow: allowed, 'cache-control': 'no-store' },
    status: symmyMethodNotAllowedProblem.status,
  }).pipe(Effect.orDie);

const routePaths = Object.values({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES }).map(({ method, path }) => ({
  method,
  segments: path.split('/'),
}));

const rejectedRoute = Effect.fn('SymmyIngress.rejectRoute')(function* rejectSymmyRoute(
  request: HttpServerRequest.HttpServerRequest,
) {
  if (!(yield* SymmyHostMount)) {
    return yield* respondNotFound;
  }
  const segments = Option.getOrUndefined(HttpServerRequest.toURL(request))?.pathname.split('/');
  const route =
    segments === undefined
      ? undefined
      : routePaths.find(
          ({ segments: template }) =>
            template.length === segments.length &&
            template.every(
              (segment, index) => segment === segments[index] || segment === '{code}' || segment === '{id}',
            ),
        );
  return yield* route === undefined || route.method === request.method
    ? respondNotFound
    : respondMethodNotAllowed(route.method);
});

const isSymmyPath = (path: string): boolean => path === SYMMY_REST_PREFIX || path.startsWith(`${SYMMY_REST_PREFIX}/`);

const queryRepeatsCredential = Effect.fn('SymmyIngress.queryRepeatsCredential')(function* queryContainsCredential(
  read: FixtureRead,
  raw: string,
) {
  const encoded = yield* Schema.encodeEffect(SymmyInternalReadQuerySchema.pipe(Schema.toType, Schema.fromJsonString))(
    read.query ?? {},
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  return encoded.includes(raw) || (read.query?.q ?? '').includes(raw);
});

/** The identifiers a request names outside its body: path values, the replay key and the fixture name. */
const identifierRepeatsCredential = (request: SymmyIngressRequest, raw: string) =>
  ('fixtureId' in request && request.fixtureId.includes(raw)) ||
  ('idempotencyKey' in request && request.idempotencyKey !== undefined && request.idempotencyKey.includes(raw)) ||
  ('code' in request && request.code.includes(raw)) ||
  ('priceListCode' in request && request.priceListCode.includes(raw)) ||
  ('id' in request && request.id.includes(raw));

const repeatsCredential = Effect.fn('SymmyIngress.repeatsCredential')(function* credentialInRequest(
  request: SymmyIngressRequest,
  credential: Redacted.Redacted,
) {
  const raw = Redacted.value(credential);
  if (identifierRepeatsCredential(request, raw)) {
    return true;
  }
  if ('stock' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyStockBatchRequestSchema))({
      stock: request.stock,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('invoices' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyInvoicesBatchRequestSchema))({
      invoices: request.invoices,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if (request.route === 'adminOrders') {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyOrdersReadQuerySchema))(request.query).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
    return encoded.includes(raw);
  }
  if ('priceListCode' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceListCustomersBatchRequestSchema))({
      customers: request.customers,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('categories' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyCategoriesBatchRequestSchema))({
      categories: request.categories,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('customers' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyCustomerRowsSchema))(request.customers).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
    return encoded.includes(raw);
  }
  if ('groupCustomers' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyGroupCustomerRowsSchema))(
      request.groupCustomers,
    ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('customerGroups' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyCustomerGroupRowsSchema))(
      request.customerGroups,
    ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('products' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyProductsBatchRequestSchema))({
      products: request.products,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('priceBatch' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceListPricesBatchRequestSchema))(
      request.priceBatch,
    ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if ('priceLists' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceListsBatchRequestSchema))({
      priceLists: request.priceLists,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  if (Schema.is(Schema.toType(SymmyInternalPlanPayloadSchema))(request)) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyInternalExecutionPlanSchema))(
      request.plan,
    ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    return encoded.includes(raw);
  }
  return yield* Match.value(request).pipe(
    Match.whenOr(
      { route: 'adminCustomers' },
      { route: 'adminProducts' },
      { route: 'adminRegions' },
      { route: 'priceLists' },
      (read) => queryRepeatsCredential(read, raw),
    ),
    Match.orElse(() => Effect.succeed(false)),
  );
});

/** Modern strips the active BFF mount. Restore only its trusted, original Symmy path before routing. */
export const SymmyHostMountLive = HttpRouter.middleware(
  Effect.fn('SymmyIngress.restoreMount')(function* restoreSymmyMount(
    next: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
  ) {
    const originalPath = Option.getOrUndefined(yield* Effect.option(Effect.try(() => useEffectContext().path)));
    const request = yield* HttpServerRequest.HttpServerRequest;
    const mountedUrl = Option.getOrUndefined(HttpServerRequest.toURL(request));
    if (originalPath !== undefined && isSymmyPath(originalPath) && mountedUrl !== undefined) {
      if (
        originalPath.includes('//') ||
        originalPath.endsWith('/') ||
        originalPath.includes('%') ||
        originalPath.includes(';')
      ) {
        return yield* respondNotFound;
      }
      return yield* next.pipe(
        Effect.updateService(SymmyHostMount, () => true),
        Effect.updateService(HttpServerRequest.HttpServerRequest, (mounted) =>
          mounted.modify({ url: originalPath + mountedUrl.search }),
        ),
      );
    }
    if (mountedUrl !== undefined && isSymmyPath(mountedUrl.pathname)) {
      return yield* respondNotFound;
    }
    return yield* next;
  }),
  { global: true },
);

/**
 * Verifies the API key and admits the workload the matched route requires: 401 with the ApiKey challenge for a
 * missing, blank or refused key, 403 for a refused principal or workload. Symmy authentication runs it for every
 * route before HttpApi decodes the path, headers, query or body, so a caller who is not admitted never makes the
 * Shell decode or map its request.
 */
export const admitSymmyCaller = Effect.fn('SymmyIngress.admitCaller')(function* admitSymmyIngressCaller(
  ingress: typeof SymmyIngress.Service,
  credential: Redacted.Redacted,
  route: string,
): Effect.fn.Return<typeof SymmyAdmittedCaller.Service, SymmyIngressProblem, HttpServerRequest.HttpServerRequest> {
  yield* noStore;
  const rawKey = Redacted.value(credential);
  if (rawKey.trim().length === 0) {
    return yield* requireAuthentication;
  }
  const admission = yield* ingress
    .admit(rawKey, yield* HttpServerRequest.HttpServerRequest, route)
    .pipe(Effect.catchTag('GatewayAuthenticationRequiredProblem', () => requireAuthentication));
  return { admission, credential: Redacted.make(rawKey.trim()) };
});

const handle = <Request extends SymmyIngressRequest, Result, DispatchProblem>(
  success: Schema.Codec<Result, unknown>,
  dispatch: (
    ingress: typeof SymmyIngress.Service,
    input: FixtureInput<Request>,
  ) => Effect.Effect<Result, DispatchProblem>,
) => {
  const validateResult = Schema.decodeUnknownEffect(Schema.toType(success));
  return Effect.fn('SymmyIngress.handle')(function* handleSymmyIngress(request: Request) {
    const { admission, credential } = yield* SymmyAdmittedCaller;
    if (yield* repeatsCredential(request, credential)) {
      return yield* Effect.fail(symmyInvalidProblem);
    }
    const ingress = yield* SymmyIngress;
    const result = yield* dispatch(ingress, { admission, request }).pipe(
      Effect.tapError((problem) =>
        Predicate.isTagged(problem, 'GatewayAuthenticationRequiredProblem') ? apiKeyChallenge : Effect.void,
      ),
    );
    // Keep response defects out of the HttpApi request-schema error mapper.
    return yield* validateResult(result).pipe(
      Effect.catchTag('SchemaError', () => Effect.die('Invalid Symmy fixture response')),
    );
  });
};

const projectItems = <Items extends readonly SymmyItemOutcome[]>(items: Items) =>
  EffectArray.map<Items, FixtureItemResult>((item) => ({
    effects: item.effects,
    itemId: item.itemId,
    outcome: summarizeSymmyItemOutcome(item),
  }))(items);

const validateCustomersBody = Schema.decodeUnknownEffect(Schema.toType(SymmyCustomersResponseSchema));
/** The customers read answers only the public body. Anything but a customers projection is unavailable, never an empty list. */
const handleCustomersRead = handle(SymmyCustomersResponseSchema, (ingress, input: FixtureInput<FixtureRead>) =>
  ingress.dispatch
    .read(input)
    .pipe(
      Effect.flatMap((result) =>
        'projection' in result && result.projection === 'customers'
          ? validateCustomersBody(mapSymmyCustomersProjection(result)).pipe(
              Effect.catchTag('SchemaError', () => Effect.die('Invalid Symmy customers response')),
            )
          : Effect.fail(symmyUnavailableProblem),
      ),
    ),
);
const validateProductsBody = Schema.decodeUnknownEffect(Schema.toType(SymmyProductsResponseSchema));
/** The products read answers only the public body. Anything but a products projection is unavailable, never an empty list. */
const handleProductsRead = handle(SymmyProductsSuccessSchema, (ingress, input: FixtureInput<ProductsRead>) =>
  ingress.dispatch
    .read({ admission: input.admission, request: { query: input.request.query, route: 'adminProducts' } })
    .pipe(
      Effect.flatMap((result) =>
        'projection' in result && result.projection === 'products'
          ? validateProductsBody(mapSymmyProductsProjection(result)).pipe(
              Effect.catchTag('SchemaError', () => Effect.die('Invalid Symmy products response')),
            )
          : Effect.fail(symmyUnavailableProblem),
      ),
      Effect.map((body) =>
        input.request.fields === undefined ? body : selectSymmyProductFields(body, input.request.fields),
      ),
    ),
);
const validateRegionsBody = Schema.decodeUnknownEffect(Schema.toType(SymmyRegionsResponseSchema));
/** The regions read answers only the public body. Anything but a regions projection is unavailable, never an empty list. */
const handleRegionsRead = handle(SymmyRegionsSuccessSchema, (ingress, input: FixtureInput<RegionsRead>) =>
  ingress.dispatch
    .read({ admission: input.admission, request: { query: input.request.query, route: 'adminRegions' } })
    .pipe(
      Effect.flatMap((result) =>
        'projection' in result && result.projection === 'regions'
          ? validateRegionsBody(mapSymmyRegionsProjection(result)).pipe(
              Effect.catchTag('SchemaError', () => Effect.die('Invalid Symmy regions response')),
            )
          : Effect.fail(symmyUnavailableProblem),
      ),
      Effect.map((body) =>
        input.request.fields === undefined ? body : selectSymmyRegionFields(body, input.request.fields),
      ),
    ),
);
/** The price lists read answers only the public body. Anything but a price list projection is unavailable. */
const handlePriceListsRead = handle(SymmyPriceListsResponseSchema, (ingress, input: FixtureInput<FixtureRead>) =>
  ingress.dispatch
    .read(input)
    .pipe(
      Effect.flatMap((result) =>
        'projection' in result && result.projection === 'price_lists'
          ? Effect.succeed(mapSymmyPriceListsProjection(result))
          : Effect.fail(symmyUnavailableProblem),
      ),
    ),
);
/** A synchronous answer that does not pair with the submitted rows says nothing reliable about what committed. */
const syncItemCountMismatch = failSymmyAdmissionUnresolved('item_count_mismatch').pipe(
  Effect.annotateLogs({ operation: 'integration.symmy.admit-symmy-sync' }),
);
/** One result per submitted group, in request order, each carrying the code of the group it answers. */
const handleGroupApply = handle(SymmyCustomerGroupsBatchResponseSchema, (ingress, input: FixtureInput<GroupApply>) =>
  (input.request.idempotencyKey === undefined
    ? Effect.fail(symmyIdempotencyRequiredProblem)
    : ingress.dispatch.apply(input)
  ).pipe(
    Effect.flatMap((items) =>
      items.length === input.request.customerGroups.length
        ? Effect.succeed({
            items: EffectArray.zipWith(projectItems(items), input.request.customerGroups, (item, group) => ({
              ...item,
              code: group.code,
            })),
          })
        : syncItemCountMismatch,
    ),
  ),
);
/** One result per submitted row, in request order, each carrying the keys of the row it answers. */
const handleStockApply = handle(SymmyStockBatchResponseSchema, (ingress, input: FixtureInput<StockApply>) =>
  (input.request.idempotencyKey === undefined
    ? Effect.fail(symmyIdempotencyRequiredProblem)
    : ingress.dispatch.apply(input)
  ).pipe(
    Effect.flatMap((items) =>
      items.length === input.request.stock.length
        ? Effect.succeed({
            items: EffectArray.zipWith(projectItems(items), input.request.stock, (item, row) => ({
              ...item,
              locationKey: row.locationKey,
              sku: row.sku,
            })),
          })
        : syncItemCountMismatch,
    ),
  ),
);
/** One result per submitted customer, in request order, each carrying the id of the customer it answers. */
const handlePriceListCustomersApply = handle(
  SymmyPriceListCustomersBatchResponseSchema,
  (ingress, input: FixtureInput<PriceListCustomersApply>) =>
    (input.request.idempotencyKey === undefined
      ? Effect.fail(symmyIdempotencyRequiredProblem)
      : ingress.dispatch.apply(input)
    ).pipe(
      Effect.flatMap((items) =>
        items.length === input.request.customers.length
          ? Effect.succeed({
              items: EffectArray.zipWith(projectItems(items), input.request.customers, (item, customer) => ({
                ...item,
                customerId: customer.customerId,
              })),
            })
          : syncItemCountMismatch,
      ),
    ),
);
/** One result per submitted invoice, in request order, each carrying the numbers of the row it answers. */
const handleInvoicesApply = handle(SymmyInvoicesBatchResponseSchema, (ingress, input: FixtureInput<InvoicesApply>) =>
  (input.request.idempotencyKey === undefined
    ? Effect.fail(symmyIdempotencyRequiredProblem)
    : ingress.dispatch.apply(input)
  ).pipe(
    Effect.flatMap((items) =>
      items.length === input.request.invoices.length
        ? Effect.succeed({
            items: EffectArray.zipWith(projectItems(items), input.request.invoices, (item, invoice) => ({
              ...item,
              invoiceNumber: invoice.invoiceNumber,
              orderNumber: invoice.orderNumber,
            })),
          })
        : syncItemCountMismatch,
    ),
  ),
);
/** The orders read answers only the public body. Anything else is unavailable, never an empty list. */
const handleOrdersRead = handle(SymmyOrdersResponseSchema, (ingress, input: FixtureInput<OrdersRead>) =>
  ingress.dispatch
    .read(input)
    .pipe(
      Effect.flatMap((result) => ('orders' in result ? Effect.succeed(result) : Effect.fail(symmyUnavailableProblem))),
    ),
);
const handleSubmit = handle(SymmyFixtureAdmissionSchema, (ingress, input: FixtureInput<FixtureSubmit>) =>
  ingress.dispatch.submit(input).pipe(
    Effect.map((jobId) => ({ jobId, status: 'queued' as const })),
    Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
  ),
);
const handlePoll = handle(SymmyFixtureJobStatusSchema, (ingress, input: FixtureInput<FixturePoll>) =>
  ingress.dispatch.poll(input).pipe(
    Effect.map((state) => {
      const jobId = input.request.id;
      if (state.phase === 'admitted' || state.phase === 'running' || state.phase === 'blocked') {
        const status = state.phase === 'admitted' ? ('queued' as const) : state.phase;
        return state.items === undefined ? { jobId, status } : { items: projectItems(state.items), jobId, status };
      }
      const items = projectItems(state.items);
      if (
        state.phase === 'indeterminate' ||
        items.some(({ effects }) => effects.some(({ status }) => status === 'indeterminate'))
      ) {
        return { items, jobId, status: 'indeterminate' as const };
      }
      if (items.every(({ outcome }) => outcome === 'accepted')) {
        return { items, jobId, status: 'completed_all' as const };
      }
      const hasAcceptedEffect = items.some(({ outcome }) => outcome === 'accepted' || outcome === 'partial');
      return { items, jobId, status: hasAcceptedEffect ? ('completed_partial' as const) : ('completed_none' as const) };
    }),
  ),
);

const groupRequest = (
  customerGroups: SymmyCustomerGroupRows,
  idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type | undefined,
): GroupApply =>
  idempotencyKey === undefined
    ? { customerGroups, route: 'customerGroupsBatch' }
    : { customerGroups, idempotencyKey, route: 'customerGroupsBatch' };

const invoicesRequest = (
  invoices: SymmyInvoicesBatchRequest['invoices'],
  idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type | undefined,
): InvoicesApply =>
  idempotencyKey === undefined
    ? { invoices, route: 'invoicesBatch' }
    : { idempotencyKey, invoices, route: 'invoicesBatch' };

const priceListCustomersRequest = (
  priceListCode: PriceListCustomersApply['priceListCode'],
  customers: SymmyPriceListCustomersBatchRequest['customers'],
  idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type | undefined,
): PriceListCustomersApply =>
  idempotencyKey === undefined
    ? { customers, priceListCode, route: 'priceListCustomersBatch' }
    : { customers, idempotencyKey, priceListCode, route: 'priceListCustomersBatch' };

const stockRequest = (
  stock: SymmyStockBatchRequest['stock'],
  idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type | undefined,
): StockApply =>
  idempotencyKey === undefined
    ? { route: 'inventoryStockBatch', stock }
    : { idempotencyKey, route: 'inventoryStockBatch', stock };

export const SymmyIngressHandlersLive = HttpApiBuilder.group(ShellAuthenticationApi, 'symmy', (group) =>
  group
    .handle('adminCustomers', ({ query: { fields, ...read } }) =>
      handleCustomersRead({
        query: { ...read, contractVersion: 'INTERNAL_C14', fields: fields?.filter(isSymmyCustomerFieldName) },
        route: 'adminCustomers',
      }),
    )
    .handle('adminOrders', ({ query }) => handleOrdersRead({ query, route: 'adminOrders' }))
    .handle('adminProducts', ({ query: { fields, ...read } }) =>
      handleProductsRead({
        fields: fields?.filter(isSymmyProductFieldName),
        query: { ...read, contractVersion: 'INTERNAL_C14' },
        route: 'adminProducts',
      }),
    )
    .handle('adminRegions', ({ query: { fields, ...read } }) =>
      handleRegionsRead({
        fields: fields?.filter(isSymmyRegionFieldName),
        query: { ...read, contractVersion: 'INTERNAL_C14' },
        route: 'adminRegions',
      }),
    )
    .handle('customerGroupCustomersBatch', ({ headers, params, payload }) =>
      handleSubmit(
        isGroupCustomersBody(payload)
          ? {
              code: params.code,
              groupCustomers: payload.customers,
              idempotencyKey: headers['idempotency-key'],
              route: 'customerGroupCustomersBatch',
            }
          : {
              code: params.code,
              ...payload,
              idempotencyKey: headers['idempotency-key'],
              route: 'customerGroupCustomersBatch',
            },
      ),
    )
    .handle('customerGroupsBatch', ({ headers, payload }) =>
      handleGroupApply(groupRequest(payload.customerGroups, headers['idempotency-key'])),
    )
    .handle('categoriesBatch', ({ headers, payload }) =>
      handleSubmit({
        categories: payload.categories,
        idempotencyKey: headers['idempotency-key'],
        route: 'categoriesBatch',
      }),
    )
    .handle('customersBatch', ({ headers, payload }) =>
      handleSubmit({
        customers: mapSymmyCustomersBatchRequest(payload),
        idempotencyKey: headers['idempotency-key'],
        route: 'customersBatch',
      }),
    )
    .handle('inventoryStockBatch', ({ headers, payload }) =>
      handleStockApply(stockRequest(payload.stock, headers['idempotency-key'])),
    )
    .handle('invoicesBatch', ({ headers, payload }) =>
      handleInvoicesApply(invoicesRequest(payload.invoices, headers['idempotency-key'])),
    )
    .handle('job', ({ params }) => handlePoll({ id: params.id, route: 'job' }))
    .handle('priceListCustomersBatch', ({ headers, params, payload }) =>
      handlePriceListCustomersApply(
        priceListCustomersRequest(params.code, payload.customers, headers['idempotency-key']),
      ),
    )
    .handle('priceListPricesBatch', ({ headers, payload }) =>
      handleSubmit({
        idempotencyKey: headers['idempotency-key'],
        priceBatch: payload,
        route: 'priceListPricesBatch',
      }),
    )
    .handle('priceLists', ({ query }) =>
      handlePriceListsRead({ query: { ...query, contractVersion: 'INTERNAL_C14' }, route: 'priceLists' }),
    )
    .handle('priceListsBatchUpsert', ({ headers, payload }) =>
      handleSubmit({
        idempotencyKey: headers['idempotency-key'],
        priceLists: payload.priceLists,
        route: 'priceListsBatchUpsert',
      }),
    )
    .handle('assortmentRulesFixtureBatch', ({ headers, payload }) =>
      handleSubmit({ ...payload, idempotencyKey: headers['idempotency-key'], route: 'assortmentRulesFixtureBatch' }),
    )
    .handle('sellerVatDeclarationsFixtureBatch', ({ headers, payload }) =>
      handleSubmit({
        ...payload,
        idempotencyKey: headers['idempotency-key'],
        route: 'sellerVatDeclarationsFixtureBatch',
      }),
    )
    .handle('productsBatch', ({ headers, payload }) =>
      handleSubmit({
        idempotencyKey: headers['idempotency-key'],
        products: payload.products,
        route: 'productsBatch',
      }),
    ),
);
export const SymmyIngressSchemaErrorLive = HttpApiMiddleware.layerSchemaErrorTransform(SymmySchemaError, () =>
  Effect.fail(symmyInvalidProblem),
);

// The fallback depends on the trusted host mount and emits only typed route errors.
export const SymmyIngressTransportLive = HttpRouter.add('*', '/api/symmy/v1/*', (request) => rejectedRoute(request));
