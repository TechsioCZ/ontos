import { Effect, Option, Record, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { StockSharingPositionSchema } from '../../verticals/inventory/shared/apis/stock-sharing-position-page.ts';
import { planSharing, runSetup, setupTarget } from './plan.mts';
import { SetupFailure } from './operator.mts';
import type { SharingOwner } from './plan.mts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '22222222-2222-4222-8222-222222222222';
const target = setupTarget({
  customerConfigurationId: 'shop',
  marketId: 'cz',
  sellerId,
  storefrontAppId: 'shop-cz',
  tenantId,
});
const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const ref = (kind: string, n: number) => ({
  moduleId: 'commerce.inventory',
  resourceId: id(n),
  resourceType: `commerce.inventory.${kind}`,
  tenantId,
});
const row = (index: number, covered = false, bound = true) =>
  Schema.decodeUnknownSync(StockSharingPositionSchema)({
    scope: {
      customerConfigurationId: 'shop',
      ownerConfigurationRef: ref('inventory-backend-configuration', 1),
      positionRef: ref('stock-position', index),
    },
    stockLocation: { active: true, displayName: 'Warehouse', ref: ref('stock-location', index) },
    unitRef: {
      moduleId: 'commerce.catalog',
      resourceId: id(100),
      resourceType: 'commerce.catalog.product-unit',
      tenantId,
    },
    ...Record.getSomes({
      currentRelationRef: covered ? Option.some(ref('stock-sharing-eligibility', index)) : Option.none(),
      variantRef: bound
        ? Option.some({
            moduleId: 'commerce.catalog',
            resourceId: id(101),
            resourceType: 'commerce.catalog.variant',
            tenantId,
          })
        : Option.none(),
    }),
  });

it.live(
  'defaults to dry run, grants only missing Positions, and a second apply does nothing until import adds another',
  () =>
    Effect.gen(function* rerun() {
      const request = yield* target;
      const grants = new Set([id(1)]);
      let count = 2;
      const owner: SharingOwner = {
        establish: ({ scope, subject }, key) =>
          Effect.sync(() => {
            expect(subject).toEqual(request.subject);
            expect(key).toMatch(/^sharing-[0-9a-f]{64}$/u);
            expect(grants.has(scope.positionRef.resourceId)).toBe(false);
            grants.add(scope.positionRef.resourceId);
          }),
        page: ({ afterPositionId, subject }) =>
          Effect.sync(() => {
            const index = afterPositionId === undefined ? 1 : Number(afterPositionId.slice(-12)) + 1;
            const page = {
              items: [row(index, grants.has(id(index)))],
              subject,
            };
            return index < count ? { ...page, nextAfterPositionId: id(index) } : page;
          }),
      };
      expect(yield* runSetup(request, owner)).toMatchObject({
        attempted: 0,
        covered: 1,
        missing: [{ positionId: id(2) }],
      });
      expect(yield* runSetup(request, owner, true)).toMatchObject({ attempted: 1, covered: 2, missing: [] });
      expect(yield* runSetup(request, owner, true)).toMatchObject({ attempted: 0, covered: 2, missing: [] });
      count = 3;
      expect(yield* runSetup(request, owner, true)).toMatchObject({ attempted: 1, covered: 3, missing: [] });
    }),
);
it.effect('reports blocked and refused Positions based on a fresh owner read, stopping after the first refusal', () =>
  Effect.gen(function* blocked() {
    const request = yield* target;
    const owner: SharingOwner = {
      establish: () => Effect.fail(new SetupFailure({ reason: 'Unavailable' })),
      page: ({ subject }) => Effect.succeed({ items: [row(1, false, false), row(2), row(3)], subject }),
    };
    const answer = yield* runSetup(request, owner, true);
    expect(answer.attempted).toBe(1);
    expect(answer.stopped).toContain(id(2));
    expect(answer.missing.map(({ reason }) => reason)).toEqual([
      'NO_PLAIN_VARIANT_BINDING',
      'MISSING_RELATION',
      'MISSING_RELATION',
    ]);
  }),
);
it.effect('rejects duplicate Positions, inconsistent cursors, scope changes and empty configurations', () =>
  Effect.gen(function* invalid() {
    const request = yield* target;
    const { subject } = request;
    for (const page of [
      { items: [row(1), row(1)], subject },
      { items: [row(1)], nextAfterPositionId: id(2), subject },
      { items: [row(1)], subject: { ...subject, channel: 'B2B' as const } },
      { items: [], subject },
    ]) {
      const error = yield* Effect.flip(
        planSharing(request, { establish: () => Effect.die('unexpected write'), page: () => Effect.succeed(page) }),
      );
      expect(error).toBeInstanceOf(SetupFailure);
    }
  }),
);
