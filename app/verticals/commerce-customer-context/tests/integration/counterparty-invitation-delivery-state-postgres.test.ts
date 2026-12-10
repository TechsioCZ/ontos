import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { recordInvitationCommunicationOutcome } from '../../src/invitation-communications/communication-outcome.ts';
import type { InvitationCommunicationObservation } from '../../src/invitation-communications/communication-outcome.ts';
import { readInvitationDeliveryForScope } from '../../src/persistence/invitation-delivery-persistence.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  issueCounterpartyAccessInvitation,
  makeCounterpartyInvitationRealm,
  withCounterpartyAccessPort,
} from '../support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import { enrollmentApplicationCompositionRevision } from '../support/enrollment-application-composition.ts';

/**
 * #326 / #1405 INV-COM-12: the invitation Read states the delivery the owner recorded for the invitation's NEWEST proof,
 * through the deployed `read_invitation_delivery_state` routine over real PostgreSQL. The outcomes are written through
 * the owner's own writer routine (`record_invitation_communication_outcome`), the one the outcome observer worker calls.
 * Every value is FICTIONAL.
 */

const world = Effect.fnUntraced(function* world() {
  const revision = yield* enrollmentApplicationCompositionRevision;
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, revision);
  const realm = yield* makeCounterpartyInvitationRealm(fixture);
  const capture = makeCapturingCounterpartyInvitationProofSealer();
  const issued = yield* issueCounterpartyAccessInvitation(realm, capture, `contact-point-${randomUUID()}`);
  const proofOf = () => {
    const sealed = capture.staged.at(-1);
    if (sealed === undefined) {
      throw new Error('The owner sealed no proof');
    }
    return sealed.binding.proofReference;
  };

  /** One observation on the invitation's newest proof, or on the named one, written by the owner's writer routine. */
  const record = (observation: InvitationCommunicationObservation, proofReference: string = proofOf()) =>
    Effect.gen(function* recordInScope() {
      const owner = yield* counterpartyAccessOwnerRun(realm);
      return yield* owner.run((invoker) =>
        recordInvitationCommunicationOutcome(invoker, {
          invitationId: issued.invitationId,
          observation,
          proofReference,
        }).pipe(Effect.orDie),
      );
    });

  /** What the invitation Read states, as the owner transaction of `asking` (the invitation's own scope by default). */
  const read = (
    asking: CounterpartyInvitationRealm = realm,
    target?: { readonly counterpartyResourceId: string; readonly invitationId: string },
  ) =>
    Effect.gen(function* readInScope() {
      const owner = yield* counterpartyAccessOwnerRun(asking);
      const subject = target ?? {
        counterpartyResourceId: realm.counterpartyResourceId,
        invitationId: issued.invitationId,
      };
      return yield* owner.run((invoker) => readInvitationDeliveryForScope(invoker, subject).pipe(Effect.orDie));
    });

  /** A resend: another proof is sealed for the same invitation. */
  const resend = Effect.gen(function* resendInvitation() {
    const owner = yield* counterpartyAccessOwnerRun(realm);
    yield* owner.run((invoker) =>
      withCounterpartyAccessPort(realm, invoker, capture.live, (port) =>
        port.resendInvitation({
          ...counterpartyInvitationOwnerRequest(realm),
          actionInvocationId: randomUUID(),
          expectedRevision: issued.revision,
          invitationRef: {
            moduleId: 'commerce.customer-context' as const,
            resourceId: issued.invitationId,
            resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
            tenantId: realm.tenantId,
          },
          reason: 'FICTIONAL delivery state acceptance',
        }),
      ).pipe(Effect.orDie),
    );
  });

  return { fixture, issued, proofOf, read, realm, record, resend };
});

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

describe('the invitation delivery state as the owner reads it', () => {
  it.live(
    'states nothing observed, then each recorded outcome as the owner holds it, never a delivery',
    () =>
      Effect.scoped(
        Effect.gen(function* states() {
          const { read, record } = yield* world();
          expect(yield* read()).toStrictEqual({ state: 'NOT_OBSERVED' });

          const cases = [
            [{ codes: [], final: false, outcome: 'NOT_SUBMITTED' }, 'NOT_SUBMITTED'],
            [{ codes: [], final: false, outcome: 'PENDING' }, 'PENDING'],
            [{ codes: ['PROVIDER_ACCEPTED'], final: false, outcome: 'SENT' }, 'PROVIDER_ACCEPTED'],
            [{ codes: ['NoAddress'], final: true, outcome: 'NOT_SENT' }, 'NOT_SENT'],
            [{ codes: ['RECOVERY_NOT_CONTINUED', 'NoAddress'], final: true, outcome: 'FAILED' }, 'FAILED'],
            [{ codes: ['INDETERMINATE'], final: false, outcome: 'UNCERTAIN' }, 'UNCERTAIN'],
          ] as const satisfies readonly (readonly [InvitationCommunicationObservation, string])[];
          for (const [observation, state] of cases) {
            expect(yield* record(observation)).toBe('RECORDED');
            const delivery = yield* read();
            expect(delivery.state).toBe(state);
            // the answer is the state and the instant it was observed: no code, no proof, no address, no reference
            expect(Object.keys(delivery).toSorted()).toStrictEqual(['observedAt', 'state']);
            expect(delivery.observedAt).toMatch(ISO_INSTANT);
            expect(JSON.stringify(delivery)).not.toMatch(/NoAddress|INDETERMINATE|contact-point|proof/iu);
            expect(delivery.state).not.toBe('DELIVERED');
          }
          return yield* Effect.void;
        }),
      ),
    120_000,
  );

  it.live(
    'speaks only for the newest proof: a resend replaces the record and an older proof states no later send',
    () =>
      Effect.scoped(
        Effect.gen(function* resends() {
          const { proofOf, read, record, resend } = yield* world();
          const first = proofOf();
          expect(yield* record({ codes: ['PROVIDER_ACCEPTED'], final: false, outcome: 'SENT' })).toBe('RECORDED');
          expect((yield* read()).state).toBe('PROVIDER_ACCEPTED');

          yield* resend;
          expect(proofOf()).not.toBe(first);
          // the new message has no recorded outcome yet, so nothing is stated, not the earlier message's acceptance
          expect(yield* read()).toStrictEqual({ state: 'NOT_OBSERVED' });

          // a late outcome of the earlier proof changes nothing about the newest message
          yield* record({ codes: ['NoAddress'], final: true, outcome: 'FAILED' }, first);
          expect(yield* read()).toStrictEqual({ state: 'NOT_OBSERVED' });

          expect(yield* record({ codes: [], final: false, outcome: 'PENDING' })).toBe('RECORDED');
          expect((yield* read()).state).toBe('PENDING');
          return yield* Effect.void;
        }),
      ),
    120_000,
  );

  it.live(
    'answers an invitation of another Counterparty, company, Tenant or no invitation exactly as one nothing was recorded for',
    () =>
      Effect.scoped(
        Effect.gen(function* isolation() {
          const { fixture, issued, read, realm, record } = yield* world();
          expect(yield* record({ codes: ['PROVIDER_ACCEPTED'], final: false, outcome: 'SENT' })).toBe('RECORDED');
          expect((yield* read()).state).toBe('PROVIDER_ACCEPTED');

          const none = { state: 'NOT_OBSERVED' };
          // another Counterparty of the same company, and an invitation that does not exist
          expect(
            yield* read(realm, {
              counterpartyResourceId: `counterparty-${randomUUID()}`,
              invitationId: issued.invitationId,
            }),
          ).toStrictEqual(none);
          expect(
            yield* read(realm, { counterpartyResourceId: realm.counterpartyResourceId, invitationId: randomUUID() }),
          ).toStrictEqual(none);
          // another company of the Tenant
          expect(yield* read({ ...realm, legalEntityId: randomUUID() })).toStrictEqual(none);
          // another Tenant
          const foreignTenant = yield* makeEnrollmentAcceptanceFixture(
            { tenantId: randomUUID() },
            fixture.compositionRevision,
          );
          const foreignRealm = yield* makeCounterpartyInvitationRealm(foreignTenant);
          expect(yield* read(foreignRealm)).toStrictEqual(none);
          expect(
            yield* read(foreignRealm, {
              counterpartyResourceId: realm.counterpartyResourceId,
              invitationId: issued.invitationId,
            }),
          ).toStrictEqual(none);
          return yield* Effect.void;
        }),
      ),
    120_000,
  );
});
