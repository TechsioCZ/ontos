import { Clock, Duration, Effect, Option, Redacted, Schedule } from 'effect';
import { Base64 } from 'effect/encoding';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { executeStorefrontProductSearchWithAuthorization } from '../../packages/commerce-search-contracts/src/api/storefront-product-search-client.ts';
import { executeStorefrontSearchSuggestionsWithAuthorization } from '../../packages/commerce-search-contracts/src/api/storefront-search-suggestions-client.ts';
import { executeStorefrontSearchWithAuthorization } from '../../packages/commerce-search-contracts/src/api/storefront-search-client.ts';
import { StorefrontProductSearchRequestSchema } from '../../packages/commerce-search-contracts/src/apis/storefront-product-search.ts';
import { StorefrontSearchSuggestionsRequestSchema } from '../../packages/commerce-search-contracts/src/apis/storefront-search-suggestions.ts';
import { StorefrontSearchRequestSchema } from '../../packages/commerce-search-contracts/src/apis/storefront-search.ts';
import type { StorefrontListingResponse } from '../../packages/commerce-search-contracts/src/domain/storefront-search.ts';
import { issueDelegatedGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { StorefrontClientTokenApi } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import { missingCapability } from './capabilities.mts';
import { blocked, capabilityMissing, describeFailure, ownerRefused, passed, stepFailed } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import type { Recorder } from './recorder.mts';
import { tokenSeed, worstCaseCodes } from './seed-data.mts';
import { decodePayload } from './session.mts';
import type { StorefrontRenameProbe } from './seed.mts';
import type { StorefrontSetup } from './storefront-setup.mts';
import { SEARCH_LOCAL_BUDGETS_MS, timeSequential } from './timing.mts';

/*
 * Commerce storefront search as the Storefront API edge asks it, called on Commerce Search directly (the edge's search
 * routes are not mounted yet): a Storefront Client token from the Shell's OAuth 2.0 endpoint, and for every request a
 * fresh single-use assertion the Shell issues to the edge's module credential for that token, exactly as the edge
 * delegates. Then listing, full search and suggestions through Search's own published clients and schemas. The first
 * listing that finds the run's Products measures freshness (owner commit to serving lane); then every class is timed
 * over N sequential requests against its budget, the worst-case Product's current and historical codes included.
 */

const PHASE = 'storefront';
const SEARCH = 'commerce-search';
const SHELL = 'shell-super-app';
/** A word the run's realistic Products, Categories and Content share. */
const TIMING_QUERY = 'šroubovák';
const FRESHNESS_STEP = 'storefront lane serves the run';
const RENAME_STEP = 'catalog rename reaches the served lane';
/** The worst-case member the storefront offers: the Product's initial Variant, confirmed when it was published. */
const WORST_CASE_STOREFRONT_MEMBER = 0;

export interface StorefrontInput {
  readonly clientId: Option.Option<string>;
  readonly clientSecret: Option.Option<Redacted.Redacted>;
  /** The Shell's current composition revision, which the storefront token was issued under. */
  readonly compositionRevision: string;
  readonly freshnessTimeout: Duration.Duration;
  /** The Commerce Storefront API edge's module credential, which the Shell delegates storefront calls to. */
  readonly moduleApiKey: Option.Option<Redacted.Redacted>;
  /** The storefront Product the run finds first and then renames in Catalog. */
  readonly renameProbe: Option.Option<StorefrontRenameProbe>;
  readonly samples: number;
  readonly seededAt: number;
  readonly setup: Option.Option<StorefrontSetup>;
  readonly shellOrigin: string;
  readonly token: string;
  readonly worstCaseProductId: Option.Option<string>;
}

const shellGatewayBase = (shellOrigin: string) => `${shellOrigin}/shell-super-app-api`;

const issueToken = (shellOrigin: string, clientId: string, clientSecret: Redacted.Redacted) =>
  Effect.gen(function* issue() {
    const client = yield* HttpApiClient.make(StorefrontClientTokenApi, { baseUrl: shellGatewayBase(shellOrigin) });
    const basic = Base64.encode(`${clientId}:${Redacted.value(clientSecret)}`);
    const answer = yield* client.storefrontClientToken
      .issueStorefrontClientToken({
        headers: { authorization: Redacted.make(`Basic ${basic}`) },
        payload: { grant_type: 'client_credentials' },
      })
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, 'storefront client token', SHELL, describeFailure(error))));
    return Redacted.make(answer.access_token);
  });

interface SearchCaller {
  readonly accessToken: Redacted.Redacted;
  readonly compositionRevision: string;
  readonly languageTag: string;
  readonly moduleApiKey: Redacted.Redacted;
  readonly shellOrigin: string;
}

/** A fresh single-use assertion of the storefront workload for one Search call, the way the edge delegates. */
const delegate = (caller: SearchCaller, step: string) =>
  Effect.gen(function* delegated() {
    const random = yield* SecureRandom.SecureRandom;
    const correlation = yield* random.uuidV4();
    const issued = yield* issueDelegatedGatewayContext(
      {
        audience: SEARCH,
        compositionRevision: caller.compositionRevision,
        exchangeId: yield* random.uuidV4(),
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(caller.accessToken) },
      },
      { apiKey: caller.moduleApiKey, baseUrl: shellGatewayBase(caller.shellOrigin), requestCorrelation: correlation },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SHELL, describeFailure(error))));
    return {
      authorization: Redacted.make(`Bearer ${issued.token}`),
      correlation,
      options: {
        baseUrl: new URL(issued.apiBaseUrl, caller.shellOrigin).toString(),
        compositionRevision: issued.compositionRevision,
      },
    };
  });

const searchRefused =
  (step: string) =>
  <Failure,>(error: Failure): HarnessStepError =>
    ownerRefused(PHASE, step, SEARCH, describeFailure(error));

const listing = (caller: SearchCaller, step: string, query: string) =>
  Effect.gen(function* list() {
    const payload = yield* decodePayload(PHASE, step, SEARCH, StorefrontProductSearchRequestSchema, {
      // No facet dictionary source is installed yet: Search answers the Products with facets unavailable.
      facets: 'include',
      languageTag: caller.languageTag,
      pageSize: 24,
      query,
    });
    const { authorization, correlation, options } = yield* delegate(caller, step);
    return yield* executeStorefrontProductSearchWithAuthorization(
      payload,
      Redacted.value(authorization),
      correlation,
      options,
    ).pipe(Effect.mapError(searchRefused(step)));
  });

const fullSearch = (caller: SearchCaller, step: string, query: string) =>
  Effect.gen(function* full() {
    const payload = yield* decodePayload(PHASE, step, SEARCH, StorefrontSearchRequestSchema, {
      languageTag: caller.languageTag,
      query,
    });
    const { authorization, correlation, options } = yield* delegate(caller, step);
    return yield* executeStorefrontSearchWithAuthorization(
      payload,
      Redacted.value(authorization),
      correlation,
      options,
    ).pipe(Effect.mapError(searchRefused(step)));
  });

const suggestions = (caller: SearchCaller, step: string, query: string) =>
  Effect.gen(function* suggest() {
    const payload = yield* decodePayload(PHASE, step, SEARCH, StorefrontSearchSuggestionsRequestSchema, {
      languageTag: caller.languageTag,
      query,
    });
    const { authorization, correlation, options } = yield* delegate(caller, step);
    return yield* executeStorefrontSearchSuggestionsWithAuthorization(
      payload,
      Redacted.value(authorization),
      correlation,
      options,
    ).pipe(Effect.mapError(searchRefused(step)));
  });

const productIds = (answer: StorefrontListingResponse): ReadonlySet<string> =>
  new Set(answer.state === 'results' ? answer.products.hits.map(({ identity }) => identity.productRef.resourceId) : []);

export const runStorefrontChecks = (
  input: StorefrontInput,
): Effect.Effect<void, never, HttpClient.HttpClient | Recorder | SecureRandom.SecureRandom> =>
  Effect.gen(function* storefront() {
    if (Option.isNone(input.setup)) {
      yield* record(blocked(PHASE, FRESHNESS_STEP, 'storefront setup').outcome);
      return;
    }
    if (Option.isNone(input.moduleApiKey)) {
      const { capability, owner } = missingCapability('moduleCredentials');
      yield* record(capabilityMissing(PHASE, 'storefront search delegation', owner, capability).outcome);
      return;
    }
    if (Option.isNone(input.clientId) || Option.isNone(input.clientSecret)) {
      yield* record(
        blocked(
          PHASE,
          'storefront client',
          'a registered Storefront Client (--storefront-client-id and SEARCH_LOCAL_STOREFRONT_CLIENT_SECRET)',
        ).outcome,
      );
      return;
    }
    const issued = yield* runStep(issueToken(input.shellOrigin, input.clientId.value, input.clientSecret.value), () =>
      passed(PHASE, 'storefront client token'),
    );
    if (Option.isNone(issued)) {
      return;
    }
    const caller = {
      accessToken: issued.value,
      compositionRevision: input.compositionRevision,
      languageTag: input.setup.value.languageTag,
      moduleApiKey: input.moduleApiKey.value,
      shellOrigin: input.shellOrigin,
    };
    if (Option.isNone(input.renameProbe)) {
      yield* record(blocked(PHASE, FRESHNESS_STEP, 'a seeded storefront Product').outcome);
      return;
    }
    const probe = input.renameProbe.value;
    // Freshness: from the end of seeding to the first listing that finds the run's Product by its word.
    const attempts = Math.max(1, Math.ceil(Duration.toSeconds(input.freshnessTimeout)));
    const findsProbe = (step: string, query: string) =>
      listing(caller, step, query).pipe(
        Effect.flatMap((answer) =>
          productIds(answer).has(probe.productId)
            ? Effect.void
            : Effect.fail(
                stepFailed(PHASE, step, probe.productId, [...productIds(answer)].join(', ') || 'no Products'),
              ),
        ),
        Effect.retry({ schedule: Schedule.spaced(Duration.seconds(1)), times: attempts }),
        Effect.flatMap(() => Clock.currentTimeMillis),
      );
    const fresh = yield* runStep(findsProbe(FRESHNESS_STEP, probe.marker), (servedAt) =>
      passed(PHASE, FRESHNESS_STEP, `fresh ${String(servedAt - input.seededAt)} ms after seeding`),
    );
    if (Option.isNone(fresh)) {
      return;
    }
    const codes = worstCaseCodes(input.token, WORST_CASE_STOREFRONT_MEMBER, tokenSeed(input.token) % 10_000);
    // Catalog's search source keeps a renamed SKU as a historical code, but drops a retired GTIN: it no longer
    // identifies the Product, so the storefront must not find the Product by it.
    for (const [label, code, findsProduct] of [
      ['current SKU', codes.currentSku, true],
      ['historical SKU', codes.historicalSku, true],
      ['current GTIN', codes.currentGtin, true],
      ['retired GTIN', codes.historicalGtin, false],
    ] as const) {
      const step = `worst-case ${label} ${findsProduct ? 'finds' : 'does not find'} its Product`;
      yield* runStep(
        listing(caller, step, code).pipe(
          Effect.flatMap((answer) =>
            Option.match(input.worstCaseProductId, {
              onNone: () => Effect.fail(blocked(PHASE, step, 'worst-case product')),
              onSome: (productId) =>
                productIds(answer).has(productId) === findsProduct
                  ? Effect.succeed(productId)
                  : Effect.fail(
                      stepFailed(
                        PHASE,
                        step,
                        findsProduct ? productId : 'no Product',
                        [...productIds(answer)].join(', ') || 'no Products',
                      ),
                    ),
            }),
          ),
        ),
        (productId) => passed(PHASE, step, productId),
      );
    }
    const timed = [
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.listing,
        request: listing(caller, 'listing timing', TIMING_QUERY),
        step: `listing "${TIMING_QUERY}"`,
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.listing,
        request: listing(caller, 'worst-case code timing', codes.currentSku),
        step: 'listing by worst-case SKU',
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.fullSearch,
        request: fullSearch(caller, 'full timing', TIMING_QUERY),
        step: `full search "${TIMING_QUERY}"`,
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.suggestions,
        request: suggestions(caller, 'suggestions timing', 'šrou'),
        step: 'suggestions "šrou"',
      },
    ] as const;
    for (const { budgetMs, request, step } of timed) {
      yield* record(
        yield* timeSequential({
          budgetMs,
          phase: PHASE,
          request,
          samples: input.samples,
          step: `${step} (${String(input.samples)} sequential)`,
        }),
      );
    }
    // Catalog renames the Product; the lane that already serves the storefront must find it by its new word.
    yield* runStep(
      probe.rename.pipe(
        Effect.flatMap(() => Clock.currentTimeMillis),
        Effect.flatMap((renamedAt) =>
          findsProbe(RENAME_STEP, probe.renamedMarker).pipe(Effect.map((servedAt) => servedAt - renamedAt)),
        ),
      ),
      (elapsedMs) =>
        passed(
          PHASE,
          RENAME_STEP,
          `${probe.productId} found by its new title ${String(elapsedMs)} ms after the rename`,
        ),
    );
  });
