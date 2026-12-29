import { NodeCrypto } from '@effect/platform-node';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionUnavailableError,
  OntosModuleDeploymentContractSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import {
  compositionFixtureContentDigest,
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
  sealApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Effect, Layer, Ref, Schema } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CartSweepActions } from '../../src/sweep/sweep-actions.ts';
import { CartSweepUnavailable } from '../../src/sweep/cart-sweep-unavailable.ts';
import type { CartSweepResult, CartSweepRun } from '../../src/sweep/sweep-actions.ts';
import {
  ENABLED_VARIABLE,
  SWEEP_MAX_ROUNDS,
  TENANTS_VARIABLE,
  sweepKeyOf,
  sweepTick,
} from '../../src/sweep/sweep-scheduler.ts';

/*
 * The sweep loop's own tick (#1978): whom it runs the registered Action for, and when it runs nothing. The Action itself is
 * a recording stand-in; the lifecycle service behind it has its own tests.
 */

const BUILD = 'build-under-test';
const TENANT = '10000000-0000-4000-8000-000000000001';
const OTHER_TENANT = '10000000-0000-4000-8000-000000000002';
const LEGAL_ENTITIES = ['30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002'] as const;
const crypto = Layer.mergeAll(Digest.layerWebCrypto, NodeCrypto.layer, SecureRandom.layerWebCrypto);

const snapshot = Effect.gen(function* approvedSnapshot() {
  const fixture = yield* makeApplicationCompositionSnapshotFixture(['commerce-cart'], BUILD);
  const contract = yield* Schema.decodeEffect(OntosModuleDeploymentContractSchema)(
    makeModuleContractFixture({ appId: 'commerce-cart', buildMarker: BUILD, moduleId: 'commerce.cart' }),
  );
  const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    contract,
  );
  const sha256 = compositionFixtureContentDigest(contractDocument);
  const composition = sealApplicationCompositionFixture({
    ...fixture.composition,
    modules: fixture.composition.modules.map((module) => ({
      ...module,
      contract: { ...module.contract, sha256 },
      contractDocument,
      moduleId: 'commerce.cart',
      publicContract: { ...module.publicContract, id: 'commerce.cart', sha256 },
    })),
  });
  return { ...fixture, composition } satisfies ActiveApplicationCompositionSnapshot;
});

const authority = Layer.effect(
  ActiveApplicationCompositionService,
  Effect.gen(function* compositionAuthority() {
    const platform = yield* Layer.build(crypto);
    return makeActiveApplicationCompositionService(
      snapshot.pipe(
        Effect.provideContext(platform),
        Effect.mapError(
          (cause) => new ActiveApplicationCompositionUnavailableError({ cause, reason: 'Fake authority' }),
        ),
      ),
    );
  }),
);

interface Behaviour {
  /** Legal Entities that fail their run with an outage. */
  readonly failing?: readonly string[];
  /** The Legal Entities holding OPEN Carts, per Tenant; the default is both. */
  readonly holding?: Readonly<Record<string, readonly string[]>>;
  readonly more?: boolean;
  readonly notEnrolled?: readonly string[];
}

const sweeping = (
  calls: Ref.Ref<readonly CartSweepRun[]>,
  { failing = [], holding, more = false, notEnrolled = [] }: Behaviour = {},
) =>
  CartSweepActions.of({
    enrolled: (tenantId) =>
      notEnrolled.includes(tenantId)
        ? Effect.fail(new CartSweepUnavailable({ failure: 'SystemPrincipalContextDeniedError', refused: true }))
        : Effect.void,
    legalEntitiesWithOpenCarts: (tenantId) => Effect.succeed(holding?.[tenantId] ?? LEGAL_ENTITIES),
    sweep: (run) =>
      Ref.update(calls, (all) => [...all, run]).pipe(
        Effect.andThen(
          failing.includes(run.legalEntityId)
            ? Effect.fail(new CartSweepUnavailable({ failure: 'TimeoutError', refused: false }))
            : Effect.succeed({
                changedConcurrently: 0,
                closed: more ? 3 : 1,
                examined: more ? 3 : 1,
                failed: 0,
                more,
              } satisfies CartSweepResult),
        ),
      ),
  });

const tick = (
  calls: Ref.Ref<readonly CartSweepRun[]>,
  config: Readonly<Record<string, string>>,
  { buildMarker = BUILD, ...behaviour }: Behaviour & { readonly buildMarker?: string } = {},
) =>
  sweepTick({ appId: 'commerce-cart', buildMarker }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(config)),
    Effect.provideService(CartSweepActions, sweeping(calls, behaviour)),
  );

const tenants = (...tenantIds: readonly string[]) => JSON.stringify(tenantIds);
const on = { [ENABLED_VARIABLE]: 'true' };
/** What the platform leaves in a variable it could not resolve. */
const unresolvedReference = ['$', '{unset}'].join('');

it.layer(Layer.merge(authority, SecureRandom.layerWebCrypto), { excludeTestServices: true })((suite) => {
  suite.effect('runs nothing when it is off, names no Tenant, or this build is not the approved release', () =>
    Effect.gen(function* idle() {
      const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
      // Off by default: a named Tenant alone does not turn it on.
      expect(yield* tick(calls, { [TENANTS_VARIABLE]: tenants(TENANT) })).toBe('DISABLED');
      expect(yield* tick(calls, { ...on, [ENABLED_VARIABLE]: 'yes' })).toBe('DISABLED');
      expect(yield* tick(calls, on)).toBe('NOT_CONFIGURED');
      expect(yield* tick(calls, { ...on, [TENANTS_VARIABLE]: unresolvedReference })).toBe('NOT_CONFIGURED');
      expect(yield* tick(calls, { ...on, [TENANTS_VARIABLE]: tenants(TENANT) }, { buildMarker: 'another-build' })).toBe(
        'RELEASE_NOT_APPROVED',
      );
      expect(yield* Ref.get(calls)).toEqual([]);
    }),
  );

  suite.effect(
    'sweeps every Legal Entity holding OPEN Carts of an enrolled Tenant, one key per Tenant, Legal Entity and slot',
    () =>
      Effect.gen(function* sweepsEnrolled() {
        const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
        const config = { ...on, [TENANTS_VARIABLE]: tenants(TENANT) };
        expect(yield* tick(calls, config)).toBe('TICKED');
        const first = yield* Ref.get(calls);
        expect(first.map(({ legalEntityId, tenantId }) => ({ legalEntityId, tenantId }))).toEqual(
          LEGAL_ENTITIES.map((legalEntityId) => ({ legalEntityId, tenantId: TENANT })),
        );
        for (const run of first) {
          expect(run.idempotencyKey.startsWith(`commerce.cart.sweep:${TENANT}:${run.legalEntityId}:`)).toBe(true);
        }
        // The same slot states the same keys, so two replicas commit one invocation per Legal Entity.
        expect(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7)).toBe(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7));
        expect(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7)).not.toBe(sweepKeyOf(TENANT, LEGAL_ENTITIES[1], 7));
        expect(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7)).not.toBe(sweepKeyOf(OTHER_TENANT, LEGAL_ENTITIES[0], 7));
        expect(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7)).not.toBe(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 8));
        expect(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7)).not.toBe(sweepKeyOf(TENANT, LEGAL_ENTITIES[0], 7, 1));
      }),
  );

  suite.effect('sweeps only the Legal Entities that hold OPEN Carts, and nothing for a Tenant with none', () =>
    Effect.gen(function* holdersOnly() {
      const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
      const config = { ...on, [TENANTS_VARIABLE]: tenants(TENANT, OTHER_TENANT) };
      expect(yield* tick(calls, config, { holding: { [OTHER_TENANT]: [], [TENANT]: [LEGAL_ENTITIES[1]] } })).toBe(
        'TICKED',
      );
      expect((yield* Ref.get(calls)).map(({ legalEntityId, tenantId }) => ({ legalEntityId, tenantId }))).toEqual([
        { legalEntityId: LEGAL_ENTITIES[1], tenantId: TENANT },
      ]);
    }),
  );

  suite.effect('sweeps nothing for a Tenant that is not enrolled, and does not stop the Tenants after it', () =>
    Effect.gen(function* notEnrolled() {
      const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
      const config = { ...on, [TENANTS_VARIABLE]: tenants(TENANT, OTHER_TENANT) };
      expect(yield* tick(calls, config, { notEnrolled: [TENANT] })).toBe('TICKED');
      expect((yield* Ref.get(calls)).map(({ tenantId }) => tenantId)).toEqual([OTHER_TENANT, OTHER_TENANT]);
    }),
  );

  suite.effect('a Legal Entity that fails does not stop the Legal Entities after it', () =>
    Effect.gen(function* isolated() {
      const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
      const config = { ...on, [TENANTS_VARIABLE]: tenants(TENANT) };
      expect(yield* tick(calls, config, { failing: [LEGAL_ENTITIES[0]] })).toBe('TICKED');
      expect((yield* Ref.get(calls)).map(({ legalEntityId }) => legalEntityId)).toEqual([...LEGAL_ENTITIES]);
    }),
  );

  suite.effect(
    'runs the Action again for a full batch under its own key, up to a bound, and then waits for the next tick',
    () =>
      Effect.gen(function* repeats() {
        const calls = yield* Ref.make<readonly CartSweepRun[]>([]);
        const config = { ...on, [TENANTS_VARIABLE]: tenants(TENANT) };
        expect(yield* tick(calls, config, { holding: { [TENANT]: [LEGAL_ENTITIES[0]] }, more: true })).toBe('TICKED');
        const runs = yield* Ref.get(calls);
        expect(runs).toHaveLength(SWEEP_MAX_ROUNDS);
        expect(new Set(runs.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(SWEEP_MAX_ROUNDS);
      }),
  );
});
