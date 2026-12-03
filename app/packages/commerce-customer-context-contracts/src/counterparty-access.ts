/**
 * The consumer view of the Counterparty Commerce Access owner (#328): the grants of one Counterparty in a Storefront
 * scope and the grant and revoke Actions a channel forwards. Grant authors, reasons and audit facts stay with the
 * owner. The owner asserts that its own schemas conform to these.
 */
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  CounterpartyPermissionCodeViewSchema,
  CounterpartyViewRefSchema,
  resourceId,
  tenantId,
} from './counterparty-refs.ts';
import { ownerActionProblems, ownerReadProblems, ownerRetryAfter } from './owner-problems.ts';

const principalId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PrincipalId')));
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

export const CounterpartyPermissionScopeViewSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('counterparty') }),
  Schema.Struct({
    kind: Schema.Literal('storefront'),
    storefrontKey: Schema.toEncoded(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(Schema.brand('StorefrontKey')),
    ),
  }),
]);
export type CounterpartyPermissionScopeView = typeof CounterpartyPermissionScopeViewSchema.Type;

export const CounterpartyAccessGrantViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.counterparty-commerce-access-grant'),
  tenantId,
});

export const CounterpartyAccessGrantViewSchema = Schema.Struct({
  grantRef: Schema.Struct({ resourceId }),
  permission: CounterpartyPermissionCodeViewSchema,
  recipient: Schema.Struct({ principalId }),
  scope: CounterpartyPermissionScopeViewSchema,
  state: Schema.Literals(['ACTIVE', 'REVOKED']),
});
export type CounterpartyAccessGrantView = typeof CounterpartyAccessGrantViewSchema.Type;

export const CounterpartyAccessListViewRequestSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  scope: CounterpartyPermissionScopeViewSchema,
});
export const CounterpartyAccessListViewSchema = Schema.Struct({
  grants: Schema.Array(CounterpartyAccessGrantViewSchema),
});

const accessChange = {
  counterpartyRef: CounterpartyViewRefSchema,
  permission: CounterpartyPermissionCodeViewSchema,
  reason,
  recipient: Schema.Struct({ principalId, tenantId }),
  scope: CounterpartyPermissionScopeViewSchema,
};
export const GrantCounterpartyAccessViewRequestSchema = Schema.Struct(accessChange);
export const RevokeCounterpartyAccessViewRequestSchema = Schema.Struct({
  ...accessChange,
  grantRef: CounterpartyAccessGrantViewRefSchema,
});

export const GrantCounterpartyAccessViewSchema = Schema.Struct({
  grant: CounterpartyAccessGrantViewSchema,
  outcome: Schema.Literals(['APPLIED', 'ALREADY_ACTIVE', 'CONFLICT']),
});
export const RevokeCounterpartyAccessViewSchema = Schema.Struct({
  grant: CounterpartyAccessGrantViewSchema,
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED', 'LAST_ADMIN_PROTECTED', 'SCOPE_MISMATCH']),
});

/**
 * The access Actions declare a rate-limit problem beyond the problems of every generated Action endpoint; like an
 * outage, it may state the delay after which the Action can be sent again.
 */
const accessActionProblems = <const Prefix extends string>(prefix: Prefix) =>
  [
    ...ownerActionProblems(prefix),
    makeProblemDetailsSchema(`${prefix}ActionRateLimitedProblem`, 429, { code: Schema.String, ...ownerRetryAfter }),
  ] as const;

export const CounterpartyAccessReadApi = HttpApi.make('CounterpartyAccessReadApi').add(
  HttpApiGroup.make('counterpartyCommerceAccessList').add(
    HttpApiEndpoint.post('execute', '/reads/counterparty-commerce-access-list', {
      error: ownerReadProblems('CounterpartyCommerceAccessList'),
      payload: CounterpartyAccessListViewRequestSchema,
      success: CounterpartyAccessListViewSchema,
    }),
  ),
);

export const CounterpartyAccessActionViewApi = HttpApi.make('CounterpartyAccessActionViewApi')
  .add(
    HttpApiGroup.make('grantCounterpartyCommerceAccessAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/grant-counterparty-commerce-access', {
        error: accessActionProblems('GrantCounterpartyCommerceAccess'),
        payload: GrantCounterpartyAccessViewRequestSchema,
        success: GrantCounterpartyAccessViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('revokeCounterpartyCommerceAccessAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/revoke-counterparty-commerce-access', {
        error: accessActionProblems('RevokeCounterpartyCommerceAccess'),
        payload: RevokeCounterpartyAccessViewRequestSchema,
        success: RevokeCounterpartyAccessViewSchema,
      }),
    ),
  );
