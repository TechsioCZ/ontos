import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ManagePriceReductionPayloadSchema } from '../../shared/actions/manage-price-reduction.ts';
import { applyManagePriceReduction } from '../../src/actions/manage-price-reduction.action.ts';
import type { PriceReductionWrites } from '../../src/actions/manage-price-reduction.action.ts';

/*
 * What the merchant's declaration of a reduced price refuses (#1731).
 */

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const tenantId = uuid('d1000000');
const priceId = uuid('d6000000');
const priceRevisionId = uuid('d8000000');
const scheduledFrom = '2026-12-01T00:00:00.000Z';
const scheduledTo = '2026-12-31T00:00:00.000Z';
const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-13T10:00:00.000Z'));

const priceRef = {
  moduleId: 'commerce.pricing',
  resourceId: priceId,
  resourceType: 'commerce.pricing.price',
  tenantId,
};

// An owner read that finds nothing.
const nothing = Effect.succeedNone.pipe(Effect.map(Option.getOrUndefined));

const persistence = (changes: Partial<PriceReductionWrites> = {}): PriceReductionWrites => ({
  append: () => Effect.void,
  latest: () => nothing,
  lockPrice: () => Effect.void,
  scheduledPeriod: () => Effect.succeed({ effectiveFrom: scheduledFrom, effectiveTo: scheduledTo }),
  ...changes,
});

const act = (
  payload: Readonly<Record<string, string>>,
  changes: Partial<PriceReductionWrites> = {},
  trustedTenantId: string = tenantId,
) =>
  Schema.decodeUnknownEffect(ManagePriceReductionPayloadSchema)({
    priceRef,
    priceRevisionId,
    reason: 'A declared reduction',
    ...payload,
  }).pipe(
    Effect.flatMap((decoded) =>
      applyManagePriceReduction(
        decoded,
        {
          actingPrincipalId: uuid('a1000000'),
          actionInvocationId: uuid('a2000000'),
          legalEntityId: uuid('d5000000'),
          tenantId: trustedTenantId,
          trustedOperationAt,
        },
        persistence(changes),
      ),
    ),
  );

const declare = (startsAt: string, endsAt?: string): Readonly<Record<string, string>> =>
  endsAt === undefined ? { intent: 'DECLARE', startsAt } : { endsAt, intent: 'DECLARE', startsAt };

const refusal = (...call: Parameters<typeof act>) => Effect.flip(act(...call));

describe('the declaration of a price reduction', () => {
  it.effect('refuses a Price of another Tenant', () =>
    Effect.gen(function* scope() {
      expect(yield* refusal(declare(scheduledFrom), {}, uuid('d9000000'))).toMatchObject({
        code: 'price_reduction_scope_mismatch',
      });
    }),
  );

  it.effect('refuses a Price Revision the current schedule does not apply', () =>
    Effect.gen(function* unscheduled() {
      expect(yield* refusal(declare(scheduledFrom), { scheduledPeriod: () => nothing })).toMatchObject({
        code: 'price_reduction_revision_not_scheduled',
      });
    }),
  );

  it.effect('refuses a start before the price applies', () =>
    Effect.gen(function* early() {
      expect(yield* refusal(declare('2026-11-30T23:59:59.000Z'))).toMatchObject({
        code: 'price_reduction_before_price',
      });
    }),
  );

  it.effect('refuses a period that is already over or holds nothing', () =>
    Effect.gen(function* closed() {
      for (const payload of [
        declare(scheduledTo),
        declare('2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'),
        declare(scheduledFrom, '2026-12-13T00:00:00.000Z'),
      ]) {
        expect(yield* refusal(payload)).toMatchObject({ code: 'price_reduction_period_closed' });
      }
    }),
  );

  it.effect('refuses to withdraw what is not declared or already withdrawn', () =>
    Effect.gen(function* withdraw() {
      const withdrawn = { declarationNumber: 2, endsAt: scheduledTo, startsAt: scheduledFrom, withdrawn: true };
      for (const current of [undefined, withdrawn]) {
        expect(yield* refusal({ intent: 'WITHDRAW' }, { latest: () => Effect.succeed(current) })).toMatchObject({
          code: 'price_reduction_not_declared',
        });
      }
    }),
  );
});
