import { randomUUID } from 'node:crypto';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../packages/core-runtime/src/db/scoped-transaction.ts';
import { ASSORTMENT_CANONICAL_REFERENCES as refs } from '../../verticals/assortment/shared/domain/canonical-references.ts';
import {
  checkDiscoveryOmissions,
  checkDiscoveryGuestVisibility,
} from '../integration/support/commerce-search-discovery-omissions.mts';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const marketId = randomUUID();
const storefrontId = randomUUID();
const policyEpoch = randomUUID();
const first = randomUUID();
const third = randomUUID();
const last = randomUUID();
const limitProductIds = [first, randomUUID(), third, randomUUID(), randomUUID(), last];
const input = {
  basisKey: `v1:${'a'.repeat(64)}`,
  commercialScope: {
    channelRef: { ...refs.channel, resourceId: 'B2C', tenantId },
    commerceMarketRef: { ...refs.market, resourceId: marketId, tenantId },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    storefrontRef: { ...refs.storefront, resourceId: storefrontId, tenantId },
  },
  hiddenProductId: randomUUID(),
  limitProductIds,
  permittedProductId: randomUUID(),
  policyEpoch,
  tenantId,
} as const;
const binding = (selectorResourceId: string, revisionEffect: 'ALLOW' | 'DENY') => ({
  bindingEnd: null,
  bindingId: randomUUID(),
  channelResourceId: 'B2C',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  marketResourceId: marketId,
  revisionEffect,
  revisionId: randomUUID(),
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: refs.product.moduleId,
  selectorResourceId,
  selectorResourceType: refs.product.resourceType,
  semanticFingerprint: randomUUID(),
  stableRuleId: randomUUID(),
  stableRuleRetiredAt: null,
  storefrontResourceId: storefrontId,
});
const base = [
  ...limitProductIds.map((id) => binding(id, 'ALLOW')),
  binding(input.hiddenProductId, 'DENY'),
  binding(input.permittedProductId, 'DENY'),
];
const conflicts = [binding(first, 'DENY'), binding(third, 'DENY')];
const seller: OperationalScope = {
  authBindingId: randomUUID(),
  authContextRef: 'storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'test-discovery-omissions',
  legalEntityId,
  principalId: randomUUID(),
  tenantId,
  trustedStorefrontId: 'native-shop-cz',
};
const check = Effect.fnUntraced(function* check(
  omitted: 0 | 1 | 2 | 'A' | 'B',
  bindings: readonly ReturnType<typeof binding>[],
  generation: string = policyEpoch,
) {
  yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
  const connection = testSqlConnection(() => Effect.die('The live decision issues no SQL outside its routines'));
  const database = yield* makeWithDefaults().pipe(
    Effect.provideContext(
      yield* Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    ),
  );
  const answer = (name: string) => {
    if (name === 'lock_decision_set_fence') {
      return [{ generation }];
    }
    if (name === 'read_guest_visibility_candidates') {
      return [{ payload: { bindings, generation } }];
    }
    throw new Error(`Unexpected routine: ${name}`);
  };
  const transaction = yield* installOperationalScopeFromTransactionService(seller).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({
        invoke: (routine) =>
          Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(answer(routine.name)).pipe(Effect.orDie),
      }),
      select: database.select.bind(database),
      update: database.update.bind(database),
      verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
    }),
  );
  if (omitted === 'A' || omitted === 'B') {
    return yield* checkDiscoveryGuestVisibility(transaction, {
      ...input,
      deniedProductIds: omitted === 'A' ? [input.hiddenProductId, input.permittedProductId] : [],
      eligibleProductIds: omitted === 'A' ? [first] : [first, third],
    });
  }
  return yield* checkDiscoveryOmissions(transaction, input, omitted);
});

it.effect('returns the observed epoch only with the expected conflicts on the first and third Products', () =>
  Effect.gen(function* verifyEpoch() {
    for (const omitted of [0, 1, 2] as const) {
      expect(yield* check(omitted, [...base, ...conflicts.slice(0, omitted)])).toBe(policyEpoch);
    }
  }),
);

const withoutFirst = base.filter((row) => row.selectorResourceId !== first);
it.effect.each([
  ['DENY alone', [...withoutFirst, binding(first, 'DENY')]],
  ['no binding', withoutFirst],
  [
    'a denial beyond the page',
    [...base.filter((row) => row.selectorResourceId !== last), binding(first, 'DENY'), binding(last, 'DENY')],
  ],
] as const)('rejects %s as evidence for one conflict', ([, bindings]) =>
  Effect.gen(function* rejectMismatch() {
    expect(yield* Effect.flip(check(1, bindings))).toBeInstanceOf(Error);
  }),
);
it.effect('rejects matching decisions at another policy epoch', () =>
  Effect.gen(function* rejectEpoch() {
    expect(yield* Effect.flip(check(0, base, randomUUID()))).toBeInstanceOf(Error);
  }),
);

it.effect('requires current unconflicted owner decisions for both visibility rosters', () =>
  Effect.gen(function* visibility() {
    for (const roster of ['A', 'B'] as const) {
      const observe = check(roster, base);
      expect(yield* observe).toBe(policyEpoch);
      expect(yield* observe).toBe(policyEpoch);
      yield* Effect.flip(check(roster, base, randomUUID()));
      yield* Effect.flip(check(roster, [...base, ...conflicts]));
      yield* Effect.flip(check(roster, withoutFirst));
    }
    yield* Effect.flip(
      check(
        'B',
        base.filter((row) => row.selectorResourceId !== third),
      ),
    );
    for (const id of [input.hiddenProductId, input.permittedProductId]) {
      const allow = binding(id, 'ALLOW');
      yield* Effect.flip(check('A', [...base, allow]));
      yield* Effect.flip(check('A', [...base.filter((row) => row.selectorResourceId !== id), allow]));
    }
  }),
);
