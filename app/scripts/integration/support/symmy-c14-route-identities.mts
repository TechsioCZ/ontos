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
    ['customersBatch', 'customerGroupCustomersBatch', 'priceListsBatchUpsert', 'customerGroupsBatch'] as const
  ).flatMap((key) => {
    const found = symmyRouteInventoryOf(key);
    return Option.isOption(found) && Option.isSome(found)
      ? symmyEnrolledInventory(found.value, configuration).filter(({ caller }) => caller === 'executor')
      : [];
  });
  // These fixture-only operations have no public Symmy endpoint. Their live calls and recovery
  // contracts are still checked against the installed receivers by deriveSymmyRouteBindings.
  const internal = new Set([
    'commerce.customer-context.assign-customer-price-group',
    'commerce.customer-context.assign-counterparty-price-group',
    'party.registry.update-contact-point',
    'party.registry.end-contact-point',
  ]);
  for (const { effects } of configuration.items) {
    for (const { operation } of effects) {
      if (
        internal.has(operation.entrypointKey) &&
        !operations.some((entry) => entry.entrypointKey === operation.entrypointKey)
      ) {
        operations.push({ ...operation, caller: 'executor', required: true });
      }
    }
  }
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
          ? Effect.succeed([
              ...plan.bindings.map(({ identity, workloads }) => ({
                identity,
                workload:
                  inventory.value.admission === 'read' && workloads.includes(pollWorkload)
                    ? pollWorkload
                    : workloads[0],
              })),
              ...(plan.customerReadWorkloads ?? []).map((workload) => ({ identity: 'receiver' as const, workload })),
            ])
          : Effect.fail(unavailable(`The ${routeKey} plan is refused: ${refusals}`));
      },
      { concurrency: 1 },
    );
    const workloadsOf = (wanted: 'executor' | 'integration' | 'receiver') => [
      ...new Set(bindings.flat().flatMap(({ identity, workload }) => (identity === wanted ? [workload] : []))),
    ];
    return {
      executor: workloadsOf('executor'),
      integration: workloadsOf('integration'),
      receivers: workloadsOf('receiver'),
    };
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
  input: {
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly tenantId: string;
    readonly workloads: readonly string[];
  },
) {
  const current = new Set(yield* activeWorkloads(admin, input.tenantId, input.principalId));
  for (const workload of new Set(input.workloads)) {
    if (current.has(workload)) {
      continue;
    }
    const bindingId = randomUUID();
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${bindingId},${randomUUID()},${input.tenantId},${input.principalId},${workload},'active')`;
    yield* admin`insert into core.access_workload_company_bindings(company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
      values(${randomUUID()},${randomUUID()},${input.tenantId},${bindingId},${input.legalEntityId},'active')`;
  }
});

export const bindFixtureRoutes = Effect.fn('SymmyC14.bindFixtureRoutes')(function* bindFixtureRoutes(
  fixture: {
    readonly admin: PgClient.PgClient;
    readonly contracts: readonly SymmyRouteContract[];
    readonly integration: { readonly principalId: string };
    readonly legalEntityId: string;
    readonly systemId: string;
    readonly tenantId: string;
  },
  routes: readonly FixtureRoute[],
) {
  const { admin, contracts, integration, legalEntityId, systemId, tenantId } = fixture;
  const identities = yield* symmyRouteIdentityWorkloads(contracts, routes);
  yield* bindFixtureWorkloads(admin, {
    legalEntityId,
    principalId: integration.principalId,
    tenantId,
    workloads: identities.integration,
  });
  const receivers = [...new Set([...identities.executor, ...identities.receivers])];
  yield* bindFixtureWorkloads(admin, { legalEntityId, principalId: systemId, tenantId, workloads: receivers });
  const connector = yield* activeWorkloads(admin, tenantId, integration.principalId);
  const system = yield* activeWorkloads(admin, tenantId, systemId);
  expect(connector).toEqual(expect.arrayContaining(identities.integration));
  expect(system).toEqual(expect.arrayContaining(receivers));
  expect(connector).not.toContain('integration.symmy.execute-symmy-job');
  expect(system).not.toContain('integration.symmy-admit');
  expect(system).not.toContain(pollWorkload);
  for (const workload of receivers) {
    if (!identities.integration.includes(workload)) {
      expect(connector).not.toContain(workload);
    }
  }
});
