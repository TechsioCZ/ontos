import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { ultramodernApiMarker } from '../../verticals/commerce-customer-context/shared/ultramodern-build.ts';
import { makeCounterpartyInvitationRealm } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import { makeEnrollmentAcceptanceFixture } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-fixture.ts';
import { makeAcceptanceGatewayIssuer } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../../verticals/commerce-customer-context/tests/support/enrollment-application-composition.ts';
import {
  PARTY_CONTACT_READ,
  PARTY_CONTACT_VALUE_READ,
  deployedInvitationOwner,
} from '../../verticals/commerce-customer-context/tests/support/invitation-owner-deployment.ts';
import partyRegistryApi from '../../verticals/party-registry/api/index.ts';
import { ultramodernApiMarker as partyRegistryMarker } from '../../verticals/party-registry/shared/ultramodern-build.ts';

/**
 * #1405 owner decision 2026-12-02 (T2-9) and #326 AD-2 (T2-10), over the deployed Customer Context and Party Registry
 * APIs and real PostgreSQL, with a STAFF inviter who manages the Counterparty's access:
 * - staff keep the Party-read rule: a contact they may read that is tied to no company of the Counterparty is admitted,
 *   the proof records `PARTY_READ`, and the owner's release judgement still finds it releasable;
 * - Create accepts `APPROVED_RECIPIENT_DISCOVERY` as before D22: the invitation is created, no D22 delivery message is
 *   queued, and the proof records the closed stop `NOT_SUBMITTED` / `DELIVERY_BINDING_NOT_MESSAGEABLE`.
 * It needs the same built Party Registry and Shell outputs as the other composed suites. Every value is FICTIONAL.
 */

const DELIVERY_REQUESTED = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';

it.live(
  'lets a staff inviter use a readable contact of no company, and stops only the message of a binding without a contact',
  () =>
    Effect.scoped(
      Effect.gen(function* staffInviter() {
        const label = 'ccc-invitation-staff';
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
            inviterKind: 'STAFF',
            label,
            realm: yield* makeCounterpartyInvitationRealm(seeded, counterpartyId),
            snapshot,
          },
          Effect.acquireRelease(
            Effect.sync(() => partyRegistryApi.createHandler()),
            (api) => Effect.promise(async () => await api.dispose()),
          ).pipe(Effect.map((api) => (request: Request) => Effect.promise(async () => await api.handler(request)))),
        );
        const { fixture, realm, runAction } = deployment;
        const { tenantId } = realm;
        // the staff inviter may read contact values; the contact is a Party of the Tenant tied to no Counterparty
        yield* deployment.grantInviter([PARTY_CONTACT_READ, PARTY_CONTACT_VALUE_READ]);
        const untied = yield* deployment.seedContact(tenantId, 'fictional.staff-chosen@example.test');
        const untiedReference = `${untied}:1`;

        const created = yield* deployment
          .createPayload(untiedReference)
          .pipe(Effect.flatMap((payload) => runAction('create-counterparty-access-invitation', payload, randomUUID())));
        expect(created).toMatchObject({ body: { outcome: 'CREATED' }, status: 200 });

        const proofs = yield* fixture.admin.execute<{
          readonly contact_rule: string;
          readonly delivery_method: string;
          readonly invitation_id: string;
          readonly issue_action_invocation_id: string;
          readonly proof_reference: string;
        }>(
          sql`select contact_rule, delivery_method, invitation_id::text, issue_action_invocation_id::text, proof_reference
              from commerce_customer_context.counterparty_invitation_claim_proofs
              where tenant_id = ${tenantId}::uuid and delivery_reference = ${untiedReference}`,
          'objects',
        );
        expect(proofs.map(({ contact_rule }) => contact_rule)).toStrictEqual(['PARTY_READ']);
        const [proof] = proofs;
        // the owner's release judgement of that proof: releasable, under the rule that admitted it
        const judged = yield* fixture.admin.transaction((transaction) =>
          Effect.gen(function* judge() {
            yield* transaction.execute(
              sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                    set_config('ontos.legal_entity_id', ${realm.legalEntityId}, true)`,
              'objects',
            );
            return yield* transaction.execute<{ readonly contact_rule: string; readonly verdict: string }>(
              sql`select verdict, contact_rule from commerce_customer_context.read_invitation_proof_release(
                    ${tenantId}::uuid, ${realm.legalEntityId}::uuid, ${proof?.invitation_id ?? ''}::uuid,
                    ${proof?.proof_reference ?? ''}, ${proof?.issue_action_invocation_id ?? ''}::uuid,
                    ${realm.counterpartyResourceId}, null)`,
              'objects',
            );
          }),
        );
        expect(judged).toStrictEqual([{ contact_rule: 'PARTY_READ', verdict: 'RELEASABLE' }]);

        // AD-2: an approved recipient-discovery binding is created as before D22; only its message stops
        const messagesBefore = yield* fixture.admin.execute<{ readonly count: number }>(
          sql`select count(*)::int as count from core.outbox_messages
              where tenant_id = ${tenantId}::uuid and topic = ${DELIVERY_REQUESTED}`,
          'objects',
        );
        const discovery = yield* deployment
          .createPayload(
            'FICTIONAL-discovery-reference',
            ['counterparty.purchase.submit'],
            'APPROVED_RECIPIENT_DISCOVERY',
          )
          .pipe(Effect.flatMap((payload) => runAction('create-counterparty-access-invitation', payload, randomUUID())));
        expect(discovery).toMatchObject({ body: { outcome: 'CREATED' }, status: 200 });
        expect(
          yield* fixture.admin.execute(
            sql`select count(*)::int as count from core.outbox_messages
                where tenant_id = ${tenantId}::uuid and topic = ${DELIVERY_REQUESTED}`,
            'objects',
          ),
        ).toStrictEqual(messagesBefore);
        expect(
          yield* fixture.admin.execute(
            sql`select communication_outcome, communication_outcome_codes
                from commerce_customer_context.counterparty_invitation_claim_proofs
                where tenant_id = ${tenantId}::uuid and delivery_reference = 'FICTIONAL-discovery-reference'`,
            'objects',
          ),
        ).toStrictEqual([
          { communication_outcome: 'NOT_SUBMITTED', communication_outcome_codes: 'DELIVERY_BINDING_NOT_MESSAGEABLE' },
        ]);
      }),
    ),
  300_000,
);
