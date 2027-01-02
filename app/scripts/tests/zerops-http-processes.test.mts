import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  httpProcessesFor,
  unitProcessPlan,
  balanceProcesses,
  processPort,
  parseCgroupCpuMax,
  sharedPoolCap,
} from '../zerops/http-processes.mts';
import { loopbackPortOf, routingUnitCalls, unitCallRoute } from '../zerops/unit-call-routing.mts';

it('reads a cgroup v2 CPU quota as whole cores and treats `max` and malformed values as no quota', () => {
  expect(parseCgroupCpuMax('400000 100000\n')).toEqual(Option.some(4));
  expect(parseCgroupCpuMax('150000 100000')).toEqual(Option.some(2));
  expect(parseCgroupCpuMax('max 100000\n')).toEqual(Option.none());
  expect(parseCgroupCpuMax('')).toEqual(Option.none());
});

it('gives the owners every core but one, at least one and no more than two, and one storefront search and Shell process', () => {
  expect([1, 2, 3, 4, 8, 64].map((cores) => httpProcessesFor(cores).ownerShards)).toEqual([1, 1, 2, 2, 2, 2]);
  expect([1, 4, 64].map((cores) => httpProcessesFor(cores).search)).toEqual([1, 1, 1]);
  expect([1, 4, 64].map((cores) => httpProcessesFor(cores).shell)).toEqual([1, 1, 1]);
});

it('loads each owner once and routes every cross-shard call to its only private listener', () => {
  const units = ['crm', 'tax', 'inventory'].map((id, index) => ({
    browser: false,
    directory: id,
    id,
    port: 4200 + index,
  }));
  for (const cores of [1, 4]) {
    const counts = httpProcessesFor(cores);
    const plan = unitProcessPlan(units, counts);
    expect(plan.map(({ units: entries }) => entries.length)).toEqual(cores === 1 ? [3] : [1, 2]);
    expect(plan.flatMap(({ units: entries }) => entries.map(({ port }) => port)).toSorted((a, b) => a - b)).toEqual([
      4200, 4201, 4202,
    ]);
    expect(counts.owners).toBe(1);
    for (const { replica, units: local } of plan) {
      expect(replica).toBe(0);
      const route = unitCallRoute({
        ownerPorts: new Set(units.map(({ port }) => port)),
        ownerProcesses: counts.owners,
        ownPorts: new Set(local.map(({ port }) => port)),
        ownProcess: replica,
        searchPorts: new Set(),
        searchProcesses: counts.search,
        shellPort: 3020,
        shellProcesses: counts.shell,
      });
      for (const { port } of units) {
        expect([route(port), route(port)]).toEqual([processPort(port, 0), processPort(port, 0)]);
      }
    }
  }
});

const registryId = 'storefront-registry';

it('separates Merchandise imports from Registry admission without reshuffling the other owners', () => {
  const quiet = ['crm', 'projects', 'payment', 'promotion'];
  const units = ['party-registry', 'catalog', registryId, ...quiet, 'merchandise', 'symmy-integration'].map(
    (id, index) => ({ browser: false, directory: id, id, port: 4200 + index }),
  );
  const shards = unitProcessPlan(units, httpProcessesFor(4)).map(({ units: entries }) => entries.map(({ id }) => id));
  expect(shards).toEqual([
    [...quiet, 'merchandise'],
    ['party-registry', 'catalog', registryId, 'symmy-integration'],
  ]);
});

it('serves Registry once on one or two shards even when the release omits the Merchandise owner', () => {
  const units = ['commerce-search', registryId, 'commerce-storefront-api', 'merchandise'].map((id, index) => ({
    browser: false,
    directory: id,
    id,
    port: 4200 + index,
  }));
  for (const selected of [units, units.slice(0, 3)]) {
    for (const cores of [1, 4]) {
      const plan = unitProcessPlan(selected, httpProcessesFor(cores));
      const owners = plan.filter(({ role }) => role === 'owners');
      const registry = owners.filter(({ units: entries }) => entries.some(({ id }) => id === registryId));
      expect(registry).toHaveLength(1);
      expect(plan.flatMap(({ units: entries }) => entries.map(({ port }) => port)).toSorted((a, b) => a - b)).toEqual(
        selected.map(({ port }) => port),
      );
      expect(registry[0]?.units.some(({ id }) => id === 'merchandise')).toBe(
        cores === 1 && selected.some(({ id }) => id === 'merchandise'),
      );
    }
  }
});

it('divides the container pool cap between the processes of a set, keeping at least one connection', () => {
  expect(sharedPoolCap(20, 2)).toBe(10);
  expect(sharedPoolCap(20, 3)).toBe(6);
  expect(sharedPoolCap(1, 2)).toBe(1);
});

it('serves each owner process on its own ports, above the shared ones and below the ephemeral range', () => {
  expect([0, 1, 2].map((replica) => processPort(4102, replica))).toEqual([14_102, 24_102, 34_102]);
});

it('sends each public request to the owner process with the fewest in flight, ties in turn', () => {
  const owners = balanceProcesses(2);
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
  owners.release(0);
  owners.release(0);
  // In flight: none on 0, one on 1; then one each, the tie taken in turn; then 0 has fewer.
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
});

it('keeps an owner process calls to its units in itself and spreads calls to the other set in turn', () => {
  const layout = {
    ownerPorts: new Set([4102, 4200]),
    ownerProcesses: 2,
    ownPorts: new Set([4102, 4200]),
    searchPorts: new Set([4300]),
    searchProcesses: 3,
    shellPort: 3020,
    shellProcesses: 2,
  };
  const sent: (string | URL | undefined)[] = [];
  const dispatch = routingUnitCalls(unitCallRoute({ ...layout, ownProcess: 1 }))((options) => {
    sent.push(options.origin);
    return true;
  });
  const handler = {};
  for (const origin of [
    'http://127.0.0.1:4102',
    'http://127.0.0.1:3020',
    new URL('http://127.0.0.1:3020'),
    'https://x.test',
  ]) {
    dispatch({ method: 'GET', origin, path: '/' }, handler);
  }
  dispatch({ method: 'GET', origin: 'http://127.0.0.1:5432', path: '/' }, handler);
  expect(sent.map(String)).toEqual([
    'http://127.0.0.1:24102',
    'http://127.0.0.1:13020',
    'http://127.0.0.1:23020',
    'https://x.test',
    'http://127.0.0.1:5432',
  ]);
  const shell = unitCallRoute({ ...layout, ownPorts: new Set(), ownProcess: null });
  expect([shell(4102), shell(4200), shell(4102), shell(3020)]).toEqual([14_102, 24_200, 14_102, 13_020]);
  // The storefront search set: its calls to its own units stay in it, other sets' units are spread in turn.
  expect([shell(4300), shell(4300), shell(4300), shell(4300)]).toEqual([14_300, 24_300, 34_300, 14_300]);
  const search = unitCallRoute({ ...layout, ownPorts: new Set([4300]), ownProcess: 2 });
  expect([search(4300), search(4102), search(4200), search(4300)]).toEqual([34_300, 14_102, 24_200, 34_300]);
  const owner = unitCallRoute({ ...layout, ownProcess: 0 });
  expect([owner(4102), owner(4300), owner(4300)]).toEqual([14_102, 14_300, 24_300]);
  expect(loopbackPortOf('http://localhost:4102')).toBeUndefined();
});

it('moves routed unit ports into a scheduler lane block without shifting unrelated loopback ports', () => {
  const layout = {
    ownerPorts: new Set([4102, 4200]),
    ownerProcesses: 1,
    ownPorts: new Set<number>(),
    ownProcess: null,
    portOffset: 2000,
    searchPorts: new Set([4300]),
    searchProcesses: 1,
    shellPort: 3020,
    shellProcesses: 1,
  };
  const route = unitCallRoute(layout);
  expect([route(4102), route(4200), route(4300), route(3020), route(5432)]).toEqual([
    16_102, 16_200, 16_300, 15_020, 5432,
  ]);
});
