import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { orderCustomerHistory } from '../../src/services/order-customer-history.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { orderRecordsLayer } from '../support/order-records-database.ts';

import { freshScope, history, request } from '../support/direct-order-database.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

it.layer(Layer.merge(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), standInDatabaseClock), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect('excludes Guest before paging even after a later purchase on the same profile and rechecks access', () =>
    Effect.gen(function* verifyHistory() {
      const scope = yield* freshScope;
      for (const kind of ['GUEST', 'RETAIL'] as const) {
        const { commit, prepare } = yield* directOrderInput(scope, kind, kind);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(commit.proofs));
        yield* request(scope, (s) => s.commit(commit));
      }
      const records = (yield* history(scope)).filter((row) => row.bundleVersion === 'order-acceptance-bundle.v2');
      const guest = yield* Effect.fromNullishOr(records.find((row) => row.bundle.purchase.buyer.kind === 'GUEST'));
      const retail = yield* Effect.fromNullishOr(records.find((row) => row.bundle.purchase.buyer.kind === 'RETAIL'));
      const { buyer, legalEntityId, tenantId } = retail.bundle.purchase;
      expect(guest.bundle.purchase.buyer.profileId).toBe(buyer.profileId);
      const observedAt = retail.committedAt;
      let revoked = false;
      const portal = orderCustomerHistory(
        [guest, retail],
        { kind: 'RETAIL', legalEntityId, profileId: buyer.profileId, tenantId },
        'viewer',
        ({ orderRef }) => {
          expect(orderRef).toEqual(retail.orderRef);
          return Effect.succeed(
            revoked
              ? { outcome: 'DENIED' as const }
              : ({
                  evidenceRef: 'binding-decision',
                  observedAt,
                  outcome: 'VISIBLE',
                  scope: 'RETAIL',
                  sourceRevision: '2',
                  state: 'CUSTOMER_VISIBLE',
                } as const),
          );
        },
      );
      for (const denied of [false, true]) {
        revoked = denied;
        for (const view of ['LIST', 'ARCHIVE'] as const) {
          const page = yield* portal.list(view, 0, 1);
          expect(page.count).toBe(denied ? 0 : 1);
          expect(page.items.map((row) => row.orderRef)).toEqual(denied ? [] : [retail.orderRef]);
          expect((yield* portal.list(view, 1, 1)).items).toEqual([]);
        }
        for (const lookup of [
          portal.getForHistoryDetailAuthorization,
          portal.getCustomerFacingDetail,
          portal.getForRepeat,
        ]) {
          expect(yield* lookup(guest.orderRef)).toEqual({ outcome: 'NOT_FOUND' });
          expect((yield* lookup(retail.orderRef)).outcome).toBe(denied ? 'NOT_FOUND' : 'FOUND');
        }
      }
    }),
  );
});
