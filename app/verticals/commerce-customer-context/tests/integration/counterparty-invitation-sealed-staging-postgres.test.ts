import { createHash, randomUUID } from 'node:crypto';

import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Context, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { HttpServer, HttpServerResponse } from 'effect/http';
import { expect, it, rs } from 'effect-rstest';

import { InvitationClaimProofReferenceSchema } from '../../shared/domain/invitation-contract.ts';
import defaultApi from '../../api/index.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import { CounterpartyAccessInvitationRefSchema } from '../../shared/resources/counterparty-access-invitation.ts';
import { INVITATION_PROOF_SEAL_KEY } from '../../src/integrations/invitation-proof-sealer.ts';
import {
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../support/counterparty-invitation-acceptance.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import {
  issueAcceptanceGatewayAssertion,
  makeAcceptanceGatewayIssuer,
} from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import { enrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import {
  invitationProofSealerLayer,
  invitationProofSealerLayerFor,
  testInvitationSealSecret,
} from '../support/invitation-proof-sealer.fixture.ts';

/**
 * #1661 (#326 D22 delta, acceptance 1-2): the sealed proof, its safe staging state, the reference-only delivery message
 * and the idempotent reply of the governed Action commit together or not at all, over real PostgreSQL and the deployed
 * default API. Nothing in this slice calls a provider. Every value is FICTIONAL.
 */

const DELIVERY_TOPIC = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';

/**
 * The governed create and resend invitation Actions of the DEPLOYED default API over real PostgreSQL: the production
 * composition, Core's Action runtime, the owner overlay and the owner routines. Only the gateway issuer, the composition
 * source and the TEST seal secret are the fixture's. The default API builds its layers once per process, so this file
 * deploys it once.
 */
const deployedOwner = Effect.fnUntraced(function* deployedOwner() {
  const label = 'ccc-invitation-staging';
  const snapshot = yield* enrollmentApplicationCompositionSnapshot;
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, snapshot.composition.revision);
  const realm = yield* makeCounterpartyInvitationRealm(fixture);
  const gateway = yield* makeAcceptanceGatewayIssuer(`https://${label}.ontos.test`, label);
  const snapshotDocument = yield* Schema.encodeEffect(
    Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
  )(snapshot);
  const sourceContext = yield* Layer.build(NodeHttpServer.layerTest);
  const source = Context.get(sourceContext, HttpServer.HttpServer);
  yield* source.serve(Effect.succeed(HttpServerResponse.text(snapshotDocument, { contentType: 'application/json' })));
  const sourceAddress = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Number }))(source.address);
  const sealSecret = testInvitationSealSecret();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      rs.unstubAllEnvs();
    }),
  );
  rs.stubEnv('ONTOS_GATEWAY_ISSUER', gateway.issuer);
  rs.stubEnv('ONTOS_GATEWAY_PUBLIC_JWKS', JSON.stringify({ keys: [gateway.publicJwk] }));
  rs.stubEnv('ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL', `http://127.0.0.1:${sourceAddress.port}/active-composition`);
  yield* grantTestTenantRoleAccess({
    ...(yield* environmentTestAccessTarget),
    holders: [
      {
        capabilityKeys: [
          'commerce.customer-context.counterparty-access-invitation.create',
          'commerce.customer-context.counterparty-access-invitation.resend',
        ],
        principalId: realm.inviterPrincipalId,
      },
    ],
    legalEntityIds: [realm.legalEntityId],
    tenantId: realm.tenantId,
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  rs.stubEnv(INVITATION_PROOF_SEAL_KEY, sealSecret);
  const runtime = defaultApi.createHandler();
  yield* Effect.addFinalizer(() => Effect.promise(async () => await runtime.dispose()));
  /** One governed invitation Action, asked by the inviting administrator's own portal session. */
  const runAction = Effect.fnUntraced(function* runAction(
    action: 'create-counterparty-access-invitation' | 'resend-counterparty-access-invitation',
    payload: Schema.Json,
    idempotencyKey: string,
  ) {
    const assertion = yield* issueAcceptanceGatewayAssertion(fixture.admin, gateway, 'commerce-customer-context', {
      authBindingId: realm.inviterAuthBindingId,
      authContextRef: `portal-session:${realm.inviterPrincipalId}`,
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'session',
      legalEntityId: realm.legalEntityId,
      principalId: realm.inviterPrincipalId,
      tenantId: realm.tenantId,
    });
    const response = yield* Effect.promise(
      async () =>
        await runtime.handler(
          new Request(`http://localhost:3020/commerce-customer-context/actions/${action}`, {
            body: JSON.stringify(payload),
            headers: {
              authorization: `Bearer ${assertion}`,
              'content-type': 'application/json',
              'idempotency-key': idempotencyKey,
              'x-correlation-id': `${label}-${randomUUID()}`,
            },
            method: 'POST',
          }),
        ),
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.Json)(
      yield* Effect.promise(async () => await response.json()),
    );
    return { body, status: response.status };
  });

  const counterpartyRef = {
    moduleId: 'party.registry',
    resourceId: realm.counterpartyResourceId,
    resourceType: 'party.registry.counterparty',
    tenantId: realm.tenantId,
  };

  /** A create payload whose expiry is a day ahead on the deployment's own database clock. */
  const createPayload = Effect.fnUntraced(function* createPayload(deliveryReference: string) {
    const [clock] = yield* fixture.admin.execute<{ readonly expires_at: string }>(
      sql`select to_char((statement_timestamp() + interval '1 day') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at`,
      'objects',
    );
    return {
      counterpartyRef,
      deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
      deliveryReference,
      expiresAt: clock?.expires_at ?? '',
      intendedPermissions: ['counterparty.purchase.submit'],
      reason: 'FICTIONAL invitation acceptance',
      scope: { kind: 'counterparty' as const },
    };
  });

  return { counterpartyRef, createPayload, fixture, realm, runAction, sealSecret };
});

type Scenario = Effect.Success<ReturnType<typeof deployedOwner>>;
type RealmScenario = Pick<Scenario, 'fixture' | 'realm'>;

const ProofRowSchema = Schema.Struct({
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
const CreatedBodySchema = Schema.Struct({
  invitation: Schema.Struct({
    invitationRef: CounterpartyAccessInvitationRefSchema,
    revision: Schema.Finite,
  }),
  outcome: Schema.String,
});

const proofRows = (scenario: Scenario) =>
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

const deliveryMessages = (scenario: Scenario) =>
  scenario.fixture.admin.execute<{ readonly payload: unknown }>(
    sql`select payload_json as payload from core.outbox_messages
        where tenant_id = ${scenario.realm.tenantId}::uuid and topic = ${DELIVERY_TOPIC} order by created_at, 1`,
    'objects',
  );

const ownedRowCounts = (scenario: RealmScenario) =>
  scenario.fixture.admin
    .execute<{ readonly invitations: number; readonly messages: number; readonly proofs: number }>(
      sql`select
            (select count(*)::int from commerce_customer_context.counterparty_access_invitations
              where tenant_id = ${scenario.realm.tenantId}::uuid) as invitations,
            (select count(*)::int from commerce_customer_context.counterparty_invitation_claim_proofs
              where tenant_id = ${scenario.realm.tenantId}::uuid) as proofs,
            (select count(*)::int from core.outbox_messages where tenant_id = ${scenario.realm.tenantId}::uuid) as messages`,
      'objects',
    )
    .pipe(Effect.map(([row]) => row));

/** Every table of Core and of this owner that holds the value anywhere in a row. */
const tablesHolding = (scenario: Scenario, value: string) =>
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

const openedProof = (scenario: Scenario, row: typeof ProofRowSchema.Type) =>
  Effect.gen(function* open() {
    const sealer = yield* CounterpartyInvitationProofSealer.pipe(
      Effect.provide(invitationProofSealerLayer(scenario.sealSecret)),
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
          proofReference: Schema.decodeSync(InvitationClaimProofReferenceSchema)(row.proof_reference),
          storefrontResourceId: null,
          tenantId: scenario.realm.tenantId,
        },
        row.sealed_delivery_material,
      ),
    );
  });

/** The owner staging routine asked again for the stored operation, as the runtime role in the operation's scope. */
const stageAgain = (
  scenario: Scenario,
  row: typeof ProofRowSchema.Type,
  change: { readonly digest?: string; readonly invocation?: string; readonly material: string },
) =>
  scenario.fixture.admin.transaction((transaction) =>
    Effect.gen(function* stage() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${scenario.realm.tenantId}, true),
              set_config('ontos.legal_entity_id', ${scenario.realm.legalEntityId}, true)`,
        'objects',
      );
      const [outcome] = yield* transaction.execute<{ readonly operation_outcome: string }>(
        sql`select operation_outcome from commerce_customer_context.stage_invitation_claim_proof_delivery(
              ${scenario.realm.tenantId}::uuid, ${scenario.realm.legalEntityId}::uuid, ${row.invitation_id}::uuid,
              ${row.proof_reference}, ${change.invocation ?? row.issue_action_invocation_id}::uuid,
              ${change.digest ?? row.secret_digest}, ${change.material})`,
        'objects',
      );
      return outcome?.operation_outcome;
    }),
  );

/**
 * Fails the transaction at the delivery message, and only once it holds the sealed proof: what rolls back is a staged one.
 */
const refuseDeliveryAfterStaging = (scenario: Scenario) =>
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

it.live(
  'commits the sealed proof with its reference-only message or nothing, replays without a second one and rotates on resend',
  () =>
    Effect.scoped(
      Effect.gen(function* sealedStaging() {
        const scenario = yield* deployedOwner();
        const { runAction } = scenario;
        const payload = yield* scenario.createPayload(`contact-point-${randomUUID()}`);
        const idempotencyKey = randomUUID();

        // A commit that fails after staging leaves no invitation, proof or message: nothing that could ever be released.
        const allowDelivery = yield* refuseDeliveryAfterStaging(scenario);
        const failed = yield* runAction('create-counterparty-access-invitation', payload, randomUUID());
        expect(failed.status).toBe(503);
        expect(yield* ownedRowCounts(scenario)).toEqual({ invitations: 0, messages: 0, proofs: 0 });
        yield* allowDelivery;

        const created = yield* runAction('create-counterparty-access-invitation', payload, idempotencyKey);
        expect(created).toMatchObject({ body: { outcome: 'CREATED' }, status: 200 });
        const { invitation } = yield* Schema.decodeUnknownEffect(CreatedBodySchema)(created.body);
        const [proof, ...otherProofs] = yield* proofRows(scenario);
        expect(otherProofs).toEqual([]);
        if (proof === undefined) {
          return yield* Effect.die('The governed create stored no proof');
        }
        expect(proof).toMatchObject({ delivery_attempt_count: 1, delivery_state: 'STAGED', lifecycle: 'ISSUED' });

        const [message, ...otherMessages] = yield* deliveryMessages(scenario);
        expect(otherMessages).toEqual([]);
        expect(message?.payload).toEqual({
          counterpartyRef: scenario.counterpartyRef,
          expiresAt: payload.expiresAt,
          invitationRef: invitation.invitationRef,
          issueActionInvocationId: proof.issue_action_invocation_id,
          issuedAt: expect.any(String),
          legalEntityId: scenario.realm.legalEntityId,
          proofReference: proof.proof_reference,
        });
        expect(JSON.stringify(message?.payload)).not.toContain(payload.deliveryReference);

        // The stored value opens to the proof whose digest the owner registered, and no row anywhere holds that proof.
        const rawProof = yield* openedProof(scenario, proof);
        expect(createHash('sha256').update(rawProof).digest('hex')).toBe(proof.secret_digest);
        expect(JSON.stringify(created.body)).not.toContain(rawProof);
        expect(JSON.stringify(created.body)).not.toContain(proof.proof_reference);
        expect(yield* tablesHolding(scenario, rawProof)).toEqual([]);

        // The same operation again: the committed reply, one proof and one delivery message.
        expect(yield* runAction('create-counterparty-access-invitation', payload, idempotencyKey)).toEqual(created);
        expect(yield* proofRows(scenario)).toEqual([proof]);
        expect(yield* deliveryMessages(scenario)).toHaveLength(1);

        // Staging identity: the identical proof replays, anything else is refused, and nothing is overwritten.
        const otherMaterial = 'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBB';
        expect(yield* stageAgain(scenario, proof, { material: otherMaterial })).toBe('REPLAYED');
        expect(yield* stageAgain(scenario, proof, { digest: '0'.repeat(64), material: otherMaterial })).toBe('INVALID');
        expect(yield* stageAgain(scenario, proof, { invocation: randomUUID(), material: otherMaterial })).toBe(
          'INVALID',
        );
        // The database itself holds the envelope form only: a raw proof cannot be written into the column at all.
        const plaintextWrite = yield* scenario.fixture.admin
          .execute(
            sql`update commerce_customer_context.counterparty_invitation_claim_proofs
                set sealed_delivery_material = ${rawProof} where tenant_id = ${scenario.realm.tenantId}::uuid`,
            'objects',
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(plaintextWrite)).toBe(true);
        expect(yield* proofRows(scenario)).toEqual([proof]);

        const resent = yield* runAction(
          'resend-counterparty-access-invitation',
          {
            counterpartyRef: scenario.counterpartyRef,
            expectedRevision: invitation.revision,
            invitationRef: invitation.invitationRef,
            scope: { kind: 'counterparty' },
          },
          randomUUID(),
        );
        expect(resent).toMatchObject({ body: { outcome: 'RESENT' }, status: 200 });
        const [earlier, replacement] = yield* proofRows(scenario);
        expect(earlier).toEqual({ ...proof, lifecycle: 'REVOKED' });
        expect(replacement).toMatchObject({ delivery_state: 'STAGED', lifecycle: 'ISSUED' });
        expect(replacement?.proof_reference).not.toBe(proof.proof_reference);
        const messages = yield* deliveryMessages(scenario);
        expect(messages).toHaveLength(2);
        expect(messages.map(({ payload: sent }) => sent)).toContainEqual(
          expect.objectContaining({ proofReference: replacement?.proof_reference }),
        );
        return yield* Effect.void;
      }),
    ),
  120_000,
);

it.live(
  'creates no invitation or proof when the deployment names no seal secret',
  () =>
    Effect.scoped(
      Effect.gen(function* unconfiguredSeal() {
        const snapshot = yield* enrollmentApplicationCompositionSnapshot;
        const fixture = yield* makeEnrollmentAcceptanceFixture(
          { tenantId: randomUUID() },
          snapshot.composition.revision,
        );
        const realm = yield* makeCounterpartyInvitationRealm(fixture);

        // the owner port inside its owner transaction, with the deployment's sealer and no secret
        const issued = yield* issueCounterpartyAccessInvitation(
          realm,
          { live: invitationProofSealerLayerFor({}), staged: [] },
          `contact-point-${randomUUID()}`,
        ).pipe(Effect.exit);

        expect(Exit.isFailure(issued)).toBe(true);
        expect(yield* ownedRowCounts({ fixture, realm })).toEqual({ invitations: 0, messages: 0, proofs: 0 });
      }),
    ),
  120_000,
);
