import { Effect } from 'effect';
import { defineMicroverticalPolicy, denyPolicy } from '@app/core-runtime';

import type { PublicationOutput } from '../domain/outputs.ts';

/*
 * Core asks a policy before the Action's transaction, with the request and no persistence. This one refuses what no
 * claim could ever satisfy: a sitemap has no recipient registration and no operator activation. Whether the named feed
 * really holds its registration is read by the Action inside its transaction and required by the database.
 */
export const registrationHeldPolicy = defineMicroverticalPolicy<
  { readonly output: PublicationOutput },
  'commerce.channel-publication'
>({
  evaluate: ({ payload }) =>
    payload.output === 'SITEMAP'
      ? Effect.fail(
          denyPolicy('registration_not_held', 'Only a feed can hold a recipient registration and be activated'),
        )
      : Effect.void,
  owningModuleKey: 'commerce.channel-publication',
  policyKey: 'commerce.channel-publication.registration-held.v1',
});
