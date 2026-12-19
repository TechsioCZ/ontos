import type { ActionServiceFactory, OutboxWorkerHandlerContext } from '@app/core-runtime';
import { Context, Data, Option } from 'effect';

/*
 * For whom an owner is asked (#1722). The revision builder asks for the delivery it is working on, whose originating
 * Action the Shell checks before it delegates; an operator Action asks for the person who runs it, whose own permission
 * the owner checks. Without either, no owner is asked and nothing is verified.
 */

export type OwnerReadRequester = Parameters<ActionServiceFactory<object>>[1];

export type OwnerReadCaller = Data.TaggedEnum<{
  Delivery: { readonly context: OutboxWorkerHandlerContext };
  Requester: { readonly scope: OwnerReadRequester };
}>;

/** Whether the owner is asked for a claimed delivery, not for a person. */
export const isDelivery = Data.taggedEnum<OwnerReadCaller>().$is('Delivery');

export const OwnerReadAuthority = Context.Reference<Option.Option<OwnerReadCaller>>(
  '@app/channel-publication/owners/authority/OwnerReadAuthority',
  { defaultValue: () => Option.none() },
);
