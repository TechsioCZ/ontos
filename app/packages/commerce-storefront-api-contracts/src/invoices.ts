import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { customerRead, edgeTest } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { IsoDateSchema } from './published-content/domain/text.ts';

/** The page size a storefront gets when it states no `limit`, and the most it may ask for. */
export const STOREFRONT_INVOICES_DEFAULT_LIMIT = 20;
const MAXIMUM_LIMIT = 100;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const limit = Schema.Int.check(Schema.isBetween({ maximum: MAXIMUM_LIMIT, minimum: 1 }));

const StorefrontInvoicesListQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ maximum: MAXIMUM_LIMIT, minimum: 1 })),
  ),
  offset: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ maximum: 1_000_000, minimum: 0 })),
  ),
});

/** One invoice the ERP issued for an Order of the signed-in customer, as the ERP stated it. */
export const StorefrontInvoiceSchema = Schema.Struct({
  /** An exact decimal; negative for a credit note. */
  amount: Schema.String,
  currencyCode: Schema.String,
  invoiceNumber: Schema.String,
  /** A calendar date, `YYYY-MM-DD`. */
  issuedAt: IsoDateSchema,
  orderNumber: Schema.String,
});

/** `count` is every invoice of the customer; `invoices` is the asked page, newest issue date first. */
export const StorefrontInvoicesListResponseSchema = Schema.Struct({
  count,
  invoices: Schema.Array(StorefrontInvoiceSchema),
  limit,
  offset: count,
});
export type StorefrontInvoicesListResponse = typeof StorefrontInvoicesListResponseSchema.Type;

const invoicesEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/me/invoices', {
    error: storefrontProblemSchemas,
    query: StorefrontInvoicesListQuerySchema,
    success: StorefrontInvoicesListResponseSchema,
  }),
] as const;

export const InvoicesChannelApi = HttpApi.make('InvoicesChannelApi').add(
  HttpApiGroup.make('invoices')
    .add(...invoicesEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(invoicesEndpoints, {
        list: customerRead({
          audience: { actors: ['retail', 'b2b'], channels: ['B2C', 'B2B'] },
          ownerIssues: [],
          ownerOperations: ['commerce.order.api.buyer-invoices'],
          permission:
            'As the customer: commerce.order.buyer-invoices.read (the Order buyer portal role). Commerce Order answers only invoices of Orders whose buyer is that customer’s Principal',
          positive: [edgeTest('account-invoices', 'RD-08')],
          profile: false,
          purpose:
            'The invoices of the Orders the signed-in customer placed in the Selling Legal Entity of the token, newest first. A Counterparty representative sees the Orders they placed themselves, not a colleague’s. One owner read per request.',
        }),
      }),
    ),
);
