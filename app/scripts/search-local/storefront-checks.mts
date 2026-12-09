import { Clock, Duration, Effect, Option, Redacted, Schedule, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { storefrontHeaderNames } from '../../packages/commerce-storefront-api-contracts/src/request-headers.ts';
import { StorefrontClientTokenApi } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import { missingCapability } from './capabilities.mts';
import { blocked, capabilityMissing, describeFailure, ownerRefused, passed, stepFailed } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import type { Recorder } from './recorder.mts';
import { tokenSeed, WORST_CASE_MEMBERS, worstCaseCodes } from './seed-data.mts';
import { SEARCH_LOCAL_BUDGETS_MS, timeSequential } from './timing.mts';

/*
 * Commerce storefront search as a storefront calls it: a Storefront Client token from the Shell's OAuth 2.0
 * endpoint, then listing, full search and suggestions through the Commerce Storefront API edge with the public
 * request and response schemas. The first listing that finds the run's Products measures freshness (owner commit to
 * serving lane); then every class is timed over N sequential requests against its budget, the worst-case Product's
 * current and historical codes included.
 */

const PHASE = 'storefront';
const EDGE = 'commerce-storefront-api';
/** A word the run's realistic Products, Categories and Content share. */
const TIMING_QUERY = 'šroubovák';
const FRESHNESS_STEP = 'storefront lane serves the run';

export interface StorefrontEdgeRoutes {
  readonly full: string;
  readonly list: string;
  readonly suggestions: string;
}

export interface StorefrontInput {
  readonly clientId: Option.Option<string>;
  readonly clientSecret: Option.Option<Redacted.Redacted>;
  readonly edgeOrigin: string;
  readonly freshnessTimeout: Duration.Duration;
  readonly locale: string;
  readonly routes: Option.Option<StorefrontEdgeRoutes>;
  readonly samples: number;
  readonly seededAt: number;
  readonly shellOrigin: string;
  readonly token: string;
  readonly worstCaseMembers: number;
  readonly worstCaseProductId: Option.Option<string>;
}

const issueToken = (shellOrigin: string, clientId: string, clientSecret: Redacted.Redacted) =>
  Effect.gen(function* issue() {
    const client = yield* HttpApiClient.make(StorefrontClientTokenApi, {
      baseUrl: `${shellOrigin}/shell-super-app-api`,
    });
    const basic = Base64.encode(`${clientId}:${Redacted.value(clientSecret)}`);
    const answer = yield* client.storefrontClientToken
      .issueStorefrontClientToken({
        headers: { authorization: Redacted.make(`Basic ${basic}`) },
        payload: { grant_type: 'client_credentials' },
      })
      .pipe(
        Effect.mapError((error) =>
          ownerRefused(PHASE, 'storefront client token', 'shell-super-app', describeFailure(error)),
        ),
      );
    return Redacted.make(answer.access_token);
  });

const edgeRead = <T, RD, Body extends object>(
  input: StorefrontInput,
  bearer: Redacted.Redacted,
  step: string,
  path: string,
  body: Body,
  schema: Schema.Decoder<T, RD>,
): Effect.Effect<T, HarnessStepError, HttpClient.HttpClient | RD> =>
  Effect.gen(function* read() {
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const request = HttpClientRequest.post(new URL(path, input.edgeOrigin).toString()).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${Redacted.value(bearer)}`,
        [storefrontHeaderNames.channel]: 'B2C',
      }),
      HttpClientRequest.bodyJsonUnsafe(body),
    );
    const response = yield* client
      .execute(request)
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, step, EDGE, describeFailure(error))));
    const json = yield* response.json.pipe(
      Effect.mapError((error) => ownerRefused(PHASE, step, EDGE, describeFailure(error))),
    );
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError((error) => stepFailed(PHASE, step, 'the public response schema', error.message)),
    );
  });

const productIds = (answer: typeof StorefrontProductSearchResponseSchema.Type): ReadonlySet<string> =>
  new Set(answer.state === 'results' ? answer.items.map(({ productId }) => productId) : []);

export const runStorefrontChecks = (
  input: StorefrontInput,
): Effect.Effect<void, never, HttpClient.HttpClient | Recorder> =>
  Effect.gen(function* storefront() {
    if (Option.isNone(input.routes)) {
      const { capability, owner } = missingCapability('storefrontSearchEdge');
      yield* record(capabilityMissing(PHASE, 'storefront search edge', owner, capability).outcome);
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
    const routes = input.routes.value;
    const issued = yield* runStep(issueToken(input.shellOrigin, input.clientId.value, input.clientSecret.value), () =>
      passed(PHASE, 'storefront client token'),
    );
    if (Option.isNone(issued)) {
      return;
    }
    const bearer = issued.value;
    const listing = (step: string, query: string) =>
      edgeRead(
        input,
        bearer,
        step,
        routes.list,
        { facets: true, limit: 24, locale: input.locale, query },
        StorefrontProductSearchResponseSchema,
      );

    // Freshness: from the end of seeding to the first listing that returns the run's Products.
    const attempts = Math.max(1, Math.ceil(Duration.toSeconds(input.freshnessTimeout)));
    const fresh = yield* runStep(
      listing(FRESHNESS_STEP, input.token).pipe(
        Effect.flatMap((answer) =>
          productIds(answer).size > 0
            ? Effect.succeed(answer)
            : Effect.fail(stepFailed(PHASE, FRESHNESS_STEP, 'the run Products', 'no Products yet')),
        ),
        Effect.retry({ schedule: Schedule.spaced(Duration.seconds(1)), times: attempts }),
        Effect.flatMap(() => Clock.currentTimeMillis),
      ),
      (servedAt) => passed(PHASE, FRESHNESS_STEP, `fresh ${String(servedAt - input.seededAt)} ms after seeding`),
    );
    if (Option.isNone(fresh)) {
      return;
    }
    const lastMember = Math.min(input.worstCaseMembers, WORST_CASE_MEMBERS) - 1;
    const codes = worstCaseCodes(input.token, Math.max(0, lastMember), tokenSeed(input.token) % 10_000);
    for (const [label, code] of [
      ['current SKU', codes.currentSku],
      ['historical SKU', codes.historicalSku],
      ['current GTIN', codes.currentGtin],
      ['historical GTIN', codes.historicalGtin],
    ] as const) {
      const step = `worst-case ${label} finds its Product`;
      yield* runStep(
        listing(step, code).pipe(
          Effect.flatMap((answer) =>
            Option.match(input.worstCaseProductId, {
              onNone: () => Effect.fail(blocked(PHASE, step, 'worst-case product')),
              onSome: (productId) =>
                productIds(answer).has(productId)
                  ? Effect.succeed(productId)
                  : Effect.fail(
                      stepFailed(PHASE, step, productId, [...productIds(answer)].join(', ') || 'no Products'),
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
        request: listing('listing timing', TIMING_QUERY),
        step: `listing "${TIMING_QUERY}" with facets`,
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.listing,
        request: listing('worst-case code timing', codes.currentSku),
        step: 'listing by worst-case SKU',
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.fullSearch,
        request: edgeRead(
          input,
          bearer,
          'full timing',
          routes.full,
          { locale: input.locale, query: TIMING_QUERY },
          StorefrontSearchResponseSchema,
        ),
        step: `full search "${TIMING_QUERY}"`,
      },
      {
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.suggestions,
        request: edgeRead(
          input,
          bearer,
          'suggestions timing',
          routes.suggestions,
          { locale: input.locale, query: 'šrou' },
          StorefrontSearchSuggestionsResponseSchema,
        ),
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
  });
