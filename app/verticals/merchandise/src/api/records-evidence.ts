import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';

interface ReturnedId {
  readonly id: string;
}

interface ReturnedRecords {
  readonly orders: readonly ReturnedId[];
  readonly products: readonly unknown[];
  readonly suggestions?: readonly unknown[];
  readonly withdrawals?: readonly ReturnedId[];
}

const sortedIds = (rows: readonly ReturnedId[]) => rows.map(({ id }) => id).toSorted();

export const recordsEvidence = ({ orders, products, suggestions, withdrawals = [] }: ReturnedRecords) => {
  const resultCount = products.length + (suggestions?.length ?? 0) + orders.length + withdrawals.length;
  if (orders.length === 0 && withdrawals.length === 0) {
    return { resultCount };
  }
  return {
    resultCount,
    resultFingerprintHash: computeCanonicalValueHash({
      orderIds: sortedIds(orders),
      withdrawalIds: sortedIds(withdrawals),
    }),
    resultFingerprintSchema: 'demo.merchandise.order-withdrawal-ids.v1',
  };
};
