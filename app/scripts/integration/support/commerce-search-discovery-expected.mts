const fixtureId = 'guest-czech-mug';
const revision = 1;
const permittedSku = 'NATIVE-MUG-CS-001';
const visibleProducts = Object.freeze(['permitted'] as const);

/** Product and Variant labels must resolve to owner-issued IDs, never IDs learned from Search. */
export const discoveryExpectedFacts = Object.freeze({
  [fixtureId]: Object.freeze({
    [revision]: Object.freeze({
      exactSku: Object.freeze({
        codeMatches: Object.freeze([Object.freeze({ code: 'SKU', historical: false, kind: 'code' } as const)] as const),
        exactTarget: Object.freeze({ kind: 'variant', variantId: 'permittedVariant' } as const),
        query: permittedSku,
        visibleProducts,
      }),
      intent: Object.freeze({
        hiddenTitle: 'Horní hrnek - skrytý',
        languageTag: 'cs-CZ',
        permittedSku,
        permittedTitle: 'Horní hrnek - viditelný',
      }),
      packageGtin: Object.freeze({
        codeMatches: Object.freeze([
          Object.freeze({ code: 'GTIN', historical: false, kind: 'code' } as const),
        ] as const),
        query: '4006381333931',
        visibleProducts,
      }),
      title: Object.freeze({
        codeMatches: Object.freeze([] as const),
        query: 'Horní hrnek',
        visibleProducts,
      }),
    }),
  }),
});

export const lookupDiscoveryExpectedFacts = (identity: { readonly id: string; readonly revision: number }) =>
  identity.id === fixtureId && identity.revision === revision ? discoveryExpectedFacts[fixtureId][revision] : undefined;
