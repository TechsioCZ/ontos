import type { ContentScope } from '@app/content-contracts/scope';
import { Match } from 'effect';

const channelOf = (scope: ContentScope): string => (scope.kind === 'TENANT' ? '' : scope.channel);
const storefrontOf = (scope: ContentScope): string => (scope.kind === 'STOREFRONT' ? scope.storefrontAppId : '');

export const isSameScope = (left: ContentScope, right: ContentScope): boolean =>
  left.kind === right.kind && channelOf(left) === channelOf(right) && storefrontOf(left) === storefrontOf(right);

/**
 * Whether a variant written for one scope may be placed into or selected for another. It permits a Tenant's explicit
 * choice and never makes one: coverage decides nothing about what is read.
 */
export const scopeCovers = (variantScope: ContentScope, target: ContentScope): boolean =>
  Match.value(variantScope).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANNEL: ({ channel }) => target.kind !== 'TENANT' && target.channel === channel,
      STOREFRONT: (scope) => isSameScope(scope, target),
      TENANT: () => true,
    }),
  );
