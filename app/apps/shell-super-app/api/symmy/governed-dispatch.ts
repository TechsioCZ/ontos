import { readSymmyMembershipCustomerFacts } from './membership-customer-facts.ts';
import { SYMMY_FIXTURE_ROUTES } from '@app/shared-contracts/symmy';
import { GatewayAuthenticationRequiredProblemSchema, GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { executeAdmitSymmyJobWithAuthorization } from '@app/symmy-integration/api/admit-symmy-job-action/client';
import { SYMMY_PRODUCT_PLAN_LIMIT_REASON } from '@app/symmy-integration/symmy-internal-contracts';
import { executeAdmitSymmySyncWithAuthorization } from '@app/symmy-integration/api/admit-symmy-sync-action/client';
import { AdmitSymmySyncPayloadSchema } from '@app/symmy-integration/api/admit-symmy-sync-action';
import { executeSymmyJobStatusWithAuthorization } from '@app/symmy-integration/api/symmy-job-status/client';
import { executeSymmyRouteContextWithAuthorization } from '@app/symmy-integration/api/symmy-route-context/client';
import {
  Array as EffectArray,
  Config,
  Context,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClientError } from 'effect/http';

import { failSymmyAdmissionUnresolved, settleSymmyAdmission } from './http-error-seam.ts';
import { isSymmyReleaseNotForwarded, resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import { failSymmyUnavailable } from './unavailable.ts';

import {
  symmyAlreadyCommittedProblem,
  symmyApprovalRequiredProblem,
  symmyCommitUnresolvedProblem,
  symmyFixtureIntentConflictProblem,
  SymmyFixtureJobIdSchema,
  symmyFixtureJobNotFoundProblem,
  symmyUnavailableProblem,
  symmyInvalidProblem,
  symmyWriteRefusedProblem,
  withSymmyCorrelation,
  symmyUnsupportedProblem,
  SymmyInternalPlanPayloadSchema,
} from './contract.ts';
import type { SymmyIngressDispatch, SymmyIngressAdmission, SymmyOwnerAssertion } from './transport.ts';
import { readSymmyStockBatchFacts } from './stock-batch-facts.ts';
import { readSymmyOrders } from './orders-read.ts';
import { mapSymmyStockBatchRequest } from './stock-batch-public-contract.ts';
import { readSymmyPriceListCustomersFacts } from './price-list-customers-batch-facts.ts';
import { readSymmyCustomerFacts } from './customers-batch-facts.ts';
import { symmyCategorySubmitSource } from './category-batch-facts.ts';
import { mapSymmyProductsBatchRequest } from './products-batch-public-contract.ts';
import { readSymmyCustomerGroupDefinitionFacts } from './customer-group-batch-facts.ts';
import { readSymmyPriceFacts, readSymmyProductPriceFacts } from './price-batch-facts.ts';
import { readSymmyProductCatalogFacts, readSymmyProductPriceGroupFacts } from './product-batch-facts.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  projectSymmySourcePriceLists,
  projectSymmySourceProducts,
  projectSymmySourceCustomers,
} from './source-read-projections.ts';
import {
  projectSymmyRegionsWithCrypto,
  SymmyRegionsProjectionConfigurationSchema,
  SymmyRegionsProjectionScopeSchema,
} from './regions-projection.ts';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyRouteContextRequestSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  SymmyEncodedSourceCodeSchema,
  decodeSymmySourceSelector,
  verifySymmySourceSelector,
} from '@app/symmy-integration/symmy-source-selector';
import type {
  SymmyDecodedSourceSelector,
  SymmySourceSelectorError,
} from '@app/symmy-integration/symmy-source-selector';

export { forwardSymmyOwnerRelease } from './owner-release-transport.ts';

const symmyAudience = 'symmy-integration';

export class SymmyGovernedDispatch extends Context.Service<SymmyGovernedDispatch, SymmyIngressDispatch>()(
  '@app/shell-super-app/api/symmy/governed-dispatch/SymmyGovernedDispatch',
) {}

const authenticationRequired = GatewayAuthenticationRequiredProblemSchema.make({
  detail: 'The integration request needs a fresh authenticated invocation.',
  status: GatewayAuthenticationRequiredProblemSchema.fields.status.literal,
  title: 'Gateway authentication required',
  type: 'https://ontos.dev/problems/gateway-authentication-required',
});

const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current principal cannot use this integration operation.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

const unavailable = () => Effect.fail(symmyUnavailableProblem);
const selectorProblem = (error: SymmySourceSelectorError) =>
  Match.value(error.reason).pipe(
    Match.when('invalid_selector', () => symmyInvalidProblem),
    Match.when('source_scope_mismatch', () => forbidden),
    Match.exhaustive,
  );
type QualifiedSourceSelector = Extract<SymmyDecodedSourceSelector, { readonly _tag: 'Qualified' }>;
const verifyQualifiedSource = Effect.fn('SymmyGovernedDispatch.verifyQualifiedSource')(function* verifyQualified(
  selector: QualifiedSourceSelector,
  route: typeof SymmyRouteContextResponseSchema.Type,
) {
  const enrolled = route.selector;
  if (enrolled === undefined || enrolled.target === undefined) {
    return yield* unavailable();
  }
  if (enrolled.kind !== 'CUSTOMER_GROUP') {
    return yield* Effect.fail(forbidden);
  }
  yield* verifySymmySourceSelector(
    selector,
    {
      issuerId: enrolled.source.issuerId,
      routeId: enrolled.source.route.integrationRouteId,
      selectorKind: enrolled.kind,
      sourceNamespace: enrolled.source.sourceNamespace,
      tenantId: enrolled.source.route.tenantId,
    },
    enrolled.source.sourceRecordId,
    enrolled.target.resourceId,
  ).pipe(Effect.mapError(selectorProblem));
  return route.resolvedCode ?? (yield* unavailable());
});
const verifySelectedSource = (
  selector: SymmyDecodedSourceSelector,
  route: typeof SymmyRouteContextResponseSchema.Type,
) =>
  Match.value(selector).pipe(
    Match.tag('Legacy', ({ code }) => Effect.succeed(code)),
    Match.tag('Qualified', (qualified) => verifyQualifiedSource(qualified, route)),
    Match.exhaustive,
  );

const resolveRelayBase = (path: string) => resolveSymmyOwnerReleaseBase(path, symmyAudience);

const priceGroupModule = 'pricing.price-group-catalog';
/*
 * Admission outcomes. A write may be sent again only after an answer that says it did not commit: the owner's own,
 * or the relay's refusal to forward. Every other failure of a sent admission (commit uncertain, an owner failure, a
 * lost, undeclared or unreadable response) leaves the original request unresolved, so the fallback of both matches
 * is the non-retryable one.
 */
/** An approval that is needed is not a denial of the operation; the owner's reasons stay with the owner. */
const refusalProblem = (code: string) =>
  code === 'action_approval_required' ? symmyApprovalRequiredProblem : forbidden;
/**
 * A relay refusal reaches the generated client as a transport failure caused by the relay's own rejection. Only that
 * cause, decoded as one of the relay's typed rejections, is read.
 */
const unansweredProblem = (reason: HttpClientError.HttpClientError['reason']) =>
  Match.value(reason).pipe(
    Match.tag('TransportError', ({ cause }) =>
      isSymmyReleaseNotForwarded(cause) ? symmyUnavailableProblem : symmyCommitUnresolvedProblem,
    ),
    Match.orElse(() => symmyCommitUnresolvedProblem),
  );
/**
 * A refused write says what it cannot: whether an earlier call under the same Idempotency-Key committed before the
 * route or authority ended. The approval answer has its own tag and still says nothing was committed.
 */
const refusedWrite = <Problem>(problem: Problem) =>
  Predicate.isTagged(problem, 'GatewayForbiddenProblem') ? symmyWriteRefusedProblem : problem;
const syncAdmissionProblem = (error: Effect.Error<ReturnType<typeof executeAdmitSymmySyncWithAuthorization>>) =>
  Match.value(error).pipe(
    Match.tag('AdmitSymmySyncActionAuthenticationProblem', () => authenticationRequired),
    Match.tag('AdmitSymmySyncActionForbiddenProblem', ({ code }) => refusalProblem(code)),
    Match.tag('AdmitSymmySyncActionIneligibleProblem', () => forbidden),
    Match.tag('AdmitSymmySyncActionConflictProblem', () => symmyFixtureIntentConflictProblem),
    Match.tag('AdmitSymmySyncActionInvalidProblem', () => symmyInvalidProblem),
    Match.tag('AdmitSymmySyncActionAlreadyCommittedProblem', () => symmyAlreadyCommittedProblem),
    Match.tag(
      'AdmitSymmySyncActionNotFoundProblem',
      'AdmitSymmySyncActionPreconditionProblem',
      'AdmitSymmySyncActionUnavailableProblem',
      () => symmyUnavailableProblem,
    ),
    Match.tag('HttpClientError', ({ reason }) => unansweredProblem(reason)),
    Match.orElse(() => symmyCommitUnresolvedProblem),
  );
const jobAdmissionProblem = (error: Effect.Error<ReturnType<typeof executeAdmitSymmyJobWithAuthorization>>) =>
  Match.value(error).pipe(
    Match.tag('AdmitSymmyJobActionAuthenticationProblem', () => authenticationRequired),
    Match.tag('AdmitSymmyJobActionForbiddenProblem', ({ code }) => refusalProblem(code)),
    Match.tag('AdmitSymmyJobActionIneligibleProblem', 'AdmitSymmyJobRouteDeniedProblem', () => forbidden),
    Match.tag(
      'AdmitSymmyJobIntentConflictProblem',
      'AdmitSymmyJobActionConflictProblem',
      () => symmyFixtureIntentConflictProblem,
    ),
    Match.tag('AdmitSymmyJobActionInvalidProblem', () => symmyInvalidProblem),
    Match.tag('AdmitSymmyJobPlanLimitProblem', () => ({
      ...symmyInvalidProblem,
      detail: SYMMY_PRODUCT_PLAN_LIMIT_REASON,
    })),
    Match.tag('AdmitSymmyJobActionAlreadyCommittedProblem', () => symmyAlreadyCommittedProblem),
    Match.tag(
      'AdmitSymmyJobActionNotFoundProblem',
      'AdmitSymmyJobActionPreconditionProblem',
      'AdmitSymmyJobActionUnavailableProblem',
      'AdmitSymmyJobPersistenceUnavailableProblem',
      () => symmyUnavailableProblem,
    ),
    Match.tag('HttpClientError', ({ reason }) => unansweredProblem(reason)),
    Match.orElse(() => symmyCommitUnresolvedProblem),
  );
const requireReadOperation = (
  route: typeof SymmyRouteContextResponseSchema.Type,
  moduleId: string,
  entrypointKey: string,
) =>
  route.allowedOwnerOperations.some(
    (operation) =>
      operation.moduleId === moduleId && operation.entrypointKey === entrypointKey && operation.schemaVersion === '1',
  )
    ? Effect.void
    : Effect.fail(forbidden);

const acquireScopedRouteContext = Effect.fn('SymmyGovernedDispatch.acquireScopedRouteContext')(function* scopedContext(
  admission: SymmyIngressAdmission,
  input: typeof SymmyRouteContextRequestSchema.Encoded,
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  const payload = yield* Schema.decodeUnknownEffect(SymmyRouteContextRequestSchema)(input).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
  );

  if (admission.acquireRouteAssertion !== undefined) {
    const current = yield* admission.acquireRouteAssertion(payload);
    if (current.compositionRevision !== admission.compositionRevision) {
      return yield* failSymmyUnavailable('release_unavailable');
    }
    const baseUrl = yield* resolveRelayBase(current.apiBaseUrl);
    const scoped: SymmyOwnerAssertion = {
      apiBaseUrl: baseUrl.toString(),
      assertion: current.assertion,
      compositionRevision: current.compositionRevision,
    };
    return { route: current.route, scoped: Option.some(scoped) };
  }
  const baseUrl = yield* resolveRelayBase(admission.apiBaseUrl);
  const route = yield* executeSymmyRouteContextWithAuthorization(
    payload,
    `Bearer ${Redacted.value(admission.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl, compositionRevision: admission.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  return { route, scoped: Option.none<SymmyOwnerAssertion>() };
});

const revisePrice = 'commerce.pricing.revise-price';
const syncRowCount = (request: Parameters<SymmyIngressDispatch['apply']>[0]['request']) => {
  if ('stock' in request) {
    return request.stock.length;
  }
  if ('invoices' in request) {
    return request.invoices.length;
  }
  return 'priceListCode' in request ? request.customers.length : request.customerGroups.length;
};

/**
 * What a synchronous admission carries besides its key and route. Stock and group routes send their rows and fresh public owner facts. The group route
 * sends its groups and, for a new admission, what the owner holds for each code, which the owner admission fences its
 * plan on. The price list route sends the list's code, the customers and, for a new admission, the list's price group
 * and each customer's current profile. The owner resolves a key that already has a saved group admission to that admission first, even on a route
 * still configured, and such a context enrolls no read: the groups go alone, and the owner answers from that admission
 * or refuses a different body as a conflict.
 */
const syncAdmissionSource = Effect.fn('SymmyGovernedDispatch.syncAdmissionSource')(function* syncAdmissionSource(
  request: Parameters<SymmyIngressDispatch['apply']>[0]['request'],
  route: typeof SymmyRouteContextResponseSchema.Type,
  admission: SymmyIngressAdmission,
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  if ('stock' in request) {
    // A replay sends the same rows, so the owner compares the same intent as on the first admission.
    const stock = mapSymmyStockBatchRequest({ stock: request.stock });
    if (route.replayIdempotencyDigest !== undefined) {
      return { stock };
    }
    return {
      stock,
      stockFacts: yield* readSymmyStockBatchFacts({ admission, routeScope: route, rows: stock }, newRequestIdentifier),
    };
  }
  if ('invoices' in request) {
    // Order answers a row of an order number it has no Order for by itself, so no fact is read first.
    return { invoices: request.invoices };
  }
  if ('priceListCode' in request) {
    const source = { priceListCode: request.priceListCode, priceListCustomers: request.customers };
    if (route.replayIdempotencyDigest !== undefined) {
      return source;
    }
    return {
      ...source,
      priceListFacts: yield* readSymmyPriceListCustomersFacts(
        { admission, code: request.priceListCode, routeScope: route, rows: request.customers },
        newRequestIdentifier,
      ),
    };
  }
  if (route.replayIdempotencyDigest !== undefined) {
    return { customerGroups: request.customerGroups };
  }
  return {
    customerGroups: request.customerGroups,
    groupFacts: yield* readSymmyCustomerGroupDefinitionFacts(
      { admission, groups: request.customerGroups, routeScope: route },
      newRequestIdentifier,
    ),
  };
});

/**
 * What a durable job carries besides its key and route. Public bodies name plain ids, so their references are built
 * here for the tenant of the admitted route. The price routes carry ERP keys and what the owners hold about them
 * (403 for a price batch to a list the key may not write to), which the owner admission uses on the first
 * admission only; a new list's catalog head is read by the adapter right before the create. The products carry the price
 * list each price group code names, read the same way, and what Catalog holds for each product, unless the key is one
 * the route already admitted. The customers carry what the owners hold for those that already exist; the route
 * enrollment and the route scope the owner admission reads give it the source and the selling legal entity.
 */
/**
 * The customers with what the owners hold for those that already exist. A key the route already admitted is answered
 * from its saved job, so nothing is read from any owner for it.
 */
const customerSubmitSource = Effect.fn('SymmyGovernedDispatch.customerSubmitSource')(function* customerSource<
  Customers extends Parameters<typeof readSymmyCustomerFacts>[0]['rows'],
>(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly customers: Customers;
    readonly route: typeof SymmyRouteContextResponseSchema.Type;
  },
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  const { admission, customers, route } = input;
  if (route.replayIdempotencyDigest !== undefined) {
    return { customerFacts: { customers: [] }, customers };
  }
  return {
    customerFacts: yield* readSymmyCustomerFacts(
      { admission, routeScope: route, rows: customers },
      newRequestIdentifier,
    ),
    customers,
  };
});

const submitSource = Effect.fn('SymmyGovernedDispatch.submitSource')(function* submitSource(
  request: Parameters<SymmyIngressDispatch['submit']>[0]['request'],
  selected: { readonly route: typeof SymmyRouteContextResponseSchema.Type } | undefined,
  admission: SymmyIngressAdmission,
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  if ('categories' in request) {
    return selected === undefined
      ? yield* unavailable()
      : yield* symmyCategorySubmitSource(
          { admission, route: selected.route, rows: request.categories },
          newRequestIdentifier,
        );
  }
  if ('customers' in request) {
    return selected === undefined
      ? yield* unavailable()
      : yield* customerSubmitSource(
          { admission, customers: request.customers, route: selected.route },
          newRequestIdentifier,
        );
  }
  if ('groupCustomers' in request) {
    if (selected === undefined) {
      return yield* unavailable();
    }
    if (selected.route.replayIdempotencyDigest !== undefined) {
      return { groupCustomers: request.groupCustomers };
    }
    return {
      groupCustomerFacts: yield* readSymmyMembershipCustomerFacts(
        { admission, membershipRoute: selected.route, rows: request.groupCustomers },
        newRequestIdentifier,
      ),
      groupCustomers: request.groupCustomers,
    };
  }
  if ('products' in request) {
    if (selected === undefined) {
      return yield* unavailable();
    }
    const products = yield* mapSymmyProductsBatchRequest({ products: request.products });
    // A key the route already admitted is answered from its saved job, so nothing is read from any owner for it.
    if (selected.route.replayIdempotencyDigest !== undefined) {
      return { priceGroupFacts: [], products };
    }
    const facts = { admission, products, routeScope: selected.route };
    const source = {
      priceGroupFacts: yield* readSymmyProductPriceGroupFacts(facts, newRequestIdentifier),
      products,
    };
    const categoriesScope = acquireScopedRouteContext(
      admission,
      { routeKey: 'categoriesBatch' },
      newRequestIdentifier,
    ).pipe(
      Effect.map(({ route }) => Option.some(route)),
      // A principal with no categories route answers 403: its products report the categories they could not take.
      Effect.catchIf(
        (problem) => 'status' in problem && problem.status === 403,
        () => Effect.succeed(Option.none<typeof SymmyRouteContextResponseSchema.Type>()),
      ),
    );
    const catalog = yield* readSymmyProductCatalogFacts({ ...facts, categoriesScope }, newRequestIdentifier);
    if (Option.isNone(catalog)) {
      return source;
    }
    const held = { ...source, catalogFacts: catalog.value };
    // Only a route that enrolls the price revision reads what the lists hold; any other route only defines.
    if (!selected.route.allowedOwnerOperations.some((operation) => operation.entrypointKey === revisePrice)) {
      return held;
    }
    const priceFacts = yield* readSymmyProductPriceFacts(
      {
        admission,
        catalog: catalog.value,
        priceGroups: source.priceGroupFacts,
        priceReadScope: acquireScopedRouteContext(admission, { routeKey: 'priceLists' }, newRequestIdentifier).pipe(
          Effect.map(({ route }) => route),
        ),
        products,
        routeScope: selected.route,
      },
      newRequestIdentifier,
    );
    return { ...held, priceFacts };
  }
  if ('priceBatch' in request || 'priceLists' in request) {
    if (selected === undefined) {
      return yield* unavailable();
    }
    const source = 'priceBatch' in request ? { priceBatch: request.priceBatch } : { priceLists: request.priceLists };
    // A key the route already admitted is answered from its saved job, so nothing is read from any owner for it.
    if (selected.route.replayIdempotencyDigest !== undefined) {
      return { ...source, priceFacts: { lists: [], prices: [], variants: [] } };
    }
    // The reads need the scope of the route that enrolls them: the price list route for a list and its prices,
    // the products route for the Catalog source a stock card code is bound to.
    const borrowed = (routeKey: 'priceLists' | 'productsBatch') =>
      acquireScopedRouteContext(admission, { routeKey }, newRequestIdentifier).pipe(Effect.map(({ route }) => route));
    const priceFacts = yield* readSymmyPriceFacts(
      {
        admission,
        catalogScope: borrowed('productsBatch'),
        lists:
          'priceBatch' in request
            ? [{ code: request.priceBatch.priceListCode, prices: request.priceBatch.prices }]
            : request.priceLists.map(({ code, prices }) => ({ code, prices: prices ?? [] })),
        listsMustExist: 'priceBatch' in request,
        priceReadScope: borrowed('priceLists'),
        routeScope: selected.route,
      },
      newRequestIdentifier,
    );
    return { ...source, priceFacts };
  }
  return 'fixtureId' in request
    ? { fixtureId: request.fixtureId }
    : { contractVersion: request.contractVersion, plan: request.plan };
});

const resolveRoute = Effect.fn('SymmyGovernedDispatch.routeContext')(function* routeContext(
  admission: SymmyIngressAdmission,
  request: Exclude<
    | Parameters<SymmyIngressDispatch['submit']>[0]['request']
    | Parameters<SymmyIngressDispatch['apply']>[0]['request']
    | Parameters<SymmyIngressDispatch['read']>[0]['request'],
    { readonly route: 'job' }
  >,
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  const selector =
    'code' in request
      ? yield* decodeSymmySourceSelector(request.code).pipe(Effect.mapError(selectorProblem))
      : undefined;
  const input = selector === undefined ? { routeKey: request.route } : { code: selector.code, routeKey: request.route };
  if ('idempotencyKey' in request && request.idempotencyKey !== undefined) {
    Object.assign(input, { replayIdempotencyKey: request.idempotencyKey });
  }
  const prepared = yield* acquireScopedRouteContext(admission, input, newRequestIdentifier);
  const selectedCode =
    selector !== undefined && 'code' in request
      ? Option.some(yield* verifySelectedSource(selector, prepared.route))
      : Option.none<string>();
  return { ...prepared, selectedCode };
});

export const makeSymmyGovernedDispatch = (
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
  projectRegions?: (
    input: Parameters<typeof projectSymmyRegionsWithCrypto>[0],
    acquire: Parameters<typeof projectSymmyRegionsWithCrypto>[1],
  ) => ReturnType<typeof projectSymmyRegionsWithCrypto>,
): SymmyIngressDispatch => ({
  apply: Effect.fn('SymmyGovernedDispatch.apply')(function* apply({
    admission,
    request,
  }: Parameters<SymmyIngressDispatch['apply']>[0]) {
    const prepared = yield* resolveRoute(admission, request, newRequestIdentifier);
    const scoped = Option.isSome(prepared.scoped)
      ? prepared.scoped.value
      : yield* acquireSymmyReadAssertion(admission, symmyAudience, prepared.route.legalEntityId);
    const source = yield* syncAdmissionSource(request, prepared.route, admission, newRequestIdentifier);
    const payload = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema)({
      ...source,
      idempotencyKey: request.idempotencyKey ?? (yield* newRequestIdentifier),
      routeKey: request.route,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
    const correlationId = yield* newRequestIdentifier;
    const annotations = { correlationId, operation: 'integration.symmy.admit-symmy-sync' };
    const response = yield* executeAdmitSymmySyncWithAuthorization(
      payload,
      `Bearer ${Redacted.value(scoped.assertion)}`,
      correlationId,
      {
        baseUrl: new URL(scoped.apiBaseUrl),
        compositionRevision: admission.compositionRevision,
        idempotencyKey: yield* newRequestIdentifier,
      },
    ).pipe(
      settleSymmyAdmission(syncAdmissionProblem),
      Effect.mapError(withSymmyCorrelation(correlationId)),
      Effect.annotateLogs(annotations),
    );
    // The owner answers one outcome per row. Any other count says nothing reliable about what committed.
    const sent = syncRowCount(request);
    if (response.items.length !== sent) {
      return yield* failSymmyAdmissionUnresolved('item_count_mismatch').pipe(
        Effect.mapError(withSymmyCorrelation(correlationId)),
        Effect.annotateLogs(annotations),
      );
    }
    return response.items;
  }, Effect.mapError(refusedWrite)),
  poll: Effect.fn('SymmyGovernedDispatch.poll')(function* poll({
    admission,
    request,
  }: Parameters<SymmyIngressDispatch['poll']>[0]) {
    const baseUrl = yield* resolveRelayBase(admission.apiBaseUrl);
    const requestIdentifier = yield* newRequestIdentifier;
    const result = yield* executeSymmyJobStatusWithAuthorization(
      { jobId: request.id },
      `Bearer ${Redacted.value(admission.assertion)}`,
      requestIdentifier,
      { baseUrl, compositionRevision: admission.compositionRevision },
    ).pipe(
      Effect.mapError((error) =>
        Match.value(error._tag).pipe(
          Match.when('SymmyJobStatusAuthenticationProblem', () => authenticationRequired),
          Match.when('SymmyJobStatusForbiddenProblem', () => forbidden),
          Match.when('SymmyJobStatusNotFoundProblem', () => symmyFixtureJobNotFoundProblem),
          Match.orElse(() => symmyUnavailableProblem),
        ),
      ),
    );
    if (result.jobId !== request.id) {
      return yield* unavailable();
    }
    if (result.phase === 'admitted' || result.phase === 'running') {
      return 'items' in result ? { items: result.items, phase: result.phase } : { phase: result.phase };
    }
    if (result.phase === 'blocked') {
      return { items: result.items, phase: result.phase };
    }
    if (!EffectArray.isReadonlyArrayNonEmpty(result.items)) {
      return yield* unavailable();
    }
    return { items: result.items, phase: result.phase === 'indeterminate' ? 'indeterminate' : 'completed' };
  }),
  read: Effect.fn('SymmyGovernedDispatch.read')(function* read({
    admission,
    request,
  }: Parameters<SymmyIngressDispatch['read']>[0]) {
    if (request.route === 'adminOrders') {
      const { route: scope } = yield* resolveRoute(admission, request, newRequestIdentifier);
      return yield* readSymmyOrders({ admission, query: request.query, scope }, newRequestIdentifier);
    }
    const query = request.query ?? {};
    if (query.sourceRecordId !== undefined) {
      return yield* Effect.fail(symmyInvalidProblem);
    }
    if (query.contractVersion !== 'INTERNAL_C14') {
      return yield* unavailable();
    }
    const { route } = yield* resolveRoute(admission, request, newRequestIdentifier);
    if (request.route === 'adminCustomers') {
      yield* requireReadOperation(
        route,
        'commerce.customer-context',
        'commerce.customer-context.api.customer-profile-source-page',
      );
      return yield* projectSymmySourceCustomers(route, query, admission, newRequestIdentifier);
    }
    if (request.route === 'adminProducts') {
      yield* requireReadOperation(route, 'commerce.catalog', 'commerce.catalog.api.catalog-source-product-page');
      return yield* projectSymmySourceProducts(route, query, admission, newRequestIdentifier);
    }
    if (request.route === 'priceLists') {
      yield* requireReadOperation(
        route,
        priceGroupModule,
        'pricing.price-group-catalog.api.price-group-source-associations',
      );
      yield* requireReadOperation(route, priceGroupModule, 'pricing.price-group-catalog.api.price-group-definition');
      return yield* projectSymmySourcePriceLists(route, query, admission, newRequestIdentifier);
    }
    if (request.route === 'adminRegions') {
      if (projectRegions === undefined) {
        return yield* unavailable();
      }
      if (
        query.code !== undefined ||
        query.afterRecordId !== undefined ||
        query.priceLimit !== undefined ||
        query.priceOffset !== undefined
      ) {
        return yield* Effect.fail(symmyInvalidProblem);
      }
      if (route.legalEntityId === undefined) {
        return yield* Effect.fail(symmyUnsupportedProblem('projection_not_configured'));
      }
      yield* requireReadOperation(
        route,
        'commerce.market-catalog',
        'commerce.market-catalog.api.current-market-catalog',
      );
      yield* requireReadOperation(route, 'commerce.pricing', 'commerce.pricing.api.current-supported-currencies');
      const configuration = yield* Config.schema(
        Schema.fromJsonString(SymmyRegionsProjectionConfigurationSchema),
        'ONTOS_SYMMY_REGIONS_PROJECTION',
      ).pipe(Effect.catchTag('ConfigError', () => Effect.fail(symmyUnsupportedProblem('projection_not_configured'))));
      const scope = yield* Schema.decodeUnknownEffect(SymmyRegionsProjectionScopeSchema)({
        issuerId: route.issuerId,
        legalEntityId: route.legalEntityId,
        route: { integrationRouteId: route.routeId, tenantId: route.tenantId },
        sourceNamespace: route.sourceNamespace,
      }).pipe(Effect.catchTag('SchemaError', unavailable));
      return yield* projectRegions(
        {
          compositionRevision: admission.compositionRevision,
          configuration,
          page: { limit: query.limit ?? 50, offset: query.offset ?? 0, q: query.q },
          scope,
        },
        ({ audience, legalEntityId }) => acquireSymmyReadAssertion(admission, audience, legalEntityId),
      ).pipe(
        Effect.catchTag('SymmyRegionsProjectionError', (error) =>
          Effect.fail(
            Match.value(error.reason).pipe(
              Match.when('owner_authentication_required', () => authenticationRequired),
              Match.when('owner_forbidden', () => forbidden),
              Match.whenOr('currency_absent', 'unsupported_jurisdiction', 'market_missing', () =>
                symmyUnsupportedProblem('owner_field_not_supported'),
              ),
              Match.whenOr('configuration_invalid', 'source_scope_mismatch', () =>
                symmyUnsupportedProblem('projection_not_configured'),
              ),
              Match.orElse(() => symmyUnavailableProblem),
            ),
          ),
        ),
      );
    }
    return yield* unavailable();
  }),
  submit: Effect.fn('SymmyGovernedDispatch.submit')(function* submit({
    admission,
    request,
  }: Parameters<SymmyIngressDispatch['submit']>[0]) {
    const needsRoute =
      Object.hasOwn(SYMMY_FIXTURE_ROUTES, request.route) ||
      'priceLists' in request ||
      'priceBatch' in request ||
      'categories' in request ||
      'customers' in request ||
      'groupCustomers' in request ||
      'products' in request ||
      Schema.is(Schema.toType(SymmyInternalPlanPayloadSchema))(request) ||
      ('code' in request && Schema.is(SymmyEncodedSourceCodeSchema)(request.code));
    const selected = needsRoute ? yield* resolveRoute(admission, request, newRequestIdentifier) : undefined;
    const scopedAdmission = yield* selected === undefined
      ? Effect.succeed(admission)
      : Option.match(selected.scoped, {
          onNone: () => acquireSymmyReadAssertion(admission, symmyAudience, selected.route.legalEntityId),
          onSome: Effect.succeed,
        });
    const baseUrl =
      selected === undefined
        ? yield* resolveRelayBase(scopedAdmission.apiBaseUrl)
        : new URL(scopedAdmission.apiBaseUrl);
    const requestIdentifier = yield* newRequestIdentifier;
    const transportKey = yield* newRequestIdentifier;
    const { idempotencyKey, route } = request;
    const basePayload = {
      ...(yield* submitSource(request, selected, admission, newRequestIdentifier)),
      idempotencyKey,
      routeKey: route,
    };
    const selectedCode = selected === undefined ? Option.none<string>() : selected.selectedCode;
    const payload =
      'code' in request ? { ...basePayload, code: Option.getOrElse(selectedCode, () => request.code) } : basePayload;
    // The client encodes before it sends, so a payload it cannot encode is refused here, while nothing is sent.
    yield* Schema.encodeUnknownEffect(AdmitSymmyJobPayloadSchema)(payload).pipe(
      Effect.catchTag('SchemaError', unavailable),
    );
    const annotations = { correlationId: requestIdentifier, operation: 'integration.symmy.admit-symmy-job' };
    const { jobId } = yield* executeAdmitSymmyJobWithAuthorization(
      payload,
      `Bearer ${Redacted.value(scopedAdmission.assertion)}`,
      requestIdentifier,
      { baseUrl, compositionRevision: admission.compositionRevision, idempotencyKey: transportKey },
    ).pipe(
      settleSymmyAdmission(jobAdmissionProblem),
      Effect.mapError(withSymmyCorrelation(requestIdentifier)),
      Effect.annotateLogs(annotations),
    );
    return yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId).pipe(
      Effect.catchTag('SchemaError', () =>
        failSymmyAdmissionUnresolved('job_id_unreadable').pipe(
          Effect.mapError(withSymmyCorrelation(requestIdentifier)),
          Effect.annotateLogs(annotations),
        ),
      ),
    );
  }, Effect.mapError(refusedWrite)),
});

export const SymmyGovernedDispatchLive = Layer.effect(
  SymmyGovernedDispatch,
  Effect.gen(function* symmyGovernedDispatchLayer() {
    const crypto = yield* SecureRandom.SecureRandom;
    return makeSymmyGovernedDispatch(crypto.uuidV4(), (input, acquire) =>
      projectSymmyRegionsWithCrypto(input, acquire, crypto),
    );
  }),
);
