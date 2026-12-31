import { randomUUID } from 'node:crypto';

import {
  ContextAccessLive,
  defineScopedRoutine,
  makeActiveApplicationCompositionService,
  PrincipalEligibilityLive,
  runAction,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  CounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofSealer,
} from '../../shared/domain/invitation-proof-sealer.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { addSavedAddressAction } from '../../src/actions/add-saved-address.action.ts';
import { grantCounterpartyCommerceAccessAction } from '../../src/actions/grant-counterparty-commerce-access.action.ts';
import { revokeCounterpartyCommerceAccessAction } from '../../src/actions/revoke-counterparty-commerce-access.action.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { enrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * DEV, 2026-12-12: the seller's owner, bootstrapped as a Counterparty's access administrator, could not give
 * anyone the address book's management through the grant Action, so no Saved Address could ever be added for
 * that Counterparty through Actions. The grant Action admitted only customer-delegable permissions, and the
 * catalogue's `internalGrantable` permissions (address book, price group, payment terms, purchase limit, approval
 * hierarchy) had no issuer at all. The suite runs that sequence through the real Actions, the real owner rule and
 * the real grant table, as a staff member signed in to the Shell.
 */
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const row = Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown });
const ensureCounterpartyProfile = defineScopedRoutine({
  name: 'ensure_counterparty_profile',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: row,
  routineKey: 'test.internal-grant.ensure-profile',
  schema: 'commerce_customer_context',
});
const GrantRowSchema = Schema.Struct({ permission_code: Schema.String, state: Schema.String });
/** The bootstrap Action's own routine call (`p_bootstrap = true`), which is reachable only from a trusted seam. */
const bootstrapAdministrator = defineScopedRoutine({
  name: 'grant_access',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
  ],
  resultSchema: GrantRowSchema,
  routineKey: 'test.internal-grant.bootstrap',
  schema: 'commerce_customer_context',
});
const ProfileSchema = Schema.Struct({
  profileRef: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('NativeCounterpartyProfileId')) }),
});
const ADDRESS_BOOK_MANAGE = 'counterparty.address_book.manage';
const transport = () => ({
  correlationId: randomUUID(),
  idempotencyKey: randomUUID(),
  targetModuleKey: 'commerce.customer-context',
});

it.layer(Layer.merge(Layer.mergeAll(services, UnrecordedStaffWritersLive), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    "lets the seller's access administrator grant the address book's management through the grant Action, which then admits a Saved Address",
    () =>
      Effect.gen(function* internalGrant() {
        const snapshot = yield* enrollmentApplicationCompositionSnapshot;
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'stabilization-1268-address-plan',
        });
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionKeys: [],
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['commerce-customer-context'],
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: snapshot.composition.revision,
            expectedDeployment: ultramodernApiMarker,
            moduleKeys: ['commerce.customer-context'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        // Publish the portal role catalog in this isolated database without granting the administrator extra rights.
        yield* grantTestTenantRoleAccess({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          holders: [
            {
              capabilityKeys: ['commerce.customer-context.counterparty-commerce-access.list'],
              principalId: fixture.reader.principalId,
            },
          ],
          legalEntityIds: [fixture.legalEntityId],
          spiceDb: yield* liveFixtureSpiceDb(fixture.permissionEnvironment),
          tenantId: fixture.tenantId,
          writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
        });
        // The grant and revoke Actions' own collaborators: the recipient's eligibility is real; no invitation is sent.
        const context = yield* Layer.build(
          Layer.mergeAll(
            PrincipalEligibilityLive.pipe(Layer.provide(ContextAccessLive)),
            Layer.succeed(CounterpartyInvitationProofSealer, unavailableCounterpartyInvitationProofSealer()),
            commercePortalAuthPlatformCryptoLive,
          ).pipe(
            Layer.provideMerge(fixture.layer.pipe(Layer.provide(commerceCustomerContextOwnerAuthorizationOverlayLive))),
          ),
        );
        const counterpartyId = randomUUID();
        const [created] = yield* fixture
          .prepareOwner(
            (transaction) =>
              transaction.invoke(ensureCounterpartyProfile, [
                counterpartyId,
                null,
                randomUUID(),
                'native-role-revision',
                '2020-01-01T00:00:00.000Z',
                'AUTHORIZED_ONBOARDING',
                randomUUID(),
                fixture.manager.principalId,
              ]),
            'required',
          )
          .pipe(Effect.provideContext(context));
        if (created === undefined) {
          return yield* Effect.die('Missing native Counterparty purchasing profile');
        }
        const { profileRef } = yield* Schema.decodeUnknownEffect(ProfileSchema)(created.payload);
        const [administrator] = yield* fixture
          .prepareOwner(
            (transaction) =>
              transaction.invoke(bootstrapAdministrator, [
                counterpartyId,
                fixture.manager.principalId,
                'counterparty.access.manage',
                null,
                fixture.manager.principalId,
                randomUUID(),
                'Seller bootstraps its access administrator',
                true,
              ]),
            'required',
          )
          .pipe(Effect.provideContext(context));
        expect(administrator).toMatchObject({ permission_code: 'counterparty.access.manage', state: 'ACTIVE' });

        const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const counterpartyRef = {
          moduleId: 'party.registry',
          resourceId: counterpartyId,
          resourceType: 'party.registry.counterparty',
          tenantId: fixture.tenantId,
        } as const;
        const addAddress = () =>
          runAction({
            payload: {
              origin: {
                kind: 'COMMERCE_ONLY',
                postalAddress: { addressLine1: '12 Skladova', city: 'Brno', countryCode: 'CZ', postalCode: '60200' },
              },
              profile: {
                counterpartyRef,
                kind: 'COUNTERPARTY',
                profileRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: profileRef.resourceId,
                  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
                  tenantId: fixture.tenantId,
                },
              },
              purposes: ['DELIVERY'],
              reason: 'Seller adds a delivery address',
            },
            principal,
            registration: addSavedAddressAction,
            transport: transport(),
          }).pipe(Effect.provideContext(context), Effect.result);
        const accessChange = {
          counterpartyRef,
          permission: ADDRESS_BOOK_MANAGE,
          reason: 'Seller staff manage this customer address book',
          recipient: { principalId: fixture.manager.principalId, tenantId: fixture.tenantId },
          scope: { kind: 'counterparty' },
        } as const;

        // Without the address book's management the owner rule refuses the address.
        const refused = yield* addAddress();
        expect(Result.isFailure(refused) && refused.failure).toMatchObject({ code: 'action_permission_denied' });

        // The access administrator issues it through the grant Action itself.
        const granted = yield* runAction({
          payload: accessChange,
          principal,
          registration: grantCounterpartyCommerceAccessAction,
          transport: transport(),
        }).pipe(Effect.provideContext(context));
        expect(granted).toMatchObject({
          grant: { permission: ADDRESS_BOOK_MANAGE, scope: { kind: 'counterparty' }, state: 'ACTIVE' },
          outcome: 'APPLIED',
        });

        const added = yield* addAddress();
        if (Result.isFailure(added)) {
          return yield* Effect.die(added.failure);
        }
        expect(added.success.outcome).toBe('ADDED');

        // And withdraws it through the revoke Action: the next address is refused again.
        const revoked = yield* runAction({
          payload: { ...accessChange, grantRef: granted.grant.grantRef },
          principal,
          registration: revokeCounterpartyCommerceAccessAction,
          transport: transport(),
        }).pipe(Effect.provideContext(context));
        expect(revoked).toMatchObject({
          grant: { permission: ADDRESS_BOOK_MANAGE, state: 'REVOKED' },
          outcome: 'REVOKED',
        });
        const refusedAgain = yield* addAddress();
        expect(Result.isFailure(refusedAgain) && refusedAgain.failure).toMatchObject({
          code: 'action_permission_denied',
        });
        return true;
      }),
    180_000,
  );
});
