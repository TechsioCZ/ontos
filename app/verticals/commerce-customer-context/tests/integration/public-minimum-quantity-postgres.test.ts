import { randomUUID } from 'node:crypto';

import { ActionRuntime, ContextAccessLive, ReadRuntime, loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { CommerceQuantityRuleAdministrationPayloadSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { administerCommerceQuantityRuleAction } from '../../src/actions/administer-commerce-quantity-rule.action.ts';
import { publicMinimumQuantityRead } from '../../src/api/public-minimum-quantity.read.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import { partyRegistryRetailPartyResolverFactoryLive } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { profileCounterpartyRoleEligibilityResolverFactoryLive } from '../../src/profile-counterparty-role-eligibility.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const unitId = '66666666-6666-4666-8666-666666666666';

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect("states the smallest public quantity from the owner's own SHARED rules and from no profile rule", () =>
    Effect.gen(function* publicMinimumQuantity() {
      const connections = yield* loadDatabaseConnectionPair();
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [administerCommerceQuantityRuleAction.descriptor.actionKey],
          adminConnectionString: Redacted.make(connections.admin.connectionString),
          allowedAudiences: ['commerce-customer-context'],
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: 'a'.repeat(64),
          moduleAccess: 'configured-modules',
          moduleKeys: ['commerce.customer-context'],
          ownerRegistration: commerceCustomerContextRegistration,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        }),
        (resource) => resource.close().pipe(Effect.orDie),
      );
      const { legalEntityId, tenantId } = fixture;
      const ownerResolvers = Layer.mergeAll(
        partyRegistryGuestResolverFactoryLive,
        partyRegistryRetailPartyResolverFactoryLive,
        profileCounterpartyRoleEligibilityResolverFactoryLive,
        profileReactivationEligibilityEvaluatorFactoryLive.pipe(
          Layer.provide(profileReconfirmationPolicyUnavailableLive),
        ),
      );
      const overlay = commerceCustomerContextOwnerAuthorizationOverlayLive.pipe(Layer.provide(ContextAccessLive));
      const context = yield* Layer.build(Layer.mergeAll(fixture.layer.pipe(Layer.provide(overlay)), ownerResolvers));
      const actions = Context.get(context, ActionRuntime);
      const reads = Context.get(context, ReadRuntime);
      const principal = { ...fixture.manager, legalEntityId };
      const unitRef = {
        moduleId: 'commerce.catalog',
        resourceId: unitId,
        resourceType: 'commerce.catalog.product-unit',
        tenantId,
      };
      const createRule = (
        expectedGeneration: number,
        audience: 'ASSIGNMENT_ONLY' | 'SHARED',
        minimum: string,
        multiple: null | string,
      ) =>
        actions
          .runAction({
            payload: Schema.decodeUnknownSync(CommerceQuantityRuleAdministrationPayloadSchema)({
              _tag: 'CREATE_REVISION',
              expectedGeneration,
              revision: {
                effectiveFrom: '2020-01-01T00:00:00.000Z',
                effectiveTo: null,
                field: 'COMMERCE_QUANTITY_RULE',
                idempotencyKey: randomUUID(),
                lifecycle: 'ACTIVE',
                reason: 'Public minimum quantity',
                revisionId: randomUUID(),
                scope: { channelId: 'B2C', kind: 'CHANNEL_SELLER', sellingLegalEntityId: legalEntityId },
                value: {
                  audience,
                  basis: { kind: 'PURCHASE_UNIT', unitRef },
                  constraintMode: 'REPLACEABLE_ENVELOPE',
                  envelope: { kind: 'BOUNDED', maximum: null, minimum, multiple },
                  kind: 'COMMERCE_QUANTITY_RULE',
                  selector: { kind: 'ALL' },
                },
              },
            }),
            principal,
            registration: administerCommerceQuantityRuleAction,
            transport: {
              correlationId: randomUUID(),
              idempotencyKey: randomUUID(),
              targetModuleKey: 'commerce.customer-context',
            },
          })
          .pipe(Effect.provideContext(context));
      const ask = (channelId: 'B2B' | 'B2C' = 'B2C') =>
        reads
          .runRead({
            input: {
              channelId,
              commerceMarketId: randomUUID(),
              productId: randomUUID(),
              storefrontId: 'shop',
              unit: { divisible: false, ruleRevision: 1, step: '1', unitId },
              variantId: randomUUID(),
            },
            principal,
            registration: publicMinimumQuantityRead,
            transport: { correlationId: randomUUID() },
          })
          .pipe(Effect.provideContext(context));

      // A rule for assigned profiles states nothing about what anyone may buy.
      yield* createRule(0, 'ASSIGNMENT_ONLY', '2', null);
      expect(yield* ask()).toMatchObject({ outcome: 'NOT_PERMITTED', reason: 'NO_QUANTITY_POLICY' });
      yield* createRule(1, 'SHARED', '10', '4');
      expect(yield* ask()).toMatchObject({ amount: '12', outcome: 'PERMITTED' });
      expect(yield* ask('B2B')).toMatchObject({ reason: 'NO_QUANTITY_POLICY' });
    }),
  );
});
