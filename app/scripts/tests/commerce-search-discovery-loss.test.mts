import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryLossProof } from '../integration/support/commerce-search-discovery-loss.mts';
import { lossFaults, runLoss } from './support/commerce-search-discovery-loss.spec.mts';
import { catalog } from './support/commerce-search-discovery-retail.spec.mts';

describe('D26 discovery loss', () => {
  it.effect('binds both refusals and recovery to the same product and serving lane', () =>
    Effect.gen(function* bindsRecovery() {
      const revision = `${randomUUID()}:2:4:0`;
      const { initialProjectionRevision, lossProof } = yield* runLoss(revision);
      expect(isDiscoveryLossProof(lossProof, catalog, initialProjectionRevision, revision)).toBe(true);
      expect(isDiscoveryLossProof(lossProof, catalog, initialProjectionRevision, `${randomUUID()}:2:4:0`)).toBe(false);
      expect(isDiscoveryLossProof(lossProof, catalog, revision, revision)).toBe(false);
    }),
  );
  it.effect.each(lossFaults)('rejects %s', (fault) =>
    Effect.gen(function* refusesInvalid() {
      yield* runLoss(`${randomUUID()}:2:4:0`, fault).pipe(Effect.flip);
    }),
  );
});
