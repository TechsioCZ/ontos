import { randomUUID } from 'node:crypto';

import { Effect, Option, Schema } from 'effect';
import { expect } from 'effect-rstest';
import type { PgClient } from '@effect/sql-pg';

import { deriveSymmyRouteBindings } from '../../../verticals/symmy-integration/src/ops/symmy-route-bindings.ts';
import type { SymmyRouteContract } from '../../../verticals/symmy-integration/src/ops/symmy-route-bindings.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  symmyRouteRequestRefusals,
  symmyEnrolledInventory,
  symmyRouteInventoryOf,
} from '../../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';
import type { SymmyEnrollmentRouteKey } from '../../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';
import { SymmyC14ProductFixtureUnavailable } from './symmy-c14-product-runtime.mts';

interface FixtureRoute {
  readonly configuration: Parameters<typeof symmyEnrolledInventory>[1];
  readonly internalCarrier?: true;
  readonly routeKey: SymmyEnrollmentRouteKey;
}

const pollWorkload = 'integration.symmy-poll';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

export const validateFixtureRoute = Effect.fn('SymmyC14.validateRoute')(function* validateFixtureRoute(input: {
  readonly configuration: object;
  readonly legalEntityId: string;
  readonly lifecyclePolicy?: { readonly policyId: string; readonly revision: string };
  readonly mappingVersion: string;
  readonly principalId: string;
  readonly routeCode?: string;
  readonly routeId: string;
  readonly routeKey: string;
  readonly routeRevision: string;
  readonly tenantId: string;
}) {
  const request = yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema)(input);
  const inventory = symmyRouteInventoryOf(request.routeKey);
  if (!Option.isOption(inventory) || Option.isNone(inventory)) {
    return yield* unavailable(`Missing inventory for ${request.routeKey}`);
  }
  const refusals = symmyRouteRequestRefusals(request, inventory.value);
  if (refusals.length > 0) {
    return yield* unavailable(refusals.map(({ code, detail }) => `${code}: ${detail}`).join(', '));
  }
  return request;
});

// Internal test jobs submit their own plan on a selected group carrier. Resolve every operation exactly once
// from its owner inventory, but use the carrier's job dispatch (including worker recovery) for all of them.
const internalJobOperations = (configuration: FixtureRoute['configuration']) => {
  const operations = (
    [
      'customersBatch',
      'customerGroupCustomersBatch',
      'priceListsBatchUpsert',
      'customerGroupsBatch',
      'priceListCustomersBatch',
    ] as const
  ).flatMap((key) => {
    const found = symmyRouteInventoryOf(key);
    return Option.isOption(found) && Option.isSome(found)
      ? symmyEnrolledInventory(found.value, configuration).filter(({ caller }) => caller === 'executor')
      : [];
  });
  const complete = configuration.items.every(({ effects }) =>
    effects.every(
      ({ operation }) =>
        operations.filter(
          ({ entrypointKey, moduleId, schemaVersion }) =>
            entrypointKey === operation.entrypointKey &&
            schemaVersion === operation.schemaVersion &&
            moduleId === operation.moduleId,
        ).length === 1,
    ),
  );
  return complete ? Option.some(operations) : Option.none();
};

/**
 * The workloads each identity of these company routes needs, from the plan the enrollment command derives and checks:
 * the API key's integration principal and the job worker's system principal get their own part only, so a suite shows
 * that the derived plan suffices, not that some wider union does.
 */
export const symmyRouteIdentityWorkloads = Effect.fn('SymmyC14.routeIdentityWorkloads')(
  function* symmyRouteIdentityWorkloads(contracts: readonly SymmyRouteContract[], routes: readonly FixtureRoute[]) {
    const bindings = yield* Effect.forEach(
      routes,
      ({ configuration, internalCarrier, routeKey }) => {
        const inventory = symmyRouteInventoryOf(routeKey);
        if (!Option.isOption(inventory) || Option.isNone(inventory)) {
          return Effect.fail(unavailable(`The ${routeKey} route has no inventory`));
        }
        const enrolled =
          internalCarrier === true
            ? internalJobOperations(configuration)
            : Option.some(symmyEnrolledInventory(inventory.value, configuration));
        if (Option.isNone(enrolled)) {
          return Effect.fail(
            unavailable('Every internal job operation must have exactly one executor inventory entry'),
          );
        }
        const plan = deriveSymmyRouteBindings({
          companyScoped: true,
          contracts,
          enrolled: enrolled.value,
          inventory: inventory.value,
        });
        const refusals = plan.refusals.map(({ code, detail }) => `${code}: ${detail}`).join('; ');
        return refusals === ''
          ? Effect.succeed(
              plan.bindings.map(({ identity, workloads }) => ({
                identity,
                workload:
                  inventory.value.admission === 'read' && workloads.includes(pollWorkload)
                    ? pollWorkload
                    : workloads[0],
              })),
            )
          : Effect.fail(unavailable(`The ${routeKey} plan is refused: ${refusals}`));
      },
      { concurrency: 1 },
    );
    const workloadsOf = (wanted: 'executor' | 'integration') => [
      ...new Set(bindings.flat().flatMap(({ identity, workload }) => (identity === wanted ? [workload] : []))),
    ];
    return { executor: workloadsOf('executor'), integration: workloadsOf('integration') };
  },
);

export const activeWorkloads = (admin: PgClient.PgClient, tenantId: string, principalId: string) =>
  admin<{ workload: string }>`select workload_key as workload from core.access_workload_bindings
     where tenant_id=${tenantId} and principal_id=${principalId} and status='active' order by workload_key`.pipe(
    Effect.map((rows) => rows.map(({ workload }) => workload).toSorted()),
  );

/** Binds each workload to one fixture principal, as the operator's access commands leave it. */
export const bindFixtureWorkloads = Effect.fn('SymmyC14.bindFixtureWorkloads')(function* bindFixtureWorkloads(
  admin: PgClient.PgClient,
  input: { readonly principalId: string; readonly tenantId: string; readonly workloads: readonly string[] },
) {
  const current = new Set(yield* activeWorkloads(admin, input.tenantId, input.principalId));
  for (const workload of new Set(input.workloads)) {
    if (current.has(workload)) {
      continue;
    }
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${randomUUID()},${randomUUID()},${input.tenantId},${input.principalId},${workload},'active')`;
  }
});

export const bindFixtureRoutes = Effect.fn('SymmyC14.bindFixtureRoutes')(function* bindFixtureRoutes(
  fixture: {
    readonly admin: PgClient.PgClient;
    readonly contracts: readonly SymmyRouteContract[];
    readonly integration: { readonly principalId: string };
    readonly systemId: string;
    readonly tenantId: string;
  },
  routes: readonly FixtureRoute[],
  scenario: 'customers' | 'orders' | 'assignment' | 'organization' = 'customers',
) {
  const { admin, contracts, integration, systemId, tenantId } = fixture;
  const identities = yield* symmyRouteIdentityWorkloads(contracts, routes);
  yield* bindFixtureWorkloads(admin, {
    principalId: integration.principalId,
    tenantId,
    workloads: identities.integration,
  });
  yield* bindFixtureWorkloads(admin, { principalId: systemId, tenantId, workloads: identities.executor });
  // Check Core independently of the plan. These live owner workloads are shared by both actors, including
  // Commerce source-read (CURRENT on the connector and receipt recovery on the worker).
  const shared = [
    'commerce.customer-context.organization-ico-facts.read',
    'commerce.customer-context.source-profile-proof',
    'commerce.customer-context.source-read',
    'commerce.customer-context.source-write',
    'integration.symmy.source-organization-facts.read',
    'party.registry.source-read',
    'party.registry.source-write',
    'privacy.core.organization-business-check',
    'privacy.core.source-processing-check',
    ...(scenario === 'assignment' || scenario === 'organization'
      ? ['pricing.price-group-catalog.source-read', 'pricing.price-group-catalog.source-write']
      : []),
    ...(scenario === 'organization' ? ['privacy.core.organization-profile-ico-check'] : []),
  ];
  expect(yield* activeWorkloads(admin, tenantId, integration.principalId)).toEqual(
    [
      ...shared,
      'integration.symmy-admit',
      pollWorkload,
      ...(scenario === 'orders' ? ['commerce.order.symmy-order-read'] : []),
    ].toSorted(),
  );
  expect(yield* activeWorkloads(admin, tenantId, systemId)).toEqual(
    [...shared, 'integration.symmy.execute-symmy-job'].toSorted(),
  );
});
