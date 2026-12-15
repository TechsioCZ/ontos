import { Clock, DateTime, Duration, Effect, Option, Redacted, Ref, Schedule, ScopedRef } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { StorefrontProductsDetailResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/products.ts';
import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { StorefrontClientTokenResponseSchema } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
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
import { describeFailure, ownerRefused, stepFailed } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { DevProofConfig, StorefrontClient } from './config.mts';
import { STOREFRONT_CLIENT_NEED } from './config.mts';
import { matchesExactCode } from './exact-codes.mts';
import { SHELL_API, decodeAnswer, exchange, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, productFacts, reason } from './seed.mts';
import type { SeededProduct } from './seed.mts';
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

const PHASE = 'storefront';
const ASSORTMENT = 'assortment';
const CATALOG_MODULE = 'commerce.catalog';
const CATALOG_PRODUCT = 'commerce.catalog.product';
const RULE_STEP = 'storefront rule';
const BINDING_STEP = 'storefront binding';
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
  'The Commerce Storefront API edge with its Search routes (search.list, search.full, search.suggestions) mounted and ' +
  'routed on DEV at <shell>/commerce-storefront-api-api/storefront/v1/… (today the Shell answers 302 to its locale ' +
  'page there), with its module credential bound in the Shell (ONTOS_GATEWAY_MODULE_BINDINGS).';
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
    return { answer, token: decodeAnswer(StorefrontClientTokenResponseSchema, answer) };
  });

/** The request of one storefront Search route with the client's token; the question is the JSON body only. */
export const edgeRequest = (config: DevProofConfig, route: StorefrontRoute, token: Redacted.Redacted, body: JsonBody) =>
  HttpClientRequest.post(`${config.storefrontApi}${ROUTES[route]}`).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setHeader('ontos-channel', 'B2C'),
    HttpClientRequest.bodyJsonUnsafe(body),
  );

/** The public question of a route: a page of at most 24 Products, or the suggestions of the text typed so far. */
export const questionOf = (route: StorefrontRoute, query: string) =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query } : { limit: 24, locale: STOREFRONT_LOCALE, query };

/** The Product ids an answer of a route names, and the answer's key fields. */
export const productsOf = (
  route: StorefrontRoute,
  answer: Exchange,
): Option.Option<{
  readonly fields: ProofFields;
  readonly productIds: readonly string[];
}> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === 'listing') {
    return decodeAnswer(StorefrontProductSearchResponseSchema, answer).pipe(
      Option.map((page) =>
        page.state === 'results'
          ? {
              fields: { items: page.items.length, state: page.state, total: page.total ?? null },
              productIds: page.items.map(({ productId }) => productId),
            }
          : { fields: { state: page.state }, productIds: [] },
      ),
    );
  }
  if (route === 'full') {
    return decodeAnswer(StorefrontSearchResponseSchema, answer).pipe(
      Option.map((page) =>
        page.state === 'results'
          ? {
              fields: {
                categories: page.categories.state,
                content: page.content.state,
                items: page.products.items.length,
                state: page.state,
                total: page.products.total ?? null,
              },
              productIds: page.products.items.map(({ productId }) => productId),
            }
          : { fields: { state: page.state }, productIds: [] },
      ),
    );
  }
  return decodeAnswer(StorefrontSearchSuggestionsResponseSchema, answer).pipe(
    Option.map((page) => {
      if (page.state !== 'suggestions') {
        return { fields: { state: page.state }, productIds: [] };
      }
      const products = page.groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items : []));
      return {
        fields: {
          groups: page.groups.map(({ group }) => group).join(',') || 'none',
          products: products.length,
          state: page.state,
        },
        productIds: products.map(({ productId }) => productId),
      };
    }),
  );
};

const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/** A fresh Tenant-context assertion of demo-owner's API key: Assortment runs its Actions in the Tenant context. */
const tenantContext = (session: StaffSession, apiKey: Redacted.Redacted, audience: string, step: string) =>
  Effect.gen(function* issueTenantContext() {
    const context = yield* issueApiKeyGatewayContext(
      { audience, compositionRevision: session.compositionRevision },
      { apiKey, baseUrl: `${session.shellOrigin}${SHELL_API}`, requestCorrelation: yield* newId },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, 'shell-super-app', describeFailure(error))));
    return {
      baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    } satisfies OwnerCallContext;
  });

const tenantRef = (session: StaffSession, moduleId: string, resourceType: string, resourceId: string) => ({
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
      step: 'storefront product',
      variantId,
    });
    if (variantRevision === undefined) {
      return yield* stepFailed(PHASE, 'storefront product', 'a confirmed Variant revision', 'absent');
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
const openProduct = (config: DevProofConfig, client: StorefrontClient, product: SeededProduct, marker: string) =>
  Effect.gen(function* openDetail() {
    const issued = yield* issueToken(config, client);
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

/**
 * Assortment: one VISIBILITY ALLOW rule for the Product, in the Tenant context of demo-owner's API key, and one shared
 * Binding over the storefront's scope from demo-owner's signed-in session in the selling company, as a staff member
 * creates it: Storefront Registry admits a staff Binding proof only relayed from a session.
 */
const publishOnStorefront = (
  runId: string,
  session: StaffSession,
  apiKey: Redacted.Redacted,
  client: StorefrontClient,
  productId: string,
) =>
  Effect.gen(function* publish() {
    const run = { runId };
    const rule = yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        effect: 'ALLOW',
        provenanceRef: `${OWNER_ACTOR}:${runId}`,
        purpose: 'VISIBILITY',
        reason: reason(run),
        selector: {
          kind: 'PRODUCT',
          productRef: tenantRef(session, CATALOG_MODULE, CATALOG_PRODUCT, productId),
        },
        stableCode: `${OWNER_ACTOR}-${productId}`,
      },
      context: tenantContext(session, apiKey, ASSORTMENT, RULE_STEP),
      execute: executeCreateRuleWithAuthorization,
      idempotencyKey: idempotencyKey(run, RULE_STEP),
      phase: PHASE,
      schema: CreateRulePayloadSchema,
      session,
      step: RULE_STEP,
    });
    return yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: tenantRef(session, 'commerce.channel', 'commerce.channel.channel', 'B2C'),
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
        effectiveFrom: yield* isoNow,
        provenanceRef: `${OWNER_ACTOR}:${runId}`,
        reason: reason(run),
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      context: ownerCallContext(session, PHASE, BINDING_STEP, ASSORTMENT),
      execute: executeCreateApplicabilityBindingWithAuthorization,
      idempotencyKey: idempotencyKey(run, BINDING_STEP),
      phase: PHASE,
      schema: CreateApplicabilityBindingPayloadSchema,
      session,
      step: BINDING_STEP,
    });
  });

/** demo-owner's own API key for the Tenant-context Assortment Actions, revoked again once they are done. */
const withOwnerApiKey = <A, E, R>(
  runId: string,
  session: StaffSession,
  publish: (apiKey: Redacted.Redacted) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* ownerApiKey() {
    const run = { runId };
    const issued = yield* session.client.identity
      .issueSelfApiKey({
        headers: { 'idempotency-key': idempotencyKey(run, 'owner api key') },
        payload: { name: `dev-proof-${runId.replaceAll('-', '').slice(0, 20)}` },
      })
      .pipe(
        Effect.mapError((error) => ownerRefused(PHASE, 'owner api key', 'shell-super-app', describeFailure(error))),
      );
    const revoke = session.client.identity
      .setSelfApiKeyStatus({
        headers: { 'idempotency-key': idempotencyKey(run, 'owner api key revoke') },
        payload: {
          authBindingId: issued.authBindingId,
          expectedStatus: 'active',
          newStatus: 'revoked',
          reason: reason(run),
        },
      })
      .pipe(Effect.ignore);
    return yield* publish(issued.secret).pipe(Effect.ensuring(revoke));
  });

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

const checkExactCodes = (config: DevProofConfig, client: StorefrontClient, product: SeededProduct, codes: RunCodes) =>
  Effect.gen(function* exactCodes() {
    const issued = yield* issueToken(config, client);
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
  readonly answer: Exchange;
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly fields: ProofFields;
  /** Answers of the poll other than HTTP 200, e.g. a 503 while a lane catches up: availability during the wait. */
  readonly non200: number;
  readonly passes: boolean;
}

/** A token is used for at most this long: well inside its 300 s lifetime, so no request carries an expired one. */
const TOKEN_REUSE = Duration.seconds(240);

export const issueBearer = (config: DevProofConfig, client: StorefrontClient) =>
  issueToken(config, client).pipe(
    Effect.flatMap(({ answer, token }) =>
      answer.status === 200 && Option.isSome(token)
        ? Effect.succeed(Redacted.make(token.value.access_token))
        : Effect.fail(answer),
    ),
  );

const wipeBearer = (token: Redacted.Redacted) =>
  Effect.sync(() => {
    Redacted.wipeUnsafe(token);
  });

// A single sequential reader owns the scope. Replacing the bearer immediately closes the previous generation.
export const scopedBearer = <R,>(issue: Effect.Effect<Redacted.Redacted, Exchange, R>) =>
  Effect.gen(function* openBearerScope() {
    const acquire = Effect.gen(function* acquireBearer() {
      const started = yield* Clock.currentTimeMillis;
      const bearer = yield* Effect.acquireRelease(issue, wipeBearer, { interruptible: true });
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
  holds: (productIds: readonly string[]) => boolean,
  timeout: Duration.Duration,
  issue: Effect.Effect<Redacted.Redacted, Exchange, R>,
  search: (bearer: Redacted.Redacted) => Effect.Effect<Exchange>,
) =>
  Effect.scoped(
    Effect.gen(function* poll() {
      const started = yield* Clock.currentTimeMillis;
      const progress = yield* Ref.make({ attempts: 0, non200: 0, statuses: new Set<string>() });
      const next = yield* scopedBearer(issue);
      const read = Effect.gen(function* readRoute() {
        const previous = yield* Ref.get(progress);
        const attempts = previous.attempts + 1;
        const bearer = yield* next.pipe(Effect.mapError((answer) => ({ ...previous, answer, attempts })));
        const answer = yield* search(bearer);
        const statuses = new Set(previous.statuses).add(answer.status === null ? 'none' : String(answer.status));
        const non200 = previous.non200 + (answer.status === 200 ? 0 : 1);
        yield* Ref.set(progress, { attempts, non200, statuses });
        const products = productsOf(route, answer);
        const passes = Option.exists(products, ({ productIds }) => holds(productIds));
        const elapsedMs = (yield* Clock.currentTimeMillis) - started;
        return { answer, attempts, elapsedMs, non200, passes, products, statuses };
      });
      return yield* Effect.repeat(read, {
        schedule: Schedule.spaced(POLL_INTERVAL),
        until: ({ answer: { status }, elapsedMs, passes }) =>
          passes || status === null || (status >= 300 && status < 500) || elapsedMs >= Duration.toMillis(timeout),
      }).pipe(
        Effect.matchEffect({
          onFailure: ({ statuses, ...outcome }) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now): PollOutcome => ({
                ...outcome,
                elapsedMs: now - started,
                fields: { problem: `token ${problemOf(outcome.answer)}`, statuses: [...statuses].toSorted().join(',') },
                passes: false,
              })),
            ),
          onSuccess: ({ products, statuses, ...outcome }) =>
            Effect.succeed<PollOutcome>({
              ...outcome,
              fields: {
                ...Option.match(products, {
                  onNone: () => ({ problem: problemOf(outcome.answer) }),
                  onSome: ({ fields }) => fields,
                }),
                statuses: [...statuses].toSorted().join(','),
              },
            }),
        }),
      );
    }),
  );

const pollRoute = (
  config: DevProofConfig,
  client: StorefrontClient,
  route: StorefrontRoute,
  query: string,
  holds: (productIds: readonly string[]) => boolean,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* pollRouteWithClient() {
    const http = yield* HttpClient.HttpClient;
    return yield* pollSearch(route, holds, timeout, issueBearer(config, client), (bearer) =>
      exchange(http, edgeRequest(config, route, bearer, questionOf(route, query))),
    );
  });

const recordPoll = (step: string, expected: string, query: string, outcome: PollOutcome) =>
  record(
    check(PHASE, step, outcome.passes ? 'PASS' : 'FAIL', {
      expected,
      fields: {
        ...outcome.fields,
        attempts: outcome.attempts,
        elapsedMs: Math.round(outcome.elapsedMs),
        non200: outcome.non200,
        query,
      },
      ...statusField(outcome.answer),
    }),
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
  config: DevProofConfig,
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
          present ? outcome : { ...outcome, passes: outcome.passes && outcome.answer.status === 200 },
        );
      }),
    { discard: true },
  );

/**
 * Catalog gives the active, still unpublished run Variant its codes; no storefront search by their start may name the
 * Product yet. A lane still catching up on the activation answers 503 meanwhile, so each search waits for its 200.
 */
const codesWhileUnpublished = (
  config: DevProofConfig,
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

export interface StorefrontProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: DevProofConfig;
  readonly freshnessTimeout: Duration.Duration;
  readonly product: Option.Option<SeededProduct>;
  /** Renames the run Category the Product is assigned to, a shared Catalog change, after the Product rename. */
  readonly renameCategory: Option.Option<
    (marker: string) => Effect.Effect<unknown, HarnessStepError, HttpClient.HttpClient>
  >;
  readonly runId: string;
  /** How long the served lane is left alone before the rename, so its seal is older than the catch-up bound. */
  readonly sealAge: Duration.Duration;
  readonly token: string;
}

export interface StorefrontProofResult {
  readonly client: StorefrontClient;
  /** The run's Product's current word on the storefront, which the timings search for. */
  readonly query: string;
}

export const runStorefrontProof = (input: StorefrontProofInput) =>
  Effect.gen(function* storefrontProof() {
    const { config } = input;
    if (Option.isNone(config.storefrontClient)) {
      yield* record(check(PHASE, 'storefront search', 'MISSING', { expected: 'a registered DEV Storefront Client' }));
      yield* needOnDev(STOREFRONT_CLIENT_NEED);
      return Option.none<StorefrontProofResult>();
    }
    const client = config.storefrontClient.value;
    const issued = yield* issueToken(config, client);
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
    const found = (productIds: readonly string[]) => productIds.includes(product.productId);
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
      if (fresh.answer.status === 404 || fresh.answer.status === 302) {
        yield* needOnDev(STOREFRONT_EDGE_NEED);
      }
      return Option.none<StorefrontProofResult>();
    }
    const once = Duration.seconds(0);
    const full = yield* pollRoute(config, client, 'full', product.marker, found, once);
    yield* recordPoll(
      `full search finds the run Product "${product.marker}"`,
      `${product.productId} among the products`,
      product.marker,
      full,
    );
    const prefix = typedPrefix(product.marker);
    yield* openProduct(config, client, product, product.marker);
    const suggested = yield* pollRoute(config, client, 'suggestions', prefix, found, once);
    yield* recordPoll(
      `suggestions name the run Product for "${prefix}"`,
      `${product.productId} in the PRODUCTS group`,
      prefix,
      suggested,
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
    if (Option.isNone(renameDone)) {
      return Option.some<StorefrontProofResult>({ client, query: product.marker });
    }
    // Searched every second from the rename on: the lane keeps answering 200 while Catalog's change catches up.
    const byNewName = yield* pollRoute(config, client, 'listing', renamed, found, input.freshnessTimeout);
    yield* recordPoll(
      `rename reaches the served lane: "${renamed}" finds the Product`,
      `${product.productId} among the items, every answer meanwhile HTTP 200`,
      renamed,
      { ...byNewName, passes: byNewName.passes && byNewName.non200 === 0 },
    );
    yield* openProduct(config, client, product, renamed);
    const oldGone = yield* pollRoute(
      config,
      client,
      'listing',
      product.marker,
      (productIds) => !found(productIds),
      input.freshnessTimeout,
    );
    yield* recordPoll(
      `old name "${product.marker}" no longer finds the Product`,
      `${product.productId} absent`,
      product.marker,
      oldGone,
    );
    if (Option.isSome(input.renameCategory)) {
      // A shared change (a rename of the Category the Product hangs under): while the runner rebuilds the lane, the
      // listing keeps answering 200 and drops the affected Product; the rebuilt, re-sealed lane serves it again with
      // the new Category. Searched every second until it does.
      const categoryRenamed = recordMarker(input.token, product.ordinal + 10, true);
      const sharedDone = yield* ownerStep(
        PHASE,
        `catalog renames the run category (shared change) → "${categoryRenamed}"`,
        input.renameCategory.value(categoryRenamed),
        () => ({ shared: true }),
      );
      if (Option.isSome(sharedDone)) {
        const afterShared = yield* pollRoute(config, client, 'listing', renamed, found, input.freshnessTimeout);
        yield* recordPoll(
          `after the category rename the re-sealed lane serves "${renamed}" again`,
          `${product.productId} among the items, every answer meanwhile HTTP 200`,
          renamed,
          { ...afterShared, passes: afterShared.passes && afterShared.non200 === 0 },
        );
      }
    }
    return Option.some<StorefrontProofResult>({ client, query: renamed });
  });
