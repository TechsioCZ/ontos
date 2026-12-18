import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface Input {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly projectionRevision: string;
  readonly staffPrincipalId: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryStaffRefusalProof'));
export type DiscoveryStaffRefusalProof = typeof Proof.Type;
const verified = new WeakMap<object, { readonly catalog: WeakRef<Catalog>; readonly revision: string }>();
export const isDiscoveryStaffRefusalProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) => {
  const receipt = Schema.is(Proof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
};

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const invalid = () => new Error('D24: expected indistinguishable Guest staff selector refusals');
const entry = storefrontProblemCatalogue.REQUEST_INVALID;
const routes = ['product-searches', 'searches', 'search-suggestions'];
const selectors = (staff: string, absent: string) =>
  [
    ['principalId', staff, absent],
    ['moduleId', 'commerce.catalog', 'commerce.missing'],
    ['resourceType', 'commerce.catalog.product', 'commerce.catalog.missing'],
    ['index', 'core_search_structured_codes_prefix_idx', 'core_search_structured_codes_absent_idx'],
  ] as const;
export const discoveryStaffRefusalCaseCount =
  routes.length * selectors('', '').flatMap(([, ...values]) => values).length;
// One exact wire object across selectors and routes, with no optional extensions.
const expected = (correlationId: string) => ({
  _tag: 'StorefrontInvalidRequestProblem',
  code: 'REQUEST_INVALID',
  correlationId,
  detail: entry.csCZ,
  messageKey: entry.messageKey,
  severity: 'error',
  status: 400,
  title: 'request invalid',
  type: 'https://ontos.dev/problems/commerce-storefront/request-invalid',
});

export const runDiscoveryStaffRefusal = Effect.fnUntraced(
  function* staffRefusal(input: Input) {
    const { catalog, projectionRevision, staffPrincipalId } = input;
    // Keep the UUID version identical even when the seeded principal is not v4.
    const fresh = randomUUID();
    const absent = fresh.slice(0, 14) + staffPrincipalId.charAt(14) + fresh.slice(15);
    if (!Schema.is(Schema.String.check(Schema.isUUID()))(staffPrincipalId) || absent === staffPrincipalId) {
      return yield* Effect.fail(invalid());
    }
    const bearer = Redacted.value(input.bearer);
    const probes = selectors(staffPrincipalId, absent);
    const privateValues = [...probes.flat(), bearer, catalog.hidden, catalog.hiddenVariant];
    const seen = new Set<string>();
    for (const route of routes) {
      for (const [key, ...values] of probes) {
        for (const selector of values) {
          const sent = randomUUID();
          seen.add(sent);
          const body = yield* HttpBody.json({
            [key]: selector,
            locale: facts.intent.languageTag,
            query: facts.title.query,
          });
          const response = yield* HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
            body,
            headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
          });
          const problem = yield* response.json;
          const { headers, status } = response;
          const id = headers['x-correlation-id'];
          const fields = Object.entries(headers).flat();
          if (
            status !== 400 ||
            headers['content-type']?.split(';')[0] !== 'application/problem+json' ||
            headers['cache-control'] !== 'no-store' ||
            headers['set-cookie'] !== undefined ||
            headers['www-authenticate'] !== undefined ||
            !isCorrelation(id) ||
            seen.has(id.toLowerCase()) ||
            !isDeepStrictEqual(problem, expected(id)) ||
            privateValues.some((value) => fields.some((field) => field.toLowerCase().includes(value.toLowerCase())))
          ) {
            return yield* Effect.fail(invalid());
          }
          seen.add(id.toLowerCase());
        }
      }
    }
    const proof = Proof.make(Object.freeze({}));
    verified.set(proof, { catalog: new WeakRef(catalog), revision: projectionRevision });
    return proof;
  },
  Effect.withTracerEnabled(false),
  Effect.mapError(invalid),
);
