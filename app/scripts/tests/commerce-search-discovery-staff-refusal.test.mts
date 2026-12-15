import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { PrincipalIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { discoveryExpectedFacts } from '../integration/support/commerce-search-discovery-expected.mts';
import {
  discoveryStaffRefusalCaseCount,
  isDiscoveryStaffRefusalProof,
  runDiscoveryStaffRefusal,
} from '../integration/support/commerce-search-discovery-staff-refusal.mts';
import { catalog } from './support/commerce-search-discovery-retail.spec.mts';

const correlationHeader = 'x-correlation-id';
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)), {
  onExcessProperty: 'error',
});
const journey = (
  staffPrincipalId: string,
  change?: (headers: Headers, sent: string, previous: string) => Response | null,
) => {
  const bodies: ReturnType<typeof decode>[] = [];
  const paths: string[] = [];
  let previous = '';
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* reply() {
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-storefront');
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const payload = decode(
        Match.value(request.body).pipe(
          Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
          Match.orElse(() => ''),
        ),
      );
      expect(payload['locale']).toBe(facts.intent.languageTag);
      expect(payload['query']).toBe(facts.title.query);
      bodies.push(payload);
      paths.push(url.pathname);
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': 'application/problem+json',
        [correlationHeader]: randomUUID(),
      });
      const changed =
        bodies.length === 24 ? change?.(headers, request.headers[correlationHeader] ?? '', previous) : undefined;
      previous = headers.get(correlationHeader) ?? '';
      const body = yield* makeStorefrontProblem({ code: 'REQUEST_INVALID' }, headers.get(correlationHeader) ?? '');
      return HttpClientResponse.fromWeb(request, changed ?? Response.json(body, { headers, status: 400 }));
    }),
  );
  return {
    bodies,
    paths,
    run: runDiscoveryStaffRefusal({
      bearer: Redacted.make('offline-storefront'),
      catalog,
      d24BaseUrl: 'https://edge.invalid',
      projectionRevision: 'r1',
      staffPrincipalId,
    }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
  };
};

describe('Guest staff selector refusal', () => {
  it.effect('changes only the selector on each route and binds proof to the catalog and revision', () =>
    Effect.gen(function* success() {
      const staff = randomUUID();
      const { bodies, paths, run } = journey(staff);
      const proof = yield* run;
      const absent = Schema.decodeUnknownSync(PrincipalIdSchema)(bodies[1]?.['principalId']);
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(absent)).toBe(true);
      expect(absent).not.toBe(staff);
      const base = { locale: facts.intent.languageTag, query: facts.title.query };
      const perRoute = [
        { ...base, principalId: staff },
        { ...base, principalId: absent },
        { ...base, moduleId: 'commerce.catalog' },
        { ...base, moduleId: 'commerce.missing' },
        { ...base, resourceType: 'commerce.catalog.product' },
        { ...base, resourceType: 'commerce.catalog.missing' },
        { ...base, index: 'core_search_structured_codes_prefix_idx' },
        { ...base, index: 'core_search_structured_codes_absent_idx' },
      ];
      expect(discoveryStaffRefusalCaseCount).toBe(24);
      expect(bodies).toEqual([...perRoute, ...perRoute, ...perRoute]);
      expect(paths).toEqual(
        ['product-searches', 'searches', 'search-suggestions'].flatMap((route) =>
          Array.from({ length: perRoute.length }, () => `/storefront/v1/${route}`),
        ),
      );
      expect(isDiscoveryStaffRefusalProof(proof, catalog, 'r1')).toBe(true);
      expect(isDiscoveryStaffRefusalProof({ ...proof }, catalog, 'r1')).toBe(false);
      expect(isDiscoveryStaffRefusalProof(proof, { ...catalog }, 'r1')).toBe(false);
      expect(isDiscoveryStaffRefusalProof(proof, catalog, 'r2')).toBe(false);
      const swapped = journey(absent);
      yield* swapped.run;
      expect(swapped.bodies[0]?.['principalId']).toBe(absent);
      expect(swapped.bodies[1]?.['principalId']).not.toBe(staff);
    }),
  );
  it.effect('rejects a divergent final answer without exposing private data', () =>
    Effect.gen(function* refusal() {
      const staff = randomUUID();
      for (const [name, value] of [
        ['set-cookie', 'session=x'],
        ['www-authenticate', 'Bearer'],
        ['cache-control', 'public'],
        ['content-type', 'application/json'],
        ['x-selector', staff],
        ['x-module', 'commerce.catalog'],
        ['x-resource', 'commerce.catalog.missing'],
        ['x-scope', 'core_search_structured_codes_absent_idx'],
        ['x-field', 'index'],
        ['x-private', 'offline-storefront'],
        [correlationHeader, ''],
      ] as const) {
        const { run } = journey(staff, (headers, sent) => {
          headers.set(name, value || sent);
          return null;
        });
        const error = yield* Effect.flip(run);
        expect(error.message).toBe('D24: expected indistinguishable Guest staff selector refusals');
      }
      const repeated = journey(staff, (headers, _sent, previous) => {
        headers.set(correlationHeader, previous);
        return null;
      });
      yield* Effect.flip(repeated.run);
      const valid = yield* makeStorefrontProblem({ code: 'REQUEST_INVALID' }, randomUUID());
      const extended = journey(staff, (headers) =>
        Response.json(
          { ...valid, correlationId: headers.get(correlationHeader), principalId: staff },
          { headers, status: 400 },
        ),
      );
      yield* Effect.flip(extended.run);
      for (const status of [200, 400, 403]) {
        const { run } = journey(staff, (headers) => new Response(`offline-storefront ${staff}`, { headers, status }));
        expect((yield* Effect.flip(run)).message).toBe('D24: expected indistinguishable Guest staff selector refusals');
      }
    }),
  );
});
