import type { CartProtectedScope } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { Context, Effect } from 'effect';

import {
  unavailableCartPrivacyRetentionPorts,
  unavailableCartRecordMeasureExecutor,
} from '../services/cart-retention-sequence.ts';
import type { CartPrivacyRetentionPorts, CartRecordMeasureExecutor } from '../services/cart-retention-sequence.ts';
import { CartProtectedScopesUnavailable } from './cart-protected-scopes-unavailable.ts';

export interface CartPrivacyMeasureGatewayService {
  /** The Cart's own physical measure on its own records; the defaults touch nothing. */
  readonly measures: CartRecordMeasureExecutor;
  /** Privacy's `record-owner-execution-outcome`; unavailable until Privacy admits the Cart as an owner. */
  readonly privacy: Pick<CartPrivacyRetentionPorts, 'recordOutcome'>;
  /** The scopes of one Cart whose minimal content must stay (#1993), read under its Tenant and Legal Entity. */
  readonly protectedScopesOf: (input: {
    readonly cartId: string;
    readonly legalEntityId: string;
    readonly tenantId: string;
  }) => Effect.Effect<readonly CartProtectedScope[], CartProtectedScopesUnavailable>;
}

export class CartPrivacyMeasureGateway extends Context.Service<
  CartPrivacyMeasureGateway,
  CartPrivacyMeasureGatewayService
>()('@app/commerce-cart/workers/cart-privacy-measure-gateway/CartPrivacyMeasureGateway') {}

/** Nothing is wired: no scope can be read, executed or reported, so every measure ends as a retryable failure. */
export const unavailableCartPrivacyMeasureGateway: CartPrivacyMeasureGatewayService = {
  measures: unavailableCartRecordMeasureExecutor,
  privacy: { recordOutcome: unavailableCartPrivacyRetentionPorts.recordOutcome },
  protectedScopesOf: () => Effect.fail(new CartProtectedScopesUnavailable({ reason: 'No Cart database is wired' })),
};
