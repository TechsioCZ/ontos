import { CatalogSearchBoundarySchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coversCatalogObservation } from '../integration/support/commerce-search-discovery-runner-cycle.mts';

const observation = Date.parse('2026-12-10T00:00:00.000Z');
const boundary = (value: string) => Schema.decodeUnknownSync(CatalogSearchBoundarySchema)(value);

it('accepts an unbounded attestation and a boundary at least one millisecond after observation', () => {
  expect(coversCatalogObservation(undefined, observation)).toBe(true);
  expect(coversCatalogObservation(boundary('2026-12-10T00:00:00.001000Z'), observation)).toBe(true);
  expect(coversCatalogObservation(boundary('2026-12-10T00:00:01.000000Z'), observation)).toBe(true);
});

it('refuses a missing persisted boundary and coverage that expires at or before observation', () => {
  expect(coversCatalogObservation(null, observation)).toBe(false);
  expect(coversCatalogObservation(boundary('2026-12-10T00:00:00.000000Z'), observation)).toBe(false);
  expect(coversCatalogObservation(boundary('2026-12-09T23:59:59.999999Z'), observation)).toBe(false);
  expect(coversCatalogObservation(boundary('2026-12-10T00:00:00.000999Z'), observation)).toBe(false);
});
