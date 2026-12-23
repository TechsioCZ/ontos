const fixtureId = 'guest-czech-mug';
const revision = 1;
const permittedSku = 'NATIVE-MUG-CS-001';
export interface DiscoveryAxis {
  readonly attributeId: string;
  readonly blueId: string;
  readonly blueVariantId: string;
  readonly capacityAttributeId: string;
  readonly foreignUnitId: string;
  readonly largeId: string;
  readonly productId: string;
  readonly redId: string;
  readonly redVariantId: string;
  readonly sizeAttributeId: string;
  readonly smallId: string;
  readonly unitId: string;
}
/** This native host has no Registry credential. Every public hit must report that, not a missing route or a URL. */
export const discoveryUnavailableLink = Object.freeze({
  reason: 'TEMPORARILY_UNAVAILABLE',
  state: 'unavailable',
} as const);
export const discoveryAxisSku = 'GLAZE-RED-671';
export const discoveryVariantGtin = '5901234123457';
export const discoveryDualSku = 'MODRÁ';
export const discoveryFormerSku = 'LEGACY-CUP-7149';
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

export const discoveryInventory = Object.freeze({
  newSku: 'QUARTZ-NEW-962',
  newTitle: 'Čajník z litiny',
  oldSku: 'QUARTZ-OLD-804',
});

export const discoveryDeniedProduct = Object.freeze({
  englishTitle: 'Highland mug - private',
  title: 'Horní hrnek - soukromý',
});

export const discoverySecondCorpus = Object.freeze({
  englishProducts: Object.freeze(['Stoneware set yellow amber mug', 'Stoneware set copper'] as const),
  products: Object.freeze(['Kameninová sada jantarová - hrnek', 'Kameninová sada měděná'] as const),
});

/** No journey configures a group order, so every Full Search answers the OntOS default. */
export const discoveryDefaultGroupOrder = Object.freeze(['PRODUCTS', 'CATEGORIES', 'CONTENT'] as const);

/**
 * No journey configures the allowed sorts or asks Retail prices, so every Product search answer offers the shipped
 * defaults' sorts in their configured order, none of them a price order (those need released prices).
 */
export const discoveryOfferedSorts = Object.freeze(['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] as const);

/** Equal public titles force the final identity tie-break independently of the lexical tier. */
export const discoveryRankingCorpus = Object.freeze({
  products: Object.freeze([
    'Potah stolu',
    'Potah stolu bílý',
    'Potah stolu bílý',
    'Potah na stůl',
    'Potah desky',
    'Potah stoku',
  ] as const),
  query: 'Potah stolu',
});

/** Fourteen titles plus eleven description matches fill 25 places without growing Retail beyond 30. */
const maximumQuery = 'Zinkovník';
export const discoveryMaximumCorpus = Object.freeze({
  products: Object.freeze(Array.from({ length: 14 }, (_, index) => `${maximumQuery} ${index + 101}`)),
  query: maximumQuery,
});

/** Each enabled group has one more eligible title than its default suggestion limit. */
export const discoveryLimitCorpus = Object.freeze({
  categories: Object.freeze(['Kameninová sada misek', 'Kameninová sada talířů', 'Kameninová sada šálků'] as const),
  content: Object.freeze([
    Object.freeze({ title: 'Kameninová sada inspirace', useKey: 'discovery-set-ideas' }),
    Object.freeze({ title: 'Kameninová sada péče', useKey: 'discovery-set-care' }),
    Object.freeze({ title: 'Kameninová sada výroba', useKey: 'discovery-set-making' }),
  ] as const),
  products: Object.freeze([
    'Kameninová sada bílá',
    'Kameninová sada modrá',
    'Kameninová sada černá',
    'Kameninová sada zelená - držák',
    'Kameninová sada žlutá',
    'Kameninová sada červená',
  ] as const),
  query: 'Kameninová sada',
});

export const discoveryPublication = Object.freeze({
  draftTitle: 'Malachitováglazura',
  title: 'Glazurování',
  useKey: 'discovery-glaze-notes',
});

export const discoveryPrivateFacts = Object.freeze({
  draftQuery: 'zirkonelka',
  draftTitle: 'Rozpracovaná zirkonelka',
  historicalSku: 'ARCHIVEX92741',
  internalTitle: 'Redakčníkartotéka',
  privateAttribute: 'Privátníobklad',
});

/** The same owner identities have different localized titles, never a fallback to Czech. */
export const discoveryEnglish = Object.freeze({
  hiddenTitle: 'Highland mug - hidden',
  languageTag: 'en-US',
  permittedTitle: 'Highland mug - visible',
  products: Object.freeze([
    'Stoneware set white',
    'Stoneware set blue',
    'Stoneware set black',
    'Stoneware set green',
    'Stoneware set yellow - phone',
    'Stoneware set red',
  ] as const),
});
