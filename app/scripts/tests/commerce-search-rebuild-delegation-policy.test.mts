import { OntosRegisteredWorkloadCallSchema } from '@app/core-runtime';
import type { OntosRegisteredWorkloadCall, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { assortmentRegisteredWorkloadCalls } from '../../verticals/assortment/src/registered-workload-calls.ts';
import { commerceCustomerContextRegisteredWorkloadCalls } from '../../verticals/commerce-customer-context/src/registered-workload-calls.ts';
import { commerceSearchManifest } from '../../verticals/commerce-search/vertical.manifest.ts';
import {
  REVIEWED_REGISTERED_WORKLOAD_CALLS,
  canonicalRegisteredWorkloadCall,
  registeredWorkloadCallDrift,
  registeredWorkloadCallerIssues,
} from '../registered-workload-callers.mts';

const projectionJob = 'commerce.search.run-search-projection-work';
const searchBuildSource = 'commerce.search.discovery-projection';
const assortmentBuildFacts = 'commerce.assortment.discovery-build-facts';
const customerContextBuildFacts = 'commerce.customer-context.discovery-build-facts';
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
const b2bMarketTuple = {
  ...marketTuple,
  declarationKey: 'commerce.market-catalog.b2b-projection-market-tuple.read',
  entrypointKey: 'commerce.market-catalog.api.b2b-projection-market-tuple',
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
    delegated(
      {
        audience: customerContextApp,
        declarationKey: 'commerce.customer-context.b2b-discovery-slice-basis.read',
        entrypointKey: 'commerce.customer-context.api.b2b-discovery-slice-basis',
        legalEntityScope: required,
        workloadKey: assortmentBuildFacts,
      },
      searchBuildSource,
    ),
  ],
  [customerContextApp]: [searchBuildSource, assortmentBuildFacts].flatMap((source) => [
    delegated(marketTuple, source),
    delegated(b2bMarketTuple, source),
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
      'commerce.catalog.catalog-search-pricing.read',
      'commerce.catalog.api.catalog-search-pricing',
    ),
    discoveryCall(
      catalogApp,
      'commerce.catalog.catalog-search-selections.read',
      'commerce.catalog.api.catalog-search-selections',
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
    discoveryCall(
      assortmentApp,
      'commerce.assortment.seal-counterparty-discovery-coverage.read',
      'commerce.assortment.api.seal-counterparty-discovery-coverage',
    ),
    discoveryCall(
      customerContextApp,
      'commerce.customer-context.b2b-discovery-counterparties.read',
      'commerce.customer-context.api.b2b-discovery-counterparties',
    ),
    discoveryCall(
      customerContextApp,
      'commerce.customer-context.b2b-discovery-slice-basis.read',
      'commerce.customer-context.api.b2b-discovery-slice-basis',
    ),
  ],
} satisfies Readonly<Record<string, readonly OntosRegisteredWorkloadCallInput[]>>;

const decodeCall = Schema.decodeUnknownSync(OntosRegisteredWorkloadCallSchema);
const decodeReviewedRow = Schema.decodeUnknownSync(Schema.fromJsonString(OntosRegisteredWorkloadCallSchema));
const searchJobs: ReadonlySet<string> = new Set([projectionJob]);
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

it('pins the Search projection workload tuples in the owner manifests and the reviewed inventory', () => {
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
    ['required seller', { legalEntityScope: required }],
    ['forbidden seller', { legalEntityScope: 'forbidden' }],
    ['Catalog audience', { audience: catalogApp }],
    ['Market entrypoint', { entrypointKey: marketTuple.entrypointKey }],
  ];
  for (const [label, changed] of changes) {
    expect(
      registeredWorkloadCallDrift(customerContextApp, [...others, { ...registryFromSearch, ...changed }]),
      label,
    ).toHaveLength(2);
  }
  expect(
    registeredWorkloadCallerIssues([
      {
        deployment: { appId: searchApp },
        manifest: { registeredWorkloadCalls: [...callsOf(searchApp), registryFromSearch] },
      },
    ]),
  ).toEqual([
    `${searchApp} declares a call as registered workload ${customerContextBuildFacts}, whose reviewed callers are ${customerContextApp}`,
  ]);
});
