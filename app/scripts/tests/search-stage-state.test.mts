import { expect, it } from 'effect-rstest';
import {
  searchStageOwners,
  searchStageSubscriptions,
  searchStageTopics,
  summarizeSearchStageInventory,
} from '../demo/search-stage-state.mts';

const owners = {
  core: 'core.identity',
  party: 'party.registry',
  projects: 'projects.core',
} as const;
const rebuildTopicWorker = ['search-rebuild-requested', 'rebuild-search'] as const;
const refreshTopicWorker = ['search-refresh-requested', 'refresh-search'] as const;

it('inventories the actual owner names, including owners without registered producers', () => {
  expect(new Set(searchStageOwners)).toEqual(new Set(Object.values(owners)));
  expect(new Set(searchStageOwners).size).toBe(searchStageOwners.length);
});

const subscriptionsFor = (owner: string) =>
  searchStageSubscriptions.filter(({ producerModuleKey }) => producerModuleKey === owner);
const expectTopicWorkers = (owner: string, pairs: readonly (readonly [string, string])[]) => {
  expect(subscriptionsFor(owner)).toEqual(
    pairs.map(([event, worker]) => ({
      consumerModuleKey: owner,
      producerModuleKey: owner,
      topic: `${owner}.${event}.v1`,
      workerKey: `${owner}.${worker}`,
    })),
  );
};

it('mirrors no Market topic: Markets are found through OntOS staff search', () => {
  expect(searchStageTopics.some((topic) => topic.startsWith('commerce.market-catalog.'))).toBe(false);
});

it('distinguishes actual refresh/rebuild owners from changed/rebuild owners', () => {
  for (const owner of [owners.projects]) {
    expectTopicWorkers(owner, [refreshTopicWorker, rebuildTopicWorker]);
    expect(searchStageTopics).not.toContain(`${owner}.search-changed.v1`);
  }
  expect(searchStageTopics.some((topic) => topic.endsWith('.search-changed.v1'))).toBe(false);
  expect(searchStageTopics).not.toContain('demo.sales-pipeline.opportunity-won.v1');
  expect(searchStageSubscriptions.some(({ workerKey }) => workerKey.includes('draft-invoice'))).toBe(false);
});

it('keeps exact Party lifecycle and Core People registrations', () => {
  expectTopicWorkers(owners.party, [
    rebuildTopicWorker,
    ...[
      'party-created',
      'party-updated',
      'party-archived',
      'party-unarchived',
      'party-fact-corrected',
      'counterparty-created',
      'counterparty-role-added',
      'counterparty-role-ended',
      'contact-point-added',
      'contact-point-updated',
      'contact-point-ended',
      'official-identifier-added',
      'official-identifier-updated',
      'official-identifier-ended',
    ].map((event): readonly [string, string] => [event, `project-${event}-to-search`]),
  ]);
  expectTopicWorkers(owners.core, [
    ['people-search-rebuild-requested', 'rebuild-people-search'],
    ['principal-lifecycle-changed', 'project-people-lifecycle-search'],
  ]);
  expect(new Set(searchStageTopics).size).toBe(searchStageTopics.length);
  expect(searchStageTopics.every((topic) => topic.endsWith('.v1'))).toBe(true);
});

it('mirrors the registered Projects refresh/rebuild workers without inventing document counts or readiness', () => {
  const inventory = summarizeSearchStageInventory([]);
  expectTopicWorkers(owners.projects, [refreshTopicWorker, rebuildTopicWorker]);
  expect(searchStageTopics.filter((topic) => topic.startsWith(`${owners.projects}.`))).toEqual([
    'projects.core.search-refresh-requested.v1',
    'projects.core.search-rebuild-requested.v1',
  ]);
  expect(inventory.find(({ owner }) => owner === owners.projects)).toEqual({
    liveCount: null,
    missingCount: null,
    owner: owners.projects,
    staleCount: null,
    status: 'producer_unverified',
  });
  expect(inventory.find(({ owner }) => owner === owners.party)).toEqual({
    liveCount: null,
    missingCount: null,
    owner: owners.party,
    staleCount: null,
    status: 'unobserved',
  });
  expect(inventory.some(({ status }) => status === 'observed_stamps_current')).toBe(false);
});

// Synthetic aggregate observations only; these are not claimed stage/source counts.
const observed = {
  liveCount: 3,
  missingCount: 0,
  owner: owners.party,
  resourceType: 'party.registry.party',
  staleCount: 0,
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const partyInventory = (rows: readonly (typeof observed)[]) =>
  summarizeSearchStageInventory(rows).find(({ owner }) => owner === observed.owner);

it('reports missing or stale live derived stamps as failures even alongside current observations', () => {
  expect(partyInventory([{ ...observed, missingCount: 1 }])?.status).toBe('derived_missing');
  expect(partyInventory([{ ...observed, staleCount: 1 }])?.status).toBe('derived_stale');
  expect(
    partyInventory([
      observed,
      { ...observed, missingCount: 1, staleCount: 1, tenantId: '22222222-2222-4222-8222-222222222222' },
    ]),
  ).toEqual({
    liveCount: 6,
    missingCount: 1,
    owner: observed.owner,
    staleCount: 1,
    status: 'derived_missing',
  });
  expect(
    partyInventory([observed, { ...observed, resourceType: 'another-observed-type', staleCount: 1 }])?.status,
  ).toBe('derived_stale');
});

it('limits positive evidence to observed stamps, never source completeness or an absent producer', () => {
  expect(partyInventory([observed])).toEqual({
    liveCount: 3,
    missingCount: 0,
    owner: observed.owner,
    staleCount: 0,
    status: 'observed_stamps_current',
  });
  expect(partyInventory([{ ...observed, liveCount: 0 }])?.status).toBe('unobserved');
  for (const owner of [owners.projects]) {
    const row = summarizeSearchStageInventory([{ ...observed, owner }]).find((item) => item.owner === owner);
    expect(row?.liveCount).toBe(observed.liveCount);
    expect(row?.status).toBe('producer_unverified');
  }
});
