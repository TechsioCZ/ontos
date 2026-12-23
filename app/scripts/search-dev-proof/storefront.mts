import { Clock, DateTime, Duration, Effect, Exit, Option, Redacted, Ref, Result, Schema, ScopedRef } from 'effect';
import type { seedSkuOnly } from './text-products.mts';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { decodeJwt } from 'jose';

import {
  GatewayContextV2ClaimsSchema,
  STOREFRONT_ACCESS_TOKEN_USE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontProductsDetailResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/products.ts';
import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { StorefrontClientTokenResponseSchema } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  EndApplicabilityBindingPayloadSchema,
  RetireRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import type { CreateRuleResultSchema } from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { assortmentMeaningFingerprint } from '../../verticals/assortment/shared/domain/policy-fingerprint.ts';
import { executeEndApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/end-applicability-binding-action-client.ts';
import { executeRetireRuleWithAuthorization } from '../../verticals/assortment/src/api/retire-rule-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmGtinPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { CreateProductUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import { DecideProductTypeUnnecessaryPayloadSchema } from '../../verticals/catalog/shared/actions/decide-product-type-unnecessary.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import { validateGtin } from '../../verticals/catalog/shared/domain/commercial-code.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeConfirmGtinWithAuthorization } from '../../verticals/catalog/src/api/confirm-gtin-action-client.ts';
import { executeCreateProductUnitWithAuthorization } from '../../verticals/catalog/src/api/create-product-unit-action-client.ts';
import { executeDecideProductTypeUnnecessaryWithAuthorization } from '../../verticals/catalog/src/api/decide-product-type-unnecessary-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { executeSetProductUnitTargetDivisibilityWithAuthorization } from '../../verticals/catalog/src/api/set-product-unit-target-divisibility-action-client.ts';
import { ownerRefused, stepFailed } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { DevProofConfig, PeerScope, StorefrontClient } from './config.mts';
import { STOREFRONT_CLIENT_NEED } from './config.mts';
import { matchesExactCode, runCodeSpelling, runExactCodeChecks, seedExactCodes } from './exact-codes.mts';
import {
  SHELL_API,
  consistentFirstPage,
  decodeAnswer,
  exchange,
  httpStatusField,
  problemOf,
  statusField,
} from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields } from './report.mts';
import {
  OWNER_ACTOR,
  STOREFRONT_LOCALE,
  idempotencyKey,
  ownerStep,
  productFacts,
  reason,
  seedProduct,
} from './seed.mts';
import type { SeededProduct } from './seed.mts';
import { unpublishedCodes, runLeakSuite } from './leak.mts';
import { runLinkChecks } from './links.mts';
import { runOutcomeChecks } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { runQuestionBoundChecks } from './questions.mts';
import { typedPrefix } from './staff.mts';

/*
 * Commerce storefront search on DEV, exactly as a storefront backend asks it: a Storefront Client token from the
 * Shell's OAuth 2.0 token endpoint (client_credentials, the client's managed API key as HTTP Basic), then the three
 * public Search routes of the Commerce Storefront API edge (`POST /storefront/v1/product-searches`, `/searches`,
 * `/search-suggestions`, the question only ever in the JSON body, `ontos-channel: B2C`). The run's own Product is
 * made ACTIVE in Catalog and published by Assortment on the registered storefront, as demo-owner through the owners'
 * governed Actions; the first listing that finds it measures freshness, and a Catalog rename of its storefront name
 * must reach the lane that already serves it. A poll is reported with its attempts and elapsed time.
 */

const STOREFRONT_PRODUCT = 'storefront product';
const SHELL = 'shell-super-app';
const shellOwner = 'shell-super-app';
const revokeStep = 'owner api key revoke';
const PHASE = 'storefront';
const ASSORTMENT = 'assortment';
const CATALOG_MODULE = 'commerce.catalog';
const CATALOG_PRODUCT = 'commerce.catalog.product';
const CATALOG = 'catalog';
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));
const POLL_INTERVAL = Duration.seconds(1);
const ROUTES = {
  full: '/storefront/v1/searches',
  listing: '/storefront/v1/product-searches',
  suggestions: '/storefront/v1/search-suggestions',
} as const;
export type StorefrontRoute = keyof typeof ROUTES;

export const STOREFRONT_EDGE_NEED =
  'The Commerce Storefront API edge with its Search routes (search.list, search.full, search.suggestions, search.preview) mounted and ' +
  'routed on DEV at <shell>/commerce-storefront-api-api/storefront/v1/… (today the Shell answers 302 to its locale ' +
  'page there), with the module credential the app host provisions for it at boot ' +
  '(scripts/zerops/provision-module-credentials.mts), which the Shell binds through its attested enrolment.';
export const TOKEN_ENDPOINT_NEED =
  'The Shell storefront token endpoint (/shell-super-app-api/auth/oauth2/token) serving client_credentials on DEV ' +
  '(today it answers 503).';

/** One Storefront Client token: the client's managed API key authenticates with HTTP Basic (RFC 6749 2.3.1). */
export const issueToken = (config: DevProofConfig, client: StorefrontClient) =>
  Effect.gen(function* token() {
    const http = yield* HttpClient.HttpClient;
    const answer = yield* exchange(
      http,
      HttpClientRequest.post(`${config.shellOrigin}${SHELL_API}/auth/oauth2/token`).pipe(
        HttpClientRequest.basicAuth(
          encodeURIComponent(client.clientId),
          Redacted.make(encodeURIComponent(Redacted.value(client.secret))),
        ),
        HttpClientRequest.bodyUrlParams({
          grant_type: 'client_credentials',
          legal_entity_id: client.sellingLegalEntityId,
        }),
      ),
    );
    return {
      answer: { ...answer, body: '' },
      token: answer.status === 200 ? decodeAnswer(StorefrontClientTokenResponseSchema, answer) : Option.none(),
    };
  });

/** A token is used for at most this long: well inside its 300 s lifetime, so no request carries an expired one. */
const TOKEN_REUSE = Duration.seconds(240);

// Local decoding can only veto a mismatch. The real edge authenticates each storefront request.
export const bearerRevision = (
  issued: { readonly answer: Exchange; readonly token: Option.Option<{ readonly access_token: string }> },
  client: {
    readonly clientId: string;
    readonly sellingLegalEntityId: string;
    readonly storefrontAppId: string;
    readonly storefrontApplicationId: string;
  },
  tenant: DevProofConfig['demoTenant'],
  build: string,
  nowMs: number,
) => {
  const claims = issued.token.pipe(
    Option.flatMap(Option.liftThrowable(({ access_token }) => decodeJwt(access_token))),
    Option.flatMap(Schema.decodeUnknownOption(GatewayContextV2ClaimsSchema, { onExcessProperty: 'error' })),
    Option.getOrUndefined,
  );
  return issued.answer.status === 200 &&
    client.sellingLegalEntityId === tenant.legalEntityId &&
    claims?.tokenUse === STOREFRONT_ACCESS_TOKEN_USE &&
    claims.iat * 1000 <= nowMs &&
    claims.exp * 1000 > nowMs + Duration.toMillis(TOKEN_REUSE) &&
    claims.targetBuildMarker === build &&
    claims.principal.tenantId === tenant.tenantId &&
    claims.principal.legalEntityId === client.sellingLegalEntityId &&
    claims.principal.principalId === client.clientId &&
    claims.principal.trustedStorefrontId === client.storefrontAppId &&
    claims.principal.trustedStorefrontResourceId === client.storefrontApplicationId
    ? claims.compositionRevision
    : undefined;
};

export type PinnedConfig = DevProofConfig & {
  readonly pin: { readonly buildMarker: string; readonly compositionRevision: string };
};

const checkedToken = <T extends { readonly access_token: string }, R>(
  issue: Effect.Effect<{ readonly answer: Exchange; readonly token: Option.Option<T> }, never, R>,
  client: Parameters<typeof bearerRevision>[1],
  tenant: DevProofConfig['demoTenant'],
  pin: PinnedConfig['pin'],
) =>
  Effect.gen(function* validateToken() {
    const issued = yield* issue;
    const now = yield* Clock.currentTimeMillis;
    const valid =
      pin.buildMarker !== '' &&
      pin.compositionRevision !== '' &&
      bearerRevision(issued, client, tenant, pin.buildMarker, now) === pin.compositionRevision;
    return { answer: { ...issued.answer, body: '' }, token: valid ? issued.token : Option.none<T>() };
  });

const pinnedToken = (config: PinnedConfig, client: StorefrontClient) =>
  checkedToken(issueToken(config, client), client, config.demoTenant, config.pin);

/** The request of one storefront Search route with the client's token; the question is the JSON body only. */
const edgePost = (config: DevProofConfig, path: string, token: Redacted.Redacted, body: JsonBody) =>
  HttpClientRequest.post(`${config.storefrontApi}${path}`).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setHeader('ontos-channel', 'B2C'),
    HttpClientRequest.bodyJsonUnsafe(body),
  );

export const edgeRequest = (config: DevProofConfig, route: StorefrontRoute, token: Redacted.Redacted, body: JsonBody) =>
  edgePost(config, ROUTES[route], token, body);

/** The public question of a route: a page of at most 24 Products, or the suggestions of the text typed so far. */
export const questionOf = (route: StorefrontRoute, query: string) =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query } : { limit: 24, locale: STOREFRONT_LOCALE, query };

export const filteredQuestionOf = (query: string, categoryId: string) => ({
  facets: true,
  filters: { categoryIds: [categoryId] },
  limit: 24,
  locale: STOREFRONT_LOCALE,
  query,
});

// These probes all submit nonblank text. Empty-query and disabled replies cannot prove absence.
const strict = { onExcessProperty: 'error' } as const;
const decodeListing = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const decodeFull = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const decodeSuggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);

const consistentTotal = (page: {
  readonly items: readonly unknown[];
  readonly nextCursor?: string;
  readonly total?: number;
}) => consistentFirstPage(page.items.length, page.total, page.nextCursor);

interface ProductAnswer {
  readonly completeListing: boolean;
  readonly facets?: (typeof StorefrontProductSearchResultsSchema.Type)['facets'];
  readonly fields: ProofFields;
  readonly productIds: readonly string[];
  readonly products: readonly { readonly name: string; readonly productId: string }[];
}

export const matchesProduct = (
  page: ProductAnswer,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
) => {
  const hits = page.products.filter(({ productId }) => productId === target.productId);
  return hits.length === 1 && hits[0]?.name === target.productName;
};

export const productsOf = (route: StorefrontRoute, answer: Exchange): Option.Option<ProductAnswer> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === 'listing') {
    return decodeListing(answer.body).pipe(
      Option.filter(consistentTotal),
      Option.map((page) => ({
        completeListing: page.nextCursor === undefined && page.total === page.items.length,
        facets: page.facets,
        fields: { items: page.items.length, state: page.state, total: page.total ?? null },
        productIds: page.items.map(({ productId }) => productId),
        products: page.items,
      })),
    );
  }
  if (route === 'full') {
    return decodeFull(answer.body).pipe(
      Option.filter((page) => consistentTotal(page.products)),
      Option.map((page) => ({
        completeListing: false,
        fields: {
          categories: page.categories.state,
          content: page.content.state,
          items: page.products.items.length,
          state: page.state,
          total: page.products.total ?? null,
        },
        productIds: page.products.items.map(({ productId }) => productId),
        products: page.products.items,
      })),
    );
  }
  return decodeSuggestions(answer.body).pipe(
    Option.map((page) => {
      const products = page.groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items : []));
      return {
        completeListing: false,
        fields: {
          groups: page.groups.map(({ group }) => group).join(',') || 'none',
          products: products.length,
          state: page.state,
        },
        productIds: products.map(({ productId }) => productId),
        products,
      };
    }),
  );
};

const matchesFilteredListing = (
  page: ProductAnswer,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  categoryId: string,
): boolean => {
  if (
    !page.completeListing ||
    page.facets?.state !== 'ready' ||
    page.products.length !== 1 ||
    !matchesProduct(page, target)
  ) {
    return false;
  }
  const groups = page.facets.items.filter(({ key }) => key.kind === 'category');
  const [group] = groups;
  if (
    groups.length !== 1 ||
    group?.kind !== 'values' ||
    page.facets.items.some(
      (facet) =>
        facet.kind === 'values' &&
        facet.values.some(({ value }) => (value.kind === 'category') !== (facet.key.kind === 'category')),
    )
  ) {
    return false;
  }
  // Prospective counts add the value to the filter. Adding the already selected Category leaves membership unchanged.
  const selected = group.values.filter(({ value }) => value.kind === 'category' && value.categoryId === categoryId);
  return selected.length === 1 && selected[0]?.count === page.products.length;
};

export const judgeFilteredAnswer = (
  answer: Exchange,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  categoryId: string,
): boolean => Option.exists(productsOf('listing', answer), (page) => matchesFilteredListing(page, target, categoryId));

const StorefrontExpectationSchema = Schema.Literals(['present', 'absent']);
type StorefrontExpectation = typeof StorefrontExpectationSchema.Type;

/** An old-name miss proves removal only when the listing includes every result. */
export const judgeStorefrontAnswer = (
  route: StorefrontRoute,
  answer: Exchange,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  expectation: StorefrontExpectation,
) =>
  productsOf(route, answer).pipe(
    Option.map(({ completeListing, fields, products }) => {
      const hits = products.filter(({ productId }) => productId === target.productId);
      const currentName = hits.length === 1 && hits[0]?.name === target.productName;
      return {
        fields: { ...fields, currentName, hits: hits.length },
        passes: expectation === 'present' ? currentName : completeListing && hits.length === 0,
      };
    }),
  );

const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/** A fresh Tenant-context assertion of demo-owner's API key: Assortment runs its Actions in the Tenant context. */
export const tenantContext = (session: StaffSession, apiKey: Redacted.Redacted, audience: string, step: string) =>
  Effect.gen(function* issueTenantContext() {
    const context = yield* issueApiKeyGatewayContext(
      { audience, compositionRevision: session.compositionRevision },
      { apiKey, baseUrl: `${session.shellOrigin}${SHELL_API}`, requestCorrelation: yield* newId },
    ).pipe(Effect.mapError(() => ownerRefused(PHASE, step, SHELL, 'Gateway credential issuance failed')));
    return {
      baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    } satisfies OwnerCallContext;
  });

export const tenantRef = (session: StaffSession, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: session.tenantId,
});

// A single, stable piece unit per DEV tenant. The Catalog payload and its idempotency key do not change between runs.
const PIECE_ID = '05769239-acac-4036-a650-8bbc5d74d8f4';
export const readyForDetail = (runId: string, session: StaffSession, product: SeededProduct) =>
  Effect.gen(function* prepareDetail() {
    const run = { runId, session };
    const { productId, variantId } = product;
    const revision = yield* Ref.make(product.revision);
    const { axisRevision, productRevision, variantRevision } = yield* activateProduct(run, {
      productId,
      revision,
      step: STOREFRONT_PRODUCT,
      variantId,
    });
    if (variantRevision === undefined) {
      return yield* stepFailed(PHASE, STOREFRONT_PRODUCT, 'a confirmed Variant revision', 'absent');
    }
    const owner = { audience: CATALOG, phase: PHASE, session } as const;
    const { unit } = yield* governedAction({
      ...owner,
      candidate: {
        code: 'D26-KS',
        evidenceRefs: [`${OWNER_ACTOR}:${PIECE_ID}`],
        label: 'Kus',
        reason: 'Shared piece unit for DEV storefront search proofs',
        rule: { rounding: 'DOWN', step: '1' },
        unitRef: tenantRef(session, CATALOG_MODULE, 'commerce.catalog.product-unit', PIECE_ID),
      },
      execute: executeCreateProductUnitWithAuthorization,
      idempotencyKey: idempotencyKey({ runId: PIECE_ID }, 'storefront piece'),
      schema: CreateProductUnitPayloadSchema,
      step: 'storefront piece',
    });
    const productRef = tenantRef(session, CATALOG_MODULE, CATALOG_PRODUCT, productId);
    const variantRef = tenantRef(session, CATALOG_MODULE, 'commerce.catalog.variant', variantId);
    const evidence = { evidenceRefs: [`${OWNER_ACTOR}:${runId}`], reason: reason(run) };
    yield* governedAction({
      ...owner,
      candidate: {
        ...evidence,
        divisible: false,
        expectedSources: {
          product: { resourceRef: productRef, revision: productRevision },
          variant: { resourceRef: variantRef, revision: variantRevision },
        },
        target: { targetId: variantId, targetType: variantRef.resourceType, tenantId: session.tenantId, unit },
      },
      execute: executeSetProductUnitTargetDivisibilityWithAuthorization,
      idempotencyKey: idempotencyKey(run, 'storefront variant unit'),
      schema: SetProductUnitTargetDivisibilityPayloadSchema,
      step: 'storefront variant unit',
    });
    yield* governedAction({
      ...owner,
      candidate: {
        ...evidence,
        decisionState: 'CONFIRMED',
        expectedAxisRevision: axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: productRevision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variantId}:${variantRevision}`],
        productRef,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      },
      execute: executeDecideProductTypeUnnecessaryWithAuthorization,
      idempotencyKey: idempotencyKey(run, 'storefront product type'),
      schema: DecideProductTypeUnnecessaryPayloadSchema,
      step: 'storefront product type',
    });
    return { productRevision, unitId: unit.resourceId, variantId };
  });

/** Recheck the actual public destination, not a staff read or the cached Search name. */
const openProduct = (config: PinnedConfig, client: StorefrontClient, product: SeededProduct, marker: string) =>
  Effect.gen(function* openDetail() {
    const issued = yield* pinnedToken(config, client);
    const step = `open the guest detail for "${marker}"`;
    if (Option.isNone(issued.token)) {
      return yield* record(
        check(PHASE, step, 'FAIL', { expected: 'a storefront token', ...statusField(issued.answer) }),
      );
    }
    const answer = yield* exchange(
      yield* HttpClient.HttpClient,
      HttpClientRequest.get(`${config.storefrontApi}/storefront/v1/products/${product.productId}`).pipe(
        HttpClientRequest.bearerToken(Redacted.make(issued.token.value.access_token)),
        HttpClientRequest.setHeader('ontos-channel', 'B2C'),
        HttpClientRequest.setUrlParams({ locale: STOREFRONT_LOCALE, marketId: client.marketId }),
      ),
    );
    const matches = Option.exists(
      decodeAnswer(StorefrontProductsDetailResponseSchema, answer),
      (detail) =>
        detail.productId === product.productId &&
        detail.locale === STOREFRONT_LOCALE &&
        detail.name === productFacts(marker, product.ordinal).name &&
        detail.variants.some(({ unitId, variantId }) => variantId === product.variantId && unitId === PIECE_ID),
    );
    return yield* record(
      check(PHASE, step, matches && answer.status === 200 ? 'PASS' : 'FAIL', {
        expected: 'the current public Product, localized name, Variant and piece unit',
        fields: { elapsedMs: Math.round(answer.elapsedMs), matches },
        ...statusField(answer),
      }),
    );
  });

/** Capture construction as well as execution. Never inspect a defect or let diagnostics replace its cause. */
export const publishAssortment = <Rule, E, R, A, E2, R2>(
  createRule: () => Effect.Effect<Rule, E, R>,
  createBinding: (rule: Rule) => Effect.Effect<A, E2, R2>,
) =>
  Effect.suspend(createRule).pipe(
    Effect.tapDefect(() => Effect.exit(record(check(PHASE, 'assortment create rule', 'BLOCKED')))),
    Effect.flatMap((rule) =>
      Effect.suspend(() => createBinding(rule)).pipe(
        Effect.tapDefect(() => Effect.exit(record(check(PHASE, 'assortment create binding', 'BLOCKED')))),
      ),
    ),
  );

// The bracket masks interruption during acquisition and release. Only the timed request may be cancelled.
const ownerKeyCall = <A, E, R>(request: () => Effect.Effect<A, E, R>) =>
  Effect.suspend(request).pipe(Effect.interruptible, Effect.timeout(Duration.seconds(15)), Effect.exit);

const cleanupUnconfirmed = (problem: string) =>
  record(
    check('cleanup', revokeStep, 'FAIL', {
      expected: 'the issued binding disabled with no cleanup pending',
      fields: { problem: `cleanup unconfirmed: ${problem}` },
    }),
  );

/** demo-owner's own API key for the Tenant-context Assortment Actions, revoked again once they are done. */
export const withOwnerApiKey = <A, E, R>(
  runId: string,
  session: StaffSession,
  publish: (apiKey: Redacted.Redacted) => Effect.Effect<A, E, R>,
) => {
  const run = { runId };
  const acquire = Effect.gen(function* issueOwnerKey() {
    const issued = yield* ownerKeyCall(() =>
      session.client.identity.issueSelfApiKey({
        headers: { 'idempotency-key': idempotencyKey(run, 'owner api key') },
        payload: { name: `dev-proof-${runId.replaceAll('-', '').slice(0, 20)}` },
      }),
    );
    if (Exit.isFailure(issued)) {
      yield* cleanupUnconfirmed('issuance did not return a confirmed binding');
      return yield* ownerRefused(PHASE, 'owner api key', shellOwner, 'issuance unconfirmed');
    }
    return issued.value;
  });
  return Effect.acquireUseRelease(
    acquire,
    ({ secret }) =>
      Effect.timeoutOrElse(publish(secret), {
        duration: Duration.seconds(45),
        orElse: () => ownerRefused(PHASE, 'storefront publication', ASSORTMENT, 'publication timed out'),
      }),
    ({ authBindingId, secret }) =>
      Effect.gen(function* revokeOwnerKey() {
        const revoked = yield* ownerKeyCall(() =>
          session.client.identity.setSelfApiKeyStatus({
            headers: { 'idempotency-key': idempotencyKey(run, revokeStep) },
            payload: { authBindingId, expectedStatus: 'active', newStatus: 'revoked', reason: reason(run) },
          }),
        );
        if (
          Exit.isFailure(revoked) ||
          revoked.value.authBindingId !== authBindingId ||
          revoked.value.enabled ||
          revoked.value.cleanupPending
        ) {
          yield* cleanupUnconfirmed('revocation did not confirm the disabled binding');
          yield* ownerRefused(PHASE, revokeStep, shellOwner, 'cleanup unconfirmed');
        }
      }).pipe(Effect.ensuring(Effect.sync(() => Redacted.wipeUnsafe(secret)))),
  );
};

interface RetirementGuard {
  readonly productId: string;
  readonly retired: ReadonlySet<string>;
}

/** Register each receipt immediately. Scope closes newest first, so even a failed binding leaves a rule retirement. */
export const trackRemoval = <E, R>(
  created: boolean,
  step: string,
  remove: Effect.Effect<boolean, E, R>,
  guard?: RetirementGuard,
) =>
  created
    ? Effect.addFinalizer(() =>
        Effect.gen(function* cleanup() {
          // A finalizer cannot be interrupted, so an owner that never answers must not hold the run open.
          const result = yield* Effect.exit(
            (guard && !guard.retired.has(guard.productId) ? Effect.succeed(false) : remove).pipe(
              Effect.timeout(Duration.seconds(60)),
            ),
          );
          yield* record(
            check(
              'cleanup',
              `run's Assortment rules removed: ${step}`,
              Exit.isSuccess(result) && result.value ? 'PASS' : 'FAIL',
            ),
          );
        }),
      )
    : Effect.void;

const defaultPublication = { channel: 'B2C', label: 'storefront' } as const;
const trackRule = (
  runId: string,
  session: StaffSession,
  stableCode: string,
  rule: typeof CreateRuleResultSchema.Type,
  businessKey: Redacted.Redacted | undefined,
  guard?: RetirementGuard,
) =>
  Effect.gen(function* register() {
    const run = { runId };
    const { initialRuleRevisionRef: revision, stableRuleRef } = rule;
    const expectedBasisFingerprint = assortmentMeaningFingerprint({
      latestRevisionId: revision.sourceRef.resourceId,
      latestRevisionNumber: Number(revision.revision),
      retired: false,
      stableCode,
    });
    const step = `retire ${stableRuleRef.resourceId}`;
    const retireRule = (key: Redacted.Redacted) =>
      Effect.gen(function* retire() {
        const receipt = yield* governedAction({
          audience: ASSORTMENT,
          candidate: {
            effectiveAt: yield* isoNow,
            expectedBasisFingerprint,
            provenanceRef: `${OWNER_ACTOR}:${runId}`,
            reason: reason(run),
            stableRuleRef,
          },
          context: tenantContext(session, key, ASSORTMENT, step),
          execute: executeRetireRuleWithAuthorization,
          idempotencyKey: idempotencyKey(run, step),
          phase: PHASE,
          schema: RetireRulePayloadSchema,
          session,
          step,
        });
        return receipt.retired && receipt.stableRuleRef.resourceId === stableRuleRef.resourceId;
      });
    yield* trackRemoval(
      rule.created,
      step,
      businessKey === undefined
        ? withOwnerApiKey(`retire-${stableRuleRef.resourceId}`, session, retireRule)
        : retireRule(businessKey),
      guard,
    );
  });
/** Every publication uses the same governed lifecycle. Fingerprints describe only the original create basis. */
export const publishOnStorefront = (
  runId: string,
  session: StaffSession,
  apiKey: Redacted.Redacted,
  client: StorefrontClient,
  productId: string,
  scope:
    | { readonly channel: 'B2C'; readonly effect?: 'ALLOW'; readonly label: string }
    | {
        readonly channel: 'B2C' | 'B2B';
        readonly counterpartyId?: never;
        readonly effect: 'ALLOW' | 'DENY';
        readonly label: string;
        readonly retired: ReadonlySet<string>;
      }
    | {
        readonly channel: 'B2B';
        readonly counterpartyId?: string | undefined;
        readonly effect?: 'ALLOW';
        readonly label: string;
      } = defaultPublication,
  issued?: OwnerCallContext,
) => {
  const ruleStep = `${scope.label} rule`;
  const bindingStep = `${scope.label} binding`;
  const { effect } = scope;
  const guard = 'retired' in scope ? { productId, retired: scope.retired } : undefined;
  const counterpartyId = scope.channel === 'B2B' ? scope.counterpartyId : undefined;
  const prefix = scope.channel === 'B2B' ? 'b2b-' : '';
  const stableCode =
    effect === undefined
      ? `${OWNER_ACTOR}-${productId}`
      : `${OWNER_ACTOR}-${prefix}${effect.toLowerCase()}-${productId}`;

  const run = { runId };
  return publishAssortment(
    () =>
      Effect.gen(function* createRule() {
        const rule = yield* governedAction({
          audience: ASSORTMENT,
          candidate: {
            effect: effect ?? 'ALLOW',
            provenanceRef: `${OWNER_ACTOR}:${runId}`,
            purpose: 'VISIBILITY',
            reason: reason(run),
            selector: {
              kind: 'PRODUCT',
              productRef: tenantRef(session, CATALOG_MODULE, CATALOG_PRODUCT, productId),
            },
            stableCode,
          },
          context: issued === undefined ? tenantContext(session, apiKey, ASSORTMENT, ruleStep) : Effect.succeed(issued),
          execute: executeCreateRuleWithAuthorization,
          idempotencyKey: idempotencyKey(run, ruleStep),
          phase: PHASE,
          schema: CreateRulePayloadSchema,
          session,
          step: ruleStep,
        });
        yield* trackRule(runId, session, stableCode, rule, scope.channel === 'B2B' ? apiKey : undefined, guard);
        return rule;
      }),
    (rule) =>
      Effect.gen(function* createBinding() {
        const effectiveFrom = yield* isoNow;
        const binding = yield* governedAction({
          audience: ASSORTMENT,
          candidate: {
            audience:
              counterpartyId === undefined
                ? { kind: 'SHARED' }
                : {
                    kind: 'SUBJECT',
                    subject: {
                      counterpartyRef: tenantRef(
                        session,
                        'party.registry',
                        'party.registry.counterparty',
                        counterpartyId,
                      ),
                      kind: 'COUNTERPARTY',
                    },
                  },
            commercialScope: {
              channelRef: tenantRef(session, 'commerce.channel', 'commerce.channel.channel', scope.channel),
              commerceMarketRef: tenantRef(
                session,
                'commerce.market-catalog',
                'commerce.market-catalog.market',
                client.marketId,
              ),
              sellingLegalEntityRef: tenantRef(
                session,
                'core.identity',
                'core.identity.legal-entity',
                client.sellingLegalEntityId,
              ),
              storefrontRef: tenantRef(
                session,
                'commerce.storefront-registry',
                'commerce.storefront-registry.storefront-application',
                client.storefrontApplicationId,
              ),
            },
            effectiveFrom,
            provenanceRef: `${OWNER_ACTOR}:${runId}`,
            reason: reason(run),
            ruleRevisionRef: rule.initialRuleRevisionRef,
          },
          context: ownerCallContext(session, PHASE, bindingStep, ASSORTMENT),
          execute: executeCreateApplicabilityBindingWithAuthorization,
          idempotencyKey: idempotencyKey(run, bindingStep),
          phase: PHASE,
          schema: CreateApplicabilityBindingPayloadSchema,
          session,
          step: bindingStep,
        });
        const { applicabilityBindingRef } = binding;
        const expectedBasisFingerprint = assortmentMeaningFingerprint({
          bindingKind: counterpartyId === undefined ? 'SHARED' : 'SUBJECT',
          channelResourceId: scope.channel,
          customerGroupResourceId: null,
          effectiveFrom,
          marketResourceId: client.marketId,
          ruleRevisionId: rule.initialRuleRevisionRef.sourceRef.resourceId,
          storefrontResourceId: client.storefrontApplicationId,
          subjectKind: counterpartyId === undefined ? null : 'COUNTERPARTY',
          subjectResourceId: counterpartyId ?? null,
        });
        const step = `end ${applicabilityBindingRef.resourceId}`;
        yield* trackRemoval(
          binding.created,
          step,
          Effect.gen(function* end() {
            const receipt = yield* governedAction({
              audience: ASSORTMENT,
              candidate: {
                applicabilityBindingRef,
                effectiveAt: yield* isoNow,
                expectedBasisFingerprint,
                provenanceRef: `${OWNER_ACTOR}:${runId}`,
                reason: reason(run),
              },
              context: ownerCallContext(session, PHASE, step, ASSORTMENT),
              execute: executeEndApplicabilityBindingWithAuthorization,
              idempotencyKey: idempotencyKey(run, step),
              phase: PHASE,
              schema: EndApplicabilityBindingPayloadSchema,
              session,
              step,
            });
            return receipt.ended && receipt.applicabilityBindingRef.resourceId === applicabilityBindingRef.resourceId;
          }),
          guard,
        );
        return binding;
      }),
  );
};

/** The run Variant's codes: a dashed SKU `SKU-00<n>` and a GS1-valid GTIN-13, both unique to the run. */
interface RunCodes {
  readonly gtin: string;
  readonly sku: string;
}

const runCodes = (millis: number): RunCodes => {
  const digits = String(millis).padStart(9, '0').slice(-9);
  const stem = `859${digits}`;
  const gtin =
    ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']
      .map((digit) => `${stem}${digit}`)
      .find((code) => validateGtin(code).status === 'VALID') ?? `${stem}0`;
  return { gtin, sku: `SKU-00${digits.slice(-7)}` };
};

/**
 * Catalog: the run Variant gets a SKU and a confirmed GTIN, and both become guest lookup keys. A storefront finds a
 * Product by a code only when Catalog grants that code LOOKUP for B2C guest discovery, on a Variant whose identity
 * it grants too: without that grant the Variant is no public member and carries no code.
 */
const assignCodes = (runId: string, session: StaffSession, product: SeededProduct, codes: RunCodes) =>
  Effect.gen(function* assign() {
    const run = { runId };
    const evidenceRef = `${OWNER_ACTOR}:${runId}`;
    const target = { kind: 'VARIANT' as const, tenantId: session.tenantId, variantId: product.variantId };
    yield* governedAction({
      audience: CATALOG,
      candidate: { code: codes.sku, evidenceRefs: [evidenceRef], expectedRevision: 0, reason: reason(run), target },
      execute: executeAssignSkuWithAuthorization,
      idempotencyKey: idempotencyKey(run, 'storefront sku'),
      phase: PHASE,
      schema: AssignSkuPayloadSchema,
      session,
      step: 'storefront sku',
    });
    const effectiveAt = yield* isoNow;
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        attributionEvidenceRef: evidenceRef,
        code: codes.gtin,
        effectiveAt,
        expectedRevision: 0,
        reason: reason(run),
        target,
      },
      execute: executeConfirmGtinWithAuthorization,
      idempotencyKey: idempotencyKey(run, 'storefront gtin'),
      phase: PHASE,
      schema: ConfirmGtinPayloadSchema,
      session,
      step: 'storefront gtin',
    });
    return yield* governedAction({
      audience: CATALOG,
      candidate: {
        // These synthetic codes may be found, explained and shown. Identity is a separate decision.
        changes: (
          [
            ['SKU', 'LOOKUP'],
            ['SKU', 'MATCH'],
            ['SKU', 'DISPLAY'],
            ['GTIN', 'LOOKUP'],
            ['GTIN', 'MATCH'],
            ['GTIN', 'DISPLAY'],
            ['VARIANT_IDENTITY', 'DISPLAY'],
          ] as const
        ).map(([field, use]) => ({
          decision: {
            effectiveFrom: effectiveAt,
            revision: 1,
            state: 'GRANTED' as const,
            target: {
              field,
              memberVariantId: product.variantId,
              resourceId: product.variantId,
              resourceType: 'commerce.catalog.variant',
              scope: 'B2C_GUEST_DISCOVERY' as const,
              tenantId: session.tenantId,
            },
            use,
          },
          evidenceRefs: [evidenceRef],
          expectedRevision: 0,
          kind: 'FIELD_GRANT' as const,
        })),
        reason: reason(run),
      },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      idempotencyKey: idempotencyKey(run, 'storefront code lookup'),
      phase: PHASE,
      schema: GovernDiscoveryAuthorityPayloadSchema,
      session,
      step: 'storefront code lookup',
    });
  });

/** The typed starts of the run's codes: the SKU in lower case up to and past its dash, and the GTIN's leading digits. */
const codePrefixes = (codes: RunCodes) => ({
  gtin: codes.gtin.slice(0, 10),
  sku: codes.sku.toLowerCase().slice(0, 11),
});

const checkExactCodes = (config: PinnedConfig, client: StorefrontClient, product: SeededProduct, codes: RunCodes) =>
  Effect.gen(function* exactCodes() {
    const issued = yield* pinnedToken(config, client);
    if (Option.isNone(issued.token)) {
      return yield* record(
        check(PHASE, 'exact codes', 'FAIL', { expected: 'a storefront token', ...statusField(issued.answer) }),
      );
    }
    const bearer = Redacted.make(issued.token.value.access_token);
    const http = yield* HttpClient.HttpClient;
    for (const [kind, query] of [
      ['SKU', codes.sku],
      ['GTIN', codes.gtin],
    ] as const) {
      for (const route of ['listing', 'full', 'suggestions'] as const) {
        const answer = yield* exchange(http, edgeRequest(config, route, bearer, questionOf(route, query)));
        const matches = matchesExactCode(route, answer, product, kind);
        yield* record(
          check(PHASE, `${route} exact ${kind} discloses the assigned Variant`, matches ? 'PASS' : 'FAIL', {
            expected: 'current code match ranked first, with the exact disclosed Variant',
            fields: { matches },
            ...statusField(answer),
          }),
        );
      }
    }
    return yield* Effect.void;
  });

interface PollOutcome {
  readonly answer?: Exchange;
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly fields: ProofFields;
  /** Answers of the poll other than HTTP 200, e.g. a 503 while a lane catches up: availability during the wait. */
  readonly non200: number;
  readonly passes: boolean;
  /** Attempts that got no HTTP answer at all. Each is a fault of its own; the poll still runs to its bound. */
  readonly transportFailures: number;
}

/** A successful final read cannot erase an interruption during a rename. */
export const renameResult = (outcome: PollOutcome): PollOutcome => ({
  ...outcome,
  passes: outcome.passes && outcome.non200 === 0,
});

export const oldNameGone = (productId: string) => (ids: readonly string[], page: ProductAnswer) =>
  page.completeListing && !ids.includes(productId);

export const timedBearer = <R,>(
  issue: Effect.Effect<Parameters<typeof bearerRevision>[0], never, R>,
  client: Parameters<typeof bearerRevision>[1],
  tenant: DevProofConfig['demoTenant'],
  pin?: PinnedConfig['pin'],
): Effect.Effect<Redacted.Redacted, Exchange, R> =>
  pin === undefined || pin.buildMarker === '' || pin.compositionRevision === ''
    ? Effect.fail({ body: '', elapsedMs: 0, status: null })
    : checkedToken(issue, client, tenant, pin).pipe(
        Effect.flatMap(({ answer, token }) =>
          Option.isSome(token) ? Effect.succeed(Redacted.make(token.value.access_token)) : Effect.fail(answer),
        ),
      );

export const issueBearer = (config: PinnedConfig, client: StorefrontClient, scope?: PeerScope) =>
  timedBearer(
    issueToken(config, client),
    client,
    scope === 'tenant' ? config.otherTenant : config.demoTenant,
    config.pin,
  );

const PREVIEW_ROUTE = '/storefront/v1/search-previews';

/**
 * One Guest preview as a storefront backend asks it: a fresh Storefront Client token, then the staff member's receipt
 * and the exact request it was issued for, in the JSON body only. None when the Shell issues no token: the route was
 * never asked.
 */
export const askPreview = (config: PinnedConfig, client: StorefrontClient, body: JsonBody) =>
  Effect.gen(function* preview() {
    const token = yield* Effect.option(issueBearer(config, client));
    if (Option.isNone(token)) {
      return Option.none<Exchange>();
    }
    return Option.some(
      yield* exchange(yield* HttpClient.HttpClient, edgePost(config, PREVIEW_ROUTE, token.value, body)),
    );
  });

const wipeBearer = (token: Redacted.Redacted) =>
  Effect.sync(() => {
    Redacted.wipeUnsafe(token);
  });

// A single sequential reader owns the scope. Replacing the bearer immediately closes the previous generation.
export const scopedBearer = <R,>(issue: Effect.Effect<Redacted.Redacted, Exchange, R>) =>
  Effect.gen(function* openBearerScope() {
    const acquire = Effect.gen(function* acquireBearer() {
      const started = yield* Clock.currentTimeMillis;
      // ScopedRef.set masks interruption. Let the deadline cancel issuance, but protect cleanup registration.
      const bearer = yield* Effect.acquireRelease(Effect.interruptible(issue), wipeBearer);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (elapsedMs >= Duration.toMillis(TOKEN_REUSE)) {
        return yield* Effect.fail({ body: '', elapsedMs, status: null });
      }
      return { bearer, renewAt: started + Duration.toMillis(TOKEN_REUSE) };
    });
    const current = yield* ScopedRef.make<Option.Option<Effect.Success<typeof acquire>>>(Option.none);
    return Effect.gen(function* nextBearer() {
      const cached = yield* ScopedRef.get(current);
      if (Option.isSome(cached) && (yield* Clock.currentTimeMillis) < cached.value.renewAt) {
        return cached.value.bearer;
      }
      yield* ScopedRef.set(current, acquire.pipe(Effect.map(Option.some)));
      return (yield* ScopedRef.get(current).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie)).bearer;
    });
  });

export const pollSearch = <R,>(
  route: StorefrontRoute,
  holds: (productIds: readonly string[], page: ProductAnswer) => boolean,
  timeout: Duration.Duration | 'once',
  issue: Effect.Effect<Redacted.Redacted, Exchange, R>,
  search: (bearer: Redacted.Redacted) => Effect.Effect<Exchange>,
) =>
  Effect.scoped(
    Effect.gen(function* poll() {
      const started = yield* Clock.monotonicTimeNanos;
      const elapsed = Clock.monotonicTimeNanos.pipe(Effect.map((now) => Number(now - started) / 1_000_000));
      const limit = timeout === 'once' ? Infinity : Duration.toMillis(timeout);
      const statuses = new Set<string>();
      let attempts = 0;
      let non200 = 0;
      let transportFailures = 0;
      let previous: Exchange | undefined;
      const result = (elapsedMs: number, fields: ProofFields, passes: boolean, answer?: Exchange): PollOutcome => {
        const outcome = {
          attempts,
          elapsedMs,
          fields: { ...fields, statuses: [...statuses].toSorted().join(',') },
          non200,
          passes,
          transportFailures,
        };
        return answer === undefined ? outcome : { ...outcome, answer };
      };
      const expired = (ms: number) => result(ms, { problem: 'freshness timeout' }, false);
      const next = yield* scopedBearer(issue);
      const read = Effect.gen(function* readUntilReady() {
        for (;;) {
          const beforeToken = yield* elapsed;
          if (beforeToken >= limit) {
            return expired(beforeToken);
          }
          const bearer = yield* Effect.result(next);
          const beforeSearch = yield* elapsed;
          if (beforeSearch >= limit) {
            return expired(beforeSearch);
          }
          if (Result.isFailure(bearer)) {
            return result(
              beforeSearch,
              { credentialStatus: bearer.failure.status, problem: 'credential refused' },
              false,
              previous,
            );
          }
          attempts += 1;
          const answer = yield* search(bearer.success);
          previous = answer;
          const { status } = answer;
          statuses.add(status === null ? 'none' : String(status));
          if (status === null) {
            transportFailures += 1;
          } else if (status !== 200) {
            non200 += 1;
          }
          const products = productsOf(route, answer);
          const passes = Option.exists(products, (page) => holds(page.productIds, page));
          const ms = yield* elapsed;
          if (ms >= limit) {
            return expired(ms);
          }
          // Retry valid misses, 5xx and lost answers while the lane builds. Never wait out malformed answers or refusals.
          const retryable = Option.isSome(products) || status === null || (status >= 500 && status < 600);
          if (passes || !retryable || timeout === 'once') {
            const fields = Option.isSome(products) ? products.value.fields : { problem: problemOf(answer) };
            return result(ms, fields, passes, answer);
          }
          yield* Effect.sleep(POLL_INTERVAL);
        }
      });
      // One budget covers credentials, retry sleeps and in-flight Search requests.
      if (timeout === 'once') {
        return yield* read;
      }
      const ms = yield* elapsed;
      if (ms >= limit) {
        return expired(ms);
      }
      return yield* Effect.timeoutOrElse(read, {
        duration: Duration.millis(limit - ms),
        orElse: () => elapsed.pipe(Effect.map(expired)),
      });
    }),
  );

export const pollRoute = (
  config: PinnedConfig,
  client: StorefrontClient,
  route: StorefrontRoute,
  query: string,
  holds: (productIds: readonly string[], page: ProductAnswer) => boolean,
  timeout: Duration.Duration | 'once',
) =>
  Effect.gen(function* pollRouteWithClient() {
    const http = yield* HttpClient.HttpClient;
    return yield* pollSearch(route, holds, timeout, issueBearer(config, client), (bearer) =>
      exchange(http, edgeRequest(config, route, bearer, questionOf(route, query))),
    );
  });

/** The poll's own check, then a separate FAIL for any attempt that got no answer: a real fault the report keeps. */
const recordPoll = (step: string, expected: string, query: string, outcome: PollOutcome) =>
  Effect.gen(function* recordOutcome() {
    yield* record(
      check(PHASE, step, outcome.passes ? 'PASS' : 'FAIL', {
        expected,
        fields: {
          ...outcome.fields,
          attempts: outcome.attempts,
          elapsedMs: Math.round(outcome.elapsedMs),
          non200: outcome.non200,
          query,
          transportFailures: outcome.transportFailures,
        },
        ...httpStatusField(outcome.answer?.status ?? null),
      }),
    );
    if (outcome.transportFailures > 0) {
      yield* record(
        check(PHASE, `${step}: attempts without an HTTP answer`, 'FAIL', {
          expected: 'every poll attempt answered by the storefront edge',
          fields: { attempts: outcome.attempts, transportFailures: outcome.transportFailures },
        }),
      );
    }
    return outcome.passes;
  });

/**
 * Records a freshness poll (which also needs every answer meanwhile to be HTTP 200) and, separately, any attempt that
 * got no answer. Answers whether the expected state was seen: only then may timed reads search for it.
 */
export const awaitServing = <E, R>(
  step: string,
  expected: string,
  query: string,
  poll: Effect.Effect<PollOutcome, E, R>,
) =>
  Effect.gen(function* awaitListing() {
    const outcome = yield* poll;
    yield* recordPoll(step, expected, query, renameResult(outcome));
    return outcome.passes;
  });

/**
 * A Guest reader for the proof's question suites, on the same release-pinned bearer as every storefront read. A
 * refused renewal answers the read with its refusal, so a suite never mistakes it for an answer. None without a token.
 */
export const openGuestReader = (config: PinnedConfig, client: StorefrontClient, scope?: PeerScope) =>
  Effect.gen(function* guestReader() {
    const next = yield* scopedBearer(issueBearer(config, client, scope));
    if (Result.isFailure(yield* Effect.result(next))) {
      return Option.none<GuestRead>();
    }
    const read: GuestRead = (route, body) =>
      Effect.gen(function* guestRead() {
        const bearer = yield* Effect.result(next);
        if (Result.isFailure(bearer)) {
          return bearer.failure;
        }
        return yield* exchange(yield* HttpClient.HttpClient, edgeRequest(config, route, bearer.success, body));
      });
    return Option.some(read);
  });

export const withGuestReader = <A, E, R>(
  config: PinnedConfig,
  client: StorefrontClient,
  suites: (read: GuestRead) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    openGuestReader(config, client).pipe(
      Effect.flatMap((reader) =>
        Option.isSome(reader) ? suites(reader.value).pipe(Effect.map(Option.some)) : Effect.succeed(Option.none<A>()),
      ),
    ),
  );

const guestSuite = <A, E, R>(
  config: PinnedConfig,
  client: StorefrontClient,
  suite: string,
  run: (read: GuestRead) => Effect.Effect<A, E, R>,
) =>
  withGuestReader(config, client, run).pipe(
    Effect.tap((done) =>
      Option.isNone(done)
        ? record(check(PHASE, suite, 'BLOCKED', { expected: 'a release-pinned Storefront Client token' }))
        : Effect.void,
    ),
  );

type CodeSearch = readonly [StorefrontRoute, string];
const hiddenSearches = (prefixes: ReturnType<typeof codePrefixes>): readonly CodeSearch[] => [
  ['listing', prefixes.sku],
  ['suggestions', prefixes.sku],
  ['listing', prefixes.gtin],
];
const foundSearches = (prefixes: ReturnType<typeof codePrefixes>): readonly CodeSearch[] => [
  ['listing', prefixes.sku],
  ['suggestions', prefixes.sku],
  ['full', prefixes.sku],
  ['listing', prefixes.gtin],
  ['suggestions', prefixes.gtin],
];

/** Each search by a code's start: the Product among the answer's products (`present`), or absent with HTTP 200. */
const codeSearches = (
  config: PinnedConfig,
  client: StorefrontClient,
  productId: string,
  searches: readonly CodeSearch[],
  present: boolean,
  timeout: Duration.Duration,
) =>
  Effect.forEach(
    searches,
    ([route, query]) =>
      Effect.gen(function* search() {
        const holds = (ids: readonly string[]) => ids.includes(productId) === present;
        const outcome = yield* pollRoute(config, client, route, query, holds, timeout);
        yield* recordPoll(
          present
            ? `${route} finds the run Product by the start of its code "${query}"`
            : `${route} never names the unpublished Product for "${query}"`,
          present ? `${productId} among the products` : `${productId} absent, HTTP 200`,
          query,
          present ? outcome : { ...outcome, passes: outcome.passes && outcome.answer?.status === 200 },
        );
      }),
    { discard: true },
  );

/**
 * Catalog gives the active, still unpublished run Variant its codes; no storefront search by their start may name the
 * Product yet. A lane still catching up on the activation answers 503 meanwhile, so each search waits for its 200.
 */
const codesWhileUnpublished = (
  config: PinnedConfig,
  client: StorefrontClient,
  run: { readonly runId: string; readonly session: StaffSession },
  product: SeededProduct,
  codes: RunCodes,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* unpublished() {
    const coded = yield* ownerStep(
      PHASE,
      `catalog gives the run Variant SKU ${codes.sku} and GTIN ${codes.gtin}, both guest lookup keys`,
      assignCodes(run.runId, run.session, product, codes),
      () => ({ gtin: codes.gtin, sku: codes.sku, variantId: product.variantId }),
    );
    if (Option.isSome(coded)) {
      yield* codeSearches(config, client, product.productId, hiddenSearches(codePrefixes(codes)), false, timeout);
    }
    return coded;
  });

export const pollFilteredListing = (
  config: PinnedConfig,
  target: StorefrontProofResult,
  categoryId: string,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* filteredListing() {
    const http = yield* HttpClient.HttpClient;
    const question = filteredQuestionOf(target.query, categoryId);
    return yield* pollSearch(
      'listing',
      (_ids, page) => matchesFilteredListing(page, target, categoryId),
      timeout,
      issueBearer(config, target.client),
      (bearer) => exchange(http, edgeRequest(config, 'listing', bearer, question)),
    );
  });

export interface StorefrontProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly freshnessTimeout: Duration.Duration;
  readonly product: Option.Option<SeededProduct>;
  /** Renames the run Category the Product is assigned to, a shared Catalog change, after the Product rename. */
  readonly renameCategory: Option.Option<
    (marker: string) => Effect.Effect<unknown, HarnessStepError, HttpClient.HttpClient>
  >;
  readonly runId: string;
  /** How long the served lane is left alone before the rename, so its seal is older than the catch-up bound. */
  readonly sealAge: Duration.Duration;
  readonly seedSkuOnly: typeof seedSkuOnly;
  readonly token: string;
}

export interface StorefrontProofResult {
  readonly assignedCategoryId?: string;
  readonly client: StorefrontClient;
  readonly productId: string;
  readonly productName: string;
  /** The run's Product's current word on the storefront, which the timings search for. */
  readonly query: string;
}

const edgeUnavailable = (answer: Exchange | undefined) => answer?.status === 404 || answer?.status === 302;

// A current SKU with a unique target and a SKU shared with a package require distinct Products.
const provePackageCodes = (input: StorefrontProofInput, session: StaffSession, client: StorefrontClient) =>
  Effect.gen(function* packageCodes() {
    const runId = `${input.runId}-packages`;
    const token = `${input.token}pkg`;
    const seeded = yield* seedProduct({ runId, session, token });
    if (Option.isNone(seeded)) {
      return;
    }
    const { product } = seeded.value;
    const activated = yield* ownerStep(
      PHASE,
      `activate package Product ${product.productId}`,
      Effect.gen(function* activate() {
        const revision = yield* Ref.make(product.revision);
        yield* activateProduct(
          { runId, session },
          { productId: product.productId, revision, step: STOREFRONT_PRODUCT, variantId: product.variantId },
        );
        return yield* Ref.get(revision);
      }),
      (revision) => ({ revision, variantId: product.variantId }),
    );
    if (Option.isNone(activated)) {
      return;
    }
    const codes = yield* seedExactCodes({
      product,
      productRevision: activated.value,
      runId,
      session,
      token: input.token,
    });
    yield* guestSuite(input.config, client, 'hidden package Product', (read) =>
      Effect.gen(function* hiddenCodes() {
        const timeout = input.freshnessTimeout;
        yield* runLeakSuite(read, { marker: product.marker, productId: product.productId }, timeout);
        const visible = yield* input.seedSkuOnly({ client, read, runId, session, timeout }, input.token);
        yield* unpublishedCodes(read, visible, codes, product);
      }),
    );
    if (Option.isNone(codes)) {
      yield* record(check(PHASE, 'exact code checks', 'BLOCKED', { expected: 'the run codes seeded in Catalog' }));
      return;
    }
    const published = yield* ownerStep(
      PHASE,
      `publish package Product ${product.productId}`,
      withOwnerApiKey(runId, session, (apiKey) =>
        publishOnStorefront(runId, session, apiKey, client, product.productId),
      ),
      () => ({ marketId: client.marketId, storefrontApplicationId: client.storefrontApplicationId }),
    );
    if (Option.isNone(published)) {
      return;
    }
    yield* guestSuite(input.config, client, 'package and historical codes', (read) =>
      Effect.gen(function* packageLinks() {
        const hits = yield* runExactCodeChecks(read, product, codes.value, input.freshnessTimeout);
        yield* runCodeSpelling(read, product, codes.value);
        yield* runLinkChecks(
          read,
          { ...product, productName: productFacts(product.marker, product.ordinal).name },
          hits,
        );
      }),
    );
  });

export const runStorefrontProof = (input: StorefrontProofInput) =>
  Effect.gen(function* storefrontProof() {
    const { config } = input;
    if (Option.isNone(config.storefrontClient)) {
      yield* record(check(PHASE, 'storefront search', 'MISSING', { expected: 'a registered DEV Storefront Client' }));
      yield* needOnDev(STOREFRONT_CLIENT_NEED);
      return Option.none<StorefrontProofResult>();
    }
    const client = config.storefrontClient.value;
    const issued = yield* pinnedToken(config, client);
    yield* record(
      check(PHASE, 'storefront client token (client_credentials)', Option.isSome(issued.token) ? 'PASS' : 'FAIL', {
        expected: 'HTTP 200 with a Bearer access token',
        fields: Option.match(issued.token, {
          onNone: () => ({ clientId: client.clientId, problem: problemOf(issued.answer) }),
          onSome: (token) => ({ clientId: client.clientId, expiresIn: token.expires_in, tokenType: token.token_type }),
        }),
        ...statusField(issued.answer),
      }),
    );
    if (Option.isNone(issued.token)) {
      if (issued.answer.status === 503) {
        yield* needOnDev(TOKEN_ENDPOINT_NEED);
      }
      return Option.none<StorefrontProofResult>();
    }
    if (Option.isNone(input.product) || Option.isNone(input.actor)) {
      yield* record(check(PHASE, 'storefront serves the run Product', 'BLOCKED', { expected: 'the run Product' }));
      return Option.none<StorefrontProofResult>();
    }
    const product = input.product.value;
    const session = input.actor.value;
    const targetFor = (query: string): StorefrontProofResult => {
      const seeded = {
        client,
        productId: product.productId,
        productName: productFacts(query, product.ordinal).name,
        query,
      };
      return product.assignedCategoryId === undefined
        ? seeded
        : { ...seeded, assignedCategoryId: product.assignedCategoryId };
    };
    const initial = targetFor(product.marker);
    const found = (_ids: readonly string[], page: ProductAnswer) => matchesProduct(page, initial);
    const activated = yield* ownerStep(
      PHASE,
      `catalog prepares product ${product.productId} for guest detail`,
      readyForDetail(input.runId, session, product),
      (ready) => ready,
    );
    const codes = runCodes(yield* Clock.currentTimeMillis);
    // Catalog admits codes only on an active Variant: the Product is active now but not yet published.
    const coded = Option.isNone(activated)
      ? Option.none()
      : yield* codesWhileUnpublished(
          config,
          client,
          { runId: input.runId, session },
          product,
          codes,
          input.freshnessTimeout,
        );
    // While Catalog has made the Product ACTIVE and Assortment has not published it, the Guest may not see it anywhere.
    if (Option.isSome(activated)) {
      const { assignedCategoryId, marker, productId } = product;
      yield* guestSuite(config, client, 'hidden Product leak suite', (read) =>
        runLeakSuite(
          read,
          assignedCategoryId === undefined
            ? { marker, productId }
            : { categoryId: assignedCategoryId, marker, productId },
          input.freshnessTimeout,
        ),
      );
    }
    const published = Option.isNone(activated)
      ? Option.none()
      : yield* ownerStep(
          PHASE,
          `assortment publishes product ${product.productId} on ${client.storefrontAppId}`,
          withOwnerApiKey(input.runId, session, (apiKey) =>
            publishOnStorefront(input.runId, session, apiKey, client, product.productId),
          ),
          () => ({ marketId: client.marketId, storefrontApplicationId: client.storefrontApplicationId }),
        );
    if (Option.isNone(published)) {
      return Option.none<StorefrontProofResult>();
    }

    // Freshness: from the publication to the first listing that names the Product by its word.
    const fresh = yield* pollRoute(config, client, 'listing', product.marker, found, input.freshnessTimeout);
    yield* recordPoll(
      `listing finds the run Product "${product.marker}"`,
      `${product.productId} among the items`,
      product.marker,
      fresh,
    );
    if (!fresh.passes) {
      if (edgeUnavailable(fresh.answer)) {
        yield* needOnDev(STOREFRONT_EDGE_NEED);
      }
      return Option.none<StorefrontProofResult>();
    }
    const full = yield* pollRoute(config, client, 'full', product.marker, found, 'once');
    yield* recordPoll(
      `full search finds the run Product "${product.marker}"`,
      `${product.productId} among the products`,
      product.marker,
      full,
    );
    const prefix = typedPrefix(product.marker);
    yield* openProduct(config, client, product, product.marker);
    const suggested = yield* pollRoute(config, client, 'suggestions', prefix, found, 'once');
    yield* recordPoll(
      `suggestions name the run Product for "${prefix}"`,
      `${product.productId} in the PRODUCTS group`,
      prefix,
      suggested,
    );
    // Once the Product is served: blank, invalid and no-results questions answer with their own outcome.
    yield* guestSuite(config, client, 'Guest answer outcomes', (read) =>
      runOutcomeChecks(read, input.token, input.freshnessTimeout),
    );
    yield* guestSuite(config, client, 'Guest question bounds', (read) =>
      runQuestionBoundChecks(read, input.token, input.freshnessTimeout),
    );
    yield* guestSuite(config, client, 'Guest result links', (read) =>
      runLinkChecks(read, {
        marker: product.marker,
        productId: product.productId,
        productName: initial.productName,
        variantId: product.variantId,
      }),
    );

    if (Option.isSome(coded)) {
      yield* checkExactCodes(config, client, product, codes);
      // Codes are found by their start as they are typed: the SKU's in any case and up to its dash, the GTIN's digits.
      yield* codeSearches(
        config,
        client,
        product.productId,
        foundSearches(codePrefixes(codes)),
        true,
        input.freshnessTimeout,
      );
    }

    yield* provePackageCodes(input, session, client);

    // The catch-up window runs from the unapplied change, not from the seal: let the seal age past it first.
    if (Duration.isGreaterThan(input.sealAge, Duration.zero)) {
      yield* Effect.logInfo(`waiting ${Duration.format(input.sealAge)} so the served lane's seal is old`);
      yield* Effect.sleep(input.sealAge);
    }
    // A Catalog rename of the storefront name reaches the lane that already serves the Product.
    const renamed = recordMarker(input.token, product.ordinal, true);
    const renameDone = yield* ownerStep(
      PHASE,
      `catalog renames product "${product.marker}" → "${renamed}"`,
      governedAction({
        audience: 'catalog',
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${input.runId}`],
          expectedRevision: 1,
          facts: productFacts(renamed, product.ordinal),
          locale: STOREFRONT_LOCALE,
          productRef: tenantRef(session, CATALOG_MODULE, CATALOG_PRODUCT, product.productId),
          reason: reason({ runId: input.runId }),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey({ runId: input.runId }, 'storefront rename'),
        phase: PHASE,
        schema: SetProductLocalizedFactsPayloadSchema,
        session,
        step: 'storefront rename',
      }),
      () => ({ locale: STOREFRONT_LOCALE, productId: product.productId }),
    );
    // Timed reads start only once a poll has seen the state they search for. A poll that never saw it blocks them.
    const finish = (served: StorefrontProofResult) =>
      Effect.gen(function* readiness() {
        if (served.assignedCategoryId === undefined) {
          return Option.some(served);
        }
        const filtered = yield* pollFilteredListing(config, served, served.assignedCategoryId, input.freshnessTimeout);
        const ready = yield* recordPoll(
          'category-filtered listing is ready before timing',
          `only ${served.productId} with its current name, explicit total one and ready selected Category count one`,
          served.query,
          filtered,
        );
        if (ready) {
          return Option.some(served);
        }
        // Without a ready filtered listing the filter timing is blocked; the other routes were already seen serving.
        const { client: servedClient, productId, productName, query } = served;
        return Option.some<StorefrontProofResult>({ client: servedClient, productId, productName, query });
      });
    if (Option.isNone(renameDone)) {
      return yield* finish(initial);
    }
    // Searched every second from the rename on: the lane keeps answering 200 while Catalog's change catches up.
    const current = targetFor(renamed);
    const foundRenamed = (_ids: readonly string[], page: ProductAnswer) => matchesProduct(page, current);
    const every200 = `${product.productId} among the items, every answer meanwhile HTTP 200`;
    let served = yield* awaitServing(
      `rename reaches the served lane: "${renamed}" finds the Product`,
      every200,
      renamed,
      pollRoute(config, client, 'listing', renamed, foundRenamed, input.freshnessTimeout),
    );
    yield* openProduct(config, client, product, renamed);
    yield* awaitServing(
      `old name "${product.marker}" no longer finds the Product`,
      `${product.productId} absent from a complete listing, every answer meanwhile HTTP 200`,
      product.marker,
      pollRoute(config, client, 'listing', product.marker, oldNameGone(product.productId), input.freshnessTimeout),
    );
    if (Option.isSome(input.renameCategory)) {
      // This checks listing continuity, not whether the lane has been re-sealed.
      const categoryRenamed = recordMarker(input.token, product.ordinal + 10, true);
      const sharedDone = yield* ownerStep(
        PHASE,
        `catalog renames the run category (shared change) → "${categoryRenamed}"`,
        input.renameCategory.value(categoryRenamed),
        () => ({ shared: true }),
      );
      if (Option.isSome(sharedDone)) {
        served =
          (yield* awaitServing(
            `after the category rename the listing serves "${renamed}" again`,
            every200,
            renamed,
            pollRoute(config, client, 'listing', renamed, foundRenamed, input.freshnessTimeout),
          )) && served;
      }
    }
    return served ? yield* finish(current) : Option.none<StorefrontProofResult>();
  });
