/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unsafe-dictionary-type -- This focused harness models only the Drizzle native Effect query surface exercised by Contact Point ending. expires: 2026-12-31. */
import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { AresAppliedEvidenceSchema } from '../../shared/domain/ares-application.ts';
import { PartyAliasWriteRejected } from '../../shared/domain/merge-alias-resolution.ts';
import { PartyContactPointPersistenceUnavailable } from '../../shared/domain/contact-point-errors.ts';
import { makePartyAliasResolutionService } from '../../src/merge/party-alias-resolution.service.ts';
import {
  addContactPointRecord as addRecord,
  endContactPointRecord as endRecord,
  findPartyContactPointRecord,
  listPartyContactPointRecords,
  updateContactPointRecord as updateRecord,
} from '../../src/services/party-contact-point-persistence.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = Schema.decodeSync(TenantIdSchema)('10000000-0000-4000-8000-000000000001');
const partyId = '20000000-0000-4000-8000-000000000001';
const contactPointId = '30000000-0000-4000-8000-000000000001';
const actionInvocationId = '40000000-0000-4000-8000-000000000001';
const principalId = Schema.decodeSync(PrincipalIdSchema)('50000000-0000-4000-8000-000000000001');
const instantAsDate = (instant: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(instant));
const directAliases = makePartyAliasResolutionService({
  findAlias: () => Effect.succeedNone,
  partyExists: () => Effect.succeed(true),
});
const addContactPointRecord = (
  transaction: Parameters<typeof addRecord>[0],
  scope: Parameters<typeof addRecord>[1],
  command: Parameters<typeof addRecord>[2],
  aliases = directAliases,
) => addRecord(transaction, scope, command, aliases);
const endContactPointRecord = (
  transaction: Parameters<typeof endRecord>[0],
  scope: Parameters<typeof endRecord>[1],
  command: Parameters<typeof endRecord>[2],
  aliases = directAliases,
) => endRecord(transaction, scope, command, aliases);
const updateContactPointRecord = (
  transaction: Parameters<typeof updateRecord>[0],
  scope: Parameters<typeof updateRecord>[1],
  command: Parameters<typeof updateRecord>[2],
  aliases = directAliases,
) => updateRecord(transaction, scope, command, aliases);
const contactRow = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  acceptedByActionInvocationId: actionInvocationId,
  acceptedByPrincipalId: principalId,
  additionalEvidenceRefs: [],
  addressLine1: null,
  addressLine2: null,
  city: null,
  contactPointId,
  contactPointType: 'EMAIL',
  countryCode: null,
  displayValue: 'party@example.test',
  emailUsage: null,
  endEvidenceRefs: null,
  endProvenanceMethod: null,
  endProvenanceSource: null,
  endReason: null,
  endedByActionInvocationId: null,
  endedByPrincipalId: null,
  endedRecordedAt: null,
  evidenceReference: null,
  externalEvidence: null,
  isCurrent: true,
  normalizationVersion: 'party-contact-v1',
  normalizedValue: 'party@example.test',
  partyId,
  phoneCountryCode: null,
  phoneExtension: null,
  policyVersion: 'party-contact-point.v1',
  postalCode: null,
  preferred: true,
  privacyClassification: 'PERSONAL',
  provenanceAuthoritative: false,
  provenanceMethod: 'MANUAL_CONFIRMATION',
  provenanceSource: 'USER_ASSERTION',
  recordedAt: instantAsDate('2026-01-01T00:00:00.000Z'),
  region: null,
  retractsContactPointId: null,
  revision: 1,
  state: 'ACTIVE',
  supersedesContactPointId: null,
  tenantId,
  validFrom: instantAsDate('2026-01-01T00:00:00.000Z'),
  validTo: null,
  ...overrides,
});
const purposeRow = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  acceptedByActionInvocationId: actionInvocationId,
  acceptedByPrincipalId: principalId,
  contactPointId,
  contactPointPurposeId: '60000000-0000-4000-8000-000000000001',
  endEvidenceRefs: null,
  endProvenanceMethod: null,
  endProvenanceSource: null,
  endReason: null,
  endedByActionInvocationId: null,
  endedByPrincipalId: null,
  endedRecordedAt: null,
  evidenceReference: null,
  externalEvidence: null,
  isCurrent: true,
  jurisdiction: 'ZZ',
  partyId,
  policyVersion: 'party-contact-point.v1',
  preferred: true,
  provenanceAuthoritative: false,
  provenanceMethod: 'MANUAL_CONFIRMATION',
  provenanceSource: 'USER_ASSERTION',
  purposeKey: 'DELIVERY',
  recordedAt: instantAsDate('2026-01-01T00:00:00.000Z'),
  registryContext: 'GENERAL',
  revision: 1,
  state: 'ACTIVE',
  tenantId,
  validFrom: instantAsDate('2026-01-01T00:00:00.000Z'),
  validTo: null,
  ...overrides,
});
interface Harness {
  readonly insertValues: readonly Readonly<Record<string, unknown>>[];
  readonly transaction: Parameters<typeof endContactPointRecord>[0];
  readonly updateSets: readonly Readonly<Record<string, unknown>>[];
  readonly selectWheres: readonly SQL[];
}
const transactionHarness = (
  selects: readonly (readonly Readonly<Record<string, unknown>>[])[],
  returningRows: readonly (readonly Readonly<Record<string, unknown>>[])[] = [],
): Harness => {
  const selectQueue = [...selects];
  const returningQueue = [...returningRows];
  const insertValues: Readonly<Record<string, unknown>>[] = [];
  const selectWheres: SQL[] = [];
  const updateSets: Readonly<Record<string, unknown>>[] = [];
  const select = () => {
    const rows = selectQueue.shift() ?? [];
    const chain = Object.assign(Effect.succeed(rows), {
      for: () => Effect.succeed(rows),
      from: () => chain,
      limit: () => chain,
      orderBy: () => chain,
      where: (condition: SQL) => {
        selectWheres.push(condition);
        return chain;
      },
    });
    return chain;
  };
  const update = () => {
    const chain = Object.assign(
      Effect.sync(() => {}),
      {
        set: (values: Readonly<Record<string, unknown>>) => {
          updateSets.push(values);
          return chain;
        },
        where: () => chain,
      },
    );
    return chain;
  };
  const insert = () => {
    const chain = Object.assign(
      Effect.sync(() => {}),
      {
        returning: () => Effect.succeed(returningQueue.shift() ?? []),
        values: (values: Readonly<Record<string, unknown>>) => {
          insertValues.push(values);
          return chain;
        },
      },
    );
    return chain;
  };
  // SAFETY: the harness implements precisely the select/update fluent methods used by this service.
  const transaction = { insert, select, update } as unknown as Parameters<typeof endContactPointRecord>[0];
  return { insertValues, selectWheres, transaction, updateSets };
};
const scope = {
  authMethod: 'system' as const,
  correlationId: 'contact-end-test',
  principalId,
  tenantId,
};
const wholeEndCommand = (effectiveEnd: string, reason = 'Party retired this mailbox') => ({
  acceptedByActionInvocationId: actionInvocationId,
  acceptedByPrincipalId: principalId,
  contactPointRef: {
    moduleId: 'party.registry' as const,
    resourceId: contactPointId,
    resourceType: 'party.registry.party-contact-point' as const,
    tenantId,
  },
  effectiveEnd,
  provenance: {
    authoritative: false,
    evidenceReference: 'evidence:contact-end:1',
    method: 'MANUAL_CONFIRMATION' as const,
    source: 'USER_ASSERTION' as const,
  },
  reason,
  target: { type: 'WHOLE_CONTACT_POINT' as const },
});
it.effect('stores future end provenance while keeping the contact current until the boundary', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const effectiveEnd = '2099-01-01T00:00:00.000Z';
    const updated = contactRow({
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T00:00:00.000Z'),
      revision: 2,
      validTo: instantAsDate(effectiveEnd),
    });
    const harness = transactionHarness([[contactRow()], [{ partyId }], [contactRow()], [updated], []]);
    const result = yield* endContactPointRecord(harness.transaction, scope, wholeEndCommand(effectiveEnd));
    expect(harness.updateSets[0]?.['state']).toBe('ACTIVE');
    expect(harness.updateSets[0]?.['isCurrent']).toBe(true);
    expect(harness.updateSets[0]?.['endEvidenceRefs']).toEqual(['evidence:contact-end:1']);
    expect(harness.updateSets[0]?.['endReason']).toBe('Party retired this mailbox');
    expect(result.contactPoint.end?.provenance.evidenceReferences).toEqual(['evidence:contact-end:1']);
  }).pipe(withStandInDatabaseClock),
);
it.effect('stores end provenance on both a last ADDRESS purpose and its owning address', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const effectiveEnd = '2026-02-01T00:00:00.000Z';
    const address = contactRow({
      addressLine1: 'Na Prikope 1',
      city: 'Praha',
      contactPointType: 'ADDRESS',
      countryCode: 'CZ',
      displayValue: null,
      normalizationVersion: null,
      normalizedValue: null,
      preferred: false,
    });
    const endedAddress = contactRow({
      ...address,
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      isCurrent: false,
      revision: 2,
      state: 'ENDED',
      validTo: instantAsDate(effectiveEnd),
    });
    const endedPurpose = purposeRow({
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      isCurrent: false,
      revision: 2,
      state: 'ENDED',
      validTo: instantAsDate(effectiveEnd),
    });
    const harness = transactionHarness([
      [address],
      [{ partyId }],
      [address],
      [purposeRow()],
      [endedAddress],
      [endedPurpose],
    ]);
    const command = {
      ...wholeEndCommand(effectiveEnd),
      target: {
        target: { purpose: 'DELIVERY' as const },
        type: 'ADDRESS_PURPOSE' as const,
      },
    };
    const result = yield* endContactPointRecord(harness.transaction, scope, command);
    expect(harness.updateSets.length).toBe(2);
    expect(harness.updateSets[0]?.['endProvenanceSource']).toBe('USER_ASSERTION');
    expect(harness.updateSets[1]?.['endProvenanceMethod']).toBe('MANUAL_CONFIRMATION');
    expect(result.contactPoint.value.type).toBe('ADDRESS');
    expect(result.contactPoint.value.type === 'ADDRESS' && result.contactPoint.value.purposes[0]?.end?.reason).toBe(
      'Party retired this mailbox',
    );
  }).pipe(withStandInDatabaseClock),
);
it.effect('reuses only an exact end request and rejects changed evidence at the same boundary', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const effectiveEnd = '2026-02-01T00:00:00.000Z';
    const ended = contactRow({
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      isCurrent: false,
      revision: 2,
      state: 'ENDED',
      validTo: instantAsDate(effectiveEnd),
    });
    const exactHarness = transactionHarness([[ended], [{ partyId }], [ended], []]);
    const exact = yield* endContactPointRecord(exactHarness.transaction, scope, wholeEndCommand(effectiveEnd));
    expect(exact.changed).toBe(false);
    expect(exactHarness.updateSets.length).toBe(0);
    const changedHarness = transactionHarness([[ended], [{ partyId }], [ended]]);
    const changed = yield* Effect.exit(
      endContactPointRecord(changedHarness.transaction, scope, wholeEndCommand(effectiveEnd, 'A different reason')),
    );
    expect(Predicate.isTagged(changed, 'Failure')).toBe(true);
    expect(changedHarness.updateSets.length).toBe(0);
  }).pipe(withStandInDatabaseClock),
);
it.effect('stores correction end provenance on the preserved original Contact Point', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const original = contactRow();
    const corrected = contactRow({
      endEvidenceRefs: ['evidence:wrong-mailbox:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Mailbox was attached to the wrong Party',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      isCurrent: false,
      preferred: false,
      revision: 2,
      state: 'RETRACTED',
      validTo: instantAsDate('2026-09-03T12:00:00.000Z'),
    });
    const harness = transactionHarness([[original], [{ partyId }], [original], [corrected], []]);
    const result = yield* updateContactPointRecord(harness.transaction, scope, {
      acceptedByActionInvocationId: actionInvocationId,
      acceptedByPrincipalId: principalId,
      change: {
        evidenceReferences: ['evidence:wrong-mailbox:1'],
        reason: 'Mailbox was attached to the wrong Party',
        type: 'CORRECT_CONTACT_POINT',
      },
      contactPointRef: wholeEndCommand('2099-01-01T00:00:00.000Z').contactPointRef,
      expectedRevision: 1,
      provenance: {
        authoritative: false,
        method: 'MANUAL_CONFIRMATION',
        source: 'USER_ASSERTION',
      },
    });
    expect(harness.updateSets[0]?.['state']).toBe('RETRACTED');
    expect(harness.updateSets[0]?.['endReason']).toBe('Mailbox was attached to the wrong Party');
    expect(harness.updateSets[0]?.['endEvidenceRefs']).toEqual(['evidence:wrong-mailbox:1']);
    expect(harness.insertValues[0]?.['contactPointId']).toBe(contactPointId);
    expect(result.end?.reason).toBe('Mailbox was attached to the wrong Party');
  }).pipe(withStandInDatabaseClock),
);
const addressRow = (overrides: Readonly<Record<string, unknown>> = {}) =>
  contactRow({
    addressLine1: 'Na Prikope 1',
    city: 'Praha',
    contactPointType: 'ADDRESS',
    countryCode: 'CZ',
    displayValue: null,
    normalizationVersion: null,
    normalizedValue: null,
    preferred: false,
    ...overrides,
  });
const updateCommand = (change: Parameters<typeof updateContactPointRecord>[2]['change']) => ({
  acceptedByActionInvocationId: actionInvocationId,
  acceptedByPrincipalId: principalId,
  change,
  contactPointRef: wholeEndCommand('2099-01-01T00:00:00.000Z').contactPointRef,
  expectedRevision: 1,
  provenance: {
    authoritative: true,
    evidenceReference: 'evidence:registry:1',
    method: 'DOCUMENT_REVIEW' as const,
    source: 'EXTERNAL_EVIDENCE' as const,
  },
});
it.effect('re-adds a scheduled-ended purpose as a new period without reopening its history', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const stalePurpose = purposeRow({
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Previous delivery period ended',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-01-02T00:00:00.000Z'),
      validTo: instantAsDate('2026-02-01T00:00:00.000Z'),
    });
    const renewedPurpose = purposeRow({
      contactPointPurposeId: '60000000-0000-4000-8000-000000000002',
      validFrom: instantAsDate('2026-09-03T12:00:00.000Z'),
    });
    const address = addressRow();
    const harness = transactionHarness([
      [address],
      [{ partyId }],
      [address],
      [stalePurpose],
      [addressRow({ revision: 2 })],
      [{ ...stalePurpose, isCurrent: false, state: 'ENDED' }, renewedPurpose],
    ]);
    const result = yield* updateContactPointRecord(
      harness.transaction,
      scope,
      updateCommand({
        assignment: { preferred: true, purpose: 'DELIVERY' },
        type: 'SET_ADDRESS_PURPOSE',
      }),
    );
    expect(harness.updateSets[0]?.['state']).toBe('ENDED');
    expect(harness.updateSets[0]?.['revision']).toBe(2);
    expect(harness.insertValues.length).toBe(1);
    expect(harness.insertValues[0]?.['validTo']).toBe(undefined);
    expect(harness.insertValues[0]?.['endReason']).toBe(undefined);
    expect(result.value.type).toBe('ADDRESS');
    if (result.value.type === 'ADDRESS') {
      expect(result.value.purposes.length).toBe(2);
      expect(result.value.purposes[0]?.current).toBe(false);
      expect(result.value.purposes[1]?.validTo).toBe(null);
    }
  }).pipe(withStandInDatabaseClock),
);
it.effect('rejects a REGISTERED context collision as a typed domain conflict before mutation', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const address = addressRow();
    const conflicting = purposeRow({
      contactPointId: '30000000-0000-4000-8000-000000000002',
      jurisdiction: 'CZ',
      purposeKey: 'REGISTERED',
      registryContext: 'ARES',
    });
    const harness = transactionHarness([[address], [{ partyId }], [address], [conflicting]]);
    const error = yield* Effect.flip(
      updateContactPointRecord(
        harness.transaction,
        scope,
        updateCommand({
          assignment: {
            preferred: true,
            purpose: 'REGISTERED',
            registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
          },
          type: 'SET_ADDRESS_PURPOSE',
        }),
      ),
    );
    expect(Predicate.isTagged(error, 'PartyContactPointAlreadyExists')).toBe(true);
    expect(harness.updateSets.length).toBe(0);
    expect(harness.insertValues.length).toBe(0);
    const condition = harness.selectWheres.at(3);
    expect(condition).toBeDefined();
    if (condition === undefined) {
      return expect.unreachable('Expected SQL condition');
    }
    const query = new PgDialect().sqlToQuery(condition);
    expect(query.params.includes('ARES')).toBe(true);
    expect(query.params.includes('CZ')).toBe(true);
    const addHarness = transactionHarness([[{ partyId }], [], [conflicting]]);
    const addError = yield* Effect.flip(
      addContactPointRecord(addHarness.transaction, scope, {
        acceptedByActionInvocationId: actionInvocationId,
        acceptedByPrincipalId: principalId,
        contactPoint: {
          address: {
            addressLine1: 'Another street 2',
            city: 'Praha',
            countryCode: 'CZ',
          },
          purposes: [
            {
              preferred: true,
              purpose: 'REGISTERED',
              registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
            },
          ],
          type: 'ADDRESS',
        },
        partyRef: {
          moduleId: 'party.registry',
          resourceId: partyId,
          resourceType: 'party.registry.party',
          tenantId,
        },
        privacyClassification: 'PUBLIC',
        provenance: {
          authoritative: true,
          evidenceReference: 'evidence:registry:2',
          method: 'DOCUMENT_REVIEW',
          source: 'EXTERNAL_EVIDENCE',
        },
        validFrom: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect(Predicate.isTagged(addError, 'PartyContactPointAlreadyExists')).toBe(true);
    expect(addHarness.insertValues.length).toBe(0);
    expect(addHarness.updateSets.length).toBe(0);
  }).pipe(withStandInDatabaseClock),
);
it.effect('advances revisions on both the transferred purpose and its owning address', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const address = addressRow();
    const current = purposeRow({ preferred: false });
    const previousPreferred = purposeRow({
      contactPointId: '30000000-0000-4000-8000-000000000002',
      contactPointPurposeId: '60000000-0000-4000-8000-000000000002',
      revision: 7,
    });
    const harness = transactionHarness([
      [address],
      [{ partyId }],
      [address],
      [current, previousPreferred],
      [addressRow({ revision: 2 })],
      [{ ...current, preferred: true, revision: 2 }],
    ]);
    yield* updateContactPointRecord(
      harness.transaction,
      scope,
      updateCommand({
        assignment: { preferred: true, purpose: 'DELIVERY' },
        type: 'SET_ADDRESS_PURPOSE',
      }),
    );
    expect(harness.updateSets[0]?.['revision']).toBe(8);
    expect(harness.updateSets[0]?.['preferred']).toBe(false);
    const revision = harness.updateSets[1]?.['revision'];
    expect(is(revision, SQL)).toBe(true);
    if (!is(revision, SQL)) {
      return expect.unreachable('Expected SQL revision');
    }
    expect(harness.updateSets[2]?.['revision']).toBe(2);
    expect(harness.updateSets[3]?.['revision']).toBe(2);
  }).pipe(withStandInDatabaseClock),
);
it.effect('preserves original provenance evidence and appends deduplicated enrichment', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const row = contactRow({
      additionalEvidenceRefs: ['evidence:second'],
      evidenceReference: 'evidence:first',
    });
    const updated = contactRow({
      additionalEvidenceRefs: ['evidence:second', 'evidence:third'],
      evidenceReference: 'evidence:first',
      revision: 2,
    });
    const harness = transactionHarness([[row], [{ partyId }], [row], [updated], []]);
    const result = yield* updateContactPointRecord(
      harness.transaction,
      scope,
      updateCommand({
        provenance: {
          authoritative: false,
          evidenceReference: 'evidence:third',
          method: 'MANUAL_CONFIRMATION',
          source: 'USER_ASSERTION',
        },
        type: 'ADD_PROVENANCE',
      }),
    );
    expect(harness.updateSets[0]?.['evidenceReference']).toBe(undefined);
    expect(harness.updateSets[0]?.['additionalEvidenceRefs']).toEqual(['evidence:second', 'evidence:third']);
    expect(result.provenance.evidenceReferences).toEqual(['evidence:first', 'evidence:second', 'evidence:third']);
  }).pipe(withStandInDatabaseClock),
);
it.effect('rejects invalid E.164 and oversized extensions through the service typed-error path', () =>
  Effect.forEach(
    [
      { preferred: false, type: 'PHONE' as const, value: '+0123456789' },
      {
        extension: '1234567890123',
        preferred: false,
        type: 'PHONE' as const,
        value: '+420777123456',
      },
    ],
    (contactPoint) =>
      Effect.gen(function* contactPointCase() {
        const harness = transactionHarness([]);
        const error = yield* Effect.flip(
          addContactPointRecord(harness.transaction, scope, {
            acceptedByActionInvocationId: actionInvocationId,
            acceptedByPrincipalId: principalId,
            contactPoint,
            partyRef: {
              moduleId: 'party.registry',
              resourceId: partyId,
              resourceType: 'party.registry.party',
              tenantId,
            },
            privacyClassification: 'PERSONAL',
            provenance: {
              authoritative: false,
              method: 'MANUAL_CONFIRMATION',
              source: 'USER_ASSERTION',
            },
            validFrom: '2026-01-01T00:00:00.000Z',
          }),
        );
        expect(Predicate.isTagged(error, 'PartyContactPointInvalid')).toBe(true);
        expect(harness.selectWheres.length).toBe(0);
        expect(harness.insertValues.length).toBe(0);
      }),
  ).pipe(Effect.asVoid),
);
it.effect(
  'rejects an explicit alias Party add but keeps durable ContactPoint updates readable through the full chain',
  () =>
    Effect.gen(function* contactPointScenario() {
      yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
      const intermediatePartyId = '20000000-0000-4000-8000-000000000002';
      const canonicalPartyId = '20000000-0000-4000-8000-000000000003';
      const aliases = makePartyAliasResolutionService({
        findAlias: (requestedTenantId, requestedPartyId) => {
          if (requestedPartyId === partyId) {
            return Effect.succeedSome({
              aliasPartyId: partyId,
              canonicalPartyId: intermediatePartyId,
              tenantId: requestedTenantId,
            });
          }
          if (requestedPartyId === intermediatePartyId) {
            return Effect.succeedSome({
              aliasPartyId: intermediatePartyId,
              canonicalPartyId,
              tenantId: requestedTenantId,
            });
          }
          return Effect.succeedNone;
        },
        partyExists: () => Effect.succeed(true),
      });
      const addHarness = transactionHarness([[{ partyId }]]);
      const rejected = yield* Effect.flip(
        addContactPointRecord(
          addHarness.transaction,
          scope,
          {
            acceptedByActionInvocationId: actionInvocationId,
            acceptedByPrincipalId: principalId,
            contactPoint: {
              preferred: false,
              type: 'EMAIL',
              value: 'new@example.test',
            },
            partyRef: {
              moduleId: 'party.registry',
              resourceId: partyId,
              resourceType: 'party.registry.party',
              tenantId,
            },
            privacyClassification: 'PERSONAL',
            provenance: {
              authoritative: false,
              method: 'MANUAL_CONFIRMATION',
              source: 'USER_ASSERTION',
            },
            validFrom: '2026-01-01T00:00:00.000Z',
          },
          aliases,
        ),
      );
      expect(Schema.is(PartyAliasWriteRejected)(rejected)).toBe(true);
      expect((yield* Schema.decodeUnknownEffect(PartyAliasWriteRejected)(rejected)).canonicalPartyRef.resourceId).toBe(
        canonicalPartyId,
      );
      expect(addHarness.insertValues.length).toBe(0);
      const row = contactRow();
      const updateHarness = transactionHarness([
        [row],
        [{ partyId: canonicalPartyId }],
        [row],
        [contactRow({ preferred: false, revision: 2 })],
        [],
      ]);
      const updated = yield* updateContactPointRecord(
        updateHarness.transaction,
        scope,
        updateCommand({
          preferred: false,
          type: 'SET_CHANNEL_PREFERRED',
        }),
        aliases,
      );
      expect(updated.partyRef.resourceId).toBe(canonicalPartyId);
      expect(updated.storedPartyRef?.resourceId).toBe(partyId);
      expect(updateHarness.updateSets.length).toBe(1);
      const readHarness = transactionHarness([[row], []]);
      const detail = yield* findPartyContactPointRecord(readHarness.transaction, scope, contactPointId, aliases);
      expect(Option.getOrThrow(detail).partyRef.resourceId).toBe(canonicalPartyId);
      expect(Option.getOrThrow(detail).storedPartyRef.resourceId).toBe(partyId);
      const ended = contactRow({
        endEvidenceRefs: ['evidence:contact-end:1'],
        endProvenanceMethod: 'MANUAL_CONFIRMATION',
        endProvenanceSource: 'USER_ASSERTION',
        endReason: 'Party retired this mailbox',
        endedByActionInvocationId: actionInvocationId,
        endedByPrincipalId: principalId,
        endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
        revision: 2,
        validTo: instantAsDate('2099-01-01T00:00:00.000Z'),
      });
      const endHarness = transactionHarness([[row], [{ partyId: canonicalPartyId }], [row], [ended], []]);
      const endResult = yield* endContactPointRecord(
        endHarness.transaction,
        scope,
        wholeEndCommand('2099-01-01T00:00:00.000Z'),
        aliases,
      );
      expect(endResult.contactPoint.partyRef.resourceId).toBe(canonicalPartyId);
      expect(endHarness.updateSets.length).toBe(1);
    }).pipe(withStandInDatabaseClock),
);
it.effect('advances the replaced channel preference revision as well as the selected contact', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const row = contactRow({ preferred: false });
    const harness = transactionHarness([[row], [{ partyId }], [row], [contactRow({ revision: 2 })], []]);
    yield* updateContactPointRecord(
      harness.transaction,
      scope,
      updateCommand({ preferred: true, type: 'SET_CHANNEL_PREFERRED' }),
    );
    const revision = harness.updateSets[0]?.['revision'];
    expect(is(revision, SQL)).toBe(true);
    if (!is(revision, SQL)) {
      return expect.unreachable('Expected SQL revision');
    }
    expect(harness.updateSets[1]?.['revision']).toBe(2);
  }).pipe(withStandInDatabaseClock),
);
it.effect(
  'persists bounded ARES provenance on the address and purpose without using observation time as effective time',
  () =>
    Effect.gen(function* contactPointScenario() {
      yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
      const externalEvidence = yield* Schema.decodeEffect(AresAppliedEvidenceSchema)({
        authorityPolicyKey: 'party_registry.ares_enrichment',
        authorityPolicyVersion: '1',
        cacheAgeSeconds: 120,
        decidedAt: '2026-09-03T10:02:00.000Z',
        evidenceRef: 'ares:27074358:registered-address',
        fact: 'REGISTERED_ADDRESS',
        observedAt: '2026-09-03T10:00:00.000Z',
        outcome: 'APPLY_ENRICHMENT',
        provider: 'ares',
        providerChangedOn: '2026-08-01',
        providerRecordRef: 'ares:27074358',
        queryIco: '27074358',
        reasonCode: 'selected_missing_fact_confirmed',
        servedAt: '2026-09-03T10:02:00.000Z',
      });
      const encodedExternalEvidence = yield* Schema.encodeUnknownEffect(AresAppliedEvidenceSchema)(externalEvidence);
      const address = addressRow({ externalEvidence: encodedExternalEvidence });
      const purpose = purposeRow({
        externalEvidence: encodedExternalEvidence,
        jurisdiction: 'CZ',
        purposeKey: 'REGISTERED',
        registryContext: 'ARES',
      });
      const harness = transactionHarness([[{ partyId }], [], [], [purpose]], [[address]]);
      const result = yield* addContactPointRecord(harness.transaction, scope, {
        acceptedByActionInvocationId: actionInvocationId,
        acceptedByPrincipalId: principalId,
        contactPoint: {
          address: {
            addressLine1: 'Na Prikope 1',
            city: 'Praha',
            countryCode: 'CZ',
          },
          purposes: [
            {
              preferred: true,
              purpose: 'REGISTERED',
              registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
            },
          ],
          type: 'ADDRESS',
        },
        partyRef: {
          moduleId: 'party.registry',
          resourceId: partyId,
          resourceType: 'party.registry.party',
          tenantId,
        },
        privacyClassification: 'PUBLIC',
        provenance: {
          authoritative: true,
          evidenceReference: externalEvidence.evidenceRef,
          externalEvidence,
          method: 'PROVIDER_OBSERVATION',
          source: 'EXTERNAL_EVIDENCE',
        },
        validFrom: '2026-08-01T00:00:00.000Z',
      });
      expect(harness.insertValues[0]?.['externalEvidence']).toEqual(encodedExternalEvidence);
      expect(harness.insertValues[1]?.['externalEvidence']).toEqual(encodedExternalEvidence);
      expect(harness.insertValues[0]?.['validFrom']).toEqual(instantAsDate('2026-08-01T00:00:00.000Z'));
      expect(
        result.provenance.externalEvidence === undefined
          ? undefined
          : DateTime.formatIso(result.provenance.externalEvidence.observedAt),
      ).toBe('2026-09-03T10:00:00.000Z');
      expect(result.value.type).toBe('ADDRESS');
      if (result.value.type === 'ADDRESS') {
        expect(result.value.purposes[0]?.provenance.externalEvidence).toEqual(externalEvidence);
      }
    }).pipe(withStandInDatabaseClock),
);
it.effect('treats PHONE extensions as distinct endpoints while rejecting an exact duplicate extension', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const existing = contactRow({
      contactPointType: 'PHONE',
      displayValue: '+420777123456',
      normalizedValue: '+420777123456',
      phoneCountryCode: 'CZ',
      phoneExtension: '101',
    });
    const created = contactRow({
      ...existing,
      contactPointId: '30000000-0000-4000-8000-000000000002',
      phoneExtension: '102',
      preferred: false,
    });
    const command = (extension: string): Parameters<typeof addRecord>[2] => ({
      acceptedByActionInvocationId: actionInvocationId,
      acceptedByPrincipalId: principalId,
      contactPoint: {
        extension,
        preferred: false,
        type: 'PHONE',
        value: '+420777123456',
      },
      partyRef: {
        moduleId: 'party.registry',
        resourceId: partyId,
        resourceType: 'party.registry.party',
        tenantId,
      },
      privacyClassification: 'BUSINESS_SENSITIVE',
      provenance: {
        authoritative: false,
        method: 'MANUAL_CONFIRMATION',
        source: 'USER_ASSERTION',
      },
      validFrom: '2026-01-01T00:00:00.000Z',
    });
    const newHarness = transactionHarness([[{ partyId }], [existing], []], [[created]]);
    const result = yield* addContactPointRecord(newHarness.transaction, scope, command('102'));
    expect(newHarness.insertValues.length).toBe(1);
    expect(result.value.type === 'PHONE' && result.value.extension).toBe('102');
    const duplicateHarness = transactionHarness([[{ partyId }], [existing]]);
    const duplicate = yield* Effect.flip(addContactPointRecord(duplicateHarness.transaction, scope, command('101')));
    expect(Predicate.isTagged(duplicate, 'PartyContactPointAlreadyExists')).toBe(true);
    expect(duplicateHarness.insertValues.length).toBe(0);
  }).pipe(withStandInDatabaseClock),
);
it.effect('whole ADDRESS end preserves an earlier purpose end and its independent accepted evidence', () =>
  Effect.gen(function* contactPointScenario() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const address = addressRow();
    const earlierEndAudit = {
      endEvidenceRefs: ['evidence:delivery-contract-ended'],
      endProvenanceMethod: 'DOCUMENT_REVIEW',
      endProvenanceSource: 'EXTERNAL_EVIDENCE',
      endReason: 'Independent delivery contract end',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-01-02T00:00:00.000Z'),
    };
    const earlierPurpose = purposeRow({
      ...earlierEndAudit,
      validTo: instantAsDate('2090-01-01T00:00:00.000Z'),
    });
    const openPurpose = purposeRow({
      contactPointPurposeId: '60000000-0000-4000-8000-000000000002',
      purposeKey: 'CORRESPONDENCE',
    });
    const wholeEndAudit = {
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      revision: 2,
      validTo: instantAsDate('2099-01-01T00:00:00.000Z'),
    };
    const harness = transactionHarness([
      [address],
      [{ partyId }],
      [address],
      [earlierPurpose, openPurpose],
      [addressRow(wholeEndAudit)],
      [earlierPurpose, purposeRow({ ...openPurpose, ...wholeEndAudit })],
    ]);
    const result = yield* endContactPointRecord(
      harness.transaction,
      scope,
      wholeEndCommand('2099-01-01T00:00:00.000Z'),
    );
    expect(harness.updateSets.length, 'only the address and still-open purpose are changed').toBe(2);
    expect(harness.updateSets[1]?.['revision']).toBe(2);
    if (result.contactPoint.value.type === 'ADDRESS') {
      const [preserved] = result.contactPoint.value.purposes;
      expect(
        preserved?.validTo === null || preserved?.validTo === undefined
          ? preserved?.validTo
          : DateTime.formatIso(preserved.validTo),
      ).toBe('2090-01-01T00:00:00.000Z');
      expect(preserved?.end?.reason).toBe('Independent delivery contract end');
      expect(preserved?.end?.provenance.evidenceReferences).toEqual(['evidence:delivery-contract-ended']);
    } else {
      expect.unreachable('Expected ADDRESS result');
    }
  }).pipe(withStandInDatabaseClock),
);

const scheduledPostalEndEvidence = {
  endEvidenceRefs: ['evidence:postal-exclusive-end'],
  endProvenanceMethod: 'MANUAL_CONFIRMATION',
  endProvenanceSource: 'USER_ASSERTION',
  endReason: 'Scheduled postal assertion End',
  endedByActionInvocationId: actionInvocationId,
  endedByPrincipalId: principalId,
  endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
};

it.effect('projects a scheduled whole ADDRESS End as Current strictly before its exact exclusive boundary', () =>
  Effect.gen(function* exactWholeAddressBoundary() {
    const end = '2026-09-04T12:00:00.000Z';
    const boundary = DateTime.toEpochMillis(DateTime.makeUnsafe(end));
    const address = contactRow({
      ...scheduledPostalEndEvidence,
      addressLine1: '1 Boundary Street',
      city: 'Prague',
      contactPointType: 'ADDRESS',
      countryCode: 'CZ',
      postalCode: '11000',
      revision: 2,
      validTo: instantAsDate(end),
    });
    const purpose = purposeRow({ ...scheduledPostalEndEvidence, revision: 2, validTo: instantAsDate(end) });
    for (const [offset, expected] of [
      [-1, true],
      [0, false],
      [1, false],
    ] as const) {
      yield* TestClock.setTime(boundary + offset);
      const harness = transactionHarness([[address], [purpose]]);
      const projected = yield* findPartyContactPointRecord(harness.transaction, scope, contactPointId, directAliases);
      const detail = Option.getOrThrow(projected);
      expect(detail.current).toBe(expected);
      expect(detail.revision).toBe(2);
      expect(detail.validTo === null ? null : DateTime.formatIso(detail.validTo)).toBe(end);
      expect(detail.value.type).toBe('ADDRESS');
      if (detail.value.type === 'ADDRESS') {
        expect(detail.value.purposes[0]?.current).toBe(expected);
        expect(detail.value.purposes[0]?.revision).toBe(2);
      }
      expect(harness.updateSets).toEqual([]);
      expect(harness.insertValues).toEqual([]);
    }
  }).pipe(withStandInDatabaseClock),
);

for (const field of ['privacyClassification', 'provenanceMethod', 'provenanceSource', 'state'] as const) {
  it.effect(`rejects an unknown persisted Contact Point ${field} through its owning schema`, () =>
    Effect.gen(function* invalidPersistedVocabulary() {
      const harness = transactionHarness([[contactRow({ [field]: 'UNRECOGNIZED' })], []]);
      const error = yield* Effect.flip(
        findPartyContactPointRecord(harness.transaction, scope, contactPointId, directAliases),
      );
      expect(error).toBeInstanceOf(PartyContactPointPersistenceUnavailable);
      expect(harness.updateSets).toEqual([]);
      expect(harness.insertValues).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
}

it.effect('projects an open-ended ADDRESS as non-Current at the exact End of its final owner purpose', () =>
  Effect.gen(function* exactFinalAddressPurposeBoundary() {
    const end = '2026-09-04T12:00:00.000Z';
    const boundary = DateTime.toEpochMillis(DateTime.makeUnsafe(end));
    const address = contactRow({
      addressLine1: '1 Purpose Boundary Street',
      city: 'Prague',
      contactPointType: 'ADDRESS',
      countryCode: 'CZ',
      postalCode: '11000',
      validTo: null,
    });
    const purpose = purposeRow({ ...scheduledPostalEndEvidence, revision: 2, validTo: instantAsDate(end) });
    for (const [offset, expected] of [
      [-1, true],
      [0, false],
      [1, false],
    ] as const) {
      yield* TestClock.setTime(boundary + offset);
      const harness = transactionHarness([[address], [purpose]]);
      const projected = yield* findPartyContactPointRecord(harness.transaction, scope, contactPointId, directAliases);
      const detail = Option.getOrThrow(projected);
      expect(detail.current).toBe(expected);
      expect(detail.validTo).toBe(null);
      expect(detail.value.type).toBe('ADDRESS');
      if (detail.value.type === 'ADDRESS') {
        expect(detail.value.purposes[0]?.current).toBe(expected);
        const purposeEnd = detail.value.purposes[0]?.validTo;
        expect(purposeEnd === null || purposeEnd === undefined ? null : DateTime.formatIso(purposeEnd)).toBe(end);
      }
      expect(harness.updateSets).toEqual([]);
      expect(harness.insertValues).toEqual([]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('stores a declared REGISTERED address without invented registry context or verification', () =>
  Effect.gen(function* declaredRegisteredAddress() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const address = addressRow();
    const purpose = purposeRow({ purposeKey: 'REGISTERED' });
    const harness = transactionHarness([[{ partyId }], [], [], [purpose]], [[address]]);
    const result = yield* addContactPointRecord(harness.transaction, scope, {
      acceptedByActionInvocationId: actionInvocationId,
      acceptedByPrincipalId: principalId,
      contactPoint: {
        address: { addressLine1: 'Na Prikope 1', city: 'Praha', countryCode: 'CZ' },
        purposes: [{ preferred: true, purpose: 'REGISTERED' }],
        type: 'ADDRESS',
      },
      partyRef: { moduleId: 'party.registry', resourceId: partyId, resourceType: 'party.registry.party', tenantId },
      privacyClassification: 'PUBLIC',
      provenance: { authoritative: false, method: 'DECLARED_BY_PARTY', source: 'PARTY_DECLARATION' },
      validFrom: '2026-01-01T00:00:00.000Z',
    });
    expect(harness.insertValues[0]?.['acceptedByPrincipalId']).toBe(principalId);
    expect(harness.insertValues[0]?.['verificationState']).toBe(undefined);
    expect(harness.insertValues[1]?.['registryContext']).toBe('GENERAL');
    expect(harness.insertValues[1]?.['jurisdiction']).toBe('ZZ');
    expect(harness.insertValues[1]?.['evidenceReference']).toBe(null);
    expect(harness.insertValues[1]?.['provenanceAuthoritative']).toBe(false);
    expect(result).not.toHaveProperty('verification');
    expect(result.value.type).toBe('ADDRESS');
    if (result.value.type === 'ADDRESS') {
      expect(result.value.purposes[0]?.purpose).toBe('REGISTERED');
      expect(result.value.purposes[0]).not.toHaveProperty('registryContext');
      expect(result.value.purposes[0]).not.toHaveProperty('verification');
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('ends a declared REGISTERED purpose without inventing a registry context', () =>
  Effect.gen(function* endDeclaredRegisteredPurpose() {
    yield* DateTime.makeUnsafe('2026-09-03T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const effectiveEnd = '2099-01-01T00:00:00.000Z';
    const address = addressRow();
    const purpose = purposeRow({ purposeKey: 'REGISTERED' });
    const endEvidence = {
      endEvidenceRefs: ['evidence:contact-end:1'],
      endProvenanceMethod: 'MANUAL_CONFIRMATION',
      endProvenanceSource: 'USER_ASSERTION',
      endReason: 'Party retired this mailbox',
      endedByActionInvocationId: actionInvocationId,
      endedByPrincipalId: principalId,
      endedRecordedAt: instantAsDate('2026-09-03T12:00:00.000Z'),
      revision: 2,
      validTo: instantAsDate(effectiveEnd),
    };
    const harness = transactionHarness([
      [address],
      [{ partyId }],
      [address],
      [purpose],
      [{ ...address, ...endEvidence }],
      [{ ...purpose, ...endEvidence }],
    ]);
    const result = yield* endContactPointRecord(harness.transaction, scope, {
      ...wholeEndCommand(effectiveEnd),
      target: { target: { purpose: 'REGISTERED' }, type: 'ADDRESS_PURPOSE' },
    });
    expect(result.changed).toBe(true);
    expect(result.contactPoint.current).toBe(true);
    expect(result.contactPoint.value.type).toBe('ADDRESS');
    if (result.contactPoint.value.type === 'ADDRESS') {
      expect(result.contactPoint.value.purposes[0]?.end?.reason).toBe('Party retired this mailbox');
      expect(result.contactPoint.value.purposes[0]).not.toHaveProperty('registryContext');
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('lists every contact of a Party with one purpose read and one alias resolution', () =>
  Effect.gen(function* listInOnePass() {
    yield* DateTime.makeUnsafe('2026-06-01T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const storedAddress = (id: string) =>
      contactRow({
        addressLine1: 'Main 1',
        city: 'Praha',
        contactPointId: id,
        contactPointType: 'ADDRESS',
        countryCode: 'CZ',
        displayValue: null,
        normalizationVersion: null,
        normalizedValue: null,
        preferred: false,
      });
    const first = '30000000-0000-4000-8000-000000000011';
    const second = '30000000-0000-4000-8000-000000000012';
    const harness = transactionHarness([
      [],
      [{ partyId }],
      [contactRow(), storedAddress(first), storedAddress(second)],
      [
        purposeRow({ contactPointId: second, purposeKey: 'BILLING' }),
        purposeRow({ contactPointId: first, purposeKey: 'DELIVERY' }),
      ],
    ]);

    const contacts = yield* listPartyContactPointRecords(harness.transaction, scope, {
      includeHistorical: true,
      partyId,
    });

    expect(
      contacts.map(({ contactPointRef, value }) => [
        contactPointRef.resourceId,
        value.type === 'ADDRESS' ? value.purposes.map(({ purpose }) => purpose) : [],
      ]),
    ).toEqual([
      [contactPointId, []],
      [first, ['DELIVERY']],
      [second, ['BILLING']],
    ]);
    // Alias, Party, contacts and purposes: independent of how many contacts the Party has.
    expect(harness.selectWheres).toHaveLength(4);
  }).pipe(withStandInDatabaseClock),
);
