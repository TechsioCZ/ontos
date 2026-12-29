import { addTestGatewayScopeGrantCleanup } from '@app/core-runtime/testing/gateway-scope-grant';
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { NodeCrypto } from '@effect/platform-node';
import { assert, expect, it } from 'effect-rstest';

import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { purgeFixtureRows } from '../../../../packages/core-runtime/tests/support/fixture-cleanup.ts';
import { RuleKeySchema } from '../../shared/domain/matching-contracts.ts';
import {
  counterparties,
  counterpartyAdminReadModels,
  counterpartyRoleAdminReadModels,
  counterpartyRolePeriods,
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyAliases,
  partyContactPointPurposes,
  partyContactPoints,
  partyCorrections,
  partyFactAssertions,
  partyMatchDecisions,
  partyMerges,
  partyOfficialIdentifiers,
  partyRelations,
  partyRelationships,
} from '../../src/db/schema.ts';
import type { PartyTransaction } from '../../src/db/types.ts';
import {
  establishPartyGatewayScope,
  hasPostgreSqlCode,
  openBoundaryDatabases,
  openPartyBoundaryClients,
  registerPartyGatewayScope,
} from '../support/database-boundary.ts';

const tenantA = 'a1000000-0000-4000-8000-000000000001';
const tenantB = 'a1000000-0000-4000-8000-000000000002';
const legalEntityA = 'a2000000-0000-4000-8000-000000000001';
const legalEntityB = 'a2000000-0000-4000-8000-000000000002';
const partyOrganizationA = 'a3000000-0000-4000-8000-000000000001';
const partyOrganizationA2 = 'a3000000-0000-4000-8000-000000000002';
const partyPersonA = 'a3000000-0000-4000-8000-000000000003';
const partyOrganizationB = 'a3000000-0000-4000-8000-000000000004';
const identifierA = 'a4000000-0000-4000-8000-000000000001';
const identifierA2 = 'a4000000-0000-4000-8000-000000000002';
const identifierB = 'a4000000-0000-4000-8000-000000000003';
const emailA = 'a6000000-0000-4000-8000-000000000001';
const emailA2 = 'a6000000-0000-4000-8000-000000000002';
const addressA = 'a6000000-0000-4000-8000-000000000003';
const addressA2 = 'a6000000-0000-4000-8000-000000000004';
const addressB = 'a6000000-0000-4000-8000-000000000005';
const counterpartyA = 'a7000000-0000-4000-8000-000000000001';
const counterpartyB = 'a7000000-0000-4000-8000-000000000002';
const relationshipA = 'a8000000-0000-4000-8000-000000000001';
const caseA = 'a9000000-0000-4000-8000-000000000001';
const actionA = 'aa000000-0000-4000-8000-000000000001';
const principalA = 'ab000000-0000-4000-8000-000000000001';
const fixtureTenants = [tenantA, tenantB] as const;

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('enforces Party owner invariants, tenant isolation, and independent fact lifecycles', () =>
    Effect.gen(function* testEffect1() {
      const clients = yield* openPartyBoundaryClients({ runtimeMaxConnections: 1 });
      const { admin, runtime } = yield* openBoundaryDatabases(
        (client) => makeTestDatabaseFromClient(client, partyRelations),
        clients,
      );
      const tenantScopes = {
        [tenantA]: yield* registerPartyGatewayScope(clients, { tenantId: tenantA }),
        [tenantB]: yield* registerPartyGatewayScope(clients, { tenantId: tenantB }),
      };
      const legalEntityScopeA = yield* registerPartyGatewayScope(clients, {
        legalEntityId: legalEntityA,
        tenantId: tenantA,
      });
      yield* addTestGatewayScopeGrantCleanup(clients.admin, fixtureTenants);

      const cleanup = () =>
        purgeFixtureRows(
          [
            partyCorrections,
            partyAliases,
            partyMerges,
            partyMatchDecisions,
            duplicateCandidateCaseParties,
            duplicateCandidateCases,
            counterpartyRoleAdminReadModels,
            counterpartyAdminReadModels,
            counterpartyRolePeriods,
            counterparties,
            partyRelationships,
            partyContactPointPurposes,
            partyContactPoints,
            partyOfficialIdentifiers,
            partyFactAssertions,
            parties,
          ].map((table) => admin.delete(table).where(inArray(table.tenantId, fixtureTenants))),
        );

      const withTenant = <Value, Failure>(
        tenantId: (typeof fixtureTenants)[number],
        operation: (transaction: PartyTransaction) => Effect.Effect<Value, Failure>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* transactionTestBody() {
            yield* establishPartyGatewayScope(transaction, tenantScopes[tenantId]);
            return yield* operation(transaction);
          }),
        );

      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
      const runtimeRole = yield* runtime.execute<{
        rolbypassrls: boolean;
        rolname: string;
        rolsuper: boolean;
      }>(sql`select rolbypassrls, rolname, rolsuper from pg_roles where rolname = current_user`, 'objects');
      expect(runtimeRole).toEqual([{ rolbypassrls: false, rolname: 'party_registry_runtime', rolsuper: false }]);
      yield* cleanup();
      yield* admin.insert(parties).values([
        {
          currentDisplayName: 'Organization A',
          currentType: 'ORGANIZATION',
          partyId: partyOrganizationA,
          tenantId: tenantA,
        },
        {
          currentDisplayName: 'Organization A2',
          currentType: 'ORGANIZATION',
          partyId: partyOrganizationA2,
          tenantId: tenantA,
        },
        {
          currentDisplayName: 'Person A',
          currentType: 'PERSON',
          partyId: partyPersonA,
          tenantId: tenantA,
        },
        {
          currentType: 'ORGANIZATION',
          partyId: partyOrganizationB,
          tenantId: tenantB,
        },
      ]);
      const [unnamedParty] = yield* admin
        .select({ displayName: parties.currentDisplayName })
        .from(parties)
        .where(eq(parties.partyId, partyOrganizationB));
      expect(unnamedParty?.displayName).toBe(null);
      expect(yield* runtime.select().from(parties)).toEqual([]);
      expect(
        yield* withTenant(tenantA, (transaction) =>
          transaction.select({ partyId: parties.partyId }).from(parties).orderBy(parties.partyId),
        ),
      ).toEqual([{ partyId: partyOrganizationA }, { partyId: partyOrganizationA2 }, { partyId: partyPersonA }]);
      const identifierValues = (tenantId: string, partyId: string, identifierId: string) => ({
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        identifierTypeKey: 'ICO',
        namespace: 'CZ:ICO',
        normalizedValue: '00123456',
        officialIdentifierId: identifierId,
        partyId,
        policyVersion: 'party.identifier.v1',
        provenanceMethod: 'AUTHORITATIVE_LOOKUP',
        provenanceSource: 'ARES',
        tenantId,
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
      });
      const externalEvidence = {
        authorityPolicyKey: 'party_registry.ares_enrichment' as const,
        authorityPolicyVersion: '1' as const,
        cacheAgeSeconds: 0,
        decidedAt: '2026-01-02T00:00:00.000Z',
        evidenceRef: 'ares:evidence:fixture',
        fact: 'ICO' as const,
        observedAt: '2026-01-01T12:00:00.000Z',
        outcome: 'APPLY_ENRICHMENT' as const,
        provider: 'ares' as const,
        providerChangedOn: null,
        providerRecordRef: null,
        queryIco: '00123456',
        reasonCode: 'selected_missing_fact_confirmed',
        servedAt: '2026-01-01T12:00:00.000Z',
      };
      yield* admin.insert(partyOfficialIdentifiers).values([
        {
          ...identifierValues(tenantA, partyOrganizationA, identifierA),
          externalEvidence: sql`${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(externalEvidence)}::jsonb`,
        },
        identifierValues(tenantA, partyOrganizationA2, identifierA2),
        identifierValues(tenantB, partyOrganizationB, identifierB),
      ]);
      const [persistedExternalEvidence] = yield* admin
        .select({
          externalEvidence: partyOfficialIdentifiers.externalEvidence,
          validFrom: partyOfficialIdentifiers.validFrom,
        })
        .from(partyOfficialIdentifiers)
        .where(eq(partyOfficialIdentifiers.officialIdentifierId, identifierA));
      expect(persistedExternalEvidence?.externalEvidence).toEqual(externalEvidence);
      expect(persistedExternalEvidence?.validFrom.toISOString()).not.toBe(externalEvidence.observedAt);
      expect(
        hasPostgreSqlCode('23514')(
          yield* Effect.flip(
            admin
              .update(partyOfficialIdentifiers)
              .set({
                externalEvidence: sql`${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ ...externalEvidence, rawPayload: { forbidden: true } })}::jsonb`,
              })
              .where(eq(partyOfficialIdentifiers.officialIdentifierId, identifierA)),
          ),
        ),
      ).toBe(true);
      expect(
        hasPostgreSqlCode('23514')(
          yield* Effect.flip(
            admin
              .update(partyOfficialIdentifiers)
              .set({
                externalEvidence: sql`${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ ...externalEvidence, provider: null })}::jsonb`,
              })
              .where(eq(partyOfficialIdentifiers.officialIdentifierId, identifierA)),
          ),
        ),
      ).toBe(true);
      const contactEvidence = {
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        evidenceReference: 'evidence:original-contact:1',
        policyVersion: 'party.contact.v1',
        privacyClassification: 'PERSONAL',
        provenanceMethod: 'DECLARED',
        provenanceSource: 'USER',
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
      } as const;
      yield* admin.insert(partyContactPoints).values([
        {
          ...contactEvidence,
          contactPointId: emailA,
          contactPointType: 'EMAIL',
          displayValue: 'Shared@Example.test',
          normalizationVersion: 'email.v1',
          normalizedValue: 'shared@example.test',
          partyId: partyOrganizationA,
          tenantId: tenantA,
        },
        {
          ...contactEvidence,
          contactPointId: emailA2,
          contactPointType: 'EMAIL',
          displayValue: 'shared@example.test',
          normalizationVersion: 'email.v1',
          normalizedValue: 'shared@example.test',
          partyId: partyOrganizationA2,
          tenantId: tenantA,
        },
        {
          ...contactEvidence,
          addressLine1: 'Main 1',
          city: 'Prague',
          contactPointId: addressA,
          contactPointType: 'ADDRESS',
          countryCode: 'CZ',
          partyId: partyOrganizationA,
          postalCode: '11000',
          tenantId: tenantA,
        },
        {
          ...contactEvidence,
          addressLine1: 'Other 2',
          city: 'Prague',
          contactPointId: addressA2,
          contactPointType: 'ADDRESS',
          countryCode: 'CZ',
          partyId: partyOrganizationA,
          postalCode: '12000',
          tenantId: tenantA,
        },
        {
          ...contactEvidence,
          addressLine1: 'Independent 3',
          city: 'Prague',
          contactPointId: addressB,
          contactPointType: 'ADDRESS',
          countryCode: 'CZ',
          partyId: partyOrganizationB,
          postalCode: '13000',
          tenantId: tenantB,
        },
      ]);
      const purposeEvidence = {
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        partyId: partyOrganizationA,
        policyVersion: 'party.contact-purpose.v1',
        preferred: true,
        provenanceMethod: 'DECLARED',
        provenanceSource: 'USER',
        tenantId: tenantA,
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
      } as const;
      yield* admin.insert(partyContactPointPurposes).values([
        { ...purposeEvidence, contactPointId: addressA, purposeKey: 'BILLING' },
        {
          ...purposeEvidence,
          contactPointId: addressA,
          purposeKey: 'DELIVERY',
        },
      ]);
      expect(
        hasPostgreSqlCode('23505')(
          yield* Effect.flip(
            admin.insert(partyContactPointPurposes).values({
              ...purposeEvidence,
              contactPointId: addressA2,
              purposeKey: 'BILLING',
            }),
          ),
        ),
      ).toBe(true);
      const registeredPurposes = yield* admin
        .insert(partyContactPointPurposes)
        .values([
          { ...purposeEvidence, contactPointId: addressA, purposeKey: 'REGISTERED' },
          {
            ...purposeEvidence,
            contactPointId: addressA2,
            purposeKey: 'REGISTERED',
            registryContext: 'ARES',
            jurisdiction: 'CZ',
            provenanceAuthoritative: true,
            provenanceSource: 'EXTERNAL_EVIDENCE',
            provenanceMethod: 'PROVIDER_OBSERVATION',
            evidenceReference: 'ares:registered-address:1',
          },
        ])
        .returning();
      expect(registeredPurposes.map((purpose) => [purpose.registryContext, purpose.jurisdiction])).toEqual([
        ['GENERAL', 'ZZ'],
        ['ARES', 'CZ'],
      ]);
      expect(registeredPurposes[0]?.provenanceAuthoritative).toBe(false);
      expect(registeredPurposes[0]?.evidenceReference).toBe(null);
      expect(registeredPurposes[0]?.acceptedByPrincipalId).toBe(principalA);
      for (const scope of [
        { registryContext: 'GENERAL', jurisdiction: 'ZZ' },
        { registryContext: 'ARES', jurisdiction: 'CZ' },
      ]) {
        expect(
          hasPostgreSqlCode('23505')(
            yield* Effect.flip(
              admin.insert(partyContactPointPurposes).values({
                ...purposeEvidence,
                ...scope,
                contactPointId: addressA2,
                preferred: false,
                purposeKey: 'REGISTERED',
              }),
            ),
          ),
        ).toBe(true);
      }
      for (const scope of [
        { registryContext: 'GENERAL', jurisdiction: 'CZ', purposeKey: 'REGISTERED' },
        { registryContext: 'ARES', jurisdiction: 'ZZ', purposeKey: 'REGISTERED' },
        { registryContext: 'ARES', jurisdiction: 'SK', purposeKey: 'REGISTERED' },
        { registryContext: 'OTHER', jurisdiction: 'CZ', purposeKey: 'REGISTERED' },
        { registryContext: 'ARES', jurisdiction: 'CZ', purposeKey: 'CORRESPONDENCE' },
      ]) {
        expect(
          hasPostgreSqlCode('23514')(
            yield* Effect.flip(
              admin.insert(partyContactPointPurposes).values({
                ...purposeEvidence,
                ...scope,
                contactPointId: addressA2,
                preferred: false,
              }),
            ),
          ),
        ).toBe(true);
      }
      const otherTenantPurposes = yield* admin
        .insert(partyContactPointPurposes)
        .values({
          ...purposeEvidence,
          contactPointId: addressB,
          partyId: partyOrganizationB,
          purposeKey: 'DELIVERY',
          tenantId: tenantB,
        })
        .returning();
      // End evidence is stamped by the database clock: the CHECKs compare it with database-defaulted recorded_at.
      const contactEndRecordedAt = sql<Date>`clock_timestamp()`;
      const futureContactEnd = DateTime.toDateUtc(DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'));
      yield* admin
        .update(partyContactPoints)
        .set({
          additionalEvidenceRefs: ['evidence:additional-contact:1'],
          endEvidenceRefs: [],
          endProvenanceMethod: 'MANUAL_CONFIRMATION',
          endProvenanceSource: 'USER_ASSERTION',
          endReason: 'Future email retirement scheduled',
          endedByActionInvocationId: 'aa000000-0000-4000-8000-000000000005',
          endedByPrincipalId: principalA,
          endedRecordedAt: contactEndRecordedAt,
          validTo: futureContactEnd,
        })
        .where(eq(partyContactPoints.contactPointId, emailA2));
      yield* admin
        .update(partyContactPointPurposes)
        .set({
          endEvidenceRefs: ['evidence:delivery-purpose-end:1'],
          endProvenanceMethod: 'DOCUMENT_REVIEW',
          endProvenanceSource: 'EXTERNAL_EVIDENCE',
          endReason: 'Future delivery purpose retirement scheduled',
          endedByActionInvocationId: 'aa000000-0000-4000-8000-000000000006',
          endedByPrincipalId: principalA,
          endedRecordedAt: contactEndRecordedAt,
          validTo: futureContactEnd,
        })
        .where(
          and(
            eq(partyContactPointPurposes.tenantId, tenantA),
            eq(partyContactPointPurposes.contactPointId, addressA),
            eq(partyContactPointPurposes.purposeKey, 'DELIVERY'),
          ),
        );
      expect(
        yield* admin
          .select()
          .from(partyContactPointPurposes)
          .where(eq(partyContactPointPurposes.contactPointId, addressB)),
      ).toEqual(otherTenantPurposes);
      const [scheduledContactEnd] = yield* admin
        .select()
        .from(partyContactPoints)
        .where(eq(partyContactPoints.contactPointId, emailA2));
      assert.ok(scheduledContactEnd);
      expect(scheduledContactEnd.isCurrent).toBe(true);
      expect(scheduledContactEnd.endReason).toBe('Future email retirement scheduled');
      expect(scheduledContactEnd.evidenceReference).toBe('evidence:original-contact:1');
      expect(scheduledContactEnd.additionalEvidenceRefs).toEqual(['evidence:additional-contact:1']);
      expect(scheduledContactEnd.endEvidenceRefs).toEqual([]);
      const [scheduledPurposeEnd] = yield* admin
        .select()
        .from(partyContactPointPurposes)
        .where(
          and(
            eq(partyContactPointPurposes.tenantId, tenantA),
            eq(partyContactPointPurposes.contactPointId, addressA),
            eq(partyContactPointPurposes.purposeKey, 'DELIVERY'),
          ),
        );
      expect(scheduledPurposeEnd?.isCurrent).toBe(true);
      expect(scheduledPurposeEnd?.endProvenanceSource).toBe('EXTERNAL_EVIDENCE');
      expect(scheduledPurposeEnd?.endEvidenceRefs).toEqual(['evidence:delivery-purpose-end:1']);
      expect(
        hasPostgreSqlCode('23514')(
          yield* Effect.flip(
            admin
              .update(partyContactPointPurposes)
              .set({ validTo: futureContactEnd })
              .where(
                and(
                  eq(partyContactPointPurposes.tenantId, tenantA),
                  eq(partyContactPointPurposes.contactPointId, addressA),
                  eq(partyContactPointPurposes.purposeKey, 'BILLING'),
                ),
              ),
          ),
        ),
      ).toBe(true);
      yield* admin.insert(partyRelationships).values({
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        fromPartyId: partyPersonA,
        policyVersion: 'party.relationship.v1',
        provenanceMethod: 'DECLARED',
        provenanceSource: 'USER',
        relationshipId: relationshipA,
        relationshipType: 'CONTACT_PERSON_OF',
        tenantId: tenantA,
        toPartyId: partyOrganizationA,
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
        validTo: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-31T00:00:00.000Z')),
      });
      expect(
        hasPostgreSqlCode('23P01')(
          yield* Effect.flip(
            admin.insert(partyRelationships).values({
              acceptedByActionInvocationId: actionA,
              acceptedByPrincipalId: principalA,
              fromPartyId: partyPersonA,
              policyVersion: 'party.relationship.v1',
              provenanceMethod: 'DECLARED',
              provenanceSource: 'USER',
              relationshipType: 'CONTACT_PERSON_OF',
              tenantId: tenantA,
              toPartyId: partyOrganizationA,
              validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-06-01T00:00:00.000Z')),
            }),
          ),
        ),
      ).toBe(true);
      yield* admin.insert(partyRelationships).values({
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        fromPartyId: partyPersonA,
        policyVersion: 'party.relationship.v1',
        provenanceMethod: 'DECLARED',
        provenanceSource: 'USER',
        relationshipType: 'CONTACT_PERSON_OF',
        tenantId: tenantA,
        toPartyId: partyOrganizationA,
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-31T00:00:00.000Z')),
      });
      const effectiveRelationshipCount = (effectiveAt: Date) =>
        Effect.gen(function* testEffect3() {
          const relationships = yield* admin
            .select()
            .from(partyRelationships)
            .where(
              and(
                eq(partyRelationships.fromPartyId, partyPersonA),
                eq(partyRelationships.toPartyId, partyOrganizationA),
                eq(partyRelationships.assertionState, 'ACTIVE'),
                lte(partyRelationships.validFrom, effectiveAt),
                or(isNull(partyRelationships.validTo), gt(partyRelationships.validTo, effectiveAt)),
              ),
            );
          return relationships.length;
        });
      expect(
        yield* DateTime.makeUnsafe('2026-06-01T00:00:00.000Z').pipe(DateTime.toDateUtc, effectiveRelationshipCount),
      ).toBe(1);
      expect(
        yield* DateTime.makeUnsafe('2027-01-01T00:00:00.000Z').pipe(DateTime.toDateUtc, effectiveRelationshipCount),
      ).toBe(1);
      const [unknownStart] = yield* admin
        .insert(partyRelationships)
        .values({
          acceptedByActionInvocationId: actionA,
          acceptedByPrincipalId: principalA,
          fromPartyId: partyPersonA,
          policyVersion: 'party.relationship.v1',
          provenanceMethod: 'DOCUMENT_REVIEW',
          provenanceSource: 'USER',
          relationshipType: 'CONTACT_PERSON_OF',
          tenantId: tenantA,
          toPartyId: partyOrganizationA2,
          validTo: DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00.000Z')),
        })
        .returning();
      assert.isOk(unknownStart);

      yield* admin
        .update(partyRelationships)
        .set({
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2028-01-01T00:00:00.000Z')),
        })
        .where(eq(partyRelationships.relationshipId, unknownStart.relationshipId));
      expect(
        hasPostgreSqlCode('23514')(
          yield* Effect.flip(
            admin.insert(partyRelationships).values({
              acceptedByActionInvocationId: actionA,
              acceptedByPrincipalId: principalA,
              fromPartyId: partyOrganizationA2,
              policyVersion: 'party.relationship.v1',
              provenanceMethod: 'DECLARED',
              provenanceSource: 'USER',
              relationshipType: 'CONTACT_PERSON_OF',
              tenantId: tenantA,
              toPartyId: partyOrganizationA,
              validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00.000Z')),
              validTo: DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00.000Z')),
            }),
          ),
        ),
      ).toBe(true);
      yield* admin.insert(counterparties).values({
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        counterpartyId: counterpartyA,
        creationReason: 'Signed commercial agreement',
        evidenceRefs: ['evidence:agreement:1'],
        legalEntityId: legalEntityA,
        partyId: partyOrganizationA,
        policyVersion: 'party.counterparty.v1',
        provenanceMethod: 'CONTRACT',
        provenanceSource: 'COMMERCE',
        sourceRecordRefs: ['commerce:agreement:1'],
        tenantId: tenantA,
      });
      expect(
        hasPostgreSqlCode('23505')(
          yield* Effect.flip(
            admin.insert(counterparties).values({
              acceptedByActionInvocationId: actionA,
              acceptedByPrincipalId: principalA,
              creationReason: 'Signed commercial agreement',
              evidenceRefs: ['evidence:agreement:1'],
              legalEntityId: legalEntityA,
              partyId: partyOrganizationA,
              policyVersion: 'party.counterparty.v1',
              provenanceMethod: 'CONTRACT',
              provenanceSource: 'COMMERCE',
              sourceRecordRefs: ['commerce:agreement:1'],
              tenantId: tenantA,
            }),
          ),
        ),
      ).toBe(true);
      yield* admin.insert(counterparties).values({
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        counterpartyId: counterpartyB,
        creationReason: 'Independent tenant agreement',
        evidenceRefs: ['evidence:other-tenant:1'],
        legalEntityId: legalEntityB,
        partyId: partyOrganizationB,
        policyVersion: 'party.counterparty.v1',
        provenanceMethod: 'CONTRACT',
        provenanceSource: 'COMMERCE',
        sourceRecordRefs: ['commerce:other-tenant:1'],
        tenantId: tenantB,
      });
      const otherTenantRoles = yield* admin
        .insert(counterpartyRolePeriods)
        .values({
          acceptedByActionInvocationId: actionA,
          acceptedByPrincipalId: principalA,
          addEvidenceRefs: ['evidence:other-tenant-customer:1'],
          addReason: 'Independent customer agreement began',
          counterpartyId: counterpartyB,
          legalEntityId: legalEntityB,
          policyVersion: 'party.counterparty-role.v1',
          provenanceMethod: 'CONTRACT',
          provenanceSource: 'COMMERCE',
          roleType: 'CUSTOMER',
          tenantId: tenantB,
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
        })
        .returning();
      yield* admin.insert(counterpartyRolePeriods).values([
        {
          acceptedByActionInvocationId: actionA,
          acceptedByPrincipalId: principalA,
          addEvidenceRefs: ['evidence:customer-role:1'],
          addReason: 'Customer agreement began',
          counterpartyId: counterpartyA,
          legalEntityId: legalEntityA,
          policyVersion: 'party.counterparty-role.v1',
          provenanceMethod: 'CONTRACT',
          provenanceSource: 'COMMERCE',
          roleType: 'CUSTOMER',
          tenantId: tenantA,
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
        },
        {
          acceptedByActionInvocationId: actionA,
          acceptedByPrincipalId: principalA,
          addEvidenceRefs: ['evidence:supplier-role:1'],
          addReason: 'Supplier agreement began',
          counterpartyId: counterpartyA,
          legalEntityId: legalEntityA,
          policyVersion: 'party.counterparty-role.v1',
          provenanceMethod: 'CONTRACT',
          provenanceSource: 'COMMERCE',
          roleType: 'SUPPLIER',
          tenantId: tenantA,
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
        },
      ]);
      yield* admin
        .update(counterpartyRolePeriods)
        .set({
          endEvidenceRefs: ['evidence:customer-role-end:1'],
          endProvenanceMethod: 'CONTRACT_TERMINATION',
          endProvenanceSource: 'COMMERCE',
          endReason: 'Customer agreement ended',
          endedByActionInvocationId: 'aa000000-0000-4000-8000-000000000003',
          endedByPrincipalId: principalA,
          endedRecordedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-06-30T00:00:00.000Z')),
          isCurrent: false,
          state: 'ENDED',
          validTo: DateTime.toDateUtc(DateTime.makeUnsafe('2026-06-30T00:00:00.000Z')),
        })
        .where(
          and(
            eq(counterpartyRolePeriods.tenantId, tenantA),
            eq(counterpartyRolePeriods.counterpartyId, counterpartyA),
            eq(counterpartyRolePeriods.roleType, 'CUSTOMER'),
          ),
        );
      expect(
        yield* admin
          .select()
          .from(counterpartyRolePeriods)
          .where(eq(counterpartyRolePeriods.counterpartyId, counterpartyB)),
      ).toEqual(otherTenantRoles);
      const futureRoleEvidence = {
        acceptedByActionInvocationId: actionA,
        acceptedByPrincipalId: principalA,
        addEvidenceRefs: ['evidence:future-customer-role:1'],
        addReason: 'Future customer agreement scheduled',
        counterpartyId: counterpartyA,
        isCurrent: false,
        legalEntityId: legalEntityA,
        policyVersion: 'party.counterparty-role.v1',
        provenanceMethod: 'CONTRACT',
        provenanceSource: 'COMMERCE',
        roleType: 'CUSTOMER',
        state: 'ACTIVE',
        tenantId: tenantA,
      } as const;
      yield* admin.insert(counterpartyRolePeriods).values([
        {
          ...futureRoleEvidence,
          endEvidenceRefs: ['evidence:future-customer-role-end:1'],
          endProvenanceMethod: 'CONTRACT_SCHEDULE',
          endProvenanceSource: 'COMMERCE',
          endReason: 'First future agreement is time-bounded',
          endedByActionInvocationId: 'aa000000-0000-4000-8000-000000000004',
          endedByPrincipalId: principalA,
          endedRecordedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-07-01T00:00:00.000Z')),
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2099-01-01T00:00:00.000Z')),
          validTo: DateTime.toDateUtc(DateTime.makeUnsafe('2099-02-01T00:00:00.000Z')),
        },
        {
          ...futureRoleEvidence,
          addEvidenceRefs: ['evidence:future-customer-role:2'],
          validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2099-02-01T00:00:00.000Z')),
        },
      ]);
      expect(
        hasPostgreSqlCode('23P01')(
          yield* Effect.flip(
            admin.insert(counterpartyRolePeriods).values({
              ...futureRoleEvidence,
              addEvidenceRefs: ['evidence:overlapping-future-customer-role:1'],
              validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2099-01-15T00:00:00.000Z')),
            }),
          ),
        ),
      ).toBe(true);
      const effectiveAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-01T00:00:00.000Z'));
      const effectiveRoles = yield* admin
        .select()
        .from(counterpartyRolePeriods)
        .where(
          and(
            eq(counterpartyRolePeriods.counterpartyId, counterpartyA),
            eq(counterpartyRolePeriods.state, 'ACTIVE'),
            lte(counterpartyRolePeriods.validFrom, effectiveAt),
            or(isNull(counterpartyRolePeriods.validTo), gt(counterpartyRolePeriods.validTo, effectiveAt)),
          ),
        );
      expect(effectiveRoles.length).toBe(1);
      const persistedCounterparties = yield* admin
        .select()
        .from(counterparties)
        .where(eq(counterparties.counterpartyId, counterpartyA));
      expect(persistedCounterparties.length).toBe(1);
      const [counterpartySource] = yield* admin
        .select()
        .from(counterparties)
        .where(eq(counterparties.counterpartyId, counterpartyA));
      assert.isOk(counterpartySource);

      yield* admin.insert(counterpartyAdminReadModels).values({
        archivedAt: counterpartySource.archivedAt,
        counterpartyId: counterpartySource.counterpartyId,
        createdAt: counterpartySource.createdAt,
        legalEntityId: counterpartySource.legalEntityId,
        storedPartyId: counterpartySource.partyId,
        tenantId: counterpartySource.tenantId,
      });
      const roleSources = yield* admin
        .select()
        .from(counterpartyRolePeriods)
        .where(eq(counterpartyRolePeriods.counterpartyId, counterpartyA));
      yield* admin.insert(counterpartyRoleAdminReadModels).values(
        roleSources.map((role) => ({
          addEvidenceRefs: role.addEvidenceRefs,
          addReason: role.addReason,
          counterpartyId: role.counterpartyId,
          endEvidenceRefs: role.endEvidenceRefs,
          endProvenanceMethod: role.endProvenanceMethod,
          endProvenanceSource: role.endProvenanceSource,
          endReason: role.endReason,
          provenanceMethod: role.provenanceMethod,
          provenanceSource: role.provenanceSource,
          recordedAt: role.recordedAt,
          rolePeriodId: role.rolePeriodId,
          roleType: role.roleType,
          state: role.state,
          tenantId: role.tenantId,
          validFrom: role.validFrom,
          validTo: role.validTo,
        })),
      );
      expect(
        (yield* withTenant(tenantA, (transaction) => transaction.select().from(counterparties))).map(
          ({ counterpartyId }) => counterpartyId,
        ),
      ).toEqual([counterpartyA]);
      expect(yield* runtime.select().from(counterpartyAdminReadModels)).toEqual([]);
      const tenantCounterpartyModels = yield* withTenant(tenantA, (transaction) =>
        transaction.select().from(counterpartyAdminReadModels),
      );
      expect(tenantCounterpartyModels.length).toBe(1);
      const tenantRoleModels = yield* withTenant(tenantA, (transaction) =>
        transaction.select().from(counterpartyRoleAdminReadModels),
      );
      expect(tenantRoleModels.length).toBe(roleSources.length);
      expect(
        yield* withTenant(tenantB, (transaction) => transaction.select().from(counterpartyAdminReadModels)),
      ).toEqual([]);
      const tenantRolePeriods = yield* withTenant(tenantA, (transaction) =>
        transaction.select().from(counterpartyRolePeriods),
      );
      expect(new Set(tenantRolePeriods.map(({ rolePeriodId }) => rolePeriodId))).toEqual(
        new Set(roleSources.map(({ rolePeriodId }) => rolePeriodId)),
      );
      const scopedCounterparties = yield* runtime.transaction((transaction) =>
        Effect.gen(function* transactionTestBody() {
          yield* establishPartyGatewayScope(transaction, legalEntityScopeA);
          return yield* transaction.select().from(counterparties);
        }),
      );
      expect(scopedCounterparties.length).toBe(1);
      yield* admin.insert(duplicateCandidateCases).values({
        candidateCaseId: caseA,
        candidateFingerprint: 'a'.repeat(64),
        candidateSnapshot: {
          firstName: null,
          lastName: null,
          businessName: 'Ambiguous',
          provenance: { method: 'DOCUMENT_REVIEW', source: 'USER_ASSERTION' },
          validFrom: '2026-01-01T00:00:00.000Z',
        },
        evaluatedEvidence: [
          {
            reason: 'One identifier points to conflicting candidates',
            ruleKey: RuleKeySchema.make('ico.v1'),
          },
        ],
        evaluationFingerprint: 'c'.repeat(64),
        matchRuleVersion: 'party-match.v1',
        tenantId: tenantA,
      });
      yield* admin.insert(duplicateCandidateCaseParties).values({
        candidateCaseId: caseA,
        evidenceExplanation: {
          reason: 'Authoritative conflict',
          ruleKey: RuleKeySchema.make('ico.v1'),
        },
        partyId: partyOrganizationA,
        rank: 1,
        tenantId: tenantA,
      });
      yield* admin.insert(partyMatchDecisions).values({
        actionInvocationId: actionA,
        candidateCaseId: caseA,
        candidateFingerprint: 'a'.repeat(64),
        evidenceExplanation: [
          {
            reason: 'One identifier points to conflicting candidates',
            ruleKey: RuleKeySchema.make('ico.v1'),
          },
        ],
        matchRuleVersion: 'party-match.v1',
        outcome: 'AMBIGUOUS',
        tenantId: tenantA,
      });
      expect(
        hasPostgreSqlCode('23505')(
          yield* Effect.flip(
            admin.insert(partyMatchDecisions).values({
              actionInvocationId: actionA,
              candidateFingerprint: 'b'.repeat(64),
              evidenceExplanation: [],
              matchRuleVersion: 'party-match.v1',
              outcome: 'NO_MATCH',
              tenantId: tenantA,
            }),
          ),
        ),
      ).toBe(true);
      expect(
        hasPostgreSqlCode('55000')(
          yield* Effect.flip(
            withTenant(tenantA, (transaction) =>
              Effect.gen(function* transactionTestBody() {
                const [fact] = yield* transaction
                  .insert(partyFactAssertions)
                  .values({
                    acceptedByActionInvocationId: actionA,
                    acceptedByPrincipalId: principalA,
                    factKind: 'BUSINESS_NAME',
                    normalizedValue: 'Wrong name',
                    partyId: partyOrganizationA,
                    policyVersion: 'party.fact.v1',
                    provenanceMethod: 'DECLARED',
                    provenanceSource: 'USER',
                    tenantId: tenantA,
                    validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
                  })
                  .returning({ assertionId: partyFactAssertions.assertionId });
                assert.isOk(fact);

                const [correction] = yield* transaction
                  .insert(partyCorrections)
                  .values({
                    actingPrincipalId: principalA,
                    actionInvocationId: 'aa000000-0000-4000-8000-000000000002',
                    evidenceRefs: ['evidence:1'],
                    partyFactAssertionId: fact.assertionId,
                    partyId: partyOrganizationA,
                    policyVersion: 'party.correction.v1',
                    reason: 'Original assertion was wrong',
                    tenantId: tenantA,
                  })
                  .returning({ correctionId: partyCorrections.correctionId });
                assert.isOk(correction);

                yield* transaction
                  .update(partyCorrections)
                  .set({ reason: 'Mutation must fail' })
                  .where(eq(partyCorrections.correctionId, correction.correctionId));
              }),
            ),
          ),
        ),
      ).toBe(true);
      const mergePartyRefs = [partyOrganizationA, partyOrganizationA2].map((resourceId) => ({
        moduleId: 'party.registry' as const,
        resourceId,
        resourceType: 'party.registry.party' as const,
        tenantId: tenantA,
      }));
      const [survivorPartyRef, absorbedPartyRef] = mergePartyRefs;
      assert.isOk(survivorPartyRef);

      assert.isOk(absorbedPartyRef);

      const candidateSnapshots = mergePartyRefs.map((partyRef) => ({
        candidate: {
          authoritativeEvidenceRank: 1,
          blockingAuthoritativeConflict: false,
          completenessRank: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          lifecycle: 'ACTIVE' as const,
          partyRef,
          referenceStabilityRank: 1,
        },
        criterionValue: true,
        eligibleBefore: true,
        retainedAfter: true,
      }));
      yield* admin.insert(partyMerges).values({
        policyVersion: 'party.merge-readiness.v1',
        readinessEvidence: {
          absorbedPartyRefs: [absorbedPartyRef],
          blockingReasons: ['Consumer dry-run is required'],
          confirmedDuplicateDecisionId: 'confirmed-duplicate:fixture',
          consumerStatuses: [{ consumerKey: 'contacts', status: 'BLOCKED' }],
          decisionActorPrincipalId: principalA,
          selectionEvidenceChain: (
            ['CONFIRMED_DUPLICATE_SET', 'IDENTITY_SAFETY', 'STABLE_RESOURCE_IDENTITY'] as const
          ).map((criterion) => ({
            candidatePartyRefs: mergePartyRefs,
            candidateSnapshots,
            criterion,
            evidenceRefs: ['evidence:fixture'],
            explanation: 'Prepared-only fixture for database alias constraints',
            winnerPartyRef: criterion === 'STABLE_RESOURCE_IDENTITY' ? survivorPartyRef : null,
          })),
          selectionPolicyVersion: 'party-merge-survivor-selection.v1',
          selectionReason: 'STABLE_RESOURCE_IDENTITY',
          version: 1,
        },
        status: 'BLOCKED',
        survivorPartyId: partyOrganizationA,
        tenantId: tenantA,
      });
      const [merge] = yield* admin.select({ mergeId: partyMerges.mergeId }).from(partyMerges).limit(1);
      assert.isOk(merge);

      expect(
        hasPostgreSqlCode('23514')(
          yield* Effect.flip(
            admin.insert(partyAliases).values({
              aliasPartyId: partyOrganizationA,
              canonicalPartyId: partyOrganizationA,
              mergeId: merge.mergeId,
              tenantId: tenantA,
            }),
          ),
        ),
      ).toBe(true);
    }),
  );
});
