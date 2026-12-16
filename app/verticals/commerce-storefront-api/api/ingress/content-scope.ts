/**
 * The scope of one Content read (ADR-0037 amendment, #2231). The request states a kind only; the Channel is the request's
 * verified `Ontos-Channel` and the Storefront the application of the verified token, so nothing the client sends reaches
 * Content's context. The delegation follows from the kind: Content refuses the Tenant context to a company-bearing
 * assertion and every other context to a Tenant-only one (CONTENT_HANDOFF.md).
 */
import type {
  StorefrontChannelRequestContext,
  StorefrontDelegationScope,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';
import { Match } from 'effect';

/** The context Content is asked for: absent members are the Tenant's, a Channel's or a Storefront's own target. */
export interface ContentContext {
  readonly channel?: StorefrontChannelRequestContext['channel'];
  readonly storefrontAppId?: string;
}

export interface ContentTarget {
  readonly context: ContentContext;
  readonly delegation: StorefrontDelegationScope;
  readonly scope: StorefrontContentScope;
}

/** An absent `contentScope` is the Tenant's, exactly as before it existed. */
export const contentTargetOf = (
  channel: StorefrontChannelRequestContext,
  scope: StorefrontContentScope = 'TENANT',
): ContentTarget =>
  Match.value(scope).pipe(
    Match.when('TENANT', (kind): ContentTarget => ({ context: {}, delegation: 'tenant', scope: kind })),
    Match.when('CHANNEL', (kind): ContentTarget => ({
      context: { channel: channel.channel },
      delegation: 'subject',
      scope: kind,
    })),
    Match.when('STOREFRONT', (kind): ContentTarget => ({
      context: { channel: channel.channel, storefrontAppId: channel.storefrontAppId },
      delegation: 'subject',
      scope: kind,
    })),
    Match.exhaustive,
  );

export const contentCredential = (channel: StorefrontChannelRequestContext, target: ContentTarget) =>
  channel.delegate('content', target.delegation);
