import type { seedSkuOnly } from './text-products.mts';
import { Clock, DateTime, Duration, Effect, Exit, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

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
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { DevProofConfig, StorefrontClient } from './config.mts';
import { STOREFRONT_CLIENT_NEED } from './config.mts';
import { SHELL_API, decodeAnswer, exchange, httpStatusField, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, productFacts, reason } from './seed.mts';
import type { SeededProduct } from './seed.mts';
import { runCodeSpelling, runExactCodeChecks, seedExactCodes } from './exact-codes.mts';
import type { ExactCodes } from './exact-codes.mts';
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

const shellOwner = 'shell-super-app';
const revokeStep = 'owner api key revoke';
const PHASE = 'storefront';
const ASSORTMENT = 'assortment';
const CATALOG_MODULE = 'commerce.catalog';
const CATALOG_PRODUCT = 'commerce.catalog.product';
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
const edgePost = (config: DevProofConfig, path: string, token: Redacted.Redacted, body: JsonBody) =>
  HttpClientRequest.post(`${config.storefrontApi}${path}`).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setHeader('ontos-channel', 'B2C'),
    HttpClientRequest.bodyJsonUnsafe(body),
  );

export const edgeRequest = (config: DevProofConfig, route: StorefrontRoute, token: Redacted.Redacted, body: JsonBody) =>
  edgePost(config, ROUTES[route], token, body);

const PREVIEW_ROUTE = '/storefront/v1/search-previews';

/**
 * One Guest preview as a storefront backend asks it: a fresh Storefront Client token, then the staff member's receipt
 * and the exact request it was issued for, in the JSON body only. None when the Shell issues no token: the route was
 * never asked.
 */
export const askPreview = (config: DevProofConfig, client: StorefrontClient, body: JsonBody) =>
  Effect.gen(function* preview() {
    const issued = yield* issueToken(config, client);
    if (Option.isNone(issued.token)) {
      return Option.none<Exchange>();
    }
    const token = Redacted.make(issued.token.value.access_token);
    return Option.some(yield* exchange(yield* HttpClient.HttpClient, edgePost(config, PREVIEW_ROUTE, token, body)));
  });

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

interface ProductAnswer {
  readonly completeListing: boolean;
  readonly fields: ProofFields;
  readonly products: readonly { readonly name: string; readonly productId: string }[];
}

// All proof queries are nonblank. Decode only answered searches, never empty_query or disabled.
const strictAnswer = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema), { onExcessProperty: 'error' });
const listingAnswer = strictAnswer(StorefrontProductSearchResultsSchema);
const fullAnswer = strictAnswer(StorefrontSearchResultsSchema);
const suggestionsAnswer = strictAnswer(StorefrontSearchSuggestionsSchema);

type Listing = typeof StorefrontProductSearchResultsSchema.Type;

// Catch-up can suppress both the cursor and the total even when more hits exist.
const isCompleteListing = (page: Listing) => page.nextCursor === undefined && page.total === page.items.length;

const matchesFilteredListing = (
  page: Listing,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  categoryId: string,
): boolean => {
  if (
    !isCompleteListing(page) ||
    page.facets?.state !== 'ready' ||
    page.items.length !== 1 ||
    page.items[0]?.productId !== target.productId ||
    page.items[0].name !== target.productName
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
  return selected.length === 1 && selected[0]?.count === page.total;
};

const listingFields = (page: Listing) => ({ items: page.items.length, state: page.state, total: page.total ?? null });

const filteredReading = (
  answer: Exchange,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  categoryId: string,
) =>
  answer.status === 200
    ? listingAnswer(answer.body).pipe(
        Option.map((page) => ({
          fields: listingFields(page),
          passes: matchesFilteredListing(page, target, categoryId),
        })),
      )
    : Option.none();

export const judgeFilteredAnswer = (
  answer: Exchange,
  target: Pick<StorefrontProofResult, 'productId' | 'productName'>,
  categoryId: string,
): boolean => Option.exists(filteredReading(answer, target, categoryId), (reading) => reading.passes);

const productsOf = (route: StorefrontRoute, answer: Exchange): Option.Option<ProductAnswer> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === 'listing') {
    return listingAnswer(answer.body).pipe(
      Option.map((page) => ({
        completeListing: isCompleteListing(page),
        fields: listingFields(page),
        products: page.items,
      })),
    );
  }
  if (route === 'full') {
    return fullAnswer(answer.body).pipe(
      Option.map((page) => ({
        completeListing: false,
        fields: {
          categories: page.categories.state,
          content: page.content.state,
          items: page.products.items.length,
          state: page.state,
          total: page.products.total ?? null,
        },
        products: page.products.items,
      })),
    );
  }
  return suggestionsAnswer(answer.body).pipe(
    Option.map((page) => {
      const products = page.groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items : []));
      return {
        completeListing: false,
        fields: {
          groups: page.groups.map(({ group }) => group).join(',') || 'none',
          products: products.length,
          state: page.state,
        },
        products,
      };
    }),
  );
};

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
    ).pipe(Effect.mapError(() => ownerRefused(PHASE, step, shellOwner, 'gateway issuance failed')));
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

/** A token is used for at most this long: well inside its 300 s lifetime, so no request carries an expired one. */
const TOKEN_REUSE_MS = 240_000;

/**
 * A Guest reader for the proof's question suites: its own Storefront Client token, renewed before it could expire
 * (a refused renewal keeps the old token, so the edge's own refusal is what the suite sees). None without a token.
 */
export const openGuestReader = (config: DevProofConfig, client: StorefrontClient) =>
  Effect.gen(function* guestReader() {
    const issued = yield* issueToken(config, client);
    if (Option.isNone(issued.token)) {
      return Option.none<GuestRead>();
    }
    let bearer = Redacted.make(issued.token.value.access_token);
    let issuedAt = yield* Clock.currentTimeMillis;
    const read: GuestRead = (route, body) =>
      Effect.gen(function* guestRead() {
        const now = yield* Clock.currentTimeMillis;
        if (now - issuedAt >= TOKEN_REUSE_MS) {
          const renewed = yield* issueToken(config, client);
          if (Option.isSome(renewed.token)) {
            bearer = Redacted.make(renewed.token.value.access_token);
            issuedAt = now;
          }
        }
        return yield* exchange(yield* HttpClient.HttpClient, edgeRequest(config, route, bearer, body));
      });
    return Option.some(read);
  });

/** While Catalog has made the Product ACTIVE and Assortment has not published it, the Guest may not see it anywhere. */
const proveHidden = (
  guest: Option.Option<GuestRead>,
  activated: boolean,
  product: SeededProduct,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* hidden() {
    if (Option.isNone(guest)) {
      yield* record(
        check(PHASE, 'Guest question suites (leak, outcomes, links)', 'BLOCKED', {
          expected: 'a Storefront Client token for the Guest reader',
        }),
      );
      return;
    }
    if (activated) {
      const { assignedCategoryId, marker, productId } = product;
      yield* runLeakSuite(
        guest.value,
        assignedCategoryId === undefined
          ? { marker, productId }
          : { categoryId: assignedCategoryId, marker, productId },
        timeout,
      );
    }
  });

/** Once the Product is served: blank, invalid, no-results and bound questions, the run's codes, then hit links. */
const proveServed = (
  guest: Option.Option<GuestRead>,
  token: string,
  product: SeededProduct,
  productName: string,
  timeout: Duration.Duration,
  codes: Option.Option<ExactCodes>,
) =>
  Effect.gen(function* served() {
    if (Option.isSome(guest)) {
      yield* runOutcomeChecks(guest.value, token, timeout);
      yield* runQuestionBoundChecks(guest.value, token, timeout);
      const exactHits = Option.isSome(codes)
        ? yield* runExactCodeChecks(guest.value, product, codes.value, timeout).pipe(
            Effect.tap(() => runCodeSpelling(guest.value, product, Option.getOrThrow(codes))),
          )
        : yield* record(
            check(PHASE, 'exact code checks', 'BLOCKED', { expected: 'the run codes seeded in Catalog' }),
          ).pipe(Effect.as([]));
      yield* runLinkChecks(
        guest.value,
        { marker: product.marker, productId: product.productId, productName, variantId: product.variantId },
        exactHits,
      );
    }
  });

/**
 * Asks one route until the condition holds or the timeout passes, one second apart. The token is issued outside the
 * request and renewed before it could expire, so a long wait never searches with an expired one.
 */
const pollSearch = (
  config: DevProofConfig,
  target: StorefrontProofResult,
  route: StorefrontRoute,
  question: JsonBody,
  judge: (answer: Exchange) => Option.Option<{ readonly fields: ProofFields; readonly passes: boolean }>,
  timeout: Duration.Duration | 'once',
) =>
  Effect.gen(function* poll() {
    const http = yield* HttpClient.HttpClient;
    const started = yield* Clock.monotonicTimeNanos;
    const elapsed = Clock.monotonicTimeNanos.pipe(Effect.map((now) => Number(now - started) / 1_000_000));
    const statuses = new Set<string>();
    let attempts = 0;
    let non200 = 0;
    let transportFailures = 0;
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
    const read = Effect.gen(function* readUntilReady() {
      let bearer: Redacted.Redacted | undefined;
      let issuedAt = 0;
      for (;;) {
        const now = yield* elapsed;
        if (bearer === undefined || now - issuedAt >= TOKEN_REUSE_MS) {
          const issued = yield* issueToken(config, target.client);
          if (Option.isNone(issued.token)) {
            return result(yield* elapsed, { credentialStatus: issued.answer.status, problem: 'token refused' }, false);
          }
          issuedAt = now;
          bearer = Redacted.make(issued.token.value.access_token);
        }
        attempts += 1;
        const answer = yield* exchange(http, edgeRequest(config, route, bearer, question));
        statuses.add(answer.status === null ? 'none' : String(answer.status));
        if (answer.status === null) {
          transportFailures += 1;
        } else if (answer.status !== 200) {
          non200 += 1;
        }
        const judgement = judge(answer);
        const passes = Option.exists(judgement, (reading) => reading.passes);
        // Retry valid misses, 5xx and lost answers while the lane builds. Never wait out malformed answers or refusals.
        const settled = answer.status !== null && answer.status < 500 && Option.isNone(judgement);
        if (passes || settled || timeout === 'once') {
          const fields = Option.match(judgement, {
            onNone: () => ({ problem: answer.status === 200 ? `invalid ${route} answer` : problemOf(answer) }),
            onSome: (reading) => reading.fields,
          });
          const elapsedMs = yield* elapsed;
          return result(
            elapsedMs,
            fields,
            passes && (timeout === 'once' || elapsedMs <= Duration.toMillis(timeout)),
            answer,
          );
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
    });
    // Bound the entire poll, including credentials, sleeps and in-flight reads. Never invent a Search response.
    return yield* timeout === 'once'
      ? read
      : read.pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => elapsed.pipe(Effect.map((ms) => result(ms, { problem: 'freshness timeout' }, false))),
          }),
        );
  });

const pollRoute = (
  config: DevProofConfig,
  target: StorefrontProofResult,
  route: StorefrontRoute,
  query: string,
  expectation: StorefrontExpectation,
  timeout: Duration.Duration | 'once',
) =>
  pollSearch(
    config,
    target,
    route,
    questionOf(route, query),
    (answer) => judgeStorefrontAnswer(route, answer, target, expectation),
    timeout,
  );

export const pollFilteredListing = (
  config: DevProofConfig,
  target: StorefrontProofResult,
  categoryId: string,
  timeout: Duration.Duration,
): Effect.Effect<PollOutcome, never, HttpClient.HttpClient> =>
  pollSearch(
    config,
    target,
    'listing',
    filteredQuestionOf(target.query, categoryId),
    (answer) => filteredReading(answer, target, categoryId),
    timeout,
  );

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
 * Polls the listing to the freshness bound until it serves the expected state, and records the poll (which also needs
 * every answer meanwhile to be HTTP 200) and, separately, any attempt that got no answer. Answers whether the expected
 * state was seen: only then may timed reads search for it.
 */
export const awaitServing = (
  config: DevProofConfig,
  target: StorefrontProofResult,
  query: string,
  expectation: StorefrontExpectation,
  timeout: Duration.Duration,
  step: string,
  expected: string,
) =>
  Effect.gen(function* awaitListing() {
    const outcome = yield* pollRoute(config, target, 'listing', query, expectation, timeout);
    yield* recordPoll(step, expected, query, { ...outcome, passes: outcome.passes && outcome.non200 === 0 });
    return outcome.passes;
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
    const activated = yield* ownerStep(
      PHASE,
      `catalog activates product ${product.productId}`,
      Effect.gen(function* activate() {
        const revision = yield* Ref.make(product.revision);
        yield* activateProduct(
          { runId: input.runId, session },
          { productId: product.productId, revision, step: 'storefront product', variantId: product.variantId },
        );
        return yield* Ref.get(revision);
      }),
      (revision) => ({ revision, variantId: product.variantId }),
    );
    const guest = yield* openGuestReader(config, client);
    yield* proveHidden(guest, Option.isSome(activated), product, input.freshnessTimeout);
    // Before publication, so the first lane the storefront serves already carries the run's codes.
    const codes = Option.isNone(activated)
      ? Option.none<ExactCodes>()
      : yield* seedExactCodes({
          product,
          productRevision: activated.value,
          runId: input.runId,
          session,
          token: input.token,
        });
    yield* Option.match(guest, {
      onNone: () => Effect.void,
      onSome: (read) =>
        input
          .seedSkuOnly({ client, read, runId: input.runId, session, timeout: input.freshnessTimeout }, input.token)
          .pipe(Effect.flatMap((visible) => unpublishedCodes(read, visible, codes, product))),
    });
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
    const target = (query: string): StorefrontProofResult => {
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
    const initial = target(product.marker);
    const fresh = yield* pollRoute(config, initial, 'listing', product.marker, 'present', input.freshnessTimeout);
    yield* recordPoll(
      `listing finds the run Product "${product.marker}"`,
      `${product.productId} among the items`,
      product.marker,
      fresh,
    );
    if (!fresh.passes) {
      const status = fresh.answer?.status;
      if (status === 404 || status === 302) {
        yield* needOnDev(STOREFRONT_EDGE_NEED);
      }
      return Option.none<StorefrontProofResult>();
    }
    const full = yield* pollRoute(config, initial, 'full', product.marker, 'present', 'once');
    yield* recordPoll(
      `full search finds the run Product "${product.marker}"`,
      `${product.productId} among the products`,
      product.marker,
      full,
    );
    const prefix = typedPrefix(product.marker);
    const suggested = yield* pollRoute(config, initial, 'suggestions', prefix, 'present', 'once');
    yield* recordPoll(
      `suggestions name the run Product for "${prefix}"`,
      `${product.productId} in the PRODUCTS group`,
      prefix,
      suggested,
    );
    yield* proveServed(guest, input.token, product, initial.productName, input.freshnessTimeout, codes);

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
    const current = target(renamed);
    const every200 = `${product.productId} among the items, every answer meanwhile HTTP 200`;
    let served = yield* awaitServing(
      config,
      current,
      renamed,
      'present',
      input.freshnessTimeout,
      `rename reaches the served lane: "${renamed}" finds the Product`,
      every200,
    );
    yield* awaitServing(
      config,
      current,
      product.marker,
      'absent',
      input.freshnessTimeout,
      `old name "${product.marker}" no longer finds the Product`,
      `${product.productId} absent, every answer meanwhile HTTP 200`,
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
        served =
          (yield* awaitServing(
            config,
            current,
            renamed,
            'present',
            input.freshnessTimeout,
            `after the category rename the listing serves "${renamed}" again`,
            every200,
          )) && served;
      }
    }
    return served ? yield* finish(current) : Option.none<StorefrontProofResult>();
  });
