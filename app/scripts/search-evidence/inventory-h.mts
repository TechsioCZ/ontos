import { withdrawalCases } from './withdrawal.mts';
import type { SearchEvidenceBoundary, SearchEvidenceInventoryEntrySchema } from './schema.mts';

export const commerceAcceptanceInventoryHRevision = 'd26-h-v17';
const fixtureRevisionH = 'd26-h-v2';
export const commerceConsumer = 'commerce';
export const coreConsumer = 'core';
export const unitBoundary = 'UNIT_REFERENCE';
export const sqlBoundary = 'POSTGRESQL';
export const nativeBoundary = 'NATIVE_COMPOSITION';
export const capacityBoundary = 'CAPACITY';
export const processFailure = 'ASSERTION_FAILED';
export const missingOwner = 'OWNER_PREREQUISITE';
export const missingFile = 'MISSING_REQUIRED_FILE';
export const missingInfrastructure = 'INFRASTRUCTURE_PREREQUISITE';
export const notSelected = 'NOT_SELECTED';
export const dryRunReason = 'DRY_RUN';
export const missingEvidence = 'NO_SCENARIO_EVIDENCE';

export interface AcceptanceBlocker {
  readonly dependencyIssue: number;
  readonly dependencyOwner: string;
  readonly unblocksWhen: string;
}

const d25 = 'D25 Storefront';
const category = 'Catalog / Category';
const content = 'D23 Content';
const context = 'Commerce Customer Context / Assortment';
const pricing = 'Pricing / Availability';
const storefrontSearch = 'storefrontSearch';
const fullSearch = 'fullSearch';
const autocomplete = 'autocomplete';
const marketplace = 'd24-owner-journey';
const recovery = 'projectionRecovery';
const portfolio = 'd24-capacity';
const operations = 'd24-operations';
const correctness = 'structured-correctness';
const d24 = 'd24';
const differential = 'differential';
const runtimeRole = 'runtime-role';
const reference = 'reference';
const nonInference = 'disclosure-isolation';
const inspectDiagnostics = 'inspectDiagnostics';
const nativeSinks = 'native-sinks';
const outcomes = 'truthful-outcomes';
const invalid = 'INVALID';
const unavailable = 'UNAVAILABLE';

const blocker = (dependencyIssue: number, dependencyOwner: string, unblocksWhen: string): AcceptanceBlocker => ({
  dependencyIssue,
  dependencyOwner,
  unblocksWhen,
});
const retail = blocker(
  1626,
  context,
  'Exercise Current Retail and both B2B bindings through D24 without Guest fallback.',
);
const newB2bBinding =
  'Establish the Current new B2B binding and replay the old Guest result and continuation under it, proving no stale positive release.';
const listingMetric = blocker(
  1696,
  pricing,
  'Compose the real Pricing (with Price Group Catalog) and Availability (with Inventory) owners in a native D24 host and prove there the Retail one-unit comparable minimum, range and sorting, B2C stock, and each owner outage and recovery.',
);
const currentCategory = blocker(
  1694,
  category,
  'Open the exact Current public Category from a D24 search hit through the owner-approved Category port.',
);
const currentContent = blocker(
  1460,
  content,
  'Prove Current Selection and Publication in the actual locale through the owner boundary.',
);
const hybridGroups = blocker(
  1815,
  'Search capability / approved provider',
  'Exercise Full Search and suggestions with authorized semantic candidates under EXPAND and RANK_ONLY.',
);
const productsOnly = 'Explicit Tenant/Storefront configuration disables Categories and Content.';
const browser = blocker(1575, d25, 'Exercise server BFF, safe Current URL and detail recheck in an actual storefront.');
const sink = blocker(
  1709,
  'Native infrastructure / exporters',
  'Inspect actual access logs, exporters and provider sinks using synthetic sentinels.',
);

type FixtureScope = typeof SearchEvidenceInventoryEntrySchema.Encoded.scopedFixtureRefs;
const tenantA = 'synthetic-tenant-a';
const tenantB = 'synthetic-tenant-b';
const czech = 'cs-CZ';
const english = 'en-US';
const guest = 'guest';
const storefrontA = 'synthetic-storefront-a';
const legalEntityA = 'synthetic-le-a';
const guestA = {
  legalEntity: legalEntityA,
  locale: czech,
  storefront: storefrontA,
  subjectClass: guest,
  tenant: tenantA,
};
const guestB = {
  legalEntity: 'synthetic-le-b',
  locale: english,
  storefront: 'synthetic-storefront-b',
  subjectClass: guest,
  tenant: tenantB,
};
const englishA = { ...guestA, locale: english };
const retailA = { ...guestA, subjectClass: 'retail' };
const b2bA = { ...guestA, subjectClass: 'b2b' };
const operator = 'operator';
const operatorA = { ...guestA, subjectClass: operator };
const coreA = { tenant: tenantA };

export const coreUnitSuite = 'core-search-unit';
export const coreSqlSuite = 'core-search-integration';
export const commerceUnitSuite = 'commerce-search-unit';
export const commerceSqlSuite = 'commerce-search-integration';
export const projectionPostgres = 'projection-run-state-postgres.test.ts';
export const configurationPostgres = 'configuration-persistence-postgres.test.ts';
/**
 * Restore and recovery against PostgreSQL as the runtime role. Its limits: the rebuild after RECOVER is staged by
 * the test, not run by the real projection runner; the restore is logical (T1 documents and their seal are
 * published again), not a database backup restore; and it has no executed Privacy DELETE case yet.
 */
const storefrontRecovery = 'storefront-recovery-postgres.test.ts';
export const coreUnitFiles = [
  'search-generations.test.ts',
  'search-planning.test.ts',
  'search-retrieval.test.ts',
  'search-lexical.test.ts',
  'search-coverage.test.ts',
  'search-relations.test.ts',
  'search-representations.test.ts',
];
export const coreSqlFiles = [
  'search-generations.test.ts',
  'search-persistence.test.ts',
  'search-worker-snapshot.test.ts',
];
const businessOracle = 'search-structured-business-cases.test.ts';
const lexicalCase = 'H3-LEXICAL';
const lexicalPlanTest = 'lexical-plan.test.ts';
const lexiconTest = 'lexicon.test.ts';
const witnessesTest = 'discovery-witnesses.test.ts';
const relevanceTest = 'discovery-relevance.test.ts';
const uncertaintyTest = 'discovery-uncertainty.test.ts';
const diagnosticsTest = 'discovery-diagnostics.test.ts';
const hiddenPairTest = 'discovery-hidden-pair.test.ts';
const queryGroupsTest = 'query-groups.test.ts';
const queryOutcomeTest = 'query-outcome.test.ts';
const facetsTest = 'facets.test.ts';
const policyTest = 'configuration-policy.test.ts';
const configurationLifecycle = 'configuration-lifecycle.test.ts';
const projectionLifecycle = 'projection-lifecycle.test.ts';
export const commerceUnitFiles = [
  'foundation-contracts.test.ts',
  facetsTest,
  policyTest,
  configurationLifecycle,
  projectionLifecycle,
];

interface Scenario {
  readonly blocker: AcceptanceBlocker | undefined;

  readonly entry: typeof SearchEvidenceInventoryEntrySchema.Encoded;
  readonly proof: { readonly files: readonly string[]; readonly suiteId?: string | undefined };
}

interface CaseDetails {
  readonly dependency?: AcceptanceBlocker;
  readonly outcomeCodes?: readonly string[];
  readonly proofFiles?: readonly string[];
  readonly scope?: FixtureScope;
}
type Case = readonly [id: string, expected: string, details?: AcceptanceBlocker | CaseDetails];

const entry = (options: {
  readonly boundary: SearchEvidenceBoundary;
  readonly consumer: string;
  readonly fixture: string;
  readonly issue: number;
  readonly operation: string;
  readonly scenario: Case;
  readonly scope: FixtureScope;
  readonly suiteId: string | undefined;
  readonly variant: string;
}): Scenario => {
  const [scenarioId, expectedRef, declaration = {}] = options.scenario;
  const details = 'dependencyIssue' in declaration ? { dependency: declaration } : declaration;
  return {
    blocker: details.dependency,
    entry: {
      boundary: options.boundary,
      consumer: options.consumer,
      expectedRef,
      fixtureId: options.fixture,
      fixtureRevision:
        options.fixture === marketplace && options.boundary === nativeBoundary ? 'd26-d24-v3' : fixtureRevisionH,
      issue: options.issue,
      obligation: 'mandatory',
      outcomeCodes: details.outcomeCodes ?? [],
      reasonCodes: {
        BLOCKED:
          options.boundary === sqlBoundary
            ? [missingOwner, missingFile, missingInfrastructure]
            : [missingOwner, missingFile],
        FAIL: [processFailure],
        'N/A': [],
        'NOT RUN': [dryRunReason, missingEvidence, notSelected],
      },
      routeOrOperation: options.operation,
      scenarioId,
      scopedFixtureRefs: details.scope ?? options.scope,
      variant: options.variant,
    },
    proof: { files: options.suiteId === undefined ? [] : (details.proofFiles ?? []), suiteId: options.suiteId },
  };
};

const commerceCases = (
  issue: number,
  fixture: string,
  operation: string,
  boundary: SearchEvidenceBoundary,
  variant: string,
  scope: FixtureScope,
  cases: readonly Case[],
  suiteId?: string,
): readonly Scenario[] =>
  cases.map((scenario) =>
    entry({
      boundary,
      consumer: commerceConsumer,
      fixture,
      issue,
      operation,
      scenario,
      scope,
      suiteId,
      variant,
    }),
  );

const targets: readonly Case[] = [
  [
    'H1-03',
    'Current exact SKU returns one Product with its unique usable Variant or Package hint.',
    { proofFiles: [queryGroupsTest] },
  ],
  [
    'H1-04',
    'GTIN retains the attributed packaging level without fabricating Option or Quantity.',
    { proofFiles: [queryGroupsTest] },
  ],
];
const h3: readonly Case[] = [
  [
    'H3-01',
    'Catalog SKU normalization preserves internal punctuation and leading zeroes; no fuzzy identity.',
    { proofFiles: [lexicalPlanTest] },
  ],
  [
    'H3-02',
    'Only attributed GTIN identifies an exact packaging target, with no fabricated Option.',
    { proofFiles: [queryGroupsTest] },
  ],
  [
    'H3-03',
    'Historical code retains original attribution, with no successor or ambiguous preselection.',
    { proofFiles: [queryGroupsTest] },
  ],
  [
    'H3-04',
    'One Product has distinct safe matches and only one compatible usable Current preselection.',
    { proofFiles: [witnessesTest] },
  ],
  [
    'H3-05',
    'Axis OR/AND uses one coherent Variant; Unit and prospective counts are safe and distinct.',
    { proofFiles: [facetsTest] },
  ],
  [
    'H3-06',
    'Current SUBTREE includes eligible manually created Products, independent of ERP correlation.',
    { proofFiles: [facetsTest] },
  ],
  [
    'H3-08',
    'Strict omits red code with blue filter; broad may include distinct witnesses without a conflicting hint.',
    { proofFiles: [witnessesTest] },
  ],
  [
    'H3-11',
    'Exact effective policy changes fieldset, bounds, counts, sort and ties without cross-tenant leakage.',
    { proofFiles: [policyTest, configurationLifecycle] },
  ],
];
const h4: readonly Case[] = [
  [
    'H4-01',
    'Blank text performs no search; authorized explicit browse remains distinct.',
    { outcomeCodes: ['EMPTY_QUERY'], proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-02',
    'Invalid or too-complex input is typed invalid, not zero or outage.',
    { outcomeCodes: [invalid], proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-03',
    'Valid, healthy no-match produces neutral safe empty.',
    { outcomeCodes: ['HEALTHY_EMPTY'], proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-04',
    'Uncertain coverage omits affected scope instead of classifying it as ineligible.',
    { proofFiles: [uncertaintyTest] },
  ],
  [
    'H4-05',
    'Even all-omitted results never expose Partial, omitted identities, counts or reasons.',
    { proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-06',
    'Mandatory outage is unavailable; an explicitly disabled group is not an empty or failed group.',
    { outcomeCodes: [unavailable, 'DISABLED'], proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-09',
    'No bounded-subset count or global sort; stale continuation restarts or invalidates.',
    { outcomeCodes: ['RESTART_REQUIRED'], proofFiles: [queryOutcomeTest] },
  ],
  [
    'H4-13',
    'Retry rechecks Current subject, locale and I4 policy before returning facts.',
    { proofFiles: [queryOutcomeTest] },
  ],
];
const relevance: readonly Case[] = [
  ['H5-R01', 'Safe exact SKU/GTIN target leads default Product relevance.', { proofFiles: [relevanceTest] }],
  [
    'H5-R02',
    'Exact title, direct, morphology, synonym and typo tiers preserve deterministic ties and explicit sort.',
    { proofFiles: [relevanceTest] },
  ],
  [
    'H5-R03',
    'CS lexical slots, prefixes, CS-MORPH, active synonym and bounded typo remain distinct.',
    { proofFiles: [lexicalPlanTest] },
  ],
  [
    'H5-R04',
    'EN typo and isolated synonym work without EN morphology or cross-language expansions.',
    { proofFiles: [lexiconTest], scope: englishA },
  ],
  [
    'H5-R05',
    'Hidden, draft, withdrawn and foreign inputs or false codes cannot affect safe results.',
    { proofFiles: [hiddenPairTest, queryGroupsTest] },
  ],
  [
    'H5-R06',
    'SUBTREE and coherent Variant Axis/Unit filters produce prospective distinct counts.',
    { proofFiles: [facetsTest] },
  ],
  [
    'H5-R07',
    'Both I4 policy pairs produce the independently specified matching and metric results.',
    { proofFiles: [witnessesTest] },
  ],
  [
    'H5-R08',
    'Full and autocomplete retain effective membership with separate default and configured limits.',
    { proofFiles: ['query-pipeline.test.ts'] },
  ],
  [
    'H5-R09',
    'Missing owner proof is typed unavailable, not fast empty.',
    { outcomeCodes: [unavailable], proofFiles: [uncertaintyTest] },
  ],
];

/** The static GOLD H inventory. Owners and evidence boundaries are deliberately not interchangeable. */
export const commerceAcceptanceScenariosH: readonly Scenario[] = [
  ...(
    [
      [
        1704,
        marketplace,
        'H1-06',
        'Default Full Search and suggestions share Current context with all groups on and 5/2/2 suggestion limits.',
        'Product Full Search and suggestions share Current context with an explicit Product bound.',
      ],
      [
        1706,
        correctness,
        'H3-12',
        'Default Full Search and suggestions retain effective hybrid semantics with all groups on.',
        'Product Full Search and suggestions retain effective Product hybrid semantics and configured bounds.',
      ],
      [
        1708,
        correctness,
        'H5-R08',
        'Default Full Search and suggestions retain effective membership and default group limits.',
        'Product Full Search and suggestions retain effective Product membership and configured Product limits.',
      ],
    ] as const
  ).flatMap(([issue, fixture, id, defaults, configured]) => [
    ...commerceCases(issue, fixture, storefrontSearch, nativeBoundary, 'd24-default-groups', guestA, [
      [id, defaults, id === 'H3-12' ? hybridGroups : {}],
    ]),
    ...commerceCases(issue, fixture, storefrontSearch, nativeBoundary, 'd24-products-only', guestA, [
      [id, `${productsOnly} ${configured}`, id === 'H3-12' ? hybridGroups : {}],
    ]),
  ]),
  ...(
    [
      ['d24-tenant-a', guestA, 'A', 'B'],
      ['d24-tenant-b', guestB, 'B', 'A'],
    ] as const
  ).flatMap(([variant, scope, own, foreign]) =>
    commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, variant, scope, [
      [
        'H2-01',
        `From populated storefront ${own}, colliding IDs in ${foreign} do not affect hits, language, config, cache or cursors.`,
        { scope },
      ],
    ]),
  ),
  ...commerceCases(1704, marketplace, storefrontSearch, nativeBoundary, 'd24-retail', retailA, [
    ['H1-02', 'Current Retail results honor exact subject binding without Guest fallback.', {}],
  ]),
  ...commerceCases(1704, marketplace, storefrontSearch, nativeBoundary, 'd24-b2b', b2bA, [
    ['H1-02', 'Current B2B results honor exact counterparty and commercial scope without Guest fallback.', {}],
  ]),
  ...withdrawalCases.flatMap(({ buyer, locale, phase, records, route, variant }) =>
    commerceCases(1704, 'company-baskets', route, nativeBoundary, variant, { ...b2bA, locale }, [
      ['H1-02', `Buyer ${buyer} ${phase} withdrawal: only ${records.join(' and ')} on ${route} in ${locale}.`, {}],
    ]),
  ),
  ...(
    [
      ['d24-guest-a', guestA, 'Guest A returns only P1.'],
      ['d24-guest-b', guestB, 'Guest B returns only P4.'],
      ['d24-b2b-a', b2bA, 'The first B2B binding returns only P1 and P2.'],
      ['d24-b2b-b', b2bA, 'The second B2B binding returns only P1 and P3.'],
      ['d24-retail', retailA, 'Retail returns only its exact Current grant.'],
    ] as const
  ).flatMap(([variant, scope, expected]) =>
    commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, variant, scope, [
      ['H2-02', expected, scope.subjectClass === retailA.subjectClass ? retail : {}],
    ]),
  ),
  ...commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, 'd24-shared-fallback', b2bA, [
    ['H2-02', 'Shared fallback requires explicit Product/context equivalence across subject classes.', retail],
  ]),
  ...commerceCases(1704, marketplace, storefrontSearch, unitBoundary, reference, guestA, targets, commerceUnitSuite),
  ...commerceCases(1704, marketplace, storefrontSearch, nativeBoundary, d24, guestA, [
    ['H1-01', 'Guest machine OAuth without shopper login or prior session returns only owner-approved Products.'],
    ...targets,
    ['H1-05', 'Category and Current public Content are separate locale-correct groups.'],
    ['H1-07', 'Owner changes after a hit are observed by a separate Current detail read; a hit is not a grant.'],
    ['H1-08', 'Foreign context returns no cross data and no fallback; effective I4 policies stay distinct.'],
    ['H1-09', 'A missing mandatory owner port produces a named prerequisite, not success.', currentCategory],
    ['H1-10', 'Full and autocomplete hybrid membership preserves hard predicates, typed source proof and bounds.'],
  ]),
  ...commerceCases(1704, marketplace, 'openCurrentDetail', nativeBoundary, 'd25', guestA, [
    ['H1-03', 'Open Current SKU target through the storefront-local BFF.', browser],
    ['H1-04', 'Open only an authorized Current packaging target from a GTIN hit.', browser],
    ['H1-05', 'Open Current Category, Page and Article by owner-approved storefront URL.', browser],
    [
      'H1-06',
      'Update filters/sort in-place and reject a late query, locale or subject response without losing focus.',
      blocker(
        1575,
        d25,
        'Exercise in-place filters, scroll/focus and out-of-order responses via the actual storefront BFF.',
      ),
    ],
    ['H1-07', 'Revocation between search and click prevents Current detail access.', browser],
    ['H1-08', 'Carry both effective I4 policy alternatives into the correct storefront detail journey.', browser],
  ]),
  ...commerceCases(1704, marketplace, storefrontSearch, nativeBoundary, 'category', guestA, [
    ['H1-05', 'Current Category forms a separate group and opens its exact authorized selection.', currentCategory],
  ]),
  ...commerceCases(1704, marketplace, storefrontSearch, nativeBoundary, 'listing-price', retailA, [
    ['H1-02', 'Optional listing price corresponds to the exact Current Retail or B2B context.', {}],
  ]),
  ...commerceCases(
    1704,
    marketplace,
    recovery,
    sqlBoundary,
    'restart',
    guestA,
    [
      [
        'H1-07',
        'Prove covered generation, publication, revision change and invalidation survive worker restart.',
        { proofFiles: [projectionPostgres, configurationPostgres] },
      ],
    ],
    commerceSqlSuite,
  ),
  ...commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, d24, guestA, [
    [
      'H2-03',
      'Hidden-only changes do not alter any observable result, aggregate, continuation or error, even with lag.',
    ],
    [
      'H2-04',
      'Another subject’s private price or Availability cannot affect membership, sorting, rank or text.',
      { scope: retailA },
    ],
    ['H2-06', 'Staff-only records, private Catalog fields and drafts do not affect customer search.'],
    ['H2-07', 'Staff selectors or admin operations are refused without an existence oracle.'],
    ['H2-08', 'Unsafe fields or targets requested by advanced policy cannot influence active customer results.'],
    [
      'H2-09',
      'Private preview through Shell never grants Staff Session rights to the simulated Guest across seven direct Search HTTP calls using single-use D24 delegation.',
    ],
    ['H2-10', 'Foreign/tampered cursors or unavailable authority safely fail with no internal metadata.'],
    ['H2-J', 'Every candidate, model input, representation, relation hop and evidence claim is authorized before use.'],
  ]),
  ...(
    [
      ['revoked', guestA, 'Reject stale positive results and continuation after Current rights are revoked.'],
      ['locale-changed', englishA, 'Reject stale positive results and continuation from the old Czech locale.'],
      ['subject-changed', b2bA, 'Reject stale positive results and continuation from the old Guest subject.'],
    ] as const
  ).flatMap(([variant, scope, expected]) => [
    ...commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, `${d24}-${variant}`, scope, [
      ['H2-05', expected],
    ]),
    ...commerceCases(1705, nonInference, storefrontSearch, nativeBoundary, `d25-${variant}`, scope, [
      [
        'H2-05',
        `${expected} Exercise the live browser and cache.`,
        variant === 'subject-changed'
          ? { ...browser, unblocksWhen: `${browser.unblocksWhen} ${newB2bBinding}` }
          : browser,
      ],
    ]),
  ]),
  ...commerceCases(
    1705,
    nonInference,
    storefrontSearch,
    unitBoundary,
    'paired-fixture',
    guestA,
    [
      [
        'H2-03',
        'Paired hidden-only changes preserve identical public payload and errors before any ranking or limits.',
        { proofFiles: [hiddenPairTest] },
      ],
    ],
    commerceUnitSuite,
  ),
  ...(
    [
      ['tenant-a', guestA, 'A', 'B'],
      ['tenant-b', guestB, 'B', 'A'],
    ] as const
  ).flatMap(([variant, scope, own, foreign]) =>
    commerceCases(
      1705,
      nonInference,
      storefrontSearch,
      sqlBoundary,
      `${runtimeRole}-${variant}`,
      scope,
      [
        [
          'H2-03',
          `FORCE RLS and CDC lag preserve authorized facets and ranks in tenant ${own} despite identical keys in ${foreign}.`,
          { proofFiles: [businessOracle] },
        ],
      ],
      coreSqlSuite,
    ),
  ),
  ...(
    [
      ['cs', guestA, 'Czech slots, morphology, synonyms and typo remain distinct without translation.'],
      ['en', englishA, 'English slots, synonyms and typo do not use Czech rules or morphology.'],
    ] as const
  ).flatMap(([language, scope, expected]) => [
    ...commerceCases(
      1706,
      correctness,
      storefrontSearch,
      unitBoundary,
      `${reference}-${language}`,
      scope,
      [[lexicalCase, expected, { proofFiles: [lexiconTest] }]],
      commerceUnitSuite,
    ),
    ...commerceCases(
      1706,
      correctness,
      storefrontSearch,
      sqlBoundary,
      `${differential}-${language}`,
      scope,
      [[lexicalCase, expected, { proofFiles: [businessOracle] }]],
      coreSqlSuite,
    ),
    ...commerceCases(1706, correctness, storefrontSearch, nativeBoundary, `${d24}-${language}`, scope, [
      [lexicalCase, expected],
    ]),
  ]),
  ...commerceCases(1706, correctness, storefrontSearch, unitBoundary, reference, guestA, h3, commerceUnitSuite),
  ...commerceCases(
    1706,
    correctness,
    storefrontSearch,
    sqlBoundary,
    differential,
    guestA,
    [
      ...h3.map(([id, expected, details]): Case => [id, expected, { ...details, proofFiles: [businessOracle] }]),
      [
        'H3-09',
        'On the red/blue fixture, the blue selection minimum is 500, versus the Product-level minimum of 100.',
        { proofFiles: [businessOracle] },
      ],
      [
        'H3-10',
        'Apply the comparable minimum before the range and sort individually unknown metrics last in both directions.',
        { proofFiles: [businessOracle] },
      ],
    ],
    coreSqlSuite,
  ),
  ...commerceCases(1706, correctness, storefrontSearch, nativeBoundary, d24, guestA, [
    ...h3,
    ['H3-07', 'Current localized Content only: no draft, withdrawn publication or implicit locale fallback.'],
    ['H3-09', 'Matching Selections vs Product-level minima differ exactly as approved in I4.', listingMetric],
    ['H3-10', 'Range, ASC and DESC share one comparable verified metric; unknown is not zero.', listingMetric],
  ]),
  ...commerceCases(1706, correctness, storefrontSearch, nativeBoundary, 'd25', guestA, [
    [
      'H3-12',
      'An autocomplete choice opens the same authorized target as the corresponding Full Search result.',
      browser,
    ],
  ]),
  ...commerceCases(1707, outcomes, storefrontSearch, unitBoundary, reference, guestA, h4, commerceUnitSuite),
  ...commerceCases(1707, outcomes, storefrontSearch, nativeBoundary, d24, guestA, [
    ...h4,
    [
      'H4-07',
      'Optional metric outage omits only an approved optional component, without fabricated zero or stock.',
      { scope: retailA },
    ],
    [
      'H4-08',
      'Active metric outage is unavailable; individual unknown is distinct under both policies.',
      { outcomeCodes: [unavailable], scope: retailA },
    ],
    [
      'H4-14',
      'Real provider failure falls back only if meaning, modality, completeness and all hard predicates survive.',
    ],
    ['H4-15', 'READY text does not prove that PENDING or FAILED visual/document representations are absent.'],
  ]),
  ...commerceCases(
    1707,
    outcomes,
    recovery,
    sqlBoundary,
    runtimeRole,
    guestA,
    [
      [
        'H4-10',
        'Known invalidation fences replay; inventory restores an unseen identity without treating partial inventory as delete.',
        { proofFiles: [projectionPostgres] },
      ],
      [
        'H4-11',
        'Failure during staging or activation never partially replaces a wider scope or activates incompatible data.',
        { proofFiles: [projectionPostgres] },
      ],
      [
        'H4-12',
        'Logical restore and RECOVER never revive a withdrawn or revoked Product or a retired synonym.',
        { proofFiles: [storefrontRecovery] },
      ],
    ],
    commerceSqlSuite,
  ),
  ...commerceCases(1707, outcomes, recovery, nativeBoundary, 'worker', guestA, [
    ['H4-10', 'Pause owner delivery with an active old generation; observe suppression and fresh inventory recovery.'],
    ['H4-11', 'Fail the real worker during replace and verify Current recovery without a partial activation.'],
    [
      'H4-12',
      'Restore after Content withdrawal without reviving Current owner denial.',
      blocker(
        1460,
        content,
        'After native Publication withdrawal, recover the worker from an older generation and prove the withdrawn Content stays absent while a still-published control returns.',
      ),
    ],
  ]),
  ...commerceCases(1708, correctness, storefrontSearch, unitBoundary, reference, guestA, relevance, commerceUnitSuite),
  ...commerceCases(
    1708,
    correctness,
    storefrontSearch,
    sqlBoundary,
    differential,
    guestA,
    [
      ...relevance.map(([id, expected, details]): Case => [
        id,
        id === 'H5-R08'
          ? 'SQL matches the oracle for effective membership at the default and configured limits.'
          : expected,
        { ...details, proofFiles: [businessOracle] },
      ]),
      [
        'H5-F02',
        'More than 10k matches across all pages equal the independent oracle without pretruncating aliases or candidates.',
        { proofFiles: [businessOracle] },
      ],
    ],
    coreSqlSuite,
  ),
  ...commerceCases(1708, correctness, storefrontSearch, nativeBoundary, d24, guestA, [
    ...relevance.flatMap((scenario): readonly Case[] => {
      if (scenario[0] === 'H5-R08') {
        return [];
      }
      return [scenario[0] === 'H5-R07' ? [scenario[0], scenario[1], listingMetric] : scenario];
    }),
    [
      'H5-F05',
      'Default and maximum policy combinations retain protected code, browse, explicit sort and zero safety violations.',
    ],
  ]),
  ...commerceCases(1708, portfolio, storefrontSearch, capacityBoundary, 'governed-budget', guestA, [
    ['H5-F02', 'Full-scale execution fits governed owner-read limits without converting exhaustion into fast empty.'],
  ]),
  ...commerceCases(1708, portfolio, autocomplete, capacityBoundary, 'p95', guestA, [
    ['H5-F03', 'At 50 in flight, real D24 autocomplete p95 is at most 300 ms with no hidden errors or retries.'],
  ]),
  ...commerceCases(1708, portfolio, fullSearch, capacityBoundary, 'full-p95', guestA, [
    ['H5-F03', 'At 50 in flight, real D24 Full Search p95 is at most 800 ms including all owner checks.'],
  ]),
  ...commerceCases(1708, portfolio, 'filteredSearch', capacityBoundary, 'filter-p95', guestA, [
    ['H5-F03', 'At 50 in flight, real D24 filtered search p95 is at most 800 ms including facets and sort.'],
  ]),
  ...commerceCases(1708, portfolio, 'verifyCapacityFixture', capacityBoundary, 'owner-population', guestA, [
    [
      'H5-F01',
      'Verify 100000 Products and 500000 Variants per measured tenant through owners and final active generation.',
    ],
  ]),
  ...commerceCases(1708, portfolio, 'verifyCapacityFixture', capacityBoundary, 'b2b', b2bA, [
    ['H5-F01', 'Prove the measured B2B capacity cohort under its Current commercial scope.', retail],
  ]),
  ...commerceCases(1708, portfolio, 'verifyCapacityFixture', capacityBoundary, 'content', guestA, [
    ['H5-F01', 'Seed and verify the required Current Content cohort at the last generation.', currentContent],
  ]),
  ...commerceCases(1708, portfolio, 'verifyCapacityFixture', capacityBoundary, 'metrics', guestA, [
    ['H5-F01', 'Prove authorized comparable metrics in the required owner-backed capacity cohort.', listingMetric],
  ]),
  ...commerceCases(
    1709,
    operations,
    inspectDiagnostics,
    unitBoundary,
    reference,
    guestA,
    [
      [
        'H6-01',
        'Closed safe diagnostics distinguish invalid, denied, timeout, outage and retry without retained query or hash.',
        { outcomeCodes: [invalid, 'DENIED', 'TIMEOUT', unavailable, 'RETRY'], proofFiles: [diagnosticsTest] },
      ],
      ['H6-04', 'Public diagnostics never expose internal operator metadata.', { proofFiles: [diagnosticsTest] }],
    ],
    commerceUnitSuite,
  ),
  ...commerceCases(
    1709,
    operations,
    inspectDiagnostics,
    unitBoundary,
    operator,
    operatorA,
    [['H6-04', 'Operator metadata is minimal, scope-safe and versioned.', { proofFiles: [diagnosticsTest] }]],
    commerceUnitSuite,
  ),
  ...commerceCases(1709, operations, inspectDiagnostics, nativeBoundary, nativeSinks, guestA, [
    ['H6-01', 'Read audit persists approved metadata without raw query, history or substitute hash.'],
    ['H6-02', 'HTTP logs, traces, caches, exports and providers retain no query text, media or derivatives.', sink],
    ['H6-03', 'Query uploads never become owner assets, evaluation inputs or analytics.'],
    ['H6-08', 'Necessary operational metadata obeys an existing scoped Privacy purpose, access and retention rule.'],
  ]),
  ...commerceCases(1709, operations, inspectDiagnostics, nativeBoundary, nativeSinks, operatorA, [
    ['H6-04', 'Operator diagnostics require exact scoped permission and expose only approved fields.'],
  ]),
  ...commerceCases(1709, operations, recovery, nativeBoundary, operator, operatorA, [
    ['H6-05', 'Authorized rebuild audits scope A; revoked or unauthorized callers cannot enqueue it.'],
    ['H6-07', 'Late write or backup cannot revive withdrawn, restricted or retired facts.'],
  ]),
  ...commerceCases(1709, operations, recovery, nativeBoundary, 'operator-recovered-scope', operatorA, [
    ['H6-06', 'Recover scope A without claiming global success while B is unverified.'],
  ]),
  ...commerceCases(
    1709,
    operations,
    recovery,
    nativeBoundary,
    'operator-unaffected-scope',
    { ...guestB, subjectClass: operator },
    [['H6-06', 'Scope B remains unchanged and unverified after scope A recovery.']],
  ),
  ...[1686, 1698, 1699].flatMap((issue) =>
    commerceCases(issue, operations, 'ownerSignalIntake', nativeBoundary, 'owner-topic', operatorA, [
      // The notice workers exist and the native journey exercises them, but it writes no row evidence: NOT RUN.
      ['OWNER-SIGNAL-INTAKE', 'Owner topic intake records notices without authorizing or applying a stale write.'],
    ]),
  ),
];

export const commerceAcceptanceInventoryH = commerceAcceptanceScenariosH.map(({ entry: scenario }) => scenario);

export const coreAcceptanceScenariosH: readonly Scenario[] = [
  entry({
    boundary: unitBoundary,
    consumer: coreConsumer,
    fixture: 'core-search-foundation',
    issue: 1676,
    operation: 'coreSearchReference',
    scenario: [
      'CORE-FOUNDATION',
      'Focused Core search assertions prove generations, coverage, lexical, planning and retrieval contracts.',
      { proofFiles: coreUnitFiles },
    ],
    scope: coreA,
    suiteId: coreUnitSuite,
    variant: reference,
  }),
  entry({
    boundary: sqlBoundary,
    consumer: coreConsumer,
    fixture: 'core-search-sql',
    issue: 1676,
    operation: 'coreSearchPersistence',
    scenario: [
      'CORE-SQL',
      'Actual runtime role proves generations, persistence and worker snapshot behavior.',
      { proofFiles: coreSqlFiles },
    ],
    scope: coreA,
    suiteId: coreSqlSuite,
    variant: runtimeRole,
  }),
];
