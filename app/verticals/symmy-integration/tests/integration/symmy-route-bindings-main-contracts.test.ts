import { LEGAL_ENTITY_SCOPES, OntosModuleDeploymentContractSchema, OntosModuleIdSchema } from '@app/core-runtime';
import { NodeServices } from '@effect/platform-node';
import { Effect, Option, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

import type { deriveOntosModuleReadScopes } from '../../../../scripts/generate-ontos-module-contract.mts';
import { SymmyRouteContextRequestSchema } from '../../shared/apis/symmy-route-context.ts';
import { deriveSymmyRouteBindings } from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRouteContract } from '../../src/ops/symmy-route-bindings.ts';
import { symmyOperationName, symmyRouteInventoryOf } from '../../src/ops/symmy-route-enrollment.ts';
import type {
  SymmyEnrollmentRouteKey,
  SymmyRouteAdmissionRead,
  SymmyRouteInventoryOperation,
} from '../../src/ops/symmy-route-enrollment.ts';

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
  return deriveSymmyRouteBindings({
    companyScoped,
    contracts,
    enrolled: inventory.operations.filter((operation) => operation.required || enrolls(operation)),
    inventory,
  });
};
/** The refusals of that route, live and on recovery: any such enrollment of it is refused for each of them. */
const requiredOnly = (
  routeKey: SymmyEnrollmentRouteKey,
  contracts: readonly SymmyRouteContract[],
  enrolls?: (operation: SymmyRouteInventoryOperation) => boolean,
) => requiredOnlyPlan(routeKey, contracts, true, enrolls).refusals.map(({ code, detail }) => `${code}: ${detail}`);
/** The customers route operations of these entrypoints. */
const enrolling =
  (...entrypointKeys: readonly string[]) =>
  ({ entrypointKey }: SymmyRouteInventoryOperation) =>
    entrypointKeys.includes(entrypointKey);
/** A PERSON customer: the Party create and the Retail profile. */
const personPlan = ['party.registry.create-party', 'commerce.customer-context.ensure-retail-customer-profile'];
/** An ORGANIZATION customer: the Party create, the Counterparty onboarding and the purchasing profile. */
const organizationPlan = [
  'party.registry.create-party',
  'party.registry.counterparty-customer-onboard',
  'commerce.customer-context.create-counterparty-purchasing-profile',
];
const contact = 'party.registry.add-contact-point';
const address = 'commerce.customer-context.add-saved-address';
const companyIco = 'commerce.customer-context.change-organization-customer-profile-ico';

it.effect(
  "enrolls the customers route for a PERSON and an ORGANIZATION with contacts, addresses and the company ICO, and the membership route, on main's contracts, and the customer groups route with its definition read",
  () =>
    Effect.gen(function* enrolledOnMain() {
      const contracts = yield* mainContracts;
      // Admission requires both the eligibility Read and the admission Action as operation contracts. An Action in
      // publicSurface.actions alone is callable over HTTP but cannot satisfy requireModuleOperation.
      const symmy = contracts.find(({ manifest }) => manifest.module.id === 'integration.symmy');
      const intakeRequirements = (symmy?.manifest.requirements?.operations ?? []).filter(
        ({ entrypointKey, provider }) =>
          entrypointKey === 'integration.symmy.admit-symmy-job' && provider.moduleId === 'privacy.core',
      );
      expect(intakeRequirements).toHaveLength(2);
      for (const { provider } of intakeRequirements) {
        const owner = contracts.find(({ manifest }) => manifest.module.id === provider.moduleId);
        expect(
          owner?.manifest.publicSurface.operationContracts?.some(
            ({ entrypoint, schemaVersion }) =>
              entrypoint.entrypointKey === provider.entrypointKey && schemaVersion === provider.schemaVersion,
          ),
        ).toBe(true);
      }
      expect(requiredOnly('customersBatch', contracts)).toEqual([]);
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
      expect(requiredOnly('customersBatch', contracts, enrolling(...organizationPlan))).toEqual([]);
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
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);

/** One read the integration principal makes, where the inventory states it, with the scope it states. */
interface StatedRead {
  readonly kind: 'admission' | 'executor' | 'shell';
  readonly read: SymmyRouteAdmissionRead;
  readonly routeKey: SymmyEnrollmentRouteKey;
}
/**
 * Every read the integration principal makes for any route kind, as its inventory states it: the Shell reads of the
 * route's dispatch, the admission reads, and the reads the Shell makes before it admits an executor operation.
 */
const statedReads = (): readonly StatedRead[] =>
  SymmyRouteContextRequestSchema.fields.routeKey.literals.flatMap((routeKey) => {
    const found = symmyRouteInventoryOf(routeKey);
    if (!Option.isOption(found) || Option.isNone(found)) {
      return [];
    }
    const { admissionOperations = [], operations } = found.value;
    return [
      ...operations.flatMap((operation) =>
        operation.caller === 'integration' ? [{ kind: 'shell' as const, read: operation, routeKey }] : [],
      ),
      ...admissionOperations
        .filter(({ access }) => access === 'read')
        .map((read) => ({ kind: 'admission' as const, read, routeKey })),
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

it.effect(
  "states every read the integration principal makes with the scope its owner's read descriptor publishes on main",
  () =>
    Effect.gen(function* scopesOnMain() {
      const published = yield* mainReadScopes;
      const reads = statedReads();
      // Every kind of read is compared, so a read kind the walk stops reaching fails here.
      expect(new Set(reads.map(({ kind }) => kind))).toEqual(new Set(['admission', 'executor', 'shell']));
      expect(scopeDrift(reads, published)).toEqual([]);
      // The comparison names a read whose stated scope its owner does not publish, and one no owner Read publishes.
      const [first] = reads;
      if (first === undefined) {
        throw new Error('expected a stated read');
      }
      const restated = first.read.legalEntityScope === 'forbidden' ? 'required' : 'forbidden';
      const owner = published.find(
        ({ entrypointKey, moduleId }) => moduleId === first.read.moduleId && entrypointKey === first.read.entrypointKey,
      );
      const name = `${first.routeKey} ${first.kind} read ${first.read.moduleId} ${symmyOperationName(first.read)}`;
      expect(scopeDrift([{ ...first, read: { ...first.read, legalEntityScope: restated } }], published)).toEqual([
        `${name} states ${restated}, and its owner publishes it ${owner?.legalEntityScope ?? 'nothing'}`,
      ]);
      expect(scopeDrift([{ ...first, read: { ...first.read, schemaVersion: '0' } }], published)).toEqual([
        `${first.routeKey} ${first.kind} read ${first.read.moduleId} ${first.read.entrypointKey}@0 is published by no Read of ${first.read.moduleId}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
