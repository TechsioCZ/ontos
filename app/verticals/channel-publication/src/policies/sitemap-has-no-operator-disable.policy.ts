import { Effect } from 'effect';
import { defineMicroverticalPolicy, denyPolicy } from '@app/core-runtime';

import type { PublicationOutput } from '../domain/outputs.ts';

/*
 * A sitemap is a standard capability with no operator disable (#1724, #1743). The policy sees the declared output; the
 * Action compares it with the stored one inside its transaction, so declaring a feed does not reach a sitemap.
 */
export const sitemapHasNoOperatorDisablePolicy = defineMicroverticalPolicy<
  { readonly output: PublicationOutput },
  'commerce.channel-publication'
>({
  evaluate: ({ payload }) =>
    payload.output === 'SITEMAP'
      ? Effect.fail(denyPolicy('sitemap_has_no_operator_disable', 'A sitemap has no operator disable'))
      : Effect.void,
  owningModuleKey: 'commerce.channel-publication',
  policyKey: 'commerce.channel-publication.sitemap-has-no-operator-disable.v1',
});
