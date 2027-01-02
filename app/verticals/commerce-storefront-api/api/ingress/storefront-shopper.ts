import { shopperClientHeadersOf } from '@app/commerce-customer-context-contracts/portal-session';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Match, Option, Redacted, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';

import { callStorefrontOwner } from './channel-gateway.ts';
import { portalCredential } from './customer-session.ts';
import { beginOwnerWork } from './overlapped-owner-work.ts';
import { ownerJson } from './owner-json.ts';
import type { OwnerJsonFailure } from './owner-json.ts';

/*
 * Demo divergence (demo/sales-crm only): the customer account a demo storefront's shopper is signed in as, for the demo
 * routes that act for a customer the storefront names (Merchandise orders). The portal realm answers it for the
 * presented portal session; the storefront's own word about the customer is never taken.
 */

const PORTAL_REALM = 'commerce-customer-context';
const CUSTOMER_ACCOUNT_PATH = '/api/portal-auth/customer-account';

const sessionRequired = { code: 'CUSTOMER_SESSION_REQUIRED' } as const;
const sessionInvalid = { code: 'CUSTOMER_SESSION_INVALID' } as const;
const unavailable = { code: 'AUTHORIZATION_UNAVAILABLE' } as const;

const ShopperAccountAnswerSchema = Schema.Struct({
  account: Schema.Struct({
    company: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({
          partyId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('PartyId')),
          state: Schema.Literal('ACTIVE'),
        }),
        Schema.Struct({ state: Schema.Literal('UNAVAILABLE') }),
      ]),
    ),
    id: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('CustomerAccountId')),
    partyId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('PartyId')),
  }),
  /** The staff member acting as this customer, when one does; the realm's word, never the storefront's. */
  impersonation: Schema.optionalKey(
    Schema.Struct({
      staffName: Schema.String,
      staffPrincipalId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ActingStaffPrincipalId')),
      testOrders: Schema.Boolean,
    }),
  ),
  state: Schema.Literal('authenticated'),
});

/** The account the portal realm admits for the presented session: its id, its Party and the company it buys for. */
export type ShopperAccount = (typeof ShopperAccountAnswerSchema.Type)['account'];

const isStaffRefusal = Schema.is(Schema.Struct({ code: Schema.Literal('staff_session_refused') }));

/** The realm's refusal of the session as the public problem; anything else leaves the account unproven. */
const accountRefusal = <Failure extends { readonly _tag: string }>(failure: Failure): StorefrontProblemCause =>
  Match.value<{ readonly _tag: string }>(failure).pipe(
    Match.tag('OwnerJsonFailure', (owner: OwnerJsonFailure) => {
      // The session stands; only this operation is not for a staff member acting as the customer.
      if (isStaffRefusal(owner.problem)) {
        return { code: 'ACTION_PERMISSION_DENIED' } as const;
      }
      return owner.kind === 'invalid' || owner.status === 401 || owner.status === 403 ? sessionInvalid : unavailable;
    }),
    Match.orElse(() => unavailable),
  );

/**
 * The shopper's customer account: the portal realm's account for the session the storefront presents in
 * `Ontos-Customer-Session`, with only its portal cookies and the origin the boundary admitted. Refused without a
 * session (`CUSTOMER_SESSION_REQUIRED`) and for one the realm does not admit (`CUSTOMER_SESSION_INVALID`).
 *
 * `delegateNext` is the credential of `nextOwner`, which the route asks for this account: Shell issues it while the
 * realm proves the account, and it is taken once, so the owner is still called only after the proof.
 *
 * `operation` names what the route is about to read or change: the realm admits and records it for a staff member acting
 * as the customer, and refuses one that only the customer may do.
 */
export const shopperAccount = Effect.fn('StorefrontShopper.account')(function* shopperAccount(
  channel: Pick<StorefrontChannelRequestContext, 'correlationId' | 'delegate' | 'refuse'>,
  request: Pick<HttpServerRequest.HttpServerRequest, 'headers'>,
  nextOwner: string,
  operation: string,
) {
  const presented = request.headers['ontos-customer-session'];
  const cookie = presented === undefined ? Option.none() : portalCredential(Redacted.make(presented));
  if (Option.isNone(cookie)) {
    return yield* channel.refuse(presented === undefined ? sessionRequired : sessionInvalid);
  }
  const next = yield* beginOwnerWork(channel.delegate(nextOwner));
  const answer = yield* callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: ShopperAccountAnswerSchema,
      method: 'GET',
      owner: PORTAL_REALM,
      path: CUSTOMER_ACCOUNT_PATH,
      shopper: {
        client: shopperClientHeadersOf(request.headers),
        cookie: cookie.value,
        operation,
        origin: request.headers['origin'],
      },
    }),
    accountRefusal,
  );
  return { account: answer.account, delegateNext: () => next.answer, impersonation: answer.impersonation };
});
