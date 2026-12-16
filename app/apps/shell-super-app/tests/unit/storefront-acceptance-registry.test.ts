import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { detectors } from '../support/storefront-acceptance/capabilities.ts';
import { deploymentFixtures, fixtureIds, isLocalHostName } from '../support/storefront-acceptance/fixtures.ts';
import { scenarioRegistry } from '../support/storefront-acceptance/scenarios.ts';
import {
  CapabilitySchema,
  ScenarioDefinitionSchema,
  UpstreamKeySchema,
} from '../support/storefront-acceptance/scenario.ts';
import { upstreamBlocks } from '../support/storefront-acceptance/upstream.ts';

const ids = scenarioRegistry.map(({ id }) => id);
const range = (count: number, make: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => make(index + 1));

it.effect('registers every E1 row 01..25 and every 2026-12-10 delta QD1..5, each once', () =>
  Effect.sync(() => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of range(25, (n) => `E1-${String(n).padStart(2, '0')}`)) {
      expect(
        ids.some((registered) => registered === id || registered.startsWith(`${id}.`)),
        id,
      ).toBe(true);
    }
    for (const id of range(5, (n) => `QD${n}`)) {
      expect(ids, id).toContain(id);
    }
    for (const id of ['DS-1646', 'DS-1647', 'DS-1689', 'DS-1695']) {
      expect(ids, id).toContain(id);
    }
  }),
);

it.effect('every row is a valid definition naming known fixtures, features and upstream operations', () =>
  Effect.sync(() => {
    const known = new Set<string>(fixtureIds);
    for (const row of scenarioRegistry) {
      expect(() => Schema.decodeUnknownSync(ScenarioDefinitionSchema)(row), row.id).not.toThrow();
      for (const fixture of row.fixtures) {
        expect(known.has(fixture), `${row.id} names the fixture ${fixture}`).toBe(true);
      }
      for (const capability of row.requires) {
        expect(Schema.is(CapabilitySchema)(capability), `${row.id}: ${capability}`).toBe(true);
        expect(capability in detectors, `${row.id}: ${capability} has a detector`).toBe(true);
      }
      for (const key of row.upstream) {
        expect(Schema.is(UpstreamKeySchema)(key) && key in upstreamBlocks, `${row.id}: ${key}`).toBe(true);
      }
      expect(row.issues, row.id).toContain(1577);
    }
  }),
);

it.effect('every scenario names the operation and owner issue of the block it waits on', () =>
  Effect.sync(() => {
    for (const block of Object.values(upstreamBlocks)) {
      expect(block.operation.length).toBeGreaterThan(0);
      expect(block.ownerIssues.length).toBeGreaterThan(0);
    }
    const blocked = scenarioRegistry.filter(({ upstream }) => upstream.length > 0).map(({ id }) => id);
    expect(blocked).toEqual(
      expect.arrayContaining([
        'E1-06.category',
        'E1-07.media',
        'E1-10.media',
        'E1-15.positive',
        'E1-16.availability',
        'QD4',
      ]),
    );
  }),
);

it.effect('local deployments take distinct *.localhost names: never 127.0.0.1 and never a name with a port', () =>
  Effect.sync(() => {
    const hosts = deploymentFixtures.flatMap(({ hosts: names }) => names);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const host of hosts) {
      expect(isLocalHostName(host), host).toBe(true);
      expect(host).not.toContain(':');
      expect(host).not.toContain('127.0.0.1');
    }
    expect(isLocalHostName('127.0.0.1')).toBe(false);
    expect(isLocalHostName('localhost')).toBe(false);
    expect(isLocalHostName('shop.localhost:4180')).toBe(false);
    for (const deployment of deploymentFixtures) {
      for (const { preferredHost } of deployment.languages) {
        expect(deployment.hosts, deployment.id).toContain(preferredHost);
      }
    }
    expect(new Set(deploymentFixtures.map(({ appId }) => appId)).size).toBe(deploymentFixtures.length);
  }),
);

it.effect('the world has two Tenants, three deployments and cs, sk and en hosts', () =>
  Effect.sync(() => {
    expect(new Set(deploymentFixtures.map(({ tenant }) => tenant))).toEqual(new Set(['A', 'B']));
    expect(deploymentFixtures).toHaveLength(3);
    const languages = new Set(
      deploymentFixtures.flatMap(({ languages: entries }) => entries.map(({ language }) => language)),
    );
    expect(languages).toEqual(new Set(['cs', 'sk', 'en']));
    expect(
      deploymentFixtures.some(({ languages: entries }) => entries.some(({ urlSegment }) => urlSegment === undefined)),
    ).toBe(true);
  }),
);

const rowOf = (id: string) => scenarioRegistry.find((row) => row.id === id);

it.effect('every row declares what its evidence must be, and every browser row needs a trace of a passed test', () =>
  Effect.sync(() => {
    for (const row of scenarioRegistry) {
      expect(row.evidence.length, `${row.id} declares its evidence`).toBeGreaterThan(0);
      for (const expectation of row.evidence) {
        if (expectation.kind === 'EXCHANGE') {
          expect(expectation.statuses.length, `${row.id}: ${expectation.label}`).toBeGreaterThan(0);
        }
      }
      if (row.kind === 'BROWSER') {
        expect(
          row.evidence.some(({ kind }) => kind === 'TRACE'),
          `${row.id} is a browser row`,
        ).toBe(true);
      }
    }
  }),
);

it.effect('a deployment-served row cannot be satisfied by owner-edge exchanges alone', () =>
  Effect.sync(() => {
    for (const row of scenarioRegistry) {
      if (row.family !== 'H' && row.kind !== 'BROWSER' && row.upstream.length === 0) {
        expect(
          row.evidence.some((expectation) => expectation.kind === 'EXCHANGE' && expectation.origin === 'DEPLOYMENT'),
          `${row.id} asks for an exchange of the deployment`,
        ).toBe(true);
      }
    }
  }),
);

it.effect('the registry corrections of the review hold: unblocked content, local D25 scope, the missing rows', () =>
  Effect.sync(() => {
    expect(rowOf('E1-06.content')?.upstream).toEqual([]);
    for (const id of ['DS-1646', 'DS-1647']) {
      expect(rowOf(id)?.requires, id).not.toContain('d3.search-handoff');
      expect(rowOf(id)?.owners, id).not.toContain('d3');
    }
    expect(rowOf('E1-06.listing')?.requires).toContain('c2.rendered-pages');
    expect(rowOf('H-01.categories')?.upstream).toEqual(['category-public-read']);
  }),
);

it.effect(
  'a harness row that rests on the Tenants states both Tenants and never counts the fixture as a response',
  () =>
    Effect.sync(() => {
      const h01 = rowOf('H-01');
      expect(h01?.title).toContain('Each Tenant lists exactly its own Products');
      expect(h01?.evidence.filter(({ kind }) => kind === 'EXCHANGE')).toHaveLength(2);
    }),
);

it.effect('a row that needs a page, an address or a consumer API waits for the deployment that mounts it', () =>
  Effect.sync(() => {
    for (const row of scenarioRegistry) {
      if (row.requires.some((capability) => capability === 'c2.rendered-pages' || capability === 'b1.address-store')) {
        expect(row.requires, row.id).toContain('c1.resolution-wired');
      }
      if (row.requires.includes('d1.registry-reader')) {
        expect(row.requires, row.id).toContain('d1.public-lookup');
      }
    }
  }),
);

it.effect(
  'what a deployment does without address resolution has its own rows, apart from the rows it cannot pass',
  () =>
    Effect.sync(() => {
      expect(rowOf('E1-01')?.requires).toEqual(['c1.guard-wired']);
      expect(rowOf('E1-02.bundle')?.requires).toEqual(['c1.guard-wired']);
      expect(rowOf('E1-03.refusal')?.requires).toEqual(['c1.guard-wired']);
      expect(rowOf('E1-03')?.requires).toContain('c1.resolution-wired');
    }),
);
