import { executeBuyerInvoicesWithAuthorization } from '@app/commerce-order-contracts/buyer-invoices/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_INVOICES_DEFAULT_LIMIT } from '@app/commerce-storefront-api-contracts/invoices';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Redacted } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const invoicesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.invoices',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

interface PageRequest {
  readonly query: { readonly limit?: number; readonly offset?: number };
}

/*
 * One owner call as the proven customer. The request states only the page, so nothing of it can name another buyer:
 * Commerce Order answers for the Principal of the customer credential.
 */
const answerList = Effect.fn('InvoicesIngress.list')(function* listInvoices(
  { query }: PageRequest,
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* channel.customer.delegate('commerce-order');
  const page = yield* callCustomerOwner(
    channel,
    executeBuyerInvoicesWithAuthorization(
      { limit: query.limit ?? STOREFRONT_INVOICES_DEFAULT_LIMIT, offset: query.offset ?? 0 },
      Redacted.value(owner.authorization),
      channel.correlationId,
      { baseUrl: owner.apiBaseUrl, compositionRevision: owner.compositionRevision },
    ),
  );
  return {
    count: page.count,
    invoices: page.invoices.map(({ amount, currencyCode, invoiceNumber, issuedAt, orderNumber }) => ({
      amount,
      currencyCode,
      invoiceNumber,
      issuedAt,
      orderNumber,
    })),
    limit: page.limit,
    offset: page.offset,
  };
});

export const invoicesChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'invoices', (handlers) =>
  handlers.handle('list', customerRead({ channels: ['B2C', 'B2B'], routeKey: 'invoices.list' }, answerList)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(invoicesChannelEntrypoint)));
