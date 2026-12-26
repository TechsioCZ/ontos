import { ActionRuntime } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { and, eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CartOpenSelectionPopulationService } from '../../shared/domain/catalog-open-selection-population.ts';
import { CreatePackageDefinitionPayloadSchema } from '../../shared/actions/create-package-definition.ts';
import { RevisePackageDefinitionPayloadSchema } from '../../shared/actions/revise-package-definition.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { packageContentRevisions } from '../../src/database/schema.ts';
import { activatePackageDefinitionAction } from '../../src/actions/activate-package-definition.action.ts';
import { activatePackageOptionAction } from '../../src/actions/activate-package-option.action.ts';
import { retirePackageOptionAction } from '../../src/actions/retire-package-option.action.ts';
import { setPackageOptionNameAction } from '../../src/actions/set-package-option-name.action.ts';
import { setPackageOptionTaxCategoryAction } from '../../src/actions/set-package-option-tax-category.action.ts';
import { readCatalogTaxCategory } from '../../src/persistence/catalog-tax-category-read.ts';
import { packageContentBasisForTransaction } from '../../src/persistence/package-content-basis.ts';
import { readPackageOptionName } from '../../src/persistence/package-option-name-persistence.ts';
import { packagePersistenceForScope } from '../../src/persistence/package-persistence.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const evidenceRefs = ['catalog-record:sealed-pack-of-five'];
const reason = 'The sealed pack of five is ordered as such';

it.live(
  'makes a pack of five usable through the governed Actions, only on stated role evidence and assessed selections',
  () =>
    Effect.gen(function* packageOptionActivation() {
      const composition = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'stabilization-1252-retired-sibling',
      });
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [
            activatePackageDefinitionAction.descriptor.actionKey,
            activatePackageOptionAction.descriptor.actionKey,
            retirePackageOptionAction.descriptor.actionKey,
            setPackageOptionTaxCategoryAction.descriptor.actionKey,
            setPackageOptionNameAction.descriptor.actionKey,
          ],
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          allowedAudiences: ['catalog'],
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: composition.composition.revision,
          moduleKeys: ['commerce.catalog'],
          ownerRegistration: catalogRegistration,
          runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const runtimeLayer = fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer));
      const accessContext = yield* Layer.build(runtimeLayer);
      const { principalId } = fixture.manager;
      const effectiveAt = DateTime.toDateUtc(composition.observedAt);

      // a DRAFT pack of five of a sellable Variant, made by the owner's own producers
      const { form, pack, unitRef } = yield* fixture
        .prepareOwner((transaction, scope) =>
          Effect.gen(function* preparePack() {
            const produced = yield* produceCatalogSelection(
              transaction,
              scope,
              principalId,
              effectiveAt,
              undefined,
              false,
            );
            const definitionRef = {
              moduleId: 'commerce.catalog',
              resourceId: yield* nextId,
              resourceType: 'commerce.catalog.package-definition',
              tenantId: scope.tenantId,
            };
            const payload = yield* Schema.decodeUnknownEffect(CreatePackageDefinitionPayloadSchema)({
              content: {
                amount: '5',
                definedBy: 'MERCHANT',
                effectiveAt: effectiveAt.toISOString(),
                form: { productRef: produced.selected.productRef, variantRef: produced.selected.variantRef },
                identicalItemCount: 5,
                unitRef: produced.unitRef,
              },
              definitionRef,
              evidenceRefs,
              reason,
            });
            yield* packagePersistenceForScope(
              transaction,
              scope,
              packageContentBasisForTransaction(transaction, scope),
            ).create({ actionInvocationId: yield* nextId, payload, principalId });
            const { productRef, variantRef } = produced.selected;
            return { form: { productRef, variantRef }, pack: definitionRef, unitRef: produced.unitRef };
          }),
        )
        .pipe(Effect.provideContext(accessContext), withUnrecordedStaffWrites);

      const transport = Effect.map(Effect.all([nextId, nextId]), ([correlationId, idempotencyKey]) => ({
        correlationId,
        idempotencyKey,
      }));
      const activateDefinition = Effect.gen(function* activate() {
        const runtime = yield* ActionRuntime;
        return yield* runtime.runAction({
          payload: { evidenceRefs, expectedCurrent: { resourceRef: pack, revision: 1 }, reason },
          principal: fixture.manager,
          registration: activatePackageDefinitionAction,
          transport: yield* transport,
        });
      });
      const activateOption = (role: { readonly evidenceRefs?: readonly string[]; readonly reason?: string }) =>
        Effect.gen(function* activate() {
          const runtime = yield* ActionRuntime;
          return yield* runtime.runAction({
            payload: { ...role, expectedContent: { resourceRef: pack, revision: 2 }, expectedOptionRevision: 0 },
            principal: fixture.manager,
            registration: activatePackageOptionAction,
            transport: yield* transport,
          });
        });
      // the Cart owner's complete statement that no open selection exists
      const population = CartOpenSelectionPopulationService.of({
        read: ({ tenantId }) =>
          Effect.succeed({
            complete: true,
            observedAt: effectiveAt.toISOString(),
            revisionToken: 'no-open-selections',
            selections: [],
            tenantId,
          }),
      });
      const governed = <Value, Failure, Requirements>(operation: Effect.Effect<Value, Failure, Requirements>) =>
        operation.pipe(
          Effect.provideService(CartOpenSelectionPopulationService, population),
          Effect.provide(runtimeLayer),
          withUnrecordedStaffWrites,
        );

      yield* governed(activateDefinition);

      // no statement of the role, or no answer about open selections, makes no Option
      const unstated = yield* governed(activateOption({})).pipe(Effect.flip);
      expect(unstated).toMatchObject({ code: 'package_option_invalid' });
      const unassessed = yield* activateOption({ evidenceRefs, reason }).pipe(
        Effect.provide(runtimeLayer),
        withUnrecordedStaffWrites,
        Effect.flip,
      );
      expect(unassessed).toMatchObject({ code: 'package_option_unavailable' });

      const activated = yield* governed(activateOption({ evidenceRefs, reason }));
      expect(activated).toMatchObject({ optionRevision: 1, state: 'ACTIVE' });

      // the pack is called by the operator's words, one statement per language; a second needs the revision it replaces
      const stateName = (
        name: string,
        expected: { readonly expectedContentRevision: number; readonly expectedCurrentRevision?: number },
      ) =>
        Effect.gen(function* statedName() {
          const runtime = yield* ActionRuntime;
          return yield* runtime.runAction({
            payload: { ...expected, definitionRef: pack, evidenceRefs, locale: 'cs', name, reason },
            principal: fixture.manager,
            registration: setPackageOptionNameAction,
            transport: yield* transport,
          });
        });
      const ofFive = { expectedContentRevision: 2 };
      expect(yield* governed(stateName('balení 5 ks', ofFive))).toMatchObject({ revision: 1 });
      expect(yield* governed(stateName('balíček 5 ks', ofFive)).pipe(Effect.flip)).toMatchObject({
        code: 'package_option_name_stale',
      });
      expect(yield* governed(stateName('balíček 5 ks', { ...ofFive, expectedCurrentRevision: 1 }))).toMatchObject({
        revision: 2,
      });

      const stateCategory = (expectedContentRevision: number) =>
        Effect.gen(function* statedCategory() {
          const runtime = yield* ActionRuntime;
          return yield* runtime.runAction({
            payload: {
              category: 'cz-standard-goods',
              definitionRef: pack,
              evidenceRefs,
              expectedContentRevision,
              reason,
            },
            principal: fixture.manager,
            registration: setPackageOptionTaxCategoryAction,
            transport: yield* transport,
          });
        });
      yield* governed(stateCategory(2));
      /** What the two reads answer for the content of the pack offered now. */
      const read = (contentRevision: number) =>
        fixture
          .prepareOwner((transaction, scope) =>
            Effect.all(
              {
                category: readCatalogTaxCategory(transaction, scope, {
                  items: [
                    {
                      packageDefinitionId: pack.resourceId,
                      productId: form.productRef.resourceId,
                      variantId: form.variantRef.resourceId,
                    },
                  ],
                }).pipe(Effect.map(({ items }) => items[0])),
                name: readPackageOptionName(transaction, scope, pack.resourceId, contentRevision, 'cs'),
                nameInEnglish: readPackageOptionName(transaction, scope, pack.resourceId, contentRevision, 'en'),
              },
              { concurrency: 1 },
            ),
          )
          .pipe(Effect.provideContext(accessContext));
      const stated = yield* read(2);
      expect(stated).toMatchObject({
        category: { category: 'cz-standard-goods', outcome: 'STATED' },
        name: { name: 'balíček 5 ks', revision: 2 },
      });
      expect(stated.nameInEnglish).toBeUndefined();

      // the pack becomes one of ten: what was stated about five says nothing about it
      yield* fixture
        .prepareOwner((transaction, scope) =>
          Effect.gen(function* reviseToTen() {
            // just after the activated content took effect
            const [activatedContent] = yield* transaction
              .select({ effectiveAt: packageContentRevisions.effectiveAt })
              .from(packageContentRevisions)
              .where(
                and(
                  eq(packageContentRevisions.packageDefinitionId, pack.resourceId),
                  eq(packageContentRevisions.revision, 2),
                ),
              );
            const activatedAt = yield* Effect.fromNullishOr(activatedContent?.effectiveAt);
            const payload = yield* Schema.decodeUnknownEffect(RevisePackageDefinitionPayloadSchema)({
              changeKind: 'physical_change',
              content: {
                amount: '10',
                definedBy: 'MERCHANT',
                effectiveAt: DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(activatedAt), { milliseconds: 1 })),
                form,
                identicalItemCount: 10,
                unitRef,
              },
              evidenceRefs,
              expectedCurrent: { resourceRef: pack, revision: 2 },
              reason: 'The sealed pack now holds ten pieces',
            });
            const revised = yield* packagePersistenceForScope(
              transaction,
              scope,
              packageContentBasisForTransaction(transaction, scope),
            ).revise({ actionInvocationId: yield* nextId, payload, principalId });
            expect(
              Match.value(revised).pipe(
                Match.tag('revised', ({ contentRevision }) => contentRevision.revision),
                Match.orElse(() => 0),
              ),
            ).toBe(3);
          }),
        )
        .pipe(Effect.provideContext(accessContext), withUnrecordedStaffWrites);
      const ofTen = yield* read(3);
      expect(ofTen.category).toEqual({ outcome: 'NOT_STATED' });
      expect(ofTen.name).toBeUndefined();
      expect(yield* governed(stateName('balení 5 ks', ofFive)).pipe(Effect.flip)).toMatchObject({
        code: 'package_option_name_stale',
      });
      expect(yield* governed(stateCategory(2)).pipe(Effect.flip)).toMatchObject({
        code: 'package_option_tax_category_stale',
      });
      expect(yield* governed(stateName('balení 10 ks', { expectedContentRevision: 3 }))).toMatchObject({ revision: 3 });
      yield* governed(stateCategory(3));
      expect(yield* read(3)).toMatchObject({
        category: { outcome: 'STATED' },
        name: { name: 'balení 10 ks', revision: 3 },
      });

      // the pack is withdrawn, over the same assessment of open selections that made it usable
      const retireOption = Effect.gen(function* retire() {
        const runtime = yield* ActionRuntime;
        return yield* runtime.runAction({
          payload: { expectedContent: { resourceRef: pack, revision: 3 }, expectedOptionRevision: 1 },
          principal: fixture.manager,
          registration: retirePackageOptionAction,
          transport: yield* transport,
        });
      });
      const unassessedRetirement = yield* retireOption.pipe(
        Effect.provide(runtimeLayer),
        withUnrecordedStaffWrites,
        Effect.flip,
      );
      expect(unassessedRetirement).toMatchObject({ code: 'package_option_unavailable' });
      expect(yield* governed(retireOption)).toMatchObject({ optionRevision: 2, state: 'RETIRED' });
    }).pipe(Effect.provide(retiredSiblingTestServices), Effect.provideContext(emptyContext)),
  120_000,
);
