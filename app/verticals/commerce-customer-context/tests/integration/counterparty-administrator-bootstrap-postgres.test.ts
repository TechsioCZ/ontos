import { randomUUID } from 'node:crypto';

import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import type { AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import { sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { PrincipalEligibility } from '../../../../packages/core-runtime/src/permissions/principal-ref.ts';
import type { PrincipalEligibilityService } from '../../../../packages/core-runtime/src/permissions/principal-ref.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import type { CounterpartyAccessGrant } from '../../shared/domain/access-contract.ts';
import { bootstrapCounterpartyAccessAdministratorAction } from '../../src/actions/bootstrap-counterparty-access-administrator.action.ts';
import { counterpartyAccessPortForOwnerTransaction } from '../../src/persistence/access-persistence.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../../src/persistence/access-persistence.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  makeCounterpartyInvitationRealm,
} from '../support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';
import { makeEnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import type { EnrollmentAcceptanceFixture } from '../support/enrollment-acceptance-fixture.ts';
import { enrollmentApplicationCompositionRevision } from '../support/enrollment-application-composition.ts';

/**
 * B1-F04: the access-administrator bootstrap over real PostgreSQL. The real Action handler runs both grants of the
 * administrator group through the deployed `grant_access` routine in one owner transaction, so the routine alone decides
 * the conflict with another administrator and nothing of a conflicting bootstrap is written. Every value is FICTIONAL.
 */

/** The signed composition revision the verified gateway relays; its value is not what this suite proves. */
const compositionRevision = 'a'.repeat(64);

/** Recipient eligibility is Core's and is not what this suite proves. */
const eligiblePrincipals: PrincipalEligibilityService = {
  resolve: (principal) => Effect.succeed({ decision: 'eligible', principal, reason: 'active' }),
};

/** Core's portal writes follow each ACTIVE grant; they are recorded, not what this suite proves. */
const portalWrites: AccessPortalWrites = {
  grant: (input: AccessPortalGrantInput) => Effect.succeed({ assignmentIncarnationId: input.source, changed: true }),
  revoke: (input: AccessPortalGrantInput) => Effect.succeed({ assignmentIncarnationId: input.source, changed: true }),
};

interface GrantRow extends Record<string, unknown> {
  readonly grant_id: string;
  readonly lifecycle: string;
  readonly permission_code: string;
  readonly principal_id: string;
  readonly revision: number;
}

/** The trusted storefront workload the bootstrap admits: an API key relayed by the verified gateway. */
const realmScope = (realm: CounterpartyInvitationRealm) =>
  trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: realm.storefrontAuthBindingId,
      authContextRef: `better-auth-api-key:${realm.storefrontPrincipalId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      correlationId: `bootstrap-${randomUUID()}`,
      legalEntityId: realm.legalEntityId,
      principalId: realm.storefrontPrincipalId,
      tenantId: realm.tenantId,
    },
    compositionRevision,
  );

/** The services the owner port and the Action handler read; none of them decides what this suite proves. */
const ownerServices = Layer.mergeAll(
  makeCapturingCounterpartyInvitationProofSealer().live,
  commercePortalAuthPlatformCryptoLive,
  Layer.succeed(PrincipalEligibility, eligiblePrincipals),
  Layer.succeed(AccessPortalProjection, { project: () => Effect.die('A handler never reconciles the engine') }),
);

/** The owner port the governed Actions call, on one owner transaction of the realm. */
const portOn = (realm: CounterpartyInvitationRealm, transaction: CounterpartyAccessScopedRoutineInvoker) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(ownerServices), (context) =>
      Effect.provideContext(
        counterpartyAccessPortForOwnerTransaction(
          transaction,
          { ...realmScope(realm), legalEntityId: realm.legalEntityId },
          portalWrites,
        ),
        context,
      ),
    ),
  );

/** One run of the real bootstrap Action for `recipient`, in its own owner transaction. */
const bootstrap = (realm: CounterpartyInvitationRealm, recipient: string) =>
  Effect.gen(function* runBootstrap() {
    const owner = yield* counterpartyAccessOwnerRun(realm);
    const answer = yield* owner.run(
      Effect.fnUntraced(function* inTransaction(transaction: CounterpartyAccessScopedRoutineInvoker) {
        const port = yield* portOn(realm, transaction).pipe(Effect.orDie);
        const collector = createActionCollector(
          bootstrapCounterpartyAccessAdministratorAction.descriptor.domainEvents,
          'commerce.customer-context',
          bootstrapCounterpartyAccessAdministratorAction.descriptor.accessEvidencePolicy,
          bootstrapCounterpartyAccessAdministratorAction.descriptor.auditEvidenceSchema,
        );
        const scope = realmScope(realm);
        return yield* Effect.scoped(
          Effect.flatMap(Layer.build(ownerServices), (context) =>
            Effect.provideContext(
              getActionHandler(bootstrapCounterpartyAccessAdministratorAction)(
                {
                  counterpartyRef: counterpartyInvitationOwnerRequest(realm).counterpartyRef,
                  reason: 'FICTIONAL first administrator',
                  recipient: { principalId: recipient, tenantId: realm.tenantId },
                },
                {
                  actionInvocationId: randomUUID(),
                  addDomainEvent: collector.addDomainEvent,
                  addOutboxMessage: collector.addOutboxMessage,
                  compositionRevision,
                  recordAuditEvidence: collector.recordAuditEvidence,
                  recordDataAccess: collector.recordDataAccess,
                  scope,
                  services: { bootstrap: port.bootstrapAdministrator },
                },
              ),
              context,
            ),
          ),
        ).pipe(Effect.orDie);
      }),
    );
    // The bootstrap answers or fails; it never commits and then rejects.
    if (!('outcome' in answer)) {
      return yield* Effect.die('The bootstrap committed and then rejected');
    }
    return answer;
  });

/** The Counterparty's grant rows as the owner stores them. */
const grantRows = (fixture: EnrollmentAcceptanceFixture, realm: CounterpartyInvitationRealm) =>
  fixture.admin
    .execute<GrantRow>(
      sql`select counterparty_commerce_access_grant_id::text as grant_id, lifecycle, permission_code,
            principal_id::text as principal_id, revision
          from commerce_customer_context.counterparty_commerce_access_grants
          where tenant_id = ${realm.tenantId}::uuid
            and counterparty_purchasing_profile_id = ${realm.counterpartyPurchasingProfileId}::uuid
          order by principal_id, permission_code`,
      'objects',
    )
    .pipe(Effect.orDie);

const holdings = (rows: readonly GrantRow[]) =>
  rows.map(({ lifecycle, permission_code: permission, principal_id: principal }) => ({
    lifecycle,
    permission,
    principal,
  }));

/**
 * What a bootstrap answered, and which grant answered it: on CONFLICT the routine names the active administrator's manage
 * grant, so a failing comparison shows who already administers the Counterparty.
 */
const answerOf = ({ grant, outcome }: { readonly grant: CounterpartyAccessGrant; readonly outcome: string }) => ({
  outcome,
  permission: grant.permission,
  principal: grant.recipient.principalId,
});

const administratorOf = (principal: string) => [
  { lifecycle: 'ACTIVE', permission: 'counterparty.access.manage', principal },
  { lifecycle: 'ACTIVE', permission: 'counterparty.access.read', principal },
];

const world = Effect.fnUntraced(function* world() {
  const revision = yield* enrollmentApplicationCompositionRevision;
  const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId: randomUUID() }, revision);
  // A Counterparty without an access administrator: the state its first administrator's bootstrap starts from.
  return { fixture, realm: () => makeCounterpartyInvitationRealm(fixture, undefined, false) };
});

describe('the Counterparty access-administrator bootstrap in the owner database', () => {
  it.live(
    'writes the whole group for one recipient, and nothing for another while an administrator exists',
    () =>
      Effect.gen(function* freshAndConflict() {
        const { fixture, realm: makeRealm } = yield* world();
        const realm = yield* makeRealm();
        const first = randomUUID();
        expect(answerOf(yield* bootstrap(realm, first))).toStrictEqual({
          outcome: 'APPLIED',
          permission: 'counterparty.access.manage',
          principal: first,
        });
        const written = yield* grantRows(fixture, realm);
        expect(holdings(written)).toStrictEqual(administratorOf(first));

        const second = randomUUID();
        expect(answerOf(yield* bootstrap(realm, second))).toStrictEqual({
          outcome: 'CONFLICT',
          permission: 'counterparty.access.manage',
          principal: first,
        });
        expect(yield* grantRows(fixture, realm)).toStrictEqual(written);
      }),
    120_000,
  );

  it.live(
    'completes a manage-only administrator with read and leaves its manage grant as it was',
    () =>
      Effect.gen(function* completeLegacy() {
        const { fixture, realm: makeRealm } = yield* world();
        const realm = yield* makeRealm();
        const legacy = randomUUID();
        // An administrator bootstrapped before the group: the same routine, manage alone.
        const owner = yield* counterpartyAccessOwnerRun(realm);
        const legacyAnswer = yield* owner.run((transaction) =>
          portOn(realm, transaction).pipe(
            Effect.flatMap((port) =>
              port.bootstrapAdministrator({
                ...counterpartyInvitationOwnerRequest(realm),
                actionInvocationId: randomUUID(),
                actor: { principalId: realm.storefrontPrincipalId, tenantId: realm.tenantId },
                permission: 'counterparty.access.manage',
                reason: 'FICTIONAL administrator before the group',
                recipient: { principalId: legacy, tenantId: realm.tenantId },
              }),
            ),
            Effect.orDie,
          ),
        );
        expect(answerOf(legacyAnswer)).toStrictEqual({
          outcome: 'APPLIED',
          permission: 'counterparty.access.manage',
          principal: legacy,
        });
        const legacyRows = yield* grantRows(fixture, realm);
        expect(holdings(legacyRows)).toStrictEqual([
          { lifecycle: 'ACTIVE', permission: 'counterparty.access.manage', principal: legacy },
        ]);
        const [manage] = legacyRows;
        expect(manage).toMatchObject({ revision: 1 });

        expect(answerOf(yield* bootstrap(realm, legacy))).toStrictEqual({
          outcome: 'APPLIED',
          permission: 'counterparty.access.manage',
          principal: legacy,
        });
        const completed = yield* grantRows(fixture, realm);
        expect(holdings(completed)).toStrictEqual(administratorOf(legacy));
        expect(completed.find(({ permission_code: code }) => code === 'counterparty.access.manage')).toStrictEqual(
          manage,
        );

        expect(answerOf(yield* bootstrap(realm, randomUUID()))).toStrictEqual({
          outcome: 'CONFLICT',
          permission: 'counterparty.access.manage',
          principal: legacy,
        });
        expect(yield* grantRows(fixture, realm)).toStrictEqual(completed);
      }),
    120_000,
  );

  it.live(
    'makes exactly one administrator of two concurrent bootstraps for different recipients',
    () =>
      Effect.gen(function* concurrent() {
        const { fixture, realm: makeRealm } = yield* world();
        const realm = yield* makeRealm();
        const [left, right] = [randomUUID(), randomUUID()];
        const answers = (yield* Effect.all([bootstrap(realm, left), bootstrap(realm, right)], {
          concurrency: 2,
        })).map(answerOf);
        const rows = holdings(yield* grantRows(fixture, realm));
        const winner = rows[0]?.principal ?? '';
        expect([left, right]).toContain(winner);
        expect(rows).toStrictEqual(administratorOf(winner));
        // The winner's own answer and the loser's both name the winner's manage grant.
        expect(answers.toSorted((one, other) => one.outcome.localeCompare(other.outcome))).toStrictEqual([
          { outcome: 'APPLIED', permission: 'counterparty.access.manage', principal: winner },
          { outcome: 'CONFLICT', permission: 'counterparty.access.manage', principal: winner },
        ]);
      }),
    120_000,
  );
});
