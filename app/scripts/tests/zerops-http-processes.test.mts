import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, FileSystem, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { BULK_IMPORT_WORKLOADS } from '../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { DATABASE_POOLS, PRIVATE_LOGIN_CONNECTIONS } from '../../packages/core-runtime/src/db/pool-configuration.ts';
import { runsBackgroundWork } from '../../packages/core-runtime/src/runtime/background-work.ts';
import { assortmentRegisteredWorkloadCalls } from '../../verticals/assortment/src/registered-workload-calls.ts';
import { availabilityRegisteredWorkloadCalls } from '../../verticals/availability/src/registered-workload-calls.ts';
import { catalogRegisteredWorkloadCalls } from '../../verticals/catalog/src/registered-workload-calls.ts';
import { commerceCustomerContextRegisteredWorkloadCalls } from '../../verticals/commerce-customer-context/src/registered-workload-calls.ts';
import { communicationsRegisteredWorkloadCalls } from '../../verticals/communications/src/registered-workload-calls.ts';
import { partyRegistryRegisteredWorkloadCalls } from '../../verticals/party-registry/src/registered-workload-calls.ts';
import { paymentRegisteredWorkloadCalls } from '../../verticals/payment/src/registered-workload-calls.ts';
import { pricingRegisteredWorkloadCalls } from '../../verticals/pricing/src/registered-workload-calls.ts';
import { privacyRegisteredWorkloadCalls } from '../../verticals/privacy/src/registered-workload-calls.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../../verticals/symmy-integration/src/registered-workload-calls.ts';
import { readHostedUnits, workspaceRoot } from '../zerops/hosted-units.mts';
import type { HostedUnit } from '../zerops/hosted-units.mts';
import {
  httpProcessesFor,
  unitProcessPlan,
  backgroundWorkEnvironment,
  balanceProcesses,
  listenedPorts,
  ownerPortsOf,
  processPort,
  parseCgroupCpuMax,
  processPoolCap,
} from '../zerops/http-processes.mts';
import { loopbackPortOf, outboxCallRoute, routingUnitCalls, unitCallRoute } from '../zerops/unit-call-routing.mts';

/** The module keys the staff search indexes of a unit declare. */
const staffIndexModulesOf = Effect.fnUntraced(function* staffIndexModules(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${workspaceRoot}/${directory}/src`;
  const names = yield* fs.readDirectory(root, { recursive: true });
  const sources = yield* Effect.forEach(
    names.filter((name) => name.endsWith('.staff-index.ts')),
    (name) => fs.readFileString(`${root}/${name}`),
    { concurrency: 1 },
  );
  return [...new Set(sources.flatMap((source) => /\bmoduleId: '(?<key>[^']+)'/u.exec(source)?.[1] ?? []))];
});

/** A person's read, as a dispatcher takes it. */
const READ = { path: '/reads/x' };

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
        expect(route(port, READ)).toBe(processPort(port, 0));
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
  const prices = { path: '/pricing-api/reads/catalog-page-prices' };
  for (const route of [shell, search, shop]) {
    expect(route?.(pricing ?? 0, prices)).toBe(processPort(pricing ?? 0, 1));
    expect(route?.(catalog ?? 0, { path: '/catalog-api/reads/catalog-source-products' })).toBe(
      processPort(catalog ?? 0, 0),
    );
  }
  // The import's own calls stay in its process.
  expect(imports?.(pricing ?? 0, prices)).toBe(processPort(pricing ?? 0, 0));
  expect(shell(merchandise ?? 0, { path: '/merchandise-api/reads/records' })).toBe(processPort(merchandise ?? 0, 1));
  expect(shell(merchandise ?? 0, { path: '/merchandise-api/merchandise/actions/place-storefront-order' })).toBe(
    processPort(merchandise ?? 0, 1),
  );
  expect(shell(merchandise ?? 0, { path: '/merchandise-api/merchandise/actions/import-source-catalog' })).toBe(
    processPort(merchandise ?? 0, 0),
  );
  expect(shell(party ?? 0, { path: '/party-registry-api/reads/source-party-search' })).toBe(processPort(party ?? 0, 0));
});

/** The background loops process `replica` of the owners runs for one unit, by the names its loops give their owner. */
const loopsRunning = Effect.fnUntraced(function* loopsOf(unit: HostedUnit, replica: number, ownerProcesses: number) {
  const provider = ConfigProvider.fromUnknown(backgroundWorkEnvironment('owners', replica, ownerProcesses));
  // A staff search build names its owner by the module key its index declares, every other loop by the app id.
  const names = [unit.id, ...(yield* staffIndexModulesOf(unit.directory))];
  const here = yield* Effect.forEach(names, runsBackgroundWork, { concurrency: 1 }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, provider),
  );
  return names.flatMap((name, index) => (here[index] === true ? [`${unit.id}: ${name}`] : []));
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('runs the background loops of every hosted owner in exactly one process', () =>
    Effect.gen(function* loopsOnce() {
      const units = yield* readHostedUnits;
      for (const cores of [1, 4]) {
        const counts = httpProcessesFor(cores);
        const served = unitProcessPlan(units, counts).flatMap(({ replica, role, units: entries }) =>
          role === 'owners' ? entries.map((unit) => ({ replica, unit })) : [],
        );
        const running = yield* Effect.forEach(
          served,
          ({ replica, unit }) => loopsRunning(unit, replica, counts.owners),
          { concurrency: 1 },
        );
        const loops = running.flat();
        expect(loops.filter((loop, index) => loops.indexOf(loop) !== index)).toEqual([]);
        expect(new Set(loops.map((loop) => loop.split(':')[0]))).toEqual(new Set(served.map(({ unit }) => unit.id)));
      }
    }),
  );
});

const LOOP_START =
  /\b(?:forkBackgroundWork|staffFirstBuildSweep|startGatewayAssertionRedemptionCleanup)\(\s*(?<owner>[^,)]+)/gu;
const ENDLESS = /Schedule\.(?:spaced|fixed)\(/u;
/** Loops of the Outbox Worker's part of an owner: no owner process loads them. */
const OUTBOX_LOOPS = [
  'portal-auth/communications/request-relay.ts',
  'services/party-staff-first-build.ts',
  'worker-host/register-scheduler.ts',
];

/** The owner names under which the server code of a unit starts its loops, and the files with a loop that names none. */
const loopOwnersOf = Effect.fnUntraced(function* loopOwners(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* Effect.forEach(
    ['api', 'src'],
    (part) =>
      fs
        .readDirectory(`${workspaceRoot}/${directory}/${part}`, { recursive: true })
        .pipe(Effect.map((names) => names.filter((name) => name.endsWith('.ts')).map((name) => `${part}/${name}`))),
    { concurrency: 1 },
  );
  const sources = yield* Effect.forEach(
    files.flat().filter((name) => !OUTBOX_LOOPS.some((loop) => name.endsWith(loop))),
    (name) => Effect.map(fs.readFileString(`${workspaceRoot}/${directory}/${name}`), (text) => ({ name, text })),
    { concurrency: 8 },
  );
  return sources.flatMap(({ name, text }) => {
    const owners = [...text.matchAll(LOOP_START)].map(({ groups }) => {
      const owner = groups?.['owner']?.trim() ?? '';
      const literal = owner.startsWith("'")
        ? owner
        : new RegExp(`const ${owner} = (?<value>'[^']+')`, 'u').exec(text)?.[1];
      return literal?.slice(1, -1) ?? `${name}: ${owner}`;
    });
    return owners.length === 0 && ENDLESS.test(text) ? [`${name}: a loop without an owner`] : owners;
  });
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('knows the owner of every loop a copied unit starts, so none can run in both copies', () =>
    Effect.gen(function* knownOwners() {
      const units = yield* readHostedUnits;
      const elsewhere = new Set(backgroundWorkEnvironment('owners', 0, 2).ONTOS_BACKGROUND_WORK_ELSEWHERE.split(','));
      const { copiedPorts } = ownerPortsOf(units, 2);
      const owners = yield* Effect.forEach(
        units.filter(({ port }) => copiedPorts.has(port)),
        ({ directory }) => loopOwnersOf(directory),
        { concurrency: 1 },
      );
      expect(owners.flat().length).toBeGreaterThan(0);
      expect(owners.flat().filter((owner) => !elsewhere.has(owner))).toEqual([]);
    }),
  );
});

const tokenOf = (workloadKey: string) =>
  `Bearer e30.${Buffer.from(JSON.stringify({ workload: { workloadKey } })).toString('base64url')}.c2ln`;

it('sends only the listed import workloads of the Outbox Worker to the import copy', () => {
  const pricing = portOf('pricing');
  const route = outboxCallRoute(ownerPortsOf(importAndShop, 2).copiedPorts);
  const path = '/x-api/x/actions/any';
  for (const workload of BULK_IMPORT_WORKLOADS) {
    expect(route(pricing, { headers: { authorization: tokenOf(workload) }, path })).toBe(processPort(pricing, 0));
  }
  // An owner that runs once keeps its shared port, for an import too.
  const sourceWrite = tokenOf('commerce.pricing.source-write');
  expect(route(portOf('catalog'), { headers: { authorization: sourceWrite }, path })).toBe(portOf('catalog'));
  // Every shape in which a dispatcher takes headers.
  for (const headers of [['accept', '*/*', 'Authorization', sourceWrite], new Map([['authorization', sourceWrite]])]) {
    expect(route(pricing, { headers, path })).toBe(processPort(pricing, 0));
  }
  expect(route(pricing, { path })).toBe(pricing);
  for (const authorization of ['', 'Bearer not-a-token', 'Bearer a.b.c', tokenOf('commerce.pricing.source-read')]) {
    expect(route(pricing, { headers: { authorization }, path })).toBe(pricing);
  }
});

it('keeps every other job of the Outbox Worker beside the shop', () => {
  const { copiedPorts } = ownerPortsOf(importAndShop, 2);
  const route = outboxCallRoute(copiedPorts);
  const destinations = [
    assortmentRegisteredWorkloadCalls,
    availabilityRegisteredWorkloadCalls,
    catalogRegisteredWorkloadCalls,
    commerceCustomerContextRegisteredWorkloadCalls,
    communicationsRegisteredWorkloadCalls,
    partyRegistryRegisteredWorkloadCalls,
    paymentRegisteredWorkloadCalls,
    pricingRegisteredWorkloadCalls,
    privacyRegisteredWorkloadCalls,
    symmyIntegrationRegisteredWorkloadCalls,
  ]
    .flat()
    .flatMap(({ audience, jobKey, workloadKey }) => {
      const port = portOf(audience);
      const call = { headers: { authorization: tokenOf(workloadKey) }, path: '/x' };
      return copiedPorts.has(port) ? [{ copy: route(port, call) === port ? 'shop' : 'import', jobKey }] : [];
    });
  const jobsAt = (copy: string) =>
    [
      ...new Set(destinations.flatMap((destination) => (destination.copy === copy ? [destination.jobKey] : []))),
    ].toSorted();
  expect(jobsAt('import')).toEqual(['integration.symmy.execute-symmy-job']);
  expect(jobsAt('shop')).toEqual([
    'commerce.channel-publication.revision-builder',
    'commerce.search.run-search-projection-work',
    'communications.core.message-handoff',
    // Its reads, which are no listed import work.
    'integration.symmy.execute-symmy-job',
  ]);
  // Invoices are drafted in the Outbox Worker itself, and an order's owner reads arrive as no workload.
  for (const path of ['/merchandise-api/reads/order-email', '/commerce-customer-context-api/reads/portal-access']) {
    expect(route(portOf('merchandise'), { path })).toBe(portOf('merchandise'));
  }
});

/** Where the calls of one Outbox job arrive: the port each reaches and the process that listens there. */
const arrivalsOf = (calls: readonly { readonly headers?: Record<string, string>; readonly url: string }[]) => {
  const owners = ownerPortsOf(importAndShop, 2);
  const sent: string[] = [];
  const dispatch = routingUnitCalls(outboxCallRoute(owners.copiedPorts))(({ origin }) => {
    sent.push(String(origin));
    return true;
  });
  for (const { headers = {}, url } of calls) {
    const { origin, pathname } = new URL(url);
    dispatch({ headers, method: 'POST', origin, path: pathname }, {});
  }
  return sent.map((origin) => {
    const port = loopbackPortOf(origin);
    const unit = importAndShop.find(({ port: shared }) => port === shared || port === processPort(shared, 0));
    const listener = unitProcessPlan(importAndShop, httpProcessesFor(4)).find(
      ({ replica, units }) =>
        unit !== undefined &&
        port !== undefined &&
        units.includes(unit) &&
        listenedPorts(owners, unit.port, replica).includes(port),
    );
    return port === undefined ? origin : listener?.replica;
  });
};

it('takes order e-mails, payments and their notices from the Outbox to the copy that serves the shop', () => {
  const callsOf = (calls: readonly { readonly audience: string; readonly workloadKey: string }[]) =>
    calls.map(({ audience, workloadKey }) => ({
      headers: { authorization: tokenOf(workloadKey) },
      url: `http://127.0.0.1:${String(portOf(audience))}/x`,
    }));
  // An order's e-mail and an invoice's: the Shell's public endpoint sends them, and reads the order as no workload.
  const shell = 'https://shop.example';
  expect(arrivalsOf([{ url: `${shell}/shell-super-app-api/email/dispatch` }])).toEqual([shell]);
  expect(arrivalsOf([{ url: `http://127.0.0.1:${String(portOf('merchandise'))}/merchandise-api/reads/x` }])).toEqual([
    1,
  ]);
  // Payment runs once, with the shop.
  const payments = arrivalsOf(callsOf(paymentRegisteredWorkloadCalls));
  expect(payments.length).toBeGreaterThan(0);
  expect(new Set(payments)).toEqual(new Set([1]));
  // Sign-in e-mails and invitations ask Customer Context.
  const messages = communicationsRegisteredWorkloadCalls.filter(({ audience }) => audience === CUSTOMER_CONTEXT);
  expect(new Set(arrivalsOf(callsOf(messages)))).toEqual(new Set([1]));
  // The same path takes an import to the import's copy.
  expect(arrivalsOf(callsOf([{ audience: 'pricing', workloadKey: 'commerce.pricing.source-write' }]))).toEqual([0]);
});

it('leaves the shared port of a copied owner to the shop, for every caller that knows no copies', () => {
  const owners = ownerPortsOf(importAndShop, 2);
  const pricing = portOf('pricing');
  const registry = portOf(REGISTRY);
  expect(listenedPorts(owners, pricing, 0)).toEqual([processPort(pricing, 0)]);
  expect(listenedPorts(owners, pricing, 1)).toEqual([pricing, processPort(pricing, 1)]);
  expect(listenedPorts(owners, registry, 1)).toEqual([registry, processPort(registry, 0)]);
  // Another set's further processes share the port.
  expect(listenedPorts(owners, 4300, 1)).toEqual([4300, processPort(4300, 1)]);
  expect(ownerPortsOf(importAndShop, 1).copiedPorts.size).toBe(0);
});

/** The caps of the Shell, storefront search, the import's owners, the shop's owners and the Outbox Worker. */
const capsOf = (cap: number, owners: number) =>
  [
    { replica: 0, role: 'shell' as const },
    { replica: 0, role: 'search' as const },
    { replica: 0, role: 'owners' as const },
    { replica: 1, role: 'owners' as const },
    'outbox' as const,
  ].map((process) => processPoolCap(cap, process, owners));

it('gives a process no more connections than its work needs, and at least one', () => {
  expect(capsOf(20, 2)).toEqual([20, 10, 6, 10, 12]);
  expect(capsOf(20, 1)[2]).toBe(20);
  expect(capsOf(1, 2)).toEqual([1, 1, 1, 1, 1]);
});

/** The logins beside the shared runtime one, by what opens a pool of theirs in its process. */
const PRIVATE_LOGINS: ReadonlySet<string> = new Set(['assortment', 'party-registry', 'shell-super-app']);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('two overlapping releases fit into the connections of the database STABLE has', () =>
    Effect.gen(function* releasesFit() {
      const units = yield* readHostedUnits;
      const fs = yield* FileSystem.FileSystem;
      const zerops = yield* fs.readFileString(`${workspaceRoot}/zerops.yaml`);
      const cap = Number(/ONTOS_DATABASE_POOL_MAX_CONNECTIONS: '(?<cap>\d+)'/u.exec(zerops)?.groups?.['cap']);
      for (const cores of [1, 4]) {
        const counts = httpProcessesFor(cores);
        const hosted = unitProcessPlan(units, counts).map((process) => {
          const logins = process.units.filter(({ id }) => PRIVATE_LOGINS.has(id)).length;
          return processPoolCap(cap, process, counts.owners) + logins * PRIVATE_LOGIN_CONNECTIONS;
        });
        // The Outbox Worker beside them, with the login of the Party worker.
        const outbox = processPoolCap(cap, 'outbox', counts.owners) + PRIVATE_LOGIN_CONNECTIONS;
        const release = hosted.reduce((total, connections) => total + connections, outbox);
        // Each release's host reads the authority on an operator pool while one of its commands runs on another.
        const operators = 2 * DATABASE_POOLS.operator.maxConnections;
        const spiceDb = 30;
        const superuserReserved = 3;
        expect(2 * (release + operators) + spiceDb + superuserReserved).toBeLessThanOrEqual(200);
      }
    }),
  );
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
  const shell = unitCallRoute({ ...layout, ownPorts: new Set(), ownProcess: null });
  expect([shell(4102, READ), shell(4200, READ), shell(3020, READ)]).toEqual([24_102, 24_200, 13_020]);
  // The storefront search set: its calls to its own units stay in it, the calls to it are spread in turn.
  expect([shell(4300, READ), shell(4300, READ), shell(4300, READ), shell(4300, READ)]).toEqual([
    14_300, 24_300, 34_300, 14_300,
  ]);
  const search = unitCallRoute({ ...layout, ownPorts: new Set([4300]), ownProcess: 2 });
  expect([search(4300, READ), search(4102, READ)]).toEqual([34_300, 24_102]);
  const owner = unitCallRoute({ ...layout, ownProcess: 0 });
  expect([owner(4102, READ), owner(4300, READ), owner(4300, READ)]).toEqual([14_102, 14_300, 24_300]);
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
  expect([4102, 4200, 4300, 3020, 5432].map((port) => route(port, READ))).toEqual([
    16_102, 16_200, 16_300, 15_020, 5432,
  ]);
});
