import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Cause, Effect, Exit, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getReadHandler } from '../../../../packages/core-runtime/src/reads/definition.ts';
import type { AnyReadRegistration } from '../../../../packages/core-runtime/src/reads/definition.ts';
import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { noCommercePortalCustomerPolicy } from '../../src/access/commerce-portal-customer.ts';
import { counterpartyReadRead } from '../../src/api/counterparty-read.read.ts';
import { partyRegistryRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Customer Context to this module (ADR-0035, amendment of
 * 8 December 2026): a Counterparty Access Administrator who invites a person, or sends an invitation again, is asked
 * whether the named e-mail contact belongs to the Counterparty's company. A delegated context is addressed to the
 * module, not to one operation, so every operation admitting `commerce-customer-context` can be asked with it. A change
 * to what such a customer reaches needs the security review of that delegation.
 *
 * - `identity` admits the relayed person without any Party Registry Permission. Of those operations, the customer
 *   reaches only `contact-point-counterparty-link`, which answers TIED or NOT_TIED and no contact value:
 *   `counterparty-read`, `party-match` and `create-party` refuse a Commerce Portal session themselves (Customer
 *   Context asks them as staff or as its Storefront workload, never as the customer).
 * - `rights` asks the person's own Party Registry Permission, which a shop customer does not hold.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const reads: readonly AnyReadRegistration[] = [
  ...getVerticalRuntimeReads(partyRegistryRegistration),
  // registered by its client module, so the registration does not list it
  counterpartyReadRead,
];
const actions = getVerticalRuntimeActions(partyRegistryRegistration);

/** The operations that admit Customer Context, as `<subject> <entrypoint key>`. */
const admittedFor = ({ descriptor }: AnyReadRegistration | (typeof actions)[number]) =>
  Option.match(decodeActorOperation(descriptor), {
    onNone: () => [],
    onSome: ({ accessActor, entrypoint }) =>
      accessActor.callers.includes('commerce-customer-context')
        ? [{ key: entrypoint.entrypointKey, subject: accessActor.subject }]
        : [],
  });

const sorted = (keys: readonly string[]) => keys.toSorted((left, right) => left.localeCompare(right));

it('admits delegated Customer Context calls to exactly the reviewed operations', () => {
  const admitted = [...actions, ...reads].flatMap((operation) =>
    admittedFor(operation).map(({ key, subject }) => `${subject} ${key}`),
  );
  expect(sorted(admitted)).toStrictEqual(
    [
      // Demo: retail self-enrolment attests the verified evidence as the Storefront workload (an enrolment Originator);
      // a relayed shop customer is refused by `noCommercePortalCustomerPolicy`.
      'identity party.registry.accept-retail-enrollment-evidence',
      'identity party.registry.api.contact-point-counterparty-link',
      'identity party.registry.api.counterparty-read',
      'identity party.registry.api.party-match',
      'identity party.registry.create-party',
      'rights party.registry.api.counterparty-migration-correlation',
      'rights party.registry.api.counterparty-organization-ico-facts',
      'rights party.registry.api.guest-party-resolution',
      'rights party.registry.api.legacy-ico-inventory',
      'rights party.registry.api.organization-business-name-export',
      'rights party.registry.api.organization-record-facts',
      'rights party.registry.api.party-contact-point-detail',
      'rights party.registry.api.party-detail',
      'rights party.registry.api.source-person-admission',
      // Demo: the Symmy customer export page reads Party profiles for the requester under their own Party right.
      'rights party.registry.api.customer-profile-export',
      // Demo: Symmy customer intake proves a page of source customers in one admission set read, under the actor's right.
      'rights party.registry.api.source-admission-set',
      // Demo: a source customer read hands the exact CCC actor over (bcc3c06304), under the actor's right.
      'rights party.registry.api.source-counterparty-admission',
      // Demo: self-enrolment recovers only the original Party command the enrolling Storefront workload owns.
      'workload party.registry.api.owned-retail-party-result',
      // Demo: the portal reads the customer's own profile through the Storefront workload, attested by its session owner.
      'workload party.registry.api.retail-customer-profile',
      // Demo: the portal names the company of the customer whose session and verified e-mail it proved.
      'workload party.registry.api.storefront-company',
      // Demo: self-enrolment enrols the verified retail customer through the Storefront workload.
      'workload party.registry.enroll-retail-customer',
      // Demo: the portal changes the customer's own profile through the Storefront workload, attested by its session owner.
      'workload party.registry.update-retail-customer-profile',
    ].toSorted((left, right) => left.localeCompare(right)),
  );
});

/** A shop customer's Commerce Portal session as the Shell relays it from Customer Context. */
const relayedCustomer = trustVerifiedGatewayPrincipalContext(
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'portal-session:fictional',
    authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
    authMethod: 'session',
    legalEntityId: '40000000-0000-4000-8000-000000000004',
    principalId: '40000000-0000-4000-8000-000000000002',
    tenantId: '40000000-0000-4000-8000-000000000003',
  }),
  'a'.repeat(64),
  undefined,
  {
    appId: 'commerce-customer-context',
    buildMarker: 'fictional-build',
    principalId: '40000000-0000-4000-8000-000000000005',
  },
);

interface ProbeContext {
  readonly readKey: string;
  readonly scope: typeof relayedCustomer;
  readonly services: object;
}
type ProbedRead = (input: Readonly<Record<string, never>>, context: ProbeContext) => Effect.Effect<object, Error>;

/** Every owner service dies: an operation that reaches one has let the customer through. */
const deadServices = new Proxy({}, { get: () => () => Effect.die('reached') });

/** Whether the relayed customer passes the operation's own barrier: a read is asked, an Action's policies are run. */
const reachable = (key: string) =>
  Effect.gen(function* probe() {
    const read = reads.find(({ descriptor }) => descriptor.entrypoint.entrypointKey === key);
    if (read !== undefined) {
      // SAFETY: every registered read's handler takes its input and a context of read key, scope and services; the
      // probe gives each an empty input and services that die, so any read that passes its barrier fails loudly.
      const handler = getReadHandler(read as never) as ProbedRead;
      const exit = yield* Effect.exit(
        handler({}, { readKey: read.descriptor.readKey, scope: relayedCustomer, services: deadServices }),
      );
      const refused =
        Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), Schema.is(ReadPermissionDenied));
      return !refused;
    }
    const action = actions.find(({ descriptor }) => descriptor.entrypoint.entrypointKey === key);
    // the runtime registration exposes the descriptor without its policy type
    const descriptor: unknown = action?.descriptor;
    const policies =
      Predicate.hasProperty(descriptor, 'policies') && Array.isArray(descriptor.policies) ? descriptor.policies : [];
    return !policies.includes(noCommercePortalCustomerPolicy);
  });

it.effect('lets a relayed shop customer reach only the contact link among the operations admitted by identity', () =>
  Effect.gen(function* customerSurface() {
    const identity = [...actions, ...reads].flatMap((operation) =>
      admittedFor(operation).flatMap(({ key, subject }) => (subject === 'identity' ? [key] : [])),
    );
    const reached: string[] = [];
    for (const key of identity) {
      if (yield* reachable(key)) {
        reached.push(key);
      }
    }
    expect(sorted(reached)).toStrictEqual(['party.registry.api.contact-point-counterparty-link']);
  }),
);
