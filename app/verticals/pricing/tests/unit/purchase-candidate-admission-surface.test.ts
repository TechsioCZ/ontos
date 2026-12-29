import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Cause, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getReadHandler } from '../../../../packages/core-runtime/src/reads/definition.ts';
import type { AnyReadRegistration } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { admitPurchaseCandidateRead } from '../../src/api/admit-purchase-candidate.read.ts';
import { pricingRegistration } from '../../vertical.registration.ts';

/*
 * What the Commerce Storefront API can reach at Pricing, and with which credential (E29 Q2, ADR-0041). A signed-in
 * customer's own session, relayed by the edge for one purpose, reaches exactly the admission Read; every other
 * operation that admits the edge is the storefront workload's, which finds facts and never represents the customer.
 * A change to this list needs the owner and security review of the admission.
 */
const decodeActor = Schema.Struct({
  accessActor: Schema.Struct({
    callers: Schema.Array(Schema.String),
    subject: Schema.String,
    subjectWorkloads: Schema.Array(Schema.String).pipe(Schema.optionalKey),
  }),
  calls: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optionalKey),
  entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
}).pipe(Schema.decodeUnknownOption);

const reads: readonly AnyReadRegistration[] = getVerticalRuntimeReads(pricingRegistration);

const admittingTheEdge = reads.flatMap(({ descriptor }) =>
  Option.match(decodeActor(descriptor), {
    onNone: () => [],
    onSome: (operation) =>
      operation.accessActor.callers.includes('commerce-storefront-api')
        ? [
            {
              calls: Object.keys(operation.calls ?? {}),
              key: operation.entrypoint.entrypointKey,
              subject: operation.accessActor.subject,
              workloads: operation.accessActor.subjectWorkloads ?? [],
            },
          ]
        : [],
  }),
);

it('admits the edge to exactly these operations, none of them the customer-only admission Read', () => {
  expect(
    admittingTheEdge
      .toSorted((left, right) => left.key.localeCompare(right.key))
      .map(({ key, subject, workloads }) => ({ key, subject, workloads })),
  ).toStrictEqual([
    // Display price: the person needs the Pricing permission, a shop customer holds none.
    {
      key: 'commerce.pricing.api.current-pricing-decision',
      subject: 'rights',
      workloads: ['commerce.storefront-client'],
    },
    // The public display price: reviewed earlier (ADR-0036), asked with a person's rights or as a workload.
    {
      key: 'commerce.pricing.api.public-offer-price',
      subject: 'rights',
      workloads: ['commerce.channel-publication.owner-reads', 'commerce.storefront-client'],
    },
    // The purchase price: the workload's, the customer's own session is refused by the service (see its unit tests).
    {
      key: 'commerce.pricing.api.purchase-purpose-pricing',
      subject: 'identity',
      workloads: ['commerce.storefront-client'],
    },
  ]);
  // The admission is the customer's own first hop: no accessActor, so no module call can reach it.
  expect(admittingTheEdge.map(({ key }) => key)).not.toContain('commerce.pricing.api.admit-purchase-candidate');
});

it('declares no actor and no calls on the admission Read, so no module relays the customer', () => {
  expect(admitPurchaseCandidateRead.descriptor).not.toHaveProperty('accessActor');
  expect(admitPurchaseCandidateRead.descriptor).not.toHaveProperty('calls');
});

const scope = (
  namespace: string,
  authMethod: 'api_key' | 'session',
  appId?: string,
  overrides: { readonly legalEntityId?: string | undefined } = {},
) => {
  const context = {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '40000000-0000-4000-8000-000000000001',
      authContextRef: 'surface-test',
      authenticationNamespaceId: namespace,
      authMethod,
      legalEntityId: overrides.legalEntityId ?? '40000000-0000-4000-8000-000000000004',
      principalId: '40000000-0000-4000-8000-000000000002',
      tenantId: '40000000-0000-4000-8000-000000000003',
      trustedStorefrontId: 'shop-cz',
    }),
    correlationId: 'surface-test',
  };
  return appId === undefined
    ? context
    : trustVerifiedGatewayPrincipalContext(context, 'a'.repeat(64), undefined, {
        appId,
        buildMarker: 'fictional-build',
        principalId: '40000000-0000-4000-8000-000000000002',
      });
};

const dying = () => Effect.die('reached the store');
const admissions = { admit: dying, isAdmitted: dying };

const refused = (probed: ReturnType<typeof scope>) =>
  Effect.exit(
    getReadHandler(admitPurchaseCandidateRead)(
      { candidateDigest: 'a'.repeat(64), contextRef: `ccc:purchase:${'x'.repeat(60)}` },
      { readKey: 'commerce.pricing.api.admit-purchase-candidate', scope: probed, services: { admissions } },
    ),
  ).pipe(
    Effect.map(
      (exit) =>
        Exit.isFailure(exit) && exit.cause.pipe(Cause.findErrorOption, Option.exists(Schema.is(ReadPermissionDenied))),
    ),
  );

const portal = 'ontos.commerce.portal.better-auth.v1';

it.effect('lets exactly a Commerce Portal customer session on its own first hop reach the store', () =>
  Effect.gen(function* surface() {
    expect(yield* refused(scope(portal, 'session'))).toBe(false);
    // The storefront workload, a staff session, any module acting for the customer (even the edge) and an API key of
    // the portal realm never reach the store.
    expect(yield* refused(scope(STAFF_AUTHENTICATION_NAMESPACE_ID, 'api_key', 'commerce-storefront-api'))).toBe(true);
    expect(yield* refused(scope(STAFF_AUTHENTICATION_NAMESPACE_ID, 'session'))).toBe(true);
    expect(yield* refused(scope(STAFF_AUTHENTICATION_NAMESPACE_ID, 'session', 'commerce-storefront-api'))).toBe(true);
    expect(yield* refused(scope(portal, 'session', 'commerce-storefront-api'))).toBe(true);
    expect(yield* refused(scope(portal, 'session', 'commerce-cart'))).toBe(true);
    expect(yield* refused(scope(portal, 'api_key'))).toBe(true);
  }),
);
