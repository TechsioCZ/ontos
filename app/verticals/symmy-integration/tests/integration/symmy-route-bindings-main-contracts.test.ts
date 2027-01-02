import { LEGAL_ENTITY_SCOPES, OntosModuleDeploymentContractSchema, OntosModuleIdSchema } from '@app/core-runtime';
import { NodeServices } from '@effect/platform-node';
import { Effect, Option, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

import type { deriveOntosModuleReadScopes } from '../../../../scripts/generate-ontos-module-contract.mts';
import { SymmyRouteContextRequestSchema } from '../../shared/apis/symmy-route-context.ts';
import {
  checkSymmyCustomerReadReceivers,
  deriveSymmyRouteBindings,
  symmyBindingWorkloads,
} from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRouteContract } from '../../src/ops/symmy-route-bindings.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  symmyOperationName,
  symmyRouteInventoryOf,
  symmyRouteRequestRefusals,
} from '../../src/ops/symmy-route-enrollment.ts';
import type {
  SymmyEnrollmentRouteKey,
  SymmyRouteAdmissionRead,
  SymmyRouteInventoryOperation,
} from '../../src/ops/symmy-route-enrollment.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const appRoot = new URL('../../../../', import.meta.url).pathname;
const decodeContracts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)),
);
/** What `deriveOntosModuleReadScopes` prints for one vertical, as the child process writes it. */
type PublishedReadScope = Effect.Success<ReturnType<typeof deriveOntosModuleReadScopes>>[number];
const decodeReadScopes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Array(
        Schema.Struct({
          entrypointKey: OntosModuleIdSchema,
          legalEntityScope: Schema.Literals(LEGAL_ENTITY_SCOPES),
          moduleId: OntosModuleIdSchema,
          schemaVersion: Schema.String,
        }),
      ),
    ),
  ),
);

/**
 * Runs `derivation` over every vertical of main's reference topology in its own owner-loading process, as the module
 * contract check loads the owners, and returns what `encode` makes of the results: no foreign private manifest is
 * imported here.
 */
const overMainTopology = (imports: string, derivation: string, encode: string) =>
  Effect.gen(function* ownerProcess() {
    const program = `import { Effect, FileSystem, ManagedRuntime, Schema } from 'effect';
    import { NodeServices } from '@effect/platform-node';
    ${imports}
    const runtime = ManagedRuntime.make(NodeServices.layer);
    try { const text = await runtime.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const topology = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
        verticals: Schema.Array(Schema.Struct({ id: Schema.String }))
      })))(yield* fs.readFileString('./topology/reference-topology.json'));
      const derived = yield* Effect.forEach(topology.verticals, ({ id }) => ${derivation}({ vertical: id }), { concurrency: 1 });
      return ${encode};
    })); process.stdout.write(text); } finally { await runtime.dispose(); }`;
    const child = yield* ChildProcess.make(
      'mise',
      ['exec', '--', 'node', '--experimental-strip-types', '--input-type=module', '--eval', program],
      { cwd: appRoot, env: { APP_ENV_PATH: '/dev/null' }, extendEnv: true, stderr: 'pipe', stdout: 'pipe' },
    );
    const [code, output] = yield* Effect.all(
      [child.exitCode, child.stdout.pipe(Stream.decodeText(), Stream.runCollect), Stream.runDrain(child.stderr)],
      { concurrency: 3 },
    );
    expect(Number(code)).toBe(0);
    return [...output].join('');
  });

/** The contract of every vertical of main's reference topology, derived by the module contract generator. */
const mainContracts = overMainTopology(
  `import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
    import { deriveOntosModuleDeploymentContract } from './scripts/generate-ontos-module-contract.mts';`,
  'deriveOntosModuleDeploymentContract',
  'yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)))(derived)',
).pipe(Effect.flatMap(decodeContracts));

const mainReadScopes = overMainTopology(
  `import { deriveOntosModuleReadScopes } from './scripts/generate-ontos-module-contract.mts';`,
  'deriveOntosModuleReadScopes',
  'JSON.stringify(derived)',
).pipe(
  Effect.flatMap(decodeReadScopes),
  Effect.map((scopes) => scopes.flat()),
);

/**
 * The binding plan of a company route of this kind that enrolls the operations `enrolls` picks besides the ones every
 * enrollment of it enrolls; with none picked, any enrollment of the route reaches these calls and reads.
 */
const requiredOnlyPlan = (
  routeKey: SymmyEnrollmentRouteKey,
  contracts: readonly SymmyRouteContract[],
  companyScoped = true,
  enrolls: (operation: SymmyRouteInventoryOperation) => boolean = () => false,
) => {
  const found = symmyRouteInventoryOf(routeKey);
  if (Option.isNone(found)) {
    throw new Error(`expected the ${routeKey} inventory`);
  }
  const inventory = found.value;
  const enrolled = inventory.operations.filter((operation) => operation.required || enrolls(operation));
  if (routeKey === 'customersBatch') {
    const request = Schema.decodeUnknownSync(SymmyRouteEnrollmentRequestSchema)({
      configuration: {
        items: [
          {
            effects: enrolled.map(({ entrypointKey, moduleId, schemaVersion }, index) => ({
              effectKey: `operation-${index}`,
              operation: { entrypointKey, moduleId, schemaVersion },
            })),
            itemKey: 'customer',
            source: { entityKind: 'CUSTOMER', issuerId: 'issuer', sourceNamespace: 'customers', sourceRecordId: 'any' },
          },
        ],
      },
      legalEntityId: '10000000-0000-4000-8000-000000000001',
      lifecyclePolicy: { policyId: 'test', revision: '1' },
      mappingVersion: '1',
      principalId: '10000000-0000-4000-8000-000000000002',
      routeId: '10000000-0000-4000-8000-000000000003',
      routeKey,
      routeRevision: '1',
      tenantId: '10000000-0000-4000-8000-000000000004',
    });
    expect(symmyRouteRequestRefusals(request, inventory)).toEqual([]);
  }
  return deriveSymmyRouteBindings({
    companyScoped,
    contracts,
    enrolled,
    inventory,
  });
};
/** The refusals of that route, live and on recovery: any such enrollment of it is refused for each of them. */
const requiredOnly = (
  routeKey: SymmyEnrollmentRouteKey,
  contracts: readonly SymmyRouteContract[],
  enrolls?: (operation: SymmyRouteInventoryOperation) => boolean,
) => requiredOnlyPlan(routeKey, contracts, true, enrolls).refusals;
/** The customers route operations of these entrypoints. */
const enrolling =
  (...entrypointKeys: readonly string[]) =>
  ({ entrypointKey }: SymmyRouteInventoryOperation) =>
    entrypointKeys.includes(entrypointKey);
/** A PERSON customer: the Party create and the Retail profile. */
const personPlan = [
  'party.registry.create-party',
  'party.registry.counterparty-customer-onboard',
  'commerce.customer-context.ensure-retail-customer-profile',
];
/** An ORGANIZATION customer: the Party create, the Counterparty onboarding and the purchasing profile. */
const organizationPlan = [
  'party.registry.update-party',
  'party.registry.create-party',
  'party.registry.counterparty-customer-onboard',
  'commerce.customer-context.create-counterparty-purchasing-profile',
];
const contact = 'party.registry.add-contact-point';
const address = 'commerce.customer-context.add-saved-address';
const companyIco = 'commerce.customer-context.change-organization-customer-profile-ico';

/** One read made for the integration principal, by itself or by a native receiver, where the inventory states it, with the scope it states. */
interface StatedRead {
  readonly kind: 'admission' | 'executor' | 'native' | 'shell';
  readonly read: SymmyRouteAdmissionRead;
  readonly routeKey: SymmyEnrollmentRouteKey;
}
/**
 * Every read the integration principal makes for any route kind, as its inventory states it: the Shell reads of the
 * route's dispatch, the admission reads, its native reads, and the reads the Shell makes before it admits an executor operation.
 */
const statedReads = (): readonly StatedRead[] =>
  SymmyRouteContextRequestSchema.fields.routeKey.literals.flatMap((routeKey) => {
    const found = symmyRouteInventoryOf(routeKey);
    if (!Option.isOption(found) || Option.isNone(found)) {
      return [];
    }
    const { admissionOperations = [], nativeReads = [], operations } = found.value;
    return [
      ...operations.flatMap((operation) =>
        operation.caller === 'integration' ? [{ kind: 'shell' as const, read: operation, routeKey }] : [],
      ),
      ...admissionOperations
        .filter(({ access }) => access === 'read')
        .map((read) => ({ kind: 'admission' as const, read, routeKey })),
      ...nativeReads.map((read) => ({ kind: 'native' as const, read, routeKey })),
      ...operations.flatMap((operation) =>
        operation.caller === 'executor'
          ? (operation.integrationReads ?? []).map((read) => ({ kind: 'executor' as const, read, routeKey }))
          : [],
      ),
    ];
  });
/** Each stated read whose owner publishes it under another scope, or not at all, named with its route. */
const scopeDrift = (reads: readonly StatedRead[], published: readonly PublishedReadScope[]) =>
  reads.flatMap(({ kind, read, routeKey }) => {
    const owned = published.find(
      (candidate) =>
        candidate.moduleId === read.moduleId &&
        candidate.entrypointKey === read.entrypointKey &&
        candidate.schemaVersion === read.schemaVersion,
    );
    const name = `${routeKey} ${kind} read ${read.moduleId} ${symmyOperationName(read)}`;
    if (owned === undefined) {
      return [`${name} is published by no Read of ${read.moduleId}`];
    }
    return owned.legalEntityScope === read.legalEntityScope
      ? []
      : [`${name} states ${read.legalEntityScope}, and its owner publishes it ${owned.legalEntityScope}`];
  });

const enrollmentOnMain = Effect.gen(function* enrolledOnMain() {
  const contracts = yield* mainContracts;
  // Admission requires the single and set eligibility Reads and the admission Action as operation contracts. An Action in
  // publicSurface.actions alone is callable over HTTP but cannot satisfy requireModuleOperation.
  const symmy = contracts.find(({ manifest }) => manifest.module.id === 'integration.symmy');
  const intakeRequirements = (symmy?.manifest.requirements?.operations ?? []).filter(
    ({ entrypointKey, provider }) =>
      entrypointKey === 'integration.symmy.admit-symmy-job' && provider.moduleId === 'privacy.core',
  );
  expect(intakeRequirements).toHaveLength(3);
  for (const { provider } of intakeRequirements) {
    const owner = contracts.find(({ manifest }) => manifest.module.id === provider.moduleId);
    expect(
      owner?.manifest.publicSurface.operationContracts?.some(
        ({ entrypoint, schemaVersion }) =>
          entrypoint.entrypointKey === provider.entrypointKey && schemaVersion === provider.schemaVersion,
      ),
    ).toBe(true);
  }

  // Every owner a customer plan reaches registers each call its requirements name, live and on recovery.
  const person = requiredOnlyPlan('customersBatch', contracts, true, enrolling(...personPlan));
  expect(person.refusals).toEqual([]);
  // Privacy delegates profile proof to the company-scoped SYSTEM receiver, never the API key holder.
  expect(
    person.bindings.filter(({ workloads }) => workloads.includes('commerce.customer-context.source-profile-proof')),
  ).toEqual([expect.objectContaining({ companyScoped: true, identity: 'executor' })]);
  expect(person.bindings).toContainEqual({
    companyScoped: true,
    identity: 'integration',
    purpose: 'job admission',
    workloads: ['integration.symmy-admit'],
  });
  expect(requiredOnly('customersBatch', contracts, enrolling(...personPlan, contact, address))).toEqual([]);
  const organization = requiredOnlyPlan('customersBatch', contracts, true, enrolling(...organizationPlan));
  expect(organization.refusals).toEqual([]);
  const vatWorkload = 'commerce.tax.symmy-buyer-vat-status';
  expect(organization.bindings.some(({ workloads }) => workloads.includes(vatWorkload))).toBe(false);
  const withVat = requiredOnlyPlan(
    'customersBatch',
    contracts,
    true,
    enrolling(...organizationPlan, 'commerce.tax.import-buyer-vat-status'),
  );
  expect(withVat.refusals).toEqual([]);
  expect(withVat.bindings.filter(({ workloads }) => workloads.includes(vatWorkload))).toEqual([
    expect.objectContaining({ companyScoped: true, identity: 'executor' }),
  ]);
  expect(
    organization.bindings.filter(({ workloads }) =>
      workloads.includes('integration.symmy.source-organization-facts.read'),
    ),
  ).toEqual([expect.objectContaining({ identity: 'executor' })]);
  expect(
    requiredOnly('customersBatch', contracts, enrolling(...organizationPlan, companyIco, contact, address)),
  ).toEqual([]);
  expect(requiredOnly('customerGroupCustomersBatch', contracts)).toEqual([]);
  // The Shell reads each group code's current definition with the integration principal before it admits.
  const groups = requiredOnlyPlan('customerGroupsBatch', contracts);
  expect(groups.refusals).toEqual([]);
  // Commerce publishes it `required`: the Shell signs it into the route's company, which the binding must be
  // registered for.
  expect(groups.bindings).toContainEqual({
    companyScoped: true,
    identity: 'integration',
    purpose: 'commerce.customer-context.api.customer-group-definition-source@1',
    workloads: ['commerce.customer-context.source-read'],
  });
  // Customer reads use native recipients, not external aliases of their workloads.
  const page = requiredOnlyPlan('adminCustomers', contracts);
  const exported = requiredOnlyPlan('adminCustomers', contracts, true, () => true);
  for (const plan of [page, exported]) {
    expect(plan.refusals).toEqual([]);
    expect(plan.bindings.filter(({ identity }) => identity === 'executor')).toEqual([]);
    const check = 'privacy.core.source-processing-check';
    const expected = [
      'commerce.customer-context.source-read',
      'commerce.customer-context.source-profile-proof',
      'commerce.customer-context.organization-ico-facts.read',
      'party.registry.source-read',
      check,
      'privacy.core.organization-business-check',
      ...(plan === exported ? ['privacy.core.organization-profile-ico-check'] : []),
    ];
    expect(plan.customerReadWorkloads?.toSorted()).toEqual(expected.toSorted());
    expect(symmyBindingWorkloads(plan.bindings)).toEqual(['integration.symmy-admit', 'integration.symmy-poll']);
    const holder = { apiKey: false, kind: 'system' as const, principalId: 'system', systemWorkloadKey: null };
    const holders = new Map(expected.map((key) => [key, [holder]]));
    const verify = () =>
      checkSymmyCustomerReadReceivers(plan.customerReadWorkloads ?? [], holders, { tenantId: 'tenant' });
    expect(verify()).toEqual([]);
    holders.delete(check);
    holders.set('privacy.core.communications-source-processing-check', [holder]);
    expect(verify()).toEqual([
      { code: 'native_read_receiver_not_enrolled', detail: expect.stringContaining(check), workloads: [check] },
    ]);
  }
  const eligibility = 'privacy.core.api.source-processing-eligibility';
  const admission = 'privacy.core.admit-source-processing-subjects';
  const communications = 'privacy.core.communications-source-processing-check';
  const subject = 'privacy.core.source-processing-check';
  // Leave the Action publication intact while changing only the exact operation contract.
  const installed: readonly SymmyRouteContract[] = contracts;
  const published = (entrypointKey: string, workloads?: readonly string[], schemaVersion = '2') =>
    installed.map((contract) => {
      const { manifest } = contract;
      if (manifest.module.id !== 'privacy.core') {
        return contract;
      }
      const { publicSurface } = manifest;
      const operationContracts = (publicSurface.operationContracts ?? []).flatMap((op) => {
        if (op.entrypoint.entrypointKey !== entrypointKey || op.workloadCarrier === undefined) {
          return [op];
        }
        return workloads === undefined
          ? []
          : [{ ...op, schemaVersion, workloadCarrier: { ...op.workloadCarrier, workloads } }];
      });
      return { ...contract, manifest: { ...manifest, publicSurface: { ...publicSurface, operationContracts } } };
    });
  for (const changed of [published(eligibility, [communications]), published(eligibility, [subject], '1')]) {
    expect(requiredOnlyPlan('adminCustomers', changed).refusals).toContainEqual({
      code: 'operation_not_published',
      detail: expect.stringContaining(`${eligibility}@2`),
    });
  }
  expect(
    requiredOnlyPlan('adminCustomers', published(eligibility, [communications, subject])).customerReadWorkloads,
  ).toEqual(page.customerReadWorkloads);
  expect(
    requiredOnlyPlan('customersBatch', published(admission), true, enrolling(...personPlan)).refusals,
  ).toContainEqual({
    code: 'operation_not_published',
    detail: expect.stringContaining(`${admission}@1`),
  });
  // The set is a native read of the customers route alone: the integration gains no binding and Symmy no registered
  // call for it. Nested owners may still register their own.
  const eligibilitySet = 'privacy.core.api.source-processing-eligibility-set';
  expect(
    person.bindings.filter(({ identity, purpose }) => identity === 'integration' && purpose.includes(eligibilitySet)),
  ).toEqual([]);
  expect(
    symmy?.manifest.registeredWorkloadCalls?.filter(({ entrypointKey }) => entrypointKey === eligibilitySet),
  ).toEqual([]);
  for (const changed of [
    published(eligibilitySet),
    published(eligibilitySet, [subject], '2'),
    published(eligibilitySet, ['privacy.core.source-processing-intake'], '1'),
  ]) {
    expect(requiredOnly('customersBatch', changed, enrolling(...personPlan))).toContainEqual({
      code: 'operation_not_published',
      detail: expect.stringContaining(`${eligibilitySet}@1`),
    });
  }
  // The integration carries intake authority; the native receiver runs the eligibility Read.
  const customer = symmyRouteInventoryOf('customersBatch');
  if (!Option.isOption(customer) || Option.isNone(customer)) {
    return yield* Effect.die('Missing customers inventory');
  }
  const relayed = deriveSymmyRouteBindings({
    companyScoped: true,
    contracts,
    enrolled: customer.value.operations.filter(({ caller }) => caller === 'integration'),
    inventory: customer.value,
  });
  expect(relayed.bindings.filter(({ purpose }) => purpose === `${eligibility}@2`)).toEqual([
    {
      companyScoped: true,
      identity: 'integration',
      purpose: `${eligibility}@2`,
      workloads: ['privacy.core.source-processing-intake'],
    },
    {
      companyScoped: true,
      identity: 'executor',
      purpose: `${eligibility}@2`,
      workloads: [subject],
    },
  ]);
  const exportedReads = Option.getOrThrow(symmyRouteInventoryOf('adminCustomers')).operations.map(symmyOperationName);
  expect(exportedReads).toEqual(
    expect.arrayContaining([
      'commerce.customer-context.api.customer-profile-ico@1',
      'commerce.customer-context.api.organization-customer-profile-ico@1',
      'commerce.customer-context.api.customer-profile-source-parties@1',
      'party.registry.api.source-profile-export@1',
      'party.registry.api.organization-business-name-export@1',
      'party.registry.api.source-party-search@1',
    ]),
  );
  // Only the export of a company's ICO asks for its own Privacy check.
  expect(page.customerReadWorkloads).not.toContain('privacy.core.organization-profile-ico-check');
  expect(exported.customerReadWorkloads).toContain('privacy.core.organization-profile-ico-check');
  // The stock route admits through Symmy's synchronous admission, imports through Inventory and recovers through
  // its receipt read, all without a company; Inventory publishes the import for none, so no binding of either
  // identity needs a company registration.
  const stock = requiredOnlyPlan('inventoryStockBatch', contracts, false);
  expect(stock.refusals).toEqual([]);
  expect(stock.moduleKeys).toEqual(['commerce.inventory', 'integration.symmy']);
  expect(stock.bindings).toEqual([
    {
      companyScoped: false,
      identity: 'integration',
      purpose: 'route context',
      workloads: ['integration.symmy-admit', 'integration.symmy-poll'],
    },
    {
      companyScoped: false,
      identity: 'integration',
      purpose: 'synchronous admission',
      workloads: ['integration.symmy-admit'],
    },
    {
      companyScoped: false,
      identity: 'integration',
      purpose: 'synchronous receipt',
      workloads: ['integration.symmy-admit'],
    },
    {
      companyScoped: false,
      identity: 'integration',
      purpose: 'commerce.inventory.api.source-stock-position-resolution@1',
      workloads: ['commerce.inventory.source-provision', 'commerce.inventory.source-read'],
    },
    {
      companyScoped: false,
      identity: 'executor',
      purpose: 'commerce.inventory.import-source-assertion@1',
      workloads: ['commerce.inventory.source-write'],
    },
    {
      companyScoped: false,
      identity: 'executor',
      purpose: 'commerce.inventory.api.inventory-source-import-receipt@1',
      workloads: ['commerce.inventory.source-read'],
    },
  ]);
  // import-source-assertion takes an optional company since 392ade5d25, so the company-scoped stock route is admissible.
  expect(requiredOnly('inventoryStockBatch', contracts)).toEqual([]);
  return yield* Effect.void;
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    "enrolls the customers route for a PERSON and an ORGANIZATION with contacts, addresses and the company ICO, and the membership route, on main's contracts, and the customer groups route with its definition read, and the customers read with its export",
    () => enrollmentOnMain.pipe(withStandInDatabaseClock),
    60_000,
  );

  suite.effect(
    "states every read the integration principal makes with the scope its owner's read descriptor publishes on main",
    () =>
      Effect.gen(function* scopesOnMain() {
        const published = yield* mainReadScopes;
        const reads = statedReads();
        // Every kind of read is compared, so a read kind the walk stops reaching fails here.
        expect(new Set(reads.map(({ kind }) => kind))).toEqual(new Set(['admission', 'executor', 'native', 'shell']));
        expect(scopeDrift(reads, published)).toEqual([]);
        // The comparison names a read whose stated scope its owner does not publish, and one no owner Read publishes.
        const [first] = reads;
        if (first === undefined) {
          throw new Error('expected a stated read');
        }
        const restated = first.read.legalEntityScope === 'forbidden' ? 'required' : 'forbidden';
        const owner = published.find(
          ({ entrypointKey, moduleId }) =>
            moduleId === first.read.moduleId && entrypointKey === first.read.entrypointKey,
        );
        const name = `${first.routeKey} ${first.kind} read ${first.read.moduleId} ${symmyOperationName(first.read)}`;
        expect(scopeDrift([{ ...first, read: { ...first.read, legalEntityScope: restated } }], published)).toEqual([
          `${name} states ${restated}, and its owner publishes it ${owner?.legalEntityScope ?? 'nothing'}`,
        ]);
        expect(scopeDrift([{ ...first, read: { ...first.read, schemaVersion: '0' } }], published)).toEqual([
          `${first.routeKey} ${first.kind} read ${first.read.moduleId} ${first.read.entrypointKey}@0 is published by no Read of ${first.read.moduleId}`,
        ]);
      }).pipe(withStandInDatabaseClock),
    60_000,
  );
});
