import { randomUUID } from 'node:crypto';

import { makeActiveApplicationCompositionService } from '@app/core-runtime';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { guestSessionPersistenceForTransaction } from '../../src/persistence/guest-session-persistence.ts';
import { currentGuestSession, verifyPresentedGuestSession } from '../../src/services/guest-session.service.ts';
import { guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

/** The session store's routines: what is recorded, which Storefront reads it and how it ends. */
it.live(
  'records a Guest session, keeps it to its Storefront and ends it on expiry and revocation',
  () =>
    Effect.scoped(
      Effect.gen(function* guestSessionRecords() {
        // A source composition: no compiled provider output is needed to issue or revoke a session.
        const snapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['commerce-customer-context'],
          ultramodernApiMarker.buildMarker,
        );
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1197-profile-ico',
        });
        const adminContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const admin = Context.get(adminContext, PgClient.PgClient);
        // Only an enrolled runtime login installs a tenant scope; the administrative one only seeds rows.
        const runtimeContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.runtime.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provide(runtimeContext));
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionExecutor: 'manager-only',
            actionKeys: [],
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['commerce-customer-context'],
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: snapshot.composition.revision,
            expectedDeployment: ultramodernApiMarker,
            moduleKeys: ['commerce.customer-context'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const scope = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        /** The owner's store under the runtime role and the scope Core installs. */
        const inStore = <Value, Failure>(
          work: (store: ReturnType<typeof guestSessionPersistenceForTransaction>) => Effect.Effect<Value, Failure>,
        ) =>
          runtimeDatabase.transaction(
            Effect.fn('GuestSession.inStore')(function* run(transaction) {
              const scoped = yield* installOperationalScope(
                transaction,
                { ...scope, correlationId: 'guest-session-store' },
                FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
              );
              return yield* work(guestSessionPersistenceForTransaction(scoped));
            }),
          );
        const issue = Effect.gen(function* issueRecordedSession() {
          const issuedAt = yield* DateTime.now;
          return yield* inStore((store) =>
            store.issue({
              actionInvocationId: randomUUID(),
              actorPrincipalId: scope.principalId,
              expiresAt: DateTime.formatIso(DateTime.add(issuedAt, { hours: 1 })),
              issuedAt: DateTime.formatIso(issuedAt),
              storefrontAppId: 'guest-shop',
            }),
          );
        });
        const revoke = (guestSessionId: string) =>
          Effect.gen(function* revokeRecordedSession() {
            const revokedAt = DateTime.formatIso(yield* DateTime.now);
            return yield* inStore((store) =>
              store.revoke({
                actionInvocationId: randomUUID(),
                actorPrincipalId: scope.principalId,
                guestSessionId,
                revokedAt,
              }),
            );
          });
        const current = (guestSessionId: string, storefrontAppId = 'guest-shop') =>
          inStore((store) => currentGuestSession(store.read({ guestSessionId, storefrontAppId })));

        const present = (presentedGuestSessionRef: string, storefrontAppId = 'guest-shop') =>
          inStore((store) =>
            verifyPresentedGuestSession({ presentedGuestSessionRef, read: store.read, storefrontAppId }),
          );
        const first = Option.getOrThrow(yield* issue);
        expect(first.revision).toBe(1);
        // #1931: a presented session is verified against the persisted record, for its own Storefront only.
        expect(yield* present(guestSessionRefOf(first.guestSessionId))).toMatchObject({
          guestSessionId: first.guestSessionId,
          outcome: 'CURRENT',
        });
        expect(yield* present(guestSessionRefOf(first.guestSessionId), 'other-shop')).toStrictEqual({
          outcome: 'NOT_CURRENT',
        });
        expect(yield* present(guestSessionRefOf(randomUUID()))).toStrictEqual({ outcome: 'NOT_CURRENT' });
        const record = Option.getOrThrow(yield* current(first.guestSessionId));
        expect(record).toMatchObject({ revision: 1, revoked: false });
        expect(record.expiresAt - record.issuedAt).toBe(3_600_000);
        expect(Option.isNone(yield* current(first.guestSessionId, 'other-shop'))).toBe(true);
        expect(Option.isNone(yield* current(randomUUID()))).toBe(true);

        const second = Option.getOrThrow(yield* issue);
        expect(Option.getOrThrow(yield* revoke(first.guestSessionId))).toEqual({ outcome: 'REVOKED', revision: 2 });
        expect(Option.isNone(yield* current(first.guestSessionId))).toBe(true);
        // The revoked session is no continuity: a presented reference is replaced, never revived.
        expect(yield* present(guestSessionRefOf(first.guestSessionId))).toStrictEqual({ outcome: 'NOT_CURRENT' });
        expect(Option.getOrThrow(yield* revoke(first.guestSessionId))).toEqual({
          outcome: 'ALREADY_REVOKED',
          revision: 2,
        });
        expect(Option.isNone(yield* revoke(randomUUID()))).toBe(true);

        expect(Option.isSome(yield* current(second.guestSessionId))).toBe(true);
        yield* admin`update commerce_customer_context.guest_sessions
                     set issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
                     where guest_session_id = ${second.guestSessionId}::uuid`;
        expect(Option.isNone(yield* current(second.guestSessionId))).toBe(true);

        const [privileges] = yield* admin<{
          raw: boolean;
        }>`select has_table_privilege('ontos_runtime','commerce_customer_context.guest_sessions','SELECT') raw`;
        expect(privileges).toEqual({ raw: false });
      }),
    ).pipe(Effect.provide(platform)),
  { timeout: 240_000 },
);
