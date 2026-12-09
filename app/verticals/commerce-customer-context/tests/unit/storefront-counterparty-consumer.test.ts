import {
  CounterpartyAccessActionViewApi,
  CounterpartyAccessListViewRequestSchema,
  CounterpartyAccessReadApi,
  GrantCounterpartyAccessViewRequestSchema,
  RevokeCounterpartyAccessViewRequestSchema,
} from '@app/commerce-customer-context-contracts/counterparty-access';
import {
  CounterpartyProfileReadApi,
  CounterpartyProfileViewRequestSchema,
} from '@app/commerce-customer-context-contracts/counterparty-profile';
import { CounterpartyPermissionCodeViewSchema } from '@app/commerce-customer-context-contracts/counterparty-refs';
import {
  PortalCounterpartySubjectsReadApi,
  PortalCounterpartySubjectsViewRequestSchema,
  PortalCounterpartySubjectsViewSchema,
} from '@app/commerce-customer-context-contracts/portal-counterparty-subjects';
import {
  SavedAddressDetailViewRequestSchema,
  SavedAddressListViewRequestSchema,
} from '@app/commerce-customer-context-contracts/retail-address-book';
import {
  AddSavedAddressViewRequestSchema,
  ClearAddressDefaultViewRequestSchema,
} from '@app/commerce-customer-context-contracts/retail-address-changes';
import { Array as EffectArray, Effect, Order, Schema, SchemaAST, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { AddSavedAddressPayloadSchema } from '../../shared/actions/add-saved-address.ts';
import { ClearDefaultBillingAddressPayloadSchema } from '../../shared/actions/clear-default-billing-address.ts';
import { GrantCounterpartyCommerceAccessPayloadSchema } from '../../shared/actions/grant-counterparty-commerce-access.ts';
import { RevokeCounterpartyCommerceAccessPayloadSchema } from '../../shared/actions/revoke-counterparty-commerce-access.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import { CounterpartyCommerceAccessListRequestSchema } from '../../shared/apis/counterparty-commerce-access-list.ts';
import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';
import {
  PortalCounterpartySubjectsRequestSchema,
  PortalCounterpartySubjectsResponseSchema,
} from '../../shared/apis/portal-counterparty-subjects.ts';
import { SavedAddressDetailRequestSchema } from '../../shared/apis/saved-address-detail.ts';
import { SavedAddressListRequestSchema } from '../../shared/apis/saved-address-list.ts';
import { COUNTERPARTY_PERMISSION_CODES } from '../../shared/domain/permission-catalog.ts';

/*
 * The Storefront API edge calls this owner's Counterparty operations through consumer views kept in
 * `commerce-customer-context-contracts`. Each view must name the owner's own path, send only what the owner accepts and
 * declare every problem the owner can answer.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '66666666-6666-4666-8666-666666666666';
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'party.registry.counterparty',
  tenantId,
};
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
};
const profile = { counterpartyRef, kind: 'COUNTERPARTY', profileRef };
const savedAddressRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.customer-context.saved-address',
  tenantId,
};
const grantRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'commerce.customer-context.counterparty-commerce-access-grant',
  tenantId,
};
const scope = { kind: 'storefront', storefrontKey: '77777777-7777-4777-8777-777777777777' };
const reason = 'storefront-customer-request';
const accessChange = {
  counterpartyRef,
  permission: 'counterparty.purchase.submit',
  reason,
  recipient: { principalId, tenantId },
  scope,
};

/** A view request is exactly what the edge sends: the owner must accept it without any member of its own. */
const acceptedByOwner = <View, Owner>(
  view: Schema.ConstraintDecoder<View>,
  owner: Schema.ConstraintDecoder<Owner>,
  request: Schema.Json,
) =>
  Schema.decodeUnknownEffect(view)(request, { onExcessProperty: 'error' }).pipe(
    Effect.flatMap((sent) => Schema.decodeUnknownEffect(owner)(sent, { onExcessProperty: 'error' })),
  );

const viewGroups = {
  ...PortalCounterpartySubjectsReadApi.groups,
  ...CounterpartyProfileReadApi.groups,
  ...CounterpartyAccessReadApi.groups,
  ...CounterpartyAccessActionViewApi.groups,
};
const groupNames = Struct.keys(viewGroups);

const literalOf = (schema: Schema.Top, member: string): string => {
  const found = SchemaAST.isObjects(schema.ast)
    ? schema.ast.propertySignatures.find(({ name }) => name === member)?.type
    : undefined;
  return found !== undefined && SchemaAST.isLiteral(found) ? String(found.literal) : '';
};

/** Each declared problem as its tag and status, which is what a consumer decides by. */
const problemsOf = (errors: ReadonlySet<Schema.Top>): readonly string[] =>
  EffectArray.sort(
    [...errors].map((schema) => `${literalOf(schema, '_tag')}:${literalOf(schema, 'status')}`),
    Order.String,
  );

it('publishes every Counterparty view on the owner path and declares every problem the owner endpoint declares', () => {
  expect(groupNames).toHaveLength(5);
  for (const name of groupNames) {
    const view = viewGroups[name].endpoints.execute;
    const owner = commerceCustomerContextApi.groups[name].endpoints.execute;
    expect([view.method, view.path], name).toStrictEqual([owner.method, owner.path]);
    expect(problemsOf(owner.error).length, name).toBeGreaterThanOrEqual(8);
    expect(problemsOf(view.error), name).toStrictEqual(problemsOf(owner.error));
  }
});

it.effect('sends each owner only Counterparty requests it accepts', () =>
  Effect.gen(function* ownerAcceptsViewRequests() {
    yield* acceptedByOwner(PortalCounterpartySubjectsViewRequestSchema, PortalCounterpartySubjectsRequestSchema, {});
    yield* acceptedByOwner(CounterpartyProfileViewRequestSchema, CustomerProfileReadRequestSchema, {
      authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
      profileRef: { ...profileRef, kind: 'COUNTERPARTY' },
    });
    yield* acceptedByOwner(CounterpartyAccessListViewRequestSchema, CounterpartyCommerceAccessListRequestSchema, {
      counterpartyRef,
      scope,
    });
    yield* acceptedByOwner(
      GrantCounterpartyAccessViewRequestSchema,
      GrantCounterpartyCommerceAccessPayloadSchema,
      accessChange,
    );
    yield* acceptedByOwner(RevokeCounterpartyAccessViewRequestSchema, RevokeCounterpartyCommerceAccessPayloadSchema, {
      ...accessChange,
      grantRef,
    });
    yield* acceptedByOwner(SavedAddressListViewRequestSchema, SavedAddressListRequestSchema, { profile });
    yield* acceptedByOwner(SavedAddressDetailViewRequestSchema, SavedAddressDetailRequestSchema, {
      profile,
      savedAddressRef,
    });
    yield* acceptedByOwner(AddSavedAddressViewRequestSchema, AddSavedAddressPayloadSchema, {
      origin: {
        kind: 'COMMERCE_ONLY',
        postalAddress: { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
      },
      profile,
      purposes: ['DELIVERY'],
      reason,
    });
    yield* acceptedByOwner(ClearAddressDefaultViewRequestSchema, ClearDefaultBillingAddressPayloadSchema, {
      expectedDefaultsRevision: 1,
      profile,
      reason,
    });
  }),
);

it.effect('names exactly the published Counterparty Permission catalog and reads the owner subject answer', () =>
  Effect.gen(function* subjectView() {
    expect([...CounterpartyPermissionCodeViewSchema.literals]).toStrictEqual([...COUNTERPARTY_PERMISSION_CODES]);
    for (const answer of [
      {
        _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
        counterparties: [{ counterpartyRef, permissions: ['counterparty.access.read'], profileRef }],
      },
      { _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED' },
    ]) {
      const owned = yield* Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)(answer, {
        onExcessProperty: 'error',
      });
      expect(
        yield* Schema.decodeUnknownEffect(PortalCounterpartySubjectsViewSchema)(owned, { onExcessProperty: 'error' }),
      ).toStrictEqual(answer);
    }
  }),
);
