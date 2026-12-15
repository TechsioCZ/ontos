import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
  discoveryRankingCorpus,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryMembershipProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

type Receipt = Parameters<typeof isDiscoveryMembershipProof>[0] & { readonly rankingProductIds: readonly string[] };
interface Input extends Receipt {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRankingProof'));
export type DiscoveryRankingProof = typeof Proof.Type;
const receipts = new WeakMap<object, Receipt>();
export const isDiscoveryRankingProof = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.configurationProof === input.configurationProof &&
    saved.productsOnlyProof === input.productsOnlyProof &&
    saved.projectionRevision === input.projectionRevision &&
    isDeepStrictEqual(saved.limitProductIds, input.limitProductIds) &&
    isDeepStrictEqual(saved.rankingProductIds, input.rankingProductIds)
  );
};
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const { products, query } = discoveryRankingCorpus;
const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const RankingIds = Schema.Tuple([selector, selector, selector, selector, selector, selector]);
const hit = (ids: typeof RankingIds.Type, index: 0 | 1 | 2 | 3 | 4 | 5, ...mechanisms: string[]) => ({
  matches: mechanisms.map((mechanism) => ({ field: 'PRODUCT_TITLE', kind: 'text', mechanism })),
  name: products[index],
  productId: ids[index],
});
const questions = (ids: typeof RankingIds.Type) => {
  const exact = hit(ids, 0, 'EXACT_TITLE');
  const tied = [hit(ids, 1, 'DIRECT'), hit(ids, 2, 'DIRECT')];
  if (ids[1] > ids[2]) {
    tied.reverse();
  }
  const morphology = hit(ids, 3, 'DIRECT', 'MORPHOLOGY');
  const synonym = hit(ids, 4, 'DIRECT', 'SYNONYM');
  const typo = hit(ids, 5, 'DIRECT', 'TYPO');
  const items = [exact, ...tied, morphology, synonym, typo];
  const total = products.length;
  const body = { locale: intent.languageTag, query };
  const listing = (ordered: typeof items, sort?: 'TITLE_ASC' | 'TITLE_DESC') => ({
    answer: { items: ordered, sort: sort ?? 'RELEVANCE', state: 'results', total },
    body: sort === undefined ? body : { ...body, sort },
    route: 'product-searches',
  });
  const disabled = { state: 'disabled' };
  return [
    listing(items),
    {
      answer: { categories: disabled, content: disabled, products: { items, total }, state: 'results' },
      body,
      route: 'searches',
    },
    {
      answer: { groups: [{ group: 'PRODUCTS', items: [exact] }], state: 'suggestions' },
      body,
      route: 'search-suggestions',
    },
    listing([synonym, morphology, typo, exact, ...tied], 'TITLE_ASC'),
    listing([...tied, exact, typo, morphology, synonym], 'TITLE_DESC'),
    listing(items),
  ];
};
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const allowed = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'connection',
  'date',
  'keep-alive',
  'transfer-encoding',
  'vary',
  'x-correlation-id',
]);
export const verifyDiscoveryRanking = Effect.fn('Discovery.verifyRanking')(function* verifyRanking(input: Input) {
  const { catalog, configurationProof, d24BaseUrl, groupsProof, productsOnlyProof, projectionRevision } = input;
  const limitProductIds = [...input.limitProductIds];
  const rankingProductIds = [...input.rankingProductIds];
  const receipt = {
    catalog,
    configurationProof,
    groupsProof,
    limitProductIds,
    productsOnlyProof,
    projectionRevision,
    rankingProductIds,
  };
  const lane = projectionRevision.split(':')[0] ?? projectionRevision;
  const existing = new Set([
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    ...limitProductIds,
    lane,
  ]);
  if (
    !servingRevision(projectionRevision) ||
    !isDiscoveryMembershipProof(receipt) ||
    !Schema.is(RankingIds)(rankingProductIds) ||
    new Set(rankingProductIds).size !== products.length ||
    rankingProductIds.some((id) => existing.has(id))
  ) {
    return yield* Effect.fail(new Error('D24 ranking: invalid publication or activation'));
  }
  const bearer = Redacted.value(input.bearer);
  const secrets = [
    bearer,
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permittedVariant,
    catalog.permitted,
    ...limitProductIds,
    intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
    lane,
  ].map(normalize);
  const headerSecrets = [...secrets, ...rankingProductIds];
  const correlations = new Set<string>();
  for (const [index, { answer, body: request, route }] of questions(rankingProductIds).entries()) {
    const sent = randomUUID();
    correlations.add(sent);
    const failure = (reason: string) => new Error(`D24 ranking ${index} ${route}: ${reason}`);
    const response = yield* HttpBody.json(request).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('transport failure')),
    );
    const { headers, status } = response;
    const received = headers['x-correlation-id'];
    const fields = Object.values(headers).map(normalize);
    if (
      status !== 200 ||
      headers['cache-control'] !== 'no-store' ||
      headers['content-type']?.split(';')[0] !== 'application/json' ||
      Object.keys(headers).some((key) => !allowed.has(key)) ||
      !isCorrelation(received) ||
      correlations.has(received.toLowerCase()) ||
      headerSecrets.some((secret) => fields.some((field) => field.includes(secret)))
    ) {
      return yield* Effect.fail(failure('invalid headers or status'));
    }
    correlations.add(received.toLowerCase());
    const text = yield* response.text.pipe(
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('unreadable answer')),
    );
    const normalized = normalize(text);
    if (
      secrets.some((secret) => normalized.includes(secret)) ||
      !isDeepStrictEqual(Option.getOrUndefined(decode(text)), answer)
    ) {
      return yield* Effect.fail(failure('unexpected public answer'));
    }
  }
  const proof = Proof.make(Object.freeze({}));
  receipts.set(proof, receipt);
  return proof;
});
