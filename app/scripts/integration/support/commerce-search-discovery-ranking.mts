import { isDeepStrictEqual } from 'node:util';

import type { Redacted } from 'effect';
import { Effect, Schema } from 'effect';
import { normalize, policyExchange } from './commerce-search-discovery-policy-exchange.mts';

import { observeDiscoveryTitleOrder } from './commerce-search-discovery-configuration.mts';
import type {
  DiscoveryConfigurationAccess,
  DiscoveryConfigurationProof,
  DiscoveryRefusedPolicyProof,
} from './commerce-search-discovery-configuration.mts';
import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoveryRankingCorpus,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryMembershipProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

import { isDiscoveryTenantsProof, observeDiscoverySecondRelevance } from './commerce-search-discovery-tenants.mts';
import type { DiscoveryTenantsProof } from './commerce-search-discovery-tenants.mts';

type Receipt = Parameters<typeof isDiscoveryTenantsProof>[1] & {
  readonly rankingProductIds: readonly string[];
  readonly tenantsProof: DiscoveryTenantsProof;
};
interface Input extends Receipt {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly rankingConfiguration: DiscoveryConfigurationAccess;
  readonly refusedPolicyProof: DiscoveryRefusedPolicyProof;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRankingProof'));
export type DiscoveryRankingProof = typeof Proof.Type;
const receipts = new WeakMap<
  object,
  Receipt & {
    readonly activationRevision: () => string;
    readonly restoredConfigurationProof: DiscoveryConfigurationProof;
  }
>();
const rankingReceipt = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return saved !== undefined &&
    saved.tenantsProof === input.tenantsProof &&
    isDiscoveryTenantsProof(saved.tenantsProof, input) &&
    isDeepStrictEqual(saved.rankingProductIds, input.rankingProductIds)
    ? saved
    : null;
};
export const discoveryRankingRevision = (proof: typeof Schema.Unknown.Type, input: Receipt) =>
  rankingReceipt(proof, input)?.activationRevision() ?? null;
export const discoveryRankingRestoredConfiguration = (proof: typeof Schema.Unknown.Type, input: Receipt) =>
  rankingReceipt(proof, input)?.restoredConfigurationProof ?? null;
export const isDiscoveryRankingProof = (proof: typeof Schema.Unknown.Type, input: Receipt) =>
  discoveryRankingRevision(proof, input) !== null;
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const { products, query } = discoveryRankingCorpus;
const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const RankingIds = Schema.Tuple([selector, selector, selector, selector, selector, selector]);
const hit = (ids: typeof RankingIds.Type, index: 0 | 1 | 2 | 3 | 4 | 5, ...mechanisms: string[]) => ({
  link: discoveryUnavailableLink,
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
  const listing = (
    ordered: typeof items,
    sort?: 'TITLE_ASC' | 'TITLE_DESC' | 'RELEVANCE',
    applied = sort ?? 'RELEVANCE',
  ) => ({
    answer: { items: ordered, sort: applied, sorts: discoveryOfferedSorts, state: 'results', total },
    body: sort === undefined ? body : { ...body, sort },
    route: 'product-searches',
  });
  const disabled = { state: 'disabled' };
  const ascending = [synonym, morphology, typo, exact, ...tied];
  const descending = [...tied, exact, typo, morphology, synonym];
  return {
    before: [
      listing(items),
      {
        answer: {
          categories: disabled,
          content: disabled,
          groupOrder: discoveryDefaultGroupOrder,
          products: { items, total },
          state: 'results',
        },
        body,
        route: 'searches',
      },
      {
        answer: { groups: [{ group: 'PRODUCTS', items: [exact] }], state: 'suggestions' },
        body,
        route: 'search-suggestions',
      },
      listing(ascending, 'TITLE_ASC'),
      listing(descending, 'TITLE_DESC'),
      listing(items),
    ],
    configured: [
      listing(ascending, undefined, 'TITLE_ASC'),
      listing(items, 'RELEVANCE'),
      listing(descending, 'TITLE_DESC'),
      listing(ascending, undefined, 'TITLE_ASC'),
    ],
    restored: [listing(items)],
  };
};
export const verifyDiscoveryRanking = Effect.fn('Discovery.verifyRanking')(function* verifyRanking(input: Input) {
  const { catalog, configurationProof, d24BaseUrl, groupsProof, productsOnlyProof, projectionRevision } = input;
  const limitProductIds = [...input.limitProductIds];
  const rankingProductIds = [...input.rankingProductIds];
  const receipt = {
    catalog,
    configurationProof,
    englishProjectionRevision: input.englishProjectionRevision,
    groupsProof,
    limitProductIds,
    productsOnlyProof,
    projectionRevision,
    rankingProductIds,
    tenants: structuredClone(input.tenants),
    tenantsProof: input.tenantsProof,
  };
  const lane = projectionRevision.split(':')[0] ?? projectionRevision;
  const existing = new Set([
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    ...limitProductIds,
    ...receipt.tenants.second.productIds,
    ...receipt.tenants.second.variantIds,
    lane,
  ]);
  if (
    input.rankingConfiguration.groupsProof !== groupsProof ||
    !servingRevision(projectionRevision) ||
    !isDiscoveryMembershipProof(receipt) ||
    !isDiscoveryTenantsProof(receipt.tenantsProof, receipt) ||
    !Schema.is(RankingIds)(rankingProductIds) ||
    new Set(rankingProductIds).size !== products.length ||
    rankingProductIds.some((id) => existing.has(id))
  ) {
    return yield* Effect.fail(new Error('D24 ranking: invalid publication or activation'));
  }
  const secrets = [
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
  const exchange = policyExchange(d24BaseUrl, input.bearer, secrets, headerSecrets);
  const { before, configured, restored } = questions(rankingProductIds);
  const ask = Effect.fnUntraced(function* ask(batch: typeof before) {
    for (const [index, { answer, body: request, route }] of batch.entries()) {
      const actual = yield* exchange(route, request, `D24 ranking ${index} ${route}`);
      if (!isDeepStrictEqual(actual, answer)) {
        const difference = discoveryAnswerDifference(answer, actual, secrets);
        return yield* Effect.fail(new Error(`D24 ranking ${index} ${route}: unexpected public answer: ${difference}`));
      }
    }
    return yield* Effect.void;
  });
  yield* ask(before);
  const activation = yield* observeDiscoveryTitleOrder(
    { ...input.rankingConfiguration, configurationProof, refusedPolicyProof: input.refusedPolicyProof },
    Effect.andThen(ask(configured), observeDiscoverySecondRelevance(receipt.tenantsProof, receipt)),
  );
  yield* ask(restored);
  const proof = Proof.make(Object.freeze({}));
  receipts.set(proof, { ...receipt, ...activation });
  return proof;
});
