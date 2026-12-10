import {
  OntosRegisteredWorkloadCallSchema,
  decodeOntosModuleDeploymentContract,
  extractVerticalRuntimeSafeDescriptors,
} from '@app/core-runtime';
import type { OntosRegisteredWorkloadCall, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  gatewayRegisteredOperationContractAllows,
  gatewayRegisteredWorkerOperationContractAllows,
} from '../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import type { GatewayConditionalWorkerWitness } from '../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import { withRegisteredWorkloadCalls } from '../../apps/shell-super-app/api/auth/gateway-registered-workload-calls.ts';
import { assortmentRegisteredWorkloadCalls } from '../../verticals/assortment/src/registered-workload-calls.ts';
import { catalogRegistration } from '../../verticals/catalog/vertical.registration.ts';
import { commerceCustomerContextRegisteredWorkloadCalls } from '../../verticals/commerce-customer-context/src/registered-workload-calls.ts';
import {
  productTitleCatalogDetailCall,
  productTitleCatalogInventoryCall,
} from '../../verticals/commerce-search/src/services/product-title-catalog-source.ts';
import { commerceSearchManifest } from '../../verticals/commerce-search/vertical.manifest.ts';
import { commerceSearchRegistration } from '../../verticals/commerce-search/vertical.registration.ts';
import {
  REVIEWED_REGISTERED_WORKLOAD_CALLS,
  canonicalRegisteredWorkloadCall,
  registeredWorkloadCallDrift,
  registeredWorkloadCallerIssues,
} from '../registered-workload-callers.mts';

const operationSurface = (
  operationContracts: ReturnType<typeof extractVerticalRuntimeSafeDescriptors>['operationContracts'],
) => ({
  api: [...Map.groupBy(operationContracts, ({ apiKey }) => apiKey)].map(([key, operations]) => ({
    key,
    operationKeys: operations.map(({ operationKey }) => operationKey),
  })),
  operationContracts,
});

it('bounds worker delegation to the two exact published Catalog reads, without an intrinsic dependency', () => {
  const search = extractVerticalRuntimeSafeDescriptors(commerceSearchRegistration);
  const catalog = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
  const searchBase = makeModuleContractFixture({
    appId: 'commerce-search',
    moduleId: search.moduleId,
    originatorActions: commerceSearchManifest.originatorActions,
    outboxSubscriptions: search.outboxSubscriptions,
  });
  const catalogBase = makeModuleContractFixture({ appId: 'catalog', moduleId: catalog.moduleId });
  const source = decodeOntosModuleDeploymentContract({
    ...searchBase,
    manifest: {
      ...searchBase.manifest,
      publicSurface: {
        ...searchBase.manifest.publicSurface,
        ...operationSurface(search.operationContracts),
        actions: search.actions,
      },
      registeredWorkloadCalls: commerceSearchManifest.registeredWorkloadCalls,
      requirements: search.requirements,
    },
  });
  const destination = decodeOntosModuleDeploymentContract({
    ...catalogBase,
    manifest: {
      ...catalogBase.manifest,
      publicSurface: { ...catalogBase.manifest.publicSurface, ...operationSurface(catalog.operationContracts) },
    },
  });
  const revision = 'search-rebuild-contract-test';
  const { registeredWorkloads: received } = withRegisteredWorkloadCalls(
    {
      compositionRevision: revision,
      sourceAppId: source.deployment.appId,
      sourceBuildMarker: source.deployment.buildMarker,
    },
    { composition: { revision }, contracts: [source, destination] },
  );
  // Catalog receives the two title reads and the discovery build's Catalog search source read.
  expect(received).toHaveLength(3);
  const registeredWorkloads = received?.filter(
    ({ workloadKey }) => workloadKey === 'commerce.search.product-title-projection',
  );
  expect(registeredWorkloads).toHaveLength(2);
  const [deliveryContract] = source.runtime.outboxSubscriptions;
  if (deliveryContract === undefined || registeredWorkloads === undefined) {
    throw new Error('Search must publish its projection worker and finite workload calls');
  }
  const calls = [productTitleCatalogInventoryCall, productTitleCatalogDetailCall];
  for (const call of calls) {
    const rule = registeredWorkloads.find(({ declarationKey }) => declarationKey === call.declarationKey);
    if (rule === undefined) {
      throw new Error('Catalog did not publish the exact Search workload receiver');
    }
    const witness = { ...deliveryContract, requirementKey: call.operationRequirementKey };
    const scope: Pick<TrustedPrincipalContext, 'legalEntityId'> = {};
    const admitted = (candidate: GatewayConditionalWorkerWitness, receiverRule = rule) =>
      gatewayRegisteredWorkerOperationContractAllows(source, destination, receiverRule, scope.legalEntityId, candidate);
    expect(gatewayRegisteredOperationContractAllows(source, destination, rule, scope.legalEntityId)).toBe(false);
    expect(admitted(witness)).toBe(true);
    expect(admitted({ ...witness, requirementKey: 'commerce.search.requirement.missing' })).toBe(false);
    expect(admitted({ ...witness, workerKey: 'commerce.search.other-worker' })).toBe(false);
    const siblingRule = registeredWorkloads.find(({ declarationKey }) => declarationKey !== call.declarationKey);
    if (siblingRule === undefined) {
      throw new Error('Missing second Catalog receiver');
    }
    expect(admitted(witness, siblingRule)).toBe(false);
  }
});

const projectionJob = 'commerce.search.run-search-projection-work';
const titleJob = 'commerce.search.rebuild-product-title-projection-worker';
const searchBuildSource = 'commerce.search.discovery-projection';
const assortmentBuildFacts = 'commerce.assortment.discovery-build-facts';
const customerContextBuildFacts = 'commerce.customer-context.discovery-build-facts';
const titleWorkload = 'commerce.search.product-title-projection';
const assortmentApp = 'assortment';
const customerContextApp = 'commerce-customer-context';
const searchApp = 'commerce-search';
const catalogApp = 'catalog';
const required = 'required';

const delegated = (
  call: Pick<
    OntosRegisteredWorkloadCallInput,
    'audience' | 'declarationKey' | 'entrypointKey' | 'legalEntityScope' | 'workloadKey'
  >,
  sourceWorkloadKey: string,
): OntosRegisteredWorkloadCallInput => ({ ...call, jobKey: projectionJob, schemaVersion: '1', sourceWorkloadKey });

const marketTuple = {
  audience: 'commerce-market-catalog',
  declarationKey: 'commerce.market-catalog.guest-projection-market-tuple.read',
  entrypointKey: 'commerce.market-catalog.api.guest-projection-market-tuple',
  legalEntityScope: required,
  workloadKey: customerContextBuildFacts,
} as const;
const currentApplication = {
  audience: 'storefront-registry',
  declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
  entrypointKey: 'commerce.storefront-registry.api.current-storefront-application',
  legalEntityScope: 'optional',
  workloadKey: customerContextBuildFacts,
} as const;
const discoveryCall = (
  audience: string,
  declarationKey: string,
  entrypointKey: string,
): OntosRegisteredWorkloadCallInput => ({
  audience,
  declarationKey,
  entrypointKey,
  jobKey: projectionJob,
  legalEntityScope: required,
  schemaVersion: '1',
  workerKey: projectionJob,
  workloadKey: searchBuildSource,
});
const titleCall = (declarationKey: string, entrypointKey: string): OntosRegisteredWorkloadCallInput => ({
  audience: catalogApp,
  declarationKey,
  entrypointKey,
  jobKey: titleJob,
  legalEntityScope: 'forbidden',
  schemaVersion: '1',
  workerKey: titleJob,
  workloadKey: titleWorkload,
});

/**
 * The exact Search projection and title-carrier tuples the review accepted, per calling module: Assortment's two build
 * calls relayed from the Search build workload, Customer Context's Market and Registry calls relayed from each of the
 * Search build workload and Assortment's build facts, Search's three worker-bound discovery build reads, and the two
 * worker-bound title reads that stay until the title carrier is removed.
 */
const reviewedSearchTuples = {
  [assortmentApp]: [
    delegated(
      {
        audience: catalogApp,
        declarationKey: 'commerce.catalog.discovery-classifications.read',
        entrypointKey: 'commerce.catalog.api.discovery-classifications',
        legalEntityScope: required,
        workloadKey: assortmentBuildFacts,
      },
      searchBuildSource,
    ),
    delegated(
      {
        audience: customerContextApp,
        declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
        entrypointKey: 'commerce.customer-context.api.guest-discovery-slice-basis',
        legalEntityScope: required,
        workloadKey: assortmentBuildFacts,
      },
      searchBuildSource,
    ),
  ],
  [customerContextApp]: [searchBuildSource, assortmentBuildFacts].flatMap((source) => [
    delegated(marketTuple, source),
    delegated(currentApplication, source),
  ]),
  [searchApp]: [
    discoveryCall(
      assortmentApp,
      'commerce.assortment.seal-guest-discovery-coverage.read',
      'commerce.assortment.api.seal-guest-discovery-coverage',
    ),
    discoveryCall(
      catalogApp,
      'commerce.catalog.catalog-search-source.read',
      'commerce.catalog.api.catalog-search-source',
    ),
    discoveryCall(
      customerContextApp,
      'commerce.customer-context.guest-discovery-slice-basis.read',
      'commerce.customer-context.api.guest-discovery-slice-basis',
    ),
    titleCall('commerce.catalog.catalog-product-inventory.read', 'commerce.catalog.api.catalog-product-inventory'),
    titleCall('commerce.catalog.product-detail.read', 'commerce.catalog.api.product-detail'),
  ],
} satisfies Readonly<Record<string, readonly OntosRegisteredWorkloadCallInput[]>>;

const decodeCall = Schema.decodeUnknownSync(OntosRegisteredWorkloadCallSchema);
const decodeReviewedRow = Schema.decodeUnknownSync(Schema.fromJsonString(OntosRegisteredWorkloadCallSchema));
const searchJobs: ReadonlySet<string> = new Set([projectionJob, titleJob]);
const ofSearchJobs = (calls: readonly OntosRegisteredWorkloadCall[]) =>
  calls.filter(({ jobKey }) => searchJobs.has(jobKey));
const canonicalSorted = (calls: readonly OntosRegisteredWorkloadCall[]) =>
  calls.map(canonicalRegisteredWorkloadCall).toSorted();

/** The arrays each owner manifest declares as its `registeredWorkloadCalls`. */
const ownerCalls = {
  [assortmentApp]: assortmentRegisteredWorkloadCalls.map((call) => decodeCall(call)),
  [customerContextApp]: commerceCustomerContextRegisteredWorkloadCalls.map((call) => decodeCall(call)),
  [searchApp]: (commerceSearchManifest.registeredWorkloadCalls ?? []).map((call) => decodeCall(call)),
} satisfies Readonly<Record<string, readonly OntosRegisteredWorkloadCall[]>>;
const callsOf = (appId: string): readonly OntosRegisteredWorkloadCall[] =>
  Object.entries(ownerCalls).find(([owner]) => owner === appId)?.[1] ?? [];
const reviewedRowsOf = (appId: string): readonly OntosRegisteredWorkloadCall[] =>
  (Object.entries(REVIEWED_REGISTERED_WORKLOAD_CALLS).find(([caller]) => caller === appId)?.[1] ?? []).map((row) =>
    decodeReviewedRow(row),
  );

it('pins the Search projection and title workload tuples in the owner manifests and the reviewed inventory', () => {
  for (const [appId, tuples] of Object.entries(reviewedSearchTuples)) {
    const expected = canonicalSorted(tuples.map((call) => decodeCall(call)));
    expect(canonicalSorted(ofSearchJobs(callsOf(appId))), appId).toEqual(expected);
    expect(canonicalSorted(ofSearchJobs(reviewedRowsOf(appId))), appId).toEqual(expected);
    expect(registeredWorkloadCallDrift(appId, callsOf(appId)), appId).toEqual([]);
  }
  const delegatedRows = [assortmentApp, customerContextApp].flatMap((appId) => ofSearchJobs(callsOf(appId)));
  expect(delegatedRows.every((call) => call.sourceWorkloadKey !== undefined && call.workerKey === undefined)).toBe(
    true,
  );
  expect(
    ofSearchJobs(callsOf(searchApp)).every(
      (call) => call.sourceWorkloadKey === undefined && call.workerKey === call.jobKey,
    ),
  ).toBe(true);
  expect(
    registeredWorkloadCallerIssues(
      Object.keys(reviewedSearchTuples).map((appId) => ({
        deployment: { appId },
        manifest: { registeredWorkloadCalls: callsOf(appId) },
      })),
    ),
  ).toEqual([]);
});

it('rejects a missing, extra, re-sourced or re-scoped Search workload tuple and a foreign caller', () => {
  const customerContextCalls = callsOf(customerContextApp);
  const registryFromSearch = customerContextCalls.find(
    (call) =>
      call.audience === currentApplication.audience &&
      call.jobKey === projectionJob &&
      call.sourceWorkloadKey === searchBuildSource,
  );
  expect(registryFromSearch).toBeDefined();
  if (registryFromSearch === undefined) {
    return;
  }
  const others = customerContextCalls.filter((call) => call !== registryFromSearch);
  expect(registeredWorkloadCallDrift(customerContextApp, others)).toEqual([
    { built: 0, call: canonicalRegisteredWorkloadCall(registryFromSearch), reviewed: 1 },
  ]);
  expect(registeredWorkloadCallDrift(customerContextApp, [...customerContextCalls, registryFromSearch])).toEqual([
    { built: 2, call: canonicalRegisteredWorkloadCall(registryFromSearch), reviewed: 1 },
  ]);
  const changes: readonly (readonly [string, Partial<OntosRegisteredWorkloadCall>])[] = [
    ['title source', { sourceWorkloadKey: titleWorkload }],
    ['required seller', { legalEntityScope: required }],
    ['forbidden seller', { legalEntityScope: 'forbidden' }],
    ['worker', { workerKey: titleJob }],
    ['Catalog audience', { audience: catalogApp }],
    ['Market entrypoint', { entrypointKey: marketTuple.entrypointKey }],
  ];
  for (const [label, changed] of changes) {
    expect(
      registeredWorkloadCallDrift(customerContextApp, [...others, { ...registryFromSearch, ...changed }]),
      label,
    ).toHaveLength(2);
  }
  const titleRows = callsOf(searchApp).filter(({ jobKey }) => jobKey === titleJob);
  const discoveryRows = callsOf(searchApp).filter(({ jobKey }) => jobKey === projectionJob);
  expect(discoveryRows).toHaveLength(3);
  expect(
    registeredWorkloadCallDrift(searchApp, [
      ...discoveryRows,
      ...titleRows.map((call): OntosRegisteredWorkloadCall => ({ ...call, legalEntityScope: required })),
    ]),
  ).toHaveLength(4);
  expect(
    registeredWorkloadCallDrift(searchApp, [
      ...discoveryRows,
      ...titleRows.map((call): OntosRegisteredWorkloadCall => ({ ...call, sourceWorkloadKey: searchBuildSource })),
    ]),
  ).toHaveLength(4);
  expect(
    registeredWorkloadCallerIssues([
      { deployment: { appId: searchApp }, manifest: { registeredWorkloadCalls: [...titleRows, registryFromSearch] } },
    ]),
  ).toEqual([
    `${searchApp} declares a call as registered workload ${customerContextBuildFacts}, whose reviewed callers are ${customerContextApp}`,
  ]);
});
