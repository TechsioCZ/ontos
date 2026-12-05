import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { recordInvitationCommunicationOutcome } from '../../src/invitation-communications/communication-outcome.ts';
import type { InvitationCommunicationObservation } from '../../src/invitation-communications/communication-outcome.ts';
import {
  counterpartyAccessOwnerRun,
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
} from '../support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import { enrollmentApplicationCompositionRevision } from '../support/enrollment-application-composition.ts';

/**
 * #1405 INV-COM-12 (HR-12): the owner records what Communications proved about an invitation's Communication Request on the
 * proof row of the invitation's own company, through the deployed routine over real PostgreSQL. Every value is FICTIONAL.
 */

const world = Effect.fnUntraced(function* world() {
  const revision = yield* enrollmentApplicationCompositionRevision;
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, revision);
  const realm = yield* makeCounterpartyInvitationRealm(fixture);
  const capture = makeCapturingCounterpartyInvitationProofSealer();
  yield* issueCounterpartyAccessInvitation(realm, capture, `contact-point-${randomUUID()}`);
  const sealed = capture.staged.at(-1);
  if (sealed === undefined) {
    return yield* Effect.die('The owner sealed no proof');
  }
  const { invitationId, proofReference } = sealed.binding;

  /** One observation, recorded by one owner transaction of `asking` (the invitation's own scope by default). */
  const record = (
    observation: InvitationCommunicationObservation,
    target?: { readonly invitationId: string; readonly proofReference: string },
    asking?: CounterpartyInvitationRealm,
  ) =>
    Effect.gen(function* recordInScope() {
      const owner = yield* counterpartyAccessOwnerRun(asking ?? realm);
      const subject = target ?? { invitationId, proofReference };
      return yield* owner.run((invoker) =>
        recordInvitationCommunicationOutcome(invoker, { ...subject, observation }).pipe(Effect.orDie),
      );
    });

  const outcome = fixture.admin
    .transaction((transaction) =>
      transaction.execute<{
        readonly communication_outcome: string | null;
        readonly communication_outcome_codes: string | null;
        readonly has_observed_at: boolean;
      }>(
        sql`select communication_outcome, communication_outcome_codes,
                   communication_outcome_observed_at is not null as has_observed_at
              from commerce_customer_context.counterparty_invitation_claim_proofs
             where tenant_id = ${realm.tenantId} and proof_reference = ${proofReference}`,
        'objects',
      ),
    )
    .pipe(Effect.orDie);

  /** A write that bypasses the routine, as only the database owner could make it: the check alone decides it. */
  const ownerWrite = (outcomeValue: string | null, codes: string | null, observed: boolean) =>
    fixture.admin
      .transaction((transaction) =>
        transaction.execute(
          sql`update commerce_customer_context.counterparty_invitation_claim_proofs
                 set communication_outcome = ${outcomeValue},
                     communication_outcome_codes = ${codes},
                     communication_outcome_observed_at = ${observed ? sql`clock_timestamp()` : sql`null`}
               where tenant_id = ${realm.tenantId} and proof_reference = ${proofReference}`,
          'objects',
        ),
      )
      .pipe(Effect.exit);

  return { fixture, invitationId, outcome, ownerWrite, proofReference, realm, record };
});

describe('the invitation communication outcome record', () => {
  it.live(
    'records the latest observation on the proof of the invitation company only',
    () =>
      Effect.scoped(
        Effect.gen(function* records() {
          const { fixture, invitationId, outcome, proofReference, realm, record } = yield* world();
          expect(yield* outcome).toStrictEqual([
            { communication_outcome: null, communication_outcome_codes: null, has_observed_at: false },
          ]);

          expect(yield* record({ codes: [], final: false, outcome: 'NOT_SUBMITTED' })).toBe('RECORDED');
          expect(yield* outcome).toStrictEqual([
            { communication_outcome: 'NOT_SUBMITTED', communication_outcome_codes: null, has_observed_at: true },
          ]);
          expect(
            yield* record({ codes: ['RECOVERY_NOT_CONTINUED', 'NoAddress'], final: true, outcome: 'FAILED' }),
          ).toBe('RECORDED');
          expect(yield* outcome).toStrictEqual([
            {
              communication_outcome: 'FAILED',
              communication_outcome_codes: 'RECOVERY_NOT_CONTINUED,NoAddress',
              has_observed_at: true,
            },
          ]);

          // another proof, another invitation, another company and another Tenant hold nothing of it and learn nothing
          const sent = { codes: ['PROVIDER_ACCEPTED'], final: false, outcome: 'SENT' } as const;
          expect(yield* record(sent, { invitationId, proofReference: randomUUID() })).toBe('NOT_FOUND');
          expect(yield* record(sent, { invitationId: randomUUID(), proofReference })).toBe('NOT_FOUND');
          expect(yield* record(sent, { invitationId, proofReference }, { ...realm, legalEntityId: randomUUID() })).toBe(
            'NOT_FOUND',
          );
          const foreignTenant = yield* makeEnrollmentAcceptanceFixture(
            { tenantId: randomUUID() },
            fixture.compositionRevision,
          );
          const foreignRealm = yield* makeCounterpartyInvitationRealm(foreignTenant);
          expect(yield* record(sent, { invitationId, proofReference }, foreignRealm)).toBe('NOT_FOUND');
          expect((yield* outcome)[0]?.communication_outcome).toBe('FAILED');
          return yield* Effect.void;
        }),
      ),
    120_000,
  );

  it.live(
    'holds only a closed outcome, closed codes and an observation instant',
    () =>
      Effect.scoped(
        Effect.gen(function* checks() {
          const { outcome, ownerWrite } = yield* world();
          const refused: readonly [string | null, string | null, boolean][] = [
            ['DELIVERED', null, true],
            ['SENT', null, false],
            [null, 'PROVIDER_ACCEPTED', false],
            [null, null, true],
            ['FAILED', 'an address@example.test', true],
            ['FAILED', 'A,', true],
            ['FAILED', `A${'b'.repeat(80)}`, true],
            ['FAILED', Array.from({ length: 33 }, (_unused, index) => `CODE_${index}`).join(','), true],
          ];
          for (const [value, codes, observed] of refused) {
            expect(Exit.isFailure(yield* ownerWrite(value, codes, observed))).toBe(true);
          }
          expect(Exit.isSuccess(yield* ownerWrite('UNCERTAIN', 'INDETERMINATE,Bounce_2', true))).toBe(true);
          expect(Exit.isSuccess(yield* ownerWrite(null, null, false))).toBe(true);
          expect((yield* outcome)[0]?.communication_outcome).toBeNull();
          return yield* Effect.void;
        }),
      ),
    120_000,
  );
});
