import { randomUUID } from 'node:crypto';
import { makeActiveApplicationCompositionService } from '@app/core-runtime';
import { readVerifiedGatewayCompositionRevision } from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { B2bDiscoveryEnrolledCounterpartySchema } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { Context, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { b2bDiscoveryEnrolmentServicesForScope } from '../../src/persistence/b2b-discovery-enrolment-persistence.ts';
import { readPrincipalCounterpartySubjects } from '../../src/persistence/counterparty-subject-persistence.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const readPermission = 'counterparty.profile.read';
const shop = 'b2b-shop';
const otherShop = 'other-b2b-shop';

/**
 * The owner routine, against real rows: exactly the Counterparties of this Tenant, seller and storefront whose ACTIVE
 * profile carries an ACTIVE `counterparty.profile.read` grant (Counterparty-wide or for this storefront) and is not
 * reconciling; a generation that moves when one joins or leaves; keyset pages of one snapshot.
 */
it.live(
  'lists exactly the enrolled Counterparties of one storefront and moves the generation with enrolment',
  () =>
    Effect.scoped(
      Effect.gen(function* enrolment() {
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
          'party-registry',
          'privacy',
        ]);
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
            moduleKeys: ['commerce.customer-context', 'party.registry', 'privacy.core'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const page = (storefront: string, after: string | undefined, take: number) =>
          runtimeDatabase.transaction(
            Effect.fn('B2bDiscoveryEnrolment.page')(function* read(transaction) {
              const scope = { ...principal, correlationId: 'internal-b2b-discovery-enrolment' };
              const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
              const { readEnrolmentPage } = yield* b2bDiscoveryEnrolmentServicesForScope(
                scoped,
                scope,
                readVerifiedGatewayCompositionRevision(scope),
              );
              return yield* readEnrolmentPage(storefront, after, take);
            }),
          );
        const all = (storefront: string) =>
          page(storefront, undefined, 201).pipe(
            Effect.map(({ counterparties, generation }) => ({
              generation,
              ids: counterparties.map(({ counterpartyId }) => counterpartyId),
            })),
          );

        const company = (options: {
          readonly counterpartyId?: string;
          readonly legalEntityId?: string;
          readonly lifecycle?: 'ACTIVE' | 'SUSPENDED';
          readonly tenantId?: string;
        }) =>
          Effect.gen(function* seedCompany() {
            const profileId = randomUUID();
            const counterpartyId = options.counterpartyId ?? randomUUID();
            const tenant = options.tenantId ?? fixture.tenantId;
            const seller = options.legalEntityId ?? fixture.legalEntityId;
            yield* admin`insert into commerce_customer_context.customer_profiles(tenant_id,legal_entity_id,customer_profile_id,profile_kind,lifecycle,revision) values(${tenant}::uuid,${seller}::uuid,${profileId}::uuid,'COUNTERPARTY',${options.lifecycle ?? 'ACTIVE'},1)`;
            yield* admin`insert into commerce_customer_context.counterparty_purchasing_profiles(tenant_id,legal_entity_id,counterparty_purchasing_profile_id,counterparty_resource_id) values(${tenant}::uuid,${seller}::uuid,${profileId}::uuid,${counterpartyId})`;
            return { counterpartyId, profileId, seller, tenant };
          });
        type Company = Effect.Success<ReturnType<typeof company>>;
        const grant = (target: Company, permission: string, storefront: string | null, grantee = randomUUID()) =>
          Effect.gen(function* seedGrant() {
            const grantId = randomUUID();
            yield* admin`insert into commerce_customer_context.counterparty_commerce_access_grants(counterparty_commerce_access_grant_id,tenant_id,legal_entity_id,counterparty_purchasing_profile_id,lifecycle,permission_code,principal_id,revision,storefront_resource_id,action_invocation_id,actor_principal_id) values(${grantId}::uuid,${target.tenant}::uuid,${target.seller}::uuid,${target.profileId}::uuid,'ACTIVE',${permission},${grantee}::uuid,1,${storefront},${randomUUID()}::uuid,${fixture.manager.principalId}::uuid)`;
            return grantId;
          });
        /**
         * Whether a B2B admission could name `target` for `buyer` on the storefront: the owner's subjects routine, which
         * the admission reads, answers the company ACTIVE with the discovery permission. A company that leaves the
         * enrolled set must stop being admissible for its buyers.
         */
        const admits = (buyer: string, target: Company) =>
          runtimeDatabase.transaction(
            Effect.fn('B2bDiscoveryEnrolment.admits')(function* read(transaction) {
              const scope = { ...principal, correlationId: 'internal-b2b-discovery-admission' };
              const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
              const subjects = yield* readPrincipalCounterpartySubjects(scoped, fixture.tenantId, buyer, shop);
              return (
                Predicate.isTagged(subjects, 'COUNTERPARTY_SUBJECTS_AVAILABLE') &&
                subjects.counterparties.some(
                  (subject) =>
                    subject.counterpartyRef.resourceId === target.counterpartyId &&
                    subject.permissions.includes(readPermission) &&
                    'state' in subject &&
                    subject.state === 'ACTIVE',
                )
              );
            }),
          );
        const revoke = (grantId: string) =>
          admin`update commerce_customer_context.counterparty_commerce_access_grants set lifecycle='REVOKED', revoked_at=now(), revision=revision+1 where counterparty_commerce_access_grant_id=${grantId}::uuid`;

        const empty = yield* all(shop);
        expect(empty.ids).toEqual([]);

        // Enrolled: Counterparty-wide, and for exactly this storefront.
        const wide = yield* company({});
        yield* grant(wide, readPermission, null);
        const local = yield* company({});
        const localBuyer = randomUUID();
        const localGrant = yield* grant(local, readPermission, shop, localBuyer);
        // Never enrolled here: another storefront, another permission, a suspended profile, another seller or Tenant.
        const elsewhere = yield* company({});
        yield* grant(elsewhere, readPermission, otherShop);
        const ordersOnly = yield* company({});
        yield* grant(ordersOnly, 'counterparty.order.read', null);
        const suspended = yield* company({ lifecycle: 'SUSPENDED' });
        yield* grant(suspended, readPermission, null);
        const otherSeller = yield* company({ legalEntityId: randomUUID() });
        yield* grant(otherSeller, readPermission, null);
        const otherTenant = yield* company({ legalEntityId: fixture.legalEntityId, tenantId: randomUUID() });
        yield* grant(otherTenant, readPermission, null);

        const enrolled = yield* all(shop);
        expect(enrolled.ids).toEqual([wide.counterpartyId, local.counterpartyId].toSorted());
        expect(enrolled.generation).not.toBe(empty.generation);
        const neighbour = yield* all(otherShop);
        expect(neighbour.ids).toEqual([wide.counterpartyId, elsewhere.counterpartyId].toSorted());
        expect(neighbour.generation).not.toBe(enrolled.generation);
        // An unchanged set reads with an unchanged generation.
        expect((yield* all(shop)).generation).toBe(enrolled.generation);

        // A second grant on an enrolled company changes nothing about the enrolment.
        yield* grant(wide, readPermission, shop);
        expect(yield* all(shop)).toEqual(enrolled);

        // Revocation of the only grant takes the company out and moves the generation.
        yield* revoke(localGrant);
        const revoked = yield* all(shop);
        expect(revoked.ids).toEqual([wide.counterpartyId]);
        expect(revoked.generation).not.toBe(enrolled.generation);
        // Leaving the set by revocation leaves its buyer nothing to be admitted to.
        expect(yield* admits(localBuyer, local)).toBe(false);

        // Enrolment and the profile's own state move it again.
        const joined = yield* company({});
        const joinedBuyer = randomUUID();
        yield* grant(joined, readPermission, shop, joinedBuyer);
        expect(yield* admits(joinedBuyer, joined)).toBe(true);
        const afterJoin = yield* all(shop);
        expect(afterJoin.ids).toEqual([wide.counterpartyId, joined.counterpartyId].toSorted());
        expect(afterJoin.generation).not.toBe(revoked.generation);
        yield* admin`update commerce_customer_context.customer_profiles set lifecycle='SUSPENDED' where customer_profile_id=${joined.profileId}::uuid`;
        expect(yield* all(shop)).toEqual(revoked);
        expect(yield* admits(joinedBuyer, joined)).toBe(false);

        // Pages: keyset after a Counterparty, one row more than asked, every page stamped with the whole set.
        const extra = yield* Effect.forEach([1, 2, 3], () =>
          company({}).pipe(Effect.tap((created) => grant(created, readPermission, shop))),
        );
        const full = yield* all(shop);
        expect(full.ids).toEqual([wide, ...extra].map(({ counterpartyId }) => counterpartyId).toSorted());
        const first = yield* page(shop, undefined, 2);
        expect(first.generation).toBe(full.generation);
        expect(first.counterparties.map(({ counterpartyId }) => counterpartyId)).toEqual(full.ids.slice(0, 2));
        const second = yield* page(shop, full.ids[1], 3);
        expect(second.counterparties.map(({ counterpartyId }) => counterpartyId)).toEqual(full.ids.slice(2));
        // Each Counterparty is named with its own purchasing profile, the `profileId` a B2B admission names.
        expect(
          [...first.counterparties, ...second.counterparties].find(
            ({ counterpartyId }) => counterpartyId === wide.counterpartyId,
          ),
        ).toEqual({ counterpartyId: wide.counterpartyId, profileId: wide.profileId });
        // A change between pages shows in the generation the next page carries.
        const late = yield* company({});
        const lateBuyer = randomUUID();
        yield* grant(late, readPermission, null, lateBuyer);
        expect(yield* admits(lateBuyer, late)).toBe(true);
        expect((yield* page(shop, full.ids[1], 3)).generation).not.toBe(full.generation);

        // A profile under an open reconciliation case is not enrolled.
        const caseId = randomUUID();
        const collisionId = randomUUID();
        yield* admin`insert into commerce_customer_context.customer_profiles(tenant_id,legal_entity_id,customer_profile_id,profile_kind,lifecycle,revision) values(${fixture.tenantId}::uuid,${fixture.legalEntityId}::uuid,${collisionId}::uuid,'COUNTERPARTY','ACTIVE',1)`;
        yield* admin`insert into commerce_customer_context.profile_reconciliation_cases(tenant_id,legal_entity_id,profile_reconciliation_case_id,action_invocation_id,actor_principal_id,canonicalization_evidence,canonical_party_resource_id,colliding_profile_id,merge_resource_id,profile_kind,source_correlation_ref,source_profile_id,target_subject,trigger) values(${fixture.tenantId}::uuid,${fixture.legalEntityId}::uuid,${caseId}::uuid,${randomUUID()}::uuid,${fixture.manager.principalId}::uuid,'{"kind":"INTERNAL_OWNER_FIXTURE"}'::jsonb,${randomUUID()},${collisionId}::uuid,'internal-b2b-enrolment-review','COUNTERPARTY','internal-b2b-enrolment-review',${late.profileId}::uuid,'{}'::jsonb,'IMPORT_CORRELATION')`;
        yield* admin`insert into commerce_customer_context.profile_reconciliation_case_members(tenant_id,legal_entity_id,profile_reconciliation_case_id,customer_profile_id,member_position,observed_lifecycle) values(${fixture.tenantId}::uuid,${fixture.legalEntityId}::uuid,${caseId}::uuid,${late.profileId}::uuid,0,'ACTIVE')`;
        expect(yield* all(shop)).toEqual(full);
        expect(yield* admits(lateBuyer, late)).toBe(false);

        // The stored Counterparty id is free text. A company stored under an id no B2B admission can name is not
        // enrolled and leaves the generation alone; it never makes the list unreadable for the other companies.
        const admissible = Schema.is(B2bDiscoveryEnrolledCounterpartySchema.fields.counterpartyId);
        const inadmissible = [`legacy-${randomUUID()}`, `${randomUUID().slice(0, 14)}0${randomUUID().slice(15)}`];
        for (const counterpartyId of inadmissible) {
          expect(admissible(counterpartyId)).toBe(false);
          yield* grant(yield* company({ counterpartyId }), readPermission, null);
        }
        expect(yield* all(shop)).toEqual(full);
        // An upper-case id is one an admission accepts and matches exactly: it is enrolled as stored, in byte order.
        const shouted = yield* company({ counterpartyId: randomUUID().toUpperCase() });
        expect(admissible(shouted.counterpartyId)).toBe(true);
        yield* grant(shouted, readPermission, shop);
        const withShouted = yield* all(shop);
        expect(withShouted.ids).toEqual([...full.ids, shouted.counterpartyId].toSorted());
        expect(withShouted.generation).not.toBe(full.generation);
        const opening = yield* page(shop, undefined, 1);
        expect(opening.counterparties.map(({ counterpartyId }) => counterpartyId)).toEqual(withShouted.ids.slice(0, 1));
        const rest = yield* page(shop, withShouted.ids[0], 201);
        expect(rest.counterparties.map(({ counterpartyId }) => counterpartyId)).toEqual(withShouted.ids.slice(1));

        const [privileges] = yield* admin<{
          raw: boolean;
        }>`select has_table_privilege('ontos_runtime','commerce_customer_context.counterparty_commerce_access_grants','SELECT') raw`;
        expect(privileges).toEqual({ raw: false });
      }),
    ).pipe(Effect.provide(platform)),
  { timeout: 180_000 },
);
