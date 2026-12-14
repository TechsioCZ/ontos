import { randomUUID } from 'node:crypto';

import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { ActionPermissionDenied, ActionRuntime } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture, makeLiveOperationFixtureRuntime } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Deferred, Effect, Fiber, Layer, Redacted, Ref, Schedule, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AuthenticationNamespaceRegistry } from '../../packages/core-runtime/src/auth/external-identity/verifier.ts';
import { withFixtureStaffWriters } from '../../packages/core-runtime/src/testing/staff-writers.ts';
import { CartDraftRejected } from '../../packages/commerce-cart-contracts/src/domain/cart-draft.ts';

import { verifyCartPopulation } from '../../verticals/catalog/api/cart-open-selection-population.ts';
import { CartOpenSelectionPopulationService } from '../../verticals/catalog/shared/domain/cart-open-selection-population-service.ts';
import { CartOpenSelectionPopulationUnavailable } from '../../verticals/catalog/shared/domain/catalog-open-selection-population.ts';
import { ChangeVariantResultSchema } from '../../verticals/catalog/shared/actions/change-variant.ts';
import { CreateProductResultSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { ultramodernApiMarker } from '../../verticals/catalog/shared/ultramodern-build.ts';
import { changeVariantAction } from '../../verticals/catalog/src/actions/change-variant.action.ts';
import { createProductAction } from '../../verticals/catalog/src/actions/create-product.action.ts';
import { VariantActionConflict } from '../../verticals/catalog/src/actions/variant-action-support.ts';
import { productVariantRevisions, productVariants, products } from '../../verticals/catalog/src/database/schema.ts';
import { VariantCurrentBasisUnavailable } from '../../verticals/catalog/src/persistence/variant-persistence.ts';
import { requireExecutionResult } from '../../verticals/catalog/tests/support/action-execution-result.ts';
import { catalogRegistration } from '../../verticals/catalog/vertical.registration.ts';
import {
  CreateCartDraftPayloadSchema,
  CreateCartDraftResultSchema,
} from '../../verticals/commerce-cart/shared/actions/create-cart-draft.ts';
import { InitializePopulationAuthorityResultSchema } from '../../verticals/commerce-cart/shared/actions/initialize-population-authority.ts';
import {
  ReviseCartDraftPayloadSchema,
  ReviseCartDraftResultSchema,
} from '../../verticals/commerce-cart/shared/actions/revise-cart-draft.ts';
import { createCartDraftAction } from '../../verticals/commerce-cart/src/actions/create-cart-draft.action.ts';
import { reviseCartDraftAction } from '../../verticals/commerce-cart/src/actions/revise-cart-draft.action.ts';
import { initializePopulationAuthorityAction } from '../../verticals/commerce-cart/src/actions/initialize-population-authority.action.ts';
import { CartOwnerAuthorizationOverlayLive } from '../../verticals/commerce-cart/src/policies/cart-draft-authority.policy.ts';
import { cartPopulationService } from '../../verticals/commerce-cart/src/services/cart-population.service.ts';
import { commerceCartRegistration } from '../../verticals/commerce-cart/vertical.registration.ts';

/*
 * #1804 (C04): can Cart's population move between Catalog's observation and its material commit?
 *
 * Real: PostgreSQL with each owner's schema, RLS and constraint triggers under the runtime role; two Core
 * Action runtimes with their own pools, one bound to Catalog's registration and one to Cart's (with Cart's
 * owner overlay); Catalog's `changeVariant` Action, impact gate, persistence and `verifyCartPopulation`;
 * Cart's draft Actions and `cartPopulationService`.
 *
 * Substituted: the Shell gateway, HTTP transport and Cart read authorization behind
 * `CartOpenSelectionPopulationService` (the port below calls the Cart service directly), the access gate
 * (scripted allow) and the Composition publication fence (its production lock is shared).
 *
 * Cart's Actions wait on the Tenant row that Core's module-state recheck holds for the Catalog Action. That
 * is a side effect of Core's lifecycle, not a Cart guarantee: the same service write outside the lifecycle
 * is not held. Whether Catalog must be able to rely on it is open on #1804.
 */

const catalogModule = 'commerce.catalog';
const cartModule = 'commerce.cart';

/** Polls a database observation until it holds. */
const eventually = <Failure, Requirements>(observation: Effect.Effect<boolean, Failure, Requirements>) =>
  observation.pipe(
    Effect.filterOrFail((holds) => holds),
    Effect.retry({ schedule: Schedule.spaced('25 millis'), times: 200 }),
  );

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

type Population = Parameters<typeof verifyCartPopulation>[0];
type CartService = Effect.Success<ReturnType<typeof cartPopulationService>>;

const transport = () => ({ correlationId: 'patch-1804', idempotencyKey: randomUUID() });

/** The reason of a change Catalog refused for want of a current basis; any other outcome fails. */
const refusalReason = <Value, Failure, Requirements>(change: Effect.Effect<Value, Failure, Requirements>) =>
  change.pipe(
    Effect.flip,
    Effect.map((failure) => {
      assert(Schema.is(VariantCurrentBasisUnavailable)(failure), 'Expected an unavailable current basis');
      return failure.reason;
    }),
  );

const cartRejection = 'Expected a Cart rejection';

/** Cart's published schema admits only `complete: true`; Catalog must not rely on that alone. */
const incomplete = (answer: Population): Population => {
  const copy = { ...answer };
  Object.defineProperty(copy, 'complete', { value: false });
  return copy;
};

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new CartOpenSelectionPopulationUnavailable({
      code: 'cart_open_selection_population_unavailable',
      reason: 'The authoritative Cart population read is unavailable',
    }),
    'cause',
    { value: cause },
  );

it.live(
  'holds a Cart Action until a material Variant change commits, though the Cart service alone is not held',
  () =>
    Effect.gen(function* cartPopulationCurrentness() {
      const composition = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      // A second runtime may attach only to a disposable clone.
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'stabilization-1225-cart-population',
      });
      const runtimeConnectionString = Redacted.make(isolated.connections.runtime.connectionString);
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionExecutor: 'manager-only',
          actionKeys: [
            createProductAction.descriptor.actionKey,
            changeVariantAction.descriptor.actionKey,
            initializePopulationAuthorityAction.descriptor.actionKey,
            createCartDraftAction.descriptor.actionKey,
            reviseCartDraftAction.descriptor.actionKey,
          ],
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          allowedAudiences: ['catalog'],
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: composition.composition.revision,
          moduleKeys: [catalogModule, cartModule],
          ownerRegistration: catalogRegistration,
          runtimeConnectionString,
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      // The Cart deployment: the same Tenant and database, its own registration, overlay and pool.
      const cartDeployment = yield* makeLiveOperationFixtureRuntime({
        configuration: fixture.runtimeHandoff.configuration,
        handoff: fixture.runtimeHandoff,
        ownerRegistration: commerceCartRegistration,
        runtimeConnectionString,
      });
      const { tenantId } = fixture;
      const context = yield* Layer.build(fixture.layer);
      const catalogRuntime = Context.get(context, ActionRuntime);
      const admission = Context.get(context, AuthenticationNamespaceRegistry);
      const cartContext = yield* Layer.build(
        cartDeployment.layer.pipe(Layer.provide(CartOwnerAuthorizationOverlayLive)),
      );
      const cartRuntime = Context.get(cartContext, ActionRuntime);
      const cartAdmission = Context.get(cartContext, AuthenticationNamespaceRegistry);
      const tenantActor = fixture.manager;
      const companyActor = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
      const inTenant = <Value, Failure, Requirements>(
        work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
      ) => fixture.prepareOwner((transaction) => work(transaction)).pipe(Effect.provide(fixture.layer));

      /** One call of Cart's real service in its own Core-scoped transaction. */
      const inCart = <Value, Failure, Requirements>(
        use: (service: CartService) => Effect.Effect<Value, Failure, Requirements>,
        legalEntityScope: 'forbidden' | 'required' = 'forbidden',
      ) =>
        fixture
          .prepareOwner(
            (transaction, scope) => cartPopulationService(transaction, scope).pipe(Effect.flatMap(use)),
            legalEntityScope,
          )
          .pipe(Effect.provide(fixture.layer), Effect.provide(WebCrypto.layer(globalThis.crypto)));
      /** Tenant-wide, without a selected Legal Entity, as the published Read scopes it. */
      const readCart = inCart((service) => service.readPopulation(tenantId));

      const observedGenerations: string[] = [];
      /** Alters Cart's real answer before Catalog verifies it. */
      const alteration = yield* Ref.make<(population: Population) => Population>((population) => population);
      /** Holds the Catalog transaction after Cart answered and before Catalog writes. */
      const hold = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
      const population = {
        read: () =>
          Effect.gen(function* readThroughOwner() {
            const answer = yield* readCart;
            observedGenerations.push(answer.generation);
            const evidence = yield* verifyCartPopulation((yield* Ref.get(alteration))(answer), tenantId);
            yield* yield* Ref.getAndSet(hold, Effect.void);
            return evidence;
          }).pipe(
            Effect.mapError((failure) =>
              Schema.is(CartOpenSelectionPopulationUnavailable)(failure) ? failure : unavailable(failure),
            ),
            Effect.provide(WebCrypto.layer(globalThis.crypto)),
            Effect.provide(NodeCrypto.layer),
          ),
      };

      const createProduct = Effect.fn('Patch1804.createProduct')(function* createProduct(name: string) {
        const created = yield* requireExecutionResult(
          CreateProductResultSchema,
          withFixtureStaffWriters(
            catalogRuntime.runAction({
              payload: { name },
              principal: tenantActor,
              registration: createProductAction,
              transport: transport(),
            }),
          ),
        ).pipe(Effect.provideService(AuthenticationNamespaceRegistry, admission));
        return {
          productRef: created.product.productRef,
          variantRef: {
            moduleId: catalogModule,
            resourceId: created.variantId,
            resourceType: 'commerce.catalog.variant' as const,
            tenantId,
          },
        };
      });
      type Target = Effect.Success<ReturnType<typeof createProduct>>;

      /** The Action without a bound Cart port; each caller decides how the deployment supplies one. */
      const submitChange = (
        target: Target,
        expectedVariantRevision: number,
        classification: 'EVIDENCED_RECORD_CORRECTION' | 'SAME_MEANING_RENAME' = 'EVIDENCED_RECORD_CORRECTION',
      ) =>
        Schema.decodeUnknownEffect(changeVariantAction.descriptor.payloadSchema)({
          classification,
          currentProductRef: target.productRef,
          evidenceRefs: ['patch-1804-record'],
          expectedVariantRevision,
          originalDataErrorEvidenceRef: 'patch-1804-record',
          reason: 'Correct the recorded Variant facts',
          variantRef: target.variantRef,
        }).pipe(
          Effect.flatMap((payload) =>
            requireExecutionResult(
              ChangeVariantResultSchema,
              withFixtureStaffWriters(
                catalogRuntime.runAction({
                  payload,
                  principal: tenantActor,
                  registration: changeVariantAction,
                  transport: transport(),
                }),
              ),
            ),
          ),
          Effect.provideService(AuthenticationNamespaceRegistry, admission),
        );
      const changeVariant = (...input: Parameters<typeof submitChange>) =>
        submitChange(...input).pipe(Effect.provideService(CartOpenSelectionPopulationService, population));

      const draftPayload = (target: Target) =>
        Schema.decodeUnknownEffect(CreateCartDraftPayloadSchema)({
          entries: [
            {
              kind: 'ADD',
              quantity: {
                amount: '1',
                unitRef: {
                  moduleId: catalogModule,
                  resourceId: randomUUID(),
                  resourceType: 'commerce.catalog.product-unit',
                  tenantId,
                },
              },
              selection: { productRef: target.productRef, variantRef: target.variantRef },
            },
          ],
        });
      /** Cart's public draft Action: the supported way an open selection appears. */
      const addOpenCart = Effect.fn('Patch1804.addOpenCart')(function* addOpenCart(target: Target) {
        const payload = yield* draftPayload(target);
        return yield* requireExecutionResult(
          CreateCartDraftResultSchema,
          cartRuntime.runAction({
            payload,
            principal: companyActor,
            registration: createCartDraftAction,
            transport: transport(),
          }),
        ).pipe(Effect.provideService(AuthenticationNamespaceRegistry, cartAdmission));
      });
      type Draft = Effect.Success<ReturnType<typeof addOpenCart>>['cart'];
      /** Cart's public revise Action: keeps every held entry and adds one for `target`. */
      const reviseOpenCart = Effect.fn('Patch1804.reviseOpenCart')(function* reviseOpenCart(
        cart: Draft,
        target: Target,
        principal = companyActor,
      ) {
        const added = yield* draftPayload(target);
        const payload = yield* Schema.decodeUnknownEffect(ReviseCartDraftPayloadSchema)(
          yield* Schema.encodeEffect(ReviseCartDraftPayloadSchema)({
            cartRef: cart.cartRef,
            entries: [
              ...cart.entries.map(({ selectionId }) => ({ kind: 'RETAIN' as const, selectionId })),
              ...added.entries,
            ],
            expectedRevision: cart.revisionRef.revision,
          }),
        );
        return yield* requireExecutionResult(
          ReviseCartDraftResultSchema,
          cartRuntime.runAction({
            payload,
            principal,
            registration: reviseCartDraftAction,
            transport: transport(),
          }),
        ).pipe(Effect.provideService(AuthenticationNamespaceRegistry, cartAdmission));
      });
      /** The same Cart service write without the Action lifecycle around it; no production caller does this. */
      const writeCartServiceOnly = Effect.fn('Patch1804.writeCartServiceOnly')(function* writeCartServiceOnly(
        target: Target,
      ) {
        const payload = yield* draftPayload(target);
        const created = yield* inCart((service) => service.create(payload, randomUUID()), 'required');
        return created.populationGeneration;
      });

      const variantState = (target: Target) =>
        inTenant((transaction) =>
          Effect.all(
            {
              current: transaction
                .select({ revision: productVariants.currentRevision })
                .from(productVariants)
                .where(
                  and(
                    eq(productVariants.tenantId, tenantId),
                    eq(productVariants.variantId, target.variantRef.resourceId),
                  ),
                ),
              history: transaction
                .select({ revision: productVariantRevisions.revision })
                .from(productVariantRevisions)
                .where(
                  and(
                    eq(productVariantRevisions.tenantId, tenantId),
                    eq(productVariantRevisions.variantId, target.variantRef.resourceId),
                  ),
                )
                .orderBy(productVariantRevisions.revision),
            },
            { concurrency: 1 },
          ),
        ).pipe(
          Effect.map(({ current, history }) => ({
            current: current[0]?.revision,
            history: history.map(({ revision }) => revision),
          })),
        );

      /** Change refused by the gate: the Catalog transaction rolled back and left the Variant untouched. */
      const expectRefused = Effect.fn('Patch1804.expectRefused')(function* expectRefused(
        target: Target,
        expectedRevision: number,
        reason: RegExp,
      ) {
        const before = yield* variantState(target);
        expect(yield* refusalReason(changeVariant(target, expectedRevision))).toMatch(reason);
        expect(yield* variantState(target)).toEqual(before);
      });

      /** Runs `during` while the Catalog transaction is open between its Cart read and its write. */
      const interleave = Effect.fn('Patch1804.interleave')(function* interleave<Value, Failure, Requirements>(
        target: Target,
        expectedRevision: number,
        during: Effect.Effect<Value, Failure, Requirements>,
      ) {
        const observed = yield* Deferred.make<null>();
        const release = yield* Deferred.make<null>();
        yield* Ref.set(hold, Deferred.succeed(observed, null).pipe(Effect.andThen(Deferred.await(release))));
        const change = yield* changeVariant(target, expectedRevision).pipe(Effect.forkScoped);
        const outcome = yield* Effect.gen(function* whileCatalogHolds() {
          yield* Deferred.await(observed).pipe(Effect.raceFirst(Fiber.join(change).pipe(Effect.andThen(Effect.never))));
          const value = yield* during;
          // Another backend still holds its transaction open: Catalog has not committed.
          const open = yield* inTenant((transaction) =>
            transaction
              .select({
                transactions: sql<number>`(select count(*)::int from pg_stat_activity
                  where datname = current_database() and pid <> pg_backend_pid() and state = 'idle in transaction')`,
              })
              .from(products)
              .where(and(eq(products.tenantId, tenantId), eq(products.productId, target.productRef.resourceId))),
          );
          expect(open[0]?.transactions).toBe(1);
          expect(change.pollUnsafe()).toBeUndefined();
          return { stateBeforeRelease: yield* variantState(target), value };
        }).pipe(Effect.ensuring(Deferred.succeed(release, null)));
        return { ...outcome, result: yield* Fiber.join(change) };
      });

      /** Some backend waits on the open Catalog transaction, in Core's Tenant-row recheck. */
      const waitsOnTenantRow = inTenant((transaction) =>
        transaction
          .select({
            waiting: sql<boolean>`exists(select 1 from pg_stat_activity as waiter
              join pg_stat_activity as holder on holder.pid = any(pg_blocking_pids(waiter.pid))
              where waiter.datname = current_database() and holder.state = 'idle in transaction'
                and waiter.query like '%"core"."tenants"%for no key update%')`,
          })
          .from(products)
          .where(eq(products.tenantId, tenantId))
          .limit(1),
      ).pipe(Effect.map(([row]) => row?.waiting === true));

      /** Submits Cart's Action while Catalog holds, and proves it has not committed. */
      const submitHeldCartAction = <Value, Failure, Requirements>(
        action: Effect.Effect<Value, Failure, Requirements>,
      ) =>
        Effect.gen(function* submitWhileCatalogHolds() {
          const write = yield* action.pipe(Effect.forkScoped);
          yield* eventually(waitsOnTenantRow);
          expect(write.pollUnsafe()).toBeUndefined();
          return { generationWhileHeld: (yield* readCart).generation, write };
        });

      const changed = yield* createProduct('Changed Product');
      const raced = yield* createProduct('Product raced outside the Action lifecycle');
      const unrelated = yield* createProduct('Unrelated Product');
      const quiet = yield* createProduct('Product without open selections');

      // An uninitialized Cart authority is never an empty population: Cart's own two refusals, then Catalog's.
      const authorityFailure = yield* inCart((service) => service.assertPopulationAuthority()).pipe(Effect.flip);
      assert(Schema.is(CartDraftRejected)(authorityFailure), cartRejection);
      expect(authorityFailure.code).toBe('cart_authority_unavailable');
      const readFailure = yield* readCart.pipe(Effect.flip);
      assert(Schema.is(CartDraftRejected)(readFailure), cartRejection);
      expect(readFailure.code).toBe('cart_population_unavailable');
      yield* expectRefused(changed, 1, /authoritative Cart population read is unavailable/u);
      const initialized = yield* requireExecutionResult(
        InitializePopulationAuthorityResultSchema,
        cartRuntime.runAction({
          payload: {},
          principal: tenantActor,
          registration: initializePopulationAuthorityAction,
          transport: transport(),
        }),
      ).pipe(Effect.provideService(AuthenticationNamespaceRegistry, cartAdmission));
      expect(initialized.generation).toBe('0');
      // A complete empty population is Cart's own attestation, distinct from the unavailable one above.
      expect(yield* readCart).toMatchObject({ complete: true, entries: [], generation: '0', selectionCount: 0 });
      const unrelatedCart = yield* addOpenCart(unrelated);
      expect(unrelatedCart.populationGeneration).toBe('1');

      // Control: with an unmoved generation the authorized change completes.
      observedGenerations.length = 0;
      yield* changeVariant(changed, 1);
      expect(observedGenerations).toEqual(['1']);
      expect((yield* readCart).generation).toBe('1');
      expect(yield* variantState(changed)).toEqual({ current: 2, history: [1, 2] });

      // Public path: Catalog observes g, Cart's Action for the same Product cannot commit before Catalog does.
      observedGenerations.length = 0;
      const held = yield* interleave(changed, 2, submitHeldCartAction(addOpenCart(changed)));
      expect(observedGenerations).toEqual(['1']);
      expect(held.value.generationWhileHeld).toBe('1');
      expect(held.stateBeforeRelease).toEqual({ current: 2, history: [1, 2] });
      expect(held.result.variant.variantRef).toEqual(changed.variantRef);
      expect((yield* Fiber.join(held.value.write)).populationGeneration).toBe('2');
      expect(yield* variantState(changed)).toEqual({ current: 3, history: [1, 2, 3] });
      const afterCart = yield* readCart;
      expect(afterCart.generation).toBe('2');
      expect(
        afterCart.entries.filter(({ selection }) => selection.productRef.resourceId === changed.productRef.resourceId),
      ).toHaveLength(1);

      // The same gate refuses as soon as it observes that selection.
      yield* expectRefused(changed, 3, /affected open Catalog selection is not Current-VALID/u);

      // An unrelated Cart Action waits the same way; neither owner refuses it or the Catalog change.
      const unrelatedHeld = yield* interleave(quiet, 1, submitHeldCartAction(addOpenCart(unrelated)));
      expect((yield* Fiber.join(unrelatedHeld.value.write)).populationGeneration).toBe('3');
      expect(yield* variantState(quiet)).toEqual({ current: 2, history: [1, 2] });

      // Control without Cart's Action lifecycle: nothing in either owner keeps g, and Catalog commits on it.
      observedGenerations.length = 0;
      const unheld = yield* interleave(raced, 1, writeCartServiceOnly(raced));
      expect(observedGenerations).toEqual(['3']);
      expect(unheld.value).toBe('4');
      expect(unheld.stateBeforeRelease).toEqual({ current: 1, history: [1] });
      expect(yield* variantState(raced)).toEqual({ current: 2, history: [1, 2] });

      // An independent Catalog change never asks Cart, even for a Product with an open selection.
      observedGenerations.length = 0;
      yield* changeVariant(changed, 3, 'SAME_MEANING_RENAME');
      expect(observedGenerations).toEqual([]);
      expect((yield* variantState(changed)).current).toBe(4);

      // Neither an unbound nor a failing Cart owner is an empty population, and neither stops an independent change.
      const outage = { read: () => Effect.fail(unavailable('Cart is down')) };
      expect(yield* refusalReason(submitChange(quiet, 2))).toMatch(/population is unavailable/u);
      const down = submitChange(quiet, 2).pipe(Effect.provideService(CartOpenSelectionPopulationService, outage));
      expect(yield* refusalReason(down)).toMatch(/authoritative Cart population read is unavailable/u);
      expect(yield* variantState(quiet)).toEqual({ current: 2, history: [1, 2] });
      yield* submitChange(changed, 4, 'SAME_MEANING_RENAME').pipe(
        Effect.provideService(CartOpenSelectionPopulationService, outage),
      );
      expect((yield* variantState(changed)).current).toBe(5);

      // Wrong scope, incomplete material and a token or digest that does not bind it all fail closed.
      const alterations: readonly (readonly [(answer: Population) => Population, RegExp])[] = [
        [(answer) => ({ ...answer, tenantId: randomUUID() }), /different Tenant/u],
        [(answer) => ({ ...answer, entries: answer.entries.slice(1) }), /does not bind its complete owner material/u],
        [(answer) => ({ ...answer, digest: '0'.repeat(64) }), /does not bind its complete owner material/u],
        [
          (answer) => ({ ...answer, revisionToken: `${answer.revisionToken}0` }),
          /does not bind its complete owner material/u,
        ],
        [incomplete, /cannot be represented by the Catalog contract/u],
      ];
      yield* Effect.forEach(
        alterations,
        ([alter, reason]) => Ref.set(alteration, alter).pipe(Effect.andThen(expectRefused(quiet, 2, reason))),
        { concurrency: 1 },
      );
      yield* Ref.set(alteration, (answer) => answer);

      // Cart answers only for its exact trusted Tenant.
      const foreign = yield* inCart((service) => service.readPopulation(randomUUID())).pipe(Effect.flip);
      assert(Schema.is(CartDraftRejected)(foreign), cartRejection);
      expect(foreign.code).toBe('cart_permission_denied');

      // A stale Catalog revision still conflicts after valid Cart evidence.
      const stale = yield* changeVariant(quiet, 1).pipe(Effect.flip);
      assert(Schema.is(VariantActionConflict)(stale), 'Expected a Variant revision conflict');
      expect(stale.conflict).toBe('REVISION');
      expect(yield* variantState(quiet)).toEqual({ current: 2, history: [1, 2] });

      // Product-then-Variant: while the Product row is held, the waiting change holds no Variant lock.
      const locked = yield* Deferred.make<number>();
      const unlock = yield* Deferred.make<null>();
      const holder = yield* inTenant((transaction) =>
        Effect.gen(function* holdProductRow() {
          const [row] = yield* transaction
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(products)
            .where(and(eq(products.tenantId, tenantId), eq(products.productId, quiet.productRef.resourceId)))
            .for('update');
          assert(row !== undefined);
          yield* Deferred.succeed(locked, row.pid);
          yield* Deferred.await(unlock);
        }),
      ).pipe(Effect.forkScoped);
      const holderPid = yield* Deferred.await(locked);
      const blocked = yield* changeVariant(quiet, 2).pipe(Effect.forkScoped);
      yield* Effect.gen(function* inspectLockOrder() {
        const waiting = inTenant((transaction) =>
          transaction
            .select({
              blocked: sql<boolean>`exists(select 1 from pg_stat_activity
                where datname = current_database() and ${holderPid} = any(pg_blocking_pids(pid)))`,
            })
            .from(products)
            .where(eq(products.tenantId, tenantId))
            .limit(1),
        ).pipe(Effect.map(([row]) => row?.blocked === true));
        yield* eventually(waiting);
        const free = yield* inTenant((transaction) =>
          transaction
            .select({ variantId: productVariants.variantId })
            .from(productVariants)
            .where(
              and(eq(productVariants.tenantId, tenantId), eq(productVariants.variantId, quiet.variantRef.resourceId)),
            )
            .for('update', { noWait: true }),
        );
        expect(free).toHaveLength(1);
      }).pipe(Effect.ensuring(Deferred.succeed(unlock, null)));
      yield* Fiber.join(holder);
      yield* Fiber.join(blocked);
      expect((yield* variantState(quiet)).current).toBe(3);

      // A revision of an existing Cart is held the same way, and it keeps the held selection as it was.
      const revised = yield* createProduct('Product added by a Cart revision');
      const beforeRevision = Number((yield* readCart).generation);
      const revision = yield* interleave(revised, 1, submitHeldCartAction(reviseOpenCart(unrelatedCart.cart, revised)));
      expect(revision.value.generationWhileHeld).toBe(String(beforeRevision));
      const afterRevision = yield* Fiber.join(revision.value.write);
      expect(afterRevision.populationGeneration).toBe(String(beforeRevision + 1));
      expect(afterRevision.cart.cartRef).toEqual(unrelatedCart.cart.cartRef);
      expect(afterRevision.cart.entries).toHaveLength(2);
      expect(afterRevision.cart.entries[0]).toEqual(unrelatedCart.cart.entries[0]);
      // The committed revision is material for the next change of that Product.
      yield* expectRefused(revised, 2, /affected open Catalog selection is not Current-VALID/u);

      // Another Principal of the same Tenant and Legal Entity, past the scripted gate, cannot revise this Cart.
      const otherActor = { ...fixture.reader, legalEntityId: fixture.legalEntityId };
      const foreignRevision = yield* reviseOpenCart(afterRevision.cart, quiet, otherActor).pipe(Effect.flip);
      assert(Schema.is(ActionPermissionDenied)(foreignRevision), 'Expected the owner rule to deny the other Principal');
      expect((yield* readCart).generation).toBe(String(beforeRevision + 1));
      // Control: the preparation Principal revises that same Cart.
      expect((yield* reviseOpenCart(afterRevision.cart, quiet)).populationGeneration).toBe(String(beforeRevision + 2));
    }).pipe(Effect.provide(nativeServices)),
  120_000,
);
