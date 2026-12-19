import { Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { EffectivePeriodSchema, InitialMarketLifecycleSchema } from '../../src/market-resolution.ts';

const startsAt = '2026-12-01T00:00:00.000Z';

it('accepts an open-ended period', () => {
  expect(Schema.decodeUnknownSync(EffectivePeriodSchema)({ startsAt }).endsAt).toBeUndefined();
});

it('rejects a period ending at its start', () => {
  expect(Exit.isFailure(Schema.decodeUnknownExit(EffectivePeriodSchema)({ endsAt: startsAt, startsAt }))).toBe(true);
});

it('allows suspended but not retired markets at creation', () => {
  expect(Exit.isFailure(Schema.decodeUnknownExit(InitialMarketLifecycleSchema)('RETIRED'))).toBe(true);
  expect(Schema.decodeUnknownSync(InitialMarketLifecycleSchema)('SUSPENDED')).toBe('SUSPENDED');
});
