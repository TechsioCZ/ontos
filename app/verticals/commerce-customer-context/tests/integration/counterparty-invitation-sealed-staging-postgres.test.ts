import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { attemptUnavailable } from '../../src/enrollment/attempts/errors.ts';
import {
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../support/counterparty-invitation-acceptance.ts';
import {
  CreatedInvitationBodySchema,
  deployedCounterpartyInvitationOwner,
  deliveryMessages,
  openedProof,
  proofRows,
  refuseDeliveryAfterStaging,
  tablesHolding,
} from '../support/counterparty-invitation-deployed-owner.spec.ts';
import type {
  DeployedCounterpartyInvitationOwner,
  ProofRowSchema,
} from '../support/counterparty-invitation-deployed-owner.spec.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import { enrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { invitationProofSealerLayerFor } from '../support/invitation-proof-sealer.fixture.ts';

/**
 * #1661 (#326 D22 delta, acceptance 1-2): the sealed proof, its safe staging state, the reference-only delivery message
 * and the idempotent reply of the governed Action commit together or not at all, over real PostgreSQL and the deployed
 * default API. Nothing in this slice calls a provider. Every value is FICTIONAL.
 */

type Scenario = DeployedCounterpartyInvitationOwner;
type RealmScenario = Pick<Scenario, 'fixture' | 'realm'>;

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

/** The owner staging routine asked again for the stored operation, as the runtime role in the operation's scope. */
const stageAgain = (
  scenario: Scenario,
  row: typeof ProofRowSchema.Type,
  change: { readonly digest?: string; readonly invocation?: string; readonly material: string },
) =>
  scenario.fixture.runRequestScoped((execute) =>
    Effect.gen(function* stage() {
      // The request fixture installs the Tenant; the invitation also belongs to one selling company.
      yield* execute(sql`select set_config('ontos.legal_entity_id', ${scenario.realm.legalEntityId}, true)`);
      const [outcome] = yield* execute(
        sql`select operation_outcome from commerce_customer_context.stage_invitation_claim_proof_delivery(
              ${scenario.realm.tenantId}::uuid, ${scenario.realm.legalEntityId}::uuid, ${row.invitation_id}::uuid,
              ${row.proof_reference}, ${change.invocation ?? row.issue_action_invocation_id}::uuid,
              ${change.digest ?? row.secret_digest}, ${change.material}, 'COMPANY_TIE')`,
      );
      return (yield* Schema.decodeUnknownEffect(Schema.Struct({ operation_outcome: Schema.String }))(outcome).pipe(
        Effect.mapError((cause) => attemptUnavailable('Invalid invitation proof staging outcome', undefined, cause)),
      )).operation_outcome;
    }),
  );

it.live(
  'commits the sealed proof with its reference-only message or nothing, replays without a second one and rotates on resend',
  () =>
    Effect.scoped(
      Effect.gen(function* sealedStaging() {
        const scenario = yield* deployedCounterpartyInvitationOwner();
        const { runAction } = scenario;
        const payload = yield* scenario.createPayload(`${randomUUID()}:1`);
        const idempotencyKey = randomUUID();

        // A commit that fails after staging leaves no invitation, proof or message: nothing that could ever be released.
        const allowDelivery = yield* refuseDeliveryAfterStaging(scenario);
        const failed = yield* runAction('create-counterparty-access-invitation', payload, randomUUID());
        expect(failed.status).toBe(503);
        expect(yield* ownedRowCounts(scenario)).toEqual({ invitations: 0, messages: 0, proofs: 0 });
        yield* allowDelivery;

        const created = yield* runAction('create-counterparty-access-invitation', payload, idempotencyKey);
        expect(created).toMatchObject({ body: { outcome: 'CREATED' }, status: 200 });
        const { invitation } = yield* Schema.decodeUnknownEffect(CreatedInvitationBodySchema)(created.body);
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
          `${randomUUID()}:1`,
        ).pipe(Effect.exit);

        expect(Exit.isFailure(issued)).toBe(true);
        expect(yield* ownedRowCounts({ fixture, realm })).toEqual({ invitations: 0, messages: 0, proofs: 0 });
      }),
    ),
  120_000,
);
