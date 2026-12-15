import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
} from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

interface LossInput {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly d24BaseUrl: string;
  readonly projectionRevision: string;
}

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const normalize = (value: string) => value.normalize('NFC').toLowerCase();

const ready = (catalog: LossInput['catalog']) => {
  const items = [
    {
      exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
      matches: facts.exactSku.codeMatches,
      name: facts.intent.permittedTitle,
      productId: catalog.permitted,
    },
  ];
  return {
    'product-searches': { items, sort: 'RELEVANCE', state: 'results', total: 1 },
    'search-suggestions': {
      groups: [
        { group: 'PRODUCTS', items },
        { group: 'CATEGORIES', items: [] },
        { group: 'CONTENT', items: [] },
      ],
      state: 'suggestions',
    },
    searches: {
      categories: { items: [], state: 'ready' },
      content: { items: [], state: 'ready' },
      products: { items, total: 1 },
      state: 'results',
    },
  };
};

const unavailable = (correlationId: string) => ({
  _tag: 'StorefrontUnavailableProblem',
  code: 'SEARCH_UNAVAILABLE',
  correlationId,
  detail: storefrontProblemCatalogue.SEARCH_UNAVAILABLE.csCZ,
  messageKey: storefrontProblemCatalogue.SEARCH_UNAVAILABLE.messageKey,
  retryable: true,
  severity: 'error',
  status: 503,
  title: 'search unavailable',
  type: 'https://ontos.dev/problems/commerce-storefront/search-unavailable',
});

export const verifyDiscoveryLossWire = Effect.fnUntraced(function* verifyDiscoveryLossWire(
  input: LossInput,
  expected: 200 | 503,
  correlations: Set<string>,
) {
  const { catalog, projectionRevision } = input;
  const bearer = Redacted.value(input.bearer);
  const answers = ready(catalog);
  const privateValues = [
    bearer,
    projectionRevision.split(':')[0] ?? projectionRevision,
    catalog.hidden,
    catalog.hiddenVariant,
    facts.intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
  ];
  const headerSecrets = [
    ...privateValues,
    catalog.permitted,
    catalog.permittedVariant,
    facts.intent.permittedTitle,
    facts.exactSku.query,
  ];
  for (const route of routes) {
    const sent = randomUUID();
    const response = yield* HttpBody.json({ locale: facts.intent.languageTag, query: facts.exactSku.query }).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(() => new Error(`D24 ${route}: transport failure`)),
    );
    const { headers, status } = response;
    const failure = () => new Error(`D24 ${route}: HTTP ${status}`);
    const text = yield* response.text.pipe(Effect.withTracerEnabled(false), Effect.mapError(failure));
    const received = headers['x-correlation-id'];
    const fields = [...Object.keys(headers), ...Object.values(headers)].map(normalize);
    if (
      status !== expected ||
      headers['cache-control'] !== 'no-store' ||
      headers['set-cookie'] !== undefined ||
      headers['www-authenticate'] !== undefined ||
      headers['authorization'] !== undefined ||
      headers['content-type']?.split(';')[0] !== (expected === 200 ? 'application/json' : 'application/problem+json') ||
      !isCorrelation(received) ||
      received === sent ||
      correlations.has(received) ||
      headerSecrets.some((value) => fields.some((field) => field.includes(normalize(value)))) ||
      (expected === 503 ? headerSecrets : privateValues).some((value) => normalize(text).includes(normalize(value))) ||
      !isDeepStrictEqual(Option.getOrUndefined(decode(text)), expected === 200 ? answers[route] : unavailable(received))
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(received);
  }
  return yield* Effect.void;
});
