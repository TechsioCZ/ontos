import { inspect } from 'node:util';

import { Layer, Effect, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { OwnerUnavailableRetryDue, requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import { approvedMessageTypes } from '../../src/domain/catalog/approved-registry.ts';
import {
  privacyOwnerDouble,
  INVITATION_FIXTURE,
  invitationCommunicationRequest,
  invitationOwnerDouble,
  INVITATION_PRIVACY_REFERENCES,
} from '../support/counterparty-invitation-owner-double.ts';
import type { InvitationOwnerState } from '../support/counterparty-invitation-owner-double.ts';
import { leaksIn } from '../support/diagnostics.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { decided } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { makeSourceOwnerWorld } from '../support/source-owner-world.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1405, #1664, #1665] The invitation message through the REAL intake and pre-handoff step on native PostgreSQL as the
 * runtime role, over the PRODUCTION owner ports. LABELLED DOUBLES: the invitation owner's two published Reads, Privacy and
 * its references (production publishes none for an invitee) and the Messaging Adapter, which records every call, so "no
 * provider submission" is a measured fact. Every value is FICTIONAL.
 */

const TYPE_ID = 'commerce.customer-context.counterparty-access-invitation';
const SOURCE = 'commerce.customer-context';

const noPortalAuth = () => Effect.fail({ status: 503 });

const invitationWorld = Effect.fn('CounterpartyInvitationHandoffTest.world')(function* invitationWorld() {
  const database = yield* makeRuntimeDatabase();
  const owner = invitationOwnerDouble();
  const privacy = privacyOwnerDouble();
  const world = yield* makeSourceOwnerWorld(database, {
    languages: ['cs'],
    privacyOwner: privacy.transport,
    revisionOf: (type) =>
      type.typeId === TYPE_ID
        ? Option.some({
            body: '[FICTIONAL TEST COPY] {{inviting_company_name}}\n\n{{invitation_link}}',
            requiredPlaceholders: ['invitation_link', 'inviting_company_name'],
            subject: '[FICTIONAL TEST COPY] invitation',
          })
        : Option.none(),
    types: approvedMessageTypes,
  });
  const intake = world.intakeOnProduction({
    invitation: owner.assessment,
    invitationRelease: owner.release,
    portalAuth: noPortalAuth,
    portalAuthRelease: noPortalAuth,
  });
  const submit = (proofReference: string) =>
    intake.submit(
      invitationCommunicationRequest({
        privacy: INVITATION_PRIVACY_REFERENCES,
        proofReference,
        tenantId: world.tenantId,
      }),
      SOURCE,
    );
  /** A queued, pending message of one proof, decided while the owner stands behind it. */
  const queued = Effect.fn('CounterpartyInvitationHandoffTest.queued')(function* queuedIntent(proofReference: string) {
    owner.state = 'CURRENT';
    owner.releaseState = null;
    const result = decided(yield* submit(proofReference));
    const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
    if (intent?.status !== 'PENDING_HANDOFF') {
      return yield* Effect.die('the invitation was not queued');
    }
    return { intentId: intent.intentId, requestId: result.requestId };
  });
  return { intake, owner, privacy, queued, submit, world };
});

const proof = (suffix: string) => `60000000-0000-4000-8000-0000000001${suffix}`;

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'The invitation message from the committed request to one provider call (#1405)',
  (suite) => {
    suite.effect(
      'prepares the original address, the link and the company name for exactly one call, and stores none of the protected values',
      () =>
        Effect.gen(function* oneCall() {
          const { intake, owner, queued, submit, world } = yield* invitationWorld();
          const { intentId, requestId } = yield* queued(proof('01'));
          const adapter = handoffDouble();
          expect(yield* intake.step(adapter, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
          expect(adapter.calls).toHaveLength(1);
          const [call] = adapter.calls;
          expect(call).toMatchObject({
            legalEntityId: INVITATION_FIXTURE.legalEntityId,
            purpose: TYPE_ID,
            recipientRole: 'invitee',
            template: { language: 'cs' },
            typeId: TYPE_ID,
          });
          expect(call === undefined ? undefined : Redacted.value(call.to)).toBe(INVITATION_FIXTURE.address);
          expect(call === undefined ? undefined : Redacted.value(call.text)).toBe(
            `[FICTIONAL TEST COPY] ${INVITATION_FIXTURE.companyName}\n\n${INVITATION_FIXTURE.link}`,
          );
          // a redelivery, a restart and a duplicate request add no call, no release and no second message
          expect(yield* intake.step(adapter, intentId)).toMatchObject({ kind: 'SKIPPED' });
          expect(decided(yield* submit(proof('01'))).requestId).toBe(requestId);
          expect(adapter.calls).toHaveLength(1);
          expect(owner.released).toHaveLength(1);
          // AC-05: no proof, link or address in any row of Communications or Core's outbox, nor in the history
          // a bigint column has no JSON form of its own
          const whole = {
            breakLength: Number.POSITIVE_INFINITY,
            depth: Number.POSITIVE_INFINITY,
            maxArrayLength: null,
          };
          const everything = [
            inspect(yield* world.everyStoredRow, whole),
            inspect(yield* world.historyOfRequest(requestId), whole),
          ];
          expect(
            leaksIn([INVITATION_FIXTURE.link, INVITATION_FIXTURE.address, INVITATION_FIXTURE.companyName], everything),
          ).toEqual([]);
          expect(everything.join('')).toContain(proof('01'));
        }),
    );

    const INVALIDATIONS = [
      ['11', 'EXPIRED', 'SOURCE_EXPIRED'],
      ['12', 'REVOKED', 'SOURCE_REVOKED'],
      ['13', 'CLAIMED', 'SOURCE_CONSUMED'],
      ['14', 'SUPERSEDED', 'SOURCE_SUPERSEDED'],
      ['15', 'AUTHORITY_LOST', 'SOURCE_NO_LONGER_VALID'],
      ['16', 'COMPANY_NAME_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
      ['17', 'CLAIM_LINK_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
      ['18', 'CONTACT_NOT_CURRENT', 'SOURCE_NO_LONGER_VALID'],
      ['19', 'CONTACT_NOT_TIED', 'SOURCE_NO_LONGER_VALID'],
    ] as const satisfies readonly (readonly [string, InvitationOwnerState, string])[];

    suite.effect(
      '#1665: a proof invalidated while its message waits is never released or submitted, and stays stopped',
      () =>
        Effect.gen(function* invalidated() {
          const { intake, owner, queued, world } = yield* invitationWorld();
          const adapter = handoffDouble();
          for (const [suffix, state, cause] of INVALIDATIONS) {
            const { intentId } = yield* queued(proof(suffix));
            owner.state = state;
            const result = yield* intake.step(adapter, intentId);
            expect(result).toMatchObject({ kind: 'STOPPED' });
            expect(result.kind === 'STOPPED' ? result.reasons[0] : undefined).toEqual({
              category: 'SOURCE_STALE',
              cause,
              proven: true,
            });
            // an earlier confirmation is never reused, and a later answer does not revive a proven stop
            owner.state = 'CURRENT';
            yield* requireRedeliveryWhenRetryDue(result);
            expect(yield* intake.step(adapter, intentId)).toMatchObject({ kind: 'SKIPPED' });
          }
          expect(adapter.calls).toEqual([]);
          expect(owner.released).toEqual([]);
          expect(yield* world.attemptRows).toEqual([]);
        }),
    );

    suite.effect(
      '#1665: a proof revoked between the gates and the release stops with the owner reason and no attempt',
      () =>
        Effect.gen(function* lateRevocation() {
          const { intake, owner, queued, world } = yield* invitationWorld();
          const adapter = handoffDouble();
          const { intentId } = yield* queued(proof('21'));
          owner.releaseState = 'REVOKED';
          expect(yield* intake.step(adapter, intentId)).toMatchObject({
            kind: 'STOPPED',
            reasons: [{ category: 'SOURCE_STALE', cause: 'SOURCE_REVOKED', proven: true }],
          });
          expect(owner.released).toHaveLength(1);
          expect(adapter.calls).toEqual([]);
          expect(yield* world.attemptRows).toEqual([]);
        }),
    );

    suite.effect(
      '#1664: an operation the owner cannot yet confirm, or an owner that is down, submits nothing and is evaluated again',
      () =>
        Effect.gen(function* unconfirmed() {
          const { intake, owner, queued } = yield* invitationWorld();
          const adapter = handoffDouble();
          const { intentId } = yield* queued(proof('31'));
          for (const [assessed, released] of [
            ['UNCONFIRMED', null],
            ['OUTAGE', null],
            // the gates saw it committed and the release does not
            ['CURRENT', 'UNCONFIRMED'],
            ['CURRENT', 'OUTAGE'],
          ] as const) {
            owner.state = assessed;
            owner.releaseState = released;
            // every delivery is a new evaluation from the stored intent, so a restart is the same as a redelivery
            const result = yield* intake.step(adapter, intentId);
            expect(result.kind === 'STOPPED' ? result.reasons.map(({ proven }) => proven) : result).toEqual([false]);
            expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(result))).toBeInstanceOf(OwnerUnavailableRetryDue);
            expect(adapter.calls).toEqual([]);
          }
          // the commit becomes visible later: the same intent and proof are released once, with one call
          owner.state = 'CURRENT';
          owner.releaseState = null;
          expect(yield* intake.step(adapter, intentId)).toMatchObject({ kind: 'HANDED_OFF' });
          expect(adapter.calls).toHaveLength(1);
          expect(new Set(owner.released.map(({ proofReference }) => proofReference))).toEqual(new Set([proof('31')]));
        }),
    );

    suite.effect('#1665: a revocation after the provider accepted rewrites nothing and sends nothing again', () =>
      Effect.gen(function* historic() {
        const { intake, owner, queued, world } = yield* invitationWorld();
        const adapter = handoffDouble();
        const { intentId, requestId } = yield* queued(proof('41'));
        yield* intake.step(adapter, intentId);
        const accepted = yield* world.historyOfRequest(requestId);
        owner.state = 'REVOKED';
        expect(yield* intake.step(adapter, intentId)).toMatchObject({ kind: 'SKIPPED' });
        expect(yield* world.historyOfRequest(requestId)).toEqual(accepted);
        expect((yield* world.attemptRows).map(({ state }) => state)).toEqual(['ACCEPTED']);
        expect(adapter.calls).toHaveLength(1);
        expect(owner.released).toHaveLength(1);
      }),
    );

    suite.effect('AC-07: a Privacy prohibition and an undecided Privacy stop the message with different causes', () =>
      Effect.gen(function* privacyStops() {
        const { intake, owner, privacy, queued, world } = yield* invitationWorld();
        const adapter = handoffDouble();
        const causes: unknown[] = [];
        for (const [suffix, outcome] of [
          ['61', 'NOT_ALLOWED'],
          ['62', 'INDETERMINATE'],
        ] as const) {
          privacy.outcome = 'ALLOWED';
          const { intentId } = yield* queued(proof(suffix));
          privacy.outcome = outcome;
          const result = yield* intake.step(adapter, intentId);
          causes.push(
            result.kind === 'STOPPED' ? result.reasons.map(({ category, proven }) => [category, proven]) : result,
          );
        }
        expect(causes).toEqual([[['PRIVACY_NOT_ALLOWED', true]], [['PRIVACY_INDETERMINATE', false]]]);
        expect(adapter.calls).toEqual([]);
        expect(owner.released).toEqual([]);
        expect(yield* world.attemptRows).toEqual([]);
      }),
    );

    suite.effect('AC-08: an unknown provider effect is never sent again and releases nothing again', () =>
      Effect.gen(function* unknownEffect() {
        const { intake, owner, queued, world } = yield* invitationWorld();
        const adapter = handoffDouble(() => Effect.succeed({ kind: 'INDETERMINATE', reason: 'timeout' }));
        const { intentId } = yield* queued(proof('51'));
        yield* intake.step(adapter, intentId);
        yield* intake.step(adapter, intentId);
        expect(adapter.calls).toHaveLength(1);
        expect(owner.released).toHaveLength(1);
        expect((yield* world.attemptRows).map(({ state }) => state)).toEqual(['INDETERMINATE']);
      }),
    );
  },
);
