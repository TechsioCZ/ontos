import { NodeCrypto } from '@effect/platform-node';
import { ActionPermissionDenied } from '@app/core-runtime';
import { makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { changeVariantAction } from '../../src/actions/change-variant.action.ts';
import { catalogRegistration } from '../../vertical.registration.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;

const VARIANT_CHANGE_CAPABILITY = 'commerce.catalog.variant.change';

const principal = {
  authBindingId: '77777777-7777-4777-8777-777777777777',
  authContextRef: 'better-auth-session:variant-editor',
  authMethod: 'session' as const,
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
};

/** Runs one material Variant change under a gate that answers only the capabilities named in `access`. */
const runChange = (access: Readonly<Record<string, 'allowed' | 'denied'>>) =>
  Effect.gen(function* runVariantChange() {
    const harness = yield* makeActionTestHarness({ access, ownerRegistration: catalogRegistration });
    const payload = yield* Schema.decodeUnknownEffect(changeVariantAction.descriptor.payloadSchema)({
      classification: 'EVIDENCED_RECORD_CORRECTION',
      currentProductRef: productRef,
      evidenceRefs: ['patch-1804-record'],
      expectedVariantRevision: 1,
      originalDataErrorEvidenceRef: 'patch-1804-record',
      reason: 'Correct the recorded Variant facts',
      variantRef,
    });
    const failure = yield* harness.runtime
      .runAction({
        payload,
        principal,
        registration: changeVariantAction,
        transport: { correlationId: 'variant-change', idempotencyKey: 'variant-change-once' },
      })
      .pipe(Effect.flip);
    return { failure, snapshot: harness.snapshot() };
  });

it.layer(NodeCrypto.layer)((suite) => {
  /**
   * #1804 (CAT-03-T06): the native witness scripts its access gate to allow, so Catalog's own capability decision for
   * a material Variant change is not exercised there. The gate here answers per capability key and denies every key it
   * is not told about, so the Action is refused before its handler unless Catalog asks for exactly its own capability.
   */
  suite.effect('refuses a material Variant change to a Principal without the Variant change capability', () =>
    Effect.gen(function* deniedMaterialChange() {
      // Another capability is allowed: only the key Catalog asks for can let the change through.
      const { failure, snapshot } = yield* runChange({ 'commerce.catalog.some.other.capability': 'allowed' });
      expect(Schema.is(ActionPermissionDenied)(failure)).toBe(true);
      expect(snapshot.permissionDenials).toHaveLength(1);
      expect(snapshot.invocations[0]).toMatchObject({ status: 'rejected' });
      expect(snapshot.transactionCount).toBe(0);
      expect(snapshot.stages).not.toContain('handler_executed');
      expect(snapshot.committed).toHaveLength(0);
    }),
  );

  suite.effect('lets a Principal holding the Variant change capability reach the handler', () =>
    Effect.gen(function* allowedMaterialChange() {
      const { failure, snapshot } = yield* runChange({ [VARIANT_CHANGE_CAPABILITY]: 'allowed' });
      expect(changeVariantAction.descriptor.accessDeclaration?.key).toBe(VARIANT_CHANGE_CAPABILITY);
      expect(snapshot.permissionDenials).toHaveLength(0);
      // The handler ran: it reached the Cart population read the harness does not provide, which is not a refusal.
      expect(Predicate.isTagged(failure, 'VariantCurrentBasisUnavailable')).toBe(true);
      expect(snapshot.stages).toContain('invocation_running');
    }),
  );
});
