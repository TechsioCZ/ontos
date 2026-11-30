import { randomUUID } from 'node:crypto';

import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type { StorefrontVisibilityProductId } from '@app/assortment-storefront-contracts/storefront-visibility';
import {
  ActionPayloadValidationError,
  ActionPermissionCheckError,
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
import { createApplicabilityBindingAction } from '../../src/actions/create-applicability-binding.action.ts';
import { createRuleRevisionAction } from '../../src/actions/create-rule-revision.action.ts';
import { createRuleAction } from '../../src/actions/create-rule.action.ts';
import { endApplicabilityBindingAction } from '../../src/actions/end-applicability-binding.action.ts';
import { replaceApplicabilityBindingAction } from '../../src/actions/replace-applicability-binding.action.ts';
import { retireRuleAction } from '../../src/actions/retire-rule.action.ts';
import { runStorefrontProductVisibility } from '../../src/api/storefront-product-visibility.read.ts';
import { assortmentOwnerAuthorizationOverlay } from '../../src/services/assortment-currentness.ts';
import { assortmentConfigurationReadSourceForScope } from '../../src/services/governed-configuration-read.service.ts';
import { assortmentMeaningFingerprint } from '../../src/services/policy-administration.service.ts';
import { assortmentRegistration } from '../../vertical.registration.ts';
import { guestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import { ownerWorld, visibilityContext } from '../support/storefront-visibility-owners.ts';

/*
 * The registered policy Actions through Core's real Action runtime, with the runtime role as the operation's only
 * database role. Core's live fixture scripts the access gate to answer allowed; nothing seeds a policy row.
 */

const effectiveFrom = '2020-01-01T00:00:00.000Z';
const attribution = { provenanceRef: 'test:policy-actions', reason: 'Policy Action proof' };
const actionKeys = [
  createRuleAction,
  createRuleRevisionAction,
  createApplicabilityBindingAction,
  endApplicabilityBindingAction,
  replaceApplicabilityBindingAction,
  retireRuleAction,
].map(({ descriptor }) => descriptor.actionKey);

/** The stale-basis fingerprint of one SHARED Binding of the Seller, as a staff client states it. */
const bindingBasis = (ruleRevisionId: string) =>
  assortmentMeaningFingerprint({
    bindingKind: 'SHARED',
    channelResourceId: 'B2C',
    customerGroupResourceId: null,
    effectiveFrom,
    marketResourceId: null,
    ruleRevisionId,
    storefrontResourceId: null,
    subjectKind: null,
    subjectResourceId: null,
  });

/** The stale-basis fingerprint of one unretired Rule, as a staff client states it. */
const ruleBasis = (stableCode: string, latestRevisionId: string, latestRevisionNumber: number) =>
  assortmentMeaningFingerprint({ latestRevisionId, latestRevisionNumber, retired: false, stableCode });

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
  const under = Effect.fn('PolicyActionsTest.under')(function* under(overlay: OwnerAuthorizationOverlayService) {
    const context = yield* Layer.build(
      fixture.layer.pipe(Layer.provide(Layer.succeed(OwnerAuthorizationOverlay, overlay))),
    );
    return { context, runtime: Context.get(context, ActionRuntime) };
  });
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

  return { bindingPayload, commercialScope, fixture, ref, request, rulePayload, under };
});

const productId = () => Schema.decodeSync(StorefrontVisibilityProductIdSchema)(randomUUID());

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
      const { context, runtime } = yield* under(allowOwnerAuthorizationOverlay);
      const createRule = (effect: 'ALLOW' | 'DENY', stableCode: string, hiddenProductId?: string) =>
        runtime
          .runAction({
            ...request(false),
            payload: rulePayload(effect, stableCode, hiddenProductId),
            registration: createRuleAction,
          })
          .pipe(Effect.provideContext(context));
      const bind = <Reference>(ruleRevisionRef: Reference) =>
        runtime
          .runAction({
            ...request(true),
            payload: bindingPayload(ruleRevisionRef),
            registration: createApplicabilityBindingAction,
          })
          .pipe(Effect.provideContext(context));
      const { runtime: runtimeClient } = yield* testDatabaseClients;
      const visitor = guestVisibilityFixture(
        { runtime: yield* makeTestDatabaseFromClient(runtimeClient, coreRelations) },
        { legalEntityId: fixture.legalEntityId, tenantId: fixture.tenantId },
      );
      const shown = productId();
      const hidden = productId();
      const visibility = (id: StorefrontVisibilityProductId) =>
        runStorefrontProductVisibility(
          { productId: id },
          visibilityContext(visitor, { world: () => ownerWorld() }),
        ).pipe(Effect.map(({ result }) => result.outcome));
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
            expectedBasisFingerprint: bindingBasis(deny.initialRuleRevisionRef.sourceRef.resourceId),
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
            expectedExistingBasisFingerprint: bindingBasis(allow.initialRuleRevisionRef.sourceRef.resourceId),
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
            expectedBasisFingerprint: ruleBasis(allowCode, revision.ruleRevisionRef.sourceRef.resourceId, 2),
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
 * The owner Current overlay the deployment composes cannot yet prove Catalog, Market or Storefront references, so it
 * refuses most of these commands whatever the database allows. This pins that boundary as it stands.
 */
it.live('reaches only the self-contained commands under the deployed owner Current question', () =>
  Effect.scoped(
    Effect.gen(function* deployedOwnerOverlay() {
      const { bindingPayload, fixture, request, rulePayload, under } = yield* policyTenant();
      const seeding = yield* under(allowOwnerAuthorizationOverlay);
      const deployed = yield* under(assortmentOwnerAuthorizationOverlay);
      const rule = yield* seeding.runtime
        .runAction({
          ...request(false),
          payload: rulePayload('ALLOW', 'deployed.overlay'),
          registration: createRuleAction,
        })
        .pipe(Effect.provideContext(seeding.context));
      const binding = yield* seeding.runtime
        .runAction({
          ...request(true),
          payload: bindingPayload(rule.initialRuleRevisionRef),
          registration: createApplicabilityBindingAction,
        })
        .pipe(Effect.provideContext(seeding.context));

      const refused = yield* Effect.all(
        [
          deployed.runtime
            .runAction({
              ...request(false),
              payload: rulePayload('ALLOW', 'deployed.refused'),
              registration: createRuleAction,
            })
            .pipe(Effect.provideContext(deployed.context), Effect.flip),
          deployed.runtime
            .runAction({
              ...request(true),
              payload: bindingPayload(rule.initialRuleRevisionRef),
              registration: createApplicabilityBindingAction,
            })
            .pipe(Effect.provideContext(deployed.context), Effect.flip),
          deployed.runtime
            .runAction({
              ...request(true),
              payload: {
                ...attribution,
                applicabilityBindingRef: binding.applicabilityBindingRef,
                effectiveAt: '2020-02-01T00:00:00.000Z',
                expectedBasisFingerprint: bindingBasis(rule.initialRuleRevisionRef.sourceRef.resourceId),
              },
              registration: endApplicabilityBindingAction,
            })
            .pipe(Effect.provideContext(deployed.context), Effect.flip),
        ],
        { concurrency: 1 },
      );
      // The overlay could not prove the command's references, which Core answers as an unavailable check.
      expect(refused.map((failure) => Schema.is(ActionPermissionCheckError)(failure))).toEqual([true, true, true]);
      expect(yield* storedPolicyRows(fixture.tenantId)).toEqual({ bindings: 1, rules: 1 });

      // A self-contained Revision and the Retirement are proven from Assortment's own records, read as the runtime role.
      const revision = yield* deployed.runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effect: 'ALLOW',
            expectedLatestRevision: 1,
            purpose: 'VISIBILITY',
            selector: { kind: 'ALL' },
            stableRuleRef: rule.stableRuleRef,
          },
          registration: createRuleRevisionAction,
        })
        .pipe(Effect.provideContext(deployed.context));
      expect(revision).toMatchObject({ revisionNumber: 2 });
      const retired = yield* deployed.runtime
        .runAction({
          ...request(false),
          payload: {
            ...attribution,
            effectiveAt: DateTime.formatIso(yield* DateTime.now),
            expectedBasisFingerprint: ruleBasis('deployed.overlay', revision.ruleRevisionRef.sourceRef.resourceId, 2),
            stableRuleRef: rule.stableRuleRef,
          },
          registration: retireRuleAction,
        })
        .pipe(Effect.provideContext(deployed.context));
      expect(retired).toMatchObject({ retired: true });
    }),
  ).pipe(Effect.provide(nodeCryptoLayer)),
);
