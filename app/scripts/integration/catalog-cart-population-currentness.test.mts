import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { randomUUID } from 'node:crypto';

import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { ActionPermissionDenied, ActionRuntime } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture, makeLiveOperationFixtureRuntime } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Deferred, Effect, Fiber, Layer, Option, Queue, Redacted, Ref, Schedule, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { AuthenticationNamespaceRegistry } from '../../packages/core-runtime/src/auth/external-identity/verifier.ts';
import { withFixtureStaffWriters } from '../../packages/core-runtime/src/testing/staff-writers.ts';
import { CartDraftRejected } from '../../packages/commerce-cart-contracts/src/domain/cart-draft.ts';

import { readCompleteCartPopulation } from '../../verticals/catalog/api/cart-open-selection-population.ts';
import type { OpenSelectionPopulationV2Response } from '../../packages/commerce-cart-contracts/src/apis/open-selection-population-v2.ts';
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
import { CartOwnerAuthorizationOverlayLive } from '../../verticals/commerce-cart/src/policies/cart-owner-authorization-overlay-live.ts';
import { cartPopulationService } from '../../verticals/commerce-cart/src/services/cart-population.service.ts';
import { commerceCartRegistration } from '../../verticals/commerce-cart/vertical.registration.ts';

/*
 * #1804 (C04): can Cart's population move between Catalog's observation and its material commit?
 *
 * Real: PostgreSQL with each owner's schema, RLS and constraint triggers under the runtime role; two Core
 * Action runtimes with their own pools, one bound to Catalog's registration and one to Cart's (with Cart's
 * owner overlay); Catalog's `changeVariant` Action, impact gate, persistence and the paged V2 population walk;
 * Cart's draft Actions and `cartPopulationService`.
 *
 * Substituted: the Shell gateway, HTTP transport and Cart read authorization behind
 * `CartOpenSelectionPopulationService` (the port below calls the Cart service directly), the access gate
 * (scripted allow) and the Composition publication fence (its production lock is shared).
 *
 * Cart's Actions wait on the Tenant row that Core's module-state recheck holds for the Catalog Action. That
 * is a side effect of Core's lifecycle, not a Cart guarantee: the same service write outside the lifecycle
 * is not held. The remote population read runs before that lock. The owner accepted a recent snapshot, not
 * a lease through commit (docs/evidence/1773/1804.md, part d). Exercise both intervals separately.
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

type Population = OpenSelectionPopulationV2Response;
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

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new CartOpenSelectionPopulationUnavailable({
      code: 'cart_open_selection_population_unavailable',
      reason: 'The authoritative Cart population read is unavailable',
    }),
    'cause',
    { value: cause },
  );

/** A failure of the Cart read as the unavailable outcome Catalog's port declares. */
const asUnavailable = (failure: CartOpenSelectionPopulationUnavailable | Error) =>
  Schema.is(CartOpenSelectionPopulationUnavailable)(failure) ? failure : unavailable(failure);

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
        databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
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
          databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
          moduleKeys: [catalogModule, cartModule],
          ownerRegistration: catalogRegistration,
          runtimeConnectionString,
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      // The Cart deployment: the same Tenant and database, its own registration, overlay and pool.
      const cartDeployment = yield* makeLiveOperationFixtureRuntime({
        configuration: fixture.runtimeHandoff.configuration,
        databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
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
      type PageCursor = Parameters<CartService['readPopulationPage']>[0]['after'];
      const readPage = (after: PageCursor, pageSize: Option.Option<number>) =>
        inCart((service) => service.readPopulationPage({ after, pageSize, tenantId }));

      const observedGenerations: string[] = [];
      /** Alters Cart's real answer before Catalog verifies it. */
      const alteration = yield* Ref.make<(population: Population) => Population>((population) => population);
      /** Pause the completed remote walk before Catalog opens its write transaction. */
      const hold = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
      /** The page size the port asks for; a small one makes a walk span pages. */
      const pageSize = yield* Ref.make(Option.none<number>());
      /** Runs after each page the port reads; the flag tells whether it was the first page of a walk. */
      const betweenPages = yield* Ref.make<(firstPage: boolean) => Effect.Effect<unknown>>(() => Effect.void);
      const readObservedPage = Effect.fn('Patch1929.readObservedPage')(function* readObservedPage(after: PageCursor) {
        const page = yield* readPage(after, yield* Ref.get(pageSize));
        observedGenerations.push(page.generation);
        yield* (yield* Ref.get(betweenPages))(Option.isNone(after));
        return (yield* Ref.get(alteration))(page);
      });
      const population = {
        read: () =>
          readCompleteCartPopulation(
            (after) => readObservedPage(after).pipe(Effect.mapError(asUnavailable), Effect.provide(NodeCrypto.layer)),
            tenantId,
          ).pipe(
            Effect.tap(() => Ref.getAndSet(hold, Effect.void).pipe(Effect.flatMap((held) => held))),
            Effect.mapError(asUnavailable),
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

      /** Hold the Product row until Catalog, already holding the Tenant row, blocks on this backend. */
      const interleave = Effect.fn('Patch1804.interleave')(function* interleave<Value, Failure, Requirements>(
        target: Target,
        expectedRevision: number,
        during: (holderPid: number) => Effect.Effect<Value, Failure, Requirements>,
      ) {
        const locked = yield* Deferred.make<number>();
        const unlock = yield* Deferred.make<null>();
        const holder = yield* inTenant((transaction) =>
          Effect.gen(function* holdProductRow() {
            const [row] = yield* transaction
              .select({ pid: sql<number>`pg_backend_pid()` })
              .from(products)
              .where(and(eq(products.tenantId, tenantId), eq(products.productId, target.productRef.resourceId)))
              .for('update');
            assert(row !== undefined);
            yield* Deferred.succeed(locked, row.pid);
            yield* Deferred.await(unlock);
          }),
        ).pipe(Effect.forkScoped);
        const holderPid = yield* Deferred.await(locked).pipe(
          Effect.raceFirst(Fiber.join(holder).pipe(Effect.andThen(Effect.never))),
        );
        const change = yield* changeVariant(target, expectedRevision).pipe(Effect.forkScoped);
        const outcome = yield* Effect.gen(function* whileCatalogHolds() {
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
          yield* eventually(waiting).pipe(Effect.raceFirst(Fiber.join(change).pipe(Effect.andThen(Effect.never))));
          const value = yield* during(holderPid);
          expect(change.pollUnsafe()).toBeUndefined();
          return { stateBeforeRelease: yield* variantState(target), value };
        }).pipe(Effect.ensuring(Deferred.succeed(unlock, null)));
        yield* Fiber.join(holder);
        return { ...outcome, result: yield* Fiber.join(change) };
      });

      /** Prove the whole wait chain: Cart's Tenant lock → Catalog's write → our Product lock. */
      const waitsOnTenantRow = (holderPid: number) =>
        inTenant((transaction) =>
          transaction
            .select({
              waiting: sql<boolean>`exists(select 1 from pg_stat_activity as waiter
              join pg_stat_activity as catalog on catalog.pid = any(pg_blocking_pids(waiter.pid))
              where waiter.datname = current_database() and ${holderPid} = any(pg_blocking_pids(catalog.pid))
                and waiter.query like '%"core"."tenants"%for no key update%')`,
            })
            .from(products)
            .where(eq(products.tenantId, tenantId))
            .limit(1),
        ).pipe(Effect.map(([row]) => row?.waiting === true));

      /** Submits Cart's Action while Catalog holds, and proves it has not committed. */
      const submitHeldCartAction =
        <Value, Failure, Requirements>(action: Effect.Effect<Value, Failure, Requirements>) =>
        (holderPid: number) =>
          Effect.gen(function* submitWhileCatalogHolds() {
            const write = yield* action.pipe(Effect.forkScoped);
            yield* eventually(waitsOnTenantRow(holderPid)).pipe(
              Effect.raceFirst(
                Fiber.join(write).pipe(
                  Effect.andThen(Effect.die(new Error('Cart committed while Catalog held the Tenant lock'))),
                ),
              ),
            );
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
      const unheld = yield* interleave(raced, 1, () => writeCartServiceOnly(raced));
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
      expect(yield* refusalReason(submitChange(quiet, 2))).toBe('A complete Current Cart selection basis is required');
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
        [(answer) => ({ ...answer, entries: answer.entries.slice(1) }), /does not bind its material/u],
        [(answer) => ({ ...answer, pageDigest: '0'.repeat(64) }), /does not bind its material/u],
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
      yield* interleave(quiet, 2, () =>
        Effect.gen(function* inspectLockOrder() {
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
        }),
      );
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

      // Preflight is not a lease: a public Cart Action can finish after the snapshot but before Catalog locks.
      const snapshot = yield* createProduct('Product selected after the completed Cart walk');
      const { generation: snapshotGeneration } = yield* readCart;
      observedGenerations.length = 0;
      const observed = yield* Deferred.make<null>();
      const resumePreflight = yield* Deferred.make<null>();
      yield* Ref.set(hold, Deferred.succeed(observed, null).pipe(Effect.andThen(Deferred.await(resumePreflight))));
      const preparing = yield* changeVariant(snapshot, 1).pipe(Effect.forkScoped);
      yield* Effect.gen(function* afterObservation() {
        yield* Deferred.await(observed).pipe(
          Effect.raceFirst(Fiber.join(preparing).pipe(Effect.andThen(Effect.never))),
        );
        expect((yield* addOpenCart(snapshot)).populationGeneration).toBe(String(Number(snapshotGeneration) + 1));
        expect(yield* variantState(snapshot)).toEqual({ current: 1, history: [1] });
      }).pipe(Effect.ensuring(Deferred.succeed(resumePreflight, null)));
      yield* Fiber.join(preparing);
      expect(observedGenerations).toEqual([snapshotGeneration]);
      expect(yield* variantState(snapshot)).toEqual({ current: 2, history: [1, 2] });
      yield* expectRefused(snapshot, 2, /affected open Catalog selection is not Current-VALID/u);

      // #1929: a walk of several pages that crosses a Cart change is read again from its start; a walk that keeps
      // crossing one is refused. No page set mixes two generations into evidence.
      const walked = yield* createProduct('Product changed during a paged walk');
      const persistent = yield* createProduct('Product changed during a walk that never settles');
      const bystander = yield* createProduct('Product of the Cart written between pages');
      yield* Ref.set(pageSize, Option.some(1));
      /** Holds the walk after its first page, once per queued pause, while the test writes a Cart. */
      const pauses = yield* Queue.unbounded<Deferred.Deferred<null>>();
      const pausesLeft = yield* Ref.make(0);
      yield* Ref.set(betweenPages, (firstPage) =>
        Ref.modify(pausesLeft, (left) => (firstPage && left > 0 ? [true, left - 1] : [false, left])).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.make<null>().pipe(
                  Effect.tap((release) => Queue.offer(pauses, release)),
                  Effect.flatMap((release) => Deferred.await(release)),
                )
              : Effect.void,
          ),
        ),
      );
      /** Changes `target` while a Cart is written `writes` times between the first and second page of the walk. */
      const changeWhileWalking = Effect.fn('Patch1929.changeWhileWalking')(function* walking(
        target: Target,
        writes: number,
      ) {
        yield* Ref.set(pausesLeft, writes);
        const change = yield* changeVariant(target, 1).pipe(Effect.forkScoped);
        for (let index = 0; index < writes; index += 1) {
          const release = yield* Queue.take(pauses).pipe(
            Effect.raceFirst(Fiber.join(change).pipe(Effect.andThen(Effect.never))),
          );
          yield* writeCartServiceOnly(bystander);
          yield* Deferred.succeed(release, null);
        }
        return yield* Fiber.join(change);
      });
      observedGenerations.length = 0;
      yield* changeWhileWalking(walked, 1);
      expect((yield* variantState(walked)).current).toBe(2);
      const [firstGeneration, secondGeneration, ...rest] = observedGenerations;
      expect(firstGeneration).not.toBe(secondGeneration);
      expect(rest.length).toBeGreaterThan(0);
      expect(rest.every((generation) => generation === rest[0])).toBe(true);
      expect(Number(rest[0])).toBeGreaterThan(Number(firstGeneration));

      const refusedWalk = yield* changeWhileWalking(persistent, 3).pipe(Effect.flip);
      assert(Schema.is(VariantCurrentBasisUnavailable)(refusedWalk), 'Expected an unavailable current basis');
      expect(refusedWalk.reason).toMatch(/kept changing while it was read/u);
      expect(yield* variantState(persistent)).toEqual({ current: 1, history: [1] });
      yield* Ref.set(betweenPages, () => Effect.void);
      yield* Ref.set(pageSize, Option.none());
    }).pipe(Effect.provide(nativeServices)),
  120_000,
);
