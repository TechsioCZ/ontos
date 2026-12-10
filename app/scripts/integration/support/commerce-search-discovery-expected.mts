const fixtureId = 'guest-czech-mug';
const revision = 1;

/** Acceptance oracle, authored from fixture intent, never from Search output. */
export const discoveryExpectedFacts = Object.freeze({
  [fixtureId]: Object.freeze({
    [revision]: Object.freeze({
      exactSku: Object.freeze({ product: 'permitted', variantHint: 'permittedVariant' } as const),
      intent: Object.freeze({
        hiddenTitle: 'Horní hrnek - skrytý',
        languageTag: 'cs',
        permittedSku: 'NATIVE-MUG-CS-001',
        permittedTitle: 'Horní hrnek - viditelný',
      }),
      title: Object.freeze({
        query: 'Horní hrnek',
        visibleProducts: Object.freeze(['permitted'] as const),
      }),
    }),
  }),
});

export const lookupDiscoveryExpectedFacts = (identity: { readonly id: string; readonly revision: number }) =>
  identity.id === fixtureId && identity.revision === revision ? discoveryExpectedFacts[fixtureId][revision] : undefined;
