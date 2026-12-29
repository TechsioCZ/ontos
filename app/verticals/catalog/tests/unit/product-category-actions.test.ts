import {
  handleReactivateProductCategory,
  reactivateProductCategoryAction,
} from '../../src/actions/reactivate-product-category.action.ts';
import {
  handleSetProductCategoryAssignments,
  setProductCategoryAssignmentsAction,
} from '../../src/actions/set-product-category-assignments.action.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { NodeCrypto } from '@effect/platform-node';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type {
  ActionHandlerContext,
  DomainEventContractMap,
  DomainEventReference,
  OutboxMessage,
} from '@app/core-runtime';
import { ActionTransactionError, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  AddProductCategoryAssignmentPayloadSchema,
  addProductCategoryAssignmentAction,
  handleAddProductCategoryAssignment,
} from '../../src/actions/add-product-category-assignment.action.ts';
import {
  CreateProductCategoryPayloadSchema,
  createProductCategoryAction,
  handleCreateProductCategory,
} from '../../src/actions/create-product-category.action.ts';
import {
  MoveProductCategoryPayloadSchema,
  handleMoveProductCategory,
  moveProductCategoryAction,
} from '../../src/actions/move-product-category.action.ts';
import {
  handleRemoveProductCategoryAssignment,
  removeProductCategoryAssignmentAction,
} from '../../src/actions/remove-product-category-assignment.action.ts';
import {
  handleRenameProductCategory,
  renameProductCategoryAction,
} from '../../src/actions/rename-product-category.action.ts';
import {
  handleRetireProductCategory,
  retireProductCategoryAction,
} from '../../src/actions/retire-product-category.action.ts';
import type {
  CategoryPersistence,
  CreateCategoryInput,
  RenameCategoryInput,
} from '../../src/persistence/category-persistence.ts';
import { CategoryRevisionConflict } from '../../shared/actions/create-product-category.ts';
import { OutboxPayloadSchema as CategoryChangedPayloadSchema } from '../../shared/outbox/commerce-catalog-product-category-changed-v2.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '99999999-9999-4999-8999-999999999999';
const categoryRef = {
  moduleId: 'commerce.catalog',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.catalog.product-category',
  tenantId,
} as const;
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const category = {
  categoryRef,
  hidden: false,
  lifecycle: 'ACTIVE',
  name: 'Wall shelves',
  position: 0,
  revision: 1,
} as const;
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:category-actions:run:1',
    authMethod: 'system',
    principalId: '55555555-5555-4555-8555-555555555555',
    tenantId,
  }),
  correlationId: 'category-actions-test',
};

const unexpected = () => Effect.die('Unexpected persistence call');
const defaultServices: CategoryPersistence = {
  addAssignment: unexpected,
  createCategory: unexpected,
  moveCategory: unexpected,
  reactivateCategory: unexpected,
  removeAssignment: unexpected,
  renameCategory: unexpected,
  retireCategory: unexpected,
  setAssignments: unexpected,
};

const context = <Events extends DomainEventContractMap>(
  compositionRevision: string,
  overrides: Partial<CategoryPersistence>,
  domainEvents: Events,
) => {
  const declaredEventTypes = new Set(Object.keys(domainEvents));
  const events: string[] = [];
  const recorded: { readonly payload: unknown; readonly reference: DomainEventReference }[] = [];
  const notices: { readonly eventPayload: unknown; readonly message: OutboxMessage }[] = [];
  const reads: string[] = [];
  const value: ActionHandlerContext<Events, CategoryPersistence> = {
    actionInvocationId: '66666666-6666-4666-8666-666666666666',
    addDomainEvent: (event) =>
      Effect.sync(() => {
        if (!declaredEventTypes.has(event.eventType)) {
          throw new Error('Undeclared test event');
        }
        events.push(event.eventType);
        const reference: DomainEventReference = Object.create(null);
        recorded.push({ payload: event.payloadJson, reference });
        return reference;
      }),
    addOutboxMessage: (event, message) =>
      Effect.sync(() => {
        const linked = recorded.find(({ reference }) => reference === event);
        if (linked === undefined) {
          throw new Error('Outbox Message without its Domain Event');
        }
        notices.push({ eventPayload: linked.payload, message });
      }),
    compositionRevision,
    recordAuditEvidence: () => Effect.void,
    recordDataAccess: (access) =>
      Effect.sync(() => {
        reads.push(access.targetResourceId ?? 'unspecified');
      }),
    scope,
    services: { ...defaultServices, ...overrides },
  };
  return { events, notices, reads, value };
};

const createContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, createProductCategoryAction.descriptor.domainEvents);
const renameContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, renameProductCategoryAction.descriptor.domainEvents);
const moveContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, moveProductCategoryAction.descriptor.domainEvents);
const retireContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, retireProductCategoryAction.descriptor.domainEvents);
const addContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, addProductCategoryAssignmentAction.descriptor.domainEvents);
const removeContext = (compositionRevision: string, overrides: Partial<CategoryPersistence>) =>
  context(compositionRevision, overrides, removeProductCategoryAssignmentAction.descriptor.domainEvents);

describe('Catalog Product Category Actions', () => {
  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('captures the decoded category result before the Action commit and does not rerun it on replay', () =>
      withUnrecordedStaffWrites(
        Effect.gen(function* categoryCaptureTest() {
          const captured: { actionInvocationId: string; result: unknown }[] = [];
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: catalogRegistration,
            services: [
              bindActionTestServices(createProductCategoryAction, {
                ...defaultServices,
                captureResult: (actionInvocationId, result) =>
                  Effect.sync(() => {
                    captured.push({ actionInvocationId, result });
                  }),
                createCategory: () =>
                  Effect.succeed({ _tag: 'created', category, changed: true, hierarchyRevision: 1 }),
              }),
            ],
          });
          const request = {
            payload: { name: 'Wall shelves', reason: 'New classification' },
            principal: {
              authBindingId: '77777777-7777-4777-8777-777777777777',
              authContextRef: 'better-auth-session:category-capture',
              authMethod: 'session' as const,
              principalId: scope.principalId,
              tenantId,
            },
            registration: createProductCategoryAction,
            transport: { correlationId: 'category-capture', idempotencyKey: 'category-capture-once' },
          };
          const result = yield* harness.runtime.runAction(request);
          expect(captured).toEqual([{ actionInvocationId: expect.any(String), result }]);
          expect(harness.snapshot().committed).toHaveLength(1);
          const [committed] = harness.snapshot().committed;
          expect(committed?.evidence.domainEvents.map(({ eventType }) => eventType)).toEqual([
            'commerce.catalog.product-category-changed.v2',
          ]);
          expect(committed?.evidence.outboxMessages).toEqual([
            {
              domainEventIndex: 0,
              message: {
                payloadJson: { categoryRef, changeKind: 'CREATED', revision: 1, tenantId },
                producerModuleKey: 'commerce.catalog',
                topic: 'commerce.catalog.product-category-changed.v2',
              },
            },
          ]);
          yield* harness.runtime.runAction(request).pipe(Effect.flip);
          expect(captured).toHaveLength(1);
        }),
      ),
    );

    suite.effect('does not commit a category Action or its Search notice when result capture fails', () =>
      withUnrecordedStaffWrites(
        Effect.gen(function* categoryCaptureFailureTest() {
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: catalogRegistration,
            services: [
              bindActionTestServices(createProductCategoryAction, {
                ...defaultServices,
                captureResult: () =>
                  Effect.fail(
                    new ActionTransactionError({
                      code: 'action_transaction_failed',
                      reason: 'Catalog result capture failed',
                    }),
                  ),
                createCategory: () =>
                  Effect.succeed({ _tag: 'created', category, changed: true, hierarchyRevision: 1 }),
              }),
            ],
          });
          const failure = yield* harness.runtime
            .runAction({
              payload: { name: 'Wall shelves', reason: 'New classification' },
              principal: {
                authBindingId: '77777777-7777-4777-8777-777777777777',
                authContextRef: 'better-auth-session:category-capture',
                authMethod: 'session',
                principalId: scope.principalId,
                tenantId,
              },
              registration: createProductCategoryAction,
              transport: { correlationId: 'category-capture', idempotencyKey: 'category-capture-failure' },
            })
            .pipe(Effect.flip);
          expect(failure).toMatchObject({ code: 'action_transaction_failed' });
          // The Category notice belongs to the rolled-back Action: no change, no notice.
          expect(harness.snapshot().committed).toHaveLength(0);
        }),
      ),
    );
  });

  it.effect('notifies once for a hidden reactivation without exposing its contents, never for a no-op', () =>
    withUnrecordedStaffWrites(
      Effect.gen(function* reactivationNotice() {
        for (const changed of [true, false]) {
          const run = context(
            'test',
            {
              reactivateCategory: () =>
                Effect.succeed({
                  _tag: 'reactivated',
                  category: { ...category, hidden: true },
                  changed,
                  hierarchyRevision: 7,
                }),
            },
            reactivateProductCategoryAction.descriptor.domainEvents,
          );
          yield* handleReactivateProductCategory({ categoryRef, expectedRevision: 1, reason: 'Restore' }, run.value);
          expect(run.events).toEqual(changed ? ['commerce.catalog.product-category-reactivated.v1'] : []);
          expect(
            run.notices.map(({ message }) =>
              Schema.decodeUnknownSync(CategoryChangedPayloadSchema)(message.payloadJson),
            ),
          ).toEqual(changed ? [{ categoryRef, changeKind: 'REACTIVATED', revision: 7, tenantId }] : []);
        }
      }),
    ),
  );

  it.effect('keeps every assignment fact but wakes Search once per revision, including last removal', () =>
    Effect.gen(function* assignmentNotices() {
      const previous = { ...categoryRef, resourceId: otherTenantId };
      for (const { added, removed } of [
        { added: [categoryRef], removed: [previous] },
        { added: [], removed: [previous] },
        { added: [], removed: [] },
      ]) {
        const run = context(
          'test',
          { setAssignments: () => Effect.succeed({ _tag: 'set', added, assignmentRevision: 9, productRef, removed }) },
          setProductCategoryAssignmentsAction.descriptor.domainEvents,
        );
        yield* handleSetProductCategoryAssignments({ categoryRefs: added, productRef, reason: 'Replace' }, run.value);
        expect(run.events).toEqual([
          ...added.map(() => 'commerce.catalog.product-category-assignment-added.v1'),
          ...removed.map(() => 'commerce.catalog.product-category-assignment-removed.v1'),
        ]);
        expect(
          run.notices.map(({ message }) => Schema.decodeUnknownSync(CategoryChangedPayloadSchema)(message.payloadJson)),
        ).toEqual(
          removed.length
            ? [
                {
                  categoryRef: added.length ? categoryRef : previous,
                  changeKind: added.length ? 'ASSIGNMENT_ADDED' : 'ASSIGNMENT_REMOVED',
                  productRef,
                  revision: 9,
                  tenantId,
                },
              ]
            : [],
        );
      }
    }),
  );

  it('keeps eight exact tenant Actions idempotent and legal-entity independent', () => {
    for (const action of [
      createProductCategoryAction,
      renameProductCategoryAction,
      moveProductCategoryAction,
      retireProductCategoryAction,
      addProductCategoryAssignmentAction,
      removeProductCategoryAssignmentAction,
      reactivateProductCategoryAction,
      setProductCategoryAssignmentsAction,
    ]) {
      expect(action.descriptor.idempotency).toBe('required');
      expect(action.descriptor.legalEntityScope).not.toBe('required');
      expect(action.descriptor.entrypoint.authorization.kind).toBe('protected');
    }
  });

  it('validates explicit payloads and rejects empty names or reasons', () => {
    expect(() =>
      Schema.decodeUnknownSync(CreateProductCategoryPayloadSchema)({ name: '', reason: 'Create' }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(MoveProductCategoryPayloadSchema)({ categoryRef, expectedRevision: 1, reason: ' ' }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AddProductCategoryAssignmentPayloadSchema)({ categoryRef, reason: 'Assign' }),
    ).toThrow();
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('creates in trusted Tenant and emits one fact', () =>
      withUnrecordedStaffWrites(
        Effect.gen(function* categoryActionTest() {
          const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
            ['catalog'],
            ultramodernApiMarker.buildMarker,
          );
          let recorded: CreateCategoryInput | undefined;
          const run = createContext(compositionSnapshot.composition.revision, {
            createCategory: (input) =>
              Effect.sync(() => {
                recorded = input;
                return { _tag: 'created', category, changed: true, hierarchyRevision: 1 };
              }),
          });
          const result = yield* handleCreateProductCategory(
            { name: 'Wall shelves', reason: 'New classification' },
            run.value,
          );
          expect(result.category.categoryRef).toEqual(categoryRef);
          expect(recorded).toMatchObject({ name: 'Wall shelves', principalId: scope.principalId, tenantId });
          expect(run.events).toHaveLength(1);
          expect(run.reads).toHaveLength(1);
        }),
      ),
    );
  });

  it.effect('rejects a cross-tenant move before persistence', () =>
    Effect.gen(function* categoryActionTest() {
      const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      let called = false;
      const run = moveContext(compositionSnapshot.composition.revision, {
        moveCategory: () =>
          Effect.sync(() => {
            called = true;
            return { _tag: 'moved', category, changed: true, hierarchyRevision: 2 };
          }),
      });
      const error = yield* handleMoveProductCategory(
        { categoryRef: { ...categoryRef, tenantId: otherTenantId }, expectedRevision: 1, reason: 'Move' },
        run.value,
      ).pipe(Effect.flip);
      expect(error.code).toBe('category_not_found');
      expect(called).toBe(false);
    }),
  );

  it.effect('treats a duplicate assignment as unchanged with no event', () =>
    Effect.gen(function* categoryActionTest() {
      const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      const run = addContext(compositionSnapshot.composition.revision, {
        addAssignment: () => Effect.succeed({ _tag: 'unchanged', assignmentRevision: 1, categoryRef, productRef }),
      });
      const result = yield* handleAddProductCategoryAssignment(
        { categoryRef, productRef, reason: 'Classify' },
        run.value,
      );
      expect(result.changed).toBe(false);
      expect(run.events).toHaveLength(0);
      expect(run.notices).toHaveLength(0);
      expect(run.reads).toHaveLength(2);
    }),
  );

  it.effect('renames in place and emits only on change', () =>
    withUnrecordedStaffWrites(
      Effect.gen(function* categoryActionTest() {
        const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        let recorded: RenameCategoryInput | undefined;
        const renamed = { ...category, name: 'Shelves for walls', revision: 2 };
        const run = renameContext(compositionSnapshot.composition.revision, {
          renameCategory: (input) =>
            Effect.sync(() => {
              recorded = input;
              return { _tag: 'renamed', category: renamed, changed: true, hierarchyRevision: 2 };
            }),
        });
        const result = yield* handleRenameProductCategory(
          { categoryRef, expectedRevision: 1, name: 'Shelves for walls', reason: 'Same meaning' },
          run.value,
        );
        expect(result.category.categoryRef).toEqual(categoryRef);
        expect(recorded).toMatchObject({ categoryId: categoryRef.resourceId, expectedRevision: 1, tenantId });
        expect(run.events).toHaveLength(1);
        const noChange = renameContext(compositionSnapshot.composition.revision, {
          renameCategory: () =>
            Effect.succeed({ _tag: 'renamed', category: renamed, changed: false, hierarchyRevision: 2 }),
        });
        expect(
          (yield* handleRenameProductCategory(
            { categoryRef, expectedRevision: 2, name: 'Shelves for walls', reason: 'Same meaning' },
            noChange.value,
          )).changed,
        ).toBe(false);
        expect(noChange.events).toHaveLength(0);
        expect(noChange.notices).toHaveLength(0);
      }),
    ),
  );

  it.effect('preserves expected and actual revisions in a stale rename error', () =>
    withUnrecordedStaffWrites(
      Effect.gen(function* categoryActionTest() {
        const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        const run = renameContext(compositionSnapshot.composition.revision, {
          renameCategory: () => Effect.succeed({ _tag: 'revision_conflict', actualRevision: 3, reason: 'stale' }),
        });
        const error = yield* handleRenameProductCategory(
          { categoryRef, expectedRevision: 1, name: 'Shelves', reason: 'Rename' },
          run.value,
        ).pipe(Effect.flip);
        expect(Schema.is(CategoryRevisionConflict)(error)).toBe(true);
        expect(error).toMatchObject({ actualRevision: 3, categoryRef, expectedRevision: 1 });
        expect(run.events).toHaveLength(0);
      }),
    ),
  );

  it.effect('rejects a cycle and dependency-blocked retirement without success events', () =>
    withUnrecordedStaffWrites(
      Effect.gen(function* categoryActionTest() {
        const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        const moved = moveContext(compositionSnapshot.composition.revision, {
          moveCategory: () => Effect.succeed({ _tag: 'hierarchy_conflict', reason: 'Cycle' }),
        });
        const moveError = yield* handleMoveProductCategory(
          {
            categoryRef,
            expectedRevision: 1,
            parentRef: { ...categoryRef, resourceId: '44444444-4444-4444-8444-444444444444' },
            reason: 'Move',
          },
          moved.value,
        ).pipe(Effect.flip);
        expect(moveError.code).toBe('category_conflict');
        expect(moved.events).toHaveLength(0);
        expect(moved.notices).toHaveLength(0);
        for (const reason of ['DIRECT_CHILDREN_REMAIN', 'DIRECT_ASSIGNMENTS_REMAIN']) {
          const blocked = retireContext(compositionSnapshot.composition.revision, {
            retireCategory: () => Effect.succeed({ _tag: 'reference_conflict', reason }),
          });
          const error = yield* handleRetireProductCategory(
            { categoryRef, expectedRevision: 1, reason: 'Retire' },
            blocked.value,
          ).pipe(Effect.flip);
          expect(error.code).toBe('category_reference_conflict');
          expect(blocked.events).toHaveLength(0);
        }
      }),
    ),
  );

  it.effect('retires only after resolution, retaining category identity', () =>
    withUnrecordedStaffWrites(
      Effect.gen(function* categoryActionTest() {
        const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        const run = retireContext(compositionSnapshot.composition.revision, {
          retireCategory: () =>
            Effect.succeed({
              _tag: 'retired',
              category: { ...category, lifecycle: 'RETIRED', revision: 2 },
              changed: true,
              hierarchyRevision: 2,
            }),
        });
        const result = yield* handleRetireProductCategory(
          { categoryRef, expectedRevision: 1, reason: 'Retire' },
          run.value,
        );
        expect(result.category.categoryRef).toEqual(categoryRef);
        expect(result.category.lifecycle).toBe('RETIRED');
        expect(run.events).toHaveLength(1);
      }),
    ),
  );

  it.effect('removes the last assignment without replacement and emits only on change', () =>
    Effect.gen(function* categoryActionTest() {
      const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(
        ['catalog'],
        ultramodernApiMarker.buildMarker,
      );
      const run = removeContext(compositionSnapshot.composition.revision, {
        removeAssignment: () => Effect.succeed({ _tag: 'removed', assignmentRevision: 2, categoryRef, productRef }),
      });
      const result = yield* handleRemoveProductCategoryAssignment(
        { categoryRef, productRef, reason: 'Unclassify' },
        run.value,
      );
      expect(result.changed).toBe(true);
      expect(result).not.toHaveProperty('replacementCategoryRef');
      expect(run.events).toHaveLength(1);
      const repeated = removeContext(compositionSnapshot.composition.revision, {
        removeAssignment: () => Effect.succeed({ _tag: 'unchanged', assignmentRevision: 2, categoryRef, productRef }),
      });
      expect(
        (yield* handleRemoveProductCategoryAssignment(
          { categoryRef, productRef, reason: 'Unclassify' },
          repeated.value,
        )).changed,
      ).toBe(false);
      expect(repeated.events).toHaveLength(0);
      expect(repeated.notices).toHaveLength(0);
    }),
  );
  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('links one Search notice to every committed change, naming the Product only for an assignment', () =>
      withUnrecordedStaffWrites(
        Effect.gen(function* categoryNoticeTest() {
          const { composition } = yield* makeApplicationCompositionSnapshotFixture(
            ['catalog'],
            ultramodernApiMarker.buildMarker,
          );
          const moved = { _tag: 'moved', category, changed: true, hierarchyRevision: 3 } as const;
          const create = createContext(composition.revision, {
            createCategory: () => Effect.succeed({ _tag: 'created', category, changed: true, hierarchyRevision: 2 }),
          });
          yield* handleCreateProductCategory({ name: 'Wall shelves', reason: 'New' }, create.value);
          const rename = renameContext(composition.revision, {
            renameCategory: () => Effect.succeed({ _tag: 'renamed', category, changed: true, hierarchyRevision: 4 }),
          });
          yield* handleRenameProductCategory(
            { categoryRef, expectedRevision: 1, name: 'Wall shelves', reason: 'Rename' },
            rename.value,
          );
          const move = moveContext(composition.revision, { moveCategory: () => Effect.succeed(moved) });
          yield* handleMoveProductCategory({ categoryRef, expectedRevision: 1, reason: 'Move' }, move.value);
          const retire = retireContext(composition.revision, {
            retireCategory: () =>
              Effect.succeed({
                _tag: 'retired',
                category: { ...category, lifecycle: 'RETIRED' },
                changed: true,
                hierarchyRevision: 5,
              }),
          });
          yield* handleRetireProductCategory({ categoryRef, expectedRevision: 1, reason: 'Retire' }, retire.value);
          const add = addContext(composition.revision, {
            addAssignment: () => Effect.succeed({ _tag: 'added', assignmentRevision: 6, categoryRef, productRef }),
          });
          yield* handleAddProductCategoryAssignment({ categoryRef, productRef, reason: 'Classify' }, add.value);
          const remove = removeContext(composition.revision, {
            removeAssignment: () => Effect.succeed({ _tag: 'removed', assignmentRevision: 7, categoryRef, productRef }),
          });
          yield* handleRemoveProductCategoryAssignment({ categoryRef, productRef, reason: 'Unclassify' }, remove.value);

          const runs = [create, rename, move, retire, add, remove];
          for (const run of runs) {
            expect(run.events).toEqual(['commerce.catalog.product-category-changed.v2']);
            expect(run.notices).toHaveLength(1);
            expect(run.notices[0]?.message).toMatchObject({
              payloadJson: run.notices[0]?.eventPayload,
              producerModuleKey: 'commerce.catalog',
              topic: 'commerce.catalog.product-category-changed.v2',
            });
          }
          expect(runs.map((run) => run.notices[0]?.eventPayload)).toEqual([
            { categoryRef, changeKind: 'CREATED', revision: 2, tenantId },
            { categoryRef, changeKind: 'RENAMED', revision: 4, tenantId },
            { categoryRef, changeKind: 'MOVED', revision: 3, tenantId },
            { categoryRef, changeKind: 'RETIRED', revision: 5, tenantId },
            { categoryRef, changeKind: 'ASSIGNMENT_ADDED', productRef, revision: 6, tenantId },
            { categoryRef, changeKind: 'ASSIGNMENT_REMOVED', productRef, revision: 7, tenantId },
          ]);
        }),
      ),
    );
  });

  it('accepts only a Category notice whose Category and Product belong to its Tenant', () => {
    const isNotice = Schema.is(CategoryChangedPayloadSchema);
    const hierarchy = { categoryRef, changeKind: 'MOVED', revision: 3, tenantId } as const;
    const assignment = { categoryRef, changeKind: 'ASSIGNMENT_ADDED', productRef, revision: 6, tenantId } as const;
    expect(isNotice(hierarchy)).toBe(true);
    expect(isNotice(assignment)).toBe(true);
    expect(isNotice({ ...hierarchy, tenantId: otherTenantId })).toBe(false);
    expect(isNotice({ ...assignment, productRef: { ...productRef, tenantId: otherTenantId } })).toBe(false);
    expect(isNotice({ ...hierarchy, productRef })).toBe(false);
    expect(isNotice({ categoryRef, changeKind: 'ASSIGNMENT_REMOVED', revision: 7, tenantId })).toBe(false);
  });
});
