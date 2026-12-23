import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryInventory,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoveryRankingCorpus,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { discoveryUnavailable } from './commerce-search-discovery-host-assertions.mts';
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
      link: discoveryUnavailableLink,
      matches: facts.exactSku.codeMatches,
      name: facts.intent.permittedTitle,
      productId: catalog.permitted,
    },
  ];
  return {
    'product-searches': { items, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 1 },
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
      groupOrder: discoveryDefaultGroupOrder,
      products: { items, total: 1 },
      state: 'results',
    },
  };
};

const exchange = Effect.fnUntraced(function* exchange(
  input: LossInput,
  correlations: Set<string>,
  {
    answer,
    protectedValues,
    query,
    route,
  }: {
    readonly answer: object | undefined;
    readonly protectedValues: readonly string[];
    readonly query: string;
    readonly route: (typeof routes)[number];
  },
) {
  const expected = answer === undefined ? 503 : 200;
  const { catalog, projectionRevision } = input;
  const bearer = Redacted.value(input.bearer);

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
    ...protectedValues,
    catalog.permitted,
    catalog.permittedVariant,
    facts.intent.permittedTitle,
    facts.exactSku.query,
  ];

  const sent = randomUUID();
  const response = yield* HttpBody.json({ locale: facts.intent.languageTag, query }).pipe(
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
  const failure = (why = '') => new Error(`D24 ${route}: HTTP ${status}${why}`);
  const text = yield* response.text.pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure()),
  );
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
    headerSecrets.some((value) => fields.some((field) => field.includes(normalize(value))))
  ) {
    return yield* Effect.fail(failure(` (expected ${expected}) or its headers are not the private answer's`));
  }
  const secrets = expected === 503 ? headerSecrets : privateValues;
  if (secrets.some((value) => normalize(text).includes(normalize(value)))) {
    return yield* Effect.fail(failure(': the answer names a private value'));
  }
  const body = Option.getOrUndefined(decode(text));
  const wanted = answer ?? discoveryUnavailable(received);
  if (!isDeepStrictEqual(body, wanted)) {
    return yield* Effect.fail(failure(`: unexpected answer: ${discoveryAnswerDifference(wanted, body, secrets)}`));
  }
  correlations.add(received);
  return yield* Effect.void;
});

export const verifyDiscoveryLossWire = Effect.fnUntraced(function* verifyDiscoveryLossWire(
  input: LossInput,
  expected: 200 | 503,
  correlations: Set<string>,
) {
  const answers = ready(input.catalog);
  for (const route of routes) {
    yield* exchange(input, correlations, {
      answer: expected === 200 ? answers[route] : undefined,
      protectedValues: [],
      query: facts.exactSku.query,
      route,
    });
  }
});

type InventoryInput = LossInput & {
  readonly knownProductId: string;
  readonly knownVariantId: string;
} & (
    | { readonly phase: 'before' }
    | {
        readonly inventoryProductId: string;
        readonly inventoryVariantId: string;
        readonly phase: 'paused' | 'recovered';
      }
  );

const currentSku = (productId: string, variantId: string, name: string) => ({
  items: [
    {
      exactTarget: { kind: 'variant', variantId },
      link: discoveryUnavailableLink,
      matches: facts.exactSku.codeMatches,
      name,
      productId,
    },
  ],
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: 1,
});
const empty = { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 0 };

export const verifyDiscoveryInventoryWire = Effect.fnUntraced(function* verifyDiscoveryInventoryWire(
  input: InventoryInput,
  correlations: Set<string>,
) {
  const { newSku, newTitle, oldSku } = discoveryInventory;
  const [knownTitle] = discoveryRankingCorpus.products;
  const protectedValues = [oldSku, newSku, knownTitle, newTitle, input.knownProductId, input.knownVariantId];
  if (input.phase !== 'before') {
    protectedValues.push(input.inventoryProductId, input.inventoryVariantId);
  }
  const oldAnswer =
    input.phase === 'before' ? currentSku(input.knownProductId, input.knownVariantId, knownTitle) : empty;
  const newAnswer =
    input.phase === 'recovered' ? currentSku(input.inventoryProductId, input.inventoryVariantId, newTitle) : empty;
  for (const [query, answer] of [
    [oldSku, oldAnswer],
    [newSku, newAnswer],
  ] as const) {
    yield* exchange(input, correlations, {
      answer: input.phase === 'paused' ? undefined : answer,
      protectedValues,
      query,
      route: 'product-searches',
    });
  }
});
