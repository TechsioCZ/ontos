import { createHash } from 'node:crypto';

import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyCategoryFactsSchema, SymmyCategoryRowsSchema } from '../../shared/domain/symmy-category-batch.ts';
import {
  SymmyFixtureExecutionPlanSchema,
  symmyPlanDependenciesValid,
} from '../../shared/domain/symmy-job-execution.ts';
import {
  buildSymmyCategoryPlan,
  createCategoryOperation,
  moveCategoryOperation,
  reactivateCategoryOperation,
  renameCategoryOperation,
} from '../../src/persistence/symmy-category-plan.ts';

const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const tenantId = '10000000-0000-4000-8000-000000000001';
const route = { mappingVersion: 'mapping-1', routeId: '10000000-0000-4000-8000-000000000002' };
const source = { entityKind: 'CATEGORY', issuerId: 'erp', sourceNamespace: 'erp', sourceRecordId: 'enrollment' };
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [
        createCategoryOperation,
        renameCategoryOperation,
        moveCategoryOperation,
        reactivateCategoryOperation,
      ].map((operation, index) => ({
        effectKey: `enrolled-${index}`,
        operation,
      })),
      itemKey: 'enrollment',
      source,
    },
  ],
});

const ref = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product-category',
  tenantId,
});
const uuid = (suffix: number) => `20000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
interface Held {
  readonly hidden?: boolean;
  readonly id: string;
  readonly lifecycle?: 'ACTIVE' | 'RETIRED';
  readonly name?: string;
  readonly number: number;
  readonly parent?: number;
  readonly position?: number;
  readonly revision?: number;
}
const held = ({ hidden, id, lifecycle, name, number, parent, position, revision }: Held) => {
  const category = {
    categoryRef: ref(uuid(number)),
    hidden: hidden ?? false,
    lifecycle: lifecycle ?? 'ACTIVE',
    name: name ?? id,
    position: position ?? 0,
    recordId: `category:${id}`,
    revision: revision ?? 1,
  };
  return parent === undefined ? category : { ...category, parentRef: ref(uuid(parent)) };
};
const factsOf = (categories: readonly Held[]) =>
  Schema.decodeUnknownSync(SymmyCategoryFactsSchema)({
    categories: categories.map(held),
    issuerId: 'erp',
    recordNamespace: 'erp',
    routeScope: route.routeId,
  });
const rowsOf = (rows: readonly object[]) => Schema.decodeUnknownSync(SymmyCategoryRowsSchema)(rows);

const build = (rows: readonly object[], categories: readonly Held[] = [], idempotencyKey = 'run-1') =>
  buildSymmyCategoryPlan({
    digest,
    facts: factsOf(categories),
    idempotencyKey,
    route,
    rows: rowsOf(rows),
    template,
    tenantId,
  }).pipe(Effect.map(Option.getOrThrow));

const effectsOf = (plan: { readonly items: readonly { readonly effects: readonly unknown[] }[] }) =>
  plan.items.map(({ effects }) => effects);
const keep = (verdict: string) => expect.objectContaining({ intent: { _tag: 'CatalogCategoryKeep', verdict } });

const refused = (rows: readonly object[]) =>
  Result.isFailure(Schema.decodeUnknownResult(SymmyCategoryRowsSchema)(rows));

describe('Symmy category plan', () => {
  it.effect('creates a child under the create of its parent, whichever row comes first', () =>
    Effect.gen(function* createsChain() {
      const plan = yield* build([
        { categoryId: 'child', name: 'Child', parentId: 'root', position: 3 },
        { categoryId: 'root', hidden: true, name: 'Root' },
      ]);
      expect(symmyPlanDependenciesValid(plan.items)).toBe(true);
      const parent = { effectKey: 'category-create', itemKey: 'category-1' };
      expect(plan.items.map(({ source: itemSource }) => itemSource.sourceRecordId)).toEqual([
        'category:child',
        'category:root',
      ]);
      expect(effectsOf(plan)).toEqual([
        [
          expect.objectContaining({
            dependsOn: [parent],
            intent: expect.objectContaining({
              _tag: 'CatalogCategoryCreateUnderParent',
              parent,
              payload: expect.objectContaining({
                hidden: false,
                name: 'Child',
                position: 3,
                sourceCorrelation: expect.objectContaining({
                  issuerId: 'erp',
                  mappingRevision: route.mappingVersion,
                  recordId: 'category:child',
                  recordNamespace: 'erp',
                  routeScope: route.routeId,
                }),
              }),
            }),
          }),
        ],
        [
          expect.objectContaining({
            intent: expect.objectContaining({
              _tag: 'CatalogCategoryCreate',
              payload: expect.objectContaining({ hidden: true, name: 'Root', position: 0 }),
            }),
          }),
        ],
      ]);
    }),
  );

  it.effect('creates under a category Catalog already holds without waiting for anything', () =>
    Effect.gen(function* createsUnderHeld() {
      const plan = yield* build(
        [{ categoryId: 'child', name: 'Child', parentId: 'root' }],
        [{ id: 'root', number: 1 }],
      );
      expect(effectsOf(plan)).toEqual([
        [
          expect.objectContaining({
            intent: expect.objectContaining({
              _tag: 'CatalogCategoryCreate',
              payload: expect.objectContaining({ parentRef: ref(uuid(1)) }),
            }),
          }),
        ],
      ]);
      expect(plan.items[0].effects[0]?.dependsOn).toBeUndefined();
    }),
  );

  it.effect('states a category Catalog holds as sent again on the revision it was compared on', () =>
    Effect.gen(function* keepsUnchanged() {
      const plan = yield* build(
        [
          { categoryId: 'root', name: 'root' },
          { categoryId: 'child', name: 'child', parentId: 'root' },
        ],
        [
          { id: 'root', number: 1 },
          { id: 'child', number: 2, parent: 1 },
        ],
      );
      expect(plan.items.flatMap(({ effects }) => effects.map(({ effectKey, intent }) => [effectKey, intent]))).toEqual([
        ['category-keep', expect.objectContaining({ _tag: 'CatalogCategoryRename' })],
        ['category-keep', expect.objectContaining({ _tag: 'CatalogCategoryRename' })],
      ]);
      expect(plan.items[0]?.effects[0]?.intent).toMatchObject({ payload: { expectedRevision: 1, name: 'root' } });
    }),
  );

  it.effect('rewrites what differs and moves what sits elsewhere, the move after the rename', () =>
    Effect.gen(function* rewritesAndMoves() {
      const plan = yield* build(
        [
          { categoryId: 'renamed', name: 'New name', parentId: 'root', position: 2 },
          { categoryId: 'root', name: 'root' },
          { categoryId: 'moved', name: 'moved' },
          { categoryId: 'both', hidden: true, name: 'both', parentId: 'root' },
        ],
        [
          { id: 'root', number: 1 },
          { id: 'renamed', number: 2, parent: 1, revision: 4 },
          { id: 'moved', number: 3, parent: 1, revision: 7 },
          { id: 'both', number: 4, revision: 2 },
        ],
      );
      const [renamed, , moved, both] = effectsOf(plan);
      expect(renamed).toEqual([
        expect.objectContaining({
          intent: {
            _tag: 'CatalogCategoryRename',
            payload: expect.objectContaining({ expectedRevision: 4, name: 'New name', position: 2 }),
          },
          originalTarget: ref(uuid(2)),
        }),
      ]);
      expect(moved).toEqual([
        expect.objectContaining({
          intent: {
            _tag: 'CatalogCategoryMove',
            payload: expect.objectContaining({ categoryRef: ref(uuid(3)), expectedRevision: 7 }),
          },
        }),
      ]);
      expect(moved?.[0]).not.toHaveProperty('intent.payload.parentRef');
      expect(both).toEqual([
        expect.objectContaining({ effectKey: 'category-rename' }),
        expect.objectContaining({
          dependsOn: ['category-rename'],
          effectKey: 'category-move',
          intent: {
            _tag: 'CatalogCategoryMove',
            payload: expect.objectContaining({ expectedRevision: 3, parentRef: ref(uuid(1)) }),
          },
        }),
      ]);
    }),
  );

  it.effect('moves a tree top down, so two categories can swap places', () =>
    Effect.gen(function* swapsPlaces() {
      // Catalog holds a above b; the ERP now states b above a.
      const plan = yield* build(
        [
          { categoryId: 'a', name: 'a', parentId: 'b' },
          { categoryId: 'b', name: 'b' },
        ],
        [
          { id: 'a', number: 1 },
          { id: 'b', number: 2, parent: 1 },
        ],
      );
      expect(plan.items[0].effects).toEqual([
        expect.objectContaining({ dependsOn: [{ effectKey: 'category-move', itemKey: 'category-1' }] }),
      ]);
      expect(symmyPlanDependenciesValid(plan.items)).toBe(true);
    }),
  );

  it.effect('moves a held category under a parent the same job creates', () =>
    Effect.gen(function* movesUnderNewParent() {
      const plan = yield* build(
        [
          { categoryId: 'held', name: 'held', parentId: 'new' },
          { categoryId: 'new', name: 'new' },
        ],
        [{ id: 'held', number: 1 }],
      );
      const parent = { effectKey: 'category-create', itemKey: 'category-1' };
      expect(plan.items[0].effects).toEqual([
        expect.objectContaining({
          dependsOn: [parent],
          intent: {
            _tag: 'CatalogCategoryMoveUnderParent',
            parent,
            payload: expect.objectContaining({ categoryRef: ref(uuid(1)), expectedRevision: 1 }),
          },
        }),
      ]);
    }),
  );

  it.effect('refuses a row of an unknown parent and everything under it, and runs the other rows', () =>
    Effect.gen(function* refusesUnknownParent() {
      const plan = yield* build([
        { categoryId: 'grandchild', name: 'g', parentId: 'child' },
        { categoryId: 'child', name: 'c', parentId: 'unknown' },
        { categoryId: 'other', name: 'o' },
      ]);
      const [grandchild, child, other] = effectsOf(plan);
      expect(grandchild).toEqual([keep('UNRESOLVED')]);
      expect(child).toEqual([keep('UNRESOLVED')]);
      expect(other).toEqual([expect.objectContaining({ effectKey: 'category-create' })]);
    }),
  );

  it.effect('reactivates a retired category first, and places rows under it only after that', () =>
    Effect.gen(function* revivesRetired() {
      const plan = yield* build(
        [
          { categoryId: 'retired', name: 'Renamed' },
          { categoryId: 'below', name: 'below', parentId: 'retired' },
          { categoryId: 'under-held-retired', name: 'u', parentId: 'gone' },
        ],
        [
          { id: 'retired', lifecycle: 'RETIRED', number: 1, revision: 3 },
          { id: 'gone', lifecycle: 'RETIRED', number: 2 },
        ],
      );
      expect(symmyPlanDependenciesValid(plan.items)).toBe(true);
      const reactivated = { effectKey: 'category-reactivate', itemKey: 'category-0' };
      expect(effectsOf(plan)).toEqual([
        [
          expect.objectContaining({
            intent: expect.objectContaining({
              _tag: 'CatalogCategoryReactivate',
              payload: expect.objectContaining({ expectedRevision: 3 }),
            }),
          }),
          expect.objectContaining({
            dependsOn: ['category-reactivate'],
            intent: expect.objectContaining({
              _tag: 'CatalogCategoryRename',
              payload: expect.objectContaining({ expectedRevision: 4 }),
            }),
          }),
        ],
        [expect.objectContaining({ dependsOn: [reactivated] })],
        // A retired parent the request does not name stays retired, and takes nothing.
        [keep('CONFLICT')],
      ]);
    }),
  );

  it.effect('yields no plan for a retired category on a route that cannot reactivate', () =>
    Effect.gen(function* cannotRevive() {
      const [item] = template.items;
      const withoutReactivation = { ...template, items: [{ ...item, effects: item.effects.slice(0, 3) }] as const };
      const plan = yield* buildSymmyCategoryPlan({
        digest,
        facts: factsOf([{ id: 'retired', lifecycle: 'RETIRED', number: 1 }]),
        idempotencyKey: 'run',
        route,
        rows: rowsOf([{ categoryId: 'retired', name: 'retired' }]),
        template: withoutReactivation,
        tenantId,
      });
      expect(Option.isNone(plan)).toBe(true);
    }),
  );

  it.effect('reproduces a plan for its key and gives another key another occurrence', () =>
    Effect.gen(function* replays() {
      const rows = [{ categoryId: 'root', name: 'Root' }];
      const first = yield* build(rows);
      expect(yield* build(rows)).toEqual(first);
      const second = yield* build(rows, [], 'run-2');
      expect(second.items[0].source).toEqual(first.items[0].source);
      expect(second.items[0].sourceOccurrenceId).not.toBe(first.items[0].sourceOccurrenceId);
    }),
  );

  it.effect('yields no plan for facts read under another source or a route that enrolls only some writes', () =>
    Effect.gen(function* refusesPlan() {
      const rows = rowsOf([{ categoryId: 'root', name: 'Root' }]);
      const input = { digest, idempotencyKey: 'run', route, rows, template, tenantId };
      expect(
        Option.isNone(yield* buildSymmyCategoryPlan({ ...input, facts: { ...factsOf([]), issuerId: 'other' } })),
      ).toBe(true);
      const [item] = template.items;
      const partial = { ...template, items: [{ ...item, effects: item.effects.slice(0, 2) }] as const };
      expect(Option.isNone(yield* buildSymmyCategoryPlan({ ...input, facts: factsOf([]), template: partial }))).toBe(
        true,
      );
    }),
  );

  it('refuses a duplicate category and a cycle, a self parent included', () => {
    expect(
      refused([
        { categoryId: 'a', name: 'a' },
        { categoryId: 'a', name: 'b' },
      ]),
    ).toBe(true);
    expect(refused([{ categoryId: 'a', name: 'a', parentId: 'a' }])).toBe(true);
    expect(
      refused([
        { categoryId: 'a', name: 'a', parentId: 'b' },
        { categoryId: 'b', name: 'b', parentId: 'c' },
        { categoryId: 'c', name: 'c', parentId: 'a' },
      ]),
    ).toBe(true);
    expect(refused([{ categoryId: 'a', name: 'a', parentId: 'elsewhere' }])).toBe(false);
  });
});
