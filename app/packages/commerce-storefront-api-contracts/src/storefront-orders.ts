/**
 * Demo divergence (demo/sales-crm only): a demo storefront's (AKROS, N1) order, placed by Merchandise. Merchandise
 * exists only on demo, so main's Storefront API cannot name it. The storefront sends the order as Merchandise states it
 * (`@app/merchandise-storefront-contracts/storefront-order`): a guest order names no customer; an order that names a
 * customer account (and its Party) is placed only for the account the presented portal session proves.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  StorefrontFeedRunRequestSchema,
  StorefrontFeedRunResultSchema,
} from '@app/merchandise-storefront-contracts/feed-settings';
import {
  SaveCustomerCartsPayloadSchema,
  PlaceStorefrontOrderPayloadSchema,
  StorefrontOrderResultSchema,
  StorefrontWithdrawalRequestSchema,
  StorefrontWithdrawalResultSchema,
} from '@app/merchandise-storefront-contracts/storefront-order';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { edgeTest, publicAction } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { PORTAL_CUSTOMER_ACCOUNT, V1MarketSchema } from './storefront-merchandise.ts';

/** Merchandise's storefront order Action. */
export const PLACE_STOREFRONT_ORDER = 'demo.merchandise.place-storefront-order';

const PERMISSION_RELAY = 'the commerce.storefront-client workload relayed by this edge (accessActor)';
const TEST_FILE = 'storefront-orders';

const placeCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_INVALID',
  'CUSTOMER_SESSION_REQUIRED',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

export const V1OrderResultSchema = Schema.Struct({
  ...StorefrontOrderResultSchema.fields,
  market: Schema.optionalKey(V1MarketSchema),
});

const placeFacts = publicAction({
  audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
  errorCodes: placeCodes,
  negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04', 'RD-08')],
  ownerOperations: [PORTAL_CUSTOMER_ACCOUNT, PLACE_STOREFRONT_ORDER],
  permission: `${PLACE_STOREFRONT_ORDER}; ${PERMISSION_RELAY}`,
  positive: [edgeTest(TEST_FILE, 'ACT-01')],
  purpose:
    'Places a storefront order with Merchandise once under the Idempotency-Key and answers its result: placed, replayed, rejected with the issues the customer must see (changed prices, stock, market) or valid on a dry run. The same route records a confirmed hosted payment outcome for an online gateway order (`PAYMENT_RECORDED`); no card data crosses this boundary; a verified late AKROS card receipt after cancellation or handoff goes to accounting without changing the sale. For an open AKROS order after a registered failed or cancelled Comgate attempt, `ChangeStorefrontPayment` quotes eligible alternatives (`VALID`) or rechecks and applies the shopper’s confirmed method, fee and total (`PAYMENT_RECORDED`). Only the original guest proof or the proven customer account in the same market is accepted. It opens an online payment of a placed order again (`StartStorefrontPayment`, outcome `PAYMENT_STARTED`, nothing written) only for its own shopper: the guest naming the order’s secret `clientRequestId`, or the customer whose `customerAccountId` the portal session proves; another shopper’s order is `NOT_FOUND`, a cancelled one `ORDER_NOT_PAYABLE` and a paid one `ORDER_ALREADY_PAID`. It also settles a submission whose answer the storefront lost (`AbandonStorefrontSubmission`): Merchandise answers the order placed for that `clientRequestId` (`REPLAYED`, a customer’s order only for that customer’s session) or records the id as abandoned (`ABANDONED`), after which a late placement of that id is refused, so no lost answer ever becomes a second order. Merchandise re-validates every price the customer saw. A guest order names no customer; an order naming `customerAccountId` or `partyId` needs the shopper’s portal session in `Ontos-Customer-Session` (`CUSTOMER_SESSION_REQUIRED` without one) and must name exactly the account (and its Party) the Commerce Portal realm admits for it, otherwise `CUSTOMER_SESSION_INVALID` and nothing is placed. An order Merchandise parks for approval is `ACTION_APPROVAL_REQUIRED`: nothing is placed yet.',
});

const storefrontOrdersEndpoints = [
  HttpApiEndpoint.post('save-carts', '/storefront/v1/merchandise/customer-carts', {
    error: storefrontProblemSchemas,
    payload: SaveCustomerCartsPayloadSchema,
    success: Schema.Struct({ revision: Schema.Int }),
  }),
  HttpApiEndpoint.post('record-feed-run', '/storefront/v1/merchandise/feed-runs', {
    error: storefrontProblemSchemas,
    payload: StorefrontFeedRunRequestSchema,
    success: StorefrontFeedRunResultSchema,
  }),
  HttpApiEndpoint.post('place', '/storefront/v1/orders', {
    error: storefrontProblemSchemas,
    payload: PlaceStorefrontOrderPayloadSchema,
    success: V1OrderResultSchema,
  }),
  HttpApiEndpoint.post('place-currency', '/storefront/v1/currency-aware/orders', {
    error: storefrontProblemSchemas,
    payload: PlaceStorefrontOrderPayloadSchema,
    success: StorefrontOrderResultSchema,
  }),
  HttpApiEndpoint.post('withdraw', '/storefront/v1/withdrawals', {
    error: storefrontProblemSchemas,
    payload: StorefrontWithdrawalRequestSchema,
    success: StorefrontWithdrawalResultSchema,
  }),
] as const;

export const StorefrontOrdersChannelApi = HttpApi.make('StorefrontOrdersChannelApi').add(
  HttpApiGroup.make('storefront-orders')
    .add(...storefrontOrdersEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(storefrontOrdersEndpoints, {
        place: placeFacts,
        'place-currency': placeFacts,
        'record-feed-run': publicAction({
          audience: { actors: ['guest'], channels: ['B2C'] },
          errorCodes: placeCodes.filter((code) => !code.startsWith('CUSTOMER_SESSION_')),
          negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04', 'RD-08')],
          ownerOperations: [PLACE_STOREFRONT_ORDER],
          permission: `${PLACE_STOREFRONT_ORDER}; ${PERMISSION_RELAY}`,
          positive: [edgeTest(TEST_FILE, 'ACT-11')],
          purpose:
            'Records the last build of one product feed of the calling storefront in one market, for its administration: when it started and finished, its result, the numbers of products, offers, exclusions and problems, and up to 100 of the problems with their product and reason. The storefront is the authenticated one, never one the request names. A run that started before the recorded one changes nothing.',
        }),
        'save-carts': publicAction({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: placeCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04')],
          ownerOperations: [PORTAL_CUSTOMER_ACCOUNT, PLACE_STOREFRONT_ORDER],
          permission: `${PLACE_STOREFRONT_ORDER}; ${PERMISSION_RELAY}`,
          positive: [edgeTest(TEST_FILE, 'ACT-10')],
          purpose:
            'Replaces the signed-in customer’s own market cart collection at the revision read, atomically. Stale revisions are refused. Prices are display snapshots, not order authority.',
        }),
        withdraw: publicAction({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: placeCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04', 'RD-08')],
          ownerOperations: [PLACE_STOREFRONT_ORDER],
          permission: `${PLACE_STOREFRONT_ORDER}; ${PERMISSION_RELAY}`,
          positive: [edgeTest(TEST_FILE, 'ACT-01')],
          purpose:
            'Records a guest’s withdrawal from a consumer contract once under the Idempotency-Key and answers its receipt: recorded, replayed, or not verified. Merchandise verifies the order exists in the storefront’s company and belongs to the entered e-mail, evaluates the statutory 14-day period and legal exceptions, stores the exact declaration, date and time linked to the order, and queues the confirmation e-mail. A mismatch answers the same empty result and exposes no foreign order data; a repeated declaration returns the stored record without another record or e-mail. No order is cancelled or refunded automatically.',
        }),
      }),
    ),
);
