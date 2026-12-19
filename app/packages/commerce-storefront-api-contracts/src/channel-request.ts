import type { GatewayOperation } from '@app/shared-contracts';
import { Context, Schema } from 'effect';
import type { Effect, Redacted } from 'effect';

import type { StorefrontProblem, StorefrontProblemCause } from './problems.ts';
import type { StorefrontChangeMethod, StorefrontChannel, StorefrontRevision } from './request-headers.ts';

/**
 * The methods whose request body a route reads. A DELETE names everything it removes in its path and headers, so its
 * body is never read; the server drops it unread like that of a read.
 */
export const storefrontBodyMethods = ['PATCH', 'POST', 'PUT'] as const satisfies readonly StorefrontChangeMethod[];
export type StorefrontBodyMethod = (typeof storefrontBodyMethods)[number];

export const StorefrontBodyMethodSchema = Schema.Literals(storefrontBodyMethods);

/** Whether a request of this method keeps its body for the route. */
export const storefrontMethodCarriesBody = Schema.is(StorefrontBodyMethodSchema);

/** One single-use delegated credential for one owner call, with the owner's admitted base URL. */
export interface StorefrontOwnerDelegation {
  readonly apiBaseUrl: URL;
  readonly authorization: Redacted.Redacted;
  readonly compositionRevision: string;
}

/**
 * The scope of the storefront workload's credential: `subject` keeps the token's Selling Legal Entity and Storefront;
 * `tenant` is only for an owner operation that forbids a Legal Entity, and drops both.
 */
export const StorefrontDelegationScopeSchema = Schema.Literals(['subject', 'tenant']);
export type StorefrontDelegationScope = typeof StorefrontDelegationScopeSchema.Type;

/**
 * The proven customer of one request: a fresh single-use credential of that customer per owner call. With `operation`,
 * the credential is good for that one owner operation only, and Shell issues it without the company selector (ADR-0035
 * amendment of 8 December 2026).
 */
export interface StorefrontCustomerAccess {
  readonly delegate: (
    audience: string,
    operation?: GatewayOperation,
  ) => Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>;
}

/** A change of the customer or of a visitor, forwarded once with the storefront's own idempotency key. */
export interface StorefrontCustomerChange {
  /** The owner revision the storefront stated in `If-Match`; absent when it sent none. */
  readonly expectedRevision?: StorefrontRevision;
  /** Marks the moment after which an elapsed deadline no longer proves that nothing was committed. */
  readonly forwarding: Effect.Effect<void>;
  readonly idempotencyKey: string;
}

/** The verified facts of one admitted channel request. Nothing here comes from the request body or query. */
export class StorefrontChannelRequest extends Context.Service<
  StorefrontChannelRequest,
  {
    /** Present only for an admitted change: a customer's, or a visitor's made with the storefront's credential. */
    readonly change?: StorefrontCustomerChange;
    readonly channel: StorefrontChannel;
    readonly correlationId: string;
    /** Present only after session verification on a customer route or an explicit Retail Product listing. */
    readonly customer?: StorefrontCustomerAccess;
    /** A fresh credential for the storefront workload at one owner; refused as a public problem. */
    readonly delegate: (
      audience: string,
      legalEntityScope?: StorefrontDelegationScope,
    ) => Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>;
    /** The Guest session a visitor presented to a route that reads it; the owner verifies it. */
    readonly guestSessionRef?: string;
    /** The declared public answer of a refusal. */
    readonly refuse: (cause: StorefrontProblemCause) => Effect.Effect<never, StorefrontProblem>;
    readonly sellingLegalEntityId: string;
    /** When the edge received the request; the route's deadline counts from about here. */
    readonly startedAtMillis: number;
    readonly storefrontAppId: string;
    /** The Registry's identity of the application, as this request's admission read it. */
    readonly storefrontApplicationId?: string | undefined;
    readonly tenantId: string;
  }
>()('@app/commerce-storefront-api-contracts/channel-request/StorefrontChannelRequest') {}

export type StorefrontChannelRequestContext = typeof StorefrontChannelRequest.Service;
export type StorefrontCustomerChannelContext = StorefrontChannelRequestContext & {
  readonly customer: StorefrontCustomerAccess;
};
export type StorefrontChangeChannelContext = StorefrontCustomerChannelContext & {
  readonly change: StorefrontCustomerChange;
};
/** An admitted change of a visitor: the storefront's own credential, no customer session. */
export type StorefrontPublicChangeChannelContext = StorefrontChannelRequestContext & {
  readonly change: StorefrontCustomerChange;
};
