import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { getReadHandler } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { ContactPointCounterpartyLinkRequestSchema } from '../../shared/apis/contact-point-counterparty-link.ts';
import { PartyContactPointSchema } from '../../shared/domain/contact-point.ts';
import { contactPointOriginalEmailRead } from '../../src/api/contact-point-original-email.read.ts';
import { partyRelations } from '../../src/db/schema.ts';
import { contactPointCounterpartyLink } from '../../src/services/contact-point-counterparty-link.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** The e-mail for electronic documents is an invoice mailbox: Party Registry never lets an invitation reach it. */

const uid = (value: number) => `86000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const tenantId = uid(1);
const legalEntityId = uid(2);
const partyId = uid(3);
const contactPointId = uid(4);
const counterpartyId = uid(5);
const principalId = uid(6);
// the test clock stands at the epoch
const timestamp = '1970-01-01T00:00:00.000Z';
const address = 'invoices@example.test';
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:fictional-invitation-release:run:1',
  authMethod: 'system',
  principalId,
  tenantId,
});
const partyRef = { moduleId: 'party.registry', resourceId: partyId, resourceType: 'party.registry.party', tenantId };
const linkRequest = Schema.decodeSync(ContactPointCounterpartyLinkRequestSchema)({
  contactPointRef: {
    moduleId: 'party.registry',
    resourceId: contactPointId,
    resourceType: 'party.registry.party-contact-point',
    tenantId,
  },
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
});

const readOriginalEmail = (usage: 'DOCUMENTS' | null) =>
  Effect.gen(function* originalEmail() {
    const value = { displayValue: address, lookupValue: address, preferred: false, type: 'EMAIL' };
    const contactPoint = yield* Schema.decodeUnknownEffect(PartyContactPointSchema)({
      contactPointRef: linkRequest.contactPointRef,
      current: true,
      end: null,
      partyRef,
      privacyClassification: 'BUSINESS_SENSITIVE',
      provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
      recordedAt: timestamp,
      revision: 1,
      state: 'ACTIVE',
      storedPartyRef: partyRef,
      validFrom: timestamp,
      validTo: null,
      value: usage === null ? value : { ...value, usage },
    });
    const { result } = yield* getReadHandler(contactPointOriginalEmailRead)(
      { contactPointRef: linkRequest.contactPointRef, revision: 1 },
      {
        readKey: contactPointOriginalEmailRead.descriptor.readKey,
        scope: trustVerifiedGatewayPrincipalContext(
          { ...principal, correlationId: 'documents-email-original-address' },
          'a'.repeat(64),
          undefined,
          undefined,
          {
            admissionInvocationId: uid(8),
            bindingIncarnation: uid(9),
            declarationKey: 'party.registry.contact-point-original-email.read',
            entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
            jobKey: 'fictional-invitation-release',
            legalEntityScope: 'optional',
            originalOwnerBindingIncarnation: uid(11),
            originalPrincipalId: principalId,
            originalWorkloadBindingIncarnation: uid(12),
            originalWorkloadKey: 'party.registry.invitation-original-address-read',
            runReference: uid(10),
            schemaVersion: '1',
            sourceAppId: 'commerce-customer-context',
            sourceBuildMarker: 'fictional-build',
            sourceMode: 'worker',
            workloadKey: 'party.registry.invitation-original-address-read',
          },
        ),
        services: { find: () => Effect.succeed(Option.some(contactPoint)) },
      },
    );
    return result;
  });

it.effect('never releases the address of the e-mail for electronic documents to an invitation', () =>
  Effect.gen(function* originalAddress() {
    expect(yield* readOriginalEmail(null)).toMatchObject({ email: Redacted.make(address), kind: 'CURRENT' });
    expect(yield* readOriginalEmail('DOCUMENTS')).toStrictEqual({ kind: 'NOT_CURRENT' });
  }),
);

/** One company whose only contact is its own e-mail; every table not named here is empty. */
const ownerRows = (emailUsage: 'DOCUMENTS' | null) => ({
  counterparties: {
    counterparty_id: counterpartyId,
    created_at: timestamp,
    legal_entity_id: legalEntityId,
    party_id: partyId,
    tenant_id: tenantId,
  },
  parties: {
    created_at: timestamp,
    current_type: 'ORGANIZATION',
    party_id: partyId,
    revision: 1,
    tenant_id: tenantId,
    updated_at: timestamp,
  },
  party_contact_points: {
    additional_evidence_refs: [],
    contact_point_id: contactPointId,
    contact_point_type: 'EMAIL',
    display_value: address,
    email_usage: emailUsage,
    is_current: true,
    normalized_value: address,
    party_id: partyId,
    preferred: false,
    privacy_classification: 'BUSINESS_SENSITIVE',
    provenance_method: 'MANUAL_CONFIRMATION',
    provenance_source: 'USER_ASSERTION',
    recorded_at: timestamp,
    revision: 1,
    state: 'ACTIVE',
    tenant_id: tenantId,
    valid_from: timestamp,
  },
});

/** The owner's real queries and mapping over a driver that answers each table's one row. */
const linkOf = (emailUsage: 'DOCUMENTS' | null) =>
  Effect.gen(function* companyContactLink() {
    const tables = new Map<string, Schema.JsonObject>(Object.entries(ownerRows(emailUsage)));
    const services = yield* Effect.succeed(
      testSqlConnection((statement) => {
        const { projection = '', table = '' } =
          /^select (?<projection>.+?) from "[^"]+"\."(?<table>[^"]+)"/u.exec(statement)?.groups ?? {};
        const row = tables.get(table);
        const columns = projection
          .split(', ')
          .map((column) => [...column.matchAll(/"(?<name>[^"]+)"/gu)].at(-1)?.groups?.['name'] ?? '');
        return Effect.succeed(
          row === undefined
            ? []
            : [Object.fromEntries(columns.map((column, index) => [String(index), row[column] ?? null]))],
        );
      }),
    ).pipe(scriptedPgClientLayer, Layer.provideMerge(Reactivity.layer), Layer.build);
    const database = yield* makeWithDefaults({ relations: partyRelations }).pipe(Effect.provideContext(services));
    return yield* contactPointCounterpartyLink(
      database,
      { ...principal, correlationId: 'documents-email-link', legalEntityId },
      linkRequest,
    );
  });

it.effect('ties a company to its e-mail, but not to its e-mail for electronic documents', () =>
  Effect.gen(function* companyTie() {
    expect(yield* linkOf(null)).toStrictEqual({
      current: true,
      outcome: 'TIED',
      revision: 1,
      state: 'ACTIVE',
      type: 'EMAIL',
    });
    expect(yield* linkOf('DOCUMENTS')).toStrictEqual({ outcome: 'NOT_TIED' });
  }).pipe(withStandInDatabaseClock),
);
