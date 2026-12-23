import { randomUUID } from 'node:crypto';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  discoveryDefaultGroupOrder,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
} from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface PrivateFactsInput {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly draftRevisionId: string;
  readonly projectionRevision: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryPrivateFactsProof'));
export type DiscoveryPrivateFactsProof = typeof Proof.Type;
const verified = new WeakMap<object, { readonly catalog: WeakRef<Catalog>; readonly revision: string }>();
export const isDiscoveryPrivateFactsProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: Catalog,
  revision: string,
): boolean => {
  const receipt = Schema.is(Proof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
};

const queries = [
  discoveryPrivateFacts.internalTitle,
  discoveryPrivateFacts.historicalSku,
  discoveryPrivateFacts.draftQuery,
] as const;
const strict = { onExcessProperty: 'error' } as const;
const items = Schema.Tuple([]);
const ready = Schema.Struct({ items, state: Schema.Literal('ready') });
const group = (name: string) => Schema.Struct({ group: Schema.Literal(name), items });
const answers = {
  'search-suggestions': Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        groups: Schema.Tuple([group('PRODUCTS'), group('CATEGORIES'), group('CONTENT')]),
        state: Schema.Literal('suggestions'),
      }),
    ),
    strict,
  ),
  searches: Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        categories: ready,
        content: ready,
        groupOrder: Schema.Tuple(discoveryDefaultGroupOrder.map((name) => Schema.Literal(name))),
        products: Schema.Struct({ items, total: Schema.optionalKey(Schema.Literal(0)) }),
        state: Schema.Literal('results'),
      }),
    ),
    strict,
  ),
};
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const failure = () => new Error('D24 Guest: private fact isolation not verified');
const normalize = (value: string) => value.normalize('NFC').toLowerCase();

export const runDiscoveryPrivateFacts = Effect.fn('Discovery.runPrivateFacts')(function* runPrivateFacts(
  input: PrivateFactsInput,
) {
  const { catalog, draftRevisionId, projectionRevision } = input;
  const bearer = Redacted.value(input.bearer);
  const privateValues = [
    bearer,
    ...Object.values(discoveryPrivateFacts),
    draftRevisionId,
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    discoveryExpectedFacts['guest-czech-mug'][1].intent.hiddenTitle,
    'Horní hrnek tajný',
  ].map(normalize);
  const correlations = new Set<string>();
  for (const query of queries) {
    for (const route of ['searches', 'search-suggestions'] as const) {
      const correlation = randomUUID();
      correlations.add(correlation);
      const response = yield* HttpBody.json({ locale: 'cs-CZ', query }).pipe(
        Effect.flatMap((body) =>
          HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
            body,
            headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlation },
          }),
        ),
        Effect.withTracerEnabled(false),
        Effect.mapError(failure),
      );
      const body = yield* response.text.pipe(Effect.mapError(failure));
      const { headers, status } = response;
      const received = headers['x-correlation-id'];
      const fields = [body, ...Object.keys(headers), ...Object.values(headers)].map(normalize);
      if (
        status !== 200 ||
        headers['content-type']?.split(';')[0] !== 'application/json' ||
        headers['cache-control'] !== 'no-store' ||
        headers['set-cookie'] !== undefined ||
        !isCorrelation(received) ||
        correlations.has(normalize(received)) ||
        privateValues.some((value) => fields.some((field) => field.includes(value))) ||
        Option.isNone<Schema.JsonObject>(answers[route](body))
      ) {
        return yield* Effect.fail(failure());
      }
      correlations.add(normalize(received));
    }
  }
  const proof = Proof.make(Object.freeze({}));
  verified.set(proof, { catalog: new WeakRef(catalog), revision: projectionRevision });
  return proof;
});
