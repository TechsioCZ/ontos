import { NodeCrypto } from '@effect/platform-node';
import { expect, it } from 'effect-rstest';
import { Effect, Exit } from 'effect';

import { readProcessingPurposes } from '../../src/api/processing-purposes.read.ts';
import { resolvePurposeVersionTimeline } from '../../shared/domain/processing-purpose.ts';
import { makeInMemoryProcessingPurposeRepository } from '../../src/domain/processing-purpose-catalog.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const legalEntityId = '00000000-0000-4000-8000-000000000002';
const ownerId = '00000000-0000-4000-8000-000000000003';
const createInvocationId = '00000000-0000-4000-8000-000000000004';
const reviseInvocationId = '00000000-0000-4000-8000-000000000005';

const materialScope = {
  applicabilityKey: 'scope:account-security',
  consentRequired: false,
  consentScopeKey: null,
  controllerRef: 'controller:1',
  dataCategoryRefs: ['email'],
  processingScopeRef: 'scope:account-security',
  recipientRefs: [],
} as const;
const materialChange = (purposeId: string) => ({
  affectedPrivacySubjectRefs: [],
  changedAt: '2026-06-01T00:00:00Z',
  changeRef: `change:${purposeId}`,
});

it.layer(NodeCrypto.layer)('Processing Purpose catalog', (suite) => {
  suite.effect(
    'derives exclusive predecessor ends from immutable successor facts and fails closed on incoherent chronology',
    () =>
      Effect.gen(function* immutablePurposeTimeline() {
        const first = Object.freeze({
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          effectiveTo: null,
          materialChangeAssessment: null,
          meaning: 'Original V1',
          recordedAt: '2026-01-01T00:00:00.000Z',
          versionId: '00000000-0000-4000-8000-000000000011',
          versionNumber: 1,
        });
        const second = Object.freeze({
          ...first,
          effectiveFrom: '2026-02-01T00:00:00.000Z',
          meaning: 'Changed V2',
          versionId: '00000000-0000-4000-8000-000000000012',
          versionNumber: 2,
        });
        const raw = Object.freeze([first, second]);
        const projected = yield* resolvePurposeVersionTimeline(raw);
        expect(first.effectiveTo).toBeNull();
        expect(projected[0]).toEqual({ ...first, effectiveTo: second.effectiveFrom });
        expect(projected[1]).toEqual(second);
        expect(yield* resolvePurposeVersionTimeline([second, first])).toEqual(projected);
        const finite = { ...first, effectiveTo: '2026-01-15T00:00:00.000Z' };
        expect((yield* resolvePurposeVersionTimeline([finite, second]))[0]?.effectiveTo).toBe(finite.effectiveTo);
        for (const malformed of [
          [],
          [first, { ...second, versionNumber: 3 }],
          [first, { ...second, versionNumber: 1 }],
          [first, { ...second, versionId: first.versionId }],
          [first, { ...second, effectiveFrom: first.effectiveFrom }],
          [{ ...first, effectiveTo: '2026-03-01T00:00:00.000Z' }, second],
          [{ ...first, effectiveTo: '2025-12-31T00:00:00.000Z' }, second],
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(resolvePurposeVersionTimeline(malformed)))).toBe(true);
        }
      }),
  );

  suite.effect('creates a stable purpose identity with its first immutable version', () =>
    Effect.gen(function* createsPurpose() {
      const repository = yield* makeInMemoryProcessingPurposeRepository();
      const purpose = yield* repository.create(tenantId, legalEntityId, createInvocationId, {
        businessCode: 'ACCOUNT_SECURITY',
        effectiveFrom: '2026-01-01T00:00:00Z',
        governanceOwnerId: ownerId,
        materialScope,
        meaning: 'Protect the account from unauthorized access',
      });

      expect(purpose.purposeRef.tenantId).toBe(tenantId);
      expect(purpose.versions).toHaveLength(1);
      expect(purpose.versions[0]?.versionNumber).toBe(1);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('closes the former effective period when a material meaning version is added', () =>
    Effect.gen(function* versionsPurposeMeaning() {
      const repository = yield* makeInMemoryProcessingPurposeRepository();
      const created = yield* repository.create(tenantId, legalEntityId, createInvocationId, {
        businessCode: 'ACCOUNT_SECURITY',
        effectiveFrom: '2026-01-01T00:00:00Z',
        governanceOwnerId: ownerId,
        materialScope,
        meaning: 'Protect the account from unauthorized access',
      });
      const revised = yield* repository.addVersion(
        tenantId,
        legalEntityId,
        created.purposeRef.resourceId,
        reviseInvocationId,
        {
          effectiveFrom: '2026-06-01T00:00:00Z',
          materialChange: materialChange(created.purposeRef.resourceId),
          materialScope,
          meaning: 'Protect the account and detect account takeover attempts',
        },
      );

      expect(created.versions[0]?.effectiveTo).toBeNull();
      expect(revised.versions[0]?.effectiveTo).toBe('2026-06-01T00:00:00Z');
      expect(revised.versions[1]?.effectiveTo).toBeNull();
      expect(revised.versions[1]?.versionNumber).toBe(2);
      expect(revised.versions[1]?.materialChangeAssessment?.previous.meaning).toBe(
        'Protect the account from unauthorized access',
      );
      expect(revised.versions[1]?.materialChangeAssessment?.current.meaning).toBe(
        'Protect the account and detect account takeover attempts',
      );
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('resolves historical meaning without rewriting an earlier Purpose Version', () =>
    Effect.gen(function* readsHistoricalPurposeMeaning() {
      const repository = yield* makeInMemoryProcessingPurposeRepository();
      const created = yield* repository.create(tenantId, legalEntityId, createInvocationId, {
        businessCode: 'ACCOUNT_SECURITY',
        effectiveFrom: '2026-01-01T00:00:00Z',
        governanceOwnerId: ownerId,
        materialScope,
        meaning: 'Protect the account from unauthorized access',
      });
      yield* repository.addVersion(tenantId, legalEntityId, created.purposeRef.resourceId, reviseInvocationId, {
        effectiveFrom: '2026-06-01T00:00:00Z',
        materialChange: materialChange(created.purposeRef.resourceId),
        materialScope,
        meaning: 'Protect the account and detect account takeover attempts',
      });

      const historical = yield* readProcessingPurposes(
        { at: '2026-03-01T00:00:00Z', includeRetired: true, purposeRefs: [created.purposeRef] },
        tenantId,
        legalEntityId,
        { services: repository },
      );
      const current = yield* readProcessingPurposes(
        { at: '2026-07-01T00:00:00Z', includeRetired: true, purposeRefs: [created.purposeRef] },
        tenantId,
        legalEntityId,
        { services: repository },
      );

      expect(historical.items[0]?.effectiveVersion?.versionNumber).toBe(1);
      expect(current.items[0]?.effectiveVersion?.versionNumber).toBe(2);
      expect(historical.items[0]?.purpose.versions[0]?.effectiveTo).toBe('2026-06-01T00:00:00Z');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('rejects Purpose Version writes without matching materiality evidence', () =>
    Effect.gen(function* rejectsUnprovenVersion() {
      const repository = yield* makeInMemoryProcessingPurposeRepository();
      const created = yield* repository.create(tenantId, legalEntityId, createInvocationId, {
        businessCode: 'ACCOUNT_SECURITY',
        effectiveFrom: '2026-01-01T00:00:00Z',
        governanceOwnerId: ownerId,
        meaning: 'Protect the account from unauthorized access',
      });
      const invalid = yield* Effect.exit(
        repository.addVersion(tenantId, legalEntityId, created.purposeRef.resourceId, reviseInvocationId, {
          effectiveFrom: '2026-06-01T00:00:00Z',
          materialChange: materialChange(created.purposeRef.resourceId),
          materialScope,
          meaning: 'Protect the account and detect account takeover attempts',
        }),
      );

      expect(Exit.isFailure(invalid)).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('rejects non-monotonic versions and makes exact invocation replay idempotent', () =>
    Effect.gen(function* validatesVersionOrderingAndReplay() {
      const repository = yield* makeInMemoryProcessingPurposeRepository();
      const created = yield* repository.create(tenantId, legalEntityId, createInvocationId, {
        businessCode: 'ACCOUNT_SECURITY',
        effectiveFrom: '2026-01-01T00:00:00Z',
        governanceOwnerId: ownerId,
        materialScope,
        meaning: 'Protect the account from unauthorized access',
      });
      const input = {
        effectiveFrom: '2026-06-01T00:00:00Z',
        materialChange: materialChange(created.purposeRef.resourceId),
        materialScope,
        meaning: 'Protect the account and detect account takeover attempts',
      };
      const first = yield* repository.addVersion(
        tenantId,
        legalEntityId,
        created.purposeRef.resourceId,
        reviseInvocationId,
        input,
      );
      const replay = yield* repository.addVersion(
        tenantId,
        legalEntityId,
        created.purposeRef.resourceId,
        reviseInvocationId,
        input,
      );
      const stale = yield* Effect.exit(
        repository.addVersion(
          tenantId,
          legalEntityId,
          created.purposeRef.resourceId,
          '00000000-0000-4000-8000-000000000006',
          { ...input, effectiveFrom: '2026-05-01T00:00:00Z' },
        ),
      );

      expect(replay.versions).toHaveLength(first.versions.length);
      expect(Exit.isFailure(stale)).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
