import {
  CUSTOMER_CHANGE_COMMIT_PATH,
  customerChangeCommitEndpoint,
} from '@app/commerce-customer-context-contracts/customer-change-commits';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';

/** Reads only the commit state of the customer's own change through Core; never dispatches an Action. */
export const CustomerChangeCommitApi = HttpApi.make('CustomerChangeCommitApi').add(
  HttpApiGroup.make('customerChangeCommit').add(
    HttpApiEndpoint.post('resolve', CUSTOMER_CHANGE_COMMIT_PATH, customerChangeCommitEndpoint),
  ),
);
