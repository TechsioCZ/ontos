import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ultramodernApiMarker } from '../../verticals/commerce-customer-context/shared/ultramodern-build.ts';
import {
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-proof-capture.ts';
import { makeEnrollmentAcceptanceFixture } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-fixture.ts';
import { makeAcceptanceGatewayIssuer } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../../verticals/commerce-customer-context/tests/support/enrollment-application-composition.ts';
import {
  PARTY_CONTACT_READ,
  PARTY_CONTACT_VALUE_READ,
  deployedInvitationOwner,
} from '../../verticals/commerce-customer-context/tests/support/invitation-owner-deployment.ts';
import { invitationPartyRegistry } from './support/invitation-party-registry.mts';
import { ultramodernApiMarker as partyRegistryMarker } from '../../verticals/party-registry/shared/ultramodern-build.ts';

/**
 * #1405: who may name which contact for an invitation, over the deployed Customer Context and Party Registry APIs, real
 * PostgreSQL and real access decisions (`invitation-owner-deployment.ts`). A customer administrator of a Counterparty
 * may use only contacts Party Registry ties to that Counterparty's company, with no Party permission at all and
 * whatever Party permissions they hold. Every refusal is one and the same answer. It needs the same built Party Registry
 * and Shell outputs as the other composed suites. Every value is FICTIONAL.
 */

const PREPARE = 'counterparty.purchase.prepare';
const ADDRESS_BOOK = 'counterparty.address_book.use';

/** What a caller can tell one refusal from another by: all but this request's identifiers and the Action's own name. */
const toldApart = (answer: { readonly body: Schema.Json; readonly status: number }) =>
  Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(answer.body).pipe(
    Effect.map(({ _tag, correlationId: _correlationId, instance: _instance, ...body }) => ({
      body,
      status: answer.status,
    })),
  );

type Deployment = Effect.Success<ReturnType<typeof deployedInvitationOwner>>;

const ownedRows = ({ fixture, realm }: Deployment) =>
  fixture.admin.execute(
    sql`select
          (select jsonb_agg(jsonb_build_array(counterparty_access_invitation_id, revision) order by counterparty_access_invitation_id)
             from commerce_customer_context.counterparty_access_invitations where tenant_id = ${realm.tenantId}::uuid) as invitations,
          (select jsonb_agg(jsonb_build_array(proof_reference, lifecycle) order by proof_reference)
             from commerce_customer_context.counterparty_invitation_claim_proofs where tenant_id = ${realm.tenantId}::uuid) as proofs,
          (select count(*)::int from core.outbox_messages where tenant_id = ${realm.tenantId}::uuid) as messages`,
    'objects',
  );

/** Party Registry's own rows, written as the owner would have: parties, Counterparties, relationships, contacts. */
const partyRows = (deployment: Deployment) => {
  const { fixture, realm } = deployment;
  const insert = (statement: ReturnType<typeof sql>) => fixture.admin.execute(statement, 'objects');
  const party = Effect.fnUntraced(function* party(tenantId: string, type: 'ORGANIZATION' | 'PERSON') {
    const partyId = randomUUID();
    yield* insert(
      sql`insert into party.parties (party_id, tenant_id, current_type) values (${partyId}::uuid, ${tenantId}::uuid, ${type})`,
    );
    return partyId;
  });
  const contact = Effect.fnUntraced(function* contact(
    tenantId: string,
    partyId: string,
    kind: 'EMAIL' | 'PHONE',
    value: string,
  ) {
    const contactPointId = randomUUID();
    yield* insert(
      sql`insert into party.party_contact_points (contact_point_id, tenant_id, party_id, contact_point_type, display_value, normalized_value, normalization_version, privacy_classification, provenance_method, provenance_source, policy_version, accepted_by_action_invocation_id, accepted_by_principal_id, valid_from)
          values (${contactPointId}::uuid, ${tenantId}::uuid, ${partyId}::uuid, ${kind}, ${value}, ${value}, 'v1', 'PERSONAL', 'MANUAL_CONFIRMATION', 'USER_ASSERTION', 'party-contact-point.v1', ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid, now() - interval '10 days')`,
    );
    return contactPointId;
  });
  /** The owner's own ended state: the end evidence its check requires, and no longer Current. */
  const endContact = (contactPointId: string) =>
    insert(
      sql`update party.party_contact_points
          set valid_to = now() - interval '1 day', state = 'ENDED', is_current = false, end_reason = 'FICTIONAL end',
              end_provenance_source = 'USER_ASSERTION', end_provenance_method = 'MANUAL_CONFIRMATION',
              end_evidence_refs = '["fictional-end"]'::jsonb, ended_by_action_invocation_id = ${randomUUID()}::uuid,
              ended_by_principal_id = ${realm.inviterPrincipalId}::uuid, ended_recorded_at = now()
          where contact_point_id = ${contactPointId}::uuid`,
    );
  const counterparty = Effect.fnUntraced(function* counterparty(
    counterpartyId: string,
    partyId: string,
    legalEntityId: string,
  ) {
    yield* insert(
      sql`insert into party.counterparties (counterparty_id, tenant_id, party_id, legal_entity_id, creation_reason, evidence_refs, source_record_refs, provenance_source, provenance_method, accepted_by_action_invocation_id, accepted_by_principal_id, policy_version)
          values (${counterpartyId}::uuid, ${realm.tenantId}::uuid, ${partyId}::uuid, ${legalEntityId}::uuid, 'FICTIONAL', '["fictional-evidence"]'::jsonb, '[]'::jsonb, 'USER_ASSERTION', 'MANUAL_CONFIRMATION', ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid, 'counterparty.v1')`,
    );
  });
  const contactPersonOf = (personId: string, organizationId: string, validTo: 'ended' | 'open' = 'open') => {
    const ended = validTo === 'ended';
    const endsAt = ended ? sql`now() - interval '1 day'` : sql`null`;
    return insert(
      sql`insert into party.party_relationships (tenant_id, from_party_id, to_party_id, relationship_type, valid_from, valid_to, provenance_source, provenance_method, accepted_by_action_invocation_id, accepted_by_principal_id, policy_version)
          values (${realm.tenantId}::uuid, ${personId}::uuid, ${organizationId}::uuid, 'CONTACT_PERSON_OF', now() - interval '10 days',
                  ${endsAt}, 'USER_ASSERTION', 'MANUAL_CONFIRMATION', ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid, 'party-relationship.v1')`,
    );
  };
  /** `absorbedId` was merged into `intermediateId`, which was merged into `survivorId`: a retained two-step chain. */
  const mergeChain = Effect.fnUntraced(function* mergeChain(
    survivorId: string,
    intermediateId: string,
    absorbedId: string,
  ) {
    const mergeId = randomUUID();
    const refs = [survivorId, intermediateId, absorbedId].map((resourceId) => ({
      moduleId: 'party.registry',
      resourceId,
      resourceType: 'party.registry.party',
      tenantId: realm.tenantId,
    }));
    const candidateSnapshots = refs.map((partyRef) => ({
      candidate: {
        authoritativeEvidenceRank: 1,
        blockingAuthoritativeConflict: false,
        completenessRank: 1,
        createdAt: '2020-01-01T00:00:00.000Z',
        lifecycle: 'ACTIVE',
        partyRef,
        referenceStabilityRank: 1,
      },
      criterionValue: true,
      eligibleBefore: true,
      retainedAfter: true,
    }));
    const evidence = {
      absorbedPartyRefs: refs.slice(1),
      blockingReasons: ['Consumer dry-run is required'],
      confirmedDuplicateDecisionId: 'confirmed-duplicate:contact-authority',
      consumerStatuses: [{ consumerKey: 'contacts', status: 'BLOCKED' }],
      decisionActorPrincipalId: realm.inviterPrincipalId,
      selectionEvidenceChain: ['CONFIRMED_DUPLICATE_SET', 'IDENTITY_SAFETY', 'STABLE_RESOURCE_IDENTITY'].map(
        (criterion) => ({
          candidatePartyRefs: refs,
          candidateSnapshots,
          criterion,
          evidenceRefs: ['integration:contact-authority'],
          explanation: 'Prepared-only alias fixture',
          winnerPartyRef: criterion === 'STABLE_RESOURCE_IDENTITY' ? refs[0] : null,
        }),
      ),
      selectionPolicyVersion: 'party-merge-survivor-selection.v1',
      selectionReason: 'STABLE_RESOURCE_IDENTITY',
      version: 1,
    };
    yield* insert(
      sql`insert into party.party_merges (merge_id, tenant_id, survivor_party_id, status, policy_version, readiness_evidence)
          values (${mergeId}::uuid, ${realm.tenantId}::uuid, ${survivorId}::uuid, 'BLOCKED', 'party.merge-readiness.v1', ${JSON.stringify(evidence)}::jsonb)`,
    );
    yield* insert(
      sql`insert into party.party_aliases (tenant_id, alias_party_id, canonical_party_id, merge_id)
          values (${realm.tenantId}::uuid, ${intermediateId}::uuid, ${survivorId}::uuid, ${mergeId}::uuid),
                 (${realm.tenantId}::uuid, ${absorbedId}::uuid, ${intermediateId}::uuid, ${mergeId}::uuid)`,
    );
  });
  return { contact, contactPersonOf, counterparty, endContact, mergeChain, party };
};

it.live(
  'lets a customer administrator use only their company contacts, whatever Party Registry permissions they hold, refusing alike',
  () =>
    Effect.scoped(
      Effect.gen(function* contactAuthority() {
        const label = 'ccc-invitation-contact';
        const counterpartyId = randomUUID();
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(
          ultramodernApiMarker.buildMarker,
          ['party-registry'],
          { 'party-registry': partyRegistryMarker.buildMarker },
        );
        const seeded = yield* makeEnrollmentAcceptanceFixture(
          { tenantId: randomUUID() },
          snapshot.composition.revision,
        );
        const deployment = yield* deployedInvitationOwner(
          {
            fixture: seeded,
            gateway: yield* makeAcceptanceGatewayIssuer(`https://${label}.ontos.test`, label),
            label,
            realm: yield* makeCounterpartyInvitationRealm(seeded, counterpartyId),
            snapshot,
          },
          invitationPartyRegistry,
        );
        const { fixture, realm, runAction } = deployment;
        const { tenantId } = realm;
        const rows = partyRows(deployment);

        // company A: the Counterparty's own Party, and the people who are its contact persons
        const organization = yield* rows.party(tenantId, 'ORGANIZATION');
        yield* rows.counterparty(counterpartyId, organization, realm.legalEntityId);
        const colleague = yield* rows.party(tenantId, 'PERSON');
        yield* rows.contactPersonOf(colleague, organization);
        const survivor = yield* rows.party(tenantId, 'PERSON');
        const intermediate = yield* rows.party(tenantId, 'PERSON');
        const absorbed = yield* rows.party(tenantId, 'PERSON');
        yield* rows.mergeChain(survivor, intermediate, absorbed);
        // the relationship was recorded against the Party that was merged away, and the contact against the survivor
        yield* rows.contactPersonOf(absorbed, organization);
        const former = yield* rows.party(tenantId, 'PERSON');
        yield* rows.contactPersonOf(former, organization, 'ended');
        // an archived person keeps their relationship and contacts ACTIVE, and is still not the company's to invite
        const archived = yield* rows.party(tenantId, 'PERSON');
        yield* rows.contactPersonOf(archived, organization);
        yield* fixture.admin.execute(
          sql`update party.parties set archived_at = now() where party_id = ${archived}::uuid`,
          'objects',
        );
        // company B, in the same Tenant, with its own Counterparty and Party
        const otherCompany = randomUUID();
        const otherRegistration = `b-${otherCompany}`;
        yield* fixture.admin.execute(
          sql`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
              values (${otherCompany}::uuid, ${tenantId}::uuid, 'FICTIONAL company B', 'CZ', ${otherRegistration}, 'active')`,
          'objects',
        );
        const organizationB = yield* rows.party(tenantId, 'ORGANIZATION');
        yield* rows.counterparty(randomUUID(), organizationB, otherCompany);
        const stranger = yield* rows.party(tenantId, 'PERSON');
        // another Tenant
        const otherTenant = randomUUID();
        const otherSlug = `contact-authority-${otherTenant}`;
        yield* fixture.admin.execute(
          sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
              values (${otherTenant}::uuid, ${otherSlug}, 'FICTIONAL other Tenant', 'active', 'en')`,
          'objects',
        );
        const foreign = yield* rows.contact(otherTenant, yield* rows.party(otherTenant, 'PERSON'), 'EMAIL', 'f@e.test');

        const own = yield* rows.contact(tenantId, organization, 'EMAIL', 'fictional.company@example.test');
        const ofColleague = yield* rows.contact(tenantId, colleague, 'EMAIL', 'fictional.colleague@example.test');
        const ofMerged = yield* rows.contact(tenantId, survivor, 'EMAIL', 'fictional.merged@example.test');
        const ofStranger = yield* rows.contact(tenantId, stranger, 'EMAIL', 'fictional.stranger@example.test');
        const ofFormer = yield* rows.contact(tenantId, former, 'EMAIL', 'fictional.former@example.test');
        const ofArchived = yield* rows.contact(tenantId, archived, 'EMAIL', 'fictional.archived@example.test');
        const ofCompanyB = yield* rows.contact(tenantId, organizationB, 'EMAIL', 'fictional.b@example.test');
        const ofEnded = yield* rows.contact(tenantId, colleague, 'EMAIL', 'fictional.ended@example.test');
        yield* rows.endContact(ofEnded);
        const replaced = yield* rows.contact(tenantId, organization, 'EMAIL', 'fictional.replaced@example.test');
        yield* fixture.admin.execute(
          sql`update party.party_contact_points set revision = 2 where contact_point_id = ${replaced}::uuid`,
          'objects',
        );
        const phone = yield* rows.contact(tenantId, organization, 'PHONE', '+420600000001');
        // the company's own, but its e-mail for electronic documents
        const documents = yield* rows.contact(tenantId, organization, 'EMAIL', 'fictional.invoices@example.test');
        yield* fixture.admin.execute(
          sql`update party.party_contact_points set email_usage = 'DOCUMENTS' where contact_point_id = ${documents}::uuid`,
          'objects',
        );

        const create = (deliveryReference: string, permission: string) =>
          deployment
            .createPayload(deliveryReference, [permission])
            .pipe(
              Effect.flatMap((payload) => runAction('create-counterparty-access-invitation', payload, randomUUID())),
            );
        const resend = (invitation: { readonly invitationId: string; readonly revision: number }) =>
          runAction(
            'resend-counterparty-access-invitation',
            {
              counterpartyRef: deployment.counterpartyRef,
              expectedRevision: invitation.revision,
              invitationRef: {
                moduleId: 'commerce.customer-context',
                resourceId: invitation.invitationId,
                resourceType: 'commerce.customer-context.counterparty-access-invitation',
                tenantId,
              },
              scope: { kind: 'counterparty' },
            },
            randomUUID(),
          );
        const waiting = (contactPointId: string, permission: 'counterparty.profile.read' | typeof ADDRESS_BOOK) =>
          issueCounterpartyAccessInvitation(
            realm,
            makeCapturingCounterpartyInvitationProofSealer(),
            `${contactPointId}:1`,
            [permission],
          );
        const waitingOfCompany = yield* waiting(
          yield* rows.contact(tenantId, organization, 'EMAIL', 'fictional.waiting@example.test'),
          'counterparty.profile.read',
        );
        const staleContact = yield* rows.contact(tenantId, organization, 'EMAIL', 'fictional.stale@example.test');
        const waitingOfStale = yield* waiting(staleContact, ADDRESS_BOOK);
        yield* fixture.admin.execute(
          sql`update party.party_contact_points set revision = 2 where contact_point_id = ${staleContact}::uuid`,
          'objects',
        );

        // ONE: a customer administrator of this Counterparty, who holds no Party Registry permission at all
        const before = yield* ownedRows(deployment);
        const administratorRefusals = [
          yield* create(`${ofStranger}:1`, PREPARE),
          yield* create(`${ofFormer}:1`, PREPARE),
          yield* create(`${ofArchived}:1`, PREPARE),
          yield* create(`${ofCompanyB}:1`, PREPARE),
          yield* create(`${foreign}:1`, PREPARE),
          yield* create(`${randomUUID()}:1`, PREPARE),
          yield* create(`${replaced}:1`, PREPARE),
          yield* create(`${ofEnded}:1`, PREPARE),
          yield* create(`${phone}:1`, PREPARE),
          yield* create(`${documents}:1`, PREPARE),
          yield* resend(waitingOfStale),
        ];
        expect(yield* ownedRows(deployment)).toStrictEqual(before);

        // a Party the Counterparty owns, a contact person of it and one merged into a contact person: all allowed
        for (const [contactPointId, permission] of [
          [own, PREPARE],
          [ofColleague, 'counterparty.purchase.submit'],
          [ofMerged, 'counterparty.profile.read'],
        ] as const) {
          expect(yield* create(`${contactPointId}:1`, permission)).toMatchObject({
            body: { outcome: 'CREATED' },
            status: 200,
          });
        }
        expect(yield* resend(waitingOfCompany)).toMatchObject({ body: { outcome: 'RESENT' }, status: 200 });
        // Party Registry decided for the administrator, and recorded whose contact the question was about
        expect(
          yield* fixture.admin.execute(
            sql`select distinct principal_id::text as principal from core.data_access_events
                where tenant_id = ${tenantId}::uuid and target_module_key = 'party.registry'
                  and target_resource_id = ${own}`,
            'objects',
          ),
        ).toStrictEqual([{ principal: realm.inviterPrincipalId }]);

        // Party Registry permissions add nothing for a customer administrator: the company rule alone decides, so a
        // contact of no company of theirs stays refused even when they may read it
        yield* deployment.grantInviter([PARTY_CONTACT_READ, PARTY_CONTACT_VALUE_READ]);
        administratorRefusals.push(
          yield* create(`${ofStranger}:1`, ADDRESS_BOOK),
          yield* create(`${ofCompanyB}:1`, ADDRESS_BOOK),
        );

        // every refusal, of either rule, is one and the same answer: nothing says whether a contact exists
        const refusals = yield* Effect.forEach([...administratorRefusals], toldApart);
        expect(refusals[0]).toMatchObject({ body: { code: 'invitation_invalid' }, status: 422 });
        for (const refusal of refusals) {
          expect(refusal).toStrictEqual(refusals[0]);
        }
        expect(JSON.stringify(refusals)).not.toContain('@example.test');
      }),
    ),
  300_000,
);
