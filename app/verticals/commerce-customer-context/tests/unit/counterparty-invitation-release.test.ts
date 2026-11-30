import { ScopedRoutineInvocationError } from '@app/core-runtime';
import { Effect, Option, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import {
  CounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofSealer,
} from '../../shared/domain/invitation-proof-sealer.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../../src/persistence/access-persistence.ts';
import { releaseCounterpartyInvitationProof } from '../../src/services/counterparty-invitation-release.service.ts';

const scope = {
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const subject = {
  counterpartyResourceId: 'counterparty-one',
  invitationId: '60000000-0000-4000-8000-000000000001',
  issueActionInvocationId: '70000000-0000-4000-8000-000000000001',
  proofReference: 'proof-reference-one',
  storefrontResourceId: null,
};
const releasableRow = {
  delivery_method: 'VERIFIED_CONTACT_POINT',
  delivery_reference: 'contact-point-one',
  expires_at: '2026-12-10T09:00:00.000Z',
  inviter_principal_id: '40000000-0000-4000-8000-000000000001',
  sealed_delivery_material: 'v1.c2VhbA.bWF0ZXJpYWw',
  verdict: 'RELEASABLE',
};
interface ScriptedReleaseRow {
  readonly delivery_method: string | null;
  readonly delivery_reference: string | null;
  readonly expires_at: string | null;
  readonly inviter_principal_id: string | null;
  readonly sealed_delivery_material: string | null;
  readonly verdict: string;
}
const stoppedRow = (verdict: string): ScriptedReleaseRow => ({
  delivery_method: null,
  delivery_reference: null,
  expires_at: null,
  inviter_principal_id: null,
  sealed_delivery_material: null,
  verdict,
});
const grantRow = {
  counterparty_resource_id: subject.counterpartyResourceId,
  grant_id: '80000000-0000-4000-8000-000000000001',
  granted_at: '2026-11-01T09:00:00.000Z',
  granted_by: releasableRow.inviter_principal_id,
  permission_code: 'counterparty.access.manage',
  principal_id: releasableRow.inviter_principal_id,
  reason: null,
  revision: 1,
  revoked_at: null,
  revoked_by: null,
  state: 'ACTIVE',
  storefront_resource_id: null,
};

const routineUnavailable = (routineKey: string) =>
  new ScopedRoutineInvocationError({
    code: 'scoped_routine_invocation_failed',
    constraint: Option.none(),
    ownerModuleKey: 'commerce.customer-context',
    postgresCode: Option.none(),
    reason: 'FICTIONAL unavailable routine',
    routineKey,
  });

/** A scripted owner transaction: the release judgement, then the inviter's grant rows or their outage. */
const transaction = (
  release: ScriptedReleaseRow | undefined,
  grants: Option.Option<readonly (typeof grantRow)[]>,
  asked: string[],
): CounterpartyAccessScopedRoutineInvoker => ({
  invoke: (routine) => {
    asked.push(routine.routineKey);
    const rows: Option.Option<readonly (ScriptedReleaseRow | typeof grantRow)[]> =
      routine.routineKey === 'counterparty-invitation-proof.read-release'
        ? Option.some(release === undefined ? [] : [release])
        : grants;
    return Option.match(rows, {
      onNone: () => Effect.fail(routineUnavailable(routine.routineKey)),
      onSome: (found) =>
        Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))(found).pipe(Effect.orDie),
    });
  },
});

/** A sealer that records an opening and answers a fixed proof: no release may reach it before it is allowed. */
const openingSealer = (opened: string[]) =>
  CounterpartyInvitationProofSealer.of({
    open: (_binding, sealed) =>
      Effect.sync(() => {
        opened.push(sealed);
        return Redacted.make('FICTIONAL-proof');
      }),
    seal: () => Effect.die('A release never seals'),
  });

const judge = (
  release: ScriptedReleaseRow | undefined,
  grants: Option.Option<readonly (typeof grantRow)[]>,
  sealer?: typeof CounterpartyInvitationProofSealer.Service,
) =>
  Effect.gen(function* judgeRelease() {
    const asked: string[] = [];
    const opened: string[] = [];
    const answer = yield* releaseCounterpartyInvitationProof(transaction(release, grants, asked), scope, subject).pipe(
      Effect.provideService(CounterpartyInvitationProofSealer, sealer ?? openingSealer(opened)),
      Effect.result,
    );
    return { answer, asked, opened };
  });

it.effect('asks nothing more and opens nothing for a refused or unconfirmed proof', () =>
  Effect.forEach(
    ['BINDING_MISMATCH', 'CLAIMED', 'EXPIRED', 'REVOKED', 'SUPERSEDED', 'UNCONFIRMED'],
    (verdict) =>
      Effect.gen(function* notReleasable() {
        const { answer, asked, opened } = yield* judge(stoppedRow(verdict), Option.none());
        expect(answer).toEqual(
          Result.succeed(verdict === 'UNCONFIRMED' ? { kind: 'UNCONFIRMED' } : { kind: 'REFUSED', reason: verdict }),
        );
        expect(asked).toEqual(['counterparty-invitation-proof.read-release']);
        expect(opened).toEqual([]);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('opens the proof only while the inviter still manages the access', () =>
  Effect.gen(function* inviterAuthority() {
    const current = yield* judge(releasableRow, Option.some([grantRow]));
    expect(current.answer).toMatchObject({ success: { kind: 'RELEASED' } });
    expect(current.opened).toEqual([releasableRow.sealed_delivery_material]);

    const lost = yield* judge(releasableRow, Option.some([]));
    expect(lost.answer).toEqual(Result.succeed({ kind: 'REFUSED', reason: 'AUTHORITY_LOST' }));
    expect(lost.opened).toEqual([]);
  }),
);

it.effect('is unavailable, never a refusal, when the owner cannot judge or open', () =>
  Effect.gen(function* ownerOutage() {
    const outages = yield* Effect.all(
      [
        judge(undefined, Option.some([grantRow])),
        judge(releasableRow, Option.none()),
        judge({ ...releasableRow, sealed_delivery_material: null }, Option.some([grantRow])),
        judge(releasableRow, Option.some([grantRow]), unavailableCounterpartyInvitationProofSealer()),
      ],
      { concurrency: 1 },
    );
    for (const { answer, opened } of outages) {
      expect(Result.isFailure(answer) && Schema.is(CounterpartyAccessUnavailable)(answer.failure)).toBe(true);
      expect(opened).toEqual([]);
    }
  }),
);
