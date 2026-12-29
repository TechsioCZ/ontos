import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Cause, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { admitPurchaseCandidateRead, runAdmitPurchaseCandidate } from '../../src/api/admit-purchase-candidate.read.ts';
import {
  PURCHASE_ADMISSION_SECONDS,
  requirePortalCustomerAdmission,
} from '../../src/services/purchase-admission.service.ts';
import { issuePurchaseEligibility } from '../../src/services/purchase-evidence-issuance.service.ts';
import {
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import { assortmentManifest } from '../../vertical.manifest.ts';
import { assortmentRegistration } from '../../vertical.registration.ts';
import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';
import { asPortalCustomer } from '../support/purchase-admission.ts';

/*
 * A signed-in customer admits a Cart candidate at Assortment on the customer's own fresh session, through the Commerce
 * Storefront API edge (E29 Q2, ADR-0041). The admission Read declares no call to another owner, so the customer is never
 * relayed; the workload's first hop later requires that admission (see the request-login integration test).
 */
const base = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'fictional',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'admission-guard',
  legalEntityId: '66666666-6666-4666-8666-666666666666',
  principalId: '77777777-7777-4777-8777-777777777777',
  tenantId: '88888888-8888-4888-8888-888888888888',
  trustedStorefrontId: '99999999-9999-4999-8999-999999999999',
} satisfies OperationalScope;
const customerPrincipal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const customer = asPortalCustomer(base, customerPrincipal);

/** Another module relaying the customer's portal session, or the staff namespace on a session, are not the edge's own. */
const relayed = (appId: string, authMethod: 'api_key' | 'session', namespace: string): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    { ...base, authenticationNamespaceId: namespace, authMethod },
    'c'.repeat(64),
    undefined,
    { appId, buildMarker: 'test-build', principalId: base.principalId },
  );

const refusalOf = (scope: OperationalScope) =>
  requirePortalCustomerAdmission(scope).pipe(
    Effect.exit,
    Effect.map((exit) =>
      Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause).pipe(Option.map(({ code }) => code)) : Option.none(),
    ),
  );

it.effect('admits only the signed-in customer on its own first hop, for a trusted company and Storefront', () =>
  Effect.gen(function* guard() {
    const admitted = yield* requirePortalCustomerAdmission(customer);
    expect(admitted).toMatchObject({
      legalEntityId: base.legalEntityId,
      trustedStorefrontId: base.trustedStorefrontId,
    });
    expect(admitted.principalId).toBe(customerPrincipal);
    const denied = Option.some('read_permission_denied');
    // the storefront workload (an API key), a staff session, another module and a missing company or Storefront
    expect(yield* refusalOf(asStorefrontWorkload(base))).toEqual(denied);
    expect(yield* refusalOf(relayed('commerce-storefront-api', 'session', STAFF_AUTHENTICATION_NAMESPACE_ID))).toEqual(
      denied,
    );
    // a staff session without an actor, and any module acting for the customer (even the edge), never admit
    expect(yield* refusalOf({ ...customer, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID })).toEqual(
      denied,
    );
    for (const appId of ['commerce-storefront-api', 'commerce-cart']) {
      expect(yield* refusalOf(relayed(appId, 'session', 'ontos.commerce.portal.better-auth.v1'))).toEqual(denied);
    }
    expect(yield* refusalOf({ ...base, authMethod: 'session' })).toEqual(denied);
    const { trustedStorefrontId: _storefront, ...withoutStorefront } = customer;
    expect(yield* refusalOf(withoutStorefront)).toEqual(denied);
    const { legalEntityId: _company, ...withoutCompany } = customer;
    expect(yield* refusalOf(withoutCompany)).toEqual(denied);
  }),
);

const runAdmission = (scope: OperationalScope) =>
  Effect.exit(
    runAdmitPurchaseCandidate(
      { candidateDigest: 'a'.repeat(64), contextRef: `ccc:purchase:${'x'.repeat(40)}` },
      { scope, transaction: () => Effect.die('reached') },
    ),
  );

it.effect('refuses the workload before any transaction opens and reaches the transaction for the customer', () =>
  Effect.gen(function* handler() {
    const refused = yield* runAdmission(asStorefrontWorkload(base));
    expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(false);
    const signedIn = yield* runAdmission(customer);
    expect(Exit.isFailure(signedIn) && Cause.hasDies(signedIn.cause)).toBe(true);
  }),
);

it('declares no call to another owner and no workload subject', () => {
  expect(admitPurchaseCandidateRead.descriptor).toMatchObject({
    accessDeclaration: { risk: 'sensitive' },
    legalEntityScope: 'required',
  });
  // the customer's own first hop is decided by the customer's granted capability; no module may act for the customer
  expect(admitPurchaseCandidateRead.descriptor).not.toHaveProperty('accessActor');
  // a Read that declares a call carries `calls`; this one declares none
  expect(admitPurchaseCandidateRead.descriptor).not.toHaveProperty('calls');
  expect(
    assortmentManifest.requirements.operations.filter(
      ({ entrypointKey }) => entrypointKey === 'commerce.assortment.api.admit-purchase-candidate',
    ),
  ).toEqual([]);
  expect(PURCHASE_ADMISSION_SECONDS).toBe(300);
});

const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits the Commerce Storefront API edge to exactly the reviewed operations, and the admission is none of them', () => {
  const admitted = [
    ...getVerticalRuntimeActions(assortmentRegistration),
    ...getVerticalRuntimeReads(assortmentRegistration),
  ]
    .flatMap(({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          accessActor.callers.includes('commerce-storefront-api')
            ? [`${accessActor.subject} ${entrypoint.entrypointKey}`]
            : [],
      }),
    )
    .toSorted((left, right) => left.localeCompare(right));
  expect(admitted).toStrictEqual([
    'identity commerce.assortment.api.issue-purchase-eligibility',
    'rights commerce.assortment.api.storefront-product-listing',
    'rights commerce.assortment.api.storefront-product-visibility',
  ]);
  // A portal customer holds no Assortment permission, so `rights` stays closed to the session. The admission is the
  // customer's own first hop (its own granted capability); the workload's first hop refuses the session.
});

const ref = (resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: '12121212-1212-4212-8212-121212121212',
  resourceType,
  tenantId: base.tenantId,
});
const dead = () => Effect.die('reached');

it.effect('refuses the portal session on the workload first hop before any owner or context is asked', () =>
  Effect.gen(function* firstHop() {
    const claim = yield* Schema.decodeUnknownEffect(PurchasePurposeContextRequestSchema)({
      candidateDigest: 'a'.repeat(64),
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      scope: {
        channelId: 'B2C',
        holder: {
          kind: 'PRINCIPAL',
          principalId: customerPrincipal,
          purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: customerPrincipal },
        },
        marketId: base.tenantId,
        sellingLegalEntityId: base.legalEntityId,
        storefrontId: base.trustedStorefrontId,
        tenantId: base.tenantId,
      },
    });
    const selection = yield* Schema.decodeUnknownEffect(AssortmentCatalogSelectionSchema)({
      configuration: { kind: 'NONE' },
      productRef: ref('commerce.catalog.product'),
      variantKind: 'ATOMIC',
      variantRef: ref('commerce.catalog.variant'),
    });
    const answer = yield* issuePurchaseEligibility(
      {
        claim,
        contextRef: yield* Schema.decodeUnknownEffect(PurchasePurposeContextRefSchema)(
          `ccc:purchase:${'x'.repeat(40)}`,
        ),
        selection,
      },
      {
        inTransaction: dead,
        readers: {
          resolveCatalogSelection: dead,
          resolveCategoryClassification: dead,
          resolveCustomerGroupMemberships: dead,
          resolveSetComposition: dead,
        },
        scope: customer,
        verifyContext: dead,
      },
    );
    expect(answer).toEqual({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
  }),
);
