import {
  GuestCoverageBuildIdSchema,
  GuestCoverageSealSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { catalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchGenerationCommandSchema,
  CoreSearchProjectionUnavailable,
  coreSearchStructuredProfileFingerprint,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';

import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { CoreSearchStructuredProfileSchema } from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import {
  advanceDiscoveryCatalogTraversal,
  discoveryCoverageParseOptions,
  encodeDiscoveryLaneCoverage,
} from '../../src/projection/run/activation-proof.ts';
import {
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import type {
  DiscoveryActivationEvidence,
  DiscoveryActivationRunEvidence,
} from '../../src/projection/run/registration.ts';
import {
  allocateDiscoveryProjectionVersion,
  DiscoveryProjectionVersionSchema,
} from '../../src/projection/run/versions.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const laneId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const generationKey = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const productId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const digest = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
const otherId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const sellingLegalEntityId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const invalidReceipt = 'Invalid discovery lane coverage';
const receiptMismatch = 'Discovery receipt does not match the acknowledged run traversal';
const stageMismatch = 'Discovery staged progress does not match the acknowledged positive pages';
const sealMismatch = 'Discovery seal does not match the run build';
const outsideInterval = 'Discovery seal is outside its activation interval';
const allocatorError = 'Slice did not allocate one projection version';
const nextBoundary = '2026-12-20T10:15:30.123456Z';
const unboundedBasis = {
  incarnation: generationKey,
  inventoryEpoch: '0',
  locale: 'en',
  schemaVersion: '1',
  sourceEpoch: '0',
  tenantId,
} as const;
const basis = { ...unboundedBasis, nextBoundary } as const;
const stageRefused = 'Discovery coverage does not match the sealed staged generation';
const terminal = { basis, interval: { _tag: 'ROOT' }, position: { _tag: 'SUFFIX_EXHAUSTED' } } as const;
const makeProfile = (language: string) =>
  Schema.decodeUnknownSync(
    CoreSearchStructuredProfileSchema,
    discoveryCoverageParseOptions,
  )({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 1,
    language,
    metrics: [],
    roles: [{ key: 'title', typo: true, weightClass: 'A' }],
  });
const makeScope = (language: string, storefrontId: string) =>
  Schema.decodeUnknownSync(
    LexicalScopeSchema,
    discoveryCoverageParseOptions,
  )({
    actualLanguage: language,
    consumer: 'commerce-search',
    storefrontId,
    tenantId,
  });
const rawContext = {
  ...discoveryProjectionWorker,
  attemptNumber: 1,
  claimId: laneId,
  compositionRevision: 'composition-1',
  consumerModuleKey: 'commerce.search',
  deliveryId: laneId,
  domainEventId: generationKey,
  legalEntityScope: 'required',
  messageId: generationKey,
  tenantId,
  tenantSequenceNo: 44n,
} as const;
const context = attestOutboxWorkerHandlerContext(rawContext);
const firstPage = (pageBasis = basis) =>
  advanceDiscoveryCatalogTraversal(undefined, {
    basis: pageBasis,
    interval: { _tag: 'ROOT', throughProductId: productId },
    position: { _tag: 'MORE', cursor: { afterProductId: productId, basis: pageBasis } },
  });
const terminalAfter = { ...terminal, interval: { _tag: 'AFTER', afterProductId: productId } } as const;

const defaultIssuedSeal = {
  buildId: otherId,
  setId: generationKey,
  storefrontAppId: 'tools',
};

const fixture = (locale = 'en', language = 'en', positive = false, twoPages = false, issued = defaultIssuedSeal) =>
  Effect.gen(function* makeFixture() {
    const pageBasis = { ...basis, locale };
    const root = {
      ...terminal,
      basis: pageBasis,
      interval: positive ? { ...terminal.interval, throughProductId: productId } : terminal.interval,
    };
    const catalogReceipt = twoPages
      ? yield* advanceDiscoveryCatalogTraversal(yield* firstPage(), terminalAfter)
      : yield* advanceDiscoveryCatalogTraversal(undefined, root);
    const profile = makeProfile(language);
    const stageDigest = positive ? 'a'.repeat(64) : digest;
    const seal = yield* Schema.decodeUnknownEffect(
      GuestCoverageSealSchema,
      discoveryCoverageParseOptions,
    )({
      catalogBasis: catalogSearchBasisStamp(pageBasis),
      classificationBasis: 'classifications-1',
      digest: `v1-${digest}`,
      policyEpoch: 'policy-1',
      setId: issued.setId,
      sliceBasisKey: `material-${issued.storefrontAppId}`,
      validFrom: '2026-12-01T00:00:00Z',
      validUntil: '2026-12-31T00:00:00Z',
    });
    const coverage = yield* encodeDiscoveryLaneCoverage({
      _tag: 'commerce_search_discovery_lane_v1',
      catalogReceipt: { ...catalogReceipt, position: { _tag: 'SUFFIX_EXHAUSTED' } },
      coveredInvalidationRevision: '0',
      digest: stageDigest,
      documentCount: Number(positive),
      generationKey,
      laneId,
      profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
      rebuildVersion: '1',
      seal,
    });
    expect(Schema.is(Schema.String)(coverage.seal.validFrom)).toBe(true);
    expect(Schema.is(Schema.String)(coverage.seal.validUntil)).toBe(true);
    const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
    const command = yield* Schema.decodeUnknownEffect(
      CoreSearchGenerationCommandSchema,
      discoveryCoverageParseOptions,
    )({
      ...unit,
      coverage: structuredClone(coverage),
      expectedActiveRevision: '0',
      expectedDigest: stageDigest,
      expectedDocumentCount: coverage.documentCount,
      expectedInvalidationRevision: coverage.coveredInvalidationRevision,
      generationKey,
      kind: 'activate',
    });
    if (command.kind !== 'activate') {
      return yield* Effect.die('Expected activation command');
    }
    const fingerprint = positive ? 'ordered-page-1' : 'no-pages';
    const buildId = yield* Schema.decodeEffect(GuestCoverageBuildIdSchema)(issued.buildId);
    const slice = yield* Schema.decodeUnknownEffect(
      GuestCoverageSliceSchema,
      discoveryCoverageParseOptions,
    )({
      channel: 'B2C',
      languageTag: locale,
      marketId: 'market',
      storefrontAppId: issued.storefrontAppId,
    });
    const run: DiscoveryActivationRunEvidence = {
      build: { buildId, result: { outcome: 'SEALED', seal, step: 'SEAL' } },
      catalogTraversal: catalogReceipt,
      scope: { sellingLegalEntityId, tenantId },
      slice,
      stage: {
        acknowledgedFingerprint: fingerprint,
        expectedDocumentCount: coverage.documentCount,
        expectedFingerprint: fingerprint,
        expectedPageCount: Number(positive),
        progress: {
          activeRevision: command.expectedActiveRevision,
          digest: stageDigest,
          documentCount: coverage.documentCount,
          generationKey: command.generationKey,
          nextPage: Number(positive),
          status: 'staging',
        },
      },
    };
    const readRun =
      (record: DiscoveryActivationRunEvidence, generation = generationKey): DiscoveryActivationEvidence['readRun'] =>
      (key, worker) =>
        Effect.succeed(
          key.generationKey === generation &&
            key.rebuildVersion === coverage.rebuildVersion &&
            key.unit.projection.sliceKey === laneId &&
            key.unit.tenantId === tenantId &&
            worker === context
            ? Option.some(record)
            : Option.none(),
        );
    const readCatalogBasis: DiscoveryActivationEvidence['readCatalogBasis'] = (scope, worker) =>
      Effect.succeed(
        scope.tenantId === tenantId &&
          scope.sellingLegalEntityId === sellingLegalEntityId &&
          scope.locale === locale &&
          worker === context
          ? Option.some(pageBasis)
          : Option.none(),
      );
    const readBuildStatus: DiscoveryActivationEvidence['readBuildStatus'] = (scope, status, worker) =>
      Effect.succeed(
        scope === run.scope &&
          status.slice === slice &&
          status.seal.setId === seal.setId &&
          status.seal.digest === seal.digest &&
          worker === context
          ? { outcome: 'CURRENT', seal, step: 'STATUS' }
          : { outcome: 'STALE', step: 'STATUS' },
      );
    const registration = (
      overrides: Partial<DiscoveryActivationEvidence> = {},
      storefrontId = issued.storefrontAppId,
    ) => {
      const lexicalScope = makeScope(language, storefrontId);
      return discoveryProjectionRegistration(
        { lexicalScope: () => lexicalScope, profile: () => profile },
        { readBuildStatus, readCatalogBasis, readRun: readRun(run), ...overrides },
      );
    };
    yield* TestClock.setTime(seal.validFrom.epochMilliseconds);
    return {
      coverage,
      input: { ...command, documentCount: coverage.documentCount, rebuildVersion: coverage.rebuildVersion },
      pageBasis,
      readRun,
      registration,
      run,
      seal,
    };
  });

const failureReason = Effect.fnUntraced(function* failureReason(
  validation: ReturnType<ReturnType<typeof discoveryProjectionRegistration>['validateCoverage']>,
) {
  const error = yield* Effect.flip(validation);
  return error.reason;
});

const allocate = (rows: readonly { readonly version: string }[]) =>
  allocateDiscoveryProjectionVersion(
    scopedRoutineInvokerFromTransaction(() => Effect.succeed(rows), {
      legalEntityId: sellingLegalEntityId,
      tenantId,
    }),
    { sliceId: laneId },
  );

describe('discovery projection registration', () => {
  it.effect('activates the cloned wire proof for an empty inventory at validFrom', () =>
    Effect.gen(function* acceptEmpty() {
      const { coverage, input, registration } = yield* fixture();
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const cases = [
        null,
        yield* firstPage(),
        { ...coverage.catalogReceipt, pageCount: 2 },
        { ...coverage.catalogReceipt, interval: terminalAfter.interval },
      ];
      yield* Effect.forEach([...cases], (catalogReceipt) =>
        Effect.gen(function* rejectReceipt() {
          expect(yield* failureReason(validate({ ...input, coverage: { ...coverage, catalogReceipt } }, context))).toBe(
            invalidReceipt,
          );
        }),
      );
    }),
  );

  it.effect('rejects other writers, unattested delivery, different count, digest or profile, and unsealed sets', () =>
    Effect.gen(function* rejectInvalid() {
      const { coverage, input, registration } = yield* fixture();
      const validate = registration().validateCoverage;
      const cases = [
        { ...input, projection: { ...input.projection, writerModuleKey: input.moduleId } },
        { ...input, expectedDocumentCount: 1 },
        { ...input, expectedDigest: 'a'.repeat(64) },
        { ...input, coverage: { ...coverage, profileFingerprint: 'a'.repeat(64) } },
        { ...input, coverage: { ...coverage, seal: { outcome: 'STAGED' } } },
        { ...input, coverage: { ...coverage, seal: { ...coverage.seal, catalogBasis: 'other-basis' } } },
      ];
      yield* Effect.forEach([...cases], (candidate) =>
        Effect.gen(function* rejectCandidate() {
          expect((yield* Effect.flip(validate(candidate, context))).code).toBe('core_search_projection_invalid');
        }),
      );
      expect(yield* Effect.flip(validate(input, rawContext))).toBeDefined();
    }),
  );

  it.effect('rechecks the current full Catalog basis under build authority', () =>
    Effect.gen(function* currentBasis() {
      const { input, pageBasis, registration } = yield* fixture();
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const changed = registration({
        readCatalogBasis: () => Effect.succeed(Option.some({ ...pageBasis, sourceEpoch: '1' })),
      });
      expect(yield* failureReason(changed.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is not current',
      );
      const unbounded = registration({
        readCatalogBasis: () => Effect.succeed(Option.some({ ...unboundedBasis, locale: pageBasis.locale })),
      });
      expect(yield* failureReason(unbounded.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is not current',
      );
      const unavailable = registration({
        readCatalogBasis: () =>
          Effect.fail(
            new CoreSearchProjectionUnavailable({
              code: 'core_search_projection_unavailable',
              reason: 'Owner unavailable',
            }),
          ),
      });
      expect(yield* failureReason(unavailable.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is unavailable',
      );
    }),
  );

  it.effect('compares the seal catalogBasis with the Catalog stamp of the receipt basis, boundary included', () =>
    Effect.gen(function* stampedBasis() {
      const { coverage, input, registration, seal } = yield* fixture();
      expect(seal.catalogBasis).toBe(`v1|${tenantId}|${generationKey}|0|0|${nextBoundary}|en`);
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const otherBoundary = { ...basis, nextBoundary: '2026-12-20T10:15:30.123457Z' };
      const refusedSeals = [catalogSearchBasisStamp(unboundedBasis), catalogSearchBasisStamp(otherBoundary)];
      yield* Effect.forEach([...refusedSeals], (catalogBasis) =>
        Effect.gen(function* refuseSeal() {
          const candidate = { ...input, coverage: { ...coverage, seal: { ...coverage.seal, catalogBasis } } };
          expect(yield* failureReason(validate(candidate, context))).toBe(stageRefused);
        }),
      );
      const unboundedReceipt = { ...coverage.catalogReceipt, basis: unboundedBasis };
      expect(
        yield* failureReason(
          validate({ ...input, coverage: { ...coverage, catalogReceipt: unboundedReceipt } }, context),
        ),
      ).toBe(stageRefused);
    }),
  );

  it.effect('requires the current full seal of this build and enforces the half-open interval', () =>
    Effect.gen(function* currentSeal() {
      const { coverage, input, registration, seal } = yield* fixture();
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const storefront = yield* fixture('en', 'en', false, false, {
        buildId: productId,
        setId: otherId,
        storefrontAppId: 'another-storefront',
      });
      const sameLane = yield* fixture('en', 'en', false, false, {
        buildId: laneId,
        setId: laneId,
        storefrontAppId: 'tools',
      });
      expect(yield* storefront.registration().validateCoverage(storefront.input, context)).toBeUndefined();
      const originalStorefront = storefront.registration({}, defaultIssuedSeal.storefrontAppId);
      expect(yield* failureReason(originalStorefront.validateCoverage(storefront.input, context))).toBe(
        'Discovery run does not match the configured storefront',
      );
      expect(yield* sameLane.registration().validateCoverage(sameLane.input, context)).toBeUndefined();
      const foreign = [storefront.coverage.seal, sameLane.coverage.seal, { ...coverage.seal, setId: productId }];
      yield* Effect.forEach([...foreign], (candidate) =>
        Effect.gen(function* rejectSeal() {
          expect(
            yield* failureReason(validate({ ...input, coverage: { ...coverage, seal: candidate } }, context)),
          ).toBe(sealMismatch);
        }),
      );
      const changed = registration({
        readBuildStatus: () =>
          Effect.succeed({ outcome: 'CURRENT', seal: { ...seal, policyEpoch: 'policy-2' }, step: 'STATUS' }),
      });
      expect(yield* failureReason(changed.validateCoverage(input, context))).toBe(
        'Discovery build seal is not current',
      );
      yield* TestClock.setTime(seal.validFrom.epochMilliseconds - 1);
      expect(yield* failureReason(validate(input, context))).toBe(outsideInterval);
      yield* TestClock.setTime(seal.validUntil.epochMilliseconds);
      expect(yield* failureReason(validate(input, context))).toBe(outsideInterval);
    }),
  );

  it.effect('accepts a terminal AFTER only for the run that acknowledged the two-page fold', () =>
    Effect.gen(function* acknowledgedTraversal() {
      const { input, readRun, registration, run } = yield* fixture('en', 'en', false, true);
      const missing = registration({ readRun: () => Effect.succeed(Option.none()) });
      expect(yield* failureReason(missing.validateCoverage(input, context))).toBe(receiptMismatch);
      const rootOnly = { ...run, catalogTraversal: yield* firstPage() };
      const incomplete = registration({ readRun: readRun(rootOnly) });
      expect(yield* failureReason(incomplete.validateCoverage(input, context))).toBe(receiptMismatch);
      const otherGeneration = registration({ readRun: readRun(run, otherId) });
      expect(yield* failureReason(otherGeneration.validateCoverage(input, context))).toBe(receiptMismatch);
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
    }),
  );

  it.effect('requires the recorded positive count, page acknowledgments and Core progress', () =>
    Effect.gen(function* acknowledgedProgress() {
      const { coverage, input, readRun, registration, run } = yield* fixture('en', 'en', true);
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const empty = {
        ...run.stage,
        acknowledgedFingerprint: 'no-pages',
        progress: { ...run.stage.progress, digest, documentCount: 0, nextPage: 0 },
      };
      expect(
        yield* failureReason(
          registration({ readRun: readRun({ ...run, stage: empty }) }).validateCoverage(
            {
              ...input,
              coverage: { ...coverage, digest, documentCount: 0 },
              documentCount: 0,
              expectedDigest: digest,
              expectedDocumentCount: 0,
            },
            context,
          ),
        ),
      ).toBe(stageMismatch);
      const wrongCount = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, expectedDocumentCount: 0 } }),
      });
      expect(yield* failureReason(wrongCount.validateCoverage(input, context))).toBe(stageMismatch);
      const wrongDigest = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, progress: { ...run.stage.progress, digest } } }),
      });
      expect(yield* failureReason(wrongDigest.validateCoverage(input, context))).toBe(stageMismatch);
      const unacknowledged = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, acknowledgedFingerprint: 'no-pages' } }),
      });
      expect(yield* failureReason(unacknowledged.validateCoverage(input, context))).toBe(stageMismatch);
      const different = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, acknowledgedFingerprint: 'other-page' } }),
      });
      expect(yield* failureReason(different.validateCoverage(input, context))).toBe(stageMismatch);
    }),
  );

  it.effect('uses the primary subtag for the analyzer but the exact locale for owner evidence', () =>
    Effect.gen(function* exactLocale() {
      const { input, readRun, registration, run } = yield* fixture('cs-CZ', 'cs');
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const english = yield* fixture('en-GB', 'cs');
      expect(yield* failureReason(english.registration().validateCoverage(english.input, context))).toBe(
        'Discovery coverage does not match the configured lane profile',
      );
      const otherLocale = registration({ readRun: readRun({ ...run, slice: { ...run.slice, languageTag: 'cs-SK' } }) });
      expect(yield* failureReason(otherLocale.validateCoverage(input, context))).toBe(receiptMismatch);
    }),
  );

  it.effect('shares the Core version ceiling and requires a single valid allocator row', () =>
    Effect.gen(function* allocateVersion() {
      const maximum = '9223372036854775807';
      const isVersion = Schema.is(DiscoveryProjectionVersionSchema);
      expect(isVersion(maximum)).toBe(true);
      expect(isVersion('9223372036854775808')).toBe(false);
      expect(isVersion('0')).toBe(false);
      expect(yield* allocate([{ version: maximum }])).toBe(maximum);
      yield* Effect.forEach([[], [{ version: '1' }, { version: '2' }], [{ version: '0' }]], (rows) =>
        Effect.gen(function* rejectRows() {
          const error = yield* Effect.flip(allocate(rows));
          expect(error.reason).toBe(allocatorError);
        }),
      );
    }),
  );

  it.effect('folds contiguous pages on one basis and rejects gaps or basis changes', () =>
    Effect.gen(function* foldPages() {
      const first = yield* advanceDiscoveryCatalogTraversal(undefined, {
        basis,
        interval: { _tag: 'ROOT', throughProductId: productId },
        position: { _tag: 'MORE', cursor: { afterProductId: productId, basis } },
      });
      const last = { ...terminal, interval: { _tag: 'AFTER', afterProductId: productId } } as const;
      const receipt = yield* advanceDiscoveryCatalogTraversal(first, last);
      expect(receipt.pageCount).toBe(2);
      expect(yield* Effect.flip(advanceDiscoveryCatalogTraversal(undefined, last))).toBeDefined();
      expect(
        yield* Effect.flip(advanceDiscoveryCatalogTraversal(first, { ...last, basis: { ...basis, sourceEpoch: '1' } })),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          advanceDiscoveryCatalogTraversal(first, {
            ...last,
            interval: { ...last.interval, afterProductId: generationKey },
          }),
        ),
      ).toBeDefined();
    }),
  );
});
