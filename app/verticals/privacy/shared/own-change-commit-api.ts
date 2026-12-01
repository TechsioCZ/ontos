import { OWN_CHANGE_COMMIT_PATH, ownChangeCommitEndpoint } from '@app/privacy-contracts/own-consent';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';

/** Reads only the commit state of the customer's own change through Core; never dispatches an Action. */
export const OwnChangeCommitApi = HttpApi.make('OwnChangeCommitApi').add(
  HttpApiGroup.make('ownChangeCommit').add(
    HttpApiEndpoint.post('resolve', OWN_CHANGE_COMMIT_PATH, ownChangeCommitEndpoint),
  ),
);
