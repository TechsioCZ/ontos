import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { currentMarketOnPage, validCreation, validTransition } from './market.mts';

const marketRef = { resourceId: 'dedicated-market', tenantId: 'demo' };
const definitionRevisionRef = { resourceId: 'initial-definition', tenantId: 'demo' };
const created = { created: true, definitionRevisionRef, marketRef, revision: 1 };
const transition = { changed: true, definitionRevisionRef, marketRef, revision: 2 };

it.effect('requires a new revision-one Market belonging to this run and tenant', () =>
  Effect.sync(() => {
    const accepts = (receipt: typeof created) => validCreation(receipt, 'demo', 'dedicated-market');
    expect(accepts({ ...created, definitionRevisionRef: { ...definitionRevisionRef, tenantId: 'other' } })).toBe(false);
    expect(accepts(created)).toBe(true);
    expect(accepts({ ...created, created: false })).toBe(false);
    expect(accepts({ ...created, revision: 2 })).toBe(false);
    expect(accepts({ ...created, marketRef: { ...marketRef, resourceId: 'retiring-market' } })).toBe(false);
    expect(accepts({ ...created, marketRef: { ...marketRef, tenantId: 'other' } })).toBe(false);
  }),
);

for (const lifecycle of ['RETIRED', 'SUSPENDED'] as const) {
  it.effect(`requires a real ${lifecycle} transition at the next revision without replacing the definition`, () =>
    Effect.sync(() => {
      const receipt = { ...transition, lifecycle };
      expect(validTransition(lifecycle, receipt, created)).toBe(true);
      for (const mismatch of [
        { changed: false },
        { lifecycle: lifecycle === 'RETIRED' ? 'SUSPENDED' : 'RETIRED' },
        { lifecycle: 'ACTIVE' },
        { revision: 1 },
        { revision: 3 },
        { marketRef: { ...marketRef, resourceId: 'retiring-market' } },
        { marketRef: { ...marketRef, tenantId: 'other' } },
        { definitionRevisionRef: { ...definitionRevisionRef, resourceId: 'replacement' } },
        { definitionRevisionRef: { ...definitionRevisionRef, tenantId: 'other' } },
      ]) {
        expect(validTransition(lifecycle, { ...receipt, ...mismatch }, created)).toBe(false);
      }
    }),
  );
}

it.effect('requires the scheduled Market itself to be ACTIVE in the current owner list', () =>
  Effect.sync(() => {
    const marketId = marketRef.resourceId;
    const active = { lifecycle: 'ACTIVE', marketId };
    expect(currentMarketOnPage([active], marketId)).toEqual({ market: active, status: 'active' });
    expect(currentMarketOnPage([{ ...active, marketId: 'other' }], marketId)).toEqual({ status: 'absent' });
    for (const lifecycle of ['SUSPENDED', 'RETIRED']) {
      expect(currentMarketOnPage([{ lifecycle, marketId }], marketId)).toEqual({ status: 'inactive' });
    }
  }),
);
