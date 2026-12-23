import { Result } from 'effect';

import type { BenchmarkBinding } from './seed.mts';
import {
  benchmarkEligibleCount,
  benchmarkProduct,
  decodeBenchmarkSeed,
  isBenchmarkCatalogRef,
  sizes,
} from './seed.mts';

const routes = {
  autocomplete: '/oauth/storefront/search/suggestions',
  filtered: '/oauth/storefront/search',
  full: '/oauth/storefront/search/full',
} as const;

export const benchmarkWorkloadProfile = {
  concurrency: 50,
  fullSearchSort: 'RELEVANCE',
  lexical: { cs: 'attested morphology and word prefix', en: 'bounded typo without morphology or translation' },
  samplesPerOperation: 1000,
  version: 'd26-interleaved-v3',
} as const;

const post = <Operation extends keyof typeof routes, Payload, Expected>(
  operation: Operation,
  payload: Payload,
  expected: Expected,
) => ({ expected, method: 'POST', operation, path: routes[operation], payload }) as const;

const selectOrdinal = (seed: number, population: number, triplet: number) => {
  if (triplet === 0) {
    return population - 1;
  }
  if (triplet <= 3) {
    return triplet - 1;
  }
  if (triplet === 13) {
    return 6;
  }
  if (triplet <= 11 || triplet === 14) {
    return 5;
  }
  return 2 + ((triplet * 65_537 + seed) % (population - 4));
};

const locale = (triplet: number) => {
  if ([6, 7, 9, 10].includes(triplet)) {
    return 'cs';
  }
  if ([8, 11, 13].includes(triplet)) {
    return 'en';
  }
  return triplet % 2 === 0 ? 'cs' : 'en';
};

const listingRequestFor = (seed: number, binding: BenchmarkBinding, triplet: number, ordinal: number) => {
  const { population } = binding;
  const languageTag = locale(triplet);
  const product = benchmarkProduct(seed, ordinal, population);
  const productRef = binding.products[product.id]?.productRef;
  if (!productRef || !isBenchmarkCatalogRef(productRef, binding.tenantId, 'product')) {
    return Result.fail({ fact: 'listing Product binding' } as const);
  }
  const expected =
    product.disposition === 'public'
      ? { requiredProductRef: productRef }
      : { excludedProductRef: productRef, productCount: 0 };
  const selectivity = ordinal === population - 1 ? 'rare' : 'common';
  const listing = {
    facets: 'include',
    filters: { categories: [binding.categories[selectivity]] },
    languageTag,
    pageSize: 24,
    sort: 'TITLE_ASC',
  } as const;
  if (triplet === 4) {
    const terminal = benchmarkProduct(seed, population - 2, population);
    const terminalRef = binding.products[terminal.id]?.productRef;
    if (!terminalRef || !isBenchmarkCatalogRef(terminalRef, binding.tenantId, 'product')) {
      return Result.fail({ fact: 'terminal Product binding' } as const);
    }
    return Result.succeed(
      post('filtered', listing, { productCount: benchmarkEligibleCount(population, 'common'), terminalRef }),
    );
  }
  if (triplet !== 0 && triplet !== 12) {
    return Result.succeed(post('filtered', { ...listing, query: product.token }, expected));
  }
  const values = sizes.map((size) => ({ kind: 'controlled', valueRef: binding.sizeValues[size] }) as const);
  const selected = values.slice(0, triplet === 12 ? 2 : 1);
  const rare = benchmarkProduct(seed, population - 1, population);
  const rareBound = binding.products[rare.id];
  const rareMembers = rare.variants.map(({ id }) => rareBound?.members[id]?.variantRef);
  if (
    !rareBound ||
    !rareMembers.every((ref) => ref !== undefined && isBenchmarkCatalogRef(ref, binding.tenantId, 'variant'))
  ) {
    return Result.fail({ fact: 'rare member binding' } as const);
  }
  return Result.succeed(
    post(
      'filtered',
      {
        ...listing,
        filters: {
          attributes: [{ definitionRef: binding.sizeDefinition, values: selected }],
          categories: [binding.categories.rare],
        },
      },
      {
        facet: {
          definitionRef: binding.sizeDefinition,
          values: values.map((value) => ({ count: 1, value })),
        },
        memberWitnesses: rareMembers.slice(0, selected.length),
        productCount: benchmarkEligibleCount(population, 'rare'),
        requiredProductRef: rareBound.productRef,
      },
    ),
  );
};

const codeRequestFor = (
  binding: BenchmarkBinding,
  triplet: number,
  product: ReturnType<typeof benchmarkProduct>,
  { members, productRef }: BenchmarkBinding['products'][string],
  languageTag: ReturnType<typeof locale>,
) => {
  const [xs] = product.variants;
  const member = xs === undefined ? undefined : members[xs.id];
  if (
    !xs ||
    !member ||
    !isBenchmarkCatalogRef(member.variantRef, binding.tenantId, 'variant') ||
    !isBenchmarkCatalogRef(member.packageDefinitionRef, binding.tenantId, 'package-definition')
  ) {
    return Result.fail({ fact: 'exact code member binding' } as const);
  }
  const codeKind = triplet === 0 ? 'sku' : 'gtin';
  return Result.succeed(
    post(
      'full',
      { languageTag, query: codeKind === 'sku' ? xs.sku : xs.package.gtin },
      {
        first: {
          productRef,
          reason: {
            codeKind,
            kind: 'current_code',
            target:
              codeKind === 'sku'
                ? { kind: 'variant', variantRef: member.variantRef }
                : { kind: 'package_level', packageDefinitionRef: member.packageDefinitionRef },
          },
        },
      },
    ),
  );
};

const fullRequestFor = (seed: number, binding: BenchmarkBinding, triplet: number, ordinal: number) => {
  const { population } = binding;
  const product = benchmarkProduct(seed, ordinal, population);
  const bound = binding.products[product.id];
  if (!bound || !isBenchmarkCatalogRef(bound.productRef, binding.tenantId, 'product')) {
    return Result.fail({ fact: 'Full Search Product binding' } as const);
  }
  const { productRef } = bound;
  const languageTag = locale(triplet);
  if (triplet === 0 || triplet === 5) {
    return codeRequestFor(binding, triplet, product, bound, languageTag);
  }
  if (triplet === 6 || triplet === 8) {
    const shared = benchmarkProduct(seed, 3, population);
    const orderedProductRefs = (languageTag === 'cs' ? [3, 4] : [2, 3]).map(
      (match) => binding.products[benchmarkProduct(seed, match, population).id]?.productRef,
    );
    if (
      !shared.description ||
      !orderedProductRefs.every((ref) => ref !== undefined && isBenchmarkCatalogRef(ref, binding.tenantId, 'product'))
    ) {
      return Result.fail({ fact: 'ambiguous description binding' } as const);
    }
    return Result.succeed(
      post('full', { languageTag, query: shared.description[languageTag] }, { orderedProductRefs }),
    );
  }
  if (triplet === 14) {
    return Result.succeed(
      post(
        'full',
        { languageTag, query: product.title[languageTag] },
        { first: { productRef, reason: { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' } } },
      ),
    );
  }
  const lexical = new Map([
    [7, { mechanism: 'prefix', query: 'zidl' }],
    [9, { mechanism: 'morphology', query: 'zidlemi' }],
    [10, { mechanism: 'direct', query: 'zidle' }],
    [13, { mechanism: 'typo', query: 'phnoe' }],
  ]).get(triplet);
  if (triplet === 11) {
    return Result.succeed(post('full', { languageTag, query: 'zidlemi' }, { orderedProductRefs: [] }));
  }
  if (lexical !== undefined) {
    return Result.succeed(
      post(
        'full',
        { languageTag, query: lexical.query },
        {
          orderedProductRefs: [productRef],
          textReason: { field: 'PRODUCT_TITLE', mechanism: lexical.mechanism },
        },
      ),
    );
  }
  const expected =
    product.disposition === 'public'
      ? { requiredProductRef: productRef }
      : { excludedProductRef: productRef, productCount: 0 };
  return Result.succeed(post('full', { languageTag, query: product.token }, expected));
};

const makeTriplet = (seed: number, binding: BenchmarkBinding, triplet: number) => {
  const { population } = binding;
  const ordinal = selectOrdinal(seed, population, triplet);
  const product = benchmarkProduct(seed, ordinal, population);
  const productRef = binding.products[product.id]?.productRef;
  if (!productRef || !isBenchmarkCatalogRef(productRef, binding.tenantId, 'product')) {
    return Result.fail({ fact: 'Product binding' } as const);
  }
  const languageTag = locale(triplet);
  const expected =
    product.disposition === 'public'
      ? { requiredProductRef: productRef }
      : { excludedProductRef: productRef, productCount: 0 };
  const autocomplete = post('autocomplete', { languageTag, query: product.token }, expected);
  return Result.all([
    Result.succeed(autocomplete),
    fullRequestFor(seed, binding, triplet, ordinal),
    listingRequestFor(seed, binding, triplet, ordinal),
  ] as const);
};

type Triplet = Result.Result.Success<ReturnType<typeof makeTriplet>>;
/** Fixed schedule, independent of responses; only committed owner references enter requests and oracles. */
export const benchmarkWorkload = (
  seed: number,
  binding: BenchmarkBinding,
): Result.Result<readonly Triplet[number][], { readonly fact: string }> => {
  const decoded = decodeBenchmarkSeed(seed);
  if (Result.isFailure(decoded)) {
    return Result.fail({ fact: 'unsigned 32-bit seed' });
  }
  const validated = decoded.success;
  if (binding.seed !== validated || binding.population < 9) {
    return Result.fail({ fact: 'fixture binding' } as const);
  }
  if (
    !isBenchmarkCatalogRef(binding.categories.common, binding.tenantId, 'product-category') ||
    !isBenchmarkCatalogRef(binding.categories.rare, binding.tenantId, 'product-category') ||
    binding.categories.common.resourceId === binding.categories.rare.resourceId ||
    !isBenchmarkCatalogRef(binding.sizeDefinition, binding.tenantId, 'attribute-definition') ||
    !sizes.every((size) =>
      isBenchmarkCatalogRef(binding.sizeValues[size], binding.tenantId, 'controlled-attribute-value'),
    ) ||
    new Set(sizes.map((size) => binding.sizeValues[size].resourceId)).size !== sizes.length
  ) {
    return Result.fail({ fact: 'filter binding' });
  }
  return Result.map(
    Result.all(
      Array.from({ length: benchmarkWorkloadProfile.samplesPerOperation }, (_, triplet) =>
        makeTriplet(validated, binding, triplet),
      ),
    ),
    (triplets) => triplets.flatMap((triplet) => [...triplet]),
  );
};
