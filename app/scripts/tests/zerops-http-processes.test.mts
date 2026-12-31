import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  httpProcessesFor,
  unitProcessPlan,
  balanceProcesses,
  listenedPorts,
  ownerPortsOf,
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
  expect([1, 2, 3, 4, 8, 64].map((cores) => httpProcessesFor(cores).owners)).toEqual([1, 1, 2, 2, 2, 2]);
  expect([1, 4, 64].map((cores) => httpProcessesFor(cores).search)).toEqual([1, 1, 1]);
  expect([1, 4, 64].map((cores) => httpProcessesFor(cores).shell)).toEqual([1, 1, 1]);
});

it('loads each owner once and routes every cross-process call to its only private listener', () => {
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
    expect(counts.owners).toBe(plan.length);
    for (const { replica, units: local } of plan) {
      const route = unitCallRoute({
        ...ownerPortsOf(units, counts.owners),
        ownPorts: new Set(local.map(({ port }) => port)),
        ownProcess: replica,
        searchPorts: new Set(),
        searchProcesses: counts.search,
        shellPort: 3020,
        shellProcesses: counts.shell,
      });
      for (const { port } of units) {
        expect(route(port, '/reads/x')).toBe(processPort(port, 0));
      }
    }
  }
});

const CUSTOMER_CONTEXT = 'commerce-customer-context';
const MARKET_CATALOG = 'commerce-market-catalog';
const PARTY_REGISTRY = 'party-registry';
const REGISTRY = 'storefront-registry';
const importAndShop = [
  PARTY_REGISTRY,
  CUSTOMER_CONTEXT,
  MARKET_CATALOG,
  'catalog',
  'pricing',
  REGISTRY,
  'crm',
  'projects',
  'payment',
  'promotion',
  'inventory',
  'merchandise',
  'symmy-integration',
].map((id, index) => ({ browser: false, directory: id, id, port: 4200 + index }));
const portOf = (id: string) => importAndShop.find((unit) => unit.id === id)?.port ?? 0;
const copies = [PARTY_REGISTRY, CUSTOMER_CONTEXT, MARKET_CATALOG, 'pricing', 'merchandise'];

it('runs the owners an import and the shop both need in both processes, every other owner once', () => {
  const shards = unitProcessPlan(importAndShop, httpProcessesFor(4)).map(({ replica, units: entries }) => ({
    ids: entries.map(({ id }) => id),
    replica,
  }));
  const [imports, shop] = shards;
  expect(shards.map(({ replica }) => replica)).toEqual([0, 1]);
  expect(imports?.ids).toEqual(expect.arrayContaining([...copies, 'catalog', 'inventory', 'symmy-integration']));
  expect(shop?.ids).toEqual(expect.arrayContaining([...copies, REGISTRY]));
  // Topology order within each process, about equal numbers, and nothing but the copies twice.
  const order = importAndShop.map(({ id }) => id);
  for (const { ids } of shards) {
    expect(ids).toEqual(order.filter((id) => ids.includes(id)));
  }
  expect(Math.abs((imports?.ids.length ?? 0) - (shop?.ids.length ?? 0))).toBeLessThanOrEqual(1);
  expect((imports?.ids ?? []).filter((id) => shop?.ids.includes(id) === true).toSorted()).toEqual(copies.toSorted());
});

it('sends a customer read to the shop copy and import work to the import copy of the same owner', () => {
  const owners = ownerPortsOf(importAndShop, 2);
  const layout = {
    ...owners,
    searchPorts: new Set([4300]),
    searchProcesses: 1,
    shellPort: 3020,
    shellProcesses: 1,
  };
  const [imports, shop] = unitProcessPlan(importAndShop, httpProcessesFor(4)).map(({ replica, units: entries }) =>
    unitCallRoute({ ...layout, ownPorts: new Set(entries.map(({ port }) => port)), ownProcess: replica }),
  );
  const shell = unitCallRoute({ ...layout, ownPorts: new Set(), ownProcess: null });
  const search = unitCallRoute({ ...layout, ownPorts: new Set([4300]), ownProcess: 0 });
  const [pricing, merchandise, party, catalog] = ['pricing', 'merchandise', PARTY_REGISTRY, 'catalog'].map(portOf);
  const prices = '/pricing-api/reads/catalog-page-prices';
  for (const route of [shell, search, shop]) {
    expect(route?.(pricing ?? 0, prices)).toBe(processPort(pricing ?? 0, 1));
    expect(route?.(catalog ?? 0, '/catalog-api/reads/catalog-source-products')).toBe(processPort(catalog ?? 0, 0));
  }
  // The import's own calls stay in its process.
  expect(imports?.(pricing ?? 0, prices)).toBe(processPort(pricing ?? 0, 0));
  expect(shell(merchandise ?? 0, '/merchandise-api/reads/records')).toBe(processPort(merchandise ?? 0, 1));
  expect(shell(merchandise ?? 0, '/merchandise-api/merchandise/actions/place-storefront-order')).toBe(
    processPort(merchandise ?? 0, 1),
  );
  expect(shell(merchandise ?? 0, '/merchandise-api/merchandise/actions/import-source-catalog')).toBe(
    processPort(merchandise ?? 0, 0),
  );
  expect(shell(party ?? 0, '/party-registry-api/reads/source-party-search')).toBe(processPort(party ?? 0, 0));
});

it('leaves the shared port of a copied owner to the import, for callers such as the Outbox Worker', () => {
  const owners = ownerPortsOf(importAndShop, 2);
  const pricing = portOf('pricing');
  const registry = portOf(REGISTRY);
  expect(listenedPorts(owners, pricing, 0)).toEqual([pricing, processPort(pricing, 0)]);
  expect(listenedPorts(owners, pricing, 1)).toEqual([processPort(pricing, 1)]);
  expect(listenedPorts(owners, registry, 1)).toEqual([registry, processPort(registry, 0)]);
  // Another set's further processes share the port.
  expect(listenedPorts(owners, 4300, 1)).toEqual([4300, processPort(4300, 1)]);
  expect(ownerPortsOf(importAndShop, 1).copiedPorts.size).toBe(0);
});

it('divides the container pool cap between the processes of a set, keeping at least one connection', () => {
  expect(sharedPoolCap(20, 2)).toBe(10);
  expect(sharedPoolCap(20, 3)).toBe(6);
  expect(sharedPoolCap(1, 2)).toBe(1);
});

it('serves each owner process on its own ports, above the shared ones and below the ephemeral range', () => {
  expect([0, 1, 2].map((replica) => processPort(4102, replica))).toEqual([14_102, 24_102, 34_102]);
});

it('sends each public request to the process of its set with the fewest in flight, ties in turn', () => {
  const owners = balanceProcesses(2);
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
  owners.release(0);
  owners.release(0);
  // In flight: none on 0, one on 1; then one each, the tie taken in turn; then 0 has fewer.
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
});

it('keeps an owner process calls to its units in itself and spreads calls to another set in turn', () => {
  const layout = {
    copiedPorts: new Set([4102, 4200]),
    ownerPorts: new Set([4102, 4200]),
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
  const read = '/reads/x';
  const shell = unitCallRoute({ ...layout, ownPorts: new Set(), ownProcess: null });
  expect([shell(4102, read), shell(4200, read), shell(3020, read)]).toEqual([24_102, 24_200, 13_020]);
  // The storefront search set: its calls to its own units stay in it, the calls to it are spread in turn.
  expect([shell(4300, read), shell(4300, read), shell(4300, read), shell(4300, read)]).toEqual([
    14_300, 24_300, 34_300, 14_300,
  ]);
  const search = unitCallRoute({ ...layout, ownPorts: new Set([4300]), ownProcess: 2 });
  expect([search(4300, read), search(4102, read)]).toEqual([34_300, 24_102]);
  const owner = unitCallRoute({ ...layout, ownProcess: 0 });
  expect([owner(4102, read), owner(4300, read), owner(4300, read)]).toEqual([14_102, 14_300, 24_300]);
  expect(loopbackPortOf('http://localhost:4102')).toBeUndefined();
});

it('moves routed unit ports into a scheduler lane block without shifting unrelated loopback ports', () => {
  const layout = {
    copiedPorts: new Set<number>(),
    ownerPorts: new Set([4102, 4200]),
    ownPorts: new Set<number>(),
    ownProcess: null,
    portOffset: 2000,
    searchPorts: new Set([4300]),
    searchProcesses: 1,
    shellPort: 3020,
    shellProcesses: 1,
  };
  const route = unitCallRoute(layout);
  expect([4102, 4200, 4300, 3020, 5432].map((port) => route(port, '/reads/x'))).toEqual([
    16_102, 16_200, 16_300, 15_020, 5432,
  ]);
});
