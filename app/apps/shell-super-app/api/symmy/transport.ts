import { SymmyCustomerExportResponseSchema } from './customer-export-public-contract.ts';
import { GatewayAuthenticationRequiredProblemSchema } from '@app/shared-contracts';
import { problemDetailsContentType } from '@app/shared-contracts/problem-details';
import {
  summarizeSymmyItemOutcome,
  SYMMY_FIXTURE_ROUTES,
  SYMMY_REST_PREFIX,
  SYMMY_ROUTES,
  symmyRefusedItems,
} from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome, SymmyPartRefusal, SymmyRouteKey } from '@app/shared-contracts/symmy';
import {
  SymmyCustomerGroupRowsSchema,
  SymmyCustomerRowsSchema,
  SymmyGroupCustomerRowsSchema,
  SymmyInternalExecutionPlanSchema,
  SymmyPriceBatchSchema,
  SymmyPriceListRowsSchema,
  SymmyProductRowsSchema,
  SymmyStockRowsSchema,
  symmyAdmissionUnitKey,
  symmyAdmissionUnits,
  symmyCustomerPlanItems,
  symmyPriceListRowPlanItems,
  symmyProductPlanItems,
  symmySinglePlanItem,
  symmyStockScopeKey,
} from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyCustomerGroupRows,
  SymmyCustomerRows,
  SymmyGroupCustomerRows,
  SymmyPriceBatch,
  SymmyPriceListRows,
  SymmyProductRows,
  SymmyStockRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { useEffectContext } from '@modern-js/bff-effect/context';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { HttpApiBuilder, HttpEffect } from '@modern-js/bff-effect/effect-edge';
import { Array as EffectArray, Context, Effect, Match, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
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
  symmyReadOptions,
  symmyWriteOptions,
  SymmyClientIdempotencyKeySchema,
} from './contract.ts';
import type {
  SymmyCustomerFieldName,
  SymmyProductFieldName,
  SymmyRegionFieldName,
  symmyFixtureJobNotFoundProblem,
  SymmyFixtureItemResultsSchema,
  SymmyFixtureJobIdSchema,
  SymmyIngressProblem,
  SymmyInternalWritePayloadSchema,
  symmyFixtureIntentConflictProblem,
} from './contract.ts';
import type { SymmyInternalRegionsProjectionSchema } from './regions-projection-contract.ts';
import { SymmyGroupCustomersBatchRequestSchema } from './group-customers-batch-request-contract.ts';
import { mapSymmyCustomersBatchRequest } from './customers-batch-public-contract.ts';
import { SymmyCustomerGroupsBatchResponseSchema } from './customer-groups-batch-public-contract.ts';
import { mapSymmyStockBatchRequest, SymmyStockBatchResponseSchema } from './stock-batch-public-contract.ts';
import {
  copySymmyJobOnCompleted,
  copySymmyProductsOnCommit,
  copySymmyStockToMerchandise,
  renewSymmyCopyCredentials,
  scheduleSymmyMerchandiseCopy,
  symmyProductBatchCodes,
} from './merchandise-copy.ts';
import type { SymmyStockBatchRequest } from './stock-batch-request-contract.ts';
import { mapSymmyPriceListsBatchRequest } from './price-lists-batch-upsert-public-contract.ts';
import { mapSymmyPriceListPricesBatchRequest } from './price-lists-prices-batch-public-contract.ts';
import { mapSymmyProductsBatchRequest } from './products-batch-public-contract.ts';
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
import {
  SymmyDemoOrderErpImportErrors,
  SymmyDemoOrderErpImportRequestSchema,
  SymmyDemoOrderErpImportResponseSchema,
  SymmyDemoOrderIdSchema,
  SymmyDemoOrderNotFoundProblemSchema,
  SymmyDemoOrderResponseSchema,
  SymmyDemoOrdersFilterProblemSchema,
  SymmyDemoOrdersQuerySchema,
  SymmyDemoOrdersResponseSchema,
} from './demo-orders-contract.ts';
import { readSymmyDemoOrder, readSymmyDemoOrders } from './demo-orders.ts';
import { executeSymmyDemoOrderErpImport } from './demo-order-erp-import.ts';
import { executeSymmyDemoOrderErpState } from './demo-order-erp-state.ts';
import { executeSymmyDemoOrderErpDocument } from './demo-order-erp-documents.ts';
import {
  SymmyDemoOrderErpDocumentErrors,
  SymmyDemoOrderErpDocumentRequestSchema,
  SymmyDemoOrderErpDocumentResponseSchema,
} from './demo-order-erp-documents-contract.ts';
import {
  SymmyDemoOrderErpStateErrors,
  SymmyDemoOrderErpStateRequestSchema,
  SymmyDemoOrderErpStateResponseSchema,
} from './demo-order-erp-state-contract.ts';
import {
  SymmyDemoCatalogBatchResponseSchema,
  SymmyDemoCatalogRevisionResponseSchema,
  SymmyDemoCategoriesBatchRequestSchema,
  SymmyDemoMediaUploadRequestSchema,
  SymmyDemoProductsBatchRequestSchema,
  SymmyDemoProductLookupSchema,
  SymmyDemoProductUpdatesSchema,
} from './demo-catalog-contract.ts';
import { readSymmyDemoCatalogRevision } from './demo-catalog-revision.ts';
import {
  executeSymmyDemoCategoriesBatch,
  executeSymmyDemoMediaUpload,
  executeSymmyDemoProductsBatch,
  executeSymmyDemoProductUpdates,
  importSourceCatalogActionErrors,
} from './demo-catalog.ts';
import type { SymmyDemoCatalogContext } from './demo-catalog.ts';

import { SymmyAdmittedCaller } from './admitted-caller.ts';
import { SymmyRouteNotFoundProblemSchema, symmyRouteNotFoundProblem } from './defect-boundary.ts';

export const SymmyHostMount = Context.Reference<boolean>('@app/shell-super-app/api/symmy/transport/SymmyHostMount', {
  defaultValue: () => false,
});

type RouteKeyWith<Fields> = {
  [Key in SymmyRouteKey]: (typeof SYMMY_ROUTES)[Key] extends Fields ? Key : never;
}[SymmyRouteKey];
type Reads = RouteKeyWith<{ readonly mode: 'business_read' }>;
type JobWrites = RouteKeyWith<{ readonly mode: 'durable_job' }> | keyof typeof SYMMY_FIXTURE_ROUTES;
type SelectedWrites = RouteKeyWith<{ readonly selector: 'code' }>;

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
  readonly stock: SymmyStockRows;
}
type FixtureApply = GroupApply | StockApply;
/**
 * The part of the caller's request one admission is. OntOS cuts a request of any size into units and admits each
 * as a job under a key of its own; the job of part 0 answers for the whole request when it is polled.
 */
interface RequestUnit {
  /** Set to record that the owner refused this unit while it admitted others: nothing is admitted for it. */
  readonly refusal?: SymmyPartRefusal;
  readonly requestPart?: {
    readonly index: number;
    readonly of: number;
    readonly requestKey: typeof SymmyClientIdempotencyKeySchema.Type;
  };
}
/** The public price lists. The owner admission builds the plan; the dispatch reads the catalog head it fences on. */
interface PriceListsSubmit extends RequestUnit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly priceLists: SymmyPriceListRows;
  readonly route: 'priceListsBatchUpsert';
}
/** The public price batch. The owner admission builds the plan; the dispatch reads what it fences REVISE items on. */
interface PriceBatchSubmit extends RequestUnit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly priceBatch: SymmyPriceBatch;
  readonly route: 'priceListPricesBatch';
}
/** The public products. The owner admission builds the plan; the dispatch reads the price lists the codes name. */
interface ProductsSubmit extends RequestUnit {
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly products: SymmyProductRows;
  readonly route: 'productsBatch';
}
/** The public customers. The owner admission builds the plan from the route enrollment and its selling legal entity. */
interface CustomersSubmit extends RequestUnit {
  readonly customers: SymmyCustomerRows;
  readonly idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type;
  readonly route: 'customersBatch';
}
/** Whether the body of the group customers route is the ERP's customers rather than the internal write. */
const isGroupCustomersBody = Schema.is(SymmyGroupCustomersBatchRequestSchema);
/** The public customers of the selected group. The owner admission resolves each to its profile. */
interface GroupCustomersSubmit extends RequestUnit {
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
              SelectedWrites | 'customersBatch' | 'priceListsBatchUpsert' | 'priceListPricesBatch' | 'productsBatch'
            >;
          }
      ))
  | CustomersSubmit
  | GroupCustomersSubmit
  | PriceBatchSubmit
  | PriceListsSubmit
  | ProductsSubmit;
export type SymmyIngressRequest = FixtureRead | FixturePoll | FixtureApply | FixtureSubmit;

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
  /** Runtime-owned secure request identifiers retained by background copies after this admission. */
  readonly newRequestIdentifier?: Effect.Effect<string, typeof symmyUnavailableProblem>;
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
type FixtureDispatch<Request extends SymmyIngressRequest, Result, Problem = SymmyIngressProblem> = (
  input: FixtureInput<Request>,
) => Effect.Effect<Result, Problem>;

export interface SymmyIngressDispatch {
  readonly apply: FixtureDispatch<
    FixtureApply,
    FixtureItems,
    SymmyIngressProblem | typeof symmyIdempotencyRequiredProblem | typeof symmyFixtureIntentConflictProblem
  >;
  readonly poll: FixtureDispatch<
    FixturePoll,
    FixtureJobState,
    SymmyIngressProblem | typeof symmyFixtureJobNotFoundProblem
  >;
  readonly read: FixtureDispatch<
    FixtureRead,
    | readonly string[]
    | typeof SymmyInternalRegionsProjectionSchema.Type
    | typeof SymmyInternalProductsProjectionSchema.Type
    | typeof SymmyInternalPriceListsProjectionSchema.Type
    | typeof SymmyInternalCustomersProjectionSchema.Type
    | typeof SymmyCustomerExportResponseSchema.Type
  >;
  readonly submit: FixtureDispatch<
    FixtureSubmit,
    typeof SymmyFixtureJobIdSchema.Type,
    SymmyIngressProblem | typeof symmyFixtureIntentConflictProblem | Schema.SchemaError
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
  Effect.succeed(HttpServerResponse.setHeader(response, 'cache-control', 'no-store')),
);
const apiKeyChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, 'www-authenticate', 'ApiKey realm="ontos-gateway"')),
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
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.toType(SymmyInternalReadQuerySchema)))(
    read.query ?? {},
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  return encoded.includes(raw) || (read.query?.q ?? '').includes(raw);
});

const repeatsCredential = Effect.fn('SymmyIngress.repeatsCredential')(function* credentialInRequest(
  request: SymmyIngressRequest,
  credential: Redacted.Redacted,
) {
  const raw = Redacted.value(credential);
  if (
    ('fixtureId' in request && request.fixtureId.includes(raw)) ||
    ('idempotencyKey' in request && request.idempotencyKey !== undefined && request.idempotencyKey.includes(raw)) ||
    ('code' in request && request.code.includes(raw)) ||
    ('id' in request && request.id.includes(raw))
  ) {
    return true;
  }
  if ('stock' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyStockRowsSchema))(request.stock).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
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
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyProductRowsSchema))(request.products).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
    return encoded.includes(raw);
  }
  if ('priceBatch' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceBatchSchema))(request.priceBatch).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
    return encoded.includes(raw);
  }
  if ('priceLists' in request) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceListRowsSchema))(
      request.priceLists,
    ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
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
      { route: 'adminCustomerExport' },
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

const demoReadProblems = Schema.Union(symmyReadOptions.error);
const demoOrderProblems = Schema.Union([...symmyReadOptions.error, SymmyDemoOrderNotFoundProblemSchema]);
const demoOrdersProblems = Schema.Union([...symmyReadOptions.error, SymmyDemoOrdersFilterProblemSchema]);
const demoCatalogProblems = Schema.Union([...symmyWriteOptions.error, ...importSourceCatalogActionErrors]);
const demoOrderErpImportProblems = Schema.Union(SymmyDemoOrderErpImportErrors);
const demoOrderErpStateProblems = Schema.Union(SymmyDemoOrderErpStateErrors);
const demoOrderErpDocumentProblems = Schema.Union(SymmyDemoOrderErpDocumentErrors);
const demoRevisionPayload = Schema.Struct({});
const demoOrderParams = Schema.Struct({ id: SymmyDemoOrderIdSchema });
interface DemoExchangeContext {
  readonly admission: SymmyIngressAdmission;
  readonly newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>;
  readonly scope: typeof SymmyRouteContextResponseSchema.Type;
}
type DemoExchangeOperation<Result, Problem> =
  | {
      readonly mode: 'read';
      readonly routeKey: 'productsBatch' | 'adminProducts';
      readonly run: (context: DemoExchangeContext) => Effect.Effect<Result, Problem>;
    }
  | {
      readonly idempotencyKey: string | undefined;
      readonly mode: 'write';
      readonly routeKey: 'productsBatch';
      readonly run: (
        context: DemoExchangeContext & { readonly idempotencyKey: string },
      ) => Effect.Effect<Result, Problem>;
    };

/** Demo exchanges retain the real enrolled source scope and the owner's own operation permission. */
const handleDemoExchange = Effect.fn('SymmyTransport.demoExchange')(
  function* demoExchange<Payload, Result, Problem, PublicProblem>(
    input: {
      readonly payload: Payload;
      readonly payloadSchema: Schema.Codec<Payload, unknown>;
      readonly problems: Schema.Codec<PublicProblem, unknown>;
      /** Kept to refuse a request URL that repeats the admitted key. */
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly success: Schema.Codec<Result, unknown>;
    } & DemoExchangeOperation<Result, Problem>,
  ) {
    const { admission, credential } = yield* SymmyAdmittedCaller;
    const key = Redacted.value(credential);
    const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(input.payloadSchema))(input.payload).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
    );
    if (serialized.includes(key) || input.request.url.includes(key)) {
      return yield* Effect.fail(symmyInvalidProblem);
    }
    let run: (context: DemoExchangeContext) => Effect.Effect<Result, Problem>;
    if (input.mode === 'write') {
      const { idempotencyKey } = input;
      if (idempotencyKey === undefined || idempotencyKey.length === 0) {
        return yield* Effect.fail(symmyIdempotencyRequiredProblem);
      }
      if (idempotencyKey.includes(key)) {
        return yield* Effect.fail(symmyInvalidProblem);
      }
      run = (context) => input.run({ ...context, idempotencyKey });
    } else {
      ({ run } = input);
    }
    if (admission.acquireRouteAssertion === undefined) {
      return yield* Effect.fail(symmyUnavailableProblem);
    }
    const routeAssertion = yield* admission.acquireRouteAssertion({ routeKey: input.routeKey });
    if (routeAssertion.compositionRevision !== admission.compositionRevision) {
      return yield* Effect.fail(symmyUnavailableProblem);
    }
    const scope = routeAssertion.route;
    const newRequestIdentifier = (yield* SecureRandom.SecureRandom).uuidV4();
    const result = yield* run({ admission, newRequestIdentifier, scope });
    return yield* Schema.decodeUnknownEffect(Schema.toType(input.success))(result).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
    );
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError((problem) => (Schema.is(input.problems)(problem) ? problem : symmyUnavailableProblem)),
      Effect.tapError((problem) =>
        Predicate.isTagged(problem, 'GatewayAuthenticationRequiredProblem') ||
        Predicate.isTagged(problem, 'ImportSourceCatalogActionAuthenticationProblem') ||
        Predicate.isTagged(problem, 'RecordOrderErpImportActionAuthenticationProblem')
          ? apiKeyChallenge
          : Effect.void,
      ),
    ),
);

const projectItems = <Items extends readonly SymmyItemOutcome[]>(items: Items) =>
  EffectArray.map<Items, FixtureItemResult>((item) => ({
    effects: item.effects,
    itemId: item.itemId,
    outcome: summarizeSymmyItemOutcome(item),
  }))(items);

const validateCustomerExportBody = Schema.decodeUnknownEffect(Schema.toType(SymmyCustomerExportResponseSchema), {
  onExcessProperty: 'error',
});
/** The export accepts only its public native page, never private authority or the source-inspection projection. */
const handleCustomerExportRead = handle(
  SymmyCustomerExportResponseSchema,
  (ingress, input: FixtureInput<FixtureRead>) =>
    ingress.dispatch.read(input).pipe(
      Effect.timeoutOrElse({
        duration: '25 seconds',
        orElse: () => Effect.fail(symmyUnavailableProblem),
      }),
      Effect.flatMap((result) =>
        validateCustomerExportBody(result).pipe(
          Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
        ),
      ),
    ),
);
const validateCustomersBody = Schema.decodeUnknownEffect(Schema.toType(SymmyCustomersResponseSchema));
/** Below the Node host's 30 s HTTP budget (SHELL_HTTP_BUDGET), which would answer a bare 500 instead. */
const SYMMY_CUSTOMERS_READ_DEADLINE = '25 seconds';
/** The customers read answers only the public body. Anything but a customers projection is unavailable, never an empty list. */
const handleCustomersRead = handle(SymmyCustomersResponseSchema, (ingress, input: FixtureInput<FixtureRead>) =>
  ingress.dispatch.read(input).pipe(
    // A page that outlives its deadline answers the retryable 503 problem, never the host's bare 500 at 30 s.
    Effect.timeoutOrElse({
      duration: SYMMY_CUSTOMERS_READ_DEADLINE,
      orElse: () => Effect.fail(symmyUnavailableProblem),
    }),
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
      // A products read also refreshes the merchandise copy of every Symmy product ("Produkty", shop catalogue).
      Effect.tap(() => scheduleSymmyMerchandiseCopy(input.admission)),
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
  ingress.dispatch.read(input).pipe(
    Effect.flatMap((result) =>
      'projection' in result && result.projection === 'price_lists'
        ? Effect.succeed(mapSymmyPriceListsProjection(result))
        : Effect.fail(symmyUnavailableProblem),
    ),
    Effect.tap(() => scheduleSymmyMerchandiseCopy(input.admission)),
  ),
);
/** How many units of one request are admitted at once: inside the admission owner's request pool. */
const UNIT_ADMISSION_CONCURRENCY = 6;
const isClientIdempotencyKey = Schema.is(SymmyClientIdempotencyKeySchema);
type ClientIdempotencyKey = typeof SymmyClientIdempotencyKeySchema.Type;
interface UnitPart {
  readonly idempotencyKey: ClientIdempotencyKey;
  readonly requestPart: NonNullable<RequestUnit['requestPart']>;
}

/**
 * Cuts the rows of a request into the units OntOS admits separately and names each unit's key and part. None for a
 * request that is one unit: it is admitted as it came, under the caller's own key.
 */
const cutIntoUnits = <Row, Unit>(
  requestKey: ClientIdempotencyKey,
  rows: EffectArray.NonEmptyReadonlyArray<Row>,
  planItems: (row: Row) => number,
  unitOf: (rows: EffectArray.NonEmptyReadonlyArray<Row>, part: UnitPart) => Unit,
): Option.Option<EffectArray.NonEmptyReadonlyArray<Unit>> => {
  const units = symmyAdmissionUnits(rows, planItems);
  if (units.length === 1) {
    return Option.none();
  }
  const digest = bytesToHex(sha256(utf8ToBytes(requestKey)));
  const cut: Unit[] = [];
  for (const [index, unitRows] of units.entries()) {
    const idempotencyKey = symmyAdmissionUnitKey(digest, index, units.length);
    if (!isClientIdempotencyKey(idempotencyKey)) {
      return Option.none();
    }
    cut.push(unitOf(unitRows, { idempotencyKey, requestPart: { index, of: units.length, requestKey } }));
  }
  return EffectArray.isReadonlyArrayNonEmpty(cut) ? Option.some(cut) : Option.none();
};

type UnitProblem =
  | SymmyIngressProblem
  | typeof symmyFixtureIntentConflictProblem
  | typeof symmyIdempotencyRequiredProblem;
/** What a repeat of the same request may cure: a new credential, a rate limit that passed or an owner that is back. */
const isRetryable = ({ status }: UnitProblem): boolean => status === 401 || status === 429 || status >= 500;
/** The outcome of the rows of a unit refused for good, from the problem it answered. Never the problem's own text. */
const unitRefusal = (problem: UnitProblem): SymmyPartRefusal =>
  Match.value(problem).pipe(
    Match.tag('SymmyRouteDeniedProblem', ({ reason }): SymmyPartRefusal => ({ reason, status: 'denied' })),
    Match.tag('GatewayForbiddenProblem', (): SymmyPartRefusal => ({
      reason: 'principal_not_allowed',
      status: 'denied',
    })),
    Match.tag('SymmyFixtureIntentConflictProblem', (): SymmyPartRefusal => ({ status: 'conflict' })),
    Match.tag('SymmyStockInputProblem', ({ reason }): SymmyPartRefusal => ({ reason, status: 'invalid' })),
    Match.orElse((): SymmyPartRefusal => ({ status: 'invalid' })),
  );

/** A UUID that is always the same for one unit key, so a repeated request names its refused rows as before. */
const unitIdOf = (idempotencyKey: ClientIdempotencyKey): string => {
  const digest = bytesToHex(sha256(utf8ToBytes(idempotencyKey)));
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(12, 15)}`,
    `8${digest.slice(15, 18)}`,
    digest.slice(18, 30),
  ].join('-');
};

/**
 * Attempts every unit of a request, whatever the others answer, and gives their answers in request order. It fails
 * with the first retryable problem, because the units already taken replay when the caller repeats the request, or
 * with the first refusal when no unit was taken. Otherwise a failure left in the answers is a unit refused for good.
 */
const settleUnits = Effect.fn('SymmyIngress.settleUnits')(function* settleUnits<
  Unit,
  Answer,
  Problem extends UnitProblem,
>(
  units: EffectArray.NonEmptyReadonlyArray<Unit>,
  attempt: (unit: Unit) => Effect.Effect<Answer, Problem>,
  concurrency: number,
) {
  const settled = yield* Effect.forEach(units, (unit) => Effect.result(attempt(unit)), { concurrency });
  const problems = settled.flatMap((answer) => (Result.isFailure(answer) ? [answer.failure] : []));
  const failing = problems.find(isRetryable) ?? (problems.length === settled.length ? problems[0] : undefined);
  return failing === undefined ? EffectArray.zip(units, settled) : yield* Effect.fail(failing);
});

/** The jobs a durable request is admitted as, in request order. Only the public bodies are cut. */
const submitUnits = (request: FixtureSubmit): EffectArray.NonEmptyReadonlyArray<FixtureSubmit> => {
  let cut = Option.none<EffectArray.NonEmptyReadonlyArray<FixtureSubmit>>();
  if ('products' in request) {
    cut = cutIntoUnits(request.idempotencyKey, request.products, symmyProductPlanItems, (products, part) => ({
      ...request,
      ...part,
      products,
    }));
  } else if ('customers' in request) {
    cut = cutIntoUnits(request.idempotencyKey, request.customers, symmyCustomerPlanItems, (customers, part) => ({
      ...request,
      ...part,
      customers,
    }));
  } else if ('groupCustomers' in request) {
    cut = cutIntoUnits(request.idempotencyKey, request.groupCustomers, symmySinglePlanItem, (groupCustomers, part) => ({
      ...request,
      ...part,
      groupCustomers,
    }));
  } else if ('priceBatch' in request) {
    cut = cutIntoUnits(request.idempotencyKey, request.priceBatch.prices, symmySinglePlanItem, (prices, part) => ({
      ...request,
      ...part,
      priceBatch: { ...request.priceBatch, prices },
    }));
  } else if ('priceLists' in request) {
    cut = cutIntoUnits(request.idempotencyKey, request.priceLists, symmyPriceListRowPlanItems, (priceLists, part) => ({
      ...request,
      ...part,
      priceLists,
    }));
  }
  return Option.getOrElse(cut, (): EffectArray.NonEmptyReadonlyArray<FixtureSubmit> => [request]);
};

/**
 * A synchronous request of any size: its units are admitted under their own keys and answered as one list, in
 * request order. When some units were applied and others refused for good, the rows of a refused unit answer its
 * refusal. Rows that repeat a key keep their order, so such a request is admitted one unit after another.
 */
const applyInUnits = Effect.fn('SymmyIngress.applyInUnits')(function* applyInUnits<Row>(
  ingress: typeof SymmyIngress.Service,
  input: FixtureInput<FixtureApply>,
  requestKey: ClientIdempotencyKey,
  rows: EffectArray.NonEmptyReadonlyArray<Row>,
  rowKey: (row: Row) => string,
  unitOf: (rows: EffectArray.NonEmptyReadonlyArray<Row>, idempotencyKey: ClientIdempotencyKey) => FixtureApply,
  /** Runs for the rows of every unit the owner applied, also when another unit fails the request. */
  answeredRows: (rows: EffectArray.NonEmptyReadonlyArray<Row>) => Effect.Effect<void> = () => Effect.void,
) {
  const cut = cutIntoUnits(requestKey, rows, symmySinglePlanItem, (unitRows, { idempotencyKey }) => ({
    request: unitOf(unitRows, idempotencyKey),
    unitId: unitIdOf(idempotencyKey),
    unitRows,
  }));
  if (Option.isNone(cut)) {
    return yield* ingress.dispatch.apply(input).pipe(Effect.tap(() => answeredRows(rows)));
  }
  const repeated = new Set(rows.map(rowKey)).size !== rows.length;
  const settled = yield* settleUnits(
    cut.value,
    ({ request, unitRows }) =>
      ingress.dispatch.apply({ admission: input.admission, request }).pipe(Effect.tap(() => answeredRows(unitRows))),
    repeated ? 1 : UNIT_ADMISSION_CONCURRENCY,
  );
  const items = settled.flatMap(([{ unitId, unitRows }, answer]) =>
    Result.isSuccess(answer) ? answer.success : symmyRefusedItems(unitId, unitRows.length, unitRefusal(answer.failure)),
  );
  return EffectArray.isReadonlyArrayNonEmpty(items) ? items : yield* Effect.die('Invalid Symmy unit response');
});

/** One result per submitted group, in request order, each carrying the code of the group it answers. */
const handleGroupApply = handle(SymmyCustomerGroupsBatchResponseSchema, (ingress, input: FixtureInput<GroupApply>) =>
  (input.request.idempotencyKey === undefined
    ? Effect.fail(symmyIdempotencyRequiredProblem)
    : applyInUnits(
        ingress,
        input,
        input.request.idempotencyKey,
        input.request.customerGroups,
        ({ code }) => code,
        (customerGroups, idempotencyKey) => ({ customerGroups, idempotencyKey, route: 'customerGroupsBatch' }),
      )
  ).pipe(
    Effect.flatMap((items) =>
      items.length === input.request.customerGroups.length
        ? Effect.succeed({
            items: EffectArray.zipWith(projectItems(items), input.request.customerGroups, (item, group) => ({
              ...item,
              code: group.code,
            })),
          })
        : Effect.die('Invalid Symmy customer groups response'),
    ),
  ),
);
/** One result per submitted row, in request order, each carrying the keys of the row it answers. */
const handleStockApply = handle(SymmyStockBatchResponseSchema, (ingress, input: FixtureInput<StockApply>) =>
  (input.request.idempotencyKey === undefined
    ? Effect.fail(symmyIdempotencyRequiredProblem)
    : applyInUnits(
        ingress,
        input,
        input.request.idempotencyKey,
        input.request.stock,
        symmyStockScopeKey,
        (stock, idempotencyKey) => ({ idempotencyKey, route: 'inventoryStockBatch', stock }),
        // Accepted stock reaches "Produkty" and the shop at once: the products of its items are copied with
        // Inventory's current on-hand. Each unit copies its own, so stock Inventory took is copied even when a later
        // unit fails the request.
        (stock) =>
          copySymmyStockToMerchandise(
            input.admission,
            stock.map((row) => String(row.itemKey)),
          ),
      )
  ).pipe(
    Effect.flatMap((items) =>
      items.length === input.request.stock.length
        ? Effect.succeed({
            items: EffectArray.zipWith(projectItems(items), input.request.stock, (item, row) => ({
              ...item,
              itemKey: row.itemKey,
              locationKey: row.locationKey,
            })),
          })
        : Effect.die('Invalid Symmy stock response'),
    ),
  ),
);
/**
 * Admits every unit of a durable request. When some units were admitted and others refused for good, the owner records
 * each refusal under its unit's own key, so the request has every part and its status answers the refused rows too.
 */
const handleSubmit = handle(SymmyFixtureAdmissionSchema, (ingress, input: FixtureInput<FixtureSubmit>) => {
  // A membership takes its place in its customer's lineage when it is admitted: those keep request order.
  const concurrency = input.request.route === 'customerGroupCustomersBatch' ? 1 : UNIT_ADMISSION_CONCURRENCY;
  const submit = (request: FixtureSubmit) =>
    ingress.dispatch
      .submit({ admission: input.admission, request })
      .pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  return settleUnits(
    submitUnits(input.request),
    (request) =>
      submit(request).pipe(
        // A products job: its products are copied the moment their owners commit the job's effects, polled or
        // not. Each unit is watched as the job it is, with the products it carries.
        Effect.tap((jobId) =>
          request.route === 'productsBatch'
            ? copySymmyProductsOnCommit(input.admission, String(jobId), symmyProductBatchCodes(request.products))
            : Effect.void,
        ),
      ),
    concurrency,
  ).pipe(
    Effect.flatMap((settled) =>
      Effect.forEach(
        settled,
        ([request, answer]) =>
          Match.value(answer).pipe(
            Match.when(Result.isSuccess, ({ success }) => Effect.succeed(success)),
            // Only a part of a larger request can be refused beside another one.
            Match.orElse(({ failure }) =>
              'requestPart' in request ? submit({ ...request, refusal: unitRefusal(failure) }) : Effect.fail(failure),
            ),
          ),
        { concurrency },
      ),
    ),
    // The first unit is the caller's handle, admitted or refused: its status is the whole request's.
    Effect.map(([jobId]) => ({ jobId, status: 'queued' as const })),
  );
});
const handlePoll = handle(SymmyFixtureJobStatusSchema, (ingress, input: FixtureInput<FixturePoll>) =>
  ingress.dispatch.poll(input).pipe(
    // A status read must not launch a full catalogue rebuild. Product and price reads reconcile the catalogue;
    // a completed product job still flushes its targeted copy immediately.
    // A poll carries current credentials: a copy that failed on stale ones picks up again with them.
    Effect.tap(() => renewSymmyCopyCredentials(input.admission)),
    Effect.tap((state) => (state.phase === 'completed' ? copySymmyJobOnCompleted(input.request.id) : Effect.void)),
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
      const hasAcceptedEffect = items.some(({ outcome }) => outcome !== 'not_accepted');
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

const stockRequest = (
  payload: SymmyStockBatchRequest,
  idempotencyKey: typeof SymmyClientIdempotencyKeySchema.Type | undefined,
): StockApply => {
  const stock = mapSymmyStockBatchRequest(payload);
  return idempotencyKey === undefined
    ? { route: 'inventoryStockBatch', stock }
    : { idempotencyKey, route: 'inventoryStockBatch', stock };
};

export const SymmyIngressHandlersLive = HttpApiBuilder.group(ShellAuthenticationApi, 'symmy', (group) =>
  group
    .handle('demoCatalogLookup', ({ query, request }) =>
      handleDemoExchange({
        mode: 'read',
        payload: query,
        payloadSchema: SymmyDemoProductLookupSchema,
        problems: demoReadProblems,
        request,
        routeKey: 'productsBatch',
        run: (context) => readSymmyDemoCatalogRevision(context, query),
        success: SymmyDemoCatalogRevisionResponseSchema,
      }),
    )
    .handle('demoCatalogUpdates', ({ headers, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoProductUpdatesSchema,
        problems: demoCatalogProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoProductUpdates(context, payload),
        success: SymmyDemoCatalogBatchResponseSchema,
      }),
    )
    .handle('demoCatalogRevision', ({ request }) =>
      handleDemoExchange({
        mode: 'read',
        payload: {},
        payloadSchema: demoRevisionPayload,
        problems: demoReadProblems,
        request,
        routeKey: 'productsBatch',
        run: readSymmyDemoCatalogRevision,
        success: SymmyDemoCatalogRevisionResponseSchema,
      }),
    )
    .handle('demoOrders', ({ query, request }) =>
      handleDemoExchange({
        mode: 'read',
        payload: query,
        payloadSchema: SymmyDemoOrdersQuerySchema,
        problems: demoOrdersProblems,
        request,
        routeKey: 'adminProducts',
        run: ({ admission, newRequestIdentifier, scope }) =>
          readSymmyDemoOrders(scope, query, admission, newRequestIdentifier),
        success: SymmyDemoOrdersResponseSchema,
      }),
    )
    .handle('demoOrder', ({ params, request }) =>
      handleDemoExchange({
        mode: 'read',
        payload: params,
        payloadSchema: demoOrderParams,
        problems: demoOrderProblems,
        request,
        routeKey: 'adminProducts',
        run: ({ admission, newRequestIdentifier, scope }) =>
          readSymmyDemoOrder(scope, params.id, admission, newRequestIdentifier),
        success: SymmyDemoOrderResponseSchema,
      }),
    )
    .handle('demoOrderErpImport', ({ headers, params, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoOrderErpImportRequestSchema,
        problems: demoOrderErpImportProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoOrderErpImport(context, params.id, payload),
        success: SymmyDemoOrderErpImportResponseSchema,
      }),
    )
    .handle('demoOrderErpState', ({ headers, params, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoOrderErpStateRequestSchema,
        problems: demoOrderErpStateProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoOrderErpState(context, params.id, payload),
        success: SymmyDemoOrderErpStateResponseSchema,
      }),
    )
    .handle('demoOrderErpDocument', ({ headers, params, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoOrderErpDocumentRequestSchema,
        problems: demoOrderErpDocumentProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoOrderErpDocument(context, params.id, payload),
        success: SymmyDemoOrderErpDocumentResponseSchema,
      }),
    )
    .handle('demoCategories', ({ headers, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoCategoriesBatchRequestSchema,
        problems: demoCatalogProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoCategoriesBatch(context, payload),
        success: SymmyDemoCatalogBatchResponseSchema,
      }),
    )
    .handle('demoCatalogProducts', ({ headers, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoProductsBatchRequestSchema,
        problems: demoCatalogProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoProductsBatch(context, payload),
        success: SymmyDemoCatalogBatchResponseSchema,
      }),
    )
    .handle('demoMedia', ({ headers, payload, request }) =>
      handleDemoExchange({
        idempotencyKey: headers['idempotency-key'],
        mode: 'write',
        payload,
        payloadSchema: SymmyDemoMediaUploadRequestSchema,
        problems: demoCatalogProblems,
        request,
        routeKey: 'productsBatch',
        run: (context: SymmyDemoCatalogContext) => executeSymmyDemoMediaUpload(context, payload),
        success: SymmyDemoCatalogBatchResponseSchema,
      }),
    )
    .handle('adminCustomerExport', ({ query }) =>
      handleCustomerExportRead({ query: { ...query, contractVersion: 'INTERNAL_C14' }, route: 'adminCustomerExport' }),
    )
    .handle('adminCustomers', ({ query: { fields, ...read } }) => {
      const query = { ...read, contractVersion: 'INTERNAL_C14' } satisfies NonNullable<FixtureRead['query']>;
      return handleCustomersRead({
        query: fields === undefined ? query : { ...query, fields: fields.filter(isSymmyCustomerFieldName) },
        route: 'adminCustomers',
      });
    })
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
    .handle('customersBatch', ({ headers, payload }) =>
      handleSubmit({
        customers: mapSymmyCustomersBatchRequest(payload),
        idempotencyKey: headers['idempotency-key'],
        route: 'customersBatch',
      }),
    )
    .handle('inventoryStockBatch', ({ headers, payload }) =>
      handleStockApply(stockRequest(payload, headers['idempotency-key'])),
    )
    .handle('job', ({ params }) => handlePoll({ id: params.id, route: 'job' }))
    .handle('priceListPricesBatch', ({ headers, payload }) =>
      handleSubmit({
        idempotencyKey: headers['idempotency-key'],
        priceBatch: mapSymmyPriceListPricesBatchRequest(payload),
        route: 'priceListPricesBatch',
      }),
    )
    .handle('priceLists', ({ query }) =>
      handlePriceListsRead({ query: { ...query, contractVersion: 'INTERNAL_C14' }, route: 'priceLists' }),
    )
    .handle('priceListsBatchUpsert', ({ headers, payload }) =>
      handleSubmit({
        idempotencyKey: headers['idempotency-key'],
        priceLists: mapSymmyPriceListsBatchRequest(payload),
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
      mapSymmyProductsBatchRequest(payload).pipe(
        Effect.flatMap((products) =>
          handleSubmit({
            idempotencyKey: headers['idempotency-key'],
            products,
            route: 'productsBatch',
          }),
        ),
        Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
      ),
    ),
);
export const SymmyIngressSchemaErrorLive = HttpApiMiddleware.layerSchemaErrorTransform(SymmySchemaError, () =>
  Effect.fail(symmyInvalidProblem),
);

// The fallback depends on the trusted host mount and emits only typed route errors.
export const SymmyIngressTransportLive = HttpRouter.add('*', '/api/symmy/v1/*', (request) => rejectedRoute(request));
