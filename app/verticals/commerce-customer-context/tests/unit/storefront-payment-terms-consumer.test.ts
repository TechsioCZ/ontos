import {
  CustomerPaymentTermsReadApi,
  CustomerPaymentTermsViewRequestSchema,
  CustomerPaymentTermsViewSchema,
} from '@app/commerce-customer-context-contracts/customer-payment-terms';
import {
  ChangeRetailPaymentTermPreferenceViewRequestSchema,
  RetailPaymentTermPreferenceActionViewApi,
} from '@app/commerce-customer-context-contracts/retail-payment-term-preference';
import { Array as EffectArray, Effect, Order, Predicate, Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { ChangeRetailPaymentTermPreferencePayloadSchema } from '../../shared/actions/change-retail-payment-term-preference.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import {
  CustomerPaymentTermEntitlementReadRequestSchema,
  CustomerPaymentTermEntitlementReadResponseSchema,
} from '../../shared/apis/customer-payment-term-entitlement-read.ts';

/*
 * The Storefront API edge reads a customer's payment terms and forwards the Retail preference change through consumer
 * views kept in `commerce-customer-context-contracts`. Each view must name the owner's own path, send only what the
 * owner accepts and declare every problem the owner can answer.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const asOf = '2026-01-01T00:00:00.000Z';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType,
  tenantId,
});
const retailProfileRef = ref(
  'commerce.customer-context.retail-customer-profile',
  '33333333-3333-4333-8333-333333333333',
);
const counterpartyProfileRef = ref(
  'commerce.customer-context.counterparty-purchasing-profile',
  '33333333-3333-4333-8333-333333333333',
);
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'party.registry.counterparty',
  tenantId,
};
const paymentTermRef = {
  moduleId: 'payment.term-catalog',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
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

it('publishes both views on the owner path and declares every problem the owner endpoint declares', () => {
  const views = { ...CustomerPaymentTermsReadApi.groups, ...RetailPaymentTermPreferenceActionViewApi.groups };
  for (const name of ['customerPaymentTermEntitlementRead', 'changeRetailPaymentTermPreferenceAction'] as const) {
    const view = views[name].endpoints.execute;
    const owner = commerceCustomerContextApi.groups[name].endpoints.execute;
    expect([view.method, view.path], name).toStrictEqual([owner.method, owner.path]);
    expect(problemsOf(owner.error).length, name).toBeGreaterThanOrEqual(8);
    expect(problemsOf(view.error), name).toStrictEqual(problemsOf(owner.error));
  }
});

it.effect('sends the owner only requests it accepts', () =>
  Effect.gen(function* ownerAcceptsViewRequests() {
    for (const request of [
      { asOf, authorizationSubject: { kind: 'RETAIL' }, includeHistorical: false, profileRef: retailProfileRef },
      {
        asOf,
        authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
        includeHistorical: false,
        profileRef: counterpartyProfileRef,
      },
    ]) {
      yield* acceptedByOwner(
        CustomerPaymentTermsViewRequestSchema,
        CustomerPaymentTermEntitlementReadRequestSchema,
        request,
      );
    }
    for (const change of [
      { _tag: 'SET_PREFERENCE', effectiveFrom: asOf, paymentTermRef },
      { _tag: 'CLEAR_PREFERENCE', effectiveAt: asOf },
    ]) {
      yield* acceptedByOwner(
        ChangeRetailPaymentTermPreferenceViewRequestSchema,
        ChangeRetailPaymentTermPreferencePayloadSchema,
        { change, expectedRevision: 1, profileRef: retailProfileRef },
      );
    }
  }),
);

it.effect('reads every owner answer of the terms read and leaves the owner-only facts behind', () =>
  Effect.gen(function* ownerAnswers() {
    const preference = { effectiveFrom: asOf, paymentTermRef };
    const entitlement = {
      effectiveFrom: asOf,
      entitlementRef: ref(
        'commerce.customer-context.customer-payment-term-entitlement',
        '55555555-5555-4555-8555-555555555555',
      ),
      paymentTermRef,
      semanticRevisionId: '66666666-6666-4666-8666-666666666666',
      status: 'ACTIVE',
    };
    const answers = [
      {
        _tag: 'CUSTOMER_PAYMENT_TERMS',
        currentEntitlements: [entitlement],
        currentPreference: preference,
        state: { entitlements: [entitlement], preferences: [preference], profileRef: retailProfileRef, revision: 2 },
      },
      { _tag: 'PROFILE_NOT_FOUND', profileRef: retailProfileRef },
      { _tag: 'BROKEN_CONFIGURATION', profileRef: retailProfileRef, reason: 'inactive' },
    ];
    for (const answer of answers) {
      const owned = yield* Schema.decodeUnknownEffect(CustomerPaymentTermEntitlementReadResponseSchema)(answer, {
        onExcessProperty: 'error',
      });
      const encoded = yield* Schema.encodeEffect(CustomerPaymentTermEntitlementReadResponseSchema)(owned);
      const view = yield* Schema.decodeUnknownEffect(CustomerPaymentTermsViewSchema)(encoded);
      expect(Predicate.isTagged(view, answer._tag)).toBe(true);
      expect(view).not.toHaveProperty('reason');
      expect(view).not.toHaveProperty('profileRef');
    }
  }),
);
