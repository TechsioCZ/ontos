import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Context, Layer, Deferred, Effect, Exit, Fiber, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AccessInstantSchema } from '../../shared/domain/access-contract.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import { releaseCounterpartyInvitationProof } from '../../src/services/counterparty-invitation-release.service.ts';
import type { CounterpartyInvitationReleaseSubject } from '../../src/persistence/invitation-claim-authority-persistence.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
  prepareCounterpartyInvitationClaimPayload,
  withCounterpartyAccessPort,
} from '../support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import { enrollmentApplicationCompositionRevision } from '../support/enrollment-application-composition.ts';

/**
 * #1662 (#326 D22 delta, acceptance 2-4): the owner releases the original proof only for the exact, committed and Current
 * invitation operation, judged over real PostgreSQL by the deployed routines. Every value is FICTIONAL.
 */

const world = Effect.fnUntraced(function* world() {
  const revision = yield* enrollmentApplicationCompositionRevision;
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, revision);
  const realm = yield* makeCounterpartyInvitationRealm(fixture);
  const capture = makeCapturingCounterpartyInvitationProofSealer();
  const owner = yield* counterpartyAccessOwnerRun(realm);

  /** The owner's release answer, asked by one owner transaction of `asking` (the invitation's own scope by default). */
  const release = (subject: CounterpartyInvitationReleaseSubject, asking: CounterpartyInvitationRealm = realm) =>
    Effect.gen(function* releaseInScope() {
      const scoped = asking === realm ? owner : yield* counterpartyAccessOwnerRun(asking);
      const sealer = yield* Layer.build(capture.live).pipe(Effect.map(Context.get(CounterpartyInvitationProofSealer)));
      return yield* scoped.run((transaction) =>
        releaseCounterpartyInvitationProof(
          transaction,
          { legalEntityId: asking.legalEntityId, tenantId: asking.tenantId },
          subject,
          sealer,
        ).pipe(Effect.result),
      );
    });

  const latest = () => {
    const sealed = capture.staged.at(-1);
    if (sealed === undefined) {
      return Effect.die('The owner sealed no proof');
    }
    const { binding, secret } = sealed;
    return Effect.succeed({
      secret,
      subject: {
        counterpartyResourceId: binding.counterpartyResourceId,
        invitationId: binding.invitationId,
        issueActionInvocationId: binding.issueActionInvocationId,
        proofReference: binding.proofReference,
        storefrontResourceId: binding.storefrontResourceId,
      } satisfies CounterpartyInvitationReleaseSubject,
    });
  };

  const issue = Effect.gen(function* issueInvitation() {
    const invitation = yield* issueCounterpartyAccessInvitation(realm, capture, `contact-point-${randomUUID()}`);
    return { ...(yield* latest()), invitation };
  });

  /** An owner-role statement that stands for a fact another operation would have committed. */
  const asDatabaseOwner = (statement: ReturnType<typeof sql>) =>
    fixture.admin
      .transaction((transaction) =>
        transaction
          .execute(sql`set local session_replication_role = 'replica'`, 'objects')
          .pipe(Effect.andThen(() => transaction.execute(statement, 'objects'))),
      )
      .pipe(Effect.asVoid, Effect.orDie);

  return { asDatabaseOwner, capture, fixture, issue, latest, owner, realm, release };
});

const UNCONFIRMED = Result.succeed({ kind: 'UNCONFIRMED' } as const);
const refusedAs = (reason: string) => Result.succeed({ kind: 'REFUSED', reason });

describe('the invitation owner release', () => {
  it.live(
    'releases the original proof only for the exact binding of the committed operation',
    () =>
      Effect.gen(function* exactBinding() {
        const { fixture, issue, realm, release } = yield* world();
        const first = yield* issue;
        const second = yield* issue;

        const released = yield* release(first.subject);
        if (Result.isFailure(released) || released.success.kind !== 'RELEASED') {
          return yield* Effect.die('The committed, Current proof was not released');
        }
        expect(Redacted.value(released.success.proof)).toBe(first.secret);
        expect(released.success).toMatchObject({ deliveryMethod: 'VERIFIED_CONTACT_POINT' });
        expect(JSON.stringify(released)).not.toContain(first.secret);
        // asking again changes nothing and answers the same
        expect(yield* release(first.subject)).toEqual(released);

        const foreignBindings: readonly Partial<CounterpartyInvitationReleaseSubject>[] = [
          { invitationId: second.subject.invitationId },
          { issueActionInvocationId: randomUUID() },
          { counterpartyResourceId: `counterparty-${randomUUID()}` },
          { storefrontResourceId: 'another-storefront' },
        ];
        yield* Effect.forEach(
          foreignBindings,
          (foreign) =>
            release({ ...first.subject, ...foreign }).pipe(
              Effect.map((answer) => expect(answer).toEqual(refusedAs('BINDING_MISMATCH'))),
            ),
          { concurrency: 1, discard: true },
        );
        expect(yield* release({ ...first.subject, proofReference: randomUUID() })).toEqual(UNCONFIRMED);

        // another Legal Entity and another Tenant see no such committed operation, and learn nothing about it
        expect(yield* release(first.subject, { ...realm, legalEntityId: randomUUID() })).toEqual(UNCONFIRMED);
        const foreignTenant = yield* makeEnrollmentAcceptanceFixture(
          { tenantId: randomUUID() },
          fixture.compositionRevision,
        );
        const foreignRealm = yield* makeCounterpartyInvitationRealm(foreignTenant);
        expect(yield* release(first.subject, foreignRealm)).toEqual(UNCONFIRMED);
        return yield* Effect.void;
      }),
    120_000,
  );

  it.live(
    '#2493: releases the invitation of a B2B approval although the approver manages no access of the company',
    () =>
      Effect.gen(function* approvedRegistration() {
        const revision = yield* enrollmentApplicationCompositionRevision;
        const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, revision);
        const realm = yield* makeCounterpartyInvitationRealm(fixture, `counterparty-${randomUUID()}`, false);
        const capture = makeCapturingCounterpartyInvitationProofSealer();
        const owner = yield* counterpartyAccessOwnerRun(realm);
        const sealer = yield* Layer.build(capture.live).pipe(
          Effect.map(Context.get(CounterpartyInvitationProofSealer)),
        );
        const releaseOf = (contactRule: 'B2B_APPROVAL' | 'PARTY_READ') =>
          owner
            .run((transaction) =>
              withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
                port.createInvitation({
                  ...counterpartyInvitationOwnerRequest(realm),
                  actionInvocationId: randomUUID(),
                  contactRule,
                  deliveryMethod: 'VERIFIED_CONTACT_POINT',
                  deliveryReference: `contact-point-${randomUUID()}`,
                  intendedPermissions: ['counterparty.purchase.submit'],
                  reason: 'FICTIONAL approval acceptance',
                }),
              ).pipe(
                Effect.orDie,
                Effect.andThen(() => {
                  const binding = capture.staged.at(-1)?.binding;
                  return binding === undefined ? Effect.die('The owner sealed no proof') : Effect.succeed(binding);
                }),
              ),
            )
            .pipe(
              Effect.flatMap((binding) =>
                owner.run((transaction) =>
                  releaseCounterpartyInvitationProof(transaction, realm, binding, sealer).pipe(Effect.result),
                ),
              ),
            );
        expect(yield* releaseOf('B2B_APPROVAL')).toMatchObject({ success: { kind: 'RELEASED' } });
        expect(yield* releaseOf('PARTY_READ')).toEqual(refusedAs('AUTHORITY_LOST'));
      }),
    120_000,
  );

  it.live(
    'gives an invitation without a chosen end the full 7 days on the database clock',
    () =>
      Effect.gen(function* databaseLifetime() {
        const { capture, owner, realm } = yield* world();
        const { invitation } = yield* owner.run((transaction) =>
          withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
            port.createInvitation({
              ...counterpartyInvitationOwnerRequest(realm),
              actionInvocationId: randomUUID(),
              deliveryMethod: 'VERIFIED_CONTACT_POINT',
              deliveryReference: `contact-point-${randomUUID()}`,
              intendedPermissions: ['counterparty.purchase.submit'],
              reason: 'FICTIONAL database lifetime',
            }),
          ).pipe(Effect.orDie),
        );
        const lifetime = Date.parse(invitation.expiresAt) - Date.parse(invitation.createdAt);
        // `created_at` is the start of the transaction and the lifetime runs from the statement after it.
        expect(lifetime).toBeGreaterThanOrEqual(7 * 86_400_000);
        expect(lifetime).toBeLessThan(7 * 86_400_000 + 60_000);
      }),
    120_000,
  );

  it.live(
    'keeps work that is not committed unconfirmed, releases it once committed and never after a rollback',
    () =>
      Effect.gen(function* committedOnly() {
        const { capture, latest, owner, realm, release } = yield* world();
        const expiresAt = yield* Schema.decodeUnknownEffect(AccessInstantSchema)(yield* owner.expiryInOneDay);
        const createHeld = (after: Effect.Effect<void>) =>
          owner.run((transaction) =>
            withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
              port.createInvitation({
                ...counterpartyInvitationOwnerRequest(realm),
                actionInvocationId: randomUUID(),
                deliveryMethod: 'VERIFIED_CONTACT_POINT',
                deliveryReference: `contact-point-${randomUUID()}`,
                expiresAt,
                intendedPermissions: ['counterparty.purchase.submit'],
                reason: 'FICTIONAL release acceptance',
              }),
            ).pipe(
              Effect.orDie,
              Effect.andThen(() => after),
            ),
          );

        const staged = yield* Deferred.make<boolean>();
        const commit = yield* Deferred.make<boolean>();
        const issuing = yield* createHeld(
          Deferred.succeed(staged, true).pipe(
            Effect.andThen(() => Deferred.await(commit)),
            Effect.asVoid,
          ),
        ).pipe(Effect.forkChild);
        yield* Effect.addFinalizer(() => Deferred.succeed(commit, true).pipe(Effect.asVoid));
        yield* Deferred.await(staged);
        const { secret, subject } = yield* latest();
        expect(yield* release(subject)).toEqual(UNCONFIRMED);

        yield* Deferred.succeed(commit, true);
        yield* Fiber.join(issuing);
        const committed = yield* release(subject);
        expect(Result.isSuccess(committed) && committed.success.kind).toBe('RELEASED');
        if (Result.isSuccess(committed) && committed.success.kind === 'RELEASED') {
          expect(Redacted.value(committed.success.proof)).toBe(secret);
        }
      }),
    120_000,
  );

  it.live(
    'never releases a proof whose issuing transaction rolled back',
    () =>
      Effect.gen(function* rolledBack() {
        const { capture, latest, owner, realm, release } = yield* world();
        const expiresAt = yield* Schema.decodeUnknownEffect(AccessInstantSchema)(yield* owner.expiryInOneDay);
        const rollback = yield* owner
          .run((transaction) =>
            withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
              port.createInvitation({
                ...counterpartyInvitationOwnerRequest(realm),
                actionInvocationId: randomUUID(),
                deliveryMethod: 'VERIFIED_CONTACT_POINT',
                deliveryReference: `contact-point-${randomUUID()}`,
                expiresAt,
                intendedPermissions: ['counterparty.purchase.submit'],
                reason: 'FICTIONAL release acceptance',
              }),
            ).pipe(
              Effect.orDie,
              Effect.andThen(() => Effect.die('FICTIONAL failure before commit')),
            ),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(rollback)).toBe(true);

        expect(yield* release((yield* latest()).subject)).toEqual(UNCONFIRMED);
      }),
    120_000,
  );

  it.live(
    '#1664: the same operation retried after a rollback seals another proof, and the earlier one is never released by it',
    () =>
      Effect.gen(function* retriedWithAnotherProof() {
        const { capture, latest, owner, realm, release } = yield* world();
        const expiresAt = yield* Schema.decodeUnknownEffect(AccessInstantSchema)(yield* owner.expiryInOneDay);
        const operation = {
          ...counterpartyInvitationOwnerRequest(realm),
          actionInvocationId: randomUUID(),
          deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
          deliveryReference: `contact-point-${randomUUID()}`,
          expiresAt,
          intendedPermissions: ['counterparty.purchase.submit'] as const,
          reason: 'FICTIONAL release acceptance',
        };
        const create = (after: Effect.Effect<void>) =>
          owner.run((transaction) =>
            withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
              port.createInvitation(operation),
            ).pipe(
              Effect.orDie,
              Effect.andThen(() => after),
            ),
          );
        yield* create(Effect.die('FICTIONAL failure before commit')).pipe(Effect.exit);
        const rolledBack = yield* latest();
        yield* create(Effect.void);
        const retried = yield* latest();

        expect(retried.subject.proofReference).not.toBe(rolledBack.subject.proofReference);
        expect(retried.subject.issueActionInvocationId).toBe(rolledBack.subject.issueActionInvocationId);
        const released = yield* release(retried.subject);
        expect(Result.isSuccess(released) && released.success.kind).toBe('RELEASED');
        // the new confirmation says nothing about the proof of the transaction that never committed
        expect(yield* release(rolledBack.subject)).toEqual(UNCONFIRMED);
        expect(yield* release({ ...retried.subject, proofReference: rolledBack.subject.proofReference })).toEqual(
          UNCONFIRMED,
        );
      }),
    120_000,
  );

  it.live(
    'refuses a revoked, rotated, expired or redeemed proof and a proof whose inviter lost the authority',
    () =>
      Effect.gen(function* refusals() {
        const { asDatabaseOwner, capture, fixture, issue, latest, owner, realm, release } = yield* world();
        const request = counterpartyInvitationOwnerRequest(realm);
        const mutation = (invitationId: string, expectedRevision: number) => ({
          ...request,
          actionInvocationId: randomUUID(),
          expectedRevision,
          invitationRef: {
            moduleId: 'commerce.customer-context' as const,
            resourceId: invitationId,
            resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
            tenantId: realm.tenantId,
          },
          reason: 'FICTIONAL release acceptance',
        });

        const revoked = yield* issue;
        yield* owner.run((transaction) =>
          withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
            port.revokeInvitation(mutation(revoked.invitation.invitationId, revoked.invitation.revision)),
          ).pipe(Effect.orDie),
        );
        expect(yield* release(revoked.subject)).toEqual(refusedAs('REVOKED'));

        // the open invitation the later cases rotate and redeem
        const rotated = yield* issue;
        yield* owner.run((transaction) =>
          withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
            port.resendInvitation(mutation(rotated.invitation.invitationId, rotated.invitation.revision)),
          ).pipe(Effect.orDie),
        );
        const replacement = yield* latest();
        expect(yield* release(rotated.subject)).toEqual(refusedAs('SUPERSEDED'));
        const replaced = yield* release(replacement.subject);
        expect(Result.isSuccess(replaced) && replaced.success.kind).toBe('RELEASED');

        // the inviting administrator no longer manages the Counterparty's access
        yield* asDatabaseOwner(
          sql`update commerce_customer_context.counterparty_commerce_access_grants set permission_code = 'counterparty.access.read'
                where tenant_id = ${realm.tenantId}::uuid and principal_id = ${realm.inviterPrincipalId}::uuid`,
        );
        expect(yield* release(replacement.subject)).toEqual(refusedAs('AUTHORITY_LOST'));
        // #1665: judging a refused proof creates no grant and no claim; the one grant is the inviter's own
        const written = yield* fixture.admin
          .execute<{ readonly claims: number; readonly grants: number }>(
            sql`select
                    (select count(*)::int from commerce_customer_context.counterparty_invitation_claim_attempts
                     where tenant_id = ${realm.tenantId}::uuid) as claims,
                    (select count(*)::int from commerce_customer_context.counterparty_commerce_access_grants
                     where tenant_id = ${realm.tenantId}::uuid) as grants`,
            'objects',
          )
          .pipe(Effect.orDie);
        expect(written).toEqual([{ claims: 0, grants: 1 }]);
        yield* asDatabaseOwner(
          sql`update commerce_customer_context.counterparty_commerce_access_grants set permission_code = 'counterparty.access.manage'
                where tenant_id = ${realm.tenantId}::uuid and principal_id = ${realm.inviterPrincipalId}::uuid`,
        );

        // a proof staged before sealed storage has nothing to release and nothing that proves it invalid
        yield* asDatabaseOwner(
          sql`update commerce_customer_context.counterparty_invitation_claim_proofs set sealed_delivery_material = null
                where tenant_id = ${realm.tenantId}::uuid and proof_reference = ${replacement.subject.proofReference}`,
        );
        expect(yield* release(replacement.subject)).toEqual(UNCONFIRMED);

        yield* prepareCounterpartyInvitationClaimPayload(fixture, realm, {
          claimProofReference: replacement.subject.proofReference,
          invitationId: replacement.subject.invitationId,
          secret: replacement.secret,
        });
        expect(yield* release(replacement.subject)).toEqual(refusedAs('CLAIMED'));
      }),
    120_000,
  );

  it.live(
    'refuses a proof past its expiry, whether or not the expiry has been recorded yet',
    () =>
      Effect.gen(function* expired() {
        const { asDatabaseOwner, issue, realm, release } = yield* world();
        const invitation = yield* issue;
        // the same instant on the invitation and its proof, already past on the database clock
        yield* asDatabaseOwner(
          sql`with passed as (
                  update commerce_customer_context.counterparty_access_invitations
                  set expires_at = date_trunc('milliseconds', statement_timestamp()) - interval '1 second'
                  where tenant_id = ${realm.tenantId}::uuid returning expires_at
                )
                update commerce_customer_context.counterparty_invitation_claim_proofs as proof
                set expires_at = passed.expires_at, created_at = passed.expires_at - interval '1 second'
                from passed where proof.tenant_id = ${realm.tenantId}::uuid`,
        );
        expect(yield* release(invitation.subject)).toEqual(refusedAs('EXPIRED'));
        yield* asDatabaseOwner(
          sql`update commerce_customer_context.counterparty_access_invitations set lifecycle = 'EXPIRED'
                where tenant_id = ${realm.tenantId}::uuid`,
        );
        expect(yield* release(invitation.subject)).toEqual(refusedAs('EXPIRED'));
      }),
    120_000,
  );
});
