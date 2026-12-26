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
import { prepareCartAvailability } from '../../src/services/availability-cart-preparation.service.ts';
import {
  PURCHASE_ADMISSION_SECONDS,
  requirePortalCustomerAdmission,
} from '../../src/services/availability-purchase-admission.service.ts';
import { availabilityManifest } from '../../vertical.manifest.ts';
import { availabilityRegistration } from '../../vertical.registration.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import { cartInputOf, preparationRequest } from '../support/availability-cart-preparation.ts';

/*
 * A signed-in customer admits a Cart candidate at Availability on the customer's own fresh session, through the Commerce
 * Storefront API edge (E29 Q2, ADR-0041). The admission Read declares no call to another owner, so the customer is never
 * relayed; the workload's first hop later requires that admission (see the integration test over PostgreSQL).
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

const relayed = (appId: string, authMethod: 'api_key' | 'session', namespace: string, principalId = base.principalId) =>
  trustVerifiedGatewayPrincipalContext(
    { ...base, authenticationNamespaceId: namespace, authMethod, principalId },
    'c'.repeat(64),
    undefined,
    { appId, buildMarker: 'test-build', principalId: base.principalId },
  );
const portal = 'ontos.commerce.portal.better-auth.v1';
// The customer's own first hop: no module acts for the customer, so the scope states no verified gateway actor.
const customer: OperationalScope = {
  ...base,
  authenticationNamespaceId: portal,
  authMethod: 'session',
  principalId: customerPrincipal,
};
const workload = relayed('commerce-storefront-api', 'api_key', STAFF_AUTHENTICATION_NAMESPACE_ID);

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
      principalId: customerPrincipal,
      trustedStorefrontId: base.trustedStorefrontId,
    });
    const denied = Option.some('read_permission_denied');
    expect(yield* refusalOf(workload)).toEqual(denied);
    expect(yield* refusalOf(relayed('commerce-storefront-api', 'session', STAFF_AUTHENTICATION_NAMESPACE_ID))).toEqual(
      denied,
    );
    expect(yield* refusalOf({ ...customer, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID })).toEqual(
      denied,
    );
    // any module acting for the customer, even the edge, never admits
    for (const appId of ['commerce-storefront-api', 'commerce-cart']) {
      expect(yield* refusalOf(relayed(appId, 'session', portal, customerPrincipal))).toEqual(denied);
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
    const refused = yield* runAdmission(workload);
    expect(Exit.isFailure(refused) && Cause.hasDies(refused.cause)).toBe(false);
    const signedIn = yield* runAdmission(customer);
    expect(Exit.isFailure(signedIn) && Cause.hasDies(signedIn.cause)).toBe(true);
  }),
);

const dead = () => Effect.die('reached');

it.effect('refuses a Cart preparation asked on a customer session before any owner or context is asked', () =>
  Effect.gen(function* firstHop() {
    const refused = yield* prepareCartAvailability(
      preparationRequest(cartInputOf(makeCurrentnessInput(['5'], '1')), ['1']),
      { decide: dead, inTransaction: dead, scope: customer, verifyContext: dead },
    ).pipe(Effect.flip);
    expect(refused).toMatchObject({ code: 'read_permission_denied' });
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
    availabilityManifest.requirements.operations.filter(
      ({ entrypointKey }) => entrypointKey === 'commerce.availability.api.admit-purchase-candidate',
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

it('admits the Commerce Storefront API edge to exactly the reviewed operations', () => {
  const admitted = [
    ...getVerticalRuntimeActions(availabilityRegistration),
    ...getVerticalRuntimeReads(availabilityRegistration),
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
  // The admission is the customer's own first hop (its own granted capability), so no module call reaches it. The Cart
  // preparation on `current-availability` refuses a customer session (above); its display uses are unchanged.
  expect(admitted).toStrictEqual([
    'identity commerce.availability.api.current-availability',
    'rights commerce.availability.api.current-availability-set',
    'rights commerce.availability.api.publication-availability',
  ]);
});
