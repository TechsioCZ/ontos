import {
  counterpartyAccessActionClient,
  counterpartyAccessReadClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerCreated, answerRemoved, repeatOrForwardChange, storefrontLocation } from './change-semantics.ts';
import { grantAccessPayload, revokeAccessPayload } from './counterparty-access-payloads.ts';
import type { GrantChange } from './counterparty-access-payloads.ts';
import {
  callCustomerOwner,
  customerAction,
  refuseOwnerFailure,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
import { counterpartyRef, ownerPermissionScope, projectAccessGrant } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyAccessChangeChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-access-change',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * The access changes of a Counterparty Access Administrator (#1423, #328). Each is one owner Action sent as the
 * signed-in customer with the storefront's own idempotency key, after Customer Context answered that it holds no record
 * of it under that key (`repeatOrForwardChange`). The owner decides whether the customer may administer that
 * Counterparty and scope, which permissions are delegable and who is eligible; the edge only builds references.
 */
type OwnerActions = Effect.Success<ReturnType<typeof counterpartyAccessActionClient>>;

const ownerAction =
  <Answer, Failure, Requirements>(
    channel: StorefrontChangeChannelContext,
    send: (actions: OwnerActions) => Effect.Effect<Answer, Failure, Requirements>,
  ) =>
  (owner: RetailCustomerClientRequest) =>
    counterpartyAccessActionClient(owner, channel.change.idempotencyKey).pipe(Effect.flatMap(send));

export const answerGrant = Effect.fn('CounterpartyAccessChangeIngress.grant')(function* grantAccess(
  change: GrantChange,
  channel: StorefrontChangeChannelContext,
) {
  const payload = grantAccessPayload(change, channel);
  const { value } = yield* repeatOrForwardChange(channel, {
    lookup: { action: 'grant-counterparty-commerce-access', payload },
    send: ownerAction(channel, (actions) => actions.grantCounterpartyCommerceAccessAction.execute({ payload })),
  });
  const grant = projectAccessGrant(value.grant);
  const location = storefrontLocation('counterparty-access-change.revoke', {
    counterpartyId: change.params.counterpartyId,
    grantId: grant.grantId,
  });
  return answerCreated({ grant, outcome: value.outcome }, { location });
});

/**
 * The named grant as Customer Context lists it in this storefront, asked as the customer: a revocation states the grant
 * exactly as its owner recorded it. A grant the list does not name is not found here.
 */
const listedGrant = Effect.fn('CounterpartyAccessChangeIngress.listedGrant')(function* listedGrant(
  { counterpartyId, grantId }: { readonly counterpartyId: string; readonly grantId: string },
  channel: StorefrontChangeChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  const payload = {
    counterpartyRef: counterpartyRef(channel, counterpartyId),
    scope: ownerPermissionScope(channel, 'STOREFRONT'),
  };
  const { grants } = yield* callCustomerOwner(
    channel,
    counterpartyAccessReadClient(owner).pipe(
      Effect.flatMap((client) => client.counterpartyCommerceAccessList.execute({ payload })),
    ),
  );
  const grant = grants.find(({ grantRef }) => grantRef.resourceId === grantId);
  return grant === undefined ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' }) : projectAccessGrant(grant);
});

/**
 * The owner's revocation outcomes, as the storefront meets them: a revoked grant, also one revoked before, is `204`.
 * The last access administrator is protected, which the customer may not change: ACTION_PERMISSION_DENIED. A grant
 * that is not the one the edge stated from the owner's own list is not found here: CUSTOMER_DATA_NOT_FOUND.
 */
const revocationRefusals = {
  LAST_ADMIN_PROTECTED: { code: 'ACTION_PERMISSION_DENIED' },
  SCOPE_MISMATCH: { code: 'CUSTOMER_DATA_NOT_FOUND' },
} as const;

export const answerRevoke = Effect.fn('CounterpartyAccessChangeIngress.revoke')(function* revokeAccess(
  { params }: { readonly params: { readonly counterpartyId: string; readonly grantId: string } },
  channel: StorefrontChangeChannelContext,
) {
  const grant = yield* listedGrant(params, channel);
  const payload = revokeAccessPayload(params.counterpartyId, grant, channel);
  const { value } = yield* repeatOrForwardChange(channel, {
    lookup: { action: 'revoke-counterparty-commerce-access', payload },
    send: ownerAction(channel, (actions) => actions.revokeCounterpartyCommerceAccessAction.execute({ payload })),
  });
  if (value.outcome === 'LAST_ADMIN_PROTECTED' || value.outcome === 'SCOPE_MISMATCH') {
    return yield* refuseOwnerFailure(channel, revocationRefusals[value.outcome]);
  }
  return yield* answerRemoved;
});

export const counterpartyAccessChangeChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-access-change',
  (handlers) =>
    handlers
      .handle(
        'grant',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-access-change.grant' }, answerGrant),
      )
      .handle(
        'revoke',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-access-change.revoke' }, answerRevoke),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyAccessChangeChannelEntrypoint)));
