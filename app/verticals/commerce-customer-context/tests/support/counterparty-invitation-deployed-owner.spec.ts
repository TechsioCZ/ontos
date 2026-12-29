import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { InvitationClaimProofReferenceSchema } from '../../shared/domain/invitation-contract.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import { CounterpartyAccessInvitationRefSchema } from '../../shared/resources/counterparty-access-invitation.ts';
import { makeCounterpartyInvitationRealm } from './counterparty-invitation-acceptance.ts';
import { makeEnrollmentAcceptanceFixture } from './enrollment-acceptance-fixture.ts';
import { makeAcceptanceGatewayIssuer } from './enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from './enrollment-application-composition.ts';
import { deployedInvitationOwner, readableContactPartyDouble } from './invitation-owner-deployment.ts';
import { invitationProofSealerLayer } from './invitation-proof-sealer.fixture.ts';

export const DELIVERY_TOPIC = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';

/**
 * The governed create, resend and revoke invitation Actions of the DEPLOYED default API over real PostgreSQL: the production
 * composition, Core's Action runtime, the owner overlay and the owner routines. Only the gateway issuer, the composition
 * source and the TEST seal secret are the fixture's. The default API builds its layers once per process, so one test
 * file deploys it once.
 */
export const deployedCounterpartyInvitationOwner = Effect.fnUntraced(function* deployedOwner() {
  const label = 'ccc-invitation-staging';
  // the deployment also needs Party Registry: Create and Resend ask it whether the inviter may use the contact
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
    'party-registry',
  ]);
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, snapshot.composition.revision);
  const owner = yield* deployedInvitationOwner(
    {
      fixture,
      gateway: yield* makeAcceptanceGatewayIssuer(`https://${label}.ontos.test`, label),
      label,
      realm: yield* makeCounterpartyInvitationRealm(fixture),
      snapshot,
    },
    readableContactPartyDouble,
  );
  return { ...owner, snapshot };
});

export type DeployedCounterpartyInvitationOwner = Effect.Success<
  ReturnType<typeof deployedCounterpartyInvitationOwner>
>;
export const ProofRowSchema = Schema.Struct({
  counterparty_resource_id: Schema.String,
  delivery_attempt_count: Schema.Finite,
  delivery_reference: Schema.String,
  delivery_state: Schema.String,
  expires_at: Schema.String,
  invitation_id: Schema.String,
  issue_action_invocation_id: Schema.String,
  lifecycle: Schema.String,
  proof_reference: Schema.String,
  sealed_delivery_material: Schema.String,
  secret_digest: Schema.String,
});
const decodeProofRows = Schema.decodeUnknownEffect(Schema.Array(ProofRowSchema));
export const CreatedInvitationBodySchema = Schema.Struct({
  invitation: Schema.Struct({
    invitationRef: CounterpartyAccessInvitationRefSchema,
    revision: Schema.Finite,
  }),
  outcome: Schema.String,
});

export const proofRows = (scenario: DeployedCounterpartyInvitationOwner) =>
  scenario.fixture.admin
    .execute(
      sql`select counterparty_resource_id, delivery_attempt_count, delivery_reference, delivery_state,
            to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
            invitation_id::text, issue_action_invocation_id::text, lifecycle, proof_reference,
            sealed_delivery_material, secret_digest
          from commerce_customer_context.counterparty_invitation_claim_proofs
          where tenant_id = ${scenario.realm.tenantId}::uuid order by created_at`,
      'objects',
    )
    .pipe(Effect.flatMap(decodeProofRows));

export const deliveryMessages = (scenario: DeployedCounterpartyInvitationOwner) =>
  scenario.fixture.admin.execute<{ readonly payload: unknown }>(
    sql`select payload_json as payload from core.outbox_messages
        where tenant_id = ${scenario.realm.tenantId}::uuid and topic = ${DELIVERY_TOPIC} order by created_at, 1`,
    'objects',
  );

/** Every table of Core and of this owner that holds the value anywhere in a row. */
export const tablesHolding = (scenario: DeployedCounterpartyInvitationOwner, value: string) =>
  Effect.gen(function* scan() {
    const tables = yield* scenario.fixture.admin.execute<{ readonly name: string }>(
      sql`select format('%I.%I', schemaname, tablename) as name from pg_catalog.pg_tables
          where schemaname in ('core', 'commerce_customer_context')`,
      'objects',
    );
    expect(tables.length).toBeGreaterThan(40);
    const holding = yield* Effect.forEach(
      tables,
      ({ name }) =>
        scenario.fixture.admin
          .execute<{ readonly found: boolean }>(
            sql`select exists(select 1 from ${sql.raw(name)} as entry where strpos(entry::text, ${value}) > 0) as found`,
            'objects',
          )
          .pipe(Effect.map(([row]) => (row?.found === true ? [name] : []))),
      { concurrency: 1 },
    );
    return holding.flat();
  });

export const openedProof = (scenario: DeployedCounterpartyInvitationOwner, row: typeof ProofRowSchema.Type) =>
  Effect.gen(function* open() {
    const sealer = Context.get(
      yield* Layer.build(invitationProofSealerLayer(scenario.sealSecret)),
      CounterpartyInvitationProofSealer,
    );
    return Redacted.value(
      yield* sealer.open(
        {
          counterpartyResourceId: row.counterparty_resource_id,
          deliveryMethod: 'VERIFIED_CONTACT_POINT',
          deliveryReference: row.delivery_reference,
          expiresAt: row.expires_at,
          invitationId: row.invitation_id,
          issueActionInvocationId: row.issue_action_invocation_id,
          legalEntityId: scenario.realm.legalEntityId,
          proofReference: yield* Schema.decodeEffect(InvitationClaimProofReferenceSchema)(row.proof_reference).pipe(
            Effect.orDie,
          ),
          storefrontResourceId: null,
          tenantId: scenario.realm.tenantId,
        },
        row.sealed_delivery_material,
      ),
    );
  }).pipe(Effect.scoped);

/**
 * Fails the transaction at the delivery message, and only once it holds the sealed proof: what rolls back is a staged one.
 */
export const refuseDeliveryAfterStaging = (scenario: DeployedCounterpartyInvitationOwner) =>
  Effect.gen(function* installRefusal() {
    const trigger = `ontos_test_refuse_delivery_${scenario.realm.tenantId.replaceAll('-', '')}`;
    const execute = (statement: string) => scenario.fixture.admin.execute(sql.raw(statement), 'objects');
    const remove = execute(`drop function if exists public.${trigger}() cascade`).pipe(Effect.asVoid, Effect.orDie);
    yield* Effect.addFinalizer(() => remove);
    yield* execute(`create function public.${trigger}() returns trigger language plpgsql security definer as $$
      begin
        if exists (select 1 from commerce_customer_context.counterparty_invitation_claim_proofs
                   where tenant_id = new.tenant_id and sealed_delivery_material is not null) then
          raise exception 'FICTIONAL outbox failure';
        end if;
        return new;
      end $$`);
    const ofThisDelivery = [`new.tenant_id = '${scenario.realm.tenantId}'`, `new.topic = '${DELIVERY_TOPIC}'`].join(
      ' and ',
    );
    yield* execute(
      `create trigger ${trigger} before insert on core.outbox_messages for each row
        when (${ofThisDelivery}) execute function public.${trigger}()`,
    );
    return remove;
  });
