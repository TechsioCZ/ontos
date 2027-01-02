import type { WorkloadBindingHolder } from '@app/core-runtime/access/enforcement';
import { Array as EffectArray, Option, Order } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { symmyCustomerExportHops } from '../../shared/domain/symmy-route-workload-policy.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import {
  SYMMY_JOB_KEY,
  checkSymmyRouteBindings,
  deriveSymmyRouteBindings,
  symmyBindingWorkloads,
  symmyCallInMode,
} from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRequiredBinding, SymmyRouteContract } from '../../src/ops/symmy-route-bindings.ts';
import { symmyRouteInventoryOf } from '../../src/ops/symmy-route-enrollment.ts';
import type { SymmyEnrollmentRouteKey, SymmyRouteInventory } from '../../src/ops/symmy-route-enrollment.ts';

const admit = 'integration.symmy-admit';
const poll = 'integration.symmy-poll';
const productImport = 'commerce.catalog.symmy-product-import';
const productRead = 'commerce.catalog.symmy-product-read';
const groupRead = 'pricing.price-group-catalog.source-read';
const nestedWrite = 'pricing.price-group-catalog.source-write';
const nestedRecovery = 'pricing.price-group-catalog.recovery-read';
const integrationId = '11111111-1111-4111-8111-111111111111';
const systemId = '22222222-2222-4222-8222-222222222222';
const otherSystemId = '33333333-3333-4333-8333-333333333333';
const company = '44444444-4444-4444-8444-444444444444';

type Surface = SymmyRouteContract['manifest']['publicSurface'];
type Calls = NonNullable<SymmyRouteContract['manifest']['registeredWorkloadCalls']>;
type Requirement = NonNullable<SymmyRouteContract['manifest']['requirements']>['operations'][number];
/** The installed module of each app a test call is addressed to. */
const modules = new Map([
  ['assortment', 'commerce.assortment'],
  ['catalog', 'commerce.catalog'],
  ['commerce-customer-context', 'commerce.customer-context'],
  ['commerce-market-catalog', 'commerce.market-catalog'],
  ['inventory', 'commerce.inventory'],
  ['party-registry', 'party.registry'],
  ['price-group-catalog', 'pricing.price-group-catalog'],
  ['pricing', 'commerce.pricing'],
  ['privacy', 'privacy.core'],
  ['tax', 'commerce.tax'],
]);
/** The requirements by which an operation names the operations its calls reach, as an owner manifest declares them. */
const requires = (entrypointKey: string, calls: readonly Calls[number][]): Requirement[] =>
  calls.map((call) => ({
    entrypointKey,
    key: `${entrypointKey}.requirement.${call.entrypointKey}`,
    provider: {
      entrypointKey: call.entrypointKey,
      moduleId: modules.get(call.audience) ?? call.audience,
      schemaVersion: call.schemaVersion,
    },
  }));
const contract = (
  appId: string,
  moduleId: string,
  surface: Partial<Surface>,
  calls: Calls = [],
  operations: readonly Requirement[] = [],
): SymmyRouteContract => ({
  deployment: { appId, buildMarker: 'route-bindings-test' },
  manifest: {
    module: { id: moduleId },
    publicSurface: { actions: surface.actions ?? [], operationContracts: surface.operationContracts ?? [] },
    registeredWorkloadCalls: calls,
    requirements: { intrinsic: [], operations },
  },
});
const carrier = (
  entrypointKey: string,
  workloads: readonly string[],
  declarationKey = `${entrypointKey}.read`,
  schemaVersion = '1',
) => ({
  entrypoint: { access: 'read', entrypointKey },
  schemaVersion,
  workloadCarrier: { declarationKey, workloads },
});
const customerExportCalls = (consumer: string): Calls =>
  symmyCustomerExportHops
    .filter((hop) => hop.consumer === consumer)
    .map((hop) => ({
      audience: hop.audience,
      declarationKey: hop.declaration,
      entrypointKey: hop.operation,
      jobKey: SYMMY_JOB_KEY,
      legalEntityScope: 'required',
      schemaVersion: hop.schemaVersion,
      sourceWorkloadKey: hop.sourceWorkload,
      workloadKey: hop.workload,
    }));
const customerExportRequirements = (consumer: string): Requirement[] =>
  symmyCustomerExportHops
    .filter((hop) => hop.consumer === consumer)
    .map((hop) => ({
      entrypointKey: hop.sourceOperation,
      key: hop.requirement,
      provider: { entrypointKey: hop.operation, moduleId: hop.destination, schemaVersion: hop.schemaVersion },
    }));

/**
 * The receiving side of every call Symmy registers for one entrypoint, exactly as Symmy registers it: from its job
 * worker, or from its synchronous admission.
 */
const received = (entrypointKey: string, sync = false) =>
  symmyIntegrationRegisteredWorkloadCalls.filter(
    (call) => call.entrypointKey === entrypointKey && (sync ? 'sourceActionKey' in call : 'workerKey' in call),
  );
const receivingAction = (entrypointKey: string, sync = false) =>
  received(entrypointKey, sync).map((call) => ({
    accessDeclaration: { key: call.declarationKey },
    accessWorkload: { workloads: [call.workloadKey] },
    entrypoint: { entrypointKey },
    legalEntityScope: call.legalEntityScope,
    schemaVersion: call.schemaVersion,
  }));
/** Pricing takes a price alone or with others in one call, and the job worker may send either. */
const receivingPrices = [
  ...receivingAction('commerce.pricing.define-price'),
  ...receivingAction('commerce.pricing.define-prices-bulk'),
];
const receivingRead = (entrypointKey: string, sync = false) =>
  received(entrypointKey, sync)
    .slice(0, 1)
    .map((call) => carrier(entrypointKey, [call.workloadKey], call.declarationKey));

/** Symmy as installed: its carriers, the calls it declares and the job requirements naming them. */
const symmyWith = (calls: Calls, operations: readonly Requirement[]) =>
  contract(
    'symmy-integration',
    'integration.symmy',
    {
      actions: [
        {
          accessWorkload: { workloads: [admit] },
          entrypoint: { entrypointKey: 'integration.symmy.admit-symmy-job' },
          schemaVersion: '1',
        },
      ],
      operationContracts: [
        carrier('integration.symmy.api.symmy-route-context', [admit, poll]),
        carrier('integration.symmy.api.symmy-job-status', [poll]),
      ],
    },
    calls,
    operations,
  );
const jobCalls = symmyIntegrationRegisteredWorkloadCalls.filter(symmyCallInMode('job'));
const symmy = symmyWith(symmyIntegrationRegisteredWorkloadCalls, requires(SYMMY_JOB_KEY, jobCalls));
const nestedCall = {
  audience: 'price-group-catalog',
  declarationKey: 'pricing.price-group-catalog.nested.read',
  entrypointKey: 'pricing.price-group-catalog.api.nested',
  jobKey: SYMMY_JOB_KEY,
  legalEntityScope: 'forbidden' as const,
  schemaVersion: '1',
  sourceWorkloadKey: productImport,
  workloadKey: nestedWrite,
};
const nestedRecoveryCall = {
  ...nestedCall,
  allowRecoverySource: true,
  declarationKey: 'pricing.price-group-catalog.nested-recovery.read',
  entrypointKey: 'pricing.price-group-catalog.api.nested-recovery',
  sourceWorkloadKey: productRead,
  workloadKey: nestedRecovery,
};
const catalog = contract(
  'catalog',
  'commerce.catalog',
  {
    actions: [
      ...receivingAction('commerce.catalog.create-product'),
      ...receivingAction('commerce.catalog.create-products-bulk'),
    ],
    operationContracts: [
      ...receivingRead('commerce.catalog.api.catalog-source-products'),
      ...receivingRead('commerce.catalog.api.create-product-recovery'),
    ],
  },
  [nestedCall, nestedRecoveryCall],
  [
    ...requires('commerce.catalog.create-product', [nestedCall]),
    ...requires('commerce.catalog.api.create-product-recovery', [nestedRecoveryCall]),
  ],
);
const priceGroups = contract('price-group-catalog', 'pricing.price-group-catalog', {
  operationContracts: [
    carrier('pricing.price-group-catalog.api.price-group-source-associations', [groupRead]),
    carrier(nestedCall.entrypointKey, [nestedWrite], nestedCall.declarationKey),
    carrier(nestedRecoveryCall.entrypointKey, [nestedRecovery], nestedRecoveryCall.declarationKey),
  ],
});

/** The Privacy source processing check Commerce customer context makes for a membership write, as main registers it. */
const privacyIntake = 'privacy.core.source-processing-intake';
const privacyCheck = {
  audience: 'privacy',
  declarationKey: 'privacy.core.source-processing-eligibility.read',
  entrypointKey: 'privacy.core.api.source-processing-eligibility',
  jobKey: SYMMY_JOB_KEY,
  legalEntityScope: 'required' as const,
  schemaVersion: '2',
  sourceWorkloadKey: 'commerce.customer-context.source-write',
  workloadKey: 'privacy.core.source-processing-check',
};

/** Pricing publishing only the source reads named, under the Pricing source read workload. */
const pricingReading = (published: readonly string[]) =>
  contract('pricing', 'commerce.pricing', {
    operationContracts: published.map((entrypointKey) => carrier(entrypointKey, ['commerce.pricing.source-read'])),
  });

const inventoryOf = (routeKey: SymmyEnrollmentRouteKey): SymmyRouteInventory => {
  const found = symmyRouteInventoryOf(routeKey);
  if (Option.isNone(found)) {
    throw new Error(`expected the ${routeKey} inventory`);
  }
  return found.value;
};
const products = () => inventoryOf('productsBatch');
const enrolledOf = (routeKey: SymmyEnrollmentRouteKey, entrypointKeys: readonly string[]) => {
  const enrolled = new Set(entrypointKeys);
  return inventoryOf(routeKey).operations.filter(({ entrypointKey }) => enrolled.has(entrypointKey));
};
const enrolledProducts = () =>
  enrolledOf('productsBatch', [
    'commerce.catalog.create-product',
    'pricing.price-group-catalog.api.price-group-source-associations',
  ]);
/** The worker call of the Catalog Product create, as Symmy declares it. */
const createProduct = (call: Calls[number]) =>
  call.entrypointKey === 'commerce.catalog.create-product' && 'workerKey' in call;
/** The bindings of a products route that enrolls only the Pricing define. */
const definePrices = (contracts: readonly SymmyRouteContract[]) =>
  deriveSymmyRouteBindings({
    companyScoped: true,
    contracts,
    enrolled: enrolledOf('productsBatch', ['commerce.pricing.define-price']),
    inventory: products(),
  });
const derive = (contracts: readonly SymmyRouteContract[]) =>
  deriveSymmyRouteBindings({ companyScoped: true, contracts, enrolled: enrolledProducts(), inventory: products() });
/** Each binding of a plan with whether its calls run in the route's company. */
const scoped = ({ bindings }: { readonly bindings: readonly SymmyRequiredBinding[] }) =>
  bindings.map(
    ({ companyScoped, identity, workloads }) => `${identity} ${workloads.join(' | ')}: ${String(companyScoped)}`,
  );
const workloadsOf = (bindings: readonly SymmyRequiredBinding[], identity: SymmyRequiredBinding['identity']) =>
  bindings.filter((binding) => binding.identity === identity).map(({ workloads }) => workloads.join(' | '));
/** The bindings of a read route of this kind for a company, enrolling every read of its inventory. */
const readRoute = (routeKey: SymmyEnrollmentRouteKey, contracts: readonly SymmyRouteContract[]) => {
  const inventory = inventoryOf(routeKey);
  return deriveSymmyRouteBindings({ companyScoped: true, contracts, enrolled: inventory.operations, inventory });
};
/** The refusals of a plan whose every workload the integration principal holds, registered for the company as named. */
const integrationRefusals = (bindings: readonly SymmyRequiredBinding[], companyRegistration: 'binding' | 'none') =>
  checkSymmyRouteBindings({
    bindings,
    holders: new Map(
      symmyBindingWorkloads(bindings).map(
        (workload) =>
          [
            workload,
            [
              {
                apiKey: true,
                companyRegistration,
                kind: 'integration' as const,
                principalId: integrationId,
                systemWorkloadKey: null,
              },
            ],
          ] as const,
      ),
    ),
    legalEntityId: company,
    principalId: integrationId,
  }).refusals;

const unpublished = (entrypointKeys: readonly string[], published: readonly string[]) =>
  deriveSymmyRouteBindings({
    companyScoped: true,
    contracts: [symmy, pricingReading(published), priceGroups],
    enrolled: enrolledOf('priceListPricesBatch', entrypointKeys),
    inventory: inventoryOf('priceListPricesBatch'),
  }).refusals.filter(({ code }) => code === 'operation_not_published');

describe('Symmy route bindings', () => {
  it('derives the integration and executor bindings of a route from the active composition', () => {
    const plan = derive([symmy, catalog, priceGroups]);
    expect(plan.refusals).toEqual([]);
    expect(plan.moduleKeys).toEqual(['commerce.catalog', 'integration.symmy', 'pricing.price-group-catalog']);
    expect(workloadsOf(plan.bindings, 'integration')).toEqual([`${admit} | ${poll}`, admit, poll, groupRead]);
    expect(workloadsOf(plan.bindings, 'executor')).toEqual([
      productImport,
      nestedWrite,
      productRead,
      nestedRecovery,
      SYMMY_JOB_KEY,
    ]);
    expect(symmyBindingWorkloads(plan.bindings)).toContain(nestedRecovery);
  });

  it('refuses a route whose calls or reads the active composition does not publish', () => {
    const plan = derive([symmy, priceGroups]);
    // The creation, its bulk form, its recovery and the source lookup.
    expect(plan.refusals.map(({ code }) => code)).toEqual([
      'operation_not_published',
      'operation_not_published',
      'operation_not_published',
      'operation_not_published',
    ]);
    expect(derive([symmy, catalog]).refusals.map(({ code }) => code)).toEqual([
      'operation_not_published',
      'operation_not_published',
      'operation_not_published',
    ]);
  });

  it("takes Symmy's own workloads from its descriptors, as its deployed reads publish no carrier", () => {
    const deployed = (reads: readonly string[]) =>
      contract(
        'symmy-integration',
        'integration.symmy',
        {
          actions: [
            {
              accessWorkload: { workloads: [admit] },
              entrypoint: { entrypointKey: 'integration.symmy.admit-symmy-job' },
              schemaVersion: '1',
            },
          ],
          operationContracts: reads.map((entrypointKey) => ({ entrypoint: { entrypointKey }, schemaVersion: '1' })),
        },
        symmyIntegrationRegisteredWorkloadCalls,
        requires(SYMMY_JOB_KEY, jobCalls),
      );
    const plan = derive([
      deployed(['integration.symmy.api.symmy-route-context', 'integration.symmy.api.symmy-job-status']),
      catalog,
      priceGroups,
    ]);
    expect(plan.refusals).toEqual([]);
    expect(workloadsOf(plan.bindings, 'integration').slice(0, 3)).toEqual([`${admit} | ${poll}`, admit, poll]);
    expect(
      derive([deployed(['integration.symmy.api.symmy-route-context']), catalog, priceGroups]).refusals,
    ).toMatchObject([
      {
        code: 'operation_not_published',
      },
    ]);
  });

  it('refuses a call the deployed Symmy does not declare, even when its receiver publishes it', () => {
    const undeclared = symmyWith(
      symmyIntegrationRegisteredWorkloadCalls.filter((call) => !createProduct(call)),
      requires(SYMMY_JOB_KEY, jobCalls),
    );
    expect(derive([undeclared, catalog, priceGroups]).refusals).toMatchObject([
      {
        code: 'call_not_declared',
      },
    ]);
    const unrequired = symmyWith(
      symmyIntegrationRegisteredWorkloadCalls,
      requires(
        SYMMY_JOB_KEY,
        jobCalls.filter((call) => !createProduct(call)),
      ),
    );
    expect(derive([unrequired, catalog, priceGroups]).refusals).toMatchObject([
      {
        code: 'call_not_declared',
      },
    ]);
  });

  it('asks only for the nested calls the owner names for the enrolled operation, not for its whole workload', () => {
    const sourceWrite = privacyCheck.sourceWorkloadKey;
    const compatibility = {
      ...privacyCheck,
      audience: 'price-group-catalog',
      declarationKey: 'pricing.price-group-catalog.price-group.read.compatibility',
      entrypointKey: 'pricing.price-group-catalog.api.validate-price-group-compatibility',
      legalEntityScope: 'forbidden' as const,
      workloadKey: groupRead,
    };
    const customerContext = contract(
      'commerce-customer-context',
      'commerce.customer-context',
      {
        actions: receivingAction('commerce.customer-context.apply-customer-group-membership-source'),
        operationContracts: [
          ...receivingRead('commerce.customer-context.api.customer-group-definition-source'),
          ...receivingRead('commerce.customer-context.api.customer-profile-source'),
          ...receivingRead('commerce.customer-context.api.customer-group-membership-source-receipt'),
        ],
      },
      [privacyCheck, compatibility],
      [
        ...requires('commerce.customer-context.apply-customer-group-membership-source', [privacyCheck]),
        ...requires('commerce.customer-context.assign-customer-price-group', [compatibility]),
      ],
    );
    const privacy = contract('privacy', 'privacy.core', {
      operationContracts: [
        carrier(
          privacyCheck.entrypointKey,
          [privacyCheck.workloadKey, privacyIntake],
          privacyCheck.declarationKey,
          privacyCheck.schemaVersion,
        ),
        carrier(
          'privacy.core.admit-source-processing-subjects',
          [privacyCheck.workloadKey, privacyIntake],
          'privacy.core.source-processing-subject.admit',
        ),
      ],
    });
    const compatibilityReceiver = contract('price-group-catalog', 'pricing.price-group-catalog', {
      operationContracts: [carrier(compatibility.entrypointKey, [groupRead], compatibility.declarationKey)],
    });
    const membership = inventoryOf('customerGroupCustomersBatch');
    const plan = deriveSymmyRouteBindings({
      companyScoped: true,
      contracts: [symmy, customerContext, privacy, compatibilityReceiver],
      enrolled: membership.operations,
      inventory: membership,
    });
    expect(plan.refusals).toEqual([]);
    expect(plan.moduleKeys).toEqual(['commerce.customer-context', 'integration.symmy', 'privacy.core']);
    expect(workloadsOf(plan.bindings, 'executor')).toEqual([
      sourceWrite,
      privacyCheck.workloadKey,
      'commerce.customer-context.source-read',
      SYMMY_JOB_KEY,
    ]);
    expect(symmyBindingWorkloads(plan.bindings)).not.toContain(groupRead);
  });

  it('serves the Privacy set check of a customers route by its native receiver, without a binding of its own', () => {
    const inventory = inventoryOf('customersBatch');
    const setKey = 'privacy.core.api.source-processing-eligibility-set';
    const setRequirement: Requirement = {
      entrypointKey: 'integration.symmy.admit-symmy-job',
      key: 'integration.symmy.requirement.customer-intake-privacy-set',
      provider: { entrypointKey: setKey, moduleId: 'privacy.core', schemaVersion: '1' },
    };
    const setCarrier = (workloads: readonly string[], schemaVersion = '1') =>
      carrier(setKey, workloads, 'privacy.core.source-processing-eligibility-set.read', schemaVersion);
    const published = setCarrier([privacyCheck.workloadKey]);
    const plan = (
      requirements: readonly Requirement[],
      sets: NonNullable<Surface['operationContracts']>,
      route = inventory,
    ) =>
      deriveSymmyRouteBindings({
        companyScoped: true,
        contracts: [
          symmyWith(symmyIntegrationRegisteredWorkloadCalls, [...requires(SYMMY_JOB_KEY, jobCalls), ...requirements]),
          contract('privacy', 'privacy.core', {
            operationContracts: [
              carrier(
                privacyCheck.entrypointKey,
                [privacyCheck.workloadKey, privacyIntake],
                privacyCheck.declarationKey,
                privacyCheck.schemaVersion,
              ),
              carrier('privacy.core.admit-source-processing-subjects', [privacyIntake]),
              ...sets,
            ],
          }),
        ],
        // The intake checks alone: no owner operation is enrolled, so no other owner is reached.
        enrolled: [],
        inventory: route,
      });
    const served = plan([setRequirement], [published]);
    expect(served.refusals).toEqual([]);
    expect(served.moduleKeys).toEqual(['integration.symmy', 'privacy.core']);
    const { nativeReads: _nativeReads, ...singleOnly } = inventory;
    expect(served.bindings).toEqual(plan([], [], singleOnly).bindings);
    expect(workloadsOf(served.bindings, 'integration')).not.toContain(privacyCheck.workloadKey);
    expect(workloadsOf(served.bindings, 'executor')).toEqual([privacyCheck.workloadKey, SYMMY_JOB_KEY]);
    // Without its receiver the route is refused, whatever the integration principal holds.
    expect(integrationRefusals(served.bindings, 'binding')).toContainEqual(
      expect.objectContaining({ code: 'executor_binding_missing', workloads: [privacyCheck.workloadKey] }),
    );

    const provided = (provider: Partial<Requirement['provider']>): Requirement => ({
      ...setRequirement,
      provider: { ...setRequirement.provider, ...provider },
    });
    for (const requirements of [
      [],
      [setRequirement, setRequirement],
      [{ ...setRequirement, key: 'integration.symmy.requirement.customer-intake-privacy' }],
      [{ ...setRequirement, entrypointKey: SYMMY_JOB_KEY }],
      [provided({ schemaVersion: '2' })],
      [provided({ moduleId: 'party.registry' })],
      [provided({ entrypointKey: privacyCheck.entrypointKey })],
    ]) {
      expect(plan(requirements, [published]).refusals.map(({ code }) => code)).toEqual(['call_not_declared']);
    }
    for (const sets of [
      [],
      [published, published],
      [setCarrier([privacyCheck.workloadKey], '2')],
      [setCarrier([privacyIntake])],
      [setCarrier(['privacy.core.communications-source-processing-check'])],
      [{ ...published, entrypoint: { access: 'write', entrypointKey: setKey } }],
    ]) {
      expect(plan([setRequirement], sets).refusals.map(({ code }) => code)).toEqual(['operation_not_published']);
    }
  });

  it('refuses by name a requirement of a reached operation its owner registers no call for', () => {
    // Pricing requires its market read for define-price but omits the call to it.
    const sourceWrite = 'commerce.pricing.source-write';
    const marketRead = {
      audience: 'commerce-market-catalog',
      declarationKey: 'commerce.market-catalog.market-catalog.read',
      entrypointKey: 'commerce.market-catalog.api.current-market-catalog',
      jobKey: SYMMY_JOB_KEY,
      legalEntityScope: 'required' as const,
      schemaVersion: '1',
      sourceWorkloadKey: sourceWrite,
      workloadKey: 'commerce.market-catalog.source-read',
    };
    const marketRequirement: Requirement = {
      entrypointKey: 'commerce.pricing.define-price',
      key: 'commerce.pricing.requirement.define-price-market',
      provider: { entrypointKey: marketRead.entrypointKey, moduleId: 'commerce.market-catalog', schemaVersion: '1' },
    };
    const pricing = (calls: Calls) =>
      contract(
        'pricing',
        'commerce.pricing',
        {
          actions: receivingPrices,
          operationContracts: receivingRead('commerce.pricing.api.price-source-result-lookup'),
        },
        calls,
        [marketRequirement],
      );
    const market = contract('commerce-market-catalog', 'commerce.market-catalog', {
      operationContracts: [carrier(marketRead.entrypointKey, [marketRead.workloadKey], marketRead.declarationKey)],
    });
    const declared = definePrices([symmy, pricing([marketRead]), market]);
    expect(declared.refusals).toEqual([]);
    expect(workloadsOf(declared.bindings, 'executor')).toContain(marketRead.workloadKey);
    expect(definePrices([symmy, pricing([]), market]).refusals).toMatchObject([{ code: 'call_not_declared' }]);
    // Two calls that would serve the requirement leave the gateway no single call to admit.
    const twice = pricing([
      marketRead,
      { ...marketRead, declarationKey: 'commerce.market-catalog.market-catalog.read-again' },
    ]);
    expect(definePrices([symmy, twice, market]).refusals).toMatchObject([
      {
        code: 'call_not_declared',
      },
    ]);
    // The call must reach the module the requirement names, not only its operation.
    const elsewhere = contract('commerce-market-catalog', 'commerce.other-market', {
      operationContracts: [carrier(marketRead.entrypointKey, [marketRead.workloadKey], marketRead.declarationKey)],
    });
    expect(definePrices([symmy, pricing([marketRead]), elsewhere]).refusals.map(({ code }) => code)).toEqual([
      'call_not_declared',
    ]);
    // A requirement the owner makes only by relaying the requester it serves needs no registered call, and one that
    // also names a registered caller still does.
    const callingAs = (callers: Requirement['callers']) =>
      contract(
        'pricing',
        'commerce.pricing',
        {
          actions: receivingPrices,
          operationContracts: receivingRead('commerce.pricing.api.price-source-result-lookup'),
        },
        [],
        [{ ...marketRequirement, callers }],
      );
    const person = { kind: 'person', legalEntityScope: 'subject' };
    expect(definePrices([symmy, callingAs([person]), market]).refusals).toEqual([]);
    expect(definePrices([symmy, callingAs([person, { kind: 'registered' }]), market]).refusals).toMatchObject([
      { code: 'call_not_declared' },
    ]);
    // A requirement only a worker delivery calls relays nobody, so it keeps its registered call.
    expect(definePrices([symmy, callingAs([{ kind: 'workload' }]), market]).refusals).toMatchObject([
      { code: 'call_not_declared' },
    ]);

    // A nested owner's requirement too, as on main: Privacy requires Party's organization record facts for the check
    // Commerce customer context makes for a membership write, and registers no call to them.
    const organizationParty: Requirement = {
      entrypointKey: privacyCheck.entrypointKey,
      key: 'privacy.core.requirement.customer-intake-organization-party',
      provider: {
        entrypointKey: 'party.registry.api.organization-record-facts',
        moduleId: 'party.registry',
        schemaVersion: '1',
      },
    };
    const customerContext = contract(
      'commerce-customer-context',
      'commerce.customer-context',
      {
        actions: receivingAction('commerce.customer-context.apply-customer-group-membership-source'),
        operationContracts: [
          ...receivingRead('commerce.customer-context.api.customer-group-definition-source'),
          ...receivingRead('commerce.customer-context.api.customer-profile-source'),
          ...receivingRead('commerce.customer-context.api.customer-group-membership-source-receipt'),
        ],
      },
      [privacyCheck],
      requires('commerce.customer-context.apply-customer-group-membership-source', [privacyCheck]),
    );
    const privacy = contract(
      'privacy',
      'privacy.core',
      {
        operationContracts: [
          carrier(
            privacyCheck.entrypointKey,
            [privacyCheck.workloadKey, privacyIntake],
            privacyCheck.declarationKey,
            privacyCheck.schemaVersion,
          ),
          carrier(
            'privacy.core.admit-source-processing-subjects',
            [privacyCheck.workloadKey, privacyIntake],
            'privacy.core.source-processing-subject.admit',
          ),
        ],
      },
      [],
      [organizationParty],
    );
    const membership = inventoryOf('customerGroupCustomersBatch');
    expect(
      deriveSymmyRouteBindings({
        companyScoped: true,
        contracts: [
          symmy,
          customerContext,
          privacy,
          contract('party-registry', 'party.registry', {
            operationContracts: [carrier(organizationParty.provider.entrypointKey, ['party.registry.source-read'])],
          }),
        ],
        enrolled: membership.operations,
        inventory: membership,
      }).refusals,
    ).toMatchObject([
      {
        code: 'call_not_declared',
      },
    ]);
  });

  it('asks the integration principal for the price reads the Shell makes for a REVISE, and only for one', () => {
    const reads = ['commerce.pricing.api.price-schedule', 'commerce.pricing.api.price-group-source-prices'];
    expect(unpublished(['commerce.pricing.revise-price'], [])).toHaveLength(
      unpublished(['commerce.pricing.revise-price'], reads).length + 2,
    );
    expect(unpublished(['commerce.pricing.define-price'], [])).toEqual(
      unpublished(['commerce.pricing.define-price'], reads),
    );
  });

  it('asks the integration principal for the Group definition read the Shell makes before it admits groups, registered for the route company', () => {
    const definitionRead = 'commerce.customer-context.api.customer-group-definition-source';
    const sourceRead = 'commerce.customer-context.source-read';
    const groupBindings = (published: readonly string[]) =>
      deriveSymmyRouteBindings({
        companyScoped: true,
        contracts: [
          symmy,
          contract('commerce-customer-context', 'commerce.customer-context', {
            operationContracts: published.map((entrypointKey) => carrier(entrypointKey, [sourceRead])),
          }),
        ],
        enrolled: enrolledOf('customerGroupsBatch', [
          'commerce.customer-context.create-customer-group',
          definitionRead,
        ]),
        inventory: inventoryOf('customerGroupsBatch'),
      });
    const reading = groupBindings([definitionRead]);
    // Commerce publishes the read `required`, so the Shell signs it into the route's company: the integration principal
    // needs one of its bindings registered for that company, or the company gate refuses the read there.
    const definitionBindings = reading.bindings.filter(({ purpose }) => purpose === `${definitionRead}@1`);
    expect(definitionBindings).toEqual([
      { companyScoped: true, identity: 'integration', purpose: `${definitionRead}@1`, workloads: [sourceRead] },
    ]);
    expect(integrationRefusals(definitionBindings, 'binding')).toEqual([]);
    expect(integrationRefusals(definitionBindings, 'none')).toMatchObject([
      {
        code: 'integration_company_registration_missing',
        workloads: [sourceRead],
      },
    ]);
    expect(reading.moduleKeys).toContain('commerce.customer-context');
    expect(groupBindings([]).refusals.map(({ code }) => code)).toContain('operation_not_published');
  });

  it('derives the bindings of a Tenant-wide stock route and admits one with a company, which Inventory imports optionally', () => {
    const syncAdmission = 'integration.symmy.admit-symmy-sync';
    const sourceWrite = 'commerce.inventory.source-write';
    const sourceRead = 'commerce.inventory.source-read';
    const syncSymmy = contract(
      'symmy-integration',
      'integration.symmy',
      {
        actions: [
          { accessWorkload: { workloads: [admit] }, entrypoint: { entrypointKey: syncAdmission }, schemaVersion: '1' },
        ],
        operationContracts: [
          carrier('integration.symmy.api.symmy-route-context', [admit, poll]),
          carrier('integration.symmy.api.symmy-sync-admission', [admit]),
        ],
      },
      symmyIntegrationRegisteredWorkloadCalls,
      requires(syncAdmission, symmyIntegrationRegisteredWorkloadCalls.filter(symmyCallInMode('sync'))),
    );
    const inventory = contract('inventory', 'commerce.inventory', {
      actions: receivingAction('commerce.inventory.import-source-assertion', true),
      operationContracts: [
        carrier(
          'commerce.inventory.api.source-stock-position-resolution',
          ['commerce.inventory.source-provision', sourceRead],
          'commerce.inventory.source-stock-position-resolution.read',
        ),
        ...receivingRead('commerce.inventory.api.inventory-source-import-receipt', true),
      ],
    });
    const stock = (companyScoped: boolean) =>
      deriveSymmyRouteBindings({
        companyScoped,
        contracts: [syncSymmy, inventory],
        enrolled: inventoryOf('inventoryStockBatch').operations,
        inventory: inventoryOf('inventoryStockBatch'),
      });
    const tenantWide = stock(false);
    expect(tenantWide.refusals).toEqual([]);
    expect(tenantWide.moduleKeys).toEqual(['commerce.inventory', 'integration.symmy']);
    // The integration calls only the route context, admission, receipt and stock-position read directly.
    expect(workloadsOf(tenantWide.bindings, 'integration')).toEqual([
      `${admit} | ${poll}`,
      admit,
      admit,
      `commerce.inventory.source-provision | ${sourceRead}`,
    ]);
    expect(tenantWide.bindings).toContainEqual({
      companyScoped: false,
      identity: 'integration',
      purpose: 'commerce.inventory.api.source-stock-position-resolution@1',
      workloads: ['commerce.inventory.source-provision', sourceRead],
    });
    // The import and its recovery through the receipt read run as the worker, and no job is executed.
    expect(workloadsOf(tenantWide.bindings, 'executor')).toEqual([sourceWrite, sourceRead]);
    // The route names no company, so neither identity needs a company registration for any binding.
    expect(tenantWide.bindings.filter(({ companyScoped }) => companyScoped)).toEqual([]);
    // import-source-assertion takes an optional company since 392ade5d25 (the staff ERP stock path runs with one).
    expect(stock(true).refusals).toEqual([]);
  });

  it('checks nested customer page receivers without granting their workloads to the integration principal', () => {
    const page = 'commerce.customer-context.api.customer-profile-source-page';
    const party = 'party.registry.api.source-person-admission';
    const proof = 'commerce.customer-context.api.source-profile-subject';
    const eligibility = privacyCheck.entrypointKey;
    const customerRead = 'commerce.customer-context.source-read';
    const nested = (
      entrypointKey: string,
      moduleId: string,
      provider: string,
      extra: Partial<Requirement> = {},
    ): Requirement => ({
      entrypointKey,
      key: `${entrypointKey}.requirement.${provider}`,
      provider: { entrypointKey: provider, moduleId, schemaVersion: provider === eligibility ? '2' : '1' },
      ...extra,
    });
    const customers = (requirements: readonly Requirement[]) =>
      contract(
        'commerce-customer-context',
        'commerce.customer-context',
        { operationContracts: [carrier(page, [customerRead]), carrier(proof, ['profile-proof'])] },
        [],
        requirements,
      );
    const parties = contract('party-registry', 'party.registry', {
      operationContracts: [carrier(party, ['party.registry.source-read']), carrier('party.unrelated', ['unrelated'])],
    });
    const privacy = contract(
      'privacy',
      'privacy.core',
      { operationContracts: [carrier(eligibility, [privacyCheck.workloadKey], undefined, '2')] },
      [],
      // The proof of the profile leads back to Commerce: the walk ends on what it already reached.
      [nested(eligibility, 'commerce.customer-context', proof), nested(eligibility, 'commerce.customer-context', page)],
    );
    const inventory = inventoryOf('adminCustomers');
    const read = (requirements: readonly Requirement[], contracts = [parties, privacy]) =>
      deriveSymmyRouteBindings({
        companyScoped: true,
        contracts: [symmy, customers(requirements), ...contracts],
        enrolled: enrolledOf('adminCustomers', [page]),
        inventory,
      });
    const requirements = [
      nested(page, 'privacy.core', eligibility),
      nested(page, 'party.registry', party, { callers: [{ kind: 'person' }] }),
      // Neither a call the owner makes only as a registered workload nor one of another operation is relayed.
      nested(page, 'party.registry', 'party.unrelated', { callers: [{ kind: 'registered' }] }),
      nested('commerce.customer-context.api.other', 'party.registry', 'party.unrelated'),
      nested(page, 'core.access', 'core.access.api.in-process'),
    ];
    const plan = read(requirements);
    expect(plan.refusals).toEqual([]);
    expect(plan.moduleKeys).toEqual([
      'commerce.customer-context',
      'integration.symmy',
      'party.registry',
      'privacy.core',
    ]);
    expect(workloadsOf(plan.bindings, 'integration')).toEqual([`${admit} | ${poll}`]);
    expect(plan.customerReadWorkloads).toEqual([
      customerRead,
      privacyCheck.workloadKey,
      'party.registry.source-read',
      'profile-proof',
    ]);
    // A read route has no executor, whoever its owners relay.
    expect(workloadsOf(plan.bindings, 'executor')).toEqual([]);
    expect(read(requirements, [parties]).refusals).toEqual([
      { code: 'operation_not_published', detail: `${eligibility}@2 is not published by privacy.core` },
    ]);
  });

  it('refuses a company-scoped call on a route that passes no company to it', () => {
    const pricing = contract('pricing', 'commerce.pricing', {
      actions: receivingPrices,
      operationContracts: receivingRead('commerce.pricing.api.price-source-result-lookup'),
    });
    const prices = (companyScoped: boolean) =>
      deriveSymmyRouteBindings({
        companyScoped,
        contracts: [symmy, pricing],
        enrolled: enrolledOf('productsBatch', ['commerce.pricing.define-price']),
        inventory: products(),
      }).refusals;
    expect(prices(true)).toEqual([]);
    // The price alone, the prices of one call, and the read that recovers them.
    expect(prices(false).map(({ code }) => code)).toEqual([
      'company_scope_required',
      'company_scope_required',
      'company_scope_required',
    ]);
  });

  it('checks every binding by name and names the executor of each workload', () => {
    const { bindings } = derive([symmy, catalog, priceGroups]);
    const both = [
      {
        apiKey: true,
        companyRegistration: 'binding' as const,
        kind: 'integration' as const,
        principalId: integrationId,
        systemWorkloadKey: null,
      },
      {
        apiKey: false,
        companyRegistration: 'binding' as const,
        kind: 'system' as const,
        principalId: systemId,
        systemWorkloadKey: SYMMY_JOB_KEY,
      },
    ];
    const holders = new Map(symmyBindingWorkloads(bindings).map((workload) => [workload, both] as const));
    const satisfied = checkSymmyRouteBindings({
      bindings,
      holders,
      legalEntityId: company,
      principalId: integrationId,
    });
    expect(satisfied.refusals).toEqual([]);
    expect(satisfied.executors.get(SYMMY_JOB_KEY)).toBe(systemId);
    expect(satisfied.executors.get(nestedRecovery)).toBe(systemId);

    const missing = new Map<string, readonly WorkloadBindingHolder[]>([...holders, [productImport, []]]);
    expect(
      checkSymmyRouteBindings({ bindings, holders: missing, legalEntityId: company, principalId: integrationId })
        .refusals,
    ).toMatchObject([
      {
        code: 'executor_binding_missing',
        workloads: [productImport],
      },
    ]);

    const independent = {
      apiKey: false,
      kind: 'system' as const,
      principalId: otherSystemId,
      systemWorkloadKey: productImport,
    };
    const withReceiver = new Map<string, readonly WorkloadBindingHolder[]>([
      ...holders,
      [productImport, [independent]],
    ]);
    const check = () =>
      checkSymmyRouteBindings({ bindings, holders: withReceiver, legalEntityId: company, principalId: integrationId });
    expect(check().refusals).toMatchObject([{ code: 'executor_binding_missing', workloads: [productImport] }]);
    withReceiver.set(productImport, [...both, independent]);
    expect(check().refusals).toEqual([]);
    expect(check().executors.get(productImport)).toBe(systemId);

    const shared = new Map<string, readonly WorkloadBindingHolder[]>([
      ...holders,
      [
        productRead,
        [
          ...both,
          {
            apiKey: false,
            companyRegistration: 'binding',
            kind: 'system',
            principalId: otherSystemId,
            systemWorkloadKey: SYMMY_JOB_KEY,
          },
        ],
      ],
    ]);
    expect(
      checkSymmyRouteBindings({
        bindings,
        holders: shared,
        legalEntityId: company,
        principalId: integrationId,
      }).refusals.map(({ code }) => code),
    ).toEqual(['executor_binding_not_unique']);

    // The route context admits either Symmy workload; the admission needs its own.
    const pollOnly = new Map<string, readonly WorkloadBindingHolder[]>([
      ...holders,
      [
        admit,
        [
          {
            apiKey: false,
            companyRegistration: 'binding',
            kind: 'system',
            principalId: systemId,
            systemWorkloadKey: SYMMY_JOB_KEY,
          },
        ],
      ],
    ]);
    expect(
      checkSymmyRouteBindings({
        bindings,
        holders: pollOnly,
        legalEntityId: company,
        principalId: integrationId,
      }).refusals,
    ).toMatchObject([{ code: 'integration_binding_missing', workloads: [admit] }]);
  });

  it('refuses a route principal without an active API-key binding, whatever workload bindings it holds', () => {
    const { bindings } = derive([symmy, catalog, priceGroups]);
    const unbound = [
      {
        apiKey: false,
        companyRegistration: 'binding' as const,
        kind: 'integration' as const,
        principalId: integrationId,
        systemWorkloadKey: null,
      },
      {
        apiKey: false,
        companyRegistration: 'binding' as const,
        kind: 'system' as const,
        principalId: systemId,
        systemWorkloadKey: SYMMY_JOB_KEY,
      },
    ];
    const holders = new Map(symmyBindingWorkloads(bindings).map((workload) => [workload, unbound] as const));
    expect(
      checkSymmyRouteBindings({ bindings, holders, legalEntityId: company, principalId: integrationId }).refusals,
    ).toMatchObject([
      {
        code: 'integration_api_key_binding_missing',
      },
    ]);
  });

  it('keeps independently enrolled receiver SYSTEM actors without requiring external aliases', () => {
    const { bindings } = derive([symmy, catalog, priceGroups]);
    const integration = {
      apiKey: true,
      companyRegistration: 'binding' as const,
      kind: 'integration' as const,
      principalId: integrationId,
      systemWorkloadKey: null,
    };
    const systemOf = (workload: string) => (workload === productRead ? otherSystemId : systemId);
    const holders = new Map(
      symmyBindingWorkloads(bindings).map(
        (workload) =>
          [
            workload,
            [
              ...(bindings.some((binding) => binding.identity === 'integration' && binding.workloads.includes(workload))
                ? [integration]
                : []),
              {
                apiKey: false,
                companyRegistration: 'binding' as const,
                kind: 'system' as const,
                principalId: systemOf(workload),
                systemWorkloadKey: SYMMY_JOB_KEY,
              },
            ],
          ] as const,
      ),
    );
    const checked = checkSymmyRouteBindings({ bindings, holders, legalEntityId: company, principalId: integrationId });
    expect(checked.refusals).toEqual([]);
    expect(checked.executors.get(productRead)).toBe(otherSystemId);
    expect(checked.executors.get(SYMMY_JOB_KEY)).toBe(systemId);
    expect(
      bindings.some((binding) => binding.identity === 'integration' && binding.workloads.includes(productImport)),
    ).toBe(false);
  });

  it('refuses a route principal of another kind than integration', () => {
    const { bindings } = derive([symmy, catalog, priceGroups]);
    const holders = new Map(
      symmyBindingWorkloads(bindings).map(
        (workload) =>
          [
            workload,
            [{ apiKey: true, kind: 'service' as const, principalId: integrationId, systemWorkloadKey: null }],
          ] as const,
      ),
    );
    expect(
      checkSymmyRouteBindings({ bindings, holders, legalEntityId: company, principalId: integrationId }).refusals[0],
    ).toMatchObject({
      code: 'integration_principal_not_integration',
    });
  });
  it('asks a registration only for the bindings whose calls run in the route company', () => {
    // The route context and the job poll run tenant-only and the admission in the company; the association read is
    // published `optional` since 1eb14733db, so the Shell signs it in the route company.
    // Catalog's delegated calls need only their receiving SYSTEM bindings, without a company.
    expect(scoped(derive([symmy, catalog, priceGroups]))).toEqual([
      `integration ${admit} | ${poll}: false`,
      `integration ${admit}: true`,
      `integration ${poll}: false`,
      `integration ${groupRead}: true`,
      `executor ${productImport}: false`,
      `executor ${nestedWrite}: false`,
      `executor ${productRead}: false`,
      `executor ${nestedRecovery}: false`,
      `executor ${SYMMY_JOB_KEY}: false`,
    ]);
    // Pricing's define and its recovery read are published for a company, so the executor needs both registered; the
    // job worker itself runs tenant-only. A Tenant-only route asks no registration at all.
    const pricing = contract('pricing', 'commerce.pricing', {
      actions: receivingPrices,
      operationContracts: receivingRead('commerce.pricing.api.price-source-result-lookup'),
    });
    const prices = (companyScoped: boolean) =>
      deriveSymmyRouteBindings({
        companyScoped,
        contracts: [symmy, pricing],
        enrolled: enrolledOf('productsBatch', ['commerce.pricing.define-price']),
        inventory: products(),
      });
    expect(scoped(prices(true)).filter((binding) => binding.startsWith('executor'))).toEqual([
      'executor commerce.pricing.source-write: true',
      'executor commerce.pricing.source-read: true',
      `executor ${SYMMY_JOB_KEY}: false`,
    ]);
    expect(prices(false).bindings.some(({ companyScoped }) => companyScoped)).toBe(false);
  });

  it('enrolls exactly the three private export Reads and refuses a changed, missing or companyless edge', () => {
    const exportNative = 'commerce.customer-context.customer-export';
    const customer = contract(
      'commerce-customer-context',
      'commerce.customer-context',
      {
        operationContracts: [
          carrier(
            'commerce.customer-context.api.customer-profile-export-page',
            [exportNative],
            'commerce.customer-context.customer-profile-export-page.read',
          ),
          carrier(
            'commerce.customer-context.api.customer-profile-read',
            [exportNative],
            'commerce.customer-context.customer-profile.read',
          ),
        ],
      },
      customerExportCalls('commerce.customer-context'),
      customerExportRequirements('commerce.customer-context'),
    );
    const party = contract(
      'party-registry',
      'party.registry',
      {
        operationContracts: [
          carrier(
            'party.registry.api.customer-profile-export',
            ['party.registry.customer-export'],
            'party.registry.customer-profile-export.read',
          ),
        ],
      },
      customerExportCalls('party.registry'),
      customerExportRequirements('party.registry'),
    );
    const communicationsWorkload = 'privacy.core.communications-source-processing-check';
    const privacy = contract(
      'privacy',
      'privacy.core',
      {
        operationContracts: [
          carrier(
            'privacy.core.api.source-processing-eligibility',
            [communicationsWorkload, 'privacy.core.source-processing-check'],
            'privacy.core.source-processing-eligibility.read',
            '2',
          ),
        ],
      },
      [],
      [
        {
          entrypointKey: 'privacy.core.api.source-processing-eligibility',
          key: 'privacy.core.requirement.legacy-source-person',
          provider: {
            entrypointKey: 'party.registry.api.source-person-admission',
            moduleId: 'party.registry',
            schemaVersion: '1',
          },
        },
      ],
    );
    const contracts = [symmy, customer, party, privacy];
    const plan = readRoute('adminCustomerExport', contracts);
    const communicationsOnly = contract('privacy', 'privacy.core', {
      operationContracts: [
        carrier(privacyCheck.entrypointKey, [communicationsWorkload], privacyCheck.declarationKey, '2'),
      ],
    });
    expect(readRoute('adminCustomerExport', [symmy, customer, party, communicationsOnly]).refusals).toContainEqual(
      expect.objectContaining({ code: 'call_not_declared' }),
    );
    const stalePrivacy = contract('privacy', 'privacy.core', {
      operationContracts: [
        carrier(privacyCheck.entrypointKey, [privacyCheck.workloadKey], privacyCheck.declarationKey, '1'),
      ],
    });
    expect(readRoute('adminCustomerExport', [symmy, customer, party, stalePrivacy]).refusals).toContainEqual(
      expect.objectContaining({ code: 'call_not_declared' }),
    );
    expect(plan.refusals).toEqual([]);
    expect(symmyBindingWorkloads(plan.bindings)).toEqual(['integration.symmy-customer-export']);
    expect(plan.bindings.every(({ companyScoped, identity }) => companyScoped && identity === 'integration')).toBe(
      true,
    );
    expect(plan.bindings.filter(({ identity }) => identity === 'executor')).toEqual([]);
    expect(
      EffectArray.sort(
        (plan.nativeReadReceivers ?? []).map(({ enrollment }) => enrollment.workloadKey),
        Order.String,
      ),
    ).toEqual(
      EffectArray.sort(
        [exportNative, 'party.registry.customer-export', 'privacy.core.source-processing-check'],
        Order.String,
      ),
    );
    expect((plan.nativeReadReceivers ?? []).map(({ enrollment }) => enrollment.enrollmentMode)).toEqual([
      'system',
      'system',
      'system',
    ]);
    expect(symmyBindingWorkloads(plan.bindings)).not.toContain(SYMMY_JOB_KEY);
    for (const change of [
      { schemaVersion: '2' },
      { declarationKey: 'party.registry.source-profile-export.read' },
      { audience: 'privacy' },
      { legalEntityScope: 'optional' },
      { workloadKey: 'party.registry.source-read' },
      { sourceWorkloadKey: 'commerce.customer-context.source-read' },
    ] satisfies readonly Partial<Calls[number]>[]) {
      const changed = contract(
        'commerce-customer-context',
        'commerce.customer-context',
        customer.manifest.publicSurface,
        customerExportCalls('commerce.customer-context').map((call) => ({ ...call, ...change })),
        customerExportRequirements('commerce.customer-context'),
      );
      expect(readRoute('adminCustomerExport', [symmy, changed, party, privacy]).refusals.length).toBeGreaterThan(0);
    }
    expect(readRoute('adminCustomerExport', [symmy, customer, privacy]).refusals.length).toBeGreaterThan(0);
    const inventory = inventoryOf('adminCustomerExport');
    expect(
      deriveSymmyRouteBindings({ companyScoped: false, contracts, enrolled: inventory.operations, inventory }).refusals
        .length,
    ).toBeGreaterThan(0);
  });

  it('does not borrow another workload binding company for the dedicated export original', () => {
    const workloadKey = 'integration.symmy-customer-export';
    const result = checkSymmyRouteBindings({
      bindings: [{ companyScoped: true, identity: 'integration', purpose: 'route context', workloads: [workloadKey] }],
      holders: new Map([
        [
          workloadKey,
          [
            {
              apiKey: true,
              companyRegistration: 'other_binding',
              kind: 'integration',
              principalId: integrationId,
              systemWorkloadKey: null,
            },
          ],
        ],
      ]),
      legalEntityId: company,
      principalId: integrationId,
    });
    expect(result.refusals.map(({ code }) => code)).toEqual(['integration_company_registration_missing']);
    expect(result.executors.size).toBe(0);
  });

  it('refuses customer export enrollment when its private owner graph is absent', () => {
    const exportWorkload = 'integration.symmy-customer-export';
    const nativeWorkload = 'commerce.customer-context.customer-export';
    const plan = readRoute('adminCustomerExport', [
      symmy,
      contract('commerce-customer-context', 'commerce.customer-context', {
        operationContracts: [carrier('commerce.customer-context.api.customer-profile-export-page', [nativeWorkload])],
      }),
    ]);
    expect(plan.refusals).toHaveLength(3);
    expect(scoped(plan)).toEqual([`integration ${exportWorkload}: true`]);
    expect(plan.bindings.every(({ identity }) => identity === 'integration')).toBe(true);
    expect(integrationRefusals(plan.bindings, 'none').map(({ workloads }) => workloads)).toEqual([[exportWorkload]]);
    expect(symmyBindingWorkloads(plan.bindings)).not.toContain(SYMMY_JOB_KEY);
    expect(symmyBindingWorkloads(plan.bindings)).not.toContain(admit);
    expect(symmyBindingWorkloads(plan.bindings)).not.toContain(poll);
  });

  it('asks a registration of an owner read exactly when its published scope lets it run in the company', () => {
    // The Catalog product page is published `forbidden`: the Shell reads it tenant-only on a company route too, so an
    // integration principal registered for no company is accepted.
    const productPage = 'commerce.catalog.api.catalog-source-product-page';
    const productPages = readRoute('adminProducts', [
      symmy,
      contract('catalog', 'commerce.catalog', { operationContracts: [carrier(productPage, [productRead])] }),
    ]);
    expect(productPages.refusals).toEqual([]);
    expect(scoped(productPages)).toEqual([
      `integration ${admit} | ${poll}: false`,
      `integration ${productRead}: false`,
    ]);
    expect(integrationRefusals(productPages.bindings, 'none')).toEqual([]);

    // The market read is published `required`, the currency read `forbidden`: the same unregistered principal is refused
    // for the market read alone, by name.
    const marketRead = 'commerce.market-catalog.source-read';
    const currencyRead = 'commerce.pricing.currency-read';
    const regions = readRoute('adminRegions', [
      symmy,
      contract('commerce-market-catalog', 'commerce.market-catalog', {
        operationContracts: [carrier('commerce.market-catalog.api.current-market-catalog', [marketRead])],
      }),
      contract('pricing', 'commerce.pricing', {
        operationContracts: [carrier('commerce.pricing.api.current-supported-currencies', [currencyRead])],
      }),
    ]);
    expect(regions.refusals).toEqual([]);
    expect(scoped(regions)).toEqual([
      `integration ${admit} | ${poll}: false`,
      `integration ${marketRead}: true`,
      `integration ${currencyRead}: false`,
    ]);
    expect(integrationRefusals(regions.bindings, 'none')).toMatchObject([
      {
        code: 'integration_company_registration_missing',
        workloads: [marketRead],
      },
    ]);
  });

  describe('company registrations', () => {
    const priceWrite = 'commerce.pricing.source-write';
    const routeBindings: readonly SymmyRequiredBinding[] = [
      { companyScoped: false, identity: 'integration', purpose: 'route context', workloads: [admit, poll] },
      { companyScoped: true, identity: 'integration', purpose: 'job admission', workloads: [admit] },
      { companyScoped: false, identity: 'integration', purpose: 'job read', workloads: [poll] },
      {
        companyScoped: true,
        identity: 'executor',
        purpose: 'commerce.pricing.define-price@2',
        workloads: [priceWrite],
      },
      { companyScoped: false, identity: 'executor', purpose: 'Symmy job execution', workloads: [SYMMY_JOB_KEY] },
    ];
    type Registration = NonNullable<WorkloadBindingHolder['companyRegistration']>;
    /** A holder as Core reports it: read with the company, where it is registered; read without one, nothing of it. */
    const integrationAs = (companyRegistration?: Registration): WorkloadBindingHolder =>
      companyRegistration === undefined
        ? { apiKey: true, kind: 'integration', principalId: integrationId, systemWorkloadKey: null }
        : {
            apiKey: true,
            companyRegistration,
            kind: 'integration',
            principalId: integrationId,
            systemWorkloadKey: null,
          };
    const systemAs = (companyRegistration?: Registration, principalId = systemId): WorkloadBindingHolder =>
      companyRegistration === undefined
        ? { apiKey: false, kind: 'system', principalId, systemWorkloadKey: SYMMY_JOB_KEY }
        : { apiKey: false, companyRegistration, kind: 'system', principalId, systemWorkloadKey: SYMMY_JOB_KEY };
    /** Every holder of the route's workloads; the tenant-only ones are read without the company. */
    const holdersOf = (
      admission: WorkloadBindingHolder,
      executor: readonly WorkloadBindingHolder[],
    ): ReadonlyMap<string, readonly WorkloadBindingHolder[]> =>
      new Map([
        [admit, [admission]],
        [poll, [integrationAs()]],
        [priceWrite, executor],
        [SYMMY_JOB_KEY, [systemAs()]],
      ]);
    /** The refusals of the route enrolled for the company. */
    const check = (holders: ReadonlyMap<string, readonly WorkloadBindingHolder[]>) =>
      checkSymmyRouteBindings({ bindings: routeBindings, holders, legalEntityId: company, principalId: integrationId })
        .refusals;

    it('accepts the registrations the company gate admits each identity by, and asks none of a tenant-only call', () => {
      expect(check(holdersOf(integrationAs('binding'), [systemAs('binding')]))).toEqual([]);
      // The integration principal calls directly, so a registration of another of its bindings admits it too.
      expect(check(holdersOf(integrationAs('other_binding'), [systemAs('binding')]))).toEqual([]);
      // A Tenant-only route reads no company and needs no registration.
      expect(
        checkSymmyRouteBindings({
          bindings: routeBindings,
          holders: holdersOf(integrationAs(), [systemAs()]),
          principalId: integrationId,
        }).refusals,
      ).toEqual([]);
    });

    it('refuses a missing registration of either identity, naming the principal, the workload and the company', () => {
      expect(check(holdersOf(integrationAs('none'), [systemAs('none')]))).toMatchObject([
        {
          code: 'integration_company_registration_missing',
          workloads: [admit],
        },
        {
          code: 'executor_company_registration_missing',
        },
      ]);
      // The worker calls as a verified gateway workload, which only the binding it names admits in the company.
      expect(check(holdersOf(integrationAs('binding'), [systemAs('other_binding')])).map(({ code }) => code)).toEqual([
        'executor_company_registration_missing',
      ]);
    });

    it('keeps an ambiguous executor ambiguous, whichever of its holders is registered', () => {
      for (const [first, second] of [
        ['binding', 'none'],
        ['none', 'binding'],
        ['none', 'none'],
      ] as const) {
        const refusals = check(holdersOf(integrationAs('binding'), [systemAs(first), systemAs(second, otherSystemId)]));
        expect(refusals.map(({ code }) => code)).toEqual(['executor_binding_not_unique']);
      }
    });
  });
});
