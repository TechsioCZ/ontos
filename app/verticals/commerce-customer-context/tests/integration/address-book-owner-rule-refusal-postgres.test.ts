import { randomUUID } from 'node:crypto';

import {
  ActionPermissionDenied,
  defineScopedRoutine,
  runAction,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { mapAddSavedAddressActionProblem } from '../../api/add-saved-address-action-problems.ts';
import { AddSavedAddressActionForbiddenProblemSchema } from '../../shared/domain/add-saved-address-problems.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { addSavedAddressAction } from '../../src/actions/add-saved-address.action.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { enrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * Stage, 2026-11-12: the tenant owner holds "Plný přístup" and "Proč?" answers ALLOWED for
 * `commerce.customer-context.saved-address.add`, yet adding a saved address to an existing
 * Counterparty purchasing profile answered 403 `action_permission_denied` with no logged reason.
 *
 * The refusal is this owner's own rule (O67-Q1): a Counterparty-governed operation also needs an
 * ACTIVE owner-local Counterparty grant of the exact Counterparty Permission for the acting person,
 * which neither the v2 gate nor "Proč?" sees. The suite runs the stage shape for that decision — the
 * gate answers ALLOWED (as "Proč?" did), no legacy authorization tuple exists, the owner's real
 * overlay reads its real grant table — and proves the refusal now names the rule and the missing
 * right in the error and the 403 body, and that this grant, nothing else, decides it.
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
  routineKey: 'test.address-owner-rule.ensure-profile',
  schema: 'commerce_customer_context',
});
const GrantRowSchema = Schema.Struct({ permission_code: Schema.String, state: Schema.String });
const grantCounterpartyAccess = defineScopedRoutine({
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
  routineKey: 'test.address-owner-rule.grant',
  schema: 'commerce_customer_context',
});
const listCounterpartyGrants = defineScopedRoutine({
  name: 'list_access_grants',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'uuid' },
  ],
  resultSchema: GrantRowSchema,
  routineKey: 'test.address-owner-rule.list-grants',
  schema: 'commerce_customer_context',
});
const ProfileSchema = Schema.Struct({
  profileRef: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('NativeCounterpartyProfileId')) }),
});
const ownerRuleReasons = ['deny.owner.counterparty_grant_missing', 'requires.counterparty.address_book.manage'];

it.layer(Layer.merge(Layer.mergeAll(services, UnrecordedStaffWritersLive), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    'refuses a Counterparty address for the full-access owner by the owner grant rule and says why; another company, tenant or person is refused at the operation context before that rule',
    () =>
      Effect.gen(function* ownerRuleRefusal() {
        const snapshot = yield* enrollmentApplicationCompositionSnapshot;
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'stabilization-1268-address-plan',
        });
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            // "Proč?" on stage: ALLOWED through "Plný přístup". No legacy action tuple is written.
            access: 'allowed',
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
        const context = yield* Layer.build(
          fixture.layer.pipe(Layer.provide(commerceCustomerContextOwnerAuthorizationOverlayLive)),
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
        const payload = {
          origin: {
            kind: 'COMMERCE_ONLY',
            postalAddress: { addressLine1: '1 Stage Street', city: 'Prague', countryCode: 'CZ', postalCode: '11000' },
          },
          profile: {
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId: counterpartyId,
              resourceType: 'party.registry.counterparty',
              tenantId: fixture.tenantId,
            },
            kind: 'COUNTERPARTY',
            profileRef: {
              moduleId: 'commerce.customer-context',
              resourceId: profileRef.resourceId,
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
              tenantId: fixture.tenantId,
            },
          },
          purposes: ['DELIVERY'],
          reason: 'Stage owner address refusal',
        } as const;
        const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const addAs = (actor: typeof principal, idempotencyKey: string = randomUUID()) =>
          runAction({
            payload,
            principal: actor,
            registration: addSavedAddressAction,
            transport: {
              correlationId: randomUUID(),
              idempotencyKey,
              targetModuleKey: 'commerce.customer-context',
            },
          }).pipe(Effect.provideContext(context), Effect.result);
        const add = (idempotencyKey: string = randomUUID()) => addAs(principal, idempotencyKey);
        const grantsOfOwner = () =>
          fixture
            .prepareOwner(
              (transaction) =>
                transaction.invoke(listCounterpartyGrants, [counterpartyId, fixture.manager.principalId]),
              'required',
            )
            .pipe(Effect.provideContext(context));

        // No owner-local Counterparty grant: the owner rule refuses, and names the rule and the right.
        expect(yield* grantsOfOwner()).toEqual([]);
        const refusedKey = randomUUID();
        const refused = yield* add(refusedKey);
        if (Result.isSuccess(refused)) {
          return yield* Effect.die('The owner rule admitted an owner without a Counterparty grant');
        }
        expect(Schema.is(ActionPermissionDenied)(refused.failure)).toBe(true);
        expect(refused.failure).toMatchObject({ code: 'action_permission_denied', reasons: ownerRuleReasons });
        const problem = mapAddSavedAddressActionProblem(refused.failure);
        expect(Schema.is(AddSavedAddressActionForbiddenProblemSchema)(problem)).toBe(true);
        expect(problem).toMatchObject({
          code: 'action_permission_denied',
          reasons: ownerRuleReasons,
          status: 403,
        });

        // A same-key retry answers from the recorded rejection, with the same codes (no second decision).
        const retried = yield* add(refusedKey);
        if (Result.isSuccess(retried)) {
          return yield* Effect.die('A same-key retry of a refused invocation succeeded');
        }
        expect(retried.failure).toMatchObject({ code: 'action_permission_denied', reasons: ownerRuleReasons });

        // The owner rule's own right, written through its own grant routine, is exactly what admits.
        const [grant] = yield* fixture
          .prepareOwner(
            (transaction) =>
              transaction.invoke(grantCounterpartyAccess, [
                counterpartyId,
                fixture.manager.principalId,
                'counterparty.address_book.manage',
                null,
                fixture.manager.principalId,
                randomUUID(),
                'Stage owner address refusal control',
                true,
              ]),
            'required',
          )
          .pipe(Effect.provideContext(context));
        expect(grant).toMatchObject({ permission_code: 'counterparty.address_book.manage', state: 'ACTIVE' });
        const admitted = yield* add();
        if (Result.isFailure(admitted)) {
          return yield* Effect.die(admitted.failure);
        }
        expect(admitted.success.outcome).toBe('ADDED');

        // The grant admits exactly this person, in this company, on this request. A different company, a different
        // tenant and a different person id each carry the same admitted payload and the same ALLOWED v2 gate, and
        // each is refused at the operation context: the scope the owner's routines bind to is established from the
        // request's own principal, so none of them is ever resolved and the owner rule is never consulted. Each
        // refusal is named, so a later change that turned one of them into a different answer would fail here.
        const elsewhere = yield* addAs({ ...principal, legalEntityId: randomUUID() });
        if (Result.isSuccess(elsewhere)) {
          return yield* Effect.die('Another company of the tenant reached this Counterparty profile');
        }
        const otherTenant = yield* addAs({ ...principal, tenantId: randomUUID() });
        if (Result.isSuccess(otherTenant)) {
          return yield* Effect.die('Another tenant reached this Counterparty profile');
        }
        const otherPerson = yield* addAs({ ...principal, principalId: randomUUID() });
        if (Result.isSuccess(otherPerson)) {
          return yield* Effect.die('A person without a Counterparty grant added an address');
        }
        expect([elsewhere.failure.code, otherTenant.failure.code, otherPerson.failure.code]).toEqual([
          'operation_context_denied',
          'operation_context_denied',
          'operation_context_denied',
        ]);
        return true;
      }),
    180_000,
  );
});
