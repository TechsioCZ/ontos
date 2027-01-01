import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { expect, it } from 'effect-rstest';
import { recordsEvidence } from '../../src/api/records-evidence.ts';

it('counts all four collections but fingerprints only sorted order and withdrawal IDs', () => {
  const orders = [
    { clientRequestId: 'submission-b', id: 'b' },
    { clientRequestId: 'submission-a', id: 'a' },
  ];
  const withdrawals = [{ customerEmail: 'customer@example.invalid', id: 'w' }];
  expect(recordsEvidence({ orders, products: [{}], suggestions: [{}], withdrawals })).toStrictEqual({
    resultCount: 5,
    resultFingerprintHash: computeCanonicalValueHash({ orderIds: ['a', 'b'], withdrawalIds: ['w'] }),
    resultFingerprintSchema: 'demo.merchandise.order-withdrawal-ids.v1',
  });
});

it('counts catalog results without producing a fingerprint', () => {
  expect(recordsEvidence({ orders: [], products: [{}] })).toStrictEqual({ resultCount: 1 });
});
