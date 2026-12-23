import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { expect } from 'effect-rstest';
import { runDiscoveryInterruption } from '../../integration/support/commerce-search-discovery-interruption.mts';
import { lossClient, lossInput } from './commerce-search-discovery-loss-wire.spec.mts';

export const runInterruption = Effect.fnUntraced(function* runInterruption(
  inventoryStartRevision: string,
  fault?: 'skipped' | 'early' | 'late' | 'wrong generation',
) {
  const { client, count } = lossClient([200, fault === 'early' ? 503 : 200, fault === 'late' ? 503 : 200]);
  const [lane] = inventoryStartRevision.split(':');
  const result = yield* runDiscoveryInterruption({ ...lossInput, projectionRevision: `${lane}:0:1:0` }, (probe) =>
    Effect.gen(function* replace() {
      expect(count()).toBe(3);
      if (fault !== 'skipped') {
        yield* probe;
      }
      return fault === 'wrong generation' ? `${lane}:2:3:0` : inventoryStartRevision;
    }),
  ).pipe(Effect.provideService(HttpClient.HttpClient, client));
  expect(count()).toBe(9);
  return result;
});
