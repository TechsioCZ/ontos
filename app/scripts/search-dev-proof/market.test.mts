import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { validCreation, validSuspension } from './market.mts';

const marketRef = { resourceId: 'dedicated-market', tenantId: 'demo' };
const definitionRevisionRef = { resourceId: 'initial-definition', tenantId: 'demo' };
const created = { created: true, definitionRevisionRef, marketRef, revision: 1 };
const suspended = { changed: true, definitionRevisionRef, lifecycle: 'SUSPENDED', marketRef, revision: 2 };

it.effect('requires a new revision-one Market belonging to this run and tenant', () =>
  Effect.sync(() => {
    const accepts = (receipt: typeof created) => validCreation(receipt, 'demo', 'dedicated-market');
    expect(accepts(created)).toBe(true);
    expect(accepts({ ...created, created: false })).toBe(false);
    expect(accepts({ ...created, revision: 2 })).toBe(false);
    expect(accepts({ ...created, marketRef: { ...marketRef, resourceId: 'retiring-market' } })).toBe(false);
    expect(accepts({ ...created, marketRef: { ...marketRef, tenantId: 'other' } })).toBe(false);
  }),
);

it.effect('requires a real suspension at exactly the next aggregate revision without replacing the definition', () =>
  Effect.sync(() => {
    expect(validSuspension(suspended, created)).toBe(true);
    for (const mismatch of [
      { changed: false },
      { lifecycle: 'RETIRED' },
      { revision: 1 },
      { revision: 3 },
      { marketRef: { ...marketRef, resourceId: 'retiring-market' } },
      { marketRef: { ...marketRef, tenantId: 'other' } },
      { definitionRevisionRef: { ...definitionRevisionRef, resourceId: 'replacement' } },
      { definitionRevisionRef: { ...definitionRevisionRef, tenantId: 'other' } },
    ]) {
      expect(validSuspension({ ...suspended, ...mismatch }, created)).toBe(false);
    }
  }),
);
