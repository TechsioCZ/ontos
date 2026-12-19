import { pageDataPending } from '@app/shared-contracts/page-data';
import type { PageData } from '@app/shared-contracts/page-data';
import { useEffect, useSyncExternalStore } from 'react';
/** One company-wide dataset: read synchronously, loaded on a cold mount. */
export const useCompanyData = <A, E>(
  store: Pick<PageData<string, A, E>, 'ensure' | 'snapshot' | 'subscribe'>,
  legalEntityId: string,
) => {
  const snapshot = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot(legalEntityId),
    () => pageDataPending,
  );
  useEffect(() => store.ensure(legalEntityId), [store, legalEntityId]);
  return snapshot;
};
