import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ultramodernApiMarker } from '../../verticals/commerce-customer-context/shared/ultramodern-build.ts';
import {
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import { makeEnrollmentAcceptanceFixture } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-fixture.ts';
import { makeAcceptanceGatewayIssuer } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../../verticals/commerce-customer-context/tests/support/enrollment-application-composition.ts';
import partyRegistryApi from '../../verticals/party-registry/api/index.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-proof-capture.ts';
import {
  PARTY_CONTACT_READ,
  PARTY_CONTACT_VALUE_READ,
  deployedInvitationOwner,
} from '../../verticals/commerce-customer-context/tests/support/invitation-owner-deployment.ts';

/**
 * #1405: Create and Resend refuse a delivery contact the inviter may not read, over the deployed Customer Context and
 * Party Registry APIs, real PostgreSQL and real access decisions (`invitation-owner-deployment.ts`). It needs the same
 * built Party Registry and Shell outputs as the other composed suites. Every value is FICTIONAL.
 */

const ADDRESS = 'fictional.contact@example.test';
const FOREIGN_ADDRESS = 'fictional.foreign@example.test';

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

it.live(
  'refuses Create and Resend unless the inviter may read the named contact, with one answer for every refusal',
  () =>
    Effect.scoped(
      Effect.gen(function* contactAuthority() {
        const label = 'ccc-invitation-contact';
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
          'party-registry',
        ]);
        const seeded = yield* makeEnrollmentAcceptanceFixture(
          { tenantId: randomUUID() },
          snapshot.composition.revision,
        );
        const deployment = yield* deployedInvitationOwner(
          {
            fixture: seeded,
            gateway: yield* makeAcceptanceGatewayIssuer(`https://${label}.ontos.test`, label),
            label,
            realm: yield* makeCounterpartyInvitationRealm(seeded),
            snapshot,
          },
          Effect.acquireRelease(
            Effect.sync(() => partyRegistryApi.createHandler()),
            (api) => Effect.promise(async () => await api.dispose()),
          ).pipe(Effect.map((api) => (request: Request) => Effect.promise(async () => await api.handler(request)))),
        );
        const { fixture, realm, runAction } = deployment;
        const contactPointId = yield* deployment.seedContact(realm.tenantId, ADDRESS);

        // another Tenant's own contact, which its identifier alone must not reach
        const otherTenant = randomUUID();
        const otherSlug = `contact-authority-${otherTenant}`;
        yield* fixture.admin.execute(
          sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
              values (${otherTenant}::uuid, ${otherSlug}, 'FICTIONAL other Tenant', 'active', 'en')`,
          'objects',
        );
        const foreignContactPointId = yield* deployment.seedContact(otherTenant, FOREIGN_ADDRESS);

        // an invitation already waiting, issued through the owner port, that a Resend would rotate
        const waiting = yield* issueCounterpartyAccessInvitation(
          realm,
          makeCapturingCounterpartyInvitationProofSealer(),
          `${yield* deployment.seedContact(realm.tenantId, 'fictional.waiting@example.test')}:1`,
          ['counterparty.purchase.prepare'],
        );
        const resend = runAction(
          'resend-counterparty-access-invitation',
          {
            counterpartyRef: deployment.counterpartyRef,
            expectedRevision: waiting.revision,
            invitationRef: {
              moduleId: 'commerce.customer-context',
              resourceId: waiting.invitationId,
              resourceType: 'commerce.customer-context.counterparty-access-invitation',
              tenantId: realm.tenantId,
            },
            scope: { kind: 'counterparty' },
          },
          randomUUID(),
        );
        const create = (deliveryReference: string) =>
          deployment
            .createPayload(deliveryReference)
            .pipe(
              Effect.flatMap((payload) => runAction('create-counterparty-access-invitation', payload, randomUUID())),
            );
        const before = yield* ownedRows(deployment);

        // the inviter may invite for this Counterparty, but holds no right on Party Registry's contacts
        const withoutRight = yield* create(`${contactPointId}:1`);
        const resendWithoutRight = yield* resend;
        // the contact record without its value is not the address the invitation would be mailed to
        yield* deployment.grantInviter([PARTY_CONTACT_READ]);
        const withoutValueRight = yield* create(`${contactPointId}:1`);
        yield* deployment.grantInviter([PARTY_CONTACT_VALUE_READ]);
        const unknownReference = yield* create(`${randomUUID()}:1`);
        const anotherTenant = yield* create(`${foreignContactPointId}:1`);
        const notThatRevision = yield* create(`${contactPointId}:2`);

        const refusals = yield* Effect.forEach(
          [withoutRight, resendWithoutRight, withoutValueRight, unknownReference, anotherTenant, notThatRevision],
          toldApart,
        );
        expect(refusals[0]).toMatchObject({ body: { code: 'invitation_invalid' } });
        // one answer for all of them: nothing says whether the contact exists
        for (const refusal of refusals) {
          expect(refusal).toStrictEqual(refusals[0]);
        }
        expect(JSON.stringify([withoutRight, anotherTenant, withoutValueRight])).not.toContain('@example.test');
        // nothing was written: no invitation, proof or message, and the waiting one was not rotated
        expect(yield* ownedRows(deployment)).toStrictEqual(before);

        // the same inviter, with the right: Party Registry decided for the inviter, and recorded the inviter's read
        expect(yield* create(`${contactPointId}:1`)).toMatchObject({ body: { outcome: 'CREATED' }, status: 200 });
        expect(
          yield* fixture.admin.execute(
            sql`select distinct principal_id::text as principal from core.data_access_events
                where tenant_id = ${realm.tenantId}::uuid and target_module_key = 'party.registry'
                  and target_resource_id = ${contactPointId}`,
            'objects',
          ),
        ).toStrictEqual([{ principal: realm.inviterPrincipalId }]);
        expect(yield* resend).toMatchObject({ body: { outcome: 'RESENT' }, status: 200 });
      }),
    ),
  120_000,
);
