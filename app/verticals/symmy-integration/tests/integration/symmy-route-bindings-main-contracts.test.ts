import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import { NodeServices } from '@effect/platform-node';
import { Effect, Option, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

import {
  checkSymmyRouteBindings,
  deriveSymmyRouteBindings,
  symmyBindingWorkloads,
} from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRouteContract } from '../../src/ops/symmy-route-bindings.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  symmyRouteInventoryOf,
  symmyRouteRequestRefusals,
} from '../../src/ops/symmy-route-enrollment.ts';
import type { SymmyEnrollmentRouteKey, SymmyRouteInventoryOperation } from '../../src/ops/symmy-route-enrollment.ts';

const appRoot = new URL('../../../../', import.meta.url).pathname;
const decodeContracts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)),
);

/**
 * The contract of every vertical of main's reference topology, derived by the module contract generator in its own
 * owner-loading process, as the module contract check derives them: no foreign private manifest is imported here.
 */
const mainContracts = Effect.gen(function* mainContracts() {
  const program = `import { Effect, FileSystem, ManagedRuntime, Schema } from 'effect';
    import { NodeServices } from '@effect/platform-node';
    import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
    import { deriveOntosModuleDeploymentContract } from './scripts/generate-ontos-module-contract.mts';
    const runtime = ManagedRuntime.make(NodeServices.layer);
    try { const text = await runtime.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const topology = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
        verticals: Schema.Array(Schema.Struct({ id: Schema.String }))
      })))(yield* fs.readFileString('./topology/reference-topology.json'));
      const contracts = yield* Effect.forEach(topology.verticals,
        ({ id }) => deriveOntosModuleDeploymentContract({ vertical: id }), { concurrency: 1 });
      return yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)))(contracts);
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
  return yield* decodeContracts([...output].join(''));
});

/**
 * The binding plan of a company route of this kind that enrolls the operations `enrolls` picks besides the ones every
 * enrollment of it enrolls; with none picked, any enrollment of the route reaches these calls and reads.
 */
const requiredOnlyPlan = (
  routeKey: SymmyEnrollmentRouteKey,
  contracts: readonly SymmyRouteContract[],
  enrolls: (operation: SymmyRouteInventoryOperation) => boolean = () => false,
) => {
  const found = symmyRouteInventoryOf(routeKey);
  if (!Option.isOption(found) || Option.isNone(found)) {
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
    companyScoped: true,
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
) => requiredOnlyPlan(routeKey, contracts, enrolls).refusals.map(({ code, detail }) => `${code}: ${detail}`);
/** The customers route operations of these entrypoints. */
const enrolling =
  (...entrypointKeys: readonly string[]) =>
  ({ entrypointKey }: SymmyRouteInventoryOperation) =>
    entrypointKeys.includes(entrypointKey);
/** A PERSON customer: the Party create and the Retail profile. */
const personPlan = [
  'party.registry.create-party',
  'party.registry.update-party',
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

it.effect(
  "enrolls the customers route for a PERSON and an ORGANIZATION with contacts, addresses and the company ICO, and the membership route, on main's contracts, and the customer groups route with its definition read, and the customers read with its export",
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

      // Every owner a customer plan reaches registers each call its requirements name, live and on recovery.
      const person = requiredOnlyPlan('customersBatch', contracts, enrolling(...personPlan));
      expect(person.refusals).toEqual([]);
      for (const identity of ['integration', 'executor']) {
        expect(
          person.bindings.some(
            (binding) =>
              binding.identity === identity &&
              binding.workloads.includes('commerce.customer-context.source-profile-proof'),
          ),
        ).toBe(true);
      }
      expect(requiredOnly('customersBatch', contracts, enrolling(...personPlan, contact, address))).toEqual([]);
      const organization = requiredOnlyPlan('customersBatch', contracts, enrolling(...organizationPlan));
      expect(organization.refusals).toEqual([]);
      const vatWorkload = 'commerce.tax.symmy-buyer-vat-status';
      expect(organization.bindings.some(({ workloads }) => workloads.includes(vatWorkload))).toBe(false);
      const withVat = requiredOnlyPlan(
        'customersBatch',
        contracts,
        enrolling(...organizationPlan, 'commerce.tax.import-buyer-vat-status'),
      );
      expect(withVat.refusals).toEqual([]);
      for (const identity of ['executor', 'integration']) {
        expect(withVat.bindings).toContainEqual(expect.objectContaining({ identity, workloads: [vatWorkload] }));
      }
      for (const identity of ['executor', 'integration']) {
        expect(organization.bindings).toContainEqual(
          expect.objectContaining({ identity, workloads: ['integration.symmy.source-organization-facts.read'] }),
        );
      }
      expect(
        requiredOnly('customersBatch', contracts, enrolling(...organizationPlan, companyIco, contact, address)),
      ).toEqual([]);
      expect(requiredOnly('customerGroupCustomersBatch', contracts)).toEqual([]);
      // The Shell reads each group code's current definition with the integration principal before it admits.
      const groups = requiredOnlyPlan('customerGroupsBatch', contracts);
      expect(groups.refusals).toEqual([]);
      expect(groups.bindings).toContainEqual({
        identity: 'integration',
        purpose: 'commerce.customer-context.api.customer-group-definition-source@1',
        workloads: ['commerce.customer-context.source-read'],
      });
      // The customers read alone: its page is checked against Privacy and Party for each customer, relayed for the
      // integration principal, so a principal that never imports needs those workloads from this route's own plan.
      const page = requiredOnlyPlan('adminCustomers', contracts);
      const exported = requiredOnlyPlan('adminCustomers', contracts, () => true);
      for (const plan of [page, exported]) {
        expect(plan.refusals).toEqual([]);
        expect(plan.bindings.filter(({ identity }) => identity === 'executor')).toEqual([]);
        const check = 'privacy.core.source-processing-check';
        const expected = [
          'integration.symmy-admit',
          'integration.symmy-poll',
          'commerce.customer-context.source-read',
          'commerce.customer-context.source-profile-proof',
          'commerce.customer-context.organization-ico-facts.read',
          'party.registry.source-read',
          check,
          'privacy.core.organization-business-check',
          ...(plan === exported ? ['privacy.core.organization-profile-ico-check'] : []),
        ];
        expect(symmyBindingWorkloads(plan.bindings).toSorted()).toEqual(expected.toSorted());
        const principalId = 'integration';
        const holder = { apiKey: true, kind: 'integration' as const, principalId, systemWorkloadKey: null };
        const holders = new Map(
          expected.filter((key) => key !== 'integration.symmy-admit').map((key) => [key, [holder]]),
        );
        const verify = () => checkSymmyRouteBindings({ bindings: plan.bindings, holders, principalId }).refusals;
        expect(verify()).toEqual([]);
        holders.delete(check);
        holders.set('privacy.core.communications-source-processing-check', [holder]);
        expect(verify()).toEqual([{ code: 'integration_binding_missing', detail: expect.stringContaining(check) }]);
      }
      const eligibility = 'privacy.core.api.source-processing-eligibility';
      const admission = 'privacy.core.admit-source-processing-subject';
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
      expect(requiredOnlyPlan('adminCustomers', published(eligibility, [communications, subject])).bindings).toEqual(
        page.bindings,
      );
      expect(
        requiredOnlyPlan('customersBatch', published(admission), enrolling(...personPlan)).refusals,
      ).toContainEqual({
        code: 'operation_not_published',
        detail: expect.stringContaining(`${admission}@1`),
      });
      // The relayed requirement is shared by admission and CURRENT. Registered live/worker calls are separate.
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
      expect(relayed.bindings.filter(({ purpose }) => purpose === `${eligibility}@2`)).toHaveLength(1);
      const exportedReads = exported.bindings.map(({ purpose }) => purpose);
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
      expect(symmyBindingWorkloads(page.bindings)).not.toContain('privacy.core.organization-profile-ico-check');
      expect(symmyBindingWorkloads(exported.bindings)).toContain('privacy.core.organization-profile-ico-check');
      return yield* Effect.void;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
