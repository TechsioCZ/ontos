import { randomUUID } from 'node:crypto';

import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type { StorefrontVisibilityProductId } from '@app/assortment-storefront-contracts/storefront-visibility';
import {
  ActionPayloadValidationError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionRuntime,
  allowOwnerAuthorizationOverlay,
  OwnerAuthorizationOverlay,
} from '@app/core-runtime';
import type { OwnerAuthorizationOverlayService } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { sql } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { loadDatabaseConnectionPair } from '../../../../packages/core-runtime/src/db/config.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { withAssortmentOwnerAuthorizationOverlay } from '../../api/index.ts';
import { createApplicabilityBindingAction } from '../../src/actions/create-applicability-binding.action.ts';
import { createRuleRevisionAction } from '../../src/actions/create-rule-revision.action.ts';
import { createRuleAction } from '../../src/actions/create-rule.action.ts';
import { endApplicabilityBindingAction } from '../../src/actions/end-applicability-binding.action.ts';
import { replaceApplicabilityBindingAction } from '../../src/actions/replace-applicability-binding.action.ts';
import { retireRuleAction } from '../../src/actions/retire-rule.action.ts';
import { runStorefrontProductVisibility } from '../../src/api/storefront-product-visibility.read.ts';
import { AssortmentConfigurationRequestSchema } from '../../shared/domain/governed-read-contracts.ts';
import { AssortmentPolicyConflict, AssortmentPolicyLifecycleConflict } from '../../shared/domain/policy-errors.ts';
import {
  assortmentOwnerAuthorizationOverlay,
  configurationCurrentnessFacts,
} from '../../src/services/assortment-currentness.ts';
import { assortmentConfigurationReadSourceForScope } from '../../src/services/governed-configuration-read.service.ts';
import { assortmentRegistration } from '../../vertical.registration.ts';
import { guestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import {
  categoryReadPath,
  delegationPath,
  relayingScope,
  selectorOwnerNetwork,
} from '../support/selector-owner-network.ts';
import type { SelectorOwnerWorld } from '../support/selector-owner-network.ts';
import { ownerWorld, visibilityContext } from '../support/storefront-visibility-owners.ts';

/*
 * The registered policy Actions through Core's real Action runtime, with the runtime role as the operation's only
 * database role. Core's live fixture scripts the access gate to answer allowed; nothing seeds a policy row.
 */

const effectiveFrom = '2020-01-01T00:00:00.000Z';
/** A trusted operation time after every period these tests open or end. */
const readAt = DateTime.makeUnsafe('2025-01-01T00:00:00.000Z');
const attribution = { provenanceRef: 'test:policy-actions', reason: 'Policy Action proof' };
const actionKeys = [
  createRuleAction,
  createRuleRevisionAction,
  createApplicabilityBindingAction,
  endApplicabilityBindingAction,
  replaceApplicabilityBindingAction,
  retireRuleAction,
].map(({ descriptor }) => descriptor.actionKey);

/**
 * The stale-basis fingerprint a staff client reads back for one Rule or Binding, after the deployed owner Current
 * question allows that configuration read.
 */
const basisOf = <Reference>(reader: GuestVisibilityFixture, resourceRef: Reference) =>
  reader.asRuntime((transaction) =>
    Effect.gen(function* readBasis() {
      const request = Schema.decodeUnknownSync(AssortmentConfigurationRequestSchema)({ resource: resourceRef });
      expect(
        yield* assortmentOwnerAuthorizationOverlay.authorize(transaction, {
          capabilityKey: 'commerce.assortment.configuration.read',
          operation: 'read',
          operationAt: readAt,
          operationKey: 'commerce.assortment.api.configuration',
          ownerFacts: configurationCurrentnessFacts(request),
          owningModuleKey: 'commerce.assortment',
          scope: reader.scope,
          targets: [],
        }),
      ).toBe('allowed');
      const { configuration } = yield* assortmentConfigurationReadSourceForScope(transaction, reader.scope).resolve(
        request.resource,
        reader.scope,
      );
      return configuration.kind === 'BINDING' || configuration.kind === 'RULE'
        ? configuration.value.basisFingerprint
        : undefined;
    }),
  );

/**
 * One Tenant of Core's live fixture. `under` is Core's real Action runtime answering the owner's Current question with
 * the given overlay; the payloads are what a staff client states.
 */
const policyTenant = Effect.fn('PolicyActionsTest.policyTenant')(function* policyTenant() {
  const connections = yield* loadDatabaseConnectionPair();
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: 'a'.repeat(64),
      moduleKeys: ['commerce.assortment'],
      ownerRegistration: assortmentRegistration,
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (resource) => resource.close().pipe(Effect.orDie),
  );
  const { legalEntityId, manager, tenantId } = fixture;
  /** One staff request; a company Action names the Seller, a tenant-wide one must not. */
  const request = (company: boolean) => ({
    principal: company ? { ...manager, legalEntityId } : manager,
    transport: { correlationId: randomUUID(), idempotencyKey: randomUUID(), targetModuleKey: 'commerce.assortment' },
  });

  const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType,
    tenantId,
  });
  const commercialScope = {
    channelRef: ref('commerce.channel', 'commerce.channel.channel', 'B2C'),
    sellingLegalEntityRef: ref('core.identity', 'core.identity.legal-entity', legalEntityId),
  };
  const rulePayload = (effect: 'ALLOW' | 'DENY', stableCode: string, hiddenProductId?: string) => ({
    ...attribution,
    effect,
    purpose: 'VISIBILITY',
    selector:
      hiddenProductId === undefined
        ? { kind: 'ALL' }
        : { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'commerce.catalog.product', hiddenProductId) },
    stableCode,
  });
  const bindingPayload = <Reference>(ruleRevisionRef: Reference) => ({
    ...attribution,
    audience: { kind: 'SHARED' },
    commercialScope,
    effectiveFrom,
    ruleRevisionRef,
  });

  const under = Effect.fn('PolicyActionsTest.under')(function* under(overlay: OwnerAuthorizationOverlayService) {
    const context = yield* Layer.build(
      fixture.layer.pipe(Layer.provide(Layer.succeed(OwnerAuthorizationOverlay, overlay))),
    );
    const runtime = Context.get(context, ActionRuntime);
    const publishRule = <Payload>(payload: Payload) =>
      runtime
        .runAction({ ...request(false), payload, registration: createRuleAction })
        .pipe(Effect.provideContext(context));
    const bind = <Payload>(payload: Payload) =>
      runtime
        .runAction({ ...request(true), payload, registration: createApplicabilityBindingAction })
        .pipe(Effect.provideContext(context));
    /** Binds one Rule Revision to the whole shop as a company staff request. */
    const bindShopWide = <Reference>(ruleRevisionRef: Reference) => bind(bindingPayload(ruleRevisionRef));
    return { bind, bindShopWide, context, publishRule, runtime };
  });
  return { bindingPayload, commercialScope, fixture, ref, request, rulePayload, under };
});

const productId = () => Schema.decodeSync(StorefrontVisibilityProductIdSchema)(randomUUID());

/** What anonymous browsing of this seller answers about single Products, through the runtime role. */
const anonymousShop = Effect.fn('PolicyActionsTest.anonymousShop')(function* anonymousShop(
  seller: { readonly legalEntityId: string; readonly tenantId: string },
  catalog = ownerWorld(),
) {
  const { runtime } = yield* testDatabaseClients;
  const visitor = guestVisibilityFixture(
    { runtime: yield* makeTestDatabaseFromClient(runtime, coreRelations) },
    { legalEntityId: seller.legalEntityId, tenantId: seller.tenantId },
  );
  const visibility = (id: StorefrontVisibilityProductId) =>
    runStorefrontProductVisibility({ productId: id }, visibilityContext(visitor, { world: () => catalog })).pipe(
      Effect.map(({ result }) => result.outcome),
    );
  return { visibility, visitor };
});

class DeployedOverlay extends Context.Service<DeployedOverlay, OwnerAuthorizationOverlayService>()(
  'assortment.tests/DeployedOverlay',
) {}

/** The owner overlay exactly as the deployed Assortment process composes it, with its real owner checks. */
const deployedOwnerOverlayOf = DeployedOverlay.pipe(
  Effect.provide(withAssortmentOwnerAuthorizationOverlay(Layer.effect(DeployedOverlay, OwnerAuthorizationOverlay))),
);

const storedPolicyRows = Effect.fn('PolicyActionsTest.storedRows')(function* storedRows(tenantId: string) {
  const { admin } = yield* testDatabaseClients;
  const database = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const [row] = yield* database.execute<{ readonly bindings: number; readonly rules: number }>(
    sql`select
          (select count(*)::int from assortment.assortment_applicability_bindings where tenant_id = ${tenantId}) as bindings,
          (select count(*)::int from assortment.assortment_stable_rules where tenant_id = ${tenantId}) as rules`,
    'objects',
  );
  return row;
});

it.live('configures and revokes anonymous visibility through the Actions, their owner Current question answered', () =>
  Effect.scoped(
    Effect.gen(function* configureThroughActions() {
      const { bindingPayload, commercialScope, fixture, ref, request, rulePayload, under } = yield* policyTenant();
      const { bindShopWide: bind, context, runtime } = yield* under(allowOwnerAuthorizationOverlay);
      const createRule = (effect: 'ALLOW' | 'DENY', stableCode: string, hiddenProductId?: string) =>
        runtime
          .runAction({
            ...request(false),
            payload: rulePayload(effect, stableCode, hiddenProductId),
            registration: createRuleAction,
          })
          .pipe(Effect.provideContext(context));
      const { visibility, visitor } = yield* anonymousShop(fixture);
      const shown = productId();
      const hidden = productId();
      const both = Effect.all([visibility(shown), visibility(hidden)], { concurrency: 1 });

      // A reference from another identity space is refused before anything is stored.
      const allowCode = `actions.${randomUUID()}`;
      const allow = yield* createRule('ALLOW', allowCode);
      const refused = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...bindingPayload(allow.initialRuleRevisionRef),
            commercialScope: {
              ...commercialScope,
              commerceMarketRef: ref('commerce.market', 'commerce.market.market', randomUUID()),
            },
          },
          registration: createApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context), Effect.flip);
      expect(Schema.is(ActionPayloadValidationError)(refused)).toBe(true);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual({ bindings: 0, rules: 1 });

      // ALLOW makes both Products visible.
      const allowBinding = yield* bind(allow.initialRuleRevisionRef);
      expect(allowBinding).toMatchObject({ created: true });
      expect(yield* both).toEqual(['DISCLOSABLE', 'DISCLOSABLE']);

      // DENY hides its Product, and ending that Binding shows it again.
      const deny = yield* createRule('DENY', `actions.${randomUUID()}`, hidden);
      const denyBinding = yield* bind(deny.initialRuleRevisionRef);
      expect(yield* both).toEqual(['DISCLOSABLE', 'NOT_DISCLOSABLE']);
      const ended = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            applicabilityBindingRef: denyBinding.applicabilityBindingRef,
            effectiveAt: '2020-02-01T00:00:00.000Z',
            expectedBasisFingerprint: yield* basisOf(visitor, denyBinding.applicabilityBindingRef),
          },
          registration: endApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(ended).toMatchObject({ ended: true });
      expect(yield* visibility(hidden)).toBe('DISCLOSABLE');

      // A new DENY Revision replaces the ALLOW Binding atomically.
      const revision = yield* runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effect: 'DENY',
            expectedLatestRevision: 1,
            purpose: 'VISIBILITY',
            selector: { kind: 'ALL' },
            stableRuleRef: allow.stableRuleRef,
          },
          registration: createRuleRevisionAction,
        })
        .pipe(Effect.provideContext(context));
      const replacedAt = '2020-03-01T00:00:00.000Z';
      const replaced = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            effectiveAt: replacedAt,
            existingBindingRef: allowBinding.applicabilityBindingRef,
            expectedExistingBasisFingerprint: yield* basisOf(visitor, allowBinding.applicabilityBindingRef),
            proposedAudience: { kind: 'SHARED' },
            proposedCommercialScope: commercialScope,
            proposedEffectiveFrom: replacedAt,
            proposedRuleRevisionRef: revision.ruleRevisionRef,
          },
          registration: replaceApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(replaced).toMatchObject({ replaced: true });
      expect(yield* visibility(shown)).toBe('NOT_DISCLOSABLE');

      // Retirement ends further use of the Rule, and the configuration read states it.
      const retired = yield* runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effectiveAt: DateTime.formatIso(yield* DateTime.now),
            expectedBasisFingerprint: yield* basisOf(visitor, allow.stableRuleRef),
            stableRuleRef: allow.stableRuleRef,
          },
          registration: retireRuleAction,
        })
        .pipe(Effect.provideContext(context));
      expect(retired).toMatchObject({ retired: true });
      const configuration = yield* visitor.asRuntime((transaction) =>
        assortmentConfigurationReadSourceForScope(transaction, visitor.scope).resolve(
          { ...allow.stableRuleRef, resourceType: 'commerce.assortment.stable-rule' },
          visitor.scope,
        ),
      );
      expect(configuration.configuration).toMatchObject({ kind: 'RULE', value: { stableCode: allowCode } });
      expect(configuration.configuration.value).toHaveProperty('retiredAt');
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual({ bindings: 3, rules: 2 });
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);

/*
 * The same Actions under the owner Current overlay the deployment composes. What staff publish here needs no other
 * owner; everything outside what staff may publish is refused and stores nothing.
 */
it.live('publishes and revokes shop-wide visibility under the deployed owner Current question', () =>
  Effect.scoped(
    Effect.gen(function* deployedOwnerOverlay() {
      const { bindingPayload, commercialScope, fixture, ref, request, rulePayload, under } = yield* policyTenant();
      const { bind, context, publishRule: createRule, runtime } = yield* under(yield* deployedOwnerOverlayOf);
      const { runtime: runtimeClient } = yield* testDatabaseClients;
      const visitor = guestVisibilityFixture(
        { runtime: yield* makeTestDatabaseFromClient(runtimeClient, coreRelations) },
        { legalEntityId: fixture.legalEntityId, tenantId: fixture.tenantId },
      );
      const shown = productId();
      const visibility = runStorefrontProductVisibility(
        { productId: shown },
        visibilityContext(visitor, { world: () => ownerWorld() }),
      ).pipe(Effect.map(({ result }) => result.outcome));

      // "Show all": an ALLOW ALL Rule and its whole-shop Binding.
      const allowCode = `actions.${randomUUID()}`;
      const allow = yield* createRule(rulePayload('ALLOW', allowCode));
      const allowBinding = yield* bind(bindingPayload(allow.initialRuleRevisionRef));
      expect(yield* visibility).toBe('DISCLOSABLE');

      // A DENY of the same specificity leaves the Product undecided until its Binding is ended.
      const deny = yield* createRule(rulePayload('DENY', `actions.${randomUUID()}`));
      const denyBinding = yield* bind(bindingPayload(deny.initialRuleRevisionRef));
      expect(yield* visibility).toBe('NOT_DISCLOSABLE');
      const ended = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            applicabilityBindingRef: denyBinding.applicabilityBindingRef,
            effectiveAt: '2020-02-01T00:00:00.000Z',
            expectedBasisFingerprint: yield* basisOf(visitor, denyBinding.applicabilityBindingRef),
          },
          registration: endApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(ended).toMatchObject({ ended: true });
      expect(yield* visibility).toBe('DISCLOSABLE');

      // Everything outside the slice stays refused, as an unavailable owner check, and stores nothing.
      const stored = yield* storedPolicyRows(fixture.tenantId);
      const allowRevision = allow.initialRuleRevisionRef;
      const marketRef = ref('commerce.market-catalog', 'commerce.market-catalog.market', randomUUID());
      const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'B2B');
      const groupRef = ref('commerce.customer-context', 'commerce.customer-context.customer-group', randomUUID());
      const refused = yield* Effect.all(
        [
          createRule({ ...rulePayload('ALLOW', `actions.${randomUUID()}`), purpose: 'PURCHASE' }).pipe(Effect.flip),
          bind({
            ...bindingPayload(allowRevision),
            commercialScope: { ...commercialScope, commerceMarketRef: marketRef },
          }).pipe(Effect.flip),
          bind({ ...bindingPayload(allowRevision), commercialScope: { ...commercialScope, channelRef } }).pipe(
            Effect.flip,
          ),
          bind({ ...bindingPayload(allowRevision), audience: { groupRef, kind: 'COMMERCE_CUSTOMER_GROUP' } }).pipe(
            Effect.flip,
          ),
        ],
        { concurrency: 1 },
      );
      expect(refused.map((failure) => Schema.is(ActionPermissionCheckError)(failure))).toEqual(refused.map(() => true));
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual(stored);

      // A new Revision changes nothing until the Binding that pins the old one is replaced.
      const revision = yield* runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effect: 'DENY',
            expectedLatestRevision: 1,
            purpose: 'VISIBILITY',
            selector: { kind: 'ALL' },
            stableRuleRef: allow.stableRuleRef,
          },
          registration: createRuleRevisionAction,
        })
        .pipe(Effect.provideContext(context));
      expect(yield* visibility).toBe('DISCLOSABLE');
      const replacedAt = '2020-03-01T00:00:00.000Z';
      const replaced = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            effectiveAt: replacedAt,
            existingBindingRef: allowBinding.applicabilityBindingRef,
            expectedExistingBasisFingerprint: yield* basisOf(visitor, allowBinding.applicabilityBindingRef),
            proposedAudience: { kind: 'SHARED' },
            proposedCommercialScope: commercialScope,
            proposedEffectiveFrom: replacedAt,
            proposedRuleRevisionRef: revision.ruleRevisionRef,
          },
          registration: replaceApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(replaced).toMatchObject({ replaced: true });
      expect(yield* visibility).toBe('NOT_DISCLOSABLE');

      // Retirement stops further use of the Rule, not the Binding that already pins it.
      const retired = yield* runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effectiveAt: DateTime.formatIso(yield* DateTime.now),
            expectedBasisFingerprint: yield* basisOf(visitor, allow.stableRuleRef),
            stableRuleRef: allow.stableRuleRef,
          },
          registration: retireRuleAction,
        })
        .pipe(Effect.provideContext(context));
      expect(retired).toMatchObject({ retired: true });
      expect(yield* visibility).toBe('NOT_DISCLOSABLE');
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);

/*
 * A Binding that is not yet effective cannot be ended, and one with an End fact can be neither ended again nor
 * replaced. A command stating a later instant would therefore publish something staff could not take back.
 */
it.live('refuses to schedule a change, so staff can always revoke what they published', () =>
  Effect.scoped(
    Effect.gen(function* refuseScheduledChanges() {
      const { bindingPayload, commercialScope, fixture, request, rulePayload, under } = yield* policyTenant();
      const { bind, context, publishRule, runtime } = yield* under(yield* deployedOwnerOverlayOf);
      const createRule = (effect: 'ALLOW' | 'DENY') => publishRule(rulePayload(effect, `actions.${randomUUID()}`));
      const { visibility, visitor } = yield* anonymousShop(fixture);
      const shown = productId();
      const allow = yield* createRule('ALLOW');
      const deny = yield* createRule('DENY');
      const mistyped = '2099-01-01T00:00:00.000Z';

      // A Binding that would only start later is not published.
      const scheduled = yield* bind({
        ...bindingPayload(allow.initialRuleRevisionRef),
        effectiveFrom: mistyped,
      }).pipe(Effect.flip);
      expect(Schema.is(AssortmentPolicyConflict)(scheduled)).toBe(true);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual({ bindings: 0, rules: 2 });

      yield* bind(bindingPayload(allow.initialRuleRevisionRef));
      const denyBinding = yield* bind(bindingPayload(deny.initialRuleRevisionRef));
      expect(yield* visibility(shown)).toBe('NOT_DISCLOSABLE');

      // Neither an End nor a replacement can be stated for later.
      const expectedBasisFingerprint = yield* basisOf(visitor, denyBinding.applicabilityBindingRef);
      const end = <Instant>(effectiveAt: Instant) =>
        runtime
          .runAction({
            ...request(true),
            payload: {
              ...attribution,
              applicabilityBindingRef: denyBinding.applicabilityBindingRef,
              effectiveAt,
              expectedBasisFingerprint,
            },
            registration: endApplicabilityBindingAction,
          })
          .pipe(Effect.provideContext(context));
      const endLater = yield* end(mistyped).pipe(Effect.flip);
      expect(Schema.is(AssortmentPolicyLifecycleConflict)(endLater)).toBe(true);
      const replaceLater = yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            effectiveAt: mistyped,
            existingBindingRef: denyBinding.applicabilityBindingRef,
            expectedExistingBasisFingerprint: expectedBasisFingerprint,
            proposedAudience: { kind: 'SHARED' },
            proposedCommercialScope: commercialScope,
            proposedEffectiveFrom: mistyped,
            proposedRuleRevisionRef: allow.initialRuleRevisionRef,
          },
          registration: replaceApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context), Effect.flip);
      expect(Schema.is(AssortmentPolicyLifecycleConflict)(replaceLater)).toBe(true);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual({ bindings: 2, rules: 2 });

      // The refused commands left the Binding endable, and ending it takes effect.
      expect(yield* end('2020-02-01T00:00:00.000Z')).toMatchObject({ ended: true });
      expect(yield* visibility(shown)).toBe('DISCLOSABLE');
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);

/*
 * Hiding one Product asks Catalog whether it exists, through the real delegation and Catalog clients over a stand-in
 * network. A saved reply is answered without asking again.
 */
it.live('hides one Product only when Catalog proves it, and asks no owner again for a replay', () =>
  Effect.scoped(
    Effect.gen(function* hideOneProduct() {
      const { fixture, ref, request, rulePayload, under } = yield* policyTenant();
      const { bindShopWide: bind, context, runtime } = yield* under(yield* deployedOwnerOverlayOf);
      const shown = productId();
      const hidden = productId();
      const missing = productId();
      const reachable: SelectorOwnerWorld = { absent: new Set([missing]), tenantId: fixture.tenantId };
      let world = reachable;
      const network = selectorOwnerNetwork(() => world);
      /** A tenant-wide staff request whose principal still carries the assertion Catalog is asked with. */
      const staffRequest = () => {
        const { principal, transport } = request(false);
        return { principal: relayingScope(principal), transport };
      };
      const createRule = <Payload>(payload: Payload, asked = staffRequest()) =>
        network.over(
          runtime
            .runAction({ ...asked, payload, registration: createRuleAction, savedReply: 'answer' })
            .pipe(Effect.provideContext(context)),
        );
      const { visibility, visitor } = yield* anonymousShop(fixture);
      const both = Effect.all([visibility(shown), visibility(hidden)], { concurrency: 1 });
      const allow = yield* createRule(rulePayload('ALLOW', `actions.${randomUUID()}`));
      yield* bind(allow.initialRuleRevisionRef);
      expect(network.calls).toEqual([]);

      // An unknown Product, a staff person Catalog refuses and an unreachable Catalog publish nothing.
      const stored = yield* storedPolicyRows(fixture.tenantId);
      const hide = (id: string) => rulePayload('DENY', `actions.${randomUUID()}`, id);
      const unknown = yield* createRule(hide(missing)).pipe(Effect.flip);
      expect(Schema.is(ActionPermissionDenied)(unknown)).toBe(true);
      world = { ...reachable, catalog: 'FORBIDDEN' };
      const forbidden = yield* createRule(hide(hidden)).pipe(Effect.flip);
      expect(Schema.is(ActionPermissionDenied)(forbidden)).toBe(true);
      world = { ...reachable, catalog: 'DOWN' };
      const unreachable = yield* createRule(hide(hidden)).pipe(Effect.flip);
      expect(Schema.is(ActionPermissionCheckError)(unreachable)).toBe(true);
      world = reachable;

      // A selector of another Tenant is refused before any owner is asked.
      const asked = network.calls.length;
      const foreign = hide(hidden);
      const crossTenant = yield* createRule({
        ...foreign,
        selector: {
          kind: 'PRODUCT',
          productRef: { ...ref('commerce.catalog', 'commerce.catalog.product', hidden), tenantId: randomUUID() },
        },
      }).pipe(Effect.flip);
      expect(Schema.is(ActionPermissionCheckError)(crossTenant)).toBe(true);
      expect(network.calls).toHaveLength(asked);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual(stored);

      // The proved Product is hidden once its Rule is bound; Binding asks nobody again.
      const original = staffRequest();
      const payload = hide(hidden);
      const deny = yield* createRule(payload, original);
      expect(network.calls.length).toBe(asked + 2);
      expect(yield* both).toEqual(['DISCLOSABLE', 'DISCLOSABLE']);
      const denyBinding = yield* bind(deny.initialRuleRevisionRef);
      expect(yield* both).toEqual(['DISCLOSABLE', 'NOT_DISCLOSABLE']);
      expect(network.calls.length).toBe(asked + 2);

      // The same command repeated after the Product vanished and Catalog went away answers its saved reply.
      world = { absent: new Set([hidden]), catalog: 'DOWN', tenantId: fixture.tenantId };
      expect(yield* createRule(payload, original)).toEqual(deny);
      expect(network.calls.length).toBe(asked + 2);
      world = reachable;

      // A new Revision that selects an unknown Product is refused the same way.
      const revise = (id: string) =>
        network.over(
          runtime
            .runAction({
              ...staffRequest(),
              payload: {
                ...attribution,
                effect: 'DENY',
                expectedLatestRevision: 1,
                purpose: 'VISIBILITY',
                selector: { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'commerce.catalog.product', id) },
                stableRuleRef: deny.stableRuleRef,
              },
              registration: createRuleRevisionAction,
            })
            .pipe(Effect.provideContext(context)),
        );
      expect(Schema.is(ActionPermissionDenied)(yield* revise(missing).pipe(Effect.flip))).toBe(true);
      expect(yield* revise(shown)).toMatchObject({ created: true, revisionNumber: 2 });

      // Unhiding is ending the Binding, and ending asks nobody.
      const calls = network.calls.length;
      yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            applicabilityBindingRef: denyBinding.applicabilityBindingRef,
            effectiveAt: '2020-02-01T00:00:00.000Z',
            expectedBasisFingerprint: yield* basisOf(visitor, denyBinding.applicabilityBindingRef),
          },
          registration: endApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(yield* both).toEqual(['DISCLOSABLE', 'DISCLOSABLE']);
      expect(network.calls).toHaveLength(calls);
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);

it.live('hides one Category only when Catalog proves it', () =>
  Effect.scoped(
    Effect.gen(function* hideOneCategory() {
      const { fixture, ref, request, rulePayload, under } = yield* policyTenant();
      const { bindShopWide: bind, context, runtime } = yield* under(yield* deployedOwnerOverlayOf);
      const outside = productId();
      const inside = productId();
      const categoryId = randomUUID();
      const missing = randomUUID();
      const network = selectorOwnerNetwork(() => ({ absent: new Set([missing]), tenantId: fixture.tenantId }));
      const createRule = <Payload>(payload: Payload) => {
        const { principal, transport } = request(false);
        return network.over(
          runtime
            .runAction({ payload, principal: relayingScope(principal), registration: createRuleAction, transport })
            .pipe(Effect.provideContext(context)),
        );
      };
      const hide = (id: string) => ({
        ...rulePayload('DENY', `actions.${randomUUID()}`),
        selector: { categoryRef: ref('commerce.catalog', 'commerce.catalog.product-category', id), kind: 'CATEGORY' },
      });
      const { visibility, visitor } = yield* anonymousShop(
        fixture,
        ownerWorld({ products: new Map([[inside, [categoryId]]]) }),
      );
      const both = Effect.all([visibility(outside), visibility(inside)], { concurrency: 1 });
      const allow = yield* createRule(rulePayload('ALLOW', `actions.${randomUUID()}`));
      yield* bind(allow.initialRuleRevisionRef);

      const stored = yield* storedPolicyRows(fixture.tenantId);
      expect(Schema.is(ActionPermissionDenied)(yield* createRule(hide(missing)).pipe(Effect.flip))).toBe(true);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual(stored);

      const deny = yield* createRule(hide(categoryId));
      const denyBinding = yield* bind(deny.initialRuleRevisionRef);
      expect(yield* both).toEqual(['DISCLOSABLE', 'NOT_DISCLOSABLE']);
      const proof = [delegationPath, categoryReadPath];
      expect(network.calls.map(({ path }) => path)).toEqual([...proof, ...proof]);

      yield* runtime
        .runAction({
          ...request(true),
          payload: {
            ...attribution,
            applicabilityBindingRef: denyBinding.applicabilityBindingRef,
            effectiveAt: '2020-02-01T00:00:00.000Z',
            expectedBasisFingerprint: yield* basisOf(visitor, denyBinding.applicabilityBindingRef),
          },
          registration: endApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(context));
      expect(yield* both).toEqual(['DISCLOSABLE', 'DISCLOSABLE']);
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);
