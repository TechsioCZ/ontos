import type { MandatoryReadFailure } from '@app/storefront-foundation/bff';
import {
  buildRequestContext,
  decideMarket,
  hostOfRequest,
  MarketSelectionRequiredError,
  PageRefusedError,
  releaseGate,
  requireDisclosed,
  visitorSelection,
} from '@app/storefront-foundation/bff';
import { OwnerUnavailableError, OwnerRateLimitedError } from '@app/storefront-foundation/resolution';
import { marketFactsDouble } from '@app/storefront-foundation/testing';
import { describe, expect, it, test } from 'effect-rstest';
import { Context, Duration, Effect, Fiber, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { StorefrontTenantIdSchema } from '@app/storefront-url-contracts';

import { decodeProfile, marketOne, sellerOne, sellerTwo } from '../support/deployment.ts';
import { getRequest, okOutcome, outcomeOf, recordingResolution } from '../support/gate.ts';
import { application, context } from '../support/page.ts';

const profile = decodeProfile();
const failing = (error: MandatoryReadFailure) => () => Effect.fail(error);
const otherTenant = Schema.decodeSync(StorefrontTenantIdSchema)('0198c000-0000-7000-8000-0000000000ff');
const rendered = Effect.succeed('VIEW' as const);

const gate = <Failure extends MandatoryReadFailure = never>(
  outcome: ReturnType<typeof okOutcome>,
  request = getRequest(),
  reads: () => Effect.Effect<string, Failure> = () => rendered,
) => {
  const { asked, layer } = recordingResolution(outcome);
  return {
    asked,
    run: Effect.flatMap(Layer.build(layer), (services) =>
      Effect.provideContext(releaseGate({ profile, reads, request }), services),
    ),
  };
};

describe('the request context', () => {
  it.effect('is built from the deployment and the resolved address, and states every part', () =>
    Effect.gen(function* body() {
      const built = yield* buildRequestContext({
        profile,
        rawHost: 'shop.example.test',
        resolved: { application, language: 'cs-CZ' },
      });
      expect(built).toEqual(context());
    }),
  );

  it.effect('refuses a host the deployment did not approve', () =>
    Effect.gen(function* body() {
      for (const rawHost of ['evil.example', 'shop.example.test.evil.example', undefined]) {
        const refused = yield* buildRequestContext({
          profile,
          rawHost,
          resolved: { application, language: 'cs-CZ' },
        }).pipe(Effect.flip);
        expect(refused.reason).toBe('HOST_NOT_APPROVED');
      }
    }),
  );

  it.effect('refuses another Tenant’s application and a language the deployment has not configured', () =>
    Effect.gen(function* body() {
      const other = yield* buildRequestContext({
        profile,
        rawHost: 'shop.example.test',
        resolved: { application: { ...application, tenantId: otherTenant }, language: 'cs-CZ' },
      }).pipe(Effect.flip);
      expect(other.reason).toBe('APPLICATION_MISMATCH');
      const language = yield* buildRequestContext({
        profile,
        rawHost: 'shop.example.test',
        resolved: { application, language: 'de-DE' },
      }).pipe(Effect.flip);
      expect(language.reason).toBe('LANGUAGE_NOT_CONFIGURED');
    }),
  );

  test('the host is the trusted header only, without port or case, and nothing ambiguous', () => {
    const get = (headers: Record<string, string>) => hostOfRequest(profile, new Headers(headers));
    expect(get({ host: 'Shop.Example.Test:8443' })).toBeUndefined();
    expect(get({ host: 'Shop.Example.Test:443' })).toBe('shop.example.test');
    expect(get({ host: 'shop.example.test.' })).toBe('shop.example.test');
    expect(get({ host: 'shop.example.test', 'x-forwarded-host': 'evil.example' })).toBe('shop.example.test');
    expect(get({ host: 'a.example,b.example' })).toBeUndefined();
    expect(get({ host: 'user@shop.example.test' })).toBeUndefined();
    expect(get({})).toBeUndefined();
    const forwarded = decodeProfile({
      ...structuredClone(profile),
      ingress: { hostSource: 'TRUSTED_FORWARDED_HOST' },
    });
    expect(
      hostOfRequest(forwarded, new Headers({ host: 'evil.example', 'x-forwarded-host': 'shop.example.test' })),
    ).toBe('shop.example.test');
  });
});

describe('the Market of a request', () => {
  const choices = [{ marketId: marketOne, sellingLegalEntityId: sellerOne }] as const;

  it.effect('is resolved by the owner and never chosen here', () =>
    Effect.gen(function* body() {
      const resolved = yield* decideMarket(profile, context()).pipe(
        Effect.provideContext(
          yield* Layer.build(
            marketFactsDouble(
              Effect.succeed({
                facts: {
                  market: { marketId: marketOne, selectionSource: 'SOLE_ELIGIBLE', sellingLegalEntityId: sellerOne },
                  status: 'RESOLVED',
                },
                outcome: 'DISCLOSED',
              }),
            ),
          ),
        ),
      );
      expect(resolved.outcome).toBe('RESOLVED');
      const selecting = yield* decideMarket(profile, context()).pipe(
        Effect.provideContext(
          yield* Layer.build(
            marketFactsDouble(
              Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' }, outcome: 'DISCLOSED' }),
            ),
          ),
        ),
      );
      expect(selecting).toEqual({ choices, outcome: 'SELECTION_REQUIRED' });
    }),
  );

  it.effect('asks with the visitor’s selection, else the deployment’s own, else with none', () =>
    Effect.gen(function* body() {
      const seen: unknown[] = [];
      const market = Context.make(
        (yield* Effect.promise(() => import('@app/storefront-foundation/resolution'))).MarketFacts,
        {
          read: (query) => {
            seen.push(query.selection);
            return Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);
          },
        },
      );
      const chosen = { marketId: marketOne, sellingLegalEntityId: sellerTwo };
      yield* decideMarket(profile, context(), chosen).pipe(Effect.provideContext(market));
      yield* decideMarket(profile, context()).pipe(Effect.provideContext(market));
      const configured = decodeProfile({
        ...structuredClone(profile),
        d24: { ...structuredClone(profile).d24, marketId: marketOne, sellingLegalEntityId: sellerOne },
      });
      yield* decideMarket(configured, context()).pipe(Effect.provideContext(market));
      expect(seen).toEqual([chosen, undefined, { marketId: marketOne, sellingLegalEntityId: sellerOne }]);
    }),
  );

  test('a half selection is no selection', () => {
    expect(visitorSelection({ marketId: marketOne })).toBeUndefined();
    expect(visitorSelection({ sellingLegalEntityId: sellerOne })).toBeUndefined();
    expect(visitorSelection({ marketId: marketOne, sellingLegalEntityId: 'not-a-uuid' })).toBeUndefined();
    expect(visitorSelection({ marketId: marketOne, sellingLegalEntityId: sellerOne })).toEqual({
      marketId: marketOne,
      sellingLegalEntityId: sellerOne,
    });
  });
});

describe('the release gate', () => {
  it.effect('renders only after every mandatory read succeeded, with the safe headers', () =>
    Effect.gen(function* body() {
      const decision = yield* gate(okOutcome()).run;
      expect(decision.kind).toBe('RENDER');
      if (decision.kind === 'RENDER') {
        expect(decision.view).toBe('VIEW');
        expect(decision.headers.get('cache-control')).toBe('no-store');
        expect(decision.context).toEqual(context());
      }
    }),
  );

  it.effect('does not read before the address is resolved, and tells the resolution nothing of the visitor', () =>
    Effect.gen(function* body() {
      let read = 0;
      const { asked, run } = gate(
        outcomeOf({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' }),
        getRequest({ headers: { authorization: 'Bearer x', cookie: 'ontos-session=s' }, rawQuery: 'TenantId=other' }),
        () => {
          read += 1;
          return rendered;
        },
      );
      yield* run;
      expect(read).toBe(0);
      expect(asked).toHaveLength(1);
      expect(Object.keys(asked[0] ?? {}).toSorted()).toEqual(['rawHost', 'rawPath', 'rawQuery']);
    }),
  );

  it.effect('answers a failed mandatory read as a refusal and commits no page', () =>
    Effect.gen(function* body() {
      const cases: readonly (readonly [MandatoryReadFailure, number])[] = [
        [new OwnerUnavailableError({ reason: 'x' }), 503],
        [new OwnerRateLimitedError({ reason: 'limit', retryAfterSeconds: 7 }), 429],
        [new PageRefusedError({ refusal: { outcome: 'NOT_DISCLOSED' } }), 404],
      ];
      for (const [error, status] of cases) {
        const decision = yield* gate(okOutcome(), getRequest(), failing(error)).run;
        expect(decision.kind).toBe('ANSWER');
        if (decision.kind === 'ANSWER') {
          expect(decision.response.status).toBe(status);
          expect(decision.response.headers.get('cache-control')).toBe('no-store');
          expect(decision.response.headers.get('www-authenticate')).toBeNull();
        }
      }
    }),
  );

  it.effect('a hidden target and an absent one are answered with the same bytes', () =>
    Effect.gen(function* body() {
      const texts: string[] = [];
      for (const reason of ['UNKNOWN', 'MASKED', 'UNPUBLISHED', 'LANGUAGE_MISSING'] as const) {
        const decision = yield* gate(outcomeOf({ outcome: 'NOT_FOUND', reason })).run;
        if (decision.kind === 'ANSWER') {
          expect(decision.response.status).toBe(404);
          texts.push(
            JSON.stringify([...decision.response.headers.entries()]) +
              (yield* Effect.promise(() => decision.response.text())),
          );
        }
      }
      expect(new Set(texts).size).toBe(1);
      expect(texts).toHaveLength(4);
    }),
  );

  it.effect('GET and HEAD decide alike, HEAD carrying no body and the same length', () =>
    Effect.gen(function* body() {
      const outcomes = [
        outcomeOf({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' }),
        outcomeOf({ outcome: 'GONE' }),
        outcomeOf({ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryAfterSeconds: 3 }),
        outcomeOf({ outcome: 'RATE_LIMITED', retryAfterSeconds: 2 }),
        outcomeOf({ location: 'https://shop.example.test/cs', outcome: 'PERMANENT_REDIRECT', status: 301 }),
      ];
      for (const outcome of outcomes) {
        const get = yield* gate(outcome, getRequest({ method: 'GET' })).run;
        const head = yield* gate(outcome, getRequest({ method: 'HEAD' })).run;
        expect(get.kind).toBe('ANSWER');
        expect(head.kind).toBe('ANSWER');
        if (get.kind === 'ANSWER' && head.kind === 'ANSWER') {
          expect(head.response.status).toBe(get.response.status);
          expect(Object.fromEntries(head.response.headers)).toEqual(Object.fromEntries(get.response.headers));
          expect(head.response.body).toBeNull();
        }
      }
    }),
  );

  it.effect('an unavailable owner is a 503 with its Retry-After, never a login challenge or 304', () =>
    Effect.gen(function* body() {
      const decision = yield* gate(
        outcomeOf({ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryAfterSeconds: 3 }),
        getRequest({ headers: { 'if-modified-since': 'x', 'if-none-match': '"v1"' } }),
      ).run;
      expect(decision.kind).toBe('ANSWER');
      if (decision.kind === 'ANSWER') {
        expect(decision.response.status).toBe(503);
        expect(decision.response.headers.get('retry-after')).toBe('3');
        expect(decision.response.headers.get('www-authenticate')).toBeNull();
        expect(decision.response.headers.get('etag')).toBeNull();
      }
    }),
  );

  it.effect('a method that is neither GET nor HEAD is not answered', () =>
    Effect.gen(function* body() {
      const decision = yield* gate(okOutcome(), getRequest({ method: 'POST' })).run;
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(405);
      if (decision.kind === 'ANSWER') {
        expect(decision.response.headers.get('allow')).toBe('GET, HEAD');
      }
    }),
  );

  it.effect('a Market that must be chosen is asked for with a 409 that is not indexed, not defaulted', () =>
    Effect.gen(function* body() {
      const choices = [{ marketId: marketOne, sellingLegalEntityId: sellerOne }] as const;
      const decision = yield* gate(okOutcome(), getRequest(), () =>
        Effect.fail(new MarketSelectionRequiredError({ choices })),
      ).run;
      const resolved = yield* gate(outcomeOf({ choices, outcome: 'SELECTION_REQUIRED' })).run;
      for (const asked of [decision, resolved]) {
        expect(asked.kind).toBe('ANSWER');
        if (asked.kind === 'ANSWER') {
          expect(asked.response.status).toBe(409);
          expect(asked.response.headers.get('x-robots-tag')).toBe('noindex');
          expect(asked.response.headers.get('cache-control')).toBe('no-store');
          expect(yield* Effect.promise(() => asked.response.text())).not.toContain(marketOne);
        }
      }
    }),
  );

  // IC-01 (review M2): the Market the visitor chose is the one the resolver and the page reads are asked with
  it.effect('passes the Market the visitor chose to the resolver and to the page reads', () =>
    Effect.gen(function* body() {
      const { asked, layer } = recordingResolution(okOutcome());
      const seen: unknown[] = [];
      const cookie = `ontos-market=${marketOne}:${sellerOne}`;
      yield* releaseGate({
        profile,
        reads: (page) => Effect.sync(() => seen.push(page.marketSelection)),
        request: getRequest({ headers: { cookie } }),
      }).pipe(Effect.provideContext(yield* Layer.build(layer)));
      const chosen = { marketId: marketOne, sellingLegalEntityId: sellerOne };
      expect(asked.map(({ marketSelection }) => marketSelection)).toEqual([chosen]);
      expect(seen).toEqual([chosen]);
      // a cookie that names half a Market, or twice, is no selection
      for (const bad of [`ontos-market=${marketOne}`, `ontos-market=${marketOne}:x`, `${cookie}; ${cookie}`]) {
        const none = recordingResolution(okOutcome());
        yield* releaseGate({
          profile,
          reads: () => Effect.succeed('VIEW'),
          request: getRequest({ headers: { cookie: bad } }),
        }).pipe(Effect.provideContext(yield* Layer.build(none.layer)));
        expect(none.asked.map(({ marketSelection }) => marketSelection)).toEqual([undefined]);
      }
    }),
  );

  // B3-F14, F19 (review M5): the one projection checks the origin of a Location, and an invalid Variant is the plain 404
  it.effect('answers a redirect to an origin the deployment did not approve as an outage and sends no Location', () =>
    Effect.gen(function* body() {
      const decision = yield* gate(
        outcomeOf({ location: 'https://evil.example.test/cs', outcome: 'PERMANENT_REDIRECT', status: 308 }),
      ).run;
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(503);
      expect(decision.kind === 'ANSWER' && decision.response.headers.get('location')).toBeNull();
      const variant = yield* gate(outcomeOf({ outcome: 'NOT_FOUND', reason: 'VARIANT_INVALID' })).run;
      const absent = yield* gate(outcomeOf({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' })).run;
      expect(variant.kind === 'ANSWER' && variant.response.status).toBe(404);
      expect(variant.kind === 'ANSWER' && [...variant.response.headers]).toEqual(
        absent.kind === 'ANSWER' ? [...absent.response.headers] : [],
      );
    }),
  );

  it.effect('an application or host the deployment does not own is answered as absent', () =>
    Effect.gen(function* body() {
      const decision = yield* gate(okOutcome({ ...application, tenantId: otherTenant })).run;
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(404);
      const host = yield* gate(okOutcome(), getRequest({ headers: { host: 'evil.example' } })).run;
      expect(host.kind === 'ANSWER' && host.response.status).toBe(404);
    }),
  );

  it.effect('mandatory reads that outlast the deadline are a 503 and nothing is rendered', () =>
    Effect.gen(function* body() {
      const { layer } = recordingResolution(okOutcome());
      const fiber = yield* releaseGate({
        deadline: Duration.seconds(5),
        profile,
        reads: () => Effect.sleep(Duration.minutes(5)).pipe(Effect.as('late')),
        request: getRequest(),
      }).pipe(Effect.provideContext(yield* Layer.build(layer)), Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(6));
      const decision = yield* Fiber.join(fiber);
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(503);
    }),
  );

  it.effect('requireDisclosed turns a refusal into a refused page', () =>
    Effect.gen(function* body() {
      const refused = yield* requireDisclosed<number>({ outcome: 'NOT_DISCLOSED' }).pipe(Effect.flip);
      expect(Schema.is(PageRefusedError)(refused)).toBe(true);
      expect(yield* requireDisclosed({ facts: 1, outcome: 'DISCLOSED' })).toBe(1);
    }),
  );
});
