/**
 * What the Cart handoff Reads share (E29 #1992, #1993, #1995, #1996): the customer's own first hop, the handoff service
 * over the Core's read transaction, and the one way a refused or unreadable handoff is reported. A customer is told
 * nothing that distinguishes a Cart that is not theirs from one that does not exist.
 */
import { ReadHandlerNotFound, ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { Effect } from 'effect';
import { cartRestoreService } from '../services/cart-restore.service.ts';
import { cartHandoffService } from '../services/cart-handoff.service.ts';
import type { CartHandoffRequest } from '../services/cart-handoff.service.ts';
import { cartCustomerChangeService, liveCartOwnerPorts } from '../services/cart-customer-change.service.ts';

export const readFailureOf = (failure: CartChangeRejected) => {
  if (failure.code === 'cart_authority_denied') {
    return new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'The Cart is not available to this caller',
    });
  }
  return failure.code === 'cart_not_found'
    ? new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'The Cart is unavailable' })
    : new ReadHandlerUnavailable({
        code: 'read_handler_unavailable',
        reason: 'The Cart could not be read or its authority verified',
      });
};

/** The handoff service of one read, bound to the composition revision the Core admitted the read under. */
export const cartHandoffReadService = (
  transaction: Parameters<typeof cartCustomerChangeService>[0],
  scope: Parameters<typeof cartCustomerChangeService>[1],
  compositionRevision: string | undefined,
) =>
  cartCustomerChangeService(transaction, scope).pipe(
    Effect.flatMap((change) =>
      cartHandoffService({ portsFor: liveCartOwnerPorts, read: change.read, scope, transaction }),
    ),
    Effect.map((handoff) => ({
      handoff,
      requestOf: (input: Omit<CartHandoffRequest, 'compositionRevision'>): CartHandoffRequest => ({
        ...input,
        compositionRevision: compositionRevision ?? '',
      }),
    })),
  );

/** The restoration service of one read, bound to the composition revision the Core admitted the read under. */
export const cartRestoreReadService = (
  transaction: Parameters<typeof cartCustomerChangeService>[0],
  scope: Parameters<typeof cartCustomerChangeService>[1],
  compositionRevision: string | undefined,
) =>
  cartCustomerChangeService(transaction, scope).pipe(
    Effect.flatMap((change) => cartRestoreService({ read: change.read, scope, transaction })),
    Effect.map((restoration) => ({
      restore: (input: Omit<Parameters<typeof restoration.restore>[0], 'compositionRevision'>) =>
        restoration.restore({ ...input, compositionRevision: compositionRevision ?? '' }),
    })),
  );
