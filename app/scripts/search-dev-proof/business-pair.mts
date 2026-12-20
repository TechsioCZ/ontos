import { Option, Redacted, Schema } from 'effect';
import { StorefrontMeReadResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/me.ts';
import { StorefrontContextResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/context.ts';
import {
  GatewayContextV2ClaimsSchema,
  STOREFRONT_ACCESS_TOKEN_USE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import type { StorefrontClient } from './config.mts';
import type { Exchange } from './http.mts';

// Comparison only. The edge must authenticate this very token on context and both /me reads.
export const matchesBinding = (token: string, client: StorefrontClient, tenantId: string) => {
  const parts = token.split('.');
  const [, payload] = parts;
  if (parts.length !== 3 || payload === undefined || payload === '') {
    return false;
  }
  const claims = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayContextV2ClaimsSchema))(
    Buffer.from(payload, 'base64url').toString('utf-8'),
  );
  return Option.exists(
    claims,
    ({ principal, tokenUse }) =>
      tokenUse === STOREFRONT_ACCESS_TOKEN_USE &&
      principal.tenantId === tenantId &&
      principal.principalId === client.clientId &&
      principal.legalEntityId === client.sellingLegalEntityId &&
      principal.trustedStorefrontId === client.storefrontAppId &&
      principal.trustedStorefrontResourceId === client.storefrontApplicationId,
  );
};
export const matchesMarket = (
  answer: Exchange,
  client: Pick<StorefrontClient, 'marketId' | 'sellingLegalEntityId'>,
) => {
  const context = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontContextResponseSchema))(answer.body);
  return (
    answer.status === 200 &&
    Option.exists(
      context,
      ({ channel, market, status }) =>
        channel === 'B2B' &&
        status === 'RESOLVED' &&
        market?.selectionSource === 'EXPLICIT' &&
        market.marketId === client.marketId &&
        market.sellingLegalEntityId === client.sellingLegalEntityId,
    )
  );
};
const membership = (answer: Exchange, company: string) => {
  const me = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontMeReadResponseSchema), {
    onExcessProperty: 'error',
  })(answer.body);
  if (answer.status !== 200 || Option.isNone(me) || !('counterparties' in me.value)) {
    return null;
  }
  const [own, extra] = me.value.counterparties;
  return own?.counterpartyId === company &&
    !extra &&
    own.state === 'ACTIVE' &&
    !own.permissions.includes('counterparty.access.manage') &&
    own.permissions.includes('counterparty.profile.read')
    ? own.profileId.toLowerCase()
    : null;
};
interface BuyerRead {
  readonly answer: Exchange;
  readonly company: string;
  readonly email: string;
  readonly session: Redacted.Redacted;
  readonly subject: Redacted.Redacted;
}
export const isolatedPair = (a: BuyerRead, b: BuyerRead) => {
  const first = membership(a.answer, a.company);
  const second = membership(b.answer, b.company);
  return (
    first !== null &&
    second !== null &&
    first !== second &&
    Redacted.value(a.subject) !== Redacted.value(b.subject) &&
    a.company !== b.company &&
    a.email.trim().toLowerCase() !== b.email.trim().toLowerCase() &&
    Redacted.value(a.session) !== Redacted.value(b.session)
  );
};
