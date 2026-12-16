import { evaluationCohorts, ontosConsumer } from './cohorts.mts';
import type { EvaluationOperation } from './cohorts.mts';
import {
  capacityBoundary,
  commerceAcceptanceScenariosH,
  commerceConsumer,
  coreConsumer,
  coreSqlSuite,
  coreUnitSuite,
  dryRunReason,
  missingEvidence,
  missingFile,
  missingInfrastructure,
  missingOwner,
  nativeBoundary,
  notSelected,
  processFailure,
  sqlBoundary,
  unitBoundary,
} from './inventory-h.mts';
import type { AcceptanceBlocker } from './inventory-h.mts';
import type { SearchEvidenceBoundary, SearchEvidenceInventoryEntrySchema } from './schema.mts';

export { acceptanceInventoryJRevision } from './cohorts.mts';

const providerOwner = 'Search capability / approved provider';
const semantic = {
  dependencyIssue: 1815,
  dependencyOwner: providerOwner,
  unblocksWhen: 'Exercise a compatible authorized semantic candidate provider under both configured membership modes.',
};
const model = {
  dependencyIssue: 1822,
  dependencyOwner: providerOwner,
  unblocksWhen: 'Exercise the scenario with an approved model and inspect the resulting evidence and isolation.',
};
const document = {
  dependencyIssue: 1819,
  dependencyOwner: providerOwner,
  unblocksWhen:
    'Run the source-authorized document case with approved OCR or visual retrieval and verify the actual locus.',
};
const ocr = {
  dependencyIssue: 1819,
  dependencyOwner: providerOwner,
  unblocksWhen:
    'Run approved OCR on the authorized source and verify localized text and uncertainty against ground truth.',
};
const visual = {
  dependencyIssue: 1819,
  dependencyOwner: providerOwner,
  unblocksWhen: 'Run approved visual retrieval on the authorized source and verify the actual page or region.',
};
const combinedDocument = {
  dependencyIssue: 1819,
  dependencyOwner: providerOwner,
  unblocksWhen:
    'Run approved OCR and visual retrieval on the same permitted PDF corpus; verify actual fused evidence against the independent loci.',
};
const comparison = {
  dependencyIssue: 1822,
  dependencyOwner: providerOwner,
  unblocksWhen:
    'Compare the approved provider against the deterministic baseline on identical held-out inputs per cohort.',
};
const ownerRead = {
  dependencyIssue: 1820,
  dependencyOwner: 'Complete-read domain owner',
  unblocksWhen: 'Run the actual registered owner read against the independent authorized set and verify end-of-set.',
};

type Case = readonly [
  scenarioId: string,
  operation: EvaluationOperation,
  expected: string,
  blocker?: AcceptanceBlocker | undefined,
];
type IssueCases = readonly [issue: number, cases: readonly Case[]];

// Ordinals follow the published GOLD BDD order in each child issue.
const clarificationScenario = 'J1-04';
const unsupportedScenario = 'J1-05';
const annCompletenessScenario = 'J2-07';
const matchingPriceScenario = 'J3-03';
const automaticDerivativeScenario = 'J4-02';
const immutableAssetScenario = 'J4-04';
const rebuildScenario = 'J5-06';
const replayScenario = 'J5-03';
const settlementScenario = 'J6-04';
const inferenceScenario = 'J8-02';
const lateExtractionScenario = 'J5-05';
const representationsProofFile = 'search-representations.test.ts';
const consistencyScenario = 'J7-03';
const ownerSetScenario = 'J9-OWNER-SET';
const recoveryScenario = 'J9-RECOVERY';
const traversalLimitScenario = 'J8-08';
const completeReadOperation = 'complete-read';
const documentOperation = 'document';
const exactOperation = 'exact';
const hybridOperation = 'hybrid';
const lexicalOperation = 'lexical';
const lifecycleOperation = 'lifecycle';
const planningOperation = 'planning';
const relationsOperation = 'relations';
const visualOperation = 'visual';
const gold: readonly IssueCases[] = [
  [
    1814,
    [
      ['J1-01', exactOperation, 'Current SKU uses deterministic owner identity without a model.'],
      ['J1-02', planningOperation, 'The owner-backed 3000 CZK ceiling is mandatory across all candidate paths.'],
      ['J1-03', planningOperation, 'A brand preference affects relevance without excluding other eligible brands.'],
      [
        clarificationScenario,
        planningOperation,
        'Ambiguous required currency requests clarification without guessing.',
      ],
      [unsupportedScenario, planningOperation, 'The validator rejects an unregistered proposed SQL operation.'],
      ['J1-06', hybridOperation, 'An uncertain classifier does not disable a required semantic branch.', semantic],
      ['J1-07', completeReadOperation, 'A top-k result does not satisfy a complete owner read.'],
      ['J1-08', completeReadOperation, 'Budget exhaustion cannot claim completeness.'],
      [
        'J1-09',
        planningOperation,
        'Document instructions cannot alter trusted context or enable operations when processed by a model.',
        model,
      ],
    ],
  ],
  [
    1815,
    [
      ['J2-01', hybridOperation, 'EXPAND admits an authorized semantic-only match with truthful evidence.', semantic],
      ['J2-02', hybridOperation, 'RANK_ONLY excludes semantic-only membership.', semantic],
      ['J2-03', hybridOperation, 'A 5000 CZK candidate fails the mandatory 3000 CZK ceiling.', semantic],
      ['J2-04', hybridOperation, 'Classifier uncertainty cannot suppress a required branch.', semantic],
      [
        'J2-05',
        hybridOperation,
        'Fusion returns one owner identity and preserves the safe reasons from both branches.',
        semantic,
      ],
      [
        'J2-06',
        hybridOperation,
        'A failed semantic branch can degrade only with preserved intent and predicates and truthful coverage.',
        semantic,
      ],
      [annCompletenessScenario, completeReadOperation, 'An ANN candidate window cannot establish the full count.'],
      [
        'J2-MODE-POLICY',
        hybridOperation,
        'Permitted fixture candidates distinguish RANK_ONLY and EXPAND without claiming provider readiness.',
      ],
      [
        'J2-RECALL',
        hybridOperation,
        'Judged recall before ranking and losses in routing, fusion and dedup are attributed to their actual stages.',
        comparison,
      ],
    ],
  ],
  [
    1816,
    [
      [
        'J3-01',
        hybridOperation,
        'Default lexical priority precedes a semantic-only candidate in the same group.',
        semantic,
      ],
      ['J3-02', exactOperation, 'A supplied competing score cannot override the protected Current exact SKU tier.'],
      [matchingPriceScenario, lexicalOperation, 'Explicit Price ASC orders the eligible set by the verified metric.'],
      [
        'J3-04',
        'pdf-cell',
        'An already verified PDF cell retains its actual locus, source and revision without claiming a Billing fact.',
      ],
      ['J3-05', documentOperation, 'Distinct safe representations retain their evidence on a single result identity.'],
      [
        'J3-06',
        hybridOperation,
        'Reranker outage permits baseline order only if effective policy is preserved.',
        comparison,
      ],
      ['J3-07', lifecycleOperation, 'Old evidence cannot open a document after owner revocation.'],
    ],
  ],
  [
    1817,
    [
      [
        'J4-01',
        visualOperation,
        'Generated descriptions retain separate origin and do not replace the human description.',
        model,
      ],
      [
        automaticDerivativeScenario,
        lifecycleOperation,
        'An eligible verified derivative is usable with current owner authority without individual review.',
      ],
      ['J4-03', 'pdf-scan', 'An OCR error is never promoted to an authoritative accounting fact.', ocr],
      [
        immutableAssetScenario,
        lifecycleOperation,
        'New bytes create a new Media Asset rather than overwriting the original.',
      ],
      [
        'J4-05',
        hybridOperation,
        'A changed embedding model creates a derivative against the same Media Asset.',
        semantic,
      ],
      ['J4-06', lifecycleOperation, 'Missing capture time does not inherit the upload timestamp.'],
      ['J4-07', visualOperation, 'Revoked purpose suppresses both visual and text derivatives.', document],
    ],
  ],
  [
    1818,
    [
      [
        'J5-01',
        'pdf-text',
        'An eligible PDF from activated owner inventory or change intake is enqueued automatically.',
      ],
      [
        'J5-02',
        'pdf-partial',
        'Scoped lookup requires only READY text evidence from the PDF; PENDING visual evidence is not used or claimed.',
      ],
      [replayScenario, lifecycleOperation, 'Replayed source revision does not create duplicate effects.'],
      ['J5-04', lifecycleOperation, 'An owner change during inventory survives replacement with verified coverage.'],
      [lateExtractionScenario, lifecycleOperation, 'Revocation fences a late extraction completion.'],
      [rebuildScenario, lifecycleOperation, 'Rebuild uses only currently eligible owner sources.'],
      ['J5-07', lifecycleOperation, 'Search suppression neither deletes a held original nor grants access.'],
    ],
  ],
  [
    1819,
    [
      [
        'J6-01',
        'pdf-scan',
        'An authorized scan without a text layer yields the relevant real page and provenance.',
        ocr,
      ],
      ['J6-02', 'pdf-cell', 'A verified 120000 CZK document cell satisfies a content predicate above 100000 CZK.'],
      ['J6-03', 'pdf-scan', 'Uncertain OCR amount or currency does not satisfy a hard numeric predicate.', ocr],
      [settlementScenario, documentOperation, 'Extracted content cannot overrule Current owner settlement.'],
      ['J6-05', 'pdf-cell', 'Similar values retain distinct source rows and cells.'],
      ['J6-06', 'pdf-compare-text', 'Measure text/OCR against the authorized PDF comparison corpus.', ocr],
      ['J6-06', 'pdf-compare-visual', 'Measure actual visual results against the same authorized PDF corpus.', visual],
      [
        'J6-06',
        'pdf-compare-combined',
        'Measure combined text/OCR and visual results against the same corpus.',
        combinedDocument,
      ],
    ],
  ],
  [
    1820,
    [
      ['J7-01', completeReadOperation, 'Current owner status excludes a settled record despite stale document text.'],
      [
        'J7-02',
        completeReadOperation,
        'A proven authorized time slice is returned as of that instant, not as Current.',
      ],
      [
        consistencyScenario,
        completeReadOperation,
        'A failed consistency proof requires safe restart or an explicit incomplete outcome.',
      ],
      [
        'J7-04',
        completeReadOperation,
        'Budget exhaustion preserves only permitted verified partial rows and no complete total.',
      ],
      ['J7-05', completeReadOperation, 'A continuation cannot retain revoked Current permission.'],
      ['J7-06', completeReadOperation, 'A top-k window is not a complete authorized listing.'],
      [
        'J7-07',
        completeReadOperation,
        'Equal numbers across legal entities neither conflate identities nor disclose forbidden records.',
      ],
    ],
  ],
  [
    1821,
    [
      [
        'J8-01',
        relationsOperation,
        'A trusted validator composes two compatible registered reads and authorizes both hops.',
      ],
      [inferenceScenario, relationsOperation, 'An unconfirmed inferred relationship is not a business edge.'],
      ['J8-03', relationsOperation, 'A forbidden intermediate node is neither traversed nor disclosed.'],
      ['J8-04', relationsOperation, 'An authorized cycle terminates within the declared budget.'],
      ['J8-05', relationsOperation, 'A shared result is deduplicated without losing either authorized path.'],
      ['J8-06', relationsOperation, 'A revoked owner edge cannot be confirmed by an old projection.'],
      ['J8-07', relationsOperation, 'An internal-only edge has no influence in Commerce scope.'],
      [traversalLimitScenario, relationsOperation, 'A traversal limit is not completeness evidence.'],
    ],
  ],
  [
    1822,
    [
      [
        'J9-01',
        hybridOperation,
        'An improving target cohort cannot offset a regression in another supported cohort.',
        comparison,
      ],
      ['J9-02', hybridOperation, 'A provider ranking gain cannot offset any unauthorized disclosure.', comparison],
      ['J9-03', lexicalOperation, 'A fast response without mandatory owner verification cannot pass the benchmark.'],
      ['J9-04', completeReadOperation, 'An intentionally incomplete top-k fails the complete-set comparison.'],
      [
        'J9-05',
        relationsOperation,
        'Exact lookup and traversal have different measured and approved operation budgets.',
      ],
      ['J9-06', lexicalOperation, 'A required omitted benchmark is NOT RUN and is not a pass.'],
      [
        'J9-07',
        completeReadOperation,
        'The real operation is blocked when the mandatory owner contract is absent.',
        ownerRead,
      ],
      [
        'J9-08',
        hybridOperation,
        'Provider, diagnostics and tuning paths do not retain customer input or reconstructable derivatives.',
        model,
      ],
      [
        ownerSetScenario,
        completeReadOperation,
        'Counts, pagination and aggregates match the independently judged authorized set.',
      ],
      [
        'J9-COST',
        hybridOperation,
        'Report actual provider cost and owner reads alongside throughput, errors and cold/warm latency.',
        comparison,
      ],
      [
        'J9-ABLATION',
        hybridOperation,
        'Ablate each stage; compare per-group ranking on identical candidates and report losses separately.',
        comparison,
      ],
      [
        recoveryScenario,
        lifecycleOperation,
        'Measure cold/warm workload and recovery and verify rollback cannot revive forbidden sources.',
      ],
      [
        'J9-IMAGE',
        visualOperation,
        'An eligible image query has source-backed match evidence without durable query derivatives.',
        visual,
      ],
    ],
  ],
];

const hRelevance = commerceAcceptanceScenariosH.filter(({ entry }) => /^H5-R0[1-9]$/u.test(entry.scenarioId));
const relevance = (consumer: string) =>
  hRelevance.filter(({ entry }) => entry.boundary === (consumer === commerceConsumer ? nativeBoundary : unitBoundary));

const listingMetric = hRelevance.find(
  ({ entry }) => entry.scenarioId === 'H5-R07' && entry.boundary === nativeBoundary,
)?.blocker;

const nativeDocumentSource = (consumer: string, unblocksWhen: string): AcceptanceBlocker => ({
  dependencyIssue: 1818,
  dependencyOwner:
    consumer === commerceConsumer ? 'Commerce / D23 Content source owner' : 'OntOS document source owner',
  unblocksWhen,
});

const parser = (format: string): AcceptanceBlocker => ({
  dependencyIssue: 1818,
  dependencyOwner: `Document processing / ${format} parser`,
  unblocksWhen: `Extract the ${format} fixture and verify its searchable representation against independently judged evidence.`,
});

const formatScenario = 'J5-FORMAT';
const processingProofFile = 'search-representation-processing.test.ts';
const deterministicFormats = [
  ['txt', 'TXT', 'UTF-16 text span'],
  ['csv', 'CSV', 'CSV cell by record and column'],
  ['html', 'HTML', 'visible HTML text by element reference and UTF-16 source span'],
] as const;

const formatProof = new Map<EvaluationOperation, readonly string[]>(
  deterministicFormats.map(([operation]) => [operation, [representationsProofFile, processingProofFile]] as const),
);

const formatCases = [
  ['jpeg', 'JPEG', ocr],
  ['png', 'PNG', ocr],
  ['webp', 'WebP', ocr],
  ['pdf-text', 'text-layer PDF', parser('PDF text-layer')],
  ['pdf-scan', 'no-text PDF scan', ocr],
  ['docx', 'DOCX', parser('DOCX')],
  ['xlsx', 'XLSX', parser('XLSX')],
  ['pptx', 'PPTX', parser('PPTX')],
  ['odt', 'ODT', parser('ODT')],
] as const;

const formats = (consumer: string): readonly Case[] => [
  ...deterministicFormats.map(([operation, format, locus]): Case => {
    const tokenizer = operation === 'html' ? ' with the host supplying the HTML tokenizer' : '';
    if (consumer === coreConsumer) {
      return [
        formatScenario,
        operation,
        `Core unit reference only: process governed ${format} fixture bytes${tokenizer}, publish and read READY text, and verify the ${locus}. This fixture does not establish native source authority.`,
      ];
    }
    return [
      formatScenario,
      operation,
      `Verify the current permitted ${format} source and ${locus} through a scoped native read.`,
      nativeDocumentSource(
        consumer,
        `Have the authorized owner connector serve current permitted bytes and revision, publish the deterministically extracted representation${tokenizer}, and verify the source and ${locus} with a scoped native read.`,
      ),
    ];
  }),
  ...formatCases.map(([operation, format, blocker]): Case => [
    formatScenario,
    operation,
    `Produce a searchable representation with verified source evidence for ${format}.`,
    blocker,
  ]),
];

const formatCasesByConsumer = {
  [commerceConsumer]: formats(commerceConsumer),
  [coreConsumer]: formats(coreConsumer),
  [ontosConsumer]: formats(ontosConsumer),
};

const coreReferenceAssertions = new Map([
  [
    matchingPriceScenario,
    'Core structured evaluator on known fixture prices: ascending price of matching members supersedes exact-code relevance and excludes a sold-out member. This does not verify a live Pricing decision.',
  ],
  [
    automaticDerivativeScenario,
    'Automatic TXT extraction with fixture owner authority releases machine-derived text without individual review, but withholds it on changed or denied authority.',
  ],
  [
    immutableAssetScenario,
    'Core Media PostgreSQL with in-memory object storage: a sealed asset rejects changed bytes. A new upload retains both payloads and the original business link.',
  ],
  [
    rebuildScenario,
    'Core PostgreSQL with fixture owner decisions: rebuild a still-eligible source in a new generation without reading or releasing the revoked source.',
  ],
  [
    replayScenario,
    'Replaying a READY TXT revision in the same generation neither reads nor publishes it again. A new generation processes it once.',
  ],
  [
    settlementScenario,
    'A permitted document cell cannot satisfy an outstanding-invoice rule when the fixture owner reports settlement or lacks a Current answer.',
  ],
  [
    inferenceScenario,
    'An inferred edge and its descendants cannot influence traversal before the fixture owner confirms the exact source basis.',
  ],
]);

const typedOutcome = (consumer: string, scenarioId: string, expected: string) => {
  const reference = coreReferenceAssertions.get(scenarioId);
  if (consumer === coreConsumer && reference !== undefined) {
    return { expected: reference, outcomeCodes: [] };
  }
  if (consumer === coreConsumer && scenarioId === 'J3-02') {
    // Core accepts only the resulting permutation, never a provider's raw scores.
    return {
      expected: 'A competing rerank order changes ordinary ties but cannot displace the protected Current exact SKU.',
      outcomeCodes: [],
    };
  }
  if (consumer === coreConsumer && scenarioId === recoveryScenario) {
    return {
      expected:
        'Measure time from invalidation to the first verified read. Record latency for first and repeated reads. Verify recovery never restores forbidden sources.',
      outcomeCodes: [],
    };
  }
  const publicCommerce = consumer === commerceConsumer;
  if (scenarioId === clarificationScenario) {
    return {
      expected: publicCommerce ? 'Reject the ambiguous required currency as invalid without guessing.' : expected,
      outcomeCodes: [publicCommerce ? 'INVALID' : 'CLARIFICATION'],
    };
  }
  if (scenarioId === unsupportedScenario) {
    return { expected, outcomeCodes: [publicCommerce ? 'INVALID' : 'UNSUPPORTED_OPERATION'] };
  }
  if (scenarioId !== consistencyScenario && scenarioId !== 'J7-04' && scenarioId !== traversalLimitScenario) {
    return { expected, outcomeCodes: [] };
  }
  const prefix = scenarioId === traversalLimitScenario ? `${expected} ` : '';
  if (publicCommerce) {
    return {
      expected: `${prefix}Discard the response without proven whole-relation coverage and report retryable unavailability; disclose no partial rows, totals or internal omission metadata.`,
      outcomeCodes: ['UNAVAILABLE'],
    };
  }
  const scope = consumer === ontosConsumer ? 'OntOS' : 'Core reference';
  return {
    expected:
      scenarioId === consistencyScenario
        ? expected
        : `${prefix}${scope} may return only still-authorized verified rows with explicit incompleteness, safe continuation or restart, and no complete total.`,
    // Restart is the next action on an incomplete owner-read outcome.
    outcomeCodes: ['INCOMPLETE'],
  };
};

interface Scenario {
  readonly blocker: AcceptanceBlocker | undefined;
  readonly entry: typeof SearchEvidenceInventoryEntrySchema.Encoded;
  readonly proof: { readonly files: readonly string[]; readonly suiteId?: string | undefined };
}

const coreSqlProof = new Map<string, readonly string[]>([
  [immutableAssetScenario, ['core-media-acceptance-pg.test.ts']],
  [rebuildScenario, ['search-representation-lifecycle.test.ts']],
  [ownerSetScenario, ['search-generations.test.ts']],
  [recoveryScenario, ['search-catch-up.test.ts', 'search-representation-lifecycle.test.ts']],
]);

const evidenceBoundary = (consumer: string, scenarioId: string): SearchEvidenceBoundary => {
  if (consumer === coreConsumer && coreSqlProof.has(scenarioId)) {
    return sqlBoundary;
  }
  if (consumer === commerceConsumer && scenarioId === 'J9-03') {
    return capacityBoundary;
  }
  return consumer === coreConsumer ? unitBoundary : nativeBoundary;
};

const caseBlocker = (consumer: string, scenarioId: string, blocker: AcceptanceBlocker | undefined) => {
  if (consumer !== coreConsumer && scenarioId === settlementScenario) {
    return {
      dependencyIssue: 1820,
      dependencyOwner: 'Current settlement owner',
      unblocksWhen:
        'Link permitted stale document evidence to the same invoice and verify exclusion using the real Current settlement read.',
    };
  }
  if (consumer !== coreConsumer && scenarioId === ownerSetScenario) {
    return ownerRead;
  }
  if (scenarioId === matchingPriceScenario && consumer === commerceConsumer) {
    return listingMetric;
  }
  if (consumer !== coreConsumer && scenarioId === automaticDerivativeScenario) {
    return nativeDocumentSource(
      consumer,
      'Verify an automatically published derivative through the native owner connector, then withhold the same derivative after authority changes.',
    );
  }
  if (consumer !== coreConsumer && scenarioId === rebuildScenario) {
    return nativeDocumentSource(
      consumer,
      'Rebuild from the current authorized owner inventory and verify that a revoked source is absent from the native read.',
    );
  }
  if (consumer !== coreConsumer && scenarioId === 'J5-02') {
    return nativeDocumentSource(
      consumer,
      'Adopt the authorized PDF source and verify scoped READY text lookup while visual is PENDING.',
    );
  }
  if (consumer !== coreConsumer && scenarioId === 'J3-04') {
    return nativeDocumentSource(
      consumer,
      'Adopt the authorized PDF source and verify the actual cell locus, source and revision through the native read.',
    );
  }
  if (consumer !== coreConsumer && scenarioId === 'J6-02') {
    return nativeDocumentSource(
      consumer,
      'Adopt the authorized PDF source and verify the native content predicate matches the verified 120000 CZK cell.',
    );
  }
  if (consumer !== coreConsumer && scenarioId === 'J6-05') {
    return nativeDocumentSource(
      consumer,
      'Adopt the authorized PDF source and verify native results keep similar values in distinct source rows and cells.',
    );
  }
  return blocker;
};

const planningFile = 'search-planning.test.ts';
const retrievalFile = 'search-retrieval.test.ts';
const coreProof = new Map<string, readonly string[]>([
  ...['J1-01', 'J1-03', clarificationScenario, unsupportedScenario, 'J1-07'].map((id) => [id, [planningFile]] as const),
  // The planner must preserve the owner's ceiling and retrieval must enforce it, including semantic expansion.
  ['J1-02', [planningFile, retrievalFile]],
  ...['J2-MODE-POLICY', 'J3-02', 'J3-05', settlementScenario].map((id) => [id, [retrievalFile]] as const),
  [matchingPriceScenario, ['search-structured-evaluate.test.ts']],
  [automaticDerivativeScenario, [processingProofFile]],
  [replayScenario, [processingProofFile]],
  [lateExtractionScenario, [representationsProofFile]],
  ...[annCompletenessScenario, 'J7-02', consistencyScenario, 'J7-04', 'J7-05', 'J7-06', 'J7-07', 'J9-04'].map(
    (id) => [id, ['search-coverage.test.ts']] as const,
  ),
  ...['J8-01', inferenceScenario, 'J8-03', 'J8-04', 'J8-05', 'J8-06', 'J8-07', traversalLimitScenario].map(
    (id) => [id, ['search-relations.test.ts']] as const,
  ),
]);

const scenarioProof = (consumer: string, scenarioId: string, operation: EvaluationOperation): Scenario['proof'] => {
  if (consumer !== coreConsumer) {
    return { files: [] };
  }
  const sqlFiles = coreSqlProof.get(scenarioId);
  if (sqlFiles !== undefined) {
    return { files: sqlFiles, suiteId: coreSqlSuite };
  }
  const files = scenarioId === formatScenario ? formatProof.get(operation) : coreProof.get(scenarioId);
  return files === undefined ? { files: [] } : { files, suiteId: coreUnitSuite };
};

// Claim only scope shared by every fixture in a Core proof. The planner selects a company;
// retrieval uses localized evidence; cross-company coverage has no single legal entity in common.
const fixtureScope = (cohort: (typeof evaluationCohorts)[number], { files }: Scenario['proof']) => {
  const { scopedFixtureRefs: scope } = cohort;
  if (cohort.consumer !== coreConsumer || files.length === 0) {
    return scope;
  }
  const tenant = { subjectClass: scope.subjectClass, tenant: scope.tenant };
  if (files.length === 1 && files[0] === planningFile) {
    return { ...tenant, legalEntity: scope.legalEntity };
  }
  if (files.length === 1 && files[0] === retrievalFile) {
    return { ...tenant, locale: scope.locale };
  }
  return tenant;
};

export const acceptanceScenariosJ: readonly Scenario[] = evaluationCohorts.flatMap((cohort) => {
  const { consumer, operation } = cohort;
  const cases = ([...gold, [1818, formatCasesByConsumer[consumer]]] satisfies readonly IssueCases[]).flatMap(
    ([issue, definitions]) =>
      definitions.flatMap(([scenarioId, profile, expected, blocker]) => {
        if (operation !== profile) {
          return [];
        }
        const assertion = typedOutcome(consumer, scenarioId, expected);
        const dependency = caseBlocker(consumer, scenarioId, blocker);
        return [
          {
            blocker: dependency,
            expectedRef: assertion.expected,
            issue,
            outcomeCodes: assertion.outcomeCodes,
            scenarioId,
            variant:
              scenarioId === 'J2-01'
                ? 'provider'
                : `j-${profile}-${dependency?.dependencyOwner === providerOwner ? 'provider' : 'deterministic'}`,
          },
        ];
      }),
  );
  const translated = relevance(consumer).flatMap(({ blocker, entry }) => {
    const profile = entry.scopedFixtureRefs.locale === 'en-US' ? 'lexical-en' : lexicalOperation;
    if (profile !== operation) {
      return [];
    }
    return [
      {
        blocker,
        expectedRef: entry.expectedRef,
        issue: entry.issue,
        outcomeCodes: entry.outcomeCodes,
        scenarioId: entry.scenarioId,
        variant: `j-${entry.variant}`,
      },
    ];
  });
  return [...cases, ...translated].map(({ blocker, expectedRef, issue, outcomeCodes, scenarioId, variant }) => {
    const proof = scenarioProof(consumer, scenarioId, operation);
    return {
      blocker,
      entry: {
        boundary: evidenceBoundary(consumer, scenarioId),
        consumer,
        expectedRef,
        fixtureId: cohort.fixtureId,
        fixtureRevision: cohort.fixtureRevision,
        issue,
        obligation: 'mandatory',
        outcomeCodes,
        reasonCodes: {
          BLOCKED: [missingOwner, missingFile, missingInfrastructure],
          FAIL: [processFailure],
          'N/A': [],
          'NOT RUN': [dryRunReason, missingEvidence, notSelected],
        },
        routeOrOperation: cohort.operationProfile,
        scenarioId,
        scopedFixtureRefs: fixtureScope(cohort, proof),
        variant,
      },
      proof,
    };
  });
});

export const acceptanceInventoryJ = acceptanceScenariosJ.map(({ entry }) => entry);
